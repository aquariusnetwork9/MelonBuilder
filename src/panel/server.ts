/**
 * The fleet panel: a small control surface reachable from another machine on the LAN.
 *
 * SECURITY. This thing can sign accounts in and holds proxy credentials, so unlike MelonBank's
 * dashboard — which is unauthenticated and therefore deliberately pinned to loopback — this one is
 * meant to be reachable from a laptop and so it authenticates. Three rules follow from that:
 *
 *   1. A token is REQUIRED. The server refuses to start without one, and refuses to bind anything
 *      other than loopback unless the token is long enough to be worth having.
 *   2. Comparison is constant-time. A token checked with === leaks its prefix to a patient attacker
 *      on the same network.
 *   3. Secrets never leave this process. Proxy passwords and the Webshare key are used here and
 *      described to the browser, never sent to it.
 *
 * It is still plain HTTP on a private network. Do not port-forward it.
 */
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import type { Logger } from '../logger.js';
import { hasCachedToken, login, type PendingCode } from '../fleet/auth.js';
import { pendingGates } from '../fleet/authgate.js';
import { loadRoster, type FleetAccount } from '../fleet/roster.js';
import {
  DIRECT,
  describeEgress,
  egressesNeeded,
  loadProxies,
  overloadedEgresses,
  planDistribution,
  saveProxies,
  type Egress,
  type ProxyStore,
} from '../fleet/proxies.js';
import { listProxies, redact, resolveMinecraftTarget, testSocks5 } from '../fleet/webshare.js';

export interface PanelOptions {
  readonly host: string;
  readonly port: number;
  readonly token: string;
  readonly rosterPath: string;
  readonly proxiesPath: string;
  readonly cacheDir: string;
  readonly webshareKey: string | undefined;
  /** Used only to prove a proxy can carry a real game connection. */
  readonly target: { host: string; port: number };
  /** 6b6t's cap on accounts sharing one IP. Applies to every account, ranked or not. */
  readonly accountsPerIp: number;
}

type LoginState =
  | { status: 'pending'; code: PendingCode }
  | { status: 'ok'; profileName: string }
  | { status: 'mismatch'; profileName: string }
  | { status: 'error'; error: string };

const pendingLogins = new Map<string, LoginState>();

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    // This page has no third-party anything, and nothing here should be framed or sniffed.
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  });
  res.end(payload);
}

/** Constant-time token comparison that does not leak length either. */
function tokenMatches(supplied: string, expected: string): boolean {
  const a = Buffer.from(supplied.padEnd(64).slice(0, 64), 'utf8');
  const b = Buffer.from(expected.padEnd(64).slice(0, 64), 'utf8');
  return timingSafeEqual(a, b) && supplied.length === expected.length;
}

function suppliedToken(req: IncomingMessage, url: URL): string {
  const header = req.headers['authorization'];
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim();
  }
  return url.searchParams.get('token') ?? '';
}

async function readBody(req: IncomingMessage, limitBytes = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > limitBytes) {
      throw new Error('request body too large');
    }
    chunks.push(buf);
  }
  if (total === 0) {
    return {};
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

interface AccountView {
  readonly username: string;
  readonly rank: string;
  readonly role: string;
  readonly egress: string;
  readonly egressDescription: string;
  readonly bootstrapped: boolean;
  readonly signedIn: boolean;
  readonly login: LoginState | null;
}

function accountView(account: FleetAccount, store: ProxyStore, cacheDir: string): AccountView {
  return {
    username: account.username,
    rank: account.rank,
    role: account.role,
    egress: account.egress,
    egressDescription: describeEgress(account.egress, store),
    bootstrapped: account.bootstrapped,
    signedIn: hasCachedToken(account.username, cacheDir),
    login: pendingLogins.get(account.username) ?? null,
  };
}

/** Rewrite one account's egress in the roster file, leaving everything else byte-for-byte alone. */
function setAccountEgress(rosterPath: string, username: string, egress: string): void {
  const { readFileSync, writeFileSync } = require('node:fs') as typeof import('node:fs');
  const parsed = JSON.parse(readFileSync(rosterPath, 'utf8')) as { accounts: Record<string, unknown>[] };
  const row = parsed.accounts.find((a) => String(a['username']).toLowerCase() === username.toLowerCase());
  if (!row) {
    throw new Error(`no account named "${username}" in the roster`);
  }
  row['egress'] = egress;
  writeFileSync(rosterPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
}

export function startPanel(opts: PanelOptions, log: Logger): { close: () => void } {
  if (opts.token.length < 16) {
    throw new Error(
      'PANEL_TOKEN must be at least 16 characters — this panel can sign accounts in and holds proxy ' +
        'credentials, so it is not safe to expose behind a weak token',
    );
  }

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

      if (!tokenMatches(suppliedToken(req, url), opts.token)) {
        // 404, not 401: an unauthenticated scanner learns nothing about what runs here.
        json(res, 404, { error: 'not found' });
        return;
      }

      try {
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(PAGE);
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/state') {
          const roster = loadRoster(opts.rosterPath);
          const store = loadProxies(opts.proxiesPath);
          const accounts = roster.accounts.map((a) => accountView(a, store, opts.cacheDir));
          // The cap applies to every account regardless of rank, so nothing is filtered out here.
          const assignments = roster.accounts.map((a) => ({ username: a.username, egress: a.egress }));
          const egresses = [DIRECT, ...Object.keys(store)];
          json(res, 200, {
            accounts,
            egresses,
            overloaded: overloadedEgresses(assignments, opts.accountsPerIp),
            accountsPerIp: opts.accountsPerIp,
            egressesNeeded: egressesNeeded(roster.accounts.length, opts.accountsPerIp),
            egressesAvailable: egresses.length,
            webshareConfigured: Boolean(opts.webshareKey),
            // Recurring, not one-time: the same IP re-triggers verification, sometimes on a plain
            // reconnect. Servicing these fast is the panel's most time-critical job.
            gates: pendingGates(Date.now()),
          });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/login') {
          const body = (await readBody(req)) as { username?: string };
          const username = String(body.username ?? '');
          const roster = loadRoster(opts.rosterPath);
          const account = roster.accounts.find((a) => a.username.toLowerCase() === username.toLowerCase());
          if (!account) {
            json(res, 400, { error: `no account named "${username}"` });
            return;
          }
          if (pendingLogins.get(account.username)?.status === 'pending') {
            json(res, 200, { started: false, reason: 'already waiting for approval' });
            return;
          }

          // Fire and forget: the device-code flow polls for minutes. The browser polls /api/state.
          void login(account.username, opts.cacheDir, log.child(account.username), (code) => {
            pendingLogins.set(account.username, { status: 'pending', code });
          })
            .then((result) => {
              pendingLogins.set(
                account.username,
                result.matched
                  ? { status: 'ok', profileName: result.profileName ?? account.username }
                  : { status: 'mismatch', profileName: result.profileName ?? '(unknown)' },
              );
            })
            .catch((error: unknown) => {
              pendingLogins.set(account.username, {
                status: 'error',
                error: error instanceof Error ? error.message : String(error),
              });
            });

          json(res, 200, { started: true });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/proxies') {
          if (!opts.webshareKey) {
            json(res, 400, { error: 'WEBSHARE_API_KEY is not set in .env' });
            return;
          }
          const proxies = await listProxies(opts.webshareKey);
          const store = loadProxies(opts.proxiesPath);
          const known = new Set(Object.values(store).map((e) => `${e.host}:${e.port}`));
          json(res, 200, {
            // Redacted: the browser gets enough to choose a proxy, never enough to use one.
            proxies: proxies.map((p) => ({ ...redact(p), assigned: known.has(`${p.address}:${p.port}`) })),
          });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/assign') {
          const body = (await readBody(req)) as { username?: string; proxyId?: string; direct?: boolean };
          const username = String(body.username ?? '');

          if (body.direct) {
            setAccountEgress(opts.rosterPath, username, DIRECT);
            json(res, 200, { ok: true, egress: DIRECT });
            return;
          }
          if (!opts.webshareKey) {
            json(res, 400, { error: 'WEBSHARE_API_KEY is not set in .env' });
            return;
          }

          const proxies = await listProxies(opts.webshareKey);
          const proxy = proxies.find((p) => p.id === String(body.proxyId ?? ''));
          if (!proxy) {
            json(res, 400, { error: 'that proxy is no longer in the Webshare account' });
            return;
          }

          // The egress name is derived from the account, so re-assigning replaces cleanly rather
          // than accumulating orphaned entries.
          const egressName = `ws-${username.toLowerCase()}`;
          const egress: Egress = {
            host: proxy.address,
            port: proxy.port,
            type: 'socks5',
            ...(proxy.username ? { username: proxy.username } : {}),
            ...(proxy.password ? { password: proxy.password } : {}),
            source: `webshare:${proxy.id}`,
          };
          const store = { ...loadProxies(opts.proxiesPath), [egressName]: egress };
          saveProxies(opts.proxiesPath, store);
          setAccountEgress(opts.rosterPath, username, egressName);
          log.info(`assigned ${username} to egress ${egressName}`);
          json(res, 200, { ok: true, egress: egressName });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/distribute') {
          const body = (await readBody(req)) as { apply?: boolean };
          const roster = loadRoster(opts.rosterPath);
          const store = loadProxies(opts.proxiesPath);
          const plan = planDistribution(
            roster.accounts.map((a) => ({ username: a.username, egress: a.egress })),
            [DIRECT, ...Object.keys(store)],
            opts.accountsPerIp,
          );

          if (body.apply) {
            for (const move of plan.moves) {
              setAccountEgress(opts.rosterPath, move.username, move.to);
              log.info(`moved ${move.username} from ${move.from} to ${move.to}`);
            }
          }
          json(res, 200, {
            applied: body.apply === true,
            moves: plan.moves,
            load: Object.fromEntries(plan.load),
            shortfall: plan.shortfall,
          });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/test') {
          const body = (await readBody(req)) as { egress?: string };
          const name = String(body.egress ?? '');
          if (name === DIRECT) {
            json(res, 200, { ok: true, ms: 0, error: null, note: 'direct needs no proxy test' });
            return;
          }
          const store = loadProxies(opts.proxiesPath);
          const egress = store[name];
          if (!egress) {
            json(res, 400, { error: `no egress named "${name}"` });
            return;
          }
          // A real SOCKS5 tunnel to the game port — the only thing that actually proves usability.
          // Resolved through SRV first, because the advertised host is behind Cloudflare and does
          // not listen on the game port; testing it directly fails against a working proxy.
          const target = await resolveMinecraftTarget(opts.target.host, opts.target.port);
          const result = await testSocks5(
            {
              host: egress.host,
              port: egress.port,
              ...(egress.username ? { username: egress.username } : {}),
              ...(egress.password ? { password: egress.password } : {}),
            },
            target,
          );
          json(res, 200, { ...result, target: `${target.host}:${target.port}`, viaSrv: target.viaSrv });
          return;
        }

        json(res, 404, { error: 'not found' });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        log.fail('panel request failed', error);
        json(res, 500, { error: detail });
      }
    })();
  });

  server.listen(opts.port, opts.host, () => {
    const shown = opts.host === '0.0.0.0' ? 'this machine on every interface' : opts.host;
    log.info(`fleet panel listening on ${shown}:${opts.port}`);
    log.info('open it with ?token=... appended, or send an Authorization: Bearer header');
    if (opts.host !== '127.0.0.1') {
      log.warn('the panel is reachable from the network — it is plain HTTP, so keep it off the internet');
    }
  });

  return { close: () => server.close() };
}

/* -------------------------------------------------------------------------- */
/* The page                                                                    */
/* -------------------------------------------------------------------------- */

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>StashBuilder fleet</title>
<style>
:root{--bg:#0f1115;--card:#171a21;--line:#272c36;--text:#e6e9ef;--dim:#9aa4b2;--ok:#4ade80;--warn:#fbbf24;--bad:#f87171;--accent:#60a5fa}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{padding:16px 20px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
h1{font-size:16px;margin:0;font-weight:600}
main{padding:20px;max-width:1100px;margin:0 auto}
section{margin-bottom:28px}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--dim);margin:0 0 10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:middle}
th{font-size:12px;color:var(--dim);font-weight:500}
tr:last-child td{border-bottom:none}
.tag{display:inline-block;padding:2px 7px;border-radius:999px;font-size:11px;border:1px solid var(--line)}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}.dim{color:var(--dim)}
button{background:#232833;color:var(--text);border:1px solid var(--line);border-radius:7px;padding:6px 11px;font:inherit;font-size:13px;cursor:pointer}
button:hover:not(:disabled){border-color:var(--accent)}
button:disabled{opacity:.45;cursor:default}
code{background:#0b0d11;padding:2px 6px;border-radius:5px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:22px;letter-spacing:.12em;color:var(--accent)}
.banner{padding:12px 14px;border-radius:9px;border:1px solid var(--line);margin-bottom:14px}
.banner.warn{border-color:#5a4711;background:#241d08}
.banner.bad{border-color:#5c2626;background:#241010}
.banner.gate{border-color:#1e4d6b;background:#0d2231}
select{background:#232833;color:var(--text);border:1px solid var(--line);border-radius:7px;padding:6px 9px;font:inherit;font-size:13px;max-width:100%}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
@media(max-width:640px){th:nth-child(3),td:nth-child(3){display:none}}
</style></head><body>
<header><h1>StashBuilder fleet</h1><div class="row"><span id="tick" class="dim"></span><button id="distribute">Spread across IPs</button><button id="refresh">Refresh</button></div></header>
<main>
  <div id="alerts"></div>
  <section><h2>Accounts</h2><div class="card"><table>
    <thead><tr><th>Account</th><th>Rank</th><th>Role</th><th>Signed in</th><th>Egress</th><th></th></tr></thead>
    <tbody id="accounts"><tr><td colspan="6" class="dim">loading…</td></tr></tbody>
  </table></div></section>
  <section><h2>Webshare proxies</h2><div class="card" id="proxywrap"><table>
    <thead><tr><th>Proxy</th><th>Location</th><th>Status</th><th>Assign to</th></tr></thead>
    <tbody id="proxies"><tr><td colspan="4" class="dim">not loaded — press Load</td></tr></tbody>
  </table></div><div class="row" style="margin-top:10px"><button id="loadproxies">Load proxies</button></div></section>
</main>
<script>
const token = new URLSearchParams(location.search).get('token') || '';
const api = async (path, opts = {}) => {
  const res = await fetch(path + (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token),
    { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || ('HTTP ' + res.status));
  return body;
};
let state = null;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]));

function loginCell(a) {
  if (a.login && a.login.status === 'pending') {
    const c = a.login.code;
    return '<div>Enter <span class="code">' + esc(c.userCode) + '</span></div>' +
           '<div class="dim">at <a href="' + esc(c.verificationUri) + '" target="_blank" rel="noreferrer">' + esc(c.verificationUri) + '</a></div>';
  }
  if (a.login && a.login.status === 'mismatch') return '<span class="bad">approved as ' + esc(a.login.profileName) + '</span>';
  if (a.login && a.login.status === 'error') return '<span class="bad">' + esc(a.login.error) + '</span>';
  if (a.signedIn) return '<span class="ok">cached</span>';
  return '<span class="dim">no token</span>';
}

function gateBanner(g) {
  const left = Math.max(0, Math.round((g.expiresAt - Date.now()) / 1000));
  const mins = Math.floor(left / 60), secs = String(left % 60).padStart(2, '0');
  return '<div class="banner gate"><div class="row" style="justify-content:space-between">' +
    '<div><b>' + esc(g.username) + '</b> is waiting on verification</div>' +
    '<div class="' + (left < 120 ? 'bad' : 'dim') + '">' + mins + ':' + secs + ' left</div></div>' +
    '<div style="margin-top:8px" class="row">' +
      '<span class="code">' + esc(g.code) + '</span>' +
      '<button data-copy="' + esc(g.code) + '">Copy code</button>' +
      (g.url ? '<a href="' + esc(g.url) + '" target="_blank" rel="noreferrer"><button>Open link</button></a>' : '') +
    '</div></div>';
}

function render() {
  const alerts = [];

  // Gates first and unmissable: a bot is blocked right now and the clock is running.
  for (const g of (state.gates || [])) alerts.push(gateBanner(g));

  for (const o of state.overloaded) {
    alerts.push('<div class="banner bad"><b>' + esc(o.egress) + '</b> carries ' + o.accounts.length +
      ' accounts (' + o.accounts.map(esc).join(', ') + '). 6b6t allows ' + state.accountsPerIp +
      ' per IP, for every account regardless of rank.</div>');
  }
  if (state.egressesAvailable < state.egressesNeeded) {
    alerts.push('<div class="banner warn">' + state.accounts.length + ' accounts at ' + state.accountsPerIp +
      ' per IP need <b>' + state.egressesNeeded + '</b> distinct IPs; ' + state.egressesAvailable +
      ' configured (including direct). Assign ' + (state.egressesNeeded - state.egressesAvailable) +
      ' more proxy/proxies below.</div>');
  }
  if (!state.webshareConfigured) alerts.push('<div class="banner warn">WEBSHARE_API_KEY is not set in .env, so proxies cannot be listed.</div>');
  document.getElementById('alerts').innerHTML = alerts.join('');

  document.getElementById('accounts').innerHTML = state.accounts.map((a) => {
    const opts = state.egresses.map((e) => '<option value="' + esc(e) + '"' + (e === a.egress ? ' selected' : '') + '>' + esc(e) + '</option>').join('');
    return '<tr><td><b>' + esc(a.username) + '</b>' + (a.bootstrapped ? ' <span class="tag ok">at site</span>' : '') + '</td>' +
      '<td>' + esc(a.rank) + '</td><td>' + esc(a.role) + '</td>' +
      '<td>' + loginCell(a) + '</td>' +
      '<td class="dim">' + esc(a.egressDescription) + '</td>' +
      '<td><div class="row">' +
        '<button data-login="' + esc(a.username) + '"' + (a.signedIn ? ' disabled' : '') + '>Sign in</button>' +
        '<button data-test="' + esc(a.egress) + '">Test</button>' +
      '</div></td></tr>';
  }).join('');
}

async function refresh() {
  try { state = await api('/api/state'); render(); document.getElementById('tick').textContent = new Date().toLocaleTimeString(); }
  catch (e) { document.getElementById('alerts').innerHTML = '<div class="banner bad">' + esc(e.message) + '</div>'; }
}

document.addEventListener('click', async (ev) => {
  const t = ev.target.closest('button');
  if (!t) return;
  try {
    if (t.dataset.login) { t.disabled = true; await api('/api/login', { method: 'POST', body: JSON.stringify({ username: t.dataset.login }) }); await refresh(); }
    if (t.dataset.test) { const before = t.textContent; t.textContent = 'testing…'; t.disabled = true;
      const r = await api('/api/test', { method: 'POST', body: JSON.stringify({ egress: t.dataset.test }) });
      t.textContent = r.ok ? 'ok ' + r.ms + 'ms' : 'failed'; t.title = r.error || r.note || '';
      setTimeout(() => { t.textContent = before; t.disabled = false; }, 6000); }
    if (t.dataset.assign) { t.disabled = true;
      const sel = document.querySelector('select[data-for="' + t.dataset.assign + '"]');
      await api('/api/assign', { method: 'POST', body: JSON.stringify({ username: sel.value, proxyId: t.dataset.assign }) });
      await refresh(); await loadProxies(); }
    if (t.dataset.copy) { await navigator.clipboard.writeText(t.dataset.copy); const b = t.textContent; t.textContent = 'copied'; setTimeout(() => { t.textContent = b; }, 1500); }
    if (t.id === 'refresh') await refresh();
    if (t.id === 'loadproxies') await loadProxies();
    if (t.id === 'distribute') {
      // Dry run first — moving an account changes the IP it connects from, which re-triggers
      // verification for it, so the operator confirms before anything is written.
      const plan = await api('/api/distribute', { method: 'POST', body: JSON.stringify({ apply: false }) });
      if (!plan.moves.length) { alert('Nothing to move — every account already fits within ' + state.accountsPerIp + ' per IP.'); return; }
      const summary = plan.moves.map((m) => '  ' + m.username + ': ' + m.from + ' -> ' + m.to).join('\\n');
      const warn = plan.shortfall > 0 ? '\\n\\n' + plan.shortfall + ' account(s) will NOT fit — add more proxies.' : '';
      if (!confirm('Move ' + plan.moves.length + ' account(s)?\\n\\n' + summary +
        '\\n\\nEach move changes that account\\'s IP, which will trigger verification for it again.' + warn)) return;
      await api('/api/distribute', { method: 'POST', body: JSON.stringify({ apply: true }) });
      await refresh();
    }
  } catch (e) { alert(e.message); t.disabled = false; }
});

async function loadProxies() {
  const body = await api('/api/proxies');
  const targets = state.accounts.map((a) => '<option value="' + esc(a.username) + '">' + esc(a.username) + '</option>').join('');
  document.getElementById('proxies').innerHTML = body.proxies.map((p) =>
    '<tr><td><code>' + esc(p.address) + ':' + p.port + '</code></td>' +
    '<td class="dim">' + esc([p.cityName, p.countryCode].filter(Boolean).join(', ') || '—') + '</td>' +
    '<td>' + (p.valid ? '<span class="ok">valid</span>' : '<span class="bad">invalid</span>') +
      (p.assigned ? ' <span class="tag">assigned</span>' : '') + '</td>' +
    '<td><div class="row"><select data-for="' + esc(p.id) + '">' + targets + '</select>' +
      '<button data-assign="' + esc(p.id) + '">Assign</button></div></td></tr>').join('')
    || '<tr><td colspan="4" class="dim">no proxies on the account</td></tr>';
}

refresh();
setInterval(refresh, 4000);
</script></body></html>`;
