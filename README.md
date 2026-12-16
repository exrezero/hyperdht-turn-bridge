# hyperdht-turn-bridge

[![CI](https://github.com/exrezero/hyperdht-turn-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/exrezero/hyperdht-turn-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](package.json)

Experimental Node.js transport that carries UDP packets — including
HyperDHT/UDX-style socket messages and reliable stream packets — through a
TURN allocation reached over TCP or TLS-over-TCP.

It is intended for restricted networks where outbound UDP is blocked but TCP
egress (directly or through an HTTP CONNECT proxy) is available.

> **Status: experimental.** The protocol implementation has been exercised
> against a real public HyperDHT network, but this package is new, has no
> published release yet, and should not be treated as a drop-in replacement
> for `udx-native` in production without more interoperability testing.

## Problem

HyperDHT and Hyperswarm normally communicate over UDP through UDX. Some
hosted shells, CI environments, corporate networks, and sandboxed agents
block UDP entirely. In those environments a DHT node cannot reach bootstrap
nodes or peers even when ordinary TCP/HTTPS traffic works.

TURN provides a relayed UDP address. If the TURN control connection itself
runs over TCP, an application can send and receive UDP payloads through the
relay without direct UDP egress.

## Architecture

```text
HyperDHT / application
        |
        | socket messages + UDX stream packets
        v
TurnUDX / TurnSocket
        |
        | TURN Send/Data indications
        v
TurnClient ---- TCP or TLS-over-TCP ----> TURN server ---- UDP ----> peers
        |
        +---- optional HTTP CONNECT proxy
```

Components:

- `TurnClient` — minimal RFC 5766 TURN client using long-term credentials.
  It implements Allocate, Refresh, CreatePermission, and Send/Data
  indications over TCP or TLS-over-TCP.
- `TurnUDX` — a small UDX-shaped transport. Each socket owns one TURN
  allocation; external socket messages are relayed as UDP payloads.
- `TurnStream` — a Duplex stream speaking the UDX wire packet format used by
  libudx peers, with cumulative ACKs, SACK blocks, out-of-order buffering,
  retransmission, heartbeats, and a bounded in-flight window.
- Loopback streams are paired in-process and do not use TURN.

No TURN server, bootstrap node, credential, or application-specific network
is built into the package.

## Install

This repository has not been published to npm yet. For local development:

```bash
git clone https://github.com/exrezero/hyperdht-turn-bridge.git
cd hyperdht-turn-bridge
npm test
```

Node.js 18 or newer is required. The package has no runtime dependencies.
HyperDHT is only needed for the optional integration example and is not a
dependency of this package.

## Quick start

Configure your own TURN server credentials through the environment:

```bash
export TURN_HOST=turn.example.com
export TURN_PORT=3478
export TURN_USERNAME='replace-me'
export TURN_PASSWORD='replace-me'
# Optional:
# export TURN_TLS=1
# export TURN_PROXY=http://127.0.0.1:3128
```

Send a UDP payload through the relay:

```js
const { TurnUDX } = require('hyperdht-turn-bridge')

const udx = TurnUDX.fromEnv()
const socket = udx.createSocket()

socket.on('message', (buffer, peer) => {
  console.log('reply from', peer, buffer.toString())
})
socket.on('error', (error) => console.error(error))

await socket.bind(0)
console.log('relayed address', socket.address())
await socket.send(Buffer.from('hello'), 9000, '203.0.113.10')
```

Use it as the transport for HyperDHT:

```js
const HyperDHT = require('hyperdht')
const { TurnUDX } = require('hyperdht-turn-bridge')

const dht = new HyperDHT({
  udx: TurnUDX.fromEnv()
  // bootstrap: [...] // supplied by your application if needed
})
```

See [`examples/basic-udp.js`](examples/basic-udp.js) and
[`examples/hyperdht.js`](examples/hyperdht.js).

## Configuration

`new TurnUDX({ turn: { ... } })` accepts:

| Option | Required | Default | Description |
| --- | --- | --- | --- |
| `host` | yes | — | TURN server hostname or IP address |
| `port` | no | `3478`, or `443` with TLS | TURN TCP port |
| `username` | yes | — | Long-term credential username |
| `password` | yes | — | Long-term credential password |
| `tls` | no | `false` | Wrap the TCP connection in TLS |
| `proxy` | no | `null` | HTTP CONNECT proxy URL |
| `requestedLifetime` | no | `600` | Requested allocation lifetime in seconds |
| `requestTimeoutMs` | no | `10000` | TURN request timeout |
| `connectTimeoutMs` | no | `10000` | TCP/proxy/TLS connect timeout |
| `software` | no | `hyperdht-turn-bridge` | STUN SOFTWARE attribute |
| `fingerprint` | no | `true` | Include STUN FINGERPRINT attributes |

`TurnUDX.fromEnv()` reads `TURN_HOST`, `TURN_PORT`, `TURN_USERNAME`,
`TURN_PASSWORD`, `TURN_TLS`, `TURN_PROXY` (or `HTTPS_PROXY`), and
`TURN_LIFETIME`.

Transport-level options:

```js
const udx = new TurnUDX({
  turn: { host, username, password },
  mtuPayload: 1100,
  windowPackets: 64
})
```

## Verified real-world use

On 5 December 2026, the prototype that this package was generalized from was
used from a UDP-blocked environment to:

- allocate a TURN relay over TCP through an HTTP CONNECT proxy;
- complete a HyperDHT lookup against a public network, receiving replies
  from bootstrap and other public peers;
- join a Hyperswarm topic, discover peers, establish multiple peer
  connections, and receive stream data;
- run an application using that transport until it reported public peers and
  a synced state.

Those checks prove the approach can work end to end. They do not prove
compatibility with every TURN server, HyperDHT version, NAT type, or network
policy. This project makes no claim about downloads, dependent packages,
contributors, or production adoption.

## Limitations

- Experimental API; it may change before a stable release.
- One TURN allocation is created per socket. Applications that create many
  sockets may hit TURN server allocation or bandwidth limits.
- TURN relaying adds latency and a central point of failure. It is a fallback
  for blocked UDP, not a performance optimization.
- ChannelData bindings are not implemented; Send/Data indications are used.
- The stream implementation is intentionally small. It does not implement
  every congestion-control, pacing, migration, or diagnostics feature of
  libudx.
- IPv4 peers are the primary tested path. IPv6 XOR address encoding/decoding
  is implemented, but relay behavior depends on the TURN server.
- DNS names are resolved locally before CreatePermission. Environments with
  synthetic DNS answers may need applications to supply reachable IP
  addresses for bootstrap peers.
- Short-lived TURN credentials must be renewed by the application. This
  package does not fetch credentials from any provider.
- Relayed traffic is visible to the TURN operator at the packet level.
  Application-layer encryption remains the application's responsibility.

## Security notes

- Never commit TURN credentials. Use environment variables or a secret
  manager, and prefer short-lived, scoped credentials.
- Prefer TLS (`tls: true`) when the TURN server supports it, especially over
  untrusted networks. Plain TURN-over-TCP does not encrypt the control
  connection or relayed payloads.
- An HTTP CONNECT proxy can observe connection metadata and, for plain TURN,
  relayed payloads. Only use proxies you trust.
- Treat relayed UDP input as untrusted network input. Validate application
  messages as you would with direct UDP.
- See [`SECURITY.md`](SECURITY.md) for vulnerability reporting guidance.

## Development

```bash
npm test
npm run check
```

Tests are offline and cover STUN framing/address codecs, configuration
validation, UDX packet/SACK encoding, reliable-receiver ordering, and
loopback stream behavior. Live TURN and HyperDHT checks require your own
credentials and network access and are intentionally not part of CI.

## Roadmap

- [ ] Publish the first tagged release and npm package once the API settles
- [ ] ChannelData bindings to reduce per-packet overhead
- [ ] Short-lived TURN credential renewal helpers
- [ ] More interoperability tests against public TURN servers and HyperDHT versions
- [ ] IPv6 relay verification against real TURN deployments

## Maintainer

Maintained by [@exrezero](https://github.com/exrezero). Issues and pull
requests are welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md). For security
reports, see [`SECURITY.md`](SECURITY.md).

## License

MIT. See [`LICENSE`](LICENSE).
