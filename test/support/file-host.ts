/** A tiny static file host (a fetch impl) for uploader tests; pass it as the
 *  fake Drime's `passthrough`. */
export function fileHost(files: Record<string, { body: Uint8Array | string; type: string; status?: number; length?: number }>): typeof fetch {
  return (async (input: any) => {
    const f = files[String(typeof input === "string" ? input : input.url)];
    if (!f) return new Response("missing", { status: 404 });
    const body = typeof f.body === "string" ? new TextEncoder().encode(f.body) : f.body;
    const headers: Record<string, string> = { "content-type": f.type };
    if (f.length !== undefined) headers["content-length"] = String(f.length);
    return new Response(body as BodyInit, { status: f.status ?? 200, headers });
  }) as typeof fetch;
}

export const FAKE_PDF = new TextEncoder().encode("%PDF-1.4\n% fake pdf\n%%EOF");
