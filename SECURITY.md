# Security Policy

## Credentials

- Drime and Notion tokens belong only in a local `.env` (CLI) or `chrome.storage` (extension). `.env` is git-ignored.
- Tokens must never be logged, printed in error messages, committed, or sent anywhere other than the API they belong to.
- Unit tests and CI run fully offline and use no secrets.

## Reporting a vulnerability

Please report privately through GitHub Security Advisories:
**Security -> Report a vulnerability** on the [repository](https://github.com/vaddisrinivas/drime-notion/security/advisories/new).
Do not open a public issue for security problems. Include steps to reproduce and the affected version or commit.
