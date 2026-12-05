'use strict'

// Send one UDP payload through a TURN allocation and print the first reply.
// Configuration comes from TURN_HOST, TURN_USERNAME and TURN_PASSWORD.
// Optional: TURN_PORT, TURN_TLS=1, TURN_PROXY=http://127.0.0.1:3128.
//
// Usage:
//   node examples/basic-udp.js <peer-ip> <peer-port> [message]

const { TurnUDX } = require('..')

async function main () {
  const [, , host, portText, ...messageParts] = process.argv
  const port = Number(portText)
  if (!host || !Number.isInteger(port)) {
    throw new Error('Usage: node examples/basic-udp.js <peer-ip> <peer-port> [message]')
  }

  const udx = TurnUDX.fromEnv()
  const socket = udx.createSocket()
  socket.on('error', (error) => console.error('socket error:', error.message))
  socket.on('message', (buffer, peer) => {
    console.log(`reply from ${peer.host}:${peer.port}:`, buffer.toString())
  })

  await socket.bind(0)
  console.log('relayed address:', socket.address())
  await socket.send(Buffer.from(messageParts.join(' ') || 'hello'), port, host)

  setTimeout(() => socket.close(), 5000).unref()
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
