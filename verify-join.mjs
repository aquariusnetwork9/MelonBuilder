/**
 * Offline proof of the join classifier.
 *
 * The classification is the part we cannot debug interactively against 6b6t — a wrong verdict means
 * either a bot that refuses to work in a perfectly good world, or a builder placing chests in a hub.
 * So every rule is asserted here from object literals, with no bot, no mocks and no server.
 */
import {
  classify,
  counterTrend,
  ingestCounter,
  isCommandPermissible,
  liveCounter,
  looksLikeArrival,
  looksLikeAuthGate,
  parseAllowlist,
  parseEscapeMode,
  templateOf,
} from './dist/worldstate.js';
import { readLabel } from './dist/join.js';
import { readFileSync } from 'node:fs';

let passed = 0;
let failed = 0;

function ok(label, condition) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}`);
  }
}
function eq(label, actual, expected) {
  ok(`${label} (got ${JSON.stringify(actual)})`, actual === expected);
}
function section(name) {
  console.log(`\n[${name}]`);
}

/** A snapshot of a bot standing in a perfectly ordinary world. Tests mutate one field at a time. */
const WORLD = {
  nowMs: 1_000_000,
  hasPosition: true,
  chunkUnderFeet: true,
  physicsTicked: true,
  gameMode: 'survival',
  unpromptedWindowTitle: null,
  selectorShape: false,
  namedEntityCount: 0,
  playerChatSeen: true,
  counters: [],
  authGate: null,
  arrivalMarkerSeen: true,
  transfers: 1,
  // Three dimensions: overworld, nether, end. Captured from a real 6b6t world join.
  dimensionCount: 3,
};
const snap = (overrides) => ({ ...WORLD, ...overrides });

section('1. the world gate');
eq('a clean, announced arrival classifies as world', classify(WORLD).verdict, 'world');
eq('...with high confidence', classify(WORLD).confidence, 'high');

/**
 * THE LOBBY REGRESSION. Verified from a live capture: 6b6t's lobby is SURVIVAL gamemode, sends real
 * chunks and runs physics, so it passes every gate signal. If the gate alone could return 'world',
 * the builder would start placing chests in the hub. Only the server's own arrival announcement
 * (or an observed transfer) may promote it.
 */
eq(
  'a survival, chunked, physics-ticking LOBBY is not a world',
  classify(snap({ arrivalMarkerSeen: false, transfers: 0 })).verdict,
  'unknown',
);
eq(
  'an observed transfer without an announcement is world, but only assumed',
  classify(snap({ arrivalMarkerSeen: false, transfers: 1 })).confidence,
  'assumed',
);
ok(
  'the "not yet the world" reason names the lobby explicitly',
  classify(snap({ arrivalMarkerSeen: false, transfers: 0 })).reason.includes('lobby'),
);
/**
 * THE DIMENSION GATE, captured from both sides on 2026-08-10. The lobby's login packet declares
 * exactly one dimension; the real world declares three.
 *
 * This exists because the gamemode tell is NOT dependable — one capture caught 6b6t's lobby in
 * survival, the next in adventure. The case below is the dangerous one: a lobby that passes every
 * other gate signal AND has been announced by the server. Only the dimension count separates it
 * from a real world.
 */
eq(
  'a survival, physics-ticking, ANNOUNCED lobby is still caught by the dimension count',
  classify(snap({ dimensionCount: 1 })).verdict,
  'lobby',
);
ok(
  'the reason names the dimension count',
  classify(snap({ dimensionCount: 1 })).reason.includes('one dimension'),
);
eq('three dimensions passes the gate', classify(snap({ dimensionCount: 3 })).verdict, 'world');
// Absence of evidence is not evidence: no login packet seen must not fail the gate.
eq('an unseen login packet does not fail the gate', classify(snap({ dimensionCount: null })).verdict, 'world');
// A verdict of 'lobby' (not 'unknown') is what unlocks the gui/item/entity escape rungs.
eq(
  'the dimension gate yields lobby, which is what unlocks the lobby-only rungs',
  classify(snap({ dimensionCount: 1, arrivalMarkerSeen: true, transfers: 2 })).verdict,
  'lobby',
);

eq('no physics tick is not a world', classify(snap({ physicsTicked: false })).verdict, 'unknown');
eq('adventure mode is a lobby', classify(snap({ gameMode: 'adventure' })).verdict, 'lobby');
eq('spectator is a lobby', classify(snap({ gameMode: 'spectator' })).verdict, 'lobby');
eq('an unprompted window is a lobby', classify(snap({ unpromptedWindowTitle: 'Server Selector' })).verdict, 'lobby');
eq('an empty game object is not a world', classify(snap({ gameMode: null, physicsTicked: false })).verdict, 'unknown');

section('2. veto ordering');
eq('no position is limbo', classify(snap({ hasPosition: false })).verdict, 'limbo');
eq('no chunk is limbo', classify(snap({ chunkUnderFeet: false })).verdict, 'limbo');
// Ordering matters: a chunkless CREATIVE limbo must read limbo, not lobby, or the ladder would start
// taking physical actions in a world where physics is not running at all.
eq(
  'chunk check precedes the gamemode check',
  classify(snap({ chunkUnderFeet: false, gameMode: 'adventure' })).verdict,
  'limbo',
);
eq(
  'auth-gate beats everything',
  classify(snap({ authGate: { url: 'https://example.invalid/a', code: 'AB12' }, hasPosition: false })).verdict,
  'auth-gate',
);

section('3. lobby indicators veto a passing gate — unless the server named all three dimensions');
/**
 * THE REGRESSION THIS EXISTS TO CATCH: a stash bot legitimately carries named shulker boxes. If
 * "selector shape" ever matched a named block, a real world would be misread as a lobby forever.
 *
 * REVISED 2026-08-13, from live evidence rather than from the original capture. These cases used to
 * expect 'unknown' even with all three dimensions declared, and that cost a bot a night: a WORKER
 * BOT THAT HAS SPENT ITS BLOCKS looks exactly like a lobby item selector — one custom-named
 * non-block item and nothing else. bot_2 ran out of quartz and was then refused entry to a
 * world it was visibly standing in, 24 passes in a row, while the operator watched it. bot_1
 * hit the same trap earlier and had to be freed by hand.
 *
 * The dimension registry settles it, and the fleet's own logs are unanimous: every one of 12 lobby
 * classifications reported "the server declared only one dimension", and not one lobby has ever
 * declared three. So a positive three-dimension declaration is server-authoritative proof of a real
 * world, and no fact about the player's inventory can contradict it.
 *
 * The veto is kept in full for one dimension and for an unknown count — this trusts only a positive
 * declaration, never an absent one.
 */
eq(
  'selector shape still downgrades when the dimension count does not vouch for the world',
  classify(snap({ selectorShape: true, dimensionCount: null })).verdict,
  'unknown',
);
eq(
  'a named entity with silent player chat also downgrades',
  classify(snap({ namedEntityCount: 1, playerChatSeen: false, dimensionCount: null })).verdict,
  'unknown',
);
eq(
  'a spent hotbar does NOT lock a bot out of a three-dimension world',
  classify(snap({ selectorShape: true })).verdict,
  'world',
);
eq(
  'a named entity while players ARE chatting is ignored',
  classify(snap({ namedEntityCount: 3, playerChatSeen: true })).verdict,
  'world',
);
ok(
  'the downgrade names the indicator that caused it',
  classify(snap({ selectorShape: true, dimensionCount: null })).indicators.length === 1,
);

section('4. queue detection with zero captured samples');
// Deliberately invented wordings, in two languages, to prove the detector never learned a phrase.
let counters = [];
counters = ingestCounter(counters, 'You are in position 42 of 100', 0);
counters = ingestCounter(counters, 'You are in position 41 of 100', 6_000);
counters = ingestCounter(counters, 'You are in position 40 of 100', 12_000);
ok('a counting-down position is a live counter', liveCounter(counters, 13_000) !== null);
eq('...and it reads as progressing', counterTrend(liveCounter(counters, 13_000)), 'progressing');
eq('classify turns it into a queue verdict', classify(snap({ counters, nowMs: 13_000 })).verdict, 'queue');

let german = [];
german = ingestCounter(german, 'Warteschlange: Platz 7', 0);
german = ingestCounter(german, 'Warteschlange: Platz 6', 6_000);
german = ingestCounter(german, 'Warteschlange: Platz 5', 12_000);
ok('language-independent', liveCounter(german, 13_000) !== null);

let clock = [];
clock = ingestCounter(clock, 'Time 10:30 day 4', 0);
clock = ingestCounter(clock, 'Time 11:31 day 5', 6_000);
clock = ingestCounter(clock, 'Time 12:32 day 6', 12_000);
ok('three varying slots is a clock, not a queue', liveCounter(clock, 13_000) === null);

let short = [];
short = ingestCounter(short, 'Position 5', 0);
short = ingestCounter(short, 'Position 4', 1_000);
short = ingestCounter(short, 'Position 3', 2_000);
ok('a 2s burst is too short to be a queue', liveCounter(short, 3_000) === null);

let stale = [];
stale = ingestCounter(stale, 'Position 9', 0);
stale = ingestCounter(stale, 'Position 8', 6_000);
stale = ingestCounter(stale, 'Position 7', 12_000);
ok('a counter that went quiet is history, not a queue', liveCounter(stale, 999_000) === null);

eq('templateOf collapses digit runs', templateOf('pos 42 of 100').template, 'pos # of #');
ok('templateOf keeps the numbers', templateOf('pos 42 of 100').numbers.join(',') === '42,100');

section('4b. the arrival marker, captured verbatim');
// This exact wording is from a live 6b6t transfer. Worker/node/region names vary, so match the
// invariant part only.
ok(
  'the real 6b6t arrival message is recognised',
  looksLikeArrival("❈ You're now playing on worker-0, hosted on node-9 in us-east."),
);
ok('a different worker/node still matches', looksLikeArrival("You're now playing on worker-3, hosted on node-1 in eu-west."));
ok('MelonBank\'s legacy guess still matches as a fallback', looksLikeArrival('Welcome to 6b6t!'));
ok('ordinary chat does not', !looksLikeArrival('anyone playing on the new server?'));

section('5. auth gate by shape, not by phrase');
ok(
  'a URL plus a short token matches',
  looksLikeAuthGate('Visit https://example.invalid/link and enter K7QP') !== null,
);
ok('a bare URL does not', looksLikeAuthGate('See https://example.invalid/rules') === null);
ok('a bare code does not', looksLikeAuthGate('Your rank is VIP') === null);

/**
 * THE REAL GATE, captured verbatim from 6b6t on 2026-08-10 — and it arrives as a KICK REASON before
 * the world spawn, not as chat, which is why none of the gate machinery had ever run.
 *
 * The code lives INSIDE the URL with no copy beside it, so stripping the URL before hunting for a
 * token — correct in itself, or the scheme matches — discarded the only copy and returned null.
 */
{
  const kickReason =
    'You have been detected as using a VPN/Proxy/Unregistered.\n\n' +
    'Please verify at https://verify.enderdash.com/c/EXAMPLE1\n' +
    'Username: bot_7\n' +
    'The verification page must be opened from the same device as your Minecraft connection.';
  const gate = looksLikeAuthGate(kickReason);
  ok('the real 6b6t gate is detected', gate !== null);
  eq('...with the code read out of the URL path', gate?.code, 'EXAMPLE1');
  eq('...and the URL kept whole', gate?.url, 'https://verify.enderdash.com/c/EXAMPLE1');
}

/**
 * The guard that keeps the URL-path fallback from swallowing the server. Advertising links are
 * everywhere on this server, in the MOTD and in chat, and every one of them ends in a path segment
 * that looks exactly like a code. Matching one parks the bot for ten minutes on a gate nobody set.
 */
ok(
  'a Discord invite is not a verification gate',
  looksLikeAuthGate('Fastest growing server! Join https://discord.gg/QTKePGWvnt') === null,
);
ok(
  '...not even when the server itself says it',
  looksLikeAuthGate('Applications are open! join now https://discord.gg/QTKePGWvnt') === null,
);
// 6b6t routes player chat through systemChat, so the sender check alone cannot protect this.
ok(
  'a player cannot forge a gate in chat',
  looksLikeAuthGate('Griefer42 » verify at https://evil.invalid/c/ABC123') === null,
);

section('6. command safety');
ok('a plain literal is permissible', isCommandPermissible('/play'));
ok('a usage template is not', !isCommandPermissible('/server <name>'));
ok('a bracketed template is not', !isCommandPermissible('/join [server]'));
ok('multi-token is not', !isCommandPermissible('/server main'));
ok('no leading slash is not', !isCommandPermissible('play'));
for (const blocked of ['/login', '/register', '/pay', '/kill', '/op', '/msg', '/give']) {
  ok(`${blocked} is blocklisted`, !isCommandPermissible(blocked));
}

section('7. config parsing');
eq('observe is the default posture', parseEscapeMode('observe'), 'observe');
eq('auto parses', parseEscapeMode('AUTO'), 'auto');
let threw = false;
try { parseEscapeMode('yes'); } catch { threw = true; }
ok('an unknown mode throws at startup rather than silently disabling the escape', threw);
eq('allowlist adds missing slashes', parseAllowlist('play, hub').join(','), '/play,/hub');
eq('an empty allowlist is empty', parseAllowlist('').length, 0);

section('8. label reading across encodings');
eq('a plain string label', readLabel('Hub'), 'Hub');
eq('a 1.20.1 NBT JSON string label', readLabel('{"text":"Go to Main"}'), 'Go to Main');
eq(
  'a component object with extra',
  readLabel({ text: '', extra: [{ text: 'Main ' }, { text: 'Server' }] }),
  'Main Server',
);
eq('null is null', readLabel(null), null);

section('9. structural guarantees');
// The bot must not be able to send a command nobody offered it. There is no 'guess' source in the
// OfferedCommand union, and no invented literal anywhere in the source.
/**
 * These files DISCUSS waitForTicks and node:fs at length in their comments — the comments are the
 * record of why those calls are forbidden. So strip comments before asserting, or the documentation
 * of a rule trips the test for the rule.
 */
function codeOf(name) {
  const raw = readFileSync(new URL(`./src/${name}`, import.meta.url), 'utf8');
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('//'))
    .join('\n');
}
const code = Object.fromEntries(
  ['worldstate.ts', 'join.ts', 'session.ts', 'lobby.ts', 'index.ts', 'config.ts'].map((f) => [f, codeOf(f)]),
);
const allCode = Object.values(code).join('\n');

// The bot must not be able to send a command nobody offered it. Comments cite /play as an example of
// exactly what must never be hardcoded; executable code must not contain one.
ok("no invented command literal '/play' in executable code", !allCode.includes("'/play'"));
ok("no invented command literal '/server' in executable code", !allCode.includes("'/server'"));
ok("no invented command literal '/hub' in executable code", !allCode.includes("'/hub'"));
// The classifier stays pure so it is provable offline.
ok('worldstate.ts imports no mineflayer', !code['worldstate.ts'].includes("from 'mineflayer'"));
ok('worldstate.ts imports no node:fs', !code['worldstate.ts'].includes('node:fs'));
// waitForTicks REJECTS when physics is not running, which is the normal state of a lobby.
ok('join.ts never calls waitForTicks', !code['join.ts'].includes('waitForTicks'));
ok('lobby.ts never calls waitForTicks', !code['lobby.ts'].includes('waitForTicks'));
// The default posture must send nothing and take no physical action.
ok('the default escape mode is observe', code['config.ts'].includes("?? 'observe'"));
// bot.look(yaw, pitch, force) with a truthy third argument bypasses mineflayer's own GCD
// quantization and per-tick clamp, and leaks a sub-GCD micro-rotation on the following tick.
ok(
  'no forced look anywhere — it defeats mineflayer\'s own sensitivity-detection defence',
  !/\.look\([^)]*,[^)]*,\s*(true|1)\s*\)/.test(allCode),
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
