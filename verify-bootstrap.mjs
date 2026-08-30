/**
 * Offline proof of the bootstrap rules.
 *
 * Bootstrap is the one procedure in this project that cannot be rehearsed: it runs once per account,
 * on a real anarchy server, and its failure modes are expensive — an account stranded inside the
 * spawn radius after burning a kit, or worse, a /sethome executed somewhere that is not the build
 * site, which would send every future session confidently to the wrong place.
 *
 * So the decisions are pure functions and they are proved here. Every coordinate below is invented;
 * the real site never appears in a committed file.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  DEPARTURE_TARGET_RADIUS,
  SPAWN_RADIUS,
  departureGoal,
  hasDeparted,
  isColocated,
  isValidUsername,
  kitNeedFor,
  kitReadiness,
  looksLikeHomeSet,
  looksLikeUnknownCommand,
  looksTeleported,
  planRoute,
  readSetHomeResult,
  renderCommand,
  rocketsFor,
  spawnDistance,
} from './dist/fleet/bootstrap.js';
import { loadRoster, markBootstrapped } from './dist/fleet/roster.js';
import { looksLikePlayerChat } from './dist/worldstate.js';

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
  if (message === null) {
    ok(`${label} (did not throw)`, false);
  } else if (mustMention && !message.toLowerCase().includes(mustMention.toLowerCase())) {
    ok(`${label} (message lacks "${mustMention}": ${message})`, false);
  } else {
    ok(label, true);
  }
};

console.log('\n[1. the command set is closed, and its one variable is validated]');
{
  eq('skiplobby renders with its argument', renderCommand({ kind: 'skiplobby' }), '/skiplobby on');
  // 6b6t REQUIRES a name; a bare /sethome is rejected with a usage hint. Captured live 2026-08-10.
  eq('sethome carries a name', renderCommand({ kind: 'sethome', name: 'stash' }), '/sethome stash');
  eq('home carries the same name', renderCommand({ kind: 'home', name: 'stash' }), '/home stash');
  throws(
    'a home name with a space is refused',
    () => renderCommand({ kind: 'sethome', name: 'my home' }),
    'not a usable home name',
  );
  eq('tpa names the target', renderCommand({ kind: 'tpa', target: 'anchor_one' }), '/tpa anchor_one');
  eq('tpahere names the target', renderCommand({ kind: 'tpahere', target: 'anchor_one' }), '/tpahere anchor_one');
  // 6b6t accepts with /tpy, NOT /tpaccept. The wrong literal fails as silence, which the bot would
  // read as the spawn rule refusing it — so this is pinned by a test rather than left to a comment.
  eq('the accept is 6b6t\'s /tpy, named', renderCommand({ kind: 'tpy', target: 'builder_one' }), '/tpy builder_one');
  eq('...falling back to the bare form', renderCommand({ kind: 'tpy', target: null }), '/tpy');

  // THE INJECTION CASE. A username cannot contain whitespace, so no roster entry can turn one
  // command into two. This is the property that makes the closed union meaningful rather than
  // decorative — and it must THROW, not sanitise, because a sanitised name is a different command.
  throws(
    'a name with a newline cannot become a second command',
    () => renderCommand({ kind: 'tpa', target: 'anchor\n/kill' }),
    'not a Minecraft username',
  );
  throws(
    'a name with a space cannot smuggle an argument',
    () => renderCommand({ kind: 'tpy', target: 'anchor --all' }),
    'not a Minecraft username',
  );
  throws('an empty name is refused', () => renderCommand({ kind: 'tpa', target: '' }), 'not a Minecraft username');
  throws('an over-long name is refused', () => renderCommand({ kind: 'tpa', target: 'a'.repeat(17) }), 'not a Minecraft username');

  ok('the real roster names all validate', ['bot_1', 'bot_7', 'bot_2'].every(isValidUsername));
  eq('a two-character name is refused', isValidUsername('ab'), false);
  eq('a name with a hyphen is refused', isValidUsername('anchor-one'), false);
}

console.log('\n[2. the spawn radius is measured per-axis, not radially]');
{
  /**
   * THE TRAP THIS EXISTS TO AVOID. We do not know whether 6b6t checks sqrt(x²+z²) or max(|x|,|z|).
   * A bot 5,500 blocks out on a 45-degree bearing satisfies the radial test and fails the per-axis
   * one — it would fly the entire way, burn the kit, and still be refused the teleport. Measuring
   * the conservative way satisfies both, because Chebyshev never exceeds Euclidean.
   */
  const diagonal = { x: 3889, z: 3889 }; // Euclidean 5,500; per-axis only 3,889.
  ok('the diagonal point IS 5.5k away radially', Math.hypot(diagonal.x, diagonal.z) > 5_400);
  eq('...but it does not count as departed', hasDeparted(diagonal, SPAWN_RADIUS), false);

  eq('a point on an axis counts', hasDeparted({ x: 5_001, z: 0 }, SPAWN_RADIUS), true);
  eq('exactly on the boundary counts', hasDeparted({ x: 5_000, z: 0 }, SPAWN_RADIUS), true);
  eq('one block short does not', hasDeparted({ x: 4_999, z: 4_999 }, SPAWN_RADIUS), false);
  eq('the sign does not matter', hasDeparted({ x: -6_000, z: 12 }, SPAWN_RADIUS), true);
  eq('distance is the larger axis', spawnDistance({ x: -120, z: 3_400 }), 3_400);
}

console.log('\n[3. the departure goal is the nearest legal point, on an axis]');
{
  eq('from dead centre the tie breaks east', departureGoal({ x: 0, z: 0 }).x, DEPARTURE_TARGET_RADIUS);
  eq('...with z untouched', departureGoal({ x: 0, z: 0 }).z, 0);

  {
    // Already 3k out along z: extend z, do not start again along x. That is the shorter flight.
    const goal = departureGoal({ x: 200, z: 3_000 });
    eq('the dominant axis is the one extended', goal.z, DEPARTURE_TARGET_RADIUS);
    eq('the other coordinate is left alone', goal.x, 200);
  }
  {
    const goal = departureGoal({ x: -1_400, z: 90 });
    eq('the sign is preserved, so we fly outward not across spawn', goal.x, -DEPARTURE_TARGET_RADIUS);
  }
  {
    // Never fly backwards to satisfy a threshold already satisfied.
    const here = { x: 9_000, z: 40 };
    eq('an already-departed bot keeps its position', departureGoal(here).x, 9_000);
  }
  ok('every goal is legal by the conservative metric', [
    { x: 0, z: 0 },
    { x: 200, z: 3_000 },
    { x: -1_400, z: 90 },
    { x: 4_999, z: 4_999 },
  ].every((p) => hasDeparted(departureGoal(p), SPAWN_RADIUS)));
}

console.log('\n[4. the kit is sized from the flight, not from a guess]');
{
  eq('a short hop still asks for a floor', rocketsFor(100), 16);
  ok('5.5k asks for well over a stack', rocketsFor(5_500) > 64);
  ok('...and the ask scales with distance', rocketsFor(11_000) > rocketsFor(5_500));

  const need = kitNeedFor(5_500);
  const full = { wearingElytra: true, bestElytraDurability: 400, rockets: need.comfortableRockets };
  eq('a full kit is ready', kitReadiness(full, need).ready, true);
  eq('...with nothing marginal', kitReadiness(full, need).marginal.length, 0);

  const bare = { ...full, rockets: need.rockets };
  eq('the bare minimum flies', kitReadiness(bare, need).ready, true);
  eq('...but says so', kitReadiness(bare, need).marginal.length, 1);

  eq('no elytra blocks', kitReadiness({ ...full, bestElytraDurability: null }, need).ready, false);
  // Blocking rather than marginal on purpose: an elytra that breaks mid-flight strands the account
  // in exactly the region it cannot teleport out of.
  eq('a nearly-dead elytra blocks', kitReadiness({ ...full, bestElytraDurability: 5 }, need).ready, false);
  eq('too few rockets blocks', kitReadiness({ ...full, rockets: 4 }, need).ready, false);
  ok(
    'the shortfall is stated as a number to hand over',
    kitReadiness({ ...full, rockets: 4 }, need).missing[0].includes('more firework rockets'),
  );
  // A carried spare counts: the pilot equips it before launching.
  eq('a spare in the inventory counts even when nothing is worn', kitReadiness({ ...full, wearingElytra: false }, need).ready, true);
}

console.log('\n[5. arrival is read from the position, never from chat]');
{
  const spawn = { x: 12, z: -40 };
  const site = { x: 12_000, z: 8_000 }; // invented stand-in for the real site
  eq('a teleport across the map registers', looksTeleported(spawn, site), true);
  eq('a rubber-band does not', looksTeleported(spawn, { x: 30, z: -60 }), false);
  eq('nor does standing still', looksTeleported(spawn, spawn), false);

  eq('landing on the anchor counts as arrival', isColocated(site, { x: site.x + 3, z: site.z - 5 }), true);
  eq('landing a thousand blocks off does not', isColocated(site, { x: site.x + 1_000, z: site.z }), false);
}

console.log('\n[6. a home is only confirmed when the server did not refuse]');
{
  ok('a plain confirmation reads as set', looksLikeHomeSet('Home set!'));
  ok('a named confirmation reads as set', looksLikeHomeSet('Your home "home" has been set.'));

  /**
   * THE FALSE-POSITIVE CASE. Every one of these contains the word "home", so a bare substring test
   * would report success on a refusal — and the account would be marked bootstrapped, the roster
   * written, and the failure discovered only when a later session teleported nowhere.
   */
  eq('a limit refusal is not a confirmation', looksLikeHomeSet('You have reached the maximum number of homes.'), false);
  // Three phrasings of one refusal. An earlier list matched "no permission" and "don't have" and
  // let the middle one through, which would have marked the account bootstrapped on a failure.
  eq('a permission refusal is not', looksLikeHomeSet('You do not have permission to set a home.'), false);
  eq('...however it is phrased', looksLikeHomeSet('No permission to set home.'), false);
  eq('...or worded', looksLikeHomeSet('Insufficient permissions for /sethome home'), false);
  eq('a usage hint is not', looksLikeHomeSet('Usage: /sethome <name>'), false);
  eq('an unrelated line is not', looksLikeHomeSet('Player joined the game'), false);

  /**
   * THE REGRESSION. Captured verbatim from 6b6t on 2026-08-10, answering a bare /sethome.
   *
   * Line 1 is plainly a refusal. Line 2 is a HELP ENTRY for the command that was just rejected — and
   * on its own it reads exactly like success: it mentions a home and says it sets one at your
   * current location. The original check ran `lines.some(looksLikeHomeSet)`, so line 2 alone carried
   * it: an account that had set no home was marked bootstrapped and the run exited 0.
   *
   * A multi-line error is ONE answer and must be judged as one.
   */
  const bareSetHomeReply = [
    'Invalid command! Did you mean:',
    '/sethome <homeName> - Sets a home at your current location.',
    'Yorshitoo » name mods servers?',
  ];
  eq('the real 6b6t refusal is read as a refusal', readSetHomeResult(bareSetHomeReply, looksLikePlayerChat), 'refused');
  eq(
    '...and the usage line alone never reads as success',
    looksLikeHomeSet('/sethome <homeName> - Sets a home at your current location.'),
    false,
  );
  eq('a genuine confirmation still confirms', readSetHomeResult(['Home "stash" set.'], looksLikePlayerChat), 'confirmed');
  // Both 6b6t wordings, captured live. An account that already held a home of that name gets
  // "moved" rather than "created" — same success, different verb, and a check keyed to "created"
  // would have refused a perfectly good bootstrap.
  eq('6b6t "created"', readSetHomeResult(['Successfully created home: stash'], looksLikePlayerChat), 'confirmed');
  eq('6b6t "moved"', readSetHomeResult(['Successfully moved home: stash'], looksLikePlayerChat), 'confirmed');
  eq('silence is reported as silence, not success', readSetHomeResult([], looksLikePlayerChat), 'silent');
  // Player chat is dropped first: on 6b6t it arrives as system chat, so a stranger typing about
  // homes must not be able to decide whether an account is bootstrapped.
  eq(
    'a player forging a confirmation is ignored',
    readSetHomeResult(['SomeGriefer » Home set!'], looksLikePlayerChat),
    'silent',
  );

  ok("vanilla's parser error is recognised", looksLikeUnknownCommand('Unknown or incomplete command, see below'));
  ok('the plugin variant is too', looksLikeUnknownCommand('Unknown command. Type "/help" for help.'));
  eq('an ordinary line is not', looksLikeUnknownCommand('Skip lobby enabled'), false);
}

console.log('\n[7. the route prefers the free option, then falls back]');
{
  const site = { x: 12_000, z: 8_000 };
  const spawn = { x: 20, z: 15 };

  eq('an account already with the anchor skips everything', planRoute(site, site, true).route, 'already-onsite');
  eq('...and has nothing to fly', planRoute(site, site, true).flightDistance, 0);

  eq('otherwise the free pull is tried first', planRoute(spawn, site, true).route, 'pull');
  eq('...costing no flight', planRoute(spawn, site, true).flightDistance, 0);

  const flown = planRoute(spawn, site, false);
  eq('once the pull is ruled out, we fly', flown.route, 'flight');
  ok('...and the distance is real', flown.flightDistance > 5_000);
  ok('...for the stated reason', flown.reason.includes('spawn radius'));

  const alreadyOut = planRoute({ x: 8_000, z: 100 }, site, false);
  eq('an account already outside the radius flies nowhere', alreadyOut.flightDistance, 0);
  ok('...and says why', alreadyOut.reason.includes('no flight needed'));
}

console.log('\n[8. marking an account bootstrapped preserves the file]');
{
  const dir = mkdtempSync(join(tmpdir(), 'stashbuilder-bootstrap-'));
  const path = join(dir, 'fleet.json');
  const original = {
    $comment: ['documentation that must survive a bot ticking a boolean'],
    accounts: [
      { username: 'anchor_one', rank: 'prime', role: 'anchor', egress: 'direct', bootstrapped: true },
      { username: 'builder_one', rank: 'unranked', role: 'builder', egress: 'p1', bootstrapped: false, note: 'unmodelled' },
    ],
  };
  writeFileSync(path, JSON.stringify(original, null, 2));

  eq('the first mark reports a change', markBootstrapped(path, 'builder_one'), true);
  eq('a second mark reports none', markBootstrapped(path, 'builder_one'), false);
  eq('case does not matter', markBootstrapped(path, 'BUILDER_ONE'), false);

  const after = JSON.parse(readFileSync(path, 'utf8'));
  eq('the flag is set', after.accounts[1].bootstrapped, true);
  ok('the $comment block survived', Array.isArray(after.$comment));
  eq('an unmodelled field survived', after.accounts[1].note, 'unmodelled');
  eq('the anchor was untouched', after.accounts[0].bootstrapped, true);
  eq('the file still loads as a roster', loadRoster(path).anchor.username, 'anchor_one');

  throws('marking an unknown account is refused', () => markBootstrapped(path, 'nobody'), 'not in');

  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
