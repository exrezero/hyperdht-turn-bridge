'use strict'

// Optional integration example. Install HyperDHT in your own application:
//   npm install hyperdht
//
// TURN configuration comes from TURN_HOST, TURN_USERNAME and TURN_PASSWORD.
// Bootstrap nodes are intentionally supplied by the application, not baked
// into this package. Set HYPERDHT_BOOTSTRAP to a comma-separated host:port
// list if your deployment needs non-default bootstrap nodes.

const crypto = require('crypto')
const HyperDHT = require('hyperdht')
const { TurnUDX } = require('..')

async function main () {
  const bootstrap = (process.env.HYPERDHT_BOOTSTRAP || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)

  const dht = new HyperDHT({
    udx: TurnUDX.fromEnv(),
    ...(bootstrap.length ? { bootstrap } : {})
  })
  dht.on('error', (error) => console.error('dht error:', error.message))

  const topic = crypto.createHash('sha256').update('hyperdht-turn-bridge-example').digest()
  let replies = 0
  for await (const result of dht.lookup(topic)) {
    replies++
    console.log('lookup reply', replies, 'peers', result.peers?.length || 0)
    if (replies >= 5) break
  }
  console.log('lookup replies:', replies)
  await dht.destroy()
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
