'use strict'

const HEADER_SIZE = 20
const MAGIC = 255
const VERSION = 1
const DEFAULT_RECEIVE_WINDOW = 1048576

const PACKET = Object.freeze({
  DATA: 1,
  END: 2,
  SACK: 4,
  MESSAGE: 8,
  DESTROY: 16,
  HEARTBEAT: 32
})

function uint32 (value, name) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < 0 || number > 0xffffffff) {
    throw new TypeError(`${name} must be an unsigned 32-bit integer`)
  }
  return number >>> 0
}

function encodeHeader ({
  type = 0,
  remoteId,
  receiveWindow = DEFAULT_RECEIVE_WINDOW,
  seq = 0,
  ack = 0,
  dataOffset = 0
} = {}) {
  if (!Number.isInteger(type) || type < 0 || type > 255) throw new TypeError('type must be a byte')
  if (!Number.isInteger(dataOffset) || dataOffset < 0 || dataOffset > 255) {
    throw new TypeError('dataOffset must be a byte')
  }
  const buffer = Buffer.alloc(HEADER_SIZE)
  buffer[0] = MAGIC
  buffer[1] = VERSION
  buffer[2] = type
  buffer[3] = dataOffset
  buffer.writeUInt32LE(uint32(remoteId, 'remoteId'), 4)
  buffer.writeUInt32LE(uint32(receiveWindow, 'receiveWindow'), 8)
  buffer.writeUInt32LE(uint32(seq, 'seq'), 12)
  buffer.writeUInt32LE(uint32(ack, 'ack'), 16)
  return buffer
}

function encodePacket (options, payload) {
  const header = encodeHeader(options)
  if (!payload || payload.length === 0) return header
  return Buffer.concat([header, Buffer.from(payload)])
}

function isUdxPacket (buffer) {
  return Buffer.isBuffer(buffer) &&
    buffer.length >= HEADER_SIZE &&
    buffer[0] === MAGIC &&
    buffer[1] === VERSION
}

function decodePacket (buffer) {
  if (!isUdxPacket(buffer)) return null
  const type = buffer[2]
  const dataOffset = buffer[3]
  let payload = buffer.subarray(HEADER_SIZE)
  if (dataOffset && !(type & PACKET.SACK)) {
    payload = payload.subarray(Math.min(dataOffset, payload.length))
  }
  return {
    type,
    dataOffset,
    remoteId: buffer.readUInt32LE(4),
    receiveWindow: buffer.readUInt32LE(8),
    seq: buffer.readUInt32LE(12),
    ack: buffer.readUInt32LE(16),
    payload: Buffer.from(payload)
  }
}

function sackBlocks (sequences) {
  const sorted = [...new Set(sequences)].sort((a, b) => a - b)
  const blocks = []
  for (const seq of sorted) {
    const last = blocks[blocks.length - 1]
    if (last && seq === last[1]) last[1]++
    else blocks.push([seq, seq + 1])
  }
  return blocks
}

function encodeSackPayload (sequences) {
  const blocks = sackBlocks(sequences)
  const payload = Buffer.alloc(blocks.length * 8)
  blocks.forEach(([start, end], index) => {
    payload.writeUInt32LE(start >>> 0, index * 8)
    payload.writeUInt32LE(end >>> 0, index * 8 + 4)
  })
  return payload
}

function decodeSackPayload (payload) {
  const blocks = []
  for (let offset = 0; offset + 8 <= payload.length; offset += 8) {
    blocks.push([payload.readUInt32LE(offset), payload.readUInt32LE(offset + 4)])
  }
  return blocks
}

/**
 * Cumulative-ACK receiver for DATA/END packets. It returns payloads in
 * sequence order and tracks out-of-order packets for SACK generation.
 */
class ReliableReceiver {
  constructor () {
    this.ack = 0
    this.outOfOrder = new Map()
    this.ended = false
  }

  receive (packet) {
    const delivered = []
    if (!(packet.type & (PACKET.DATA | PACKET.END))) return delivered

    if (packet.seq === this.ack) {
      this._deliver(packet, delivered)
      while (this.outOfOrder.has(this.ack)) {
        const next = this.outOfOrder.get(this.ack)
        this.outOfOrder.delete(this.ack)
        this._deliver(next, delivered)
      }
    } else if (packet.seq > this.ack && !this.outOfOrder.has(packet.seq)) {
      this.outOfOrder.set(packet.seq, packet)
    }
    return delivered
  }

  _deliver (packet, delivered) {
    this.ack++
    if ((packet.type & PACKET.DATA) && packet.payload.length) {
      delivered.push({ type: PACKET.DATA, payload: packet.payload })
    }
    if (packet.type & PACKET.END) {
      this.ended = true
      delivered.push({ type: PACKET.END, payload: Buffer.alloc(0) })
    }
  }

  sackSequences () {
    return [...this.outOfOrder.keys()]
  }
}

module.exports = {
  HEADER_SIZE,
  MAGIC,
  VERSION,
  DEFAULT_RECEIVE_WINDOW,
  PACKET,
  encodeHeader,
  encodePacket,
  isUdxPacket,
  decodePacket,
  sackBlocks,
  encodeSackPayload,
  decodeSackPayload,
  ReliableReceiver
}
