'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const {
  METHOD,
  ATTR,
  encodeType,
  decodeType,
  encodeAttribute,
  xorAddress,
  parseXorAddress,
  parseMessage
} = require('../lib/stun')
const { TurnClient } = require('../lib/turn-client')

test('STUN type codec round-trips methods and classes', () => {
  for (const method of Object.values(METHOD)) {
    for (const cls of [0, 1, 2, 3]) {
      assert.deepEqual(decodeType(encodeType(method, cls)), { method, cls })
    }
  }
})

test('XOR IPv4 address round-trips', () => {
  const txid = Buffer.alloc(12, 7)
  const encoded = xorAddress('203.0.113.9', 49737, txid)
  assert.deepEqual(parseXorAddress(encoded, txid), {
    family: 4,
    ip: '203.0.113.9',
    port: 49737
  })
})

test('XOR IPv6 address round-trips', () => {
  const txid = Buffer.from('0123456789ab')
  const encoded = xorAddress('2001:db8::1', 3478, txid)
  assert.deepEqual(parseXorAddress(encoded, txid), {
    family: 6,
    ip: '2001:db8:0:0:0:0:0:1',
    port: 3478
  })
})

test('attribute padding and message parsing preserve values', () => {
  const client = new TurnClient({
    host: 'turn.example.test',
    username: 'user',
    password: 'password'
  })
  const { buffer } = client._build(METHOD.SEND, 1, [
    encodeAttribute(ATTR.DATA, Buffer.from('abc'))
  ])
  const parsed = parseMessage(buffer)
  assert.equal(parsed.method, METHOD.SEND)
  assert.equal(parsed.cls, 1)
  assert.equal(parsed.get(ATTR.DATA).toString(), 'abc')
})

test('TURN TCP framing handles split and coalesced messages', async () => {
  const client = new TurnClient({
    host: 'turn.example.test',
    username: 'user',
    password: 'password'
  })
  const first = client._build(METHOD.DATA, 1, [
    encodeAttribute(ATTR.XOR_PEER_ADDRESS, xorAddress('198.51.100.4', 9000, Buffer.alloc(12))),
    encodeAttribute(ATTR.DATA, Buffer.from('one'))
  ]).buffer
  const second = client._build(METHOD.DATA, 1, [
    encodeAttribute(ATTR.XOR_PEER_ADDRESS, xorAddress('198.51.100.5', 9001, Buffer.alloc(12))),
    encodeAttribute(ATTR.DATA, Buffer.from('two'))
  ]).buffer

  const received = []
  client.on('data', (data, peer) => received.push([data.toString(), peer]))
  client._onData(first.subarray(0, 7))
  assert.equal(received.length, 0)
  client._onData(Buffer.concat([first.subarray(7), second]))
  assert.deepEqual(received, [
    ['one', { family: 4, ip: '198.51.100.4', port: 9000 }],
    ['two', { family: 4, ip: '198.51.100.5', port: 9001 }]
  ])
})
