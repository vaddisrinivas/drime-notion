/** Portable UUID v4 — uses the Web Crypto API, which is a global in Node 18+,
 *  browsers, and extension service workers alike (no `node:crypto` import, so
 *  this module bundles cleanly for the extension). */
export const uuid = (): string => globalThis.crypto.randomUUID();
