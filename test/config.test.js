'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { normalizeTurnOptions, turnOptionsFromEnv } = require('../lib/config')

test('TURN options require explicit host and credentials', () => {
  assert.throws(() => normalizeTurnOptions({}), /host is required/)
  assert.throws(
    () => normalizeTurnOptions({ host: 'turn.example.test' }),
    /username is required/
  )
  assert.throws(
    () => normalizeTurnOptions({ host: 'turn.example.test', username: 'u' }),
    /password is required/
  )
})

test('TURN options validate ports and proxy URLs', () => {
  const base = { host: 'turn.example.test', username: 'u', password: 'p' }
  assert.throws(() => normalizeTurnOptions({ ...base, port: 0 }), /port/)
  assert.throws(() => normalizeTurnOptions({ ...base, port: 70000 }), /port/)
  assert.throws(
    () => normalizeTurnOptions({ ...base, proxy: 'socks5://127.0.0.1:1080' }),
    /Only HTTP CONNECT/
  )
  assert.equal(normalizeTurnOptions(base).port, 3478)
  assert.equal(normalizeTurnOptions({ ...base, tls: true }).port, 443)
})

test('environment configuration has no built-in TURN server or credentials', () => {
  assert.throws(() => turnOptionsFromEnv({}), /host is required/)
  const options = turnOptionsFromEnv({
    TURN_HOST: 'turn.example.test',
    TURN_PORT: '3478',
    TURN_USERNAME: 'example-user',
    TURN_PASSWORD: 'example-password',
    TURN_PROXY: 'http://127.0.0.1:3128'
  })
  assert.equal(options.host, 'turn.example.test')
  assert.equal(options.proxy, 'http://127.0.0.1:3128')
})
