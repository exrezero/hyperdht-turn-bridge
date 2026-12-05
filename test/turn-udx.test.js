'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { TurnUDX } = require('../lib/turn-udx')

const turn = {
  host: 'turn.example.test',
  username: 'example-user',
  password: 'example-password'
}

test('TurnUDX validates configuration without connecting', () => {
  assert.throws(() => new TurnUDX({ turn: {} }), /host is required/)
  assert.throws(() => new TurnUDX({ turn, mtuPayload: 10 }), /mtuPayload/)
  const udx = new TurnUDX({ turn })
  assert.equal(TurnUDX.isIP('127.0.0.1'), 4)
  assert.equal(udx.isIP('not-an-ip'), 0)
})

test('loopback streams exchange data and messages offline', async () => {
  const udx = new TurnUDX({ turn })
  const leftSocket = udx.createSocket()
  const rightSocket = udx.createSocket()
  // Avoid opening TURN connections in this offline test: loopback pairing is
  // exercised directly after marking the sockets as locally bound.
  leftSocket.bound = true
  rightSocket.bound = true
  leftSocket._localAddress = { host: '127.0.0.1', family: 4, port: 41001 }
  rightSocket._localAddress = { host: '127.0.0.1', family: 4, port: 41002 }

  const left = udx.createStream(1)
  const right = udx.createStream(2)
  const received = new Promise((resolve) => right.once('data', resolve))
  const message = new Promise((resolve) => right.once('message', resolve))

  left.connect(leftSocket, 2, 41002, '127.0.0.1')
  left.write(Buffer.from('hello loopback'))
  await left.send(Buffer.from('ping'))

  assert.equal((await received).toString(), 'hello loopback')
  assert.equal((await message).toString(), 'ping')
  left.destroy()
  right.destroy()
})
