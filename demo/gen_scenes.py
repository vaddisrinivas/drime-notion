"""Generate the v0.3 feature scenes (terminal + card-grid layouts) in the demo's house style.
Run from the repo root:  python3 demo/gen_scenes.py
"""
from pathlib import Path

OUT = Path("demo/scenes")

HEAD = """<!DOCTYPE html><html><head><meta charset="utf-8"><style>
@import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;600;800;900&family=JetBrains+Mono:wght@400;500;600;700&display=swap');
*{margin:0;padding:0;box-sizing:border-box}
body{width:1920px;height:1080px;overflow:hidden;background:#0d0e12;
 background-image:radial-gradient(ellipse at 50% 40%,rgba(124,106,245,.14) 0%,transparent 55%),radial-gradient(ellipse at 85% 85%,rgba(79,139,255,.08) 0%,transparent 50%);
 font-family:'Inter',sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:34px}
.kick{font:700 18px 'JetBrains Mono',monospace;letter-spacing:3px;color:#7c6af5;text-transform:uppercase;opacity:0;animation:fu .5s ease .1s forwards}
.head{font-size:52px;font-weight:800;color:#e8ecf5;text-align:center;opacity:0;animation:fu .6s cubic-bezier(.16,1,.3,1) .25s forwards}
.head span{color:#7c6af5}
.term{width:1360px;border-radius:14px;background:#0f1116;box-shadow:0 30px 80px rgba(0,0,0,.55),0 0 0 1px rgba(255,255,255,.07);overflow:hidden;opacity:0;animation:ti .8s cubic-bezier(.16,1,.3,1) .45s forwards}
.bar{background:#1b1e26;padding:14px 18px;display:flex;gap:9px;align-items:center}
.bar i{width:13px;height:13px;border-radius:50%;display:inline-block}.r{background:#ff5f57}.y{background:#ffbd2e}.g{background:#28c940}
.bar .path{margin-left:14px;font:600 13px 'JetBrains Mono',monospace;color:#555}
.body{padding:28px 34px;font:500 21px 'JetBrains Mono',monospace;line-height:1.9}
.ln{opacity:0;white-space:pre}.p{color:#7c6af5}.c{color:#e8ecf5}.f{color:#fbbf24}.u{color:#4f8bff}.ok{color:#4ade80}.w{color:#fbbf24}.d{color:#7a8099}.hl{color:#c5d5ff;font-weight:600}.x{color:#f87171}
.grid{display:grid;gap:22px;width:1500px}
.card{background:#15171e;border:1px solid rgba(255,255,255,.08);border-radius:16px;padding:26px 28px;box-shadow:0 14px 44px rgba(0,0,0,.4);opacity:0}
.card .t{font-size:26px;font-weight:800;color:#e8ecf5;display:flex;gap:12px;align-items:center}
.card .t b{color:#7c6af5;font-size:28px}
.card .s{margin-top:10px;font-size:19px;color:#9aa3b8;line-height:1.45}
.card code{font:600 17px 'JetBrains Mono',monospace;color:#c5d5ff;background:rgba(124,106,245,.12);padding:2px 8px;border-radius:6px}
.shots{display:flex;gap:40px}
.shot{width:800px;border-radius:14px;overflow:hidden;box-shadow:0 30px 80px rgba(0,0,0,.55),0 0 0 1px rgba(255,255,255,.08);opacity:0}
.shot img{width:100%;display:block}
.cap{font:600 18px 'Inter';color:#9aa3b8;text-align:center;margin-top:12px}
.stats{display:flex;gap:30px}
.stat{background:#15171e;border:1px solid rgba(255,255,255,.08);border-radius:18px;padding:30px 40px;text-align:center;min-width:300px;opacity:0}
.stat .n{font:900 72px 'JetBrains Mono',monospace;background:linear-gradient(130deg,#c5d5ff,#7c6af5);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.stat .l{font-size:20px;color:#9aa3b8;margin-top:6px;font-weight:600}
@keyframes ti{from{opacity:0;transform:translateY(20px) scale(.985)}to{opacity:1;transform:none}}
@keyframes st{from{opacity:0;transform:translateX(-6px)}to{opacity:1;transform:none}}
@keyframes fu{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
@keyframes ci{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:none}}
</style></head><body>"""


def term(name, kick, head, lines, path="~/drime-notion", step=0.45, start=1.0):
    body = "".join(
        f'<div class="ln" style="animation:st .3s ease {start + i * step:.2f}s forwards">{l}</div>' for i, l in enumerate(lines)
    )
    html = (HEAD + f'<div class="kick">{kick}</div><div class="head">{head}</div>'
            f'<div class="term"><div class="bar"><i class="r"></i><i class="y"></i><i class="g"></i><span class="path">{path}</span></div>'
            f'<div class="body">{body}</div></div></body></html>')
    (OUT / name).write_text(html)


def grid(name, kick, head, cards, cols=3, start=0.9, step=0.22):
    cs = "".join(
        f'<div class="card" style="animation:ci .55s cubic-bezier(.16,1,.3,1) {start + i * step:.2f}s forwards">'
        f'<div class="t"><b>{ic}</b>{t}</div><div class="s">{s}</div></div>' for i, (ic, t, s) in enumerate(cards)
    )
    html = (HEAD + f'<div class="kick">{kick}</div><div class="head">{head}</div>'
            f'<div class="grid" style="grid-template-columns:repeat({cols},1fr)">{cs}</div></body></html>')
    (OUT / name).write_text(html)


def cmd(s):
    return f'<span class="p">$</span> <span class="c">{s}</span>'


F = lambda s: f'<span class="f">{s}</span>'
OK = '<span class="ok">&#10003;</span>'
W = '<span class="w">!</span>'

term("07-safe.html", "safe by default", "Plan first. <span>Resume anytime. Undo everything.</span>", [
    cmd(f"drime-notion migrate {F('--url')} <span class='u'>notion.site/Wiki</span> {F('--dry-run')}"),
    f'  <span class="d">would migrate</span> <span class="hl">1 page &middot; 1 database &middot; 8 rows (8 with bodies)</span>',
    cmd(f"drime-notion migrate {F('--url')} <span class='u'>notion.site/Wiki</span>"),
    f'  <span class="d">[&#9608;&#9608;&#9608;&#9608;&#9608;&#9608;&#9608;&#9608;&#9608;&#9608;&#9617;&#9617;&#9617;] 7/10  ETA 4s</span>   <span class="w">^C</span> <span class="d">cancelled &mdash; progress saved</span>',
    cmd(f"drime-notion migrate {F('--url')} <span class='u'>notion.site/Wiki</span>"),
    f'  {OK} <span class="d">resumed &mdash; 0 duplicates &middot;</span> <span class="hl">verify: 10/10 block counts match</span>',
    cmd(f"drime-notion rollback {F('--yes')}"),
    f'  {OK} <span class="d">10 notes moved to Drime trash (recoverable)</span>',
])

term("08-sync.html", "stay in sync", "Edit anywhere. <span>Sync what changed.</span>", [
    cmd(f"drime-notion diff {F('--from')} notion {F('--page')} <span class='u'>Team-Wiki</span> {F('--two-way')}"),
    f'  <span class="hl">~ Roadmap</span>      <span class="d">changed in Notion   (+3 blocks)</span>',
    f'  <span class="hl">~ Onboarding</span>   <span class="d">changed in Drime    (+1 block)</span>',
    f'  <span class="x">! Pricing</span>      <span class="d">edited on both sides &rarr; conflict</span>',
    cmd(f"drime-notion sync {F('--from')} notion {F('--page')} <span class='u'>Team-Wiki</span> {F('--two-way')} {F('--on-conflict')} skip"),
    f'  {OK} <span class="d">pushed Roadmap &middot; pulled Onboarding &middot;</span> <span class="w">Pricing skipped, reported</span>',
    cmd(f"drime-notion sync {F('--from')} notion {F('--page')} <span class='u'>Team-Wiki</span> {F('--watch')} {F('--interval')} 300"),
    f'  <span class="d">12:00 3 unchanged &middot; 12:05 1 updated &middot; 12:10 3 unchanged</span>',
])

grid("09-fidelity.html", "fidelity", "Not just text. <span>The structure comes too.</span>", [
    ("&#8644;", "Relations", "Linked databases become real Drime relation fields, self-relations included."),
    ("&#9638;", "Views", "Grid, board, gallery &mdash; with filters, sorts, grouping, hidden columns."),
    ("&#931;", "Formulas &amp; rollups", "Values carried; numeric columns stay numbers."),
    ("&#64;", "People &amp; mentions", "Person fields matched by email; page mentions point at the migrated page."),
    ("&#128206;", "Files &amp; PDFs", "Attachments re-hosted into Drime before Notion's links expire."),
    ("&#128172;", "Comments", "Each discussion kept as a callout with author and time."),
])

grid("10-formats.html", "beyond notion", "Bring everything in. <span>Take everything out.</span>", [
    ("&#8681;", "Markdown &amp; Obsidian", "Vaults with folders, <code>[[wikilinks]]</code>, front-matter, images &mdash; even <code>--as-database</code>."),
    ("&#8681;", "Confluence", "HTML space export or storage XML, zipped or not; attachments uploaded."),
    ("&#8681;", "Google Docs &amp; Evernote", "Docs HTML export and <code>.enex</code> notebooks with checklists and attachments."),
    ("&#8679;", "Markdown &amp; Obsidian", "Export a whole tree back to a vault, images downloaded."),
    ("&#8679;", "HTML", "Standalone pages, images inlined, relative links between them."),
    ("&#8679;", "PDF", "Print-quality PDFs via your local Chromium."),
])

# extension: real screenshots
img = OUT / "img"; img.mkdir(exist_ok=True)
for n in ("popup", "job"):
    (img / f"{n}.png").write_bytes(Path(f"packages/extension/store-assets/{n}.png").read_bytes())
(OUT / "11-extension.html").write_text(HEAD + """<div class="kick">browser extension</div>
<div class="head">Or never open a terminal. <span>Chrome &amp; Edge.</span></div>
<div class="shots">
 <div><div class="shot" style="animation:ci .7s cubic-bezier(.16,1,.3,1) .9s forwards"><img src="img/popup.png"></div><div class="cap">Paste any Notion or Drime link</div></div>
 <div><div class="shot" style="animation:ci .7s cubic-bezier(.16,1,.3,1) 1.4s forwards"><img src="img/job.png"></div><div class="cap">Whole-tree migration with cancel &amp; resume</div></div>
</div></body></html>""")

grid("12-everywhere.html", "use it anywhere", "One engine. <span>Every surface.</span>", [
    ("&#9002;_", "npm", "<code>npx drime-notion</code> &mdash; zero-dependency bundle."),
    ("&#9673;", "Single binary", "macOS, Linux, Windows &mdash; no Node required."),
    ("&#127866;", "Homebrew", "<code>brew install drime-notion</code>"),
    ("&#10022;", "MCP server", "Let Claude migrate, diff and back up for you."),
    ("&#9881;", "GitHub Action", "Nightly incremental Notion backup to Drime."),
    ("&#128214;", "Docs site", "Guides, CLI reference, fidelity matrix."),
], cols=3)

(OUT / "13-tested.html").write_text(HEAD + """<div class="kick">tested for real</div>
<div class="head">Every feature checked <span>against the real APIs.</span></div>
<div class="stats">""" + "".join(
    f'<div class="stat" style="animation:ci .6s cubic-bezier(.16,1,.3,1) {0.9 + i * 0.3:.1f}s forwards"><div class="n">{n}</div><div class="l">{l}</div></div>'
    for i, (n, l) in enumerate([("182", "offline tests"), ("17", "live Notion + Drime tests"), ("12", "real-browser extension tests"), ("0", "leftovers after cleanup")])
) + "</div></body></html>")
print("scenes written")
