# Contributing

Thanks for helping improve `hyperdht-turn-bridge`.

## Development setup

- Use Node.js 18 or newer.
- Run `npm test` and `npm run check` before opening a pull request.
- Keep tests offline. Live TURN or HyperDHT checks must use your own
  credentials and must not be required by CI.
- Never commit TURN credentials, proxy credentials, private keys, wallet
  data, or packet captures containing secrets.

## Changes

- Keep the package dependency-free unless a dependency is clearly justified.
- Document protocol or API changes in `README.md` and `CHANGELOG.md`.
- Add tests for codec, framing, reliability, and configuration changes.
- Be explicit about interoperability evidence: name the TURN server type,
  transport, and HyperDHT/UDX behavior tested without sharing credentials.

## Reporting bugs

Include the Node.js version, operating system, TURN transport (TCP or TLS),
whether a proxy was used, and a minimal reproduction with secrets removed.
