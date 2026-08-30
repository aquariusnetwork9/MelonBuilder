/**
 * Webshare proxy list, and an empirical test of what a proxy actually speaks.
 *
 * SECRETS: the API key and every proxy password pass through here. Neither is ever logged, and
 * `redact()` exists so the panel can show which proxy is which without shipping credentials to a
 * browser. The full credentials only ever go into the gitignored proxies file on this machine.
 */
import { SocksClient } from 'socks';

const API_BASE = 'https://proxy.webshare.io/api/v2';

export interface WebshareProxy {
  readonly id: string;
  readonly username: string;
  readonly password: string;
  /** Per-proxy host, used in Webshare's "direct" mode. */
  readonly address: string;
  readonly port: number;
  readonly valid: boolean;
  readonly countryCode: string | null;
  readonly cityName: string | null;
}

/** Same proxy with the password removed, safe to send to a browser. */
export interface RedactedProxy {
  readonly id: string;
  readonly address: string;
  readonly port: number;
  readonly valid: boolean;
  readonly countryCode: string | null;
  readonly cityName: string | null;
  readonly username: string;
}

export function redact(proxy: WebshareProxy): RedactedProxy {
  const { password: _password, ...rest } = proxy;
  return rest;
}

interface RawProxy {
  id?: unknown;
  username?: unknown;
  password?: unknown;
  proxy_address?: unknown;
  port?: unknown;
  valid?: unknown;
  country_code?: unknown;
  city_name?: unknown;
}

function readProxy(raw: RawProxy): WebshareProxy | null {
  if (typeof raw.proxy_address !== 'string' || typeof raw.port !== 'number') {
    return null;
  }
  return {
    id: String(raw.id ?? `${raw.proxy_address}:${raw.port}`),
    username: typeof raw.username === 'string' ? raw.username : '',
    password: typeof raw.password === 'string' ? raw.password : '',
    address: raw.proxy_address,
    port: raw.port,
    valid: raw.valid !== false,
    countryCode: typeof raw.country_code === 'string' ? raw.country_code : null,
    cityName: typeof raw.city_name === 'string' ? raw.city_name : null,
  };
}

/**
 * List every proxy on the account, following pagination.
 *
 * `mode=direct` asks for the per-proxy address/port pairs rather than the shared backbone endpoint.
 * Those are the ones we want: a distinct address per bot is the whole point, since 6b6t caps
 * concurrent connections per IP and a shared backbone address would put the fleet back on one.
 */
export async function listProxies(apiKey: string, pageSize = 100): Promise<WebshareProxy[]> {
  const out: WebshareProxy[] = [];
  let url: string | null = `${API_BASE}/proxy/list/?mode=direct&page=1&page_size=${pageSize}`;

  while (url) {
    const response: Response = await fetch(url, {
      headers: { Authorization: `Token ${apiKey}` },
    });
    if (!response.ok) {
      // Deliberately does not include the body: an auth failure can echo the key back.
      throw new Error(
        response.status === 401
          ? 'Webshare rejected the API key (401) — check WEBSHARE_API_KEY'
          : `Webshare returned HTTP ${response.status} listing proxies`,
      );
    }
    const body = (await response.json()) as { results?: unknown; next?: unknown };
    if (Array.isArray(body.results)) {
      for (const raw of body.results) {
        const proxy = readProxy(raw as RawProxy);
        if (proxy) {
          out.push(proxy);
        }
      }
    }
    url = typeof body.next === 'string' && body.next.length > 0 ? body.next : null;
  }

  return out;
}

export interface ProxyTest {
  readonly ok: boolean;
  readonly ms: number;
  readonly error: string | null;
}

// Lives in target.ts so the session layer can use it without depending on this module. A proxy test
// that skips SRV times out against a perfectly good proxy and reads as the proxy blocking the game
// port — the wrong conclusion, and an expensive one, since it argues for replacing good hardware.
export { resolveMinecraftTarget } from './target.js';

/**
 * Prove a proxy can actually carry a Minecraft connection, by opening a SOCKS5 tunnel to the game
 * port and immediately closing it.
 *
 * This is a real connection, not a ping. Webshare's docs do not say which of their ports speak
 * SOCKS5 versus HTTP, and a proxy that answers on the wrong protocol fails at bot login in a way
 * that looks like a ban or a queue — so it is worth settling empirically, once, here.
 */
export async function testSocks5(
  proxy: { host: string; port: number; username?: string; password?: string },
  target: { host: string; port: number },
  timeoutMs = 12_000,
): Promise<ProxyTest> {
  const started = Date.now();
  try {
    const info = await Promise.race([
      SocksClient.createConnection({
        proxy: {
          host: proxy.host,
          port: proxy.port,
          type: 5,
          ...(proxy.username ? { userId: proxy.username } : {}),
          ...(proxy.password ? { password: proxy.password } : {}),
        },
        command: 'connect',
        destination: { host: target.host, port: target.port },
      }),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs),
      ),
    ]);
    info.socket.destroy();
    return { ok: true, ms: Date.now() - started, error: null };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, ms: Date.now() - started, error: detail };
  }
}
