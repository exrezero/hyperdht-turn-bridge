'use strict'

const MAGIC_COOKIE = 0x2112a442

const METHOD = Object.freeze({
  ALLOCATE: 0x003,
  REFRESH: 0x004,
  SEND: 0x006,
  DATA: 0x007,
  CREATE_PERMISSION: 0x008
})

const ATTR = Object.freeze({
  USERNAME: 0x0006,
  MESSAGE_INTEGRITY: 0x0008,
  ERROR_CODE: 0x0009,
  LIFETIME: 0x000d,
  XOR_PEER_ADDRESS: 0x0012,
  DATA: 0x0013,
  REALM: 0x0014,
  NONCE: 0x0015,
  XOR_RELAYED_ADDRESS: 0x0016,
  REQUESTED_ADDRESS_FAMILY: 0x0017,
  REQUESTED_TRANSPORT: 0x0019,
  XOR_MAPPED_ADDRESS: 0x0020,
  SOFTWARE: 0x8022,
  FINGERPRINT: 0x8028
})

const crcTable = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32 (buf) {
  let c = 0xffffffff
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function encodeType (method, cls) {
  return (method & 0x000f) |
    ((method & 0x0070) << 1) |
    ((method & 0x0f80) << 2) |
    ((cls & 1) << 4) |
    ((cls & 2) << 7)
}

function decodeType (type) {
  return {
    method: (type & 0x000f) | ((type >> 1) & 0x0070) | ((type >> 2) & 0x0f80),
    cls: ((type >> 4) & 1) | ((type >> 7) & 2)
  }
}

function encodeAttribute (type, value) {
  if (!Buffer.isBuffer(value)) value = Buffer.from(value)
  const padding = (4 - (value.length % 4)) % 4
  const out = Buffer.alloc(4 + value.length + padding)
  out.writeUInt16BE(type, 0)
  out.writeUInt16BE(value.length, 2)
  value.copy(out, 4)
  return out
}

function parseIpv4 (ip) {
  const parts = String(ip).split('.')
  if (parts.length !== 4) throw new TypeError(`Invalid IPv4 address: ${ip}`)
  return parts.map((part) => {
    if (!/^\d+$/.test(part)) throw new TypeError(`Invalid IPv4 address: ${ip}`)
    const value = Number(part)
    if (value > 255) throw new TypeError(`Invalid IPv4 address: ${ip}`)
    return value
  })
}

function parseIpv6 (ip) {
  let input = String(ip).toLowerCase()
  if (input.startsWith('[') && input.endsWith(']')) input = input.slice(1, -1)
  const halves = input.split('::')
  if (halves.length > 2) throw new TypeError(`Invalid IPv6 address: ${ip}`)

  const parseGroups = (text) => {
    if (!text) return []
    const groups = []
    for (const group of text.split(':')) {
      if (group.includes('.')) {
        const v4 = parseIpv4(group)
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(group)) throw new TypeError(`Invalid IPv6 address: ${ip}`)
        groups.push(parseInt(group, 16))
      }
    }
    return groups
  }

  let groups
  if (halves.length === 2) {
    const left = parseGroups(halves[0])
    const right = parseGroups(halves[1])
    const missing = 8 - left.length - right.length
    if (missing < 1) throw new TypeError(`Invalid IPv6 address: ${ip}`)
    groups = [...left, ...Array(missing).fill(0), ...right]
  } else {
    groups = parseGroups(input)
    if (groups.length !== 8) throw new TypeError(`Invalid IPv6 address: ${ip}`)
  }

  const bytes = Buffer.alloc(16)
  groups.forEach((group, i) => bytes.writeUInt16BE(group, i * 2))
  return bytes
}

function formatIpv6 (bytes) {
  const groups = []
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16))
  return groups.join(':')
}

function xorAddress (ip, port, transactionId) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new TypeError('Port must be an integer between 0 and 65535')
  }
  const isV6 = String(ip).includes(':')
  const address = isV6 ? parseIpv6(ip) : Buffer.from(parseIpv4(ip))
  const out = Buffer.alloc(4 + address.length)
  out[1] = isV6 ? 0x02 : 0x01
  out.writeUInt16BE(port ^ (MAGIC_COOKIE >>> 16), 2)

  const mask = Buffer.alloc(address.length)
  mask.writeUInt32BE(MAGIC_COOKIE, 0)
  if (isV6) {
    if (!Buffer.isBuffer(transactionId) || transactionId.length !== 12) {
      throw new TypeError('IPv6 XOR address requires a 12-byte transaction ID')
    }
    transactionId.copy(mask, 4)
  }
  for (let i = 0; i < address.length; i++) out[4 + i] = address[i] ^ mask[i]
  return out
}

function parseXorAddress (value, transactionId) {
  if (!Buffer.isBuffer(value) || value.length < 4) throw new TypeError('Invalid XOR address attribute')
  const family = value[1]
  const port = value.readUInt16BE(2) ^ (MAGIC_COOKIE >>> 16)
  if (family === 1) {
    if (value.length < 8) throw new TypeError('Invalid IPv4 XOR address attribute')
    const mask = Buffer.alloc(4)
    mask.writeUInt32BE(MAGIC_COOKIE, 0)
    const ip = [0, 1, 2, 3].map((i) => value[4 + i] ^ mask[i]).join('.')
    return { family: 4, ip, port }
  }
  if (family === 2) {
    if (value.length < 20) throw new TypeError('Invalid IPv6 XOR address attribute')
    if (!Buffer.isBuffer(transactionId) || transactionId.length !== 12) {
      throw new TypeError('IPv6 XOR address requires a 12-byte transaction ID')
    }
    const mask = Buffer.alloc(16)
    mask.writeUInt32BE(MAGIC_COOKIE, 0)
    transactionId.copy(mask, 4)
    const bytes = Buffer.alloc(16)
    for (let i = 0; i < 16; i++) bytes[i] = value[4 + i] ^ mask[i]
    return { family: 6, ip: formatIpv6(bytes), port }
  }
  return { family, ip: null, port }
}

function parseMessage (message) {
  if (!Buffer.isBuffer(message) || message.length < 20) throw new TypeError('STUN message is too short')
  const length = message.readUInt16BE(2)
  if (message.length < 20 + length) throw new TypeError('STUN message is truncated')
  const { method, cls } = decodeType(message.readUInt16BE(0))
  const transactionId = message.subarray(8, 20)
  const attrs = []
  let offset = 20
  const end = 20 + length
  while (offset + 4 <= end) {
    const type = message.readUInt16BE(offset)
    const attrLength = message.readUInt16BE(offset + 2)
    const valueStart = offset + 4
    const valueEnd = valueStart + attrLength
    if (valueEnd > end) throw new TypeError('STUN attribute is truncated')
    attrs.push({ type, value: message.subarray(valueStart, valueEnd) })
    offset = valueEnd + ((4 - (attrLength % 4)) % 4)
  }
  return {
    method,
    cls,
    transactionId,
    attrs,
    get (type) {
      return attrs.find((attr) => attr.type === type)?.value
    }
  }
}

module.exports = {
  MAGIC_COOKIE,
  METHOD,
  ATTR,
  crc32,
  encodeType,
  decodeType,
  encodeAttribute,
  xorAddress,
  parseXorAddress,
  parseMessage,
  parseIpv4,
  parseIpv6
}
