'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const {
  PACKET,
  encodePacket,
  decodePacket,
  sackBlocks,
  encodeSackPayload,
  decodeSackPayload,
  ReliableReceiver
} = require('../lib/udx-wire')

function packet (seq, text, type = PACKET.DATA) {
  return decodePacket(encodePacket({
    type,
    remoteId: 42,
    seq,
    ack: 7
  }, Buffer.from(text)))
}

test('UDX wire header and payload round-trip', () => {
  const decoded = packet(12, 'hello')
  assert.equal(decoded.type, PACKET.DATA)
  assert.equal(decoded.remoteId, 42)
  assert.equal(decoded.seq, 12)
  assert.equal(decoded.ack, 7)
  assert.equal(decoded.payload.toString(), 'hello')
})

test('SACK blocks coalesce adjacent sequences', () => {
  assert.deepEqual(sackBlocks([5, 2, 3, 9, 8, 3]), [[2, 4], [5, 6], [8, 10]])
  assert.deepEqual(
    decodeSackPayload(encodeSackPayload([2, 3, 8])),
    [[2, 4], [8, 9]]
  )
})

test('reliable receiver delivers out-of-order DATA and END in order', () => {
  const receiver = new ReliableReceiver()
  assert.deepEqual(receiver.receive(packet(1, 'second')), [])
  assert.deepEqual(receiver.sackSequences(), [1])

  const delivered = receiver.receive(packet(0, 'first'))
  assert.deepEqual(delivered.map((item) => item.payload.toString()), ['first', 'second'])
  assert.equal(receiver.ack, 2)

  const end = receiver.receive(packet(2, '', PACKET.END))
  assert.equal(end[0].type, PACKET.END)
  assert.equal(receiver.ack, 3)
  assert.equal(receiver.ended, true)
})

test('reliable receiver ignores duplicate packets', () => {
  const receiver = new ReliableReceiver()
  assert.equal(receiver.receive(packet(0, 'once')).length, 1)
  assert.deepEqual(receiver.receive(packet(0, 'once')), [])
  assert.equal(receiver.ack, 1)
})
