'use strict'

const net = require('net')
const tls = require('tls')
const crypto = require('crypto')
const { EventEmitter } = require('events')
const { normalizeTurnOptions } = require('./config')
const {
  MAGIC_COOKIE,
  METHOD,
  ATTR,
  crc32,
  encodeType,
  encodeAttribute,
  xorAddress,
  parseXorAddress,
  parseMessage
} = require('./stun')

class TurnError extends Error {
  constructor (code, reason, method) {
    super(`TURN error ${code}${reason ? ` ${reason}` : ''} (method=${method})`)
    this.name = 'TurnError'
    this.code = code
    this.reason = reason
    this.method = method
  }
}

/**
 * Minimal TURN client for UDP relaying over a TCP (or TLS-over-TCP)
 * connection, using long-term credentials.
 *
 * Events:
 * - `data(buffer, peer)` for relayed UDP payloads
 * - `error(error)` for asynchronous transport/refresh failures
 * - `close()` when the control connection closes
 */
class TurnClient extends EventEmitter {
  constructor (options) {
    super()
    this.options = normalizeTurnOptions(options)
    this.realm = null
    this.nonce = null
    this.key = null
    this.relayed = null
    this.mapped = null
    this.lifetime = 0
    this.socket = null
    this.closed = false
    this._pending = new Map()
    this._permissions = new Map()
    this._permissionRequests = new Map()
    this._buffer = Buffer.alloc(0)
    this._refreshTimer = null
  }

  async connect () {
    if (this.socket) return
    let socket = this.options.proxy
      ? await this._connectViaProxy(new URL(this.options.proxy))
      : await this._connectTcp(this.options.host, this.options.port)

    if (this.options.tls) socket = await this._wrapTls(socket)
    this.socket = socket
    socket.setNoDelay?.(true)
    socket.on('data', (chunk) => this._onData(chunk))
    socket.on('error', (error) => this.emit('error', error))
    socket.on('close', () => this._onClose())
  }

  _connectTcp (host, port) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port })
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('TCP connect timeout'))
      }, this.options.connectTimeoutMs)
      socket.once('connect', () => {
        clearTimeout(timer)
        resolve(socket)
      })
      socket.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
  }

  async _connectViaProxy (proxyUrl) {
    const socket = await this._connectTcp(proxyUrl.hostname, Number(proxyUrl.port))
    const target = `${this.options.host}:${this.options.port}`
    return new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0)
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('Proxy CONNECT timeout'))
      }, this.options.connectTimeoutMs)

      const onError = (error) => {
        clearTimeout(timer)
        reject(error)
      }
      const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        const headerEnd = buffer.indexOf('\r\n\r\n')
        if (headerEnd === -1) return
        clearTimeout(timer)
        socket.removeListener('data', onData)
        socket.removeListener('error', onError)
        const status = buffer.subarray(0, headerEnd).toString('latin1').split('\r\n')[0]
        if (!/^HTTP\/1\.[01] 200(?:\s|$)/.test(status)) {
          socket.destroy()
          reject(new Error(`Proxy CONNECT failed: ${status}`))
          return
        }
        const rest = buffer.subarray(headerEnd + 4)
        resolve(socket)
        if (rest.length) setImmediate(() => this._onData(rest))
      }

      socket.once('error', onError)
      socket.on('data', onData)
      let auth = ''
      if (proxyUrl.username) {
        const credentials = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
        auth = `Proxy-Authorization: Basic ${Buffer.from(credentials).toString('base64')}\r\n`
      }
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`)
    })
  }

  _wrapTls (rawSocket) {
    return new Promise((resolve, reject) => {
      const socket = tls.connect({
        socket: rawSocket,
        servername: this.options.servername || this.options.host,
        ALPNProtocols: ['stun.turn']
      })
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('TLS handshake timeout'))
      }, this.options.connectTimeoutMs)
      socket.once('secureConnect', () => {
        clearTimeout(timer)
        resolve(socket)
      })
      socket.once('error', (error) => {
        clearTimeout(timer)
        reject(new Error(`TLS: ${error.message}`))
      })
    })
  }

  _onClose () {
    if (this.closed) return
    this.closed = true
    if (this._refreshTimer) clearInterval(this._refreshTimer)
    for (const pending of this._pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('TURN TCP connection closed'))
    }
    this._pending.clear()
    this.emit('close')
  }

  _onData (chunk) {
    this._buffer = Buffer.concat([this._buffer, chunk])
    while (this._buffer.length >= 4) {
      // ChannelData is not requested by this client. Skip it defensively so
      // one unexpected frame cannot wedge the parser.
      if ((this._buffer[0] & 0xc0) === 0x40) {
        const length = this._buffer.readUInt16BE(2)
        const total = 4 + length + ((4 - (length % 4)) % 4)
        if (this._buffer.length < total) return
        this._buffer = this._buffer.subarray(total)
        continue
      }
      if (this._buffer.length < 20) return
      const total = 20 + this._buffer.readUInt16BE(2)
      if (this._buffer.length < total) return
      const message = this._buffer.subarray(0, total)
      this._buffer = this._buffer.subarray(total)
      try {
        this._onMessage(message)
      } catch (error) {
        this.emit('error', error)
      }
    }
  }

  _onMessage (message) {
    const parsed = parseMessage(message)
    if (parsed.method === METHOD.DATA && parsed.cls === 1) {
      const peerValue = parsed.get(ATTR.XOR_PEER_ADDRESS)
      const data = parsed.get(ATTR.DATA)
      if (!peerValue || !data) return
      const peer = parseXorAddress(peerValue, parsed.transactionId)
      this.emit('data', Buffer.from(data), peer)
      return
    }

    const key = parsed.transactionId.toString('hex')
    const pending = this._pending.get(key)
    if (!pending) {
      this.emit('unsolicited', parsed)
      return
    }
    this._pending.delete(key)
    clearTimeout(pending.timer)
    pending.resolve(parsed)
  }

  _build (method, cls, attributeBuffers, { authenticated = false } = {}) {
    const transactionId = crypto.randomBytes(12)
    const body = Buffer.concat(attributeBuffers)
    const header = Buffer.alloc(20)
    header.writeUInt16BE(encodeType(method, cls), 0)
    header.writeUInt32BE(MAGIC_COOKIE, 4)
    transactionId.copy(header, 8)

    let message
    if (authenticated) {
      if (!this.key) throw new Error('TURN authentication key is not available')
      header.writeUInt16BE(body.length + 24, 2)
      const hmac = crypto.createHmac('sha1', this.key)
      hmac.update(header)
      hmac.update(body)
      message = Buffer.concat([
        header,
        body,
        encodeAttribute(ATTR.MESSAGE_INTEGRITY, hmac.digest())
      ])
    } else {
      header.writeUInt16BE(body.length, 2)
      message = Buffer.concat([header, body])
    }

    if (!this.options.fingerprint) return { transactionId, buffer: message }

    const fingerprintHeader = Buffer.from(message.subarray(0, 20))
    fingerprintHeader.writeUInt16BE(message.length - 20 + 8, 2)
    const fingerprint = (crc32(Buffer.concat([fingerprintHeader, message.subarray(20)])) ^ 0x5354554e) >>> 0
    const fingerprintValue = Buffer.alloc(4)
    fingerprintValue.writeUInt32BE(fingerprint, 0)
    message.writeUInt16BE(message.length - 20 + 8, 2)
    return {
      transactionId,
      buffer: Buffer.concat([message, encodeAttribute(ATTR.FINGERPRINT, fingerprintValue)])
    }
  }

  _authAttributes () {
    return [
      encodeAttribute(ATTR.USERNAME, Buffer.from(this.options.username)),
      encodeAttribute(ATTR.REALM, Buffer.from(this.realm)),
      encodeAttribute(ATTR.NONCE, Buffer.from(this.nonce))
    ]
  }

  async _request (method, extraAttributes) {
    if (!this.socket || this.closed) throw new Error('TURN client is not connected')

    for (let attempt = 0; attempt < 2; attempt++) {
      const authenticated = Boolean(this.realm && this.nonce && this.key)
      const attrs = [...extraAttributes]
      if (authenticated) attrs.push(...this._authAttributes())
      attrs.push(encodeAttribute(ATTR.SOFTWARE, Buffer.from(this.options.software)))
      const { transactionId, buffer } = this._build(method, 0, attrs, { authenticated })

      const response = await new Promise((resolve, reject) => {
        const key = transactionId.toString('hex')
        const timer = setTimeout(() => {
          this._pending.delete(key)
          reject(new Error(`TURN request method=${method} timed out`))
        }, this.options.requestTimeoutMs)
        this._pending.set(key, { resolve, reject, timer })
        this.socket.write(buffer, (error) => {
          if (!error) return
          clearTimeout(timer)
          this._pending.delete(key)
          reject(error)
        })
      })

      if (response.cls !== 3) return response

      const errorValue = response.get(ATTR.ERROR_CODE)
      const code = errorValue && errorValue.length >= 4
        ? (errorValue[2] & 0x07) * 100 + errorValue[3]
        : 0
      const reason = errorValue ? errorValue.subarray(4).toString() : ''
      if ((code === 401 || code === 438) && attempt === 0) {
        this.realm = response.get(ATTR.REALM)?.toString()
        this.nonce = response.get(ATTR.NONCE)?.toString()
        if (!this.realm || !this.nonce) throw new TurnError(code, 'missing realm/nonce', method)
        this.key = crypto.createHash('md5')
          .update(`${this.options.username}:${this.realm}:${this.options.password}`)
          .digest()
        continue
      }
      throw new TurnError(code, reason, method)
    }
    throw new Error('Unreachable TURN request state')
  }

  async allocate () {
    if (!this.socket) await this.connect()
    const lifetime = Buffer.alloc(4)
    lifetime.writeUInt32BE(this.options.requestedLifetime, 0)
    const response = await this._request(METHOD.ALLOCATE, [
      encodeAttribute(ATTR.LIFETIME, lifetime),
      encodeAttribute(ATTR.REQUESTED_TRANSPORT, Buffer.from([17, 0, 0, 0])),
      encodeAttribute(ATTR.REQUESTED_ADDRESS_FAMILY, Buffer.from([0x01, 0, 0, 0]))
    ])

    const relayedValue = response.get(ATTR.XOR_RELAYED_ADDRESS)
    if (!relayedValue) throw new Error('TURN allocation response has no relayed address')
    this.relayed = parseXorAddress(relayedValue, response.transactionId)
    const mappedValue = response.get(ATTR.XOR_MAPPED_ADDRESS)
    this.mapped = mappedValue ? parseXorAddress(mappedValue, response.transactionId) : null
    const lifetimeValue = response.get(ATTR.LIFETIME)
    this.lifetime = lifetimeValue?.length >= 4
      ? lifetimeValue.readUInt32BE(0)
      : this.options.requestedLifetime

    if (this._refreshTimer) clearInterval(this._refreshTimer)
    const refreshMs = Math.max(30000, Math.floor(this.lifetime * 500))
    this._refreshTimer = setInterval(() => {
      this.refresh().catch((error) => this.emit('error', error))
    }, refreshMs)
    this._refreshTimer.unref?.()
    return this.relayed
  }

  async refresh () {
    const lifetime = Buffer.alloc(4)
    lifetime.writeUInt32BE(this.options.requestedLifetime, 0)
    const response = await this._request(METHOD.REFRESH, [
      encodeAttribute(ATTR.LIFETIME, lifetime)
    ])
    const lifetimeValue = response.get(ATTR.LIFETIME)
    if (lifetimeValue?.length >= 4) this.lifetime = lifetimeValue.readUInt32BE(0)
    return this.lifetime
  }

  async ensurePermission (ip) {
    const expiry = this._permissions.get(ip) || 0
    if (expiry > Date.now() + 30000) return
    if (this._permissionRequests.has(ip)) return this._permissionRequests.get(ip)

    const request = (async () => {
      const transactionId = crypto.randomBytes(12)
      await this._request(METHOD.CREATE_PERMISSION, [
        encodeAttribute(ATTR.XOR_PEER_ADDRESS, xorAddress(ip, 0, transactionId))
      ])
      // TURN permissions normally last five minutes.
      this._permissions.set(ip, Date.now() + 300000)
    })()
    this._permissionRequests.set(ip, request)
    try {
      await request
    } finally {
      this._permissionRequests.delete(ip)
    }
  }

  async send (buffer, ip, port) {
    if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer)
    await this.ensurePermission(ip)
    const transactionId = crypto.randomBytes(12)
    const { buffer: indication } = this._build(METHOD.SEND, 1, [
      encodeAttribute(ATTR.XOR_PEER_ADDRESS, xorAddress(ip, port, transactionId)),
      encodeAttribute(ATTR.DATA, buffer)
    ])
    await new Promise((resolve, reject) => {
      this.socket.write(indication, (error) => error ? reject(error) : resolve())
    })
  }

  close () {
    if (this._refreshTimer) clearInterval(this._refreshTimer)
    this._refreshTimer = null
    try { this.socket?.destroy() } catch {}
    this.socket = null
    this._onClose()
  }
}

module.exports = { TurnClient, TurnError }
