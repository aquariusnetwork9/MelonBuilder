/**
 * ONE DEDICATED RESIDENTIAL IP PER BOT.
 *
 * Two failures on this build trace to the exit IP and nothing else:
 *
 *   1. VERIFICATION GATES. 6b6t runs VPN/datacenter detection, and a flagged account gets a kick with
 *      a verify.enderdash URL that must be opened from the connection's own IP. bot_6 alone
 *      collected 60 of these — 30% of every disconnect in the log — because its egress was a
 *      datacenter proxy (and latterly a DEAD one).
 *   2. PER-IP ACCOUNT LIMIT. "You have reached your connected account limit" — 6b6t caps concurrent
 *      accounts per exit IP, so the workaround of forcing bots onto this machine's IP fights directly
 *      against running seven of them.
 *
 * Both dissolve if every bot leaves from its own residential address.
 *
 * THE PLAN ID IS LOAD-BEARING. This account holds two active Webshare plans: a 500-proxy `default`
 * (datacenter) pool, and a 20-proxy `isp` (static residential) pool. `/proxy/list/` returns the
 * subscription's plan — the datacenter one — so the residential set is invisible unless `plan_id` is
 * passed explicitly. Every proxy in the big pool is Leaseweb/M247/Hostpapa and friends; not one is a
 * consumer ISP, which is precisely what 6b6t is detecting.
 *
 * Writes proxies.json and fleet.json. Prints NO addresses and NO credentials — proxy names and
 * verdicts only, because this output goes into a terminal that ends up in logs.
 */
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import dotenv from 'dotenv';
import { SocksClient } from 'socks';
import { resolveMinecraftTarget } from '../dist/fleet/target.js';

dotenv.config();

const KEY = process.env.WEBSHARE_API_KEY;
const API = 'https://proxy.webshare.io/api/v2';
const APPLY = process.argv.includes('--apply');

if (!KEY) { console.error('no WEBSHARE_API_KEY in .env'); process.exit(1); }

/** The ISP (static residential) plan. Discovered from /subscription/plan/ where proxy_subtype==='isp'. */
async function residentialPlanId() {
  const r = await fetch(`${API}/subscription/plan/`, { headers: { Authorization: `Token ${KEY}` } });
  if (!r.ok) throw new Error(`subscription/plan/ returned HTTP ${r.status}`);
  const body = await r.json();
  const plans = body.results ?? [];
  const isp = plans.filter((p) => p.proxy_subtype === 'isp' && p.status === 'active');
  if (isp.length === 0) throw new Error('no ACTIVE isp plan on this account — nothing residential to assign');
  /* If several, take the one with the most proxies. */
  isp.sort((a, b) => (b.proxy_count ?? 0) - (a.proxy_count ?? 0));
  return isp[0];
}

async function listPlanProxies(planId) {
  const out = [];
  let url = `${API}/proxy/list/?mode=direct&plan_id=${planId}&page=1&page_size=100`;
  while (url) {
    const r = await fetch(url, { headers: { Authorization: `Token ${KEY}` } });
    if (!r.ok) throw new Error(`proxy/list returned HTTP ${r.status}`);
    const body = await r.json();
    out.push(...(body.results ?? []));
    url = body.next || null;
  }
  return out;
}

/** A real SOCKS5 tunnel to the game port — the only test that means anything. */
async function reaches(p, target) {
  const started = Date.now();
  try {
    const { socket } = await SocksClient.createConnection({
      proxy: { host: p.proxy_address, port: p.port, type: 5, userId: p.username, password: p.password },
      command: 'connect',
      destination: { host: target.host, port: target.port },
      timeout: 15000,
    });
    socket.destroy();
    return { ok: true, ms: Date.now() - started, error: null };
  } catch (e) {
    return { ok: false, ms: Date.now() - started, error: (e?.message ?? 'error').slice(0, 45) };
  }
}

const plan = await residentialPlanId();
console.log(`residential plan ${plan.id}: ${plan.proxy_count} proxies, ` +
  `${JSON.stringify(plan.proxy_countries)}, subtype=${plan.proxy_subtype}\n`);

const proxies = await listPlanProxies(plan.id);
console.log(`fetched ${proxies.length} residential proxy(ies)`);
const asns = new Map();
for (const p of proxies) asns.set(p.asn_name ?? '?', (asns.get(p.asn_name ?? '?') ?? 0) + 1);
console.log('ASNs: ' + [...asns].map(([a, n]) => `${a} x${n}`).join(', ') + '\n');

const target = await resolveMinecraftTarget(process.env.MC_HOST ?? 'play.6b6t.org',
  Number(process.env.MC_PORT ?? 25565));
console.log(`testing each against ${target.host}:${target.port} ...\n`);

const usable = [];
for (let i = 0; i < proxies.length; i += 1) {
  const p = proxies[i];
  const r = await reaches(p, target);
  const label = `res-${String(i + 1).padStart(2, '0')}`;
  console.log(`  ${label}  ${(p.city_name ?? '?').padEnd(14)} ${(p.asn_name ?? '?').slice(0, 22).padEnd(24)} ` +
    `${r.ok ? `OK ${r.ms}ms` : `FAIL ${r.error}`}`);
  if (r.ok && p.valid !== false) usable.push({ label, p });
}

console.log(`\n${usable.length} of ${proxies.length} residential proxies can reach 6b6t.`);

const fleet = JSON.parse(readFileSync('fleet.json', 'utf8'));
const accounts = fleet.accounts ?? [];
if (usable.length < accounts.length) {
  console.log(`WARNING: ${accounts.length} bots but only ${usable.length} working residential IPs — ` +
    'some bots would have to share, which is what the per-IP account cap punishes.');
}

/* Build the new proxies file from the residential set only. */
const store = { $comment: 'Residential (ISP plan) egresses, one per bot. Generated by scripts/assign-residential.mjs. NEVER COMMIT.' };
for (const { label, p } of usable) {
  store[label] = {
    id: String(p.id),
    host: p.proxy_address,
    port: p.port,
    username: p.username,
    password: p.password,
    type: 'socks5',
    source: `webshare-isp-plan-${plan.id}`,
  };
}

/* Assign deterministically: sorted account names to sorted labels, so a re-run is stable and a bot
   keeps its address across runs — a bot that changes IP every restart looks like a new device to the
   verification gate every time, which is the opposite of what we want. */
/**
 * THE ANCHOR STAYS DIRECT unless --all says otherwise.
 *
 * "Direct" is not a shared address — it is this machine's own residential connection, so the anchor
 * already satisfies one-IP-per-bot, and it is the only bot whose IP the operator can open a
 * verification link from without any indirection. Putting it behind a proxy adds a hop and a failure
 * mode to the one account every phase's work-probe depends on.
 */
const ALL = process.argv.includes('--all');
const assignment = [];
const names = accounts
  .filter((a) => ALL || a.role !== 'anchor')
  .map((a) => a.username)
  .sort();
names.forEach((name, i) => {
  const pick = usable[i % usable.length];
  if (pick) assignment.push({ name, egress: pick.label });
});
const kept = accounts.filter((a) => !ALL && a.role === 'anchor').map((a) => a.username);
if (kept.length > 0) console.log(`\nkeeping on direct (own residential IP, --all to override): ${kept.join(', ')}`);

console.log('\nassignment:');
for (const a of assignment) {
  const before = accounts.find((x) => x.username === a.name)?.egress ?? '?';
  console.log(`  ${a.name.padEnd(18)} ${String(before).padEnd(8)} ->  ${a.egress}`);
}

if (!APPLY) {
  console.log('\nDRY RUN — nothing written. Re-run with --apply to write proxies.json and fleet.json.');
  process.exit(0);
}

copyFileSync('proxies.json', 'proxies.json.bak');
copyFileSync('fleet.json', 'fleet.json.bak');
writeFileSync('proxies.json', `${JSON.stringify(store, null, 2)}\n`);
for (const a of assignment) {
  const acc = accounts.find((x) => x.username === a.name);
  if (acc) acc.egress = a.egress;
}
writeFileSync('fleet.json', `${JSON.stringify(fleet, null, 2)}\n`);
console.log('\nwrote proxies.json and fleet.json (backups: *.bak)');
