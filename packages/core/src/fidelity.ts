/**
 * Fidelity report for a .drime.json envelope applied to a target.
 *
 * Reports (a) a block-type histogram of the body and (b) any degradations the
 * chosen target will apply, so the user sees exactly what carries over 1:1 and
 * what changes — no silent loss.
 */

type Target = "drime" | "notion";

export type Fidelity = {
  blocks: number;                   // total blocks (incl. nested)
  histogram: Record<string, number>;
  warnings: string[];               // human-readable degradation notes
};

function walk(blocks: any[], hist: Record<string, number>): number {
  let n = 0;
  for (const b of blocks ?? []) {
    const t = b?.type ?? "unknown";
    hist[t] = (hist[t] ?? 0) + 1;
    n++;
    if (Array.isArray(b?.children)) n += walk(b.children, hist);
  }
  return n;
}

export function fidelityReport(content: any[], to: Target): Fidelity {
  const histogram: Record<string, number> = {};
  const blocks = walk(content ?? [], histogram);
  const warnings: string[] = [];
  const has = (t: string) => (histogram[t] ?? 0) > 0;

  if (to === "notion") {
    // Single-page apply can't create the child entities a tree migrate does.
    if (has("subPage")) warnings.push(`${histogram.subPage} sub-page link(s): become placeholder paragraphs on a single-page apply — use \`migrate\` to recreate the full sub-page tree.`);
    if (has("inlineDatabase")) warnings.push(`${histogram.inlineDatabase} inline database(s): not recreated by apply — use \`import --from <db> --to notion\` or \`migrate\` for real databases.`);
    // Notion rejects a 1-column column_list; the writer flattens those inline.
    for (const b of content ?? []) {
      if (b?.type === "columnList") {
        const populated = (b.children ?? []).filter((c: any) => c?.type === "column" && (c.children?.length ?? 0) > 0).length;
        if (populated < 2) { warnings.push(`A column layout with ${populated} populated column(s) will be flattened (Notion needs >=2).`); break; }
      }
    }
  } else {
    // Drime supports every block the hub carries; nothing degrades structurally.
    if (has("subPage")) warnings.push(`${histogram.subPage} sub-page link(s): kept as links; sub-page bodies are only brought over by \`migrate\`.`);
  }

  // Both targets: body images with expiring source urls are re-hosted on apply,
  // so note it as a transform rather than a loss.
  if (has("image")) warnings.push(`${histogram.image} image(s): re-hosted to permanent ${to === "drime" ? "Drime" : "external"} urls.`);

  return { blocks, histogram, warnings };
}

/** One-line + indented summary for stderr/stdout. */
export function formatFidelity(f: Fidelity, to: Target): string {
  const types = Object.entries(f.histogram).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t}×${n}`).join(", ");
  const lines = [`fidelity → ${to}: ${f.blocks} block(s) [${types}]`];
  for (const w of f.warnings) lines.push(`  • ${w}`);
  if (!f.warnings.length) lines.push(`  • no degradations — full-fidelity transfer`);
  return lines.join("\n");
}
