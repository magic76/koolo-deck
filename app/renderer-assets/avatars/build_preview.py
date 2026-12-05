#!/usr/bin/env python3
"""Generate a single-file HTML preview of every *.png in this folder.

Embeds each PNG as base64 so the output is fully portable. Renders each
sprite as static zoomed frames AND as live animations matching the real
crew-deck CSS (working/thinking/idle/done states).

Usage:
    python3 build_preview.py
    # → opens ./preview.html in default browser
"""
import base64
import html
import sys
import webbrowser
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE / "preview.html"

pngs = sorted((p for p in HERE.glob("*.png")), key=lambda p: p.stat().st_mtime, reverse=True)
if not pngs:
    sys.exit("no .png files in this folder")

items = []
for p in pngs:
    data = base64.b64encode(p.read_bytes()).decode("ascii")
    items.append({"name": p.stem, "src": f"data:image/png;base64,{data}"})

js_items = ",\n".join(
    f'    {{ name: {html.escape(it["name"])!r}, src: {html.escape(it["src"])!r} }}'
    for it in items
)

html_doc = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>Avatar sprite preview</title>
<style>
  :root {{
    --bg:#1a1a1a; --panel:#222; --border:#333; --fg:#ddd; --muted:#888;
    --accent:#9cf; --success:#4a9;
  }}
  body {{ background:var(--bg); color:var(--fg); font:13px/1.4 system-ui,sans-serif; padding:16px; margin:0; }}
  h1 {{ font-size:16px; margin:0 0 12px; }}
  .bar {{ display:flex; gap:10px; align-items:center; margin-bottom:16px; flex-wrap:wrap; }}
  select, button {{ background:#2a2a2a; color:var(--fg); border:1px solid #444; border-radius:4px; padding:5px 9px; font:inherit; }}
  button {{ cursor:pointer; }}
  button.active {{ background:var(--accent); color:#000; border-color:var(--accent); }}

  .stage {{
    background:
      repeating-conic-gradient(#444 0% 25%, #2a2a2a 0% 50%) 0 0/16px 16px,
      #2a2a2a;
    border:1px solid #444; padding:20px; border-radius:8px; margin-bottom:18px;
    display:flex; flex-direction:column; align-items:center; gap:10px;
  }}
  .stage-name {{ color:var(--accent); font-family:ui-monospace,Menlo,monospace; }}
  .stage-state {{ color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.08em; }}

  /* Sprite viewport — matches crew-deck's .avatar-sprite exactly:
     32x64 viewport, 192x128 background-size (2x the 96x64 sheet),
     steps(6) walk cycle on row 0, image-rendering:pixelated.
     Here we 2x the viewport (64x128) so detail reads on a retina page. */
  .avatar-sprite {{
    width:64px; height:128px;
    background-repeat:no-repeat;
    background-size:384px 256px;
    background-position:0 0;
    image-rendering:pixelated;
    image-rendering:-moz-crisp-edges;
  }}
  .avatar-sprite.working {{ animation:avatar-walk 0.6s steps(6) infinite; }}
  .avatar-sprite.thinking {{ animation:avatar-walk 1.1s steps(6) infinite; filter:brightness(0.95); }}
  .avatar-sprite.idle {{ animation:avatar-walk 2.8s steps(6) infinite; filter:brightness(0.92); }}
  .avatar-sprite.done {{ filter:drop-shadow(0 0 8px var(--success)); }}
  @keyframes avatar-walk {{
    from {{ background-position:0 0; }}
    to   {{ background-position:-384px 0; }}
  }}

  .grid {{ display:grid; grid-template-columns:repeat(auto-fill,minmax(180px,1fr)); gap:12px; }}
  .card {{ background:var(--panel); border:1px solid var(--border); border-radius:6px; padding:10px; }}
  .card:hover {{ border-color:var(--accent); }}
  .card-name {{ color:var(--accent); font-weight:600; font-family:ui-monospace,Menlo,monospace; margin-bottom:8px; cursor:pointer; }}
  .card-name:hover {{ text-decoration:underline; }}
  .card-row {{ display:flex; gap:10px; align-items:flex-start; }}
  .zoom {{ font-size:10px; color:var(--muted); text-transform:uppercase; letter-spacing:.05em; }}
  .frame {{
    background:
      repeating-conic-gradient(#444 0% 25%, #2a2a2a 0% 50%) 0 0/16px 16px,
      #2a2a2a;
    border:1px solid #444; display:inline-block; line-height:0;
  }}
  .frame.x1 img {{ width:96px; height:64px; image-rendering:pixelated; display:block; }}
  .dims {{ margin-top:6px; font-size:11px; color:var(--muted); font-family:ui-monospace,monospace; }}
</style></head>
<body>
<h1>{len(pngs)} sprites · live animation preview</h1>

<div class="bar">
  <label class="zoom" for="picker">Pick sprite:</label>
  <select id="picker"></select>
  <button data-state="working" class="active">working (0.6s)</button>
  <button data-state="thinking">thinking (1.1s)</button>
  <button data-state="idle">idle (2.8s)</button>
  <button data-state="done">done (static)</button>
</div>

<div class="stage">
  <div class="stage-state" id="stage-state">working</div>
  <div class="avatar-sprite working" id="stage-sprite"></div>
  <div class="stage-name" id="stage-name"></div>
</div>

<div class="grid" id="grid"></div>

<script>
const ITEMS = [
{js_items}
];

const picker = document.getElementById('picker');
const stageSprite = document.getElementById('stage-sprite');
const stageName = document.getElementById('stage-name');
const stageState = document.getElementById('stage-state');
const grid = document.getElementById('grid');

ITEMS.forEach(it => {{
  const opt = document.createElement('option');
  opt.value = it.src;
  opt.textContent = it.name;
  picker.appendChild(opt);
}});

function setSprite(src, name) {{
  stageSprite.style.backgroundImage = `url(${{src}})`;
  stageName.textContent = name;
}}

function setState(s) {{
  stageSprite.className = 'avatar-sprite ' + s;
  stageState.textContent = s;
  document.querySelectorAll('.bar button').forEach(b => {{
    b.classList.toggle('active', b.dataset.state === s);
  }});
}}

picker.addEventListener('change', () => {{
  const it = ITEMS.find(x => x.src === picker.value);
  if (it) setSprite(it.src, it.name);
}});

document.querySelectorAll('.bar button').forEach(b => {{
  b.addEventListener('click', () => setState(b.dataset.state));
}});

ITEMS.forEach(it => {{
  const card = document.createElement('div');
  card.className = 'card';
  card.innerHTML = `
    <div class="card-name">${{it.name}}</div>
    <div class="card-row">
      <div class="zoom">1x<div class="frame x1"><img src="${{it.src}}"/></div></div>
    </div>
    <div class="dims">loading…</div>
  `;
  // Click anywhere on card → load to stage + keep current state animation
  card.addEventListener('click', () => {{
    picker.value = it.src;
    setSprite(it.src, it.name);
  }});
  const img = new Image();
  img.onload = () => {{ card.querySelector('.dims').textContent = `${{img.width}} × ${{img.height}}`; }};
  img.src = it.src;
  grid.appendChild(card);
}});

if (ITEMS[0]) setSprite(ITEMS[0].src, ITEMS[0].name);
</script>
</body></html>
"""

OUT.write_text(html_doc)
print(f"wrote {OUT} ({len(pngs)} sprites)")
webbrowser.open(f"file://{OUT}")
