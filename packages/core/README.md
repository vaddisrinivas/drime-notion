# @drime-notion/core

Portable Notion <-> Drime engine: canonical IR, block/database mappers, the `.drime.json` hub format, and fetch-only network clients. No `node:*` imports, so it runs in Node, browsers and extension service workers.

```ts
import { DrimeClient, NotionPublicSource, pageToDrimeJson } from "@drime-notion/core";
```

See https://github.com/vaddisrinivas/drime-notion
