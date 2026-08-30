/**
 * Where a Minecraft client actually connects.
 *
 * THIS IS NOT OPTIONAL WHEN PROXYING. minecraft-protocol performs its SRV lookup *inside* its own
 * default `connect` implementation (node_modules/minecraft-protocol/src/client/tcp_dns.js). Supply
 * a custom `connect` — which every proxied session does — and that lookup never runs, so the tunnel
 * is opened to whatever hostname the config names.
 *
 * For 6b6t that is fatal and silent: `6b6t.org` resolves to Cloudflare edge addresses which do not
 * listen on the game port and drop the connection rather than refusing it. The bot hangs until the
 * stale-connection watchdog fires, and the symptom looks like a dead proxy or a ban rather than a
 * missing DNS lookup. The real host is `play.6b6t.org`, from the SRV record.
 */
export interface GameTarget {
  readonly host: string;
  readonly port: number;
  readonly viaSrv: boolean;
}

/**
 * Resolve `_minecraft._tcp.<host>`, falling back to the literal host and port.
 *
 * Only attempted when the port is the default 25565 and the host is a name rather than a literal
 * address — the same conditions minecraft-protocol uses, so a proxied connection resolves to
 * exactly what an unproxied one would.
 */
export async function resolveMinecraftTarget(host: string, port: number): Promise<GameTarget> {
  const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
  if (port !== 25565 || isIpLiteral || host === 'localhost') {
    return { host, port, viaSrv: false };
  }
  try {
    const { resolveSrv } = await import('node:dns/promises');
    const records = await resolveSrv(`_minecraft._tcp.${host}`);
    // Lowest priority wins; highest weight breaks the tie. minecraft-protocol just takes the first
    // record, but ordering it costs nothing and matches what a real client does.
    const best = records.sort((a, b) => a.priority - b.priority || b.weight - a.weight)[0];
    if (best) {
      return { host: best.name, port: best.port, viaSrv: true };
    }
  } catch {
    // No SRV record is entirely normal — most servers have none. Fall through to the literal host.
  }
  return { host, port, viaSrv: false };
}
