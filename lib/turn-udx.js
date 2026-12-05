'use strict'

const dns = require('dns').promises
const net = require('net')
const { EventEmitter } = require('events')
const { Duplex } = require('stream')
const { TurnClient } = require('./turn-client')
const { turnOptionsFromEnv } = require('./config')
const {
  PACKET,
  encodePacket,
  decodePacket,
  encodeSackPayload,
  decodeSackPayload,
  ReliableReceiver
} = require('./udx-wire')

const DEFAULT_MTU_PAYLOAD = 1100
const DEFAULT_WINDOW_PACKETS = 64

function isLoopback (host) {
  return !host || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0' || host === '::'
}

class TurnStream extends Duplex {
  constructor (udx, id, options = {}) {
    super(options)
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) {
      throw new TypeError('Stream id must be an unsigned 32-bit integer')
    }
    this.udx = udx
    this.id = id >>> 0
    this.remoteId = 0
    this.remoteHost = null
    this.remotePort = 0
    this.remoteFamily = 4
    this.socket = null
    this.connected = false
    this._wire = false
    this._loopbackPeer = null
    this._seq = 0
    this._receiver = new ReliableReceiver()
    this._remoteAcked = 0
    this._inflight = new Map()
    this._writeQueue = []
    this._rtoMs = 1000
    this._timer = null
    this._ackTimer = null
    this._lastReceivedAt = Date.now()
    this._firewall = null
    this._pendingWire = []
    this._relayDestination = null
    this.bytesRead = 0
    this.bytesWritten = 0
    udx._registerStream(this)
  }

  setFirewall (firewall) {
    this._firewall = firewall
    return this
  }

  connect (socket, remoteId, port, host, options = {}) {
    if (typeof host === 'object') {
      options = host
      host = null
    }
    if (this.connected) throw new Error('Stream is already connected')
    if (!socket.bound) socket.bind(0)

    this.remoteId = remoteId >>> 0
    this.remotePort = port
    this.remoteHost = host || '127.0.0.1'
    this.remoteFamily = net.isIP(this.remoteHost) || 4
    this.socket = socket
    socket._addStream(this)
    this.connected = true

    if (isLoopback(host)) {
      const peer = this.udx._findStream(this.remoteId, this)
      if (peer) {
        this._loopbackPeer = peer
        peer._loopbackPeer = this
        peer.remoteId = this.id
        peer.remoteHost = '127.0.0.1'
        peer.remotePort = port
        peer.connected = true
        setImmediate(() => peer.emit('connect'))
      }
    } else {
      this._wire = true
      this._armTimer()
      this._pump()
    }
    setImmediate(() => this.emit('connect'))
    return this
  }

  async changeRemote (socket, remoteId, port, host) {
    if (isLoopback(host)) return this.connect(socket, remoteId, port, host)
    const previousSocket = this.socket
    if (previousSocket && previousSocket !== socket) previousSocket._removeStream(this)
    this.socket = socket
    if (!socket.bound) socket.bind(0)
    socket._addStream(this)
    this.remoteId = remoteId >>> 0
    this.remotePort = port
    this.remoteHost = host
    this.remoteFamily = net.isIP(host) || 4
    this.connected = true
    this._wire = true
    this._loopbackPeer = null
    this._armTimer()
    for (const packet of this._inflight.values()) this._sendRaw(packet.buffer)
    this._pump()
    setImmediate(() => this.emit('remote-changed'))
  }

  relayTo (destination) {
    this._relayDestination = destination
    destination._relayDestination = this
    return this
  }

  async send (buffer) {
    if (!this.connected || this.destroyed) return false
    const payload = Buffer.from(buffer)
    if (!this._wire) {
      this._loopbackPeer?.emit('message', payload)
      return Boolean(this._loopbackPeer)
    }
    this._sendRaw(encodePacket({
      type: PACKET.MESSAGE,
      remoteId: this.remoteId,
      seq: this._seq,
      ack: this._receiver.ack
    }, payload))
    return true
  }

  _read () {}

  _write (chunk, encoding, callback) {
    this._writev([{ chunk }], callback)
  }

  _writev (chunks, callback) {
    const buffer = Buffer.concat(chunks.map(({ chunk }) => Buffer.from(chunk)))
    this.bytesWritten += buffer.length
    if (!this._wire) {
      if (this._loopbackPeer && !this._loopbackPeer.destroyed) {
        this._loopbackPeer.bytesRead += buffer.length
        this._loopbackPeer.push(buffer)
      }
      callback()
      return
    }
    this._writeQueue.push({ buffer, callback })
    this._pump()
  }

  _final (callback) {
    if (!this._wire) {
      this._loopbackPeer?.push(null)
      callback()
      return
    }
    this._writeQueue.push({ end: true, callback })
    this._pump()
  }

  _pump () {
    if (!this._wire) return
    while (this._writeQueue.length && this._inflight.size < this.udx.windowPackets) {
      const item = this._writeQueue.shift()
      if (item.end) {
        this._sendReliable(PACKET.END, null)
        item.callback?.()
        continue
      }
      let offset = 0
      while (offset < item.buffer.length) {
        const chunk = item.buffer.subarray(offset, offset + this.udx.mtuPayload)
        this._sendReliable(PACKET.DATA, chunk)
        offset += chunk.length
        if (this._inflight.size >= this.udx.windowPackets && offset < item.buffer.length) {
          item.buffer = item.buffer.subarray(offset)
          this._writeQueue.unshift(item)
          return
        }
      }
      item.callback?.()
    }
  }

  _sendReliable (type, payload) {
    const seq = this._seq++
    const buffer = encodePacket({
      type,
      remoteId: this.remoteId,
      seq,
      ack: this._receiver.ack
    }, payload)
    this._inflight.set(seq, { buffer, sentAt: Date.now(), type })
    this._sendRaw(buffer)
    this._armTimer()
    return seq
  }

  _sendRaw (buffer) {
    if (!this.socket || !this.remoteHost || !this.remotePort) return
    this.socket.trySend(buffer, this.remotePort, this.remoteHost)
  }

  _sendAck () {
    if (!this._wire || !this.socket) return
    const sackSequences = this._receiver.sackSequences()
    const buffer = sackSequences.length
      ? encodePacket({
          type: PACKET.SACK,
          remoteId: this.remoteId,
          seq: this._seq,
          ack: this._receiver.ack
        }, encodeSackPayload(sackSequences))
      : encodePacket({
          type: 0,
          remoteId: this.remoteId,
          seq: this._seq,
          ack: this._receiver.ack
        })
    this._sendRaw(buffer)
  }

  _scheduleAck () {
    if (this._ackTimer) return
    this._ackTimer = setTimeout(() => {
      this._ackTimer = null
      this._sendAck()
    }, 10)
    this._ackTimer.unref?.()
  }

  _armTimer () {
    if (this._timer || this.destroyed) return
    this._timer = setInterval(() => {
      if (this.destroyed) return
      const now = Date.now()
      let retransmitted = false
      for (const packet of this._inflight.values()) {
        if (now - packet.sentAt >= this._rtoMs) {
          packet.sentAt = now
          this._sendRaw(packet.buffer)
          retransmitted = true
        }
      }
      if (retransmitted) this._rtoMs = Math.min(this._rtoMs * 1.5, 8000)
      if (this._wire && now - this._lastReceivedAt > 15000 && this._inflight.size === 0) {
        this._sendRaw(encodePacket({
          type: PACKET.HEARTBEAT,
          remoteId: this.remoteId,
          seq: this._seq,
          ack: this._receiver.ack
        }))
        this._lastReceivedAt = now
      }
    }, 250)
    this._timer.unref?.()
  }

  _onWirePacket (packet, peer) {
    this._lastReceivedAt = Date.now()

    if (packet.ack > this._remoteAcked) {
      for (const seq of [...this._inflight.keys()]) {
        if (seq < packet.ack) this._inflight.delete(seq)
      }
      this._remoteAcked = packet.ack
      this._rtoMs = 1000
      this._pump()
    }

    if (packet.type & PACKET.SACK) {
      for (const [start, end] of decodeSackPayload(packet.payload)) {
        for (const seq of [...this._inflight.keys()]) {
          if (seq >= start && seq < end) this._inflight.delete(seq)
        }
      }
      this._pump()
      return
    }
    if (packet.type & PACKET.HEARTBEAT) {
      this._sendAck()
      return
    }
    if (packet.type & PACKET.MESSAGE) {
      this.emit('message', packet.payload)
      return
    }
    if (packet.type & PACKET.DESTROY) {
      this.destroy(new Error('Connection reset by peer'))
      return
    }
    if (packet.type & (PACKET.DATA | PACKET.END)) {
      for (const delivered of this._receiver.receive(packet)) {
        if (delivered.type === PACKET.DATA) {
          this.bytesRead += delivered.payload.length
          this.push(delivered.payload)
        } else if (delivered.type === PACKET.END) {
          this.push(null)
        }
      }
      this._scheduleAck()
    }
  }

  _destroy (error, callback) {
    if (this._wire && this.socket && this.connected) {
      try {
        this._sendRaw(encodePacket({
          type: PACKET.DESTROY,
          remoteId: this.remoteId,
          seq: this._seq,
          ack: this._receiver.ack
        }))
      } catch {}
    }
    if (this._timer) clearInterval(this._timer)
    if (this._ackTimer) clearTimeout(this._ackTimer)
    this._timer = null
    this._ackTimer = null
    this.socket?._removeStream(this)
    this.udx._unregisterStream(this)
    callback(error)
  }
}

class TurnSocket extends EventEmitter {
  constructor (udx, options = {}) {
    super()
    this.udx = udx
    this.options = options
    this.bound = false
    this.closed = false
    this.relayed = null
    this.turn = null
    this.ready = null
    this.bytesRead = 0
    this.bytesWritten = 0
    this.packetsRead = 0
    this.packetsWritten = 0
    this._localAddress = null
    this._streamsById = new Map()
    this._queue = []
    this._firewall = null
  }

  setFirewall (firewall) {
    this._firewall = firewall
    return this
  }

  bind (port = 0, host, callback) {
    if (typeof host === 'function') {
      callback = host
      host = undefined
    }
    if (this.bound) {
      callback?.()
      return this.ready
    }
    this.bound = true
    this._localAddress = { host: host || '0.0.0.0', family: net.isIP(host) || 4, port }
    this.turn = new TurnClient(this.udx.turnOptions)
    this.turn.on('error', (error) => this.emit('error', error))
    this.turn.on('data', (data, peer) => this._onTurnData(data, peer))
    this.turn.on('close', () => {
      if (!this.closed) this.emit('close')
    })

    this.ready = (async () => {
      await this.turn.connect()
      this.relayed = await this.turn.allocate()
      const queued = this._queue.splice(0)
      for (const item of queued) await this._sendNow(item.buffer, item.port, item.host)
      return this.relayed
    })()
    this.ready.then(() => callback?.(), (error) => {
      if (callback) callback(error)
      else this.emit('error', error)
    })
    return this.ready
  }

  address () {
    if (this.relayed?.ip) {
      return { host: this.relayed.ip, family: this.relayed.family, port: this.relayed.port }
    }
    return this._localAddress
  }

  _addStream (stream) {
    this._streamsById.set(stream.id, stream)
  }

  _removeStream (stream) {
    if (this._streamsById.get(stream.id) === stream) this._streamsById.delete(stream.id)
  }

  async _resolveHost (host) {
    if (net.isIP(host)) return host
    const result = await this.udx.lookup(host)
    return result.host
  }

  async _sendNow (buffer, port, host) {
    const ip = await this._resolveHost(host)
    await this.turn.send(buffer, ip, port)
  }

  trySend (buffer, port, host) {
    if (this.closed) return false
    if (!this.bound) this.bind(0)
    const payload = Buffer.from(buffer)
    this.bytesWritten += payload.length
    this.packetsWritten++

    if (isLoopback(host)) {
      const target = this.udx._findSocketByPort(port, this)
      if (target) {
        setImmediate(() => target._onLoopbackData(payload, this))
      }
      return true
    }
    if (!this.relayed) {
      this._queue.push({ buffer: payload, port, host })
      return true
    }
    this._sendNow(payload, port, host).catch((error) => this.emit('error', error))
    return true
  }

  async send (buffer, port, host) {
    if (!this.bound) this.bind(0)
    if (!isLoopback(host)) await this.ready
    return this.trySend(buffer, port, host)
  }

  _onLoopbackData (buffer, source) {
    this.bytesRead += buffer.length
    this.packetsRead++
    const peer = {
      host: '127.0.0.1',
      family: 4,
      port: source.address()?.port || 0
    }
    this._routeData(buffer, peer)
  }

  _onTurnData (buffer, peer) {
    this.bytesRead += buffer.length
    this.packetsRead++
    this._routeData(buffer, { host: peer.ip, family: peer.family, port: peer.port })
  }

  _routeData (buffer, peer) {
    const packet = decodePacket(buffer)
    if (packet) {
      const stream = this._streamsById.get(packet.remoteId) || this.udx._findStream(packet.remoteId)
      if (stream) {
        if (stream._relayDestination?._wire) {
          const destination = stream._relayDestination
          destination.socket?.trySend(buffer, destination.remotePort, destination.remoteHost)
          return
        }
        if (!stream._wire && (stream._firewall || this._firewall)) {
          stream._pendingWire.push([packet, peer])
          const firewall = stream._firewall || this._firewall
          const result = firewall(this, peer.port, peer.host, peer.family)
          if (stream._wire) {
            const pending = stream._pendingWire.splice(0)
            for (const [pendingPacket, pendingPeer] of pending) {
              stream._onWirePacket(pendingPacket, pendingPeer)
            }
          }
          return result
        }
        if (stream._wire) {
          stream._onWirePacket(packet, peer)
          return
        }
      }
    }
    this.emit('message', buffer, peer)
  }

  async close (callback) {
    if (!this.closed) {
      this.closed = true
      for (const stream of [...this._streamsById.values()]) stream.destroy()
      this.turn?.close()
      this.udx._unregisterSocket(this)
      this.emit('close')
    }
    callback?.()
  }
}

/**
 * Small UDX-shaped transport whose external UDP packets are carried by
 * per-socket TURN allocations over TCP.
 */
class TurnUDX {
  constructor (options = {}) {
    this.turnOptions = options.turn || options
    this.mtuPayload = options.mtuPayload || DEFAULT_MTU_PAYLOAD
    this.windowPackets = options.windowPackets || DEFAULT_WINDOW_PACKETS
    if (!Number.isInteger(this.mtuPayload) || this.mtuPayload < 64) {
      throw new TypeError('mtuPayload must be an integer of at least 64')
    }
    if (!Number.isInteger(this.windowPackets) || this.windowPackets < 1) {
      throw new TypeError('windowPackets must be a positive integer')
    }
    // Validate TURN configuration eagerly without opening a connection.
    new TurnClient(this.turnOptions)
    this._streams = new Map()
    this._sockets = new Set()
  }

  static fromEnv (env = process.env) {
    return new TurnUDX({ turn: turnOptionsFromEnv(env) })
  }

  static isIP (host) {
    return net.isIP(host)
  }

  isIP (host) {
    return net.isIP(host)
  }

  createSocket (options) {
    const socket = new TurnSocket(this, options)
    this._sockets.add(socket)
    return socket
  }

  createStream (id, options) {
    return new TurnStream(this, id, options)
  }

  async lookup (host, options = {}) {
    const family = net.isIP(host)
    if (family) return { host, family }
    const result = await dns.lookup(host, { family: options.family || 4 })
    return { host: result.address, family: result.family }
  }

  _registerStream (stream) {
    if (!this._streams.has(stream.id)) this._streams.set(stream.id, new Set())
    this._streams.get(stream.id).add(stream)
  }

  _unregisterStream (stream) {
    const streams = this._streams.get(stream.id)
    streams?.delete(stream)
    if (streams?.size === 0) this._streams.delete(stream.id)
  }

  _findStream (id, except) {
    const streams = this._streams.get(id >>> 0)
    if (!streams) return null
    for (const stream of streams) {
      if (stream !== except && !stream.destroyed) return stream
    }
    return null
  }

  _findSocketByPort (port, except) {
    for (const socket of this._sockets) {
      if (socket !== except && socket.address()?.port === port) return socket
    }
    return null
  }

  _unregisterSocket (socket) {
    this._sockets.delete(socket)
  }
}

module.exports = { TurnUDX, TurnSocket, TurnStream, isLoopback }
