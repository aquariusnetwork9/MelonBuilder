/**
 * Build the download page for the generated stash schematics.
 *
 * Every .litematic is embedded as a base64 data: URI, so the page is one self-contained file that
 * works from anywhere — the operator asked for this because the fleet runs on the home server and
 * the files are wanted on a laptop.
 */
import { readFile, writeFile } from 'node:fs/promises';

const DIR = 'out/schematics';
const OUT = 'out/stash-schematics.html';

const index = JSON.parse(await readFile(`${DIR}/index.json`, 'utf8'));
const TICK_RADIUS = 6;

const files = await Promise.all(
  index.map(async (m) => ({ ...m, b64: (await readFile(`${DIR}/${m.name}.litematic`)).toString('base64') })),
);

const n = (v) => v.toLocaleString('en-US');

/** A real chunk map: one square per chunk, centre chunk in redstone. */
function chunkMap(m) {
  const cells = [];
  const midX = (m.chunksX - 1) / 2;
  const midZ = (m.chunksZ - 1) / 2;
  for (let z = 0; z < m.chunksZ; z += 1) {
    for (let x = 0; x < m.chunksX; x += 1) {
      const centre = Math.abs(x - midX) < 0.75 && Math.abs(z - midZ) < 0.75;
      cells.push(`<i class="${centre ? 'c mid' : 'c'}"></i>`);
    }
  }
  return `<div class="map" style="--cols:${m.chunksX}" role="img"
    aria-label="${m.chunksX} by ${m.chunksZ} chunks, centre marked">${cells.join('')}</div>`;
}

const rows = files
  .map(
    (m) => `
  <article class="stash">
    <header class="head">
      <h2>${m.label}</h2>
      <p class="dubs"><span>${n(m.dubs)}</span> double chests</p>
    </header>

    <div class="viz">
      ${chunkMap(m)}
      <p class="cap">${m.chunksX} &times; ${m.chunksZ} chunks</p>
    </div>

    <dl class="specs">
      <div><dt>Footprint</dt><dd>${m.blocksX} &times; ${m.blocksZ} &times; ${m.height}</dd></div>
      <div><dt>Dupe stations</dt><dd>${m.chunks}</dd></div>
      <div><dt>Blocks total</dt><dd>${n(m.totalBlocks)}</dd></div>
      <div><dt>Walkway blocks</dt><dd>${n(m.walkwayBlocks)}</dd></div>
      <div><dt>&nbsp;&nbsp;quartz</dt><dd>${n(m.walkwayQuartz)}</dd></div>
      <div><dt>&nbsp;&nbsp;sea lantern</dt><dd>${n(m.walkwayLanterns)}</dd></div>
      <div><dt>Walkway levels</dt><dd>${m.levels.join(', ')}</dd></div>
    </dl>

    <div class="tick">
      <p class="tick-label">Chunk distance from centre</p>
      <div class="gauge" role="img" aria-label="${m.worstChunkDistance} of ${TICK_RADIUS} chunks">
        ${Array.from({ length: TICK_RADIUS }, (_, i) =>
          `<i class="${i < m.worstChunkDistance ? 'seg on' : 'seg'}"></i>`).join('')}
      </div>
      <p class="tick-value"><strong>${m.worstChunkDistance}</strong> of ${TICK_RADIUS} &mdash; fits</p>
    </div>

    <button class="dl" type="button" data-file="${m.name}.litematic">
      Download <span class="sz">${(m.bytes / 1024).toFixed(1)} KB</span>
    </button>
  </article>`,
  )
  .join('\n');

const html = `<title>MelonBank stash schematics &mdash; with walkways</title>
<style>
  :root {
    --ground: #eceeed;
    --surface: #ffffff;
    --edge: #d2d8d7;
    --ink: #171d20;
    --ink-soft: #5c6a6e;
    --redstone: #b02725;
    --lantern: #2b7f7d;
    --grid-off: #d8dedd;
    --shadow: 0 1px 2px rgba(23, 29, 32, .07), 0 8px 24px -12px rgba(23, 29, 32, .18);
    --mono: ui-monospace, "Cascadia Mono", "SF Mono", "Segoe UI Mono", "Roboto Mono", monospace;
    --sans: "Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --ground: #12181c;
      --surface: #1a2228;
      --edge: #2c383f;
      --ink: #eef2f0;
      --ink-soft: #93a4aa;
      --redstone: #e8524d;
      --lantern: #8fd3d0;
      --grid-off: #2c383f;
      --shadow: 0 1px 2px rgba(0, 0, 0, .4), 0 10px 30px -14px rgba(0, 0, 0, .7);
    }
  }
  :root[data-theme="dark"] {
    --ground: #12181c;
    --surface: #1a2228;
    --edge: #2c383f;
    --ink: #eef2f0;
    --ink-soft: #93a4aa;
    --redstone: #e8524d;
    --lantern: #8fd3d0;
    --grid-off: #2c383f;
    --shadow: 0 1px 2px rgba(0, 0, 0, .4), 0 10px 30px -14px rgba(0, 0, 0, .7);
  }

  body {
    margin: 0;
    background: var(--ground);
    color: var(--ink);
    font-family: var(--sans);
    line-height: 1.55;
    -webkit-font-smoothing: antialiased;
  }
  .wrap { max-width: 68rem; margin: 0 auto; padding: 3.5rem 1.25rem 5rem; }

  .masthead { display: flex; flex-direction: column; gap: .75rem; margin-bottom: 1rem; }
  .eyebrow {
    font-family: var(--mono); font-size: .75rem; letter-spacing: .14em;
    text-transform: uppercase; color: var(--lantern); margin: 0;
  }
  h1 {
    margin: 0; font-size: clamp(1.9rem, 4.5vw, 2.9rem); line-height: 1.1;
    font-weight: 650; letter-spacing: -.02em; text-wrap: balance;
  }
  .lede { margin: 0; max-width: 60ch; color: var(--ink-soft); font-size: 1.05rem; }

  .note {
    margin: 2.25rem 0 0; padding: 1.1rem 1.25rem;
    background: var(--surface); border: 1px solid var(--edge);
    border-left: 3px solid var(--redstone); border-radius: 4px;
  }
  .note h3 { margin: 0 0 .4rem; font-size: .95rem; letter-spacing: -.01em; }
  .note p { margin: 0; color: var(--ink-soft); font-size: .93rem; max-width: 68ch; }
  .note p + p { margin-top: .55rem; }

  .grid { display: grid; gap: 1rem; margin-top: 2rem;
          grid-template-columns: repeat(auto-fit, minmax(15.5rem, 1fr)); }

  .stash {
    display: flex; flex-direction: column; gap: 1rem;
    background: var(--surface); border: 1px solid var(--edge);
    border-radius: 5px; padding: 1.25rem; box-shadow: var(--shadow);
  }
  .head { display: flex; align-items: baseline; justify-content: space-between; gap: .5rem; }
  .head h2 {
    margin: 0; font-family: var(--mono); font-size: 1.5rem;
    font-weight: 600; letter-spacing: -.02em;
  }
  .dubs { margin: 0; font-size: .8rem; color: var(--ink-soft); text-align: right; }
  .dubs span {
    display: block; font-family: var(--mono); font-size: 1rem;
    font-variant-numeric: tabular-nums; color: var(--ink);
  }

  .viz { display: flex; flex-direction: column; align-items: center; gap: .5rem; }
  .map {
    display: grid; grid-template-columns: repeat(var(--cols), 1fr);
    gap: 2px; width: 100%; max-width: 11.5rem;
  }
  .map .c { aspect-ratio: 1; background: var(--grid-off); border-radius: 1px; }
  .map .mid { background: var(--redstone); }
  .cap {
    margin: 0; font-family: var(--mono); font-size: .72rem;
    letter-spacing: .06em; color: var(--ink-soft);
  }

  .specs { margin: 0; display: flex; flex-direction: column; gap: .3rem; font-size: .82rem; }
  .specs > div { display: flex; justify-content: space-between; gap: 1rem; align-items: baseline; }
  .specs dt { color: var(--ink-soft); white-space: pre; }
  .specs dd {
    margin: 0; font-family: var(--mono); font-variant-numeric: tabular-nums;
    text-align: right;
  }

  .tick { border-top: 1px solid var(--edge); padding-top: .85rem; display: grid; gap: .4rem; }
  .tick-label {
    margin: 0; font-size: .7rem; letter-spacing: .1em;
    text-transform: uppercase; color: var(--ink-soft);
  }
  .gauge { display: flex; gap: 3px; }
  .gauge .seg { height: 6px; flex: 1; background: var(--grid-off); border-radius: 1px; }
  .gauge .on { background: var(--lantern); }
  .tick-value { margin: 0; font-size: .78rem; color: var(--ink-soft); font-family: var(--mono); }
  .tick-value strong { color: var(--ink); }

  .dl {
    margin-top: auto; display: flex; align-items: center; justify-content: space-between;
    gap: .5rem; padding: .7rem .9rem; border-radius: 4px;
    background: var(--redstone); color: #fff; text-decoration: none;
    font-size: .9rem; font-weight: 600; letter-spacing: -.01em;
    transition: filter .15s ease;
  }
  .dl:hover { filter: brightness(1.08); }
  .dl:focus-visible { outline: 2px solid var(--lantern); outline-offset: 2px; }
  .sz { font-family: var(--mono); font-size: .75rem; font-weight: 400; opacity: .85; }

  .foot {
    margin-top: 3rem; padding-top: 1.25rem; border-top: 1px solid var(--edge);
    color: var(--ink-soft); font-size: .85rem;
  }
  .foot p { margin: 0 0 .5rem; max-width: 72ch; }
  .foot code {
    font-family: var(--mono); font-size: .82em;
    background: var(--ground); padding: .1em .35em; border-radius: 3px; border: 1px solid var(--edge);
  }
  button.dl { border: 0; font-family: inherit; cursor: pointer; width: 100%; }
  .dl.done { background: var(--lantern); color: #0d1417; }
  .lan { border-left-color: var(--lantern); }
  @media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
</style>

<script>
  /**
   * A data: URI in an <a download> is refused by the artifact sandbox — the operator clicked and got
   * nothing. Decoding to a Blob and clicking an object URL is the version that the sandbox permits;
   * if even that is blocked, the page points at the LAN server instead.
   */
  const FILES = ${JSON.stringify(Object.fromEntries(files.map((m) => [`${m.name}.litematic`, m.b64])))};

  document.addEventListener('click', (event) => {
    const button = event.target.closest('button.dl');
    if (!button) return;
    const filename = button.dataset.file;
    const b64 = FILES[filename];
    if (!b64) return;

    const raw = atob(b64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);

    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);

    const label = button.firstChild;
    label.textContent = 'Saved ';
    button.classList.add('done');
    setTimeout(() => { label.textContent = 'Download '; button.classList.remove('done'); }, 2500);
  });
</script>

<div class="wrap">
  <header class="masthead">
    <p class="eyebrow">MelonBank &middot; StashBuilder</p>
    <h1>Stash schematics, with walkways</h1>
    <p class="lede">
      Five sizes, each a tiling of the same 16&times;16 dupe station &mdash; 336 double chests per
      chunk. Every one now carries the walkway system: a staircase, a spine down each edge, and a
      catwalk on both sides of every tower band, lit every sixth block.
    </p>
  </header>

  <div class="note lan">
    <h3>If a download here does nothing</h3>
    <p>
      This page is sandboxed, and the sandbox can refuse to save a file. The home server is also
      serving these directly on the local network &mdash; open
      <code>http://10.0.0.142:8899/</code> on the laptop and click a file there. That path has no
      sandbox in the way.
    </p>
  </div>

  <div class="note">
    <h3>Why the walkways exist</h3>
    <p>
      The original schematics are a floor, twenty-one layers of chests and hoppers, and a ceiling
      &mdash; with nothing to stand on in between. A bot on the floor can reach about four layers up
      and then every remaining cell is unreachable. The fleet ran four and a half hours against that
      and placed nothing.
    </p>
    <p>
      Decks sit every four layers because that is what reach allows: standing on a deck puts you one
      block above it, and the fourth layer up is the last one inside a 4.0 block reach. Both sides of
      each band, because from one side the far row of the top layer sits 4.24 blocks away &mdash;
      just out of reach, and about 8% of the build.
    </p>
  </div>

  <div class="grid">
${rows}
  </div>

  <footer class="foot">
    <p>
      <strong>Centre marker.</strong> The middle of each footprint is marked in
      <code>redstone_block</code> &mdash; a short pillar off the floor and the nearest deck cell on
      every walkway level. The whole build is quartz and sea lanterns, so a white marker would be
      invisible. Stand there for the dupe: the gauge on each card is the worst-case chunk distance
      from that spot, against the 6-chunk tick radius that every station has to sit inside.
    </p>
    <p>
      <strong>Loading them.</strong> Drop the <code>.litematic</code> files into
      <code>.minecraft/schematics</code> and open them in Litematica. Each was written by this
      project's own writer and read back through its own reader, cell by cell, before being kept.
    </p>
    <p>
      <strong>Sizes.</strong> A size is a request, the tick radius is a limit &mdash; so each name is
      the nearest chunk rectangle that fits inside the radius, preferring margin over an exact match.
      19k lands on 7&times;8 and 40k on 11&times;11, which are the two layouts already built.
      The largest possible stash of this design is 13&times;13 &mdash; 169 stations, 56,784 dubs.
    </p>
  </footer>
</div>
`;

await writeFile(OUT, html);
console.log(`${OUT} — ${(html.length / 1024).toFixed(1)} KB, ${files.length} schematics embedded`);
