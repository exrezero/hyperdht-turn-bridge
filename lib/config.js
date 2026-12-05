'use strict'

function requiredString (value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${name} is required`)
  }
  return value
}

function optionalPort (value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TypeError('port must be an integer between 1 and 65535')
  }
  return port
}

function optionalPositiveInteger (value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || number <= 0) {
    throw new TypeError(`${name} must be a positive integer`)
  }
  return number
}

function normalizeTurnOptions (options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('TURN options must be an object')
  }

  const proxy = options.proxy === undefined ? null : options.proxy
  if (proxy !== null && typeof proxy !== 'string') {
    throw new TypeError('proxy must be a URL string or null')
  }
  if (proxy) {
    const url = new URL(proxy)
    if (url.protocol !== 'http:') throw new TypeError('Only HTTP CONNECT proxies are supported')
    if (!url.hostname || !url.port) throw new TypeError('proxy URL must include host and port')
  }

  return {
    host: requiredString(options.host, 'host'),
    port: optionalPort(options.port, options.tls ? 443 : 3478),
    username: requiredString(options.username, 'username'),
    password: requiredString(options.password, 'password'),
    tls: Boolean(options.tls),
    proxy,
    software: options.software === undefined ? 'hyperdht-turn-bridge' : requiredString(options.software, 'software'),
    requestedLifetime: optionalPositiveInteger(options.requestedLifetime, 600, 'requestedLifetime'),
    requestTimeoutMs: optionalPositiveInteger(options.requestTimeoutMs, 10000, 'requestTimeoutMs'),
    connectTimeoutMs: optionalPositiveInteger(options.connectTimeoutMs, 10000, 'connectTimeoutMs'),
    fingerprint: options.fingerprint !== false,
    servername: options.servername
  }
}

function turnOptionsFromEnv (env = process.env) {
  return normalizeTurnOptions({
    host: env.TURN_HOST,
    port: env.TURN_PORT,
    username: env.TURN_USERNAME,
    password: env.TURN_PASSWORD,
    tls: /^(1|true|yes)$/i.test(env.TURN_TLS || ''),
    proxy: env.TURN_PROXY || env.HTTPS_PROXY || env.https_proxy || null,
    requestedLifetime: env.TURN_LIFETIME
  })
}

module.exports = { normalizeTurnOptions, turnOptionsFromEnv }
