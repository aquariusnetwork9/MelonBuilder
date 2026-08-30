/**
 * Local proxy relay: hold the upstream credentials here, so nothing else has to.
 *
 * WHY THIS EXISTS. 6b6t gates a proxied account behind a verification page that must be opened from
 * the SAME IP the account connects through. That is easy to say and awkward to do:
 *
 *   - Windows' built-in proxy settings are HTTP only. There is no system-wide SOCKS5.
 *   - Chrome and Edge accept a SOCKS5 proxy but CANNOT do SOCKS5 username/password authentication,
 *     which every Webshare endpoint requires. Firefox can, but only Firefox.
 *   - The gate is per-(account, IP), not per-IP, so this is not a one-off. Each account behind each
 *     egress needs its own round, and it recurs on reconnects.
 *
 * So the credentials live here, on the machine that already has them, and the relay offers an
 * UNAUTHENTICATED listener per egress on the LAN. Any browser on any device can then use it, and
 * switching egress means changing a port number rather than re-entering a password.
 *
 * Each listener speaks BOTH protocols on one port, chosen by sniffing the first byte: 0x05 is a
 * SOCKS5 greeting, anything else is an HTTP request line. That halves the ports to remember, and it
 * means the same port works whether the client is Firefox (SOCKS5) or Windows' system proxy setting
 * (HTTP).
 *
 * THE SECURITY POSITION, STATED PLAINLY: these listeners take no credentials, so anyone who can
 * reach the port can use the upstream proxy. That is the entire point — an authenticated local proxy
 * would reintroduce the problem it exists to solve — but it means the bind address is the only thing
 * standing between a home LAN and an open proxy. It defaults to loopback and warns when widened.
 */
import { createServer, Socket, type Server } from 'node:net';
import { networkInterfaces } from 'node:os';

import { SocksClient } from 'socks';

import type { Logger } from '../logger.js';
import type { Egress } from './proxies.js';

export interface RelayOptions {
  /** Bind address. Loopback by default; 0.0.0.0 to reach it from another device on the LAN. */
  readonly host: string;
  /** First port. Each egress gets basePort + n, in sorted name order, so the mapping is stable. */
  readonly basePort: number;
  readonly egresses: Readonly<Record<string, Egress>>;
}

export interface RunningRelay {
  /** Egress name to the local port serving it. */
  readonly ports: ReadonlyMap<string, number>;
  close(): void;
}

/** Every non-loopback IPv4 address on this machine, so the operator can be told what to point at. */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) {
        out.push(address.address);
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Reading what the client asked for.
 * ---------------------------------------------------------------------------------------------- */

export interface Destination {
  readonly host: string;
  readonly port: number;
}

/**
 * Parse a SOCKS5 CONNECT request body (everything after the greeting).
 *
 * Returns null when the buffer is short — the caller keeps reading — and throws when it is
 * malformed, which is a different thing and must not be retried forever.
 */
export function parseSocks5Connect(buffer: Buffer): { destination: Destination; consumed: number } | null {
  if (buffer.length < 5) return null;
  if (buffer[0] !== 0x05) throw new Error('not a SOCKS5 request');
  if (buffer[1] !== 0x01) throw new Error('only CONNECT is supported');

  const type = buffer[3];
  let host: string;
  let offset: number;

  if (type === 0x01) {
    if (buffer.length < 10) return null;
    host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
    offset = 8;
  } else if (type === 0x03) {
    const length = buffer[4] as number;
    if (buffer.length < 5 + length + 2) return null;
    host = buffer.subarray(5, 5 + length).toString('utf8');
    offset = 5 + length;
  } else if (type === 0x04) {
    if (buffer.length < 22) return null;
    const parts: string[] = [];
    for (let i = 0; i < 16; i += 2) {
      parts.push(buffer.readUInt16BE(4 + i).toString(16));
    }
    host = parts.join(':');
    offset = 20;
  } else {
    throw new Error(`unsupported SOCKS5 address type ${String(type)}`);
  }

  return { destination: { host, port: buffer.readUInt16BE(offset) }, consumed: offset + 2 };
}

/**
 * Parse the head of an HTTP proxy request.
 *
 * CONNECT carries the destination in the request line. An ordinary absolute-form request (`GET
 * http://host/path`) carries it in the URL, and a plain relative request carries it in the Host
 * header — all three appear in practice, because a browser configured with a system HTTP proxy sends
 * absolute-form for http:// and CONNECT for https://.
 */
export function parseHttpRequest(head: string): { destination: Destination; isConnect: boolean } | null {
  const line = head.split(/\r?\n/, 1)[0] ?? '';
  const match = /^([A-Z]+)\s+(\S+)\s+HTTP\/\d\.\d$/.exec(line.trim());
  if (!match) return null;

  const [, method, target] = match as unknown as [string, string, string];
  if (method === 'CONNECT') {
    const [host, port] = splitHostPort(target, 443);
    return { destination: { host, port }, isConnect: true };
  }

  const absolute = /^https?:\/\/([^/]+)/i.exec(target);
  if (absolute?.[1]) {
    const [host, port] = splitHostPort(absolute[1], target.toLowerCase().startsWith('https') ? 443 : 80);
    return { destination: { host, port }, isConnect: false };
  }

  const hostHeader = /^host:\s*(\S+)\s*$/im.exec(head);
  if (hostHeader?.[1]) {
    const [host, port] = splitHostPort(hostHeader[1], 80);
    return { destination: { host, port }, isConnect: false };
  }
  return null;
}

function splitHostPort(value: string, fallbackPort: number): [string, number] {
  // Bracketed IPv6 first, or the colon split below would cut an address in half.
  const bracketed = /^\[(.+)\](?::(\d+))?$/.exec(value);
  if (bracketed) {
    return [bracketed[1] as string, bracketed[2] ? Number(bracketed[2]) : fallbackPort];
  }
  const index = value.lastIndexOf(':');
  if (index === -1 || value.indexOf(':') !== index) {
    return [value, fallbackPort];
  }
  return [value.slice(0, index), Number(value.slice(index + 1)) || fallbackPort];
}

/* ------------------------------------------------------------------------------------------------
 * The relay.
 * ---------------------------------------------------------------------------------------------- */

async function openUpstream(egress: Egress, destination: Destination): Promise<Socket> {
  const { socket } = await SocksClient.createConnection({
    proxy: {
      host: egress.host,
      port: egress.port,
      type: 5,
      ...(egress.username ? { userId: egress.username } : {}),
      ...(egress.password ? { password: egress.password } : {}),
    },
    command: 'connect',
    destination,
  });
  return socket;
}

function handleConnection(client: Socket, name: string, egress: Egress, log: Logger): void {
  let head = Buffer.alloc(0);
  let settled = false;

  const fail = (why: string): void => {
    if (!settled) log.debug(`${name}: ${why}`);
    settled = true;
    client.destroy();
  };

  const join = (upstream: Socket, preamble: Buffer | null, reply: Buffer | null): void => {
    settled = true;
    if (reply) client.write(reply);
    if (preamble && preamble.length > 0) upstream.write(preamble);
    client.pipe(upstream);
    upstream.pipe(client);
    // Destinations are never logged — this machine's rule is that positions and endpoints stay out
    // of logs, and a browsing history is exactly the kind of thing that leaks by accident.
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  };

  const onData = (chunk: Buffer): void => {
    if (settled) return;
    head = Buffer.concat([head, chunk]);

    try {
      if (head[0] === 0x05) {
        // --- SOCKS5 ---------------------------------------------------------------------------
        const methodCount = head[1];
        if (methodCount === undefined || head.length < 2 + methodCount) return;
        const greetingLength = 2 + methodCount;

        if (head.length === greetingLength) {
          // Answer the greeting with "no authentication" and wait for the CONNECT.
          client.write(Buffer.from([0x05, 0x00]));
          head = Buffer.alloc(0);
          return;
        }
        const request = parseSocks5Connect(head.subarray(greetingLength));
        if (!request) return;
        void handleSocks(request);
        return;
      }

      // --- HTTP ---------------------------------------------------------------------------------
      const text = head.toString('latin1');
      const endOfHead = text.indexOf('\r\n\r\n');
      if (endOfHead === -1 && head.length < 16_384) return;
      const parsed = parseHttpRequest(endOfHead === -1 ? text : text.slice(0, endOfHead));
      if (!parsed) return fail('unparseable HTTP request');
      void handleHttp(parsed, endOfHead === -1 ? head : head.subarray(endOfHead + 4));
    } catch (error) {
      fail(String(error));
    }
  };

  const handleSocks = async (request: { destination: Destination; consumed: number }): Promise<void> => {
    client.off('data', onData);
    try {
      const upstream = await openUpstream(egress, request.destination);
      // BND.ADDR/BND.PORT are reported as 0.0.0.0:0. Clients ignore them for CONNECT, and reporting
      // the real bound address would hand the caller the upstream's identity for no benefit.
      join(upstream, null, Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
    } catch (error) {
      client.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      fail(`upstream refused: ${String(error)}`);
    }
  };

  const handleHttp = async (
    parsed: { destination: Destination; isConnect: boolean },
    rest: Buffer,
  ): Promise<void> => {
    client.off('data', onData);
    try {
      const upstream = await openUpstream(egress, parsed.destination);
      if (parsed.isConnect) {
        join(upstream, null, Buffer.from('HTTP/1.1 200 Connection established\r\n\r\n', 'latin1'));
      } else {
        // Forward the request as received. Rewriting absolute-form to origin-form would be more
        // correct, but every server in practice accepts absolute-form, and rewriting risks mangling
        // a request this relay has no business understanding.
        join(upstream, head, null);
        void rest;
      }
    } catch (error) {
      client.write(Buffer.from('HTTP/1.1 502 Bad Gateway\r\n\r\n', 'latin1'));
      fail(`upstream refused: ${String(error)}`);
    }
  };

  client.on('data', onData);
  client.on('error', () => fail('client error'));
  client.setTimeout(120_000, () => fail('idle'));
}

export function startRelay(options: RelayOptions, log: Logger): RunningRelay {
  const names = Object.keys(options.egresses).sort();
  if (names.length === 0) {
    throw new Error('no egresses to relay — is proxies.json empty?');
  }

  const ports = new Map<string, number>();
  const servers: Server[] = [];

  names.forEach((name, index) => {
    const egress = options.egresses[name] as Egress;
    const port = options.basePort + index;
    const server = createServer((client) => handleConnection(client, name, egress, log));
    server.on('error', (error) => log.fail(`relay for ${name} failed`, error));
    server.listen(port, options.host);
    servers.push(server);
    ports.set(name, port);
  });

  if (options.host !== '127.0.0.1' && options.host !== 'localhost') {
    log.warn('these listeners require NO authentication — anyone who can reach them can use the');
    log.warn('upstream proxies. That is deliberate (browsers cannot do SOCKS5 auth) but it means the');
    log.warn('bind address is the only protection. Keep this on a trusted LAN, never port-forward it.');
  }

  return {
    ports,
    close: () => servers.forEach((server) => server.close()),
  };
}
