/**
 * OPEN A 6b6t VERIFICATION LINK FROM THE BOT'S OWN IP.
 *
 * 6b6t flags an account and demands "the verification page must be opened from the same device as
 * your Minecraft connection" — meaning the same exit IP. That was easy when every bot shared this
 * machine's address: the operator clicked the link in their browser. It stopped being easy the moment
 * each bot got its own residential egress, which is also the moment four accounts got gated at once,
 * because a NEW IP is a NEW device as far as the check is concerned.
 *
 * A browser cannot help here — it would open the page from the house, not from the bot's proxy. So
 * fetch it through the SAME SOCKS proxy the account plays through. Same IP, same result.
 *
 * There is no `socks-proxy-agent` in this tree and no reason to add a dependency: the `socks` package
 * gives a raw tunnelled socket, and Node's own TLS can be handed that socket directly.
 *
 * Prints codes and verdicts. Never prints proxy addresses or credentials.
 */
import { readFileSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import tls from 'node:tls';
import { SocksClient } from 'socks';

const fleet = JSON.parse(readFileSync('fleet.json', 'utf8'));
const proxies = JSON.parse(readFileSync('proxies.json', 'utf8'));

/** Scrape the newest pending verification code per account out of the logs. */
function pendingCodes() {
  const found = new Map(); // account -> {code, at}
  const RE = /open (https:\/\/verify\.[a-z.]+\/c\/([A-Z0-9]+))/;
  for (const f of readdirSync('logs')) {
    if (!f.endsWith('.log')) continue;
    let text;
    try { text = readFileSync(`logs/${f}`, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const m = RE.exec(line);
      if (!m) continue;
      /* "<account> must be verified" appears on the same line */
      const who = /blocks|chests|hoppers\s+(\S+) must be verified/.exec(line)
        ?? /\s(\S+) must be verified/.exec(line);
      const account = who ? who[1] : null;
      const at = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(line.trim());
      if (!account) continue;
      const stamp = at ? Date.parse(at[1]) : 0;
      const prev = found.get(account);
      if (!prev || stamp >= prev.at) found.set(account, { url: m[1], code: m[2], at: stamp });
    }
  }
  return found;
}

/** HTTPS GET over a SOCKS5 tunnel — the whole point is that the request leaves the proxy's IP. */
async function getThroughProxy(url, proxy) {
  const u = new URL(url);
  const { socket } = await SocksClient.createConnection({
    proxy: {
      host: proxy.host, port: Number(proxy.port), type: 5,
      userId: proxy.username, password: proxy.password,
    },
    command: 'connect',
    destination: { host: u.hostname, port: 443 },
    timeout: 20000,
  });

  return await new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, servername: u.hostname }, () => {
      secure.write(
        `GET ${u.pathname}${u.search} HTTP/1.1\r\n` +
        `Host: ${u.hostname}\r\n` +
        'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36\r\n' +
        'Accept: text/html,application/xhtml+xml\r\n' +
        'Connection: close\r\n\r\n',
      );
    });
    let body = '';
    secure.setTimeout(25000, () => { secure.destroy(); reject(new Error('timeout')); });
    secure.on('data', (d) => { body += d.toString(); });
    secure.on('end', () => resolve(body));
    secure.on('error', reject);
  });
}

const pending = pendingCodes();
if (pending.size === 0) {
  console.log('no pending verification codes found in logs/');
  process.exit(0);
}

const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));
console.log(`${pending.size} account(s) with a verification code\n`);

for (const [account, info] of pending) {
  if (only.length > 0 && !only.includes(account)) continue;
  const acc = (fleet.accounts ?? []).find((a) => a.username === account);
  if (!acc) { console.log(`${account.padEnd(18)} not in fleet.json — skipped`); continue; }

  if (acc.egress === 'direct') {
    console.log(`${account.padEnd(18)} code ${info.code}  -> egress is DIRECT: open this in your browser on this machine:`);
    console.log(`${''.padEnd(18)}   ${info.url}`);
    continue;
  }
  const proxy = proxies[acc.egress];
  if (!proxy) { console.log(`${account.padEnd(18)} egress ${acc.egress} missing from proxies.json`); continue; }

  process.stdout.write(`${account.padEnd(18)} code ${info.code}  via ${acc.egress} ... `);
  try {
    const res = await getThroughProxy(info.url, proxy);
    const status = /^HTTP\/[\d.]+ (\d+)/.exec(res)?.[1] ?? '???';
    const text = res.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 160);
    const good = /verified|success|complete|thank/i.test(res);
    console.log(`HTTP ${status} ${good ? '— looks VERIFIED' : ''}`);
    if (!good) console.log(`${''.padEnd(18)}   page said: ${text}`);
  } catch (e) {
    console.log(`FAILED: ${(e?.message ?? 'error').slice(0, 60)}`);
  }
}
