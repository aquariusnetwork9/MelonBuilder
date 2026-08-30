/**
 * EVERY WALK OBEYS THE SAME RULES — enforced, not remembered.
 *
 * On 2026-08-12 the block-placement walk was hardened against falls (no parkour, no sprinting, a
 * one-block drop cap, no unlimited dive into water) and the fleet kept falling at seven an hour. The
 * hardening was real; it was just applied to the wrong walk. The one that preceded EVERY fall was
 * the supply walk — the first thing every pass runs, 52 blocks across a platform that is now a maze
 * of one-wide aisles over open ocean — and it still carried mineflayer-pathfinder's defaults, where
 * parkour and sprinting are ON and drops of four are free. A sprinting parkour jump between towers
 * that comes up short is a bot floating in the sea, and three hours of that is +5 blocks placed.
 *
 * The lesson is not "remember to set it on the new one". Per-site knowledge is what failed. So the
 * rules live in applyTravelRules() and this file checks that every `new Movements(...)` in the tree
 * routes through it. A caller that needs a different drop passes it as an argument, in the open.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('./src/', import.meta.url).pathname.replace(/^\//, '');

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (entry.endsWith('.ts')) out.push(path);
  }
  return out;
}

/**
 * Blank out comments while KEEPING LINE COUNT, so reported line numbers still point at the source.
 *
 * Needed because this file's own subject matter gets discussed in prose: several doc comments say
 * "new Movements(bot)" while explaining why the rules exist, and the first version of this checker
 * dutifully reported them as unguarded call sites. A checker that cries wolf about its own
 * documentation gets ignored, which is the one thing it cannot afford to be.
 */
function stripComments(source) {
  const out = source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''));
  return out;
}

let failed = 0;
let checked = 0;
const pass = (m) => console.log(`  ok   ${m}`);
const fail = (m) => {
  console.log(`  FAIL ${m}`);
  failed += 1;
};

console.log('[every new Movements() applies the shared travel rules]');

for (const file of walk(ROOT)) {
  const source = readFileSync(file, 'utf8');
  const lines = stripComments(source);
  const shown = file.replace(/\\/g, '/').split('/src/')[1];

  lines.forEach((line, i) => {
    if (!/new Movements\(/.test(line)) return;
    checked += 1;
    // The rules must be applied to THIS object before it is handed to the pathfinder. Look at the
    // window between construction and setMovements rather than the whole file, so one guarded site
    // cannot vouch for an unguarded one next to it.
    const window = lines.slice(i, i + 25).join('\n');
    const upToSet = window.split('setMovements')[0] ?? window;
    if (/applyTravelRules\(/.test(upToSet)) {
      pass(`${shown}:${i + 1} routes through applyTravelRules`);
    } else {
      fail(
        `${shown}:${i + 1} builds Movements without applyTravelRules — ` +
          'it will inherit pathfinder defaults (parkour ON, sprinting ON, drops of 4)',
      );
    }
  });
}

console.log('\n[the rules themselves]');
const world = readFileSync(join(ROOT, 'world.ts'), 'utf8');
const body = world.split('export function applyTravelRules')[1]?.split('\n}')[0] ?? '';
for (const [field, want] of [
  ['canDig', 'false'],
  ['allowParkour', 'false'],
  ['allowSprinting', 'false'],
  ['infiniteLiquidDropdownDistance', 'false'],
]) {
  const re = new RegExp(`movements\\.${field}\\s*=\\s*${want}`);
  if (re.test(body)) pass(`applyTravelRules sets ${field} = ${want}`);
  else fail(`applyTravelRules does not set ${field} = ${want}`);
}
if (/movements\.maxDropDown\s*=/.test(body)) pass('applyTravelRules sets maxDropDown');
else fail('applyTravelRules does not set maxDropDown');

console.log(`\n${checked} Movements site(s) checked — ${failed === 0 ? 'all guarded' : `${failed} FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
