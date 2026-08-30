/**
 * Offline proof of the fleet roster.
 *
 * The roster decides which account is the anchor, and with the build site millions of blocks from
 * spawn the anchor is the only way any other account ever reaches it. A roster that loads with no
 * anchor, two anchors, or the same account listed twice is a configuration error that would surface
 * as a confusing in-game failure hours later — so it fails here instead.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { egressPressure, loadRoster, needsBootstrap } from './dist/fleet/roster.js';
import { egressesNeeded, parseProxyList, planDistribution } from './dist/fleet/proxies.js';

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
  ok(actual === expected ? label : `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`, actual === expected);
const throws = (label, fn, mustMention) => {
  let message = null;
  try {
    fn();
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  if (message === null) {
    ok(`${label} (did not throw)`, false);
  } else if (mustMention && !message.toLowerCase().includes(mustMention.toLowerCase())) {
    ok(`${label} (message lacks "${mustMention}": ${message})`, false);
  } else {
    ok(label, true);
  }
};

const dir = mkdtempSync(join(tmpdir(), 'stashbuilder-fleet-'));
const write = (body) => {
  const path = join(dir, 'fleet.json');
  writeFileSync(path, JSON.stringify(body));
  return path;
};
// Invented names — the real roster is gitignored and never appears in a committed file.
const A = (username, over) => ({ username, rank: 'unranked', role: 'builder', egress: 'direct', ...over });

console.log('\n[1. a valid roster]');
{
  const roster = loadRoster(
    write({
      accounts: [
        A('anchor_one', { rank: 'prime', role: 'anchor', bootstrapped: true }),
        A('builder_one', { rank: 'prime' }),
        A('builder_two', { egress: 'socks-1' }),
      ],
    }),
  );
  eq('all accounts load', roster.accounts.length, 3);
  eq('the anchor is identified', roster.anchor.username, 'anchor_one');
  eq('rank is carried', roster.accounts[1].rank, 'prime');
  eq('egress defaults to direct', roster.accounts[1].egress, 'direct');
  eq('an explicit egress is kept', roster.accounts[2].egress, 'socks-1');
  eq('bootstrapped defaults to false', roster.accounts[1].bootstrapped, false);
  eq('only unbootstrapped accounts need the spawn escape', needsBootstrap(roster).length, 2);
  eq('egress pressure counts the shared IP', egressPressure(roster).get('direct'), 2);
}

console.log('\n[2. rosters that must not load]');
// With the site millions of blocks out, no anchor means no account can ever arrive; two anchors
// means the fleet silently splits across two homes.
throws('no anchor is rejected', () => loadRoster(write({ accounts: [A('solo')] })), 'exactly one anchor');
throws(
  'two anchors are rejected',
  () => loadRoster(write({ accounts: [A('a', { role: 'anchor' }), A('b', { role: 'anchor' })] })),
  'exactly one anchor',
);
// A duplicate row races itself into one session and one copy gets kicked "already online", which
// reads as a network fault rather than the config error it is.
throws(
  'a duplicated account is rejected',
  () => loadRoster(write({ accounts: [A('dup', { role: 'anchor' }), A('DUP')] })),
  'more than once',
);
throws('an unknown rank is rejected', () => loadRoster(write({ accounts: [A('x', { role: 'anchor', rank: 'gold' })] })), 'rank');
throws('an unknown role is rejected', () => loadRoster(write({ accounts: [A('x', { role: 'courier' })] })), 'role');
throws('a nameless account is rejected', () => loadRoster(write({ accounts: [{ role: 'anchor' }] })), 'username');
throws('an empty roster is rejected', () => loadRoster(write({ accounts: [] })), 'non-empty');
throws('a missing file is rejected', () => loadRoster(join(dir, 'nope.json')), 'could not read');

console.log('\n[3. spreading accounts across IPs]');
{
  const acc = (username, egress) => ({ username, egress });
  eq('minimum IPs for 7 accounts at 3 each', egressesNeeded(7, 3), 3);
  eq('an exact multiple needs no extra', egressesNeeded(6, 3), 2);

  {
    // STABILITY IS THE POINT: moving an account changes the IP it connects from, and 6b6t
    // re-verifies per (account, IP). A plan that reshuffles everyone costs a human one verification
    // per moved account, so accounts already sitting somewhere legal must not move.
    const plan = planDistribution(
      [acc('a', 'direct'), acc('b', 'direct'), acc('c', 'direct'), acc('d', 'direct')],
      ['direct', 'p1'],
      3,
    );
    eq('only the overflow moves', plan.moves.length, 1);
    eq('...and it is the last one in roster order', plan.moves[0].username, 'd');
    eq('...to the emptier egress', plan.moves[0].to, 'p1');
    eq('the ones that fit stay put', plan.load.get('direct'), 3);
    eq('nothing is left unplaced', plan.shortfall, 0);
  }
  {
    const plan = planDistribution([acc('a', 'p1'), acc('b', 'p2')], ['direct', 'p1', 'p2'], 3);
    eq('a roster already within the cap needs no moves at all', plan.moves.length, 0);
  }
  {
    // Seven accounts, four IPs, cap of three: fits with room to spare.
    const accounts = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((n) => acc(n, 'direct'));
    const plan = planDistribution(accounts, ['direct', 'p1', 'p2', 'p3'], 3);
    eq('seven accounts fit across four IPs', plan.shortfall, 0);
    ok('no egress exceeds the cap', [...plan.load.values()].every((n) => n <= 3));
    eq('four move off the overloaded default', plan.moves.length, 4);
  }
  {
    // Not enough capacity must be reported, not silently truncated.
    const accounts = ['a', 'b', 'c', 'd', 'e'].map((n) => acc(n, 'direct'));
    const plan = planDistribution(accounts, ['direct'], 3);
    eq('a shortfall is reported', plan.shortfall, 2);
  }
}

console.log('\n[4. parsing a downloaded proxy list]');
{
  // Invented addresses — the real list is gitignored and never appears in a committed file.
  const rows = parseProxyList('# a comment\n203.0.113.10:8080:user:pass\n\n198.51.100.7:1080:u2:p2\n');
  eq('comments and blank lines are skipped', rows.length, 2);
  eq('host parses', rows[0].host, '203.0.113.10');
  eq('port parses as a number', rows[0].port, 8080);
  eq('credentials parse', rows[1].username, 'u2');
  eq('host:port with no credentials is allowed', parseProxyList('203.0.113.1:1080\n')[0].username, '');
  throws('a line with no port is rejected', () => parseProxyList('203.0.113.1\n'), 'host:port');
  throws('a non-numeric port is rejected', () => parseProxyList('203.0.113.1:notaport\n'), 'invalid host or port');
}

rmSync(dir, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
