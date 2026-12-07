/**
 * A small, tolerant HTML/XML tokenizer + tree builder (no dependencies).
 *
 * Good enough for exported documents (Confluence, Google Docs, ENML, ENEX):
 * void elements, implicit closes (p / li / td / tr / option ...), stray closing
 * tags, comments, CDATA, doctype, raw-text elements (script / style / textarea)
 * and HTML entities (named subset + numeric). Not a spec-complete HTML5 parser.
 */

export type HText = { type: "text"; text: string };
export type HElement = { type: "element"; tag: string; attrs: Record<string, string>; children: HNode[]; parent?: HElement };
export type HNode = HText | HElement;

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr", "basefont", "frame", "keygen"]);
const RAW = new Set(["script", "style", "textarea", "title", "xmp"]);

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ",
  mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“", rdquo: "”", bdquo: "„",
  laquo: "«", raquo: "»", copy: "©", reg: "®", trade: "™", bull: "•", middot: "·", times: "×", divide: "÷",
  deg: "°", plusmn: "±", para: "¶", sect: "§", euro: "€", pound: "£", yen: "¥", cent: "¢", larr: "←", rarr: "→",
  uarr: "↑", darr: "↓", harr: "↔", rArr: "⇒", lArr: "⇐", hArr: "⇔", le: "≤", ge: "≥", ne: "≠", asymp: "≈",
  infin: "∞", minus: "−", frac12: "½", frac14: "¼", frac34: "¾", sup2: "²", sup3: "³", micro: "µ", iexcl: "¡",
  iquest: "¿", shy: "­", zwj: "‍", zwnj: "‌", check: "✓", hearts: "♥", star: "☆", dagger: "†",
  auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß", eacute: "é", egrave: "è",
  ecirc: "ê", aacute: "á", agrave: "à", acirc: "â", iacute: "í", oacute: "ó", uacute: "ú", ntilde: "ñ", ccedil: "ç",
  Eacute: "É", aring: "å", oslash: "ø", aelig: "æ",
};

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/gi, (m, e: string) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return m;
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    const v = NAMED[e] ?? NAMED[e.toLowerCase()];
    return v !== undefined && (m.endsWith(";") || e in NAMED) ? v : m;
  });
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// elements that implicitly close an open <p>
const CLOSES_P = new Set(["address", "article", "aside", "blockquote", "details", "div", "dl", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "main", "nav", "ol", "p", "pre", "section", "table", "ul"]);

/** Parse HTML (or XML, with `xml: true` — no HTML implicit rules, case kept). */
export function parseHtml(src: string, opts: { xml?: boolean } = {}): HElement {
  const xml = !!opts.xml;
  const root: HElement = { type: "element", tag: "#root", attrs: {}, children: [] };
  const stack: HElement[] = [root];
  const top = () => stack[stack.length - 1];
  const addText = (t: string) => {
    if (!t) return;
    const kids = top().children;
    const last = kids[kids.length - 1];
    if (last && last.type === "text") last.text += t;
    else kids.push({ type: "text", text: t });
  };
  const closeTag = (tag: string) => {
    for (let k = stack.length - 1; k > 0; k--) {
      if (stack[k].tag === tag) { stack.length = k; return true; }
    }
    return false;
  };
  const inScope = (tags: string[], stopAt: string[]) => {
    for (let k = stack.length - 1; k > 0; k--) {
      if (tags.includes(stack[k].tag)) return k;
      if (stopAt.includes(stack[k].tag)) return -1;
    }
    return -1;
  };

  let i = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt < 0) { addText(decodeEntities(src.slice(i))); break; }
    if (lt > i) addText(decodeEntities(src.slice(i, lt)));
    i = lt;
    if (src.startsWith("<!--", i)) { const e = src.indexOf("-->", i + 4); i = e < 0 ? n : e + 3; continue; }
    if (src.startsWith("<![CDATA[", i)) { const e = src.indexOf("]]>", i + 9); addText(src.slice(i + 9, e < 0 ? n : e)); i = e < 0 ? n : e + 3; continue; }
    if (src[i + 1] === "!" || src[i + 1] === "?") { const e = src.indexOf(">", i); i = e < 0 ? n : e + 1; continue; }
    if (src[i + 1] === "/") {
      const m = /^<\/\s*([A-Za-z][\w:.-]*)\s*>/.exec(src.slice(i, i + 200));
      if (!m) { addText("<"); i++; continue; }
      const tag = xml ? m[1] : m[1].toLowerCase();
      if (!xml && tag === "p" && inScope(["p"], ["div", "td", "th", "li", "blockquote", "body"]) < 0) {
        top().children.push({ type: "element", tag: "p", attrs: {}, children: [] });
      } else if (!xml && tag === "br") {
        top().children.push({ type: "element", tag: "br", attrs: {}, children: [] });
      } else closeTag(tag);
      i += m[0].length;
      continue;
    }
    const m = /^<([A-Za-z][\w:.-]*)/.exec(src.slice(i, i + 100));
    if (!m) { addText("<"); i++; continue; }
    // attributes
    let j = i + m[0].length;
    const attrs: Record<string, string> = {};
    let selfClose = false;
    while (j < n) {
      while (j < n && /\s/.test(src[j])) j++;
      if (src[j] === ">") { j++; break; }
      if (src[j] === "/" && src[j + 1] === ">") { selfClose = true; j += 2; break; }
      const am = /^([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/.exec(src.slice(j, j + 4096));
      if (!am) { j++; continue; }
      const name = xml ? am[1] : am[1].toLowerCase();
      if (!(name in attrs)) attrs[name] = decodeEntities(am[2] ?? am[3] ?? am[4] ?? "");
      j += am[0].length;
    }
    i = j;
    const tag = xml ? m[1] : m[1].toLowerCase();
    if (!xml) {
      // implicit closes
      if (CLOSES_P.has(tag)) { const k = inScope(["p"], ["div", "td", "th", "li", "blockquote", "button", "body"]); if (k > 0) stack.length = k; }
      if (tag === "li") { const k = inScope(["li"], ["ul", "ol", "menu"]); if (k > 0) stack.length = k; }
      if (tag === "dt" || tag === "dd") { const k = inScope(["dt", "dd"], ["dl"]); if (k > 0) stack.length = k; }
      if (tag === "tr") { const k = inScope(["tr"], ["table"]); if (k > 0) stack.length = k; }
      if (tag === "td" || tag === "th") { const k = inScope(["td", "th"], ["table", "tr"]); if (k > 0) stack.length = k; }
      if (tag === "tbody" || tag === "thead" || tag === "tfoot") { const k = inScope(["tbody", "thead", "tfoot"], ["table"]); if (k > 0) stack.length = k; }
      if (tag === "option") { const k = inScope(["option"], ["select"]); if (k > 0) stack.length = k; }
    }
    const el: HElement = { type: "element", tag, attrs, children: [], parent: top() };
    top().children.push(el);
    if (selfClose || (!xml && VOID.has(tag))) continue;
    if (!xml && RAW.has(tag)) {
      const close = new RegExp(`</${tag}\\s*>`, "i");
      const rest = src.slice(i);
      const cm = close.exec(rest);
      const raw = cm ? rest.slice(0, cm.index) : rest;
      if (raw) el.children.push({ type: "text", text: tag === "title" || tag === "textarea" ? decodeEntities(raw) : raw });
      i += cm ? cm.index + cm[0].length : rest.length;
      continue;
    }
    stack.push(el);
  }
  return root;
}

// --- tiny query helpers --------------------------------------------------------

export function isEl(n: HNode | undefined, tag?: string): n is HElement {
  return !!n && n.type === "element" && (tag === undefined || n.tag === tag);
}

export function classes(el: HElement): string[] {
  return (el.attrs.class ?? "").split(/\s+/).filter(Boolean);
}
export function hasClass(el: HElement, c: string | RegExp): boolean {
  return classes(el).some((x) => (typeof c === "string" ? x === c : c.test(x)));
}

/** Depth-first search for elements matching a predicate. */
export function findAll(root: HNode, pred: (e: HElement) => boolean): HElement[] {
  const out: HElement[] = [];
  const walk = (n: HNode) => {
    if (n.type !== "element") return;
    if (pred(n)) out.push(n);
    for (const c of n.children) walk(c);
  };
  walk(root);
  return out;
}
export function findFirst(root: HNode, pred: (e: HElement) => boolean): HElement | undefined {
  let hit: HElement | undefined;
  const walk = (n: HNode): boolean => {
    if (n.type !== "element") return false;
    if (pred(n)) { hit = n; return true; }
    return n.children.some(walk);
  };
  walk(root);
  return hit;
}
export const byTag = (tag: string) => (e: HElement) => e.tag === tag;

/** Concatenated text content. */
export function textContent(n: HNode): string {
  if (n.type === "text") return n.text;
  if (n.tag === "br") return "\n";
  return n.children.map(textContent).join("");
}

/** Parse an inline `style` attribute into a lower-cased map. */
export function styleMap(el: HElement): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (el.attrs.style ?? "").split(";")) {
    const k = part.indexOf(":");
    if (k > 0) out[part.slice(0, k).trim().toLowerCase()] = part.slice(k + 1).trim().toLowerCase();
  }
  return out;
}
