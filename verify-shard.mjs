/**
 * The work split, checked exhaustively rather than by example.
 *
 * Two of the three drivers sliced with Math.ceil, which starves the tail: 8 cells across 7 bots gave
 * [2,2,2,2,0,0,0], so three bots logged in, drew nothing and logged out — and it bites hardest at the
 * end of a layer, when the remaining work is small and the fleet should be converging on it.
 *
 * The properties below are checked for every (length, of) pair in a range rather than at a handful of
 * chosen points, because the failure lives entirely in the remainder cases and a test written from
 * examples picks the dividing ones by accident.
 */
import { evenSlice, shardOf } from './dist/shard.js';

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (cond) console.log(`  ok   ${label}`);
  else { failures += 1; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};

console.log('shard split — exhaustive properties');

const problems = { coverage: [], contiguity: [], balance: [], starved: [], overlap: [] };

for (let length = 0; length <= 60; length += 1) {
  for (let of = 1; of <= 9; of += 1) {
    const slices = [];
    for (let index = 1; index <= of; index += 1) slices.push(evenSlice(length, index, of));

    // Every item goes to exactly one shard, and the shards tile [0, length) in order.
    let cursor = 0;
    for (const s of slices) {
      if (s.start !== cursor) problems.contiguity.push(`len=${length} of=${of} gap at ${s.start}, expected ${cursor}`);
      if (s.end < s.start) problems.overlap.push(`len=${length} of=${of} end<start`);
      cursor = s.end;
    }
    if (cursor !== length) problems.coverage.push(`len=${length} of=${of} covered ${cursor}`);

    const sizes = slices.map((s) => s.end - s.start);
    const spread = Math.max(...sizes) - Math.min(...sizes);
    if (spread > 1) problems.balance.push(`len=${length} of=${of} sizes=[${sizes}]`);

    // THE REGRESSION. While there is more work than bots, nobody may be handed an empty slice.
    if (length >= of && sizes.some((n) => n === 0)) problems.starved.push(`len=${length} of=${of} sizes=[${sizes}]`);
  }
}

ok('every item lands in exactly one shard', problems.coverage.length === 0, problems.coverage.slice(0, 3).join('; '));
ok('shards are contiguous and in order', problems.contiguity.length === 0, problems.contiguity.slice(0, 3).join('; '));
ok('no shard ends before it starts', problems.overlap.length === 0, problems.overlap.slice(0, 3).join('; '));
ok('shard sizes differ by at most one', problems.balance.length === 0, problems.balance.slice(0, 3).join('; '));
ok('NO EMPTY SHARD while work >= bots (the ceil bug)', problems.starved.length === 0, problems.starved.slice(0, 5).join('; '));

// The exact case from the field.
const eight = [1, 2, 3, 4, 5, 6, 7, 8];
const sizes8 = [];
for (let i = 1; i <= 7; i += 1) sizes8.push(shardOf(eight, i, 7).length);
ok('8 cells across 7 bots gives everyone work', sizes8.every((n) => n > 0), `sizes=[${sizes8}] (ceil gave [2,2,2,2,0,0,0])`);

console.log('shard split — degenerate inputs');
ok('zero-length work yields empty slices, not negatives', evenSlice(0, 3, 7).end === 0);
of: {
  ok('a single bot gets everything', shardOf(eight, 1, 1).length === 8);
}
ok('more bots than work still tiles exactly once', (() => {
  let total = 0;
  for (let i = 1; i <= 20; i += 1) total += shardOf(eight, i, 20).length;
  return total === 8;
})());
ok('a shard index outside the fleet gets nothing, never someone else\'s work',
  shardOf(eight, 9, 7).length === 0 && shardOf(eight, 0, 7).length === 0);

console.log(`\n${failures === 0 ? 'shard split: all checks passed' : `shard split: ${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
