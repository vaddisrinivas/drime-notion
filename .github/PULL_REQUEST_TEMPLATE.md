## What and why

<!-- One or two sentences. Link the issue. -->

## Checklist

- [ ] Conventional commit title (`feat(core): ...`, `fix(cli): ...`) - release-please uses it for versioning
- [ ] `npm run typecheck && npm test` pass
- [ ] New behaviour has an offline test in `test/unit/`; live tests (`test/live/`) clean up after themselves
- [ ] `packages/core` still has no `node:*` imports
- [ ] Docs / CLI help updated (`npm run docs:cli` regenerates the CLI reference)
- [ ] No tokens, `.env` files or private page content in the diff
