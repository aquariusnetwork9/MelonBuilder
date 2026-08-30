/**
 * RENDER A SCHEMATIC AS SOMETHING YOU CAN LOOK AT.
 *
 * Every argument about this build so far — the level-3 deck, the doubled catwalks, the stair rows,
 * whether the walkways actually connect — was settled by the operator flying to the spot and looking
 * at it. That is a slow and expensive way to review geometry, and it happens AFTER the fleet has
 * already laid the blocks. A .litematic on a download page does not help: you have to load it into a
 * client to see anything.
 *
 * So this renders the file itself. Top-down per layer, and a vertical section, in the browser, before
 * a single block is placed. The chunk grid is labelled in the operator's own scheme (A0 is the anchor
 * chunk, letters run south, numbers run west) because that is how they talk about the site.
 *
 * NO WORLD COORDINATES ARE EMITTED. Everything on the page is schematic-local or a chunk label; the
 * anchor's real position stays in the gitignored build file where it belongs.
 */
import { readdir, writeFile, mkdir } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { readLitematic, localIndex } from '../dist/plan/litematic.js';

const SRC = 'out/schematics';
const OUT = 'out/schematics/preview';

/** Block name -> one display class. Everything not listed reads as "other". */
const CLASS_OF = (name) => {
  /* UPPERCASE, because the run length that follows is base36 — 0-9a-z. A lowercase class char is a
     legal digit, so `c12` is ambiguous and the decoder silently tears the layer apart. */
  if (name === '' || name.endsWith('air')) return '.';
  if (name === 'quartz_block') return 'Q';
  if (name === 'sea_lantern') return 'L';
  if (name === 'chest') return 'C';
  if (name === 'hopper') return 'H';
  if (name === 'water') return 'W';
  if (name === 'redstone_block') return 'R';
  if (name === 'ladder') return 'D';
  if (name.endsWith('sign')) return 'S';
  return 'O';
};

const LEGEND = [
  ['Q', 'quartz block', '#e6eaed'],
  ['L', 'sea lantern', '#79ded2'],
  ['C', 'chest', '#c08344'],
  ['H', 'hopper', '#5b6874'],
  ['D', 'ladder', '#d8b06a'],
  ['W', 'water', '#2f6ea3'],
  ['R', 'redstone block', '#d6403a'],
  ['S', 'sign', '#8d6c40'],
  ['O', 'other', '#a06fc4'],
];

/** Run-length encode a layer as `<class><count>` pairs — air dominates, so this collapses hard. */
function encode(chars) {
  let out = '';
  let run = chars[0];
  let n = 1;
  for (let i = 1; i < chars.length; i += 1) {
    if (chars[i] === run) { n += 1; continue; }
    out += run + n.toString(36);
    run = chars[i];
    n = 1;
  }
  return out + run + n.toString(36);
}

async function digest(file) {
  const schem = await readLitematic(join(SRC, file));
  const region = schem.regions[0];
  const { size } = region;
  const names = region.palette.map((e) => String(e.Name ?? e.name ?? '').replace('minecraft:', ''));

  const layers = [];
  const counts = [];
  const raw = [];
  for (let y = 0; y < size.y; y += 1) {
    const chars = new Array(size.x * size.z);
    const tally = new Map();
    let i = 0;
    for (let z = 0; z < size.z; z += 1) {
      for (let x = 0; x < size.x; x += 1) {
        const cls = CLASS_OF(names[region.indices[localIndex(size, x, y, z)]] ?? '');
        chars[i] = cls;
        i += 1;
        if (cls !== '.') tally.set(cls, (tally.get(cls) ?? 0) + 1);
      }
    }
    layers.push(encode(chars));
    counts.push(Object.fromEntries(tally));
    raw.push(chars);
  }

  const total = new Map();
  for (const c of counts) for (const [k, v] of Object.entries(c)) total.set(k, (total.get(k) ?? 0) + v);

  return {
    name: basename(file, '.litematic'),
    size,
    /** localX 95 sits on the anchor and x grows EAST, so the west edge is local x = 0. */
    anchorAtMaxX: region.min.x < 0,
    layers,
    raw,
    counts,
    total: Object.fromEntries(total),
  };
}

function page(models) {
  const data = JSON.stringify(models);
  return `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Stash schematic viewer</title>
<style>
 :root{
   --bg:#0e1418; --panel:#151d23; --line:#26333c; --ink:#e7eef1; --dim:#8ea0a9;
   --accent:#e8524d; --focus:#8fd3d0;
   --mono:ui-monospace,"Cascadia Mono",Consolas,monospace;
 }
 *{box-sizing:border-box}
 body{margin:0;background:var(--bg);color:var(--ink);
      font:15px/1.55 "Segoe UI",system-ui,sans-serif}
 .wrap{max-width:78rem;margin:0 auto;padding:2rem 1.25rem 4rem;display:grid;gap:1.5rem}
 header{display:grid;gap:.35rem}
 h1{margin:0;font-size:1.45rem;letter-spacing:-.02em;text-wrap:balance}
 .sub{margin:0;color:var(--dim);font-size:.92rem}
 .bar{display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;
      background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:.85rem 1rem}
 label{color:var(--dim);font-size:.82rem;text-transform:uppercase;letter-spacing:.06em}
 select,button{background:#1c262d;color:var(--ink);border:1px solid var(--line);
               border-radius:4px;padding:.4rem .6rem;font:inherit;font-size:.9rem}
 button{cursor:pointer}
 button:hover,select:hover{border-color:var(--accent)}
 button[aria-pressed="true"]{border-color:var(--focus);color:var(--focus)}
 :focus-visible{outline:2px solid var(--focus);outline-offset:2px}
 input[type=range]{accent-color:var(--accent);flex:1;min-width:12rem}
 .val{font-family:var(--mono);font-variant-numeric:tabular-nums;min-width:2.5rem;text-align:right}
 .views{display:grid;gap:1.25rem;grid-template-columns:minmax(0,1fr)}
 @media(min-width:1000px){.views{grid-template-columns:minmax(0,3fr) minmax(0,2fr)}}
 figure{margin:0;background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:1rem;
        display:grid;gap:.6rem;min-width:0}
 figcaption{color:var(--dim);font-size:.82rem;display:flex;justify-content:space-between;gap:1rem}
 .scroll{overflow:auto;max-width:100%}
 canvas{display:block;image-rendering:pixelated;background:#0a0f12;border-radius:3px}
 .legend{display:flex;flex-wrap:wrap;gap:.5rem 1.1rem;font-size:.85rem;
         font-variant-numeric:tabular-nums}
 .legend span{display:flex;align-items:center;gap:.45rem}
 .sw{width:.85rem;height:.85rem;border-radius:2px;border:1px solid #0006}
 .n{font-family:var(--mono);color:var(--dim)}
 footer{color:var(--dim);font-size:.82rem;border-top:1px solid var(--line);padding-top:1rem}
 a{color:var(--focus)}
</style>
<div class="wrap">
<header>
 <h1>Stash schematic viewer</h1>
 <p class="sub">Plan view is north-up: <strong>+x east &rarr;</strong>, <strong>+z south &darr;</strong>.
   The anchor chunk <span class="n">A0</span> is the north-east corner; letters run south, numbers run west.</p>
</header>

<div class="bar">
 <label for="file">Schematic</label><select id="file"></select>
 <label for="layer">Layer Y</label><input type="range" id="layer" min="0" value="0">
 <span class="val" id="layerVal">0</span>
 <button id="ghost" aria-pressed="true">Ghost below</button>
 <button id="grid" aria-pressed="true">Chunk grid</button>
</div>

<div class="views">
 <figure>
  <figcaption><span>Plan &mdash; layer <span class="n" id="capY">0</span></span><span class="n" id="capCount"></span></figcaption>
  <div class="scroll"><canvas id="plan"></canvas></div>
  <div class="legend" id="legend"></div>
 </figure>
 <figure>
  <figcaption><span>Section &mdash; looking north, at row <span class="n" id="capZ">0</span></span>
    <span class="n">click the plan to move it</span></figcaption>
  <div class="scroll"><canvas id="sect"></canvas></div>
  <div class="legend"><span>Every deck this row passes through, floor to ceiling. The gaps are where a bot stands.</span></div>
 </figure>
</div>

<footer id="foot"></footer>
</div>
<script>
const MODELS = ${data};
const LEGEND = ${JSON.stringify(LEGEND)};
const COLOR = Object.fromEntries(LEGEND.map(([c,,hex]) => [c, hex]));
const NAME  = Object.fromEntries(LEGEND.map(([c,label]) => [c, label]));

const $ = (id) => document.getElementById(id);
let model = MODELS[0], y = 0, zRow = 0, showGhost = true, showGrid = true;
const cache = new Map();

function decode(rle) {
  const hit = cache.get(rle);
  if (hit) return hit;
  const out = [];
  let i = 0;
  while (i < rle.length) {
    const ch = rle[i]; i += 1;
    let num = '';
    // class chars are '.' and uppercase, counts are base36 (0-9a-z) — disjoint, so this is unambiguous
    while (i < rle.length && /[0-9a-z]/.test(rle[i])) { num += rle[i]; i += 1; }
    out.push([ch, parseInt(num, 36)]);
  }
  const flat = new Array(model.size.x * model.size.z);
  let p = 0;
  for (const [ch, n] of out) for (let k = 0; k < n; k += 1) flat[p++] = ch;
  cache.set(rle, flat);
  return flat;
}

function layerAt(yy) { return decode(model.layers[yy]); }
function at(yy, x, z) { return layerAt(yy)[z * model.size.x + x]; }

function drawPlan() {
  const c = $('plan'), g = c.getContext('2d');
  const { x: W, z: D } = model.size;
  const cell = Math.max(4, Math.min(10, Math.floor(900 / W)));
  c.width = W * cell; c.height = D * cell;
  g.fillStyle = '#0a0f12'; g.fillRect(0, 0, c.width, c.height);

  if (showGhost && y > 0) {
    const below = layerAt(y - 1);
    g.globalAlpha = 0.22;
    for (let z = 0; z < D; z += 1) for (let x = 0; x < W; x += 1) {
      const ch = below[z * W + x];
      if (ch === '.') continue;
      g.fillStyle = COLOR[ch] ?? '#888';
      g.fillRect(x * cell, z * cell, cell, cell);
    }
    g.globalAlpha = 1;
  }

  const cur = layerAt(y);
  for (let z = 0; z < D; z += 1) for (let x = 0; x < W; x += 1) {
    const ch = cur[z * W + x];
    if (ch === '.') continue;
    g.fillStyle = COLOR[ch] ?? '#888';
    g.fillRect(x * cell, z * cell, cell, cell);
  }

  if (showGrid) {
    g.strokeStyle = 'rgba(143,211,208,.28)'; g.lineWidth = 1;
    g.font = '10px ui-monospace,monospace'; g.textBaseline = 'top';
    for (let x = 0; x <= W; x += 16) { g.beginPath(); g.moveTo(x*cell+.5,0); g.lineTo(x*cell+.5,c.height); g.stroke(); }
    for (let z = 0; z <= D; z += 16) { g.beginPath(); g.moveTo(0,z*cell+.5); g.lineTo(c.width,z*cell+.5); g.stroke(); }
    g.fillStyle = 'rgba(143,211,208,.75)';
    for (let cz = 0; cz * 16 < D; cz += 1) for (let cx = 0; cx * 16 < W; cx += 1) {
      // numbers count chunks WEST of the anchor, which sits at the max-x edge
      const num = model.anchorAtMaxX ? Math.floor((W - 1) / 16) - cx : cx;
      g.fillText(String.fromCharCode(65 + cz) + num, cx * 16 * cell + 3, cz * 16 * cell + 2);
    }
  }

  // the section row being viewed
  g.fillStyle = 'rgba(232,82,77,.30)';
  g.fillRect(0, zRow * cell, c.width, cell);
}

function drawSection() {
  const c = $('sect'), g = c.getContext('2d');
  const { x: W, y: H } = model.size;
  const cell = Math.max(4, Math.min(9, Math.floor(700 / W)));
  c.width = W * cell; c.height = H * cell;
  g.fillStyle = '#0a0f12'; g.fillRect(0, 0, c.width, c.height);
  for (let yy = 0; yy < H; yy += 1) {
    const row = layerAt(yy);
    for (let x = 0; x < W; x += 1) {
      const ch = row[zRow * W + x];
      if (ch === '.') continue;
      g.fillStyle = COLOR[ch] ?? '#888';
      // y is up on screen, so invert
      g.fillRect(x * cell, (H - 1 - yy) * cell, cell, cell);
    }
  }
  g.fillStyle = 'rgba(232,82,77,.30)';
  g.fillRect(0, (H - 1 - y) * cell, c.width, cell);
}

function drawLegend() {
  const counts = model.counts[y];
  $('legend').innerHTML = LEGEND
    .filter(([ch]) => (model.total[ch] ?? 0) > 0)
    .map(([ch, label, hex]) =>
      '<span><i class="sw" style="background:' + hex + '"></i>' + label +
      ' <b class="n">' + (counts[ch] ?? 0).toLocaleString() + '</b></span>')
    .join('');
  const n = Object.values(counts).reduce((a, b) => a + b, 0);
  $('capCount').textContent = n.toLocaleString() + ' block(s) on this layer';
}

function render() {
  $('layerVal').textContent = y;
  $('capY').textContent = y;
  $('capZ').textContent = zRow;
  drawPlan(); drawSection(); drawLegend();
}

function pick(name) {
  model = MODELS.find((m) => m.name === name) ?? MODELS[0];
  cache.clear();
  y = Math.min(y, model.size.y - 1);
  zRow = Math.min(zRow, model.size.z - 1);
  $('layer').max = String(model.size.y - 1);
  const t = model.total;
  $('foot').innerHTML = '<strong>' + model.name + '</strong> &mdash; ' +
    model.size.x + ' &times; ' + model.size.y + ' &times; ' + model.size.z + ', ' +
    Object.values(t).reduce((a, b) => a + b, 0).toLocaleString() + ' blocks. ' +
    LEGEND.filter(([ch]) => t[ch]).map(([ch, label]) => t[ch].toLocaleString() + ' ' + label).join(', ') +
    '. <a href="/' + model.name + '.litematic" download>Download the file</a> &middot; <a href="/">all schematics</a>';
  render();
}

$('file').innerHTML = MODELS.map((m) => '<option>' + m.name + '</option>').join('');
$('file').onchange = (e) => pick(e.target.value);
$('layer').oninput = (e) => { y = Number(e.target.value); render(); };
$('ghost').onclick = (e) => { showGhost = !showGhost; e.currentTarget.setAttribute('aria-pressed', String(showGhost)); render(); };
$('grid').onclick = (e) => { showGrid = !showGrid; e.currentTarget.setAttribute('aria-pressed', String(showGrid)); render(); };
$('plan').onclick = (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  zRow = Math.max(0, Math.min(model.size.z - 1, Math.floor((e.clientY - r.top) / (r.height / model.size.z))));
  render();
};
addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    y = Math.max(0, Math.min(model.size.y - 1, y + (e.key === 'ArrowUp' ? 1 : -1)));
    $('layer').value = String(y); render(); e.preventDefault();
  }
});
pick(MODELS[0].name);
</script>`;
}

const only = process.argv.slice(2);
const files = (await readdir(SRC))
  .filter((f) => f.endsWith('.litematic'))
  .filter((f) => only.length === 0 || only.some((o) => f.includes(o)))
  .sort();

/**
 * DECODE IT BACK, exactly as the browser will.
 *
 * The point of this page is to review geometry before the fleet builds it, so a viewer that renders
 * something other than the file is worse than no viewer — it certifies a design nobody actually
 * looked at. The first cut had lowercase class chars and base36 counts, which share an alphabet:
 * `c12` parses as either "chest, 38 cells" or "chest, 1 cell, then 2 more classes", and the layer
 * silently tears. That is invisible on an air-heavy layer and obvious nowhere.
 */
function decodeCheck(rle, expect) {
  const out = new Array(expect.length);
  let i = 0;
  let p = 0;
  while (i < rle.length) {
    const ch = rle[i];
    i += 1;
    let num = '';
    while (i < rle.length && /[0-9a-z]/.test(rle[i])) { num += rle[i]; i += 1; }
    for (let k = 0; k < parseInt(num, 36); k += 1) out[p++] = ch;
  }
  if (p !== expect.length) return `length ${p} != ${expect.length}`;
  for (let k = 0; k < expect.length; k += 1) if (out[k] !== expect[k]) return `cell ${k}: ${out[k]} != ${expect[k]}`;
  return null;
}

const models = [];
for (const f of files) {
  const m = await digest(f);
  for (let y = 0; y < m.size.y; y += 1) {
    const bad = decodeCheck(m.layers[y], m.raw[y]);
    if (bad !== null) {
      console.error(`  ! ${m.name} layer ${y} does not round-trip — ${bad}`);
      process.exit(1);
    }
  }
  delete m.raw;
  models.push(m);
  console.log(`  ${m.name}: ${m.size.x}x${m.size.y}x${m.size.z}, ` +
    `${Object.values(m.total).reduce((a, b) => a + b, 0).toLocaleString()} blocks, round-trip OK`);
}

await mkdir(OUT, { recursive: true });
const html = page(models);
await writeFile(join(OUT, 'index.html'), html);
console.log(`\nwrote ${OUT}/index.html — ${(html.length / 1024).toFixed(0)} KB, ${models.length} schematic(s)`);
