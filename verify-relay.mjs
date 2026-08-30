/**
 * Offline proof of the egress relay's request parsers.
 *
 * The relay stands between a browser and a proxy holding real credentials, and it decides where each
 * connection is sent by parsing bytes a client controls. A parser that reads the destination wrongly
 * does not fail loudly — it quietly connects somewhere else, which is the worst possible behaviour
 * for a component whose entire job is "make this request come from that exact IP".
 *
 * Both parsers are pure, so the wire formats are pinned here rather than discovered against a live
 * browser. No hostname below is real.
 */
import { parseHttpRequest, parseSocks5Connect } from './dist/fleet/egressrelay.js';

let passed = 0;
let failed = 0;
const ok = (label, condition) => {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}`);
  }
};
const eq = (label, actual, expected) =>
  ok(
    actual === expected ? label : `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    actual === expected,
  );
const throws = (label, fn, mustMention) => {
  let message = null;
  try {
    fn();
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  if (message === null) ok(`${label} (did not throw)`, false);
  else if (mustMention && !message.toLowerCase().includes(mustMention.toLowerCase()))
    ok(`${label} (message lacks "${mustMention}": ${message})`, false);
  else ok(label, true);
};

console.log('\n[1. SOCKS5 CONNECT]');
{
  // VER CMD RSV ATYP=1 | 203.0.113.9 | port 443
  const ipv4 = Buffer.from([0x05, 0x01, 0x00, 0x01, 203, 0, 113, 9, 0x01, 0xbb]);
  const parsed = parseSocks5Connect(ipv4);
  eq('an IPv4 destination parses', parsed?.destination.host, '203.0.113.9');
  eq('...with its port', parsed?.destination.port, 443);
  eq('...and reports how many bytes it used', parsed?.consumed, 10);

  const name = 'verify.example.invalid';
  const domain = Buffer.concat([
    Buffer.from([0x05, 0x01, 0x00, 0x03, name.length]),
    Buffer.from(name, 'utf8'),
    Buffer.from([0x01, 0xbb]),
  ]);
  eq('a domain destination parses', parseSocks5Connect(domain)?.destination.host, name);
  eq('...with its port', parseSocks5Connect(domain)?.destination.port, 443);

  const ipv6 = Buffer.concat([
    Buffer.from([0x05, 0x01, 0x00, 0x04]),
    Buffer.from([0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
    Buffer.from([0x01, 0xbb]),
  ]);
  ok('an IPv6 destination parses', parseSocks5Connect(ipv6)?.destination.host.includes('2001'));

  /**
   * A SHORT BUFFER IS NOT AN ERROR. TCP delivers whatever it has; a domain request routinely arrives
   * split across reads. Returning null tells the caller to keep reading — throwing here would drop
   * perfectly good connections at random depending on packet boundaries, which is the kind of bug
   * that only shows up under load and looks like a flaky network.
   */
  eq('a truncated header asks for more bytes', parseSocks5Connect(ipv4.subarray(0, 6)), null);
  eq('an empty buffer asks for more bytes', parseSocks5Connect(Buffer.alloc(0)), null);
  eq('a domain cut mid-name asks for more', parseSocks5Connect(domain.subarray(0, 12)), null);

  // Malformed IS an error, and must be distinguishable from incomplete or the caller waits forever.
  throws('a non-SOCKS5 version is rejected', () => parseSocks5Connect(Buffer.from([0x04, 0x01, 0x00, 0x01, 1, 2, 3, 4, 0, 80])), 'SOCKS5');
  throws('BIND and UDP are rejected', () => parseSocks5Connect(Buffer.from([0x05, 0x02, 0x00, 0x01, 1, 2, 3, 4, 0, 80])), 'CONNECT');
  throws('an unknown address type is rejected', () => parseSocks5Connect(Buffer.from([0x05, 0x01, 0x00, 0x09, 1, 2, 3, 4, 0, 80])), 'address type');
}

console.log('\n[2. HTTP proxy requests]');
{
  // What a browser sends for https:// through an HTTP proxy — the case that matters for a
  // verification page, since those are always TLS.
  const connect = parseHttpRequest('CONNECT verify.example.invalid:443 HTTP/1.1\r\nHost: verify.example.invalid:443');
  eq('CONNECT parses the host', connect?.destination.host, 'verify.example.invalid');
  eq('...and the port', connect?.destination.port, 443);
  eq('...and is flagged as a tunnel', connect?.isConnect, true);
  eq('CONNECT defaults to 443 when the port is absent', parseHttpRequest('CONNECT h.invalid HTTP/1.1')?.destination.port, 443);

  // Absolute-form: what a browser sends for plain http:// through a system proxy.
  const absolute = parseHttpRequest('GET http://check.example.invalid/ip HTTP/1.1\r\nHost: check.example.invalid');
  eq('absolute-form parses the host', absolute?.destination.host, 'check.example.invalid');
  eq('...defaulting to port 80', absolute?.destination.port, 80);
  eq('...and is not a tunnel', absolute?.isConnect, false);
  eq(
    'an explicit port in absolute-form wins',
    parseHttpRequest('GET http://check.example.invalid:8080/ip HTTP/1.1')?.destination.port,
    8080,
  );

  // Origin-form falls back to the Host header.
  const origin = parseHttpRequest('GET /ip HTTP/1.1\r\nHost: check.example.invalid\r\nAccept: */*');
  eq('origin-form falls back to the Host header', origin?.destination.host, 'check.example.invalid');

  // IPv6 must not be cut in half by a naive lastIndexOf(':').
  const v6 = parseHttpRequest('CONNECT [2001:db8::1]:443 HTTP/1.1');
  eq('a bracketed IPv6 host survives', v6?.destination.host, '2001:db8::1');
  eq('...with its port', v6?.destination.port, 443);
  eq('a bare IPv6 host is not split at a colon', parseHttpRequest('GET /x HTTP/1.1\r\nHost: 2001:db8::1')?.destination.host, '2001:db8::1');

  eq('junk is refused rather than guessed at', parseHttpRequest('hello there'), null);
  eq('an empty head is refused', parseHttpRequest(''), null);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
