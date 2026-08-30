/**
 * Tiny LAN file server for the generated schematics.
 *
 * The artifact page embeds the files as data: URIs, which the artifact sandbox refuses to download.
 * This is the guaranteed path: the laptop opens the home server's LAN address and pulls the files
 * over plain HTTP.
 *
 * It serves EXACTLY the files in out/schematics and nothing else — the path is looked up in a map
 * built at startup, so there is no path to traverse and no way to reach .env, fleet.json, logs, or
 * anything else on this machine.
 */
import { createServer } from 'node:http';
import { readdir, readFile, stat } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

const DIR = 'out/schematics';
const PORT = Number(process.env.PORT ?? 8899);

const names = (await readdir(DIR)).filter((f) => f.endsWith('.litematic'));
const allowed = new Map(names.map((f) => [`/${f}`, join(DIR, f)]));

const sizes = new Map();
for (const [route, path] of allowed) sizes.set(route, (await stat(path)).size);

/**
 * The layer viewer, if make-preview.mjs has been run. Served as its own route so the file list stays
 * the plain download page it has always been — reviewing geometry and grabbing the file are two
 * different jobs and the operator does them at different times.
 */
let viewer = null;
try {
  viewer = await readFile(join(DIR, 'preview', 'index.html'));
} catch { /* no preview generated — the download list still works on its own */ }

const page = `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>MelonBank stash schematics</title>
<style>
 body{margin:0;background:#12181c;color:#eef2f0;font:16px/1.6 "Segoe UI",system-ui,sans-serif}
 .w{max-width:44rem;margin:0 auto;padding:3rem 1.25rem}
 h1{font-size:1.6rem;margin:0 0 .25rem;letter-spacing:-.02em}
 p.sub{margin:0 0 2rem;color:#93a4aa}
 ul{list-style:none;padding:0;margin:0;display:grid;gap:.6rem}
 a{display:flex;justify-content:space-between;align-items:center;gap:1rem;
   padding:.9rem 1.1rem;background:#1a2228;border:1px solid #2c383f;border-radius:5px;
   color:#eef2f0;text-decoration:none}
 a:hover{border-color:#e8524d}
 a:focus-visible{outline:2px solid #8fd3d0;outline-offset:2px}
 .n{font-family:ui-monospace,"Cascadia Mono",monospace}
 .s{color:#93a4aa;font-size:.85rem;font-variant-numeric:tabular-nums}
 footer{margin-top:2rem;color:#93a4aa;font-size:.85rem}
 code{background:#1a2228;border:1px solid #2c383f;border-radius:3px;padding:.1em .35em}
</style>
<div class="w">
<h1>Stash schematics, with walkways</h1>
<p class="sub">Right-click &rarr; Save, or just click. Drop them in <code>.minecraft/schematics</code>.</p>
${viewer === null ? '' : '<p class="sub"><a href="/view" style="color:#8fd3d0">Open the layer viewer</a> &mdash; every layer top-down and in section, before anything gets built.</p>'}
<ul>
${[...allowed.keys()]
  .sort()
  .map((r) => `<li><a href="${r}" download><span class="n">${r.slice(1)}</span><span class="s">${(sizes.get(r) / 1024).toFixed(1)} KB</span></a></li>`)
  .join('\n')}
</ul>
<footer>Served from the home server on the local network only.</footer>
</div>`;

createServer(async (req, res) => {
  const route = decodeURIComponent((req.url ?? '/').split('?')[0]);
  if (route === '/' || route === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page);
    return;
  }
  if ((route === '/view' || route === '/view/') && viewer !== null) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(viewer);
    return;
  }
  const path = allowed.get(route);
  if (!path) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-disposition': `attachment; filename="${route.slice(1)}"`,
  });
  res.end(await readFile(path));
}).listen(PORT, '0.0.0.0', () => {
  const addrs = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
  console.log(`serving ${allowed.size} schematic(s) on port ${PORT}`);
  for (const a of addrs) console.log(`   http://${a}:${PORT}/`);
});
