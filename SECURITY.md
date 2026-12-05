# Security Policy

## Supported versions

This project is experimental and has not published a stable release. Security
fixes will be made on the default branch until a release policy is announced.

## Reporting a vulnerability

Please do not open a public issue containing credentials or exploit details
that would put users at risk. Use the repository's private vulnerability
reporting feature if it is enabled. If private reporting is unavailable,
open an issue asking for a private contact channel without including the
sensitive details.

## Credential safety

- Never commit TURN usernames/passwords, proxy credentials, or provider API
  keys.
- Prefer short-lived TURN credentials and TLS where available.
- Rotate credentials immediately if they are exposed in logs, issues, or
  packet captures.
