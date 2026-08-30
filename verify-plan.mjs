/**
 * Offline proof of the .litematic compiler.
 *
 * The compiler is the one part of this project that can be proved correct without a server, so it
 * is proved here — no bot, no network, no account.
 *
 * The load-bearing question is whether Litematica straddles packed entries across 64-bit long
 * boundaries (pre-1.16 vanilla behaviour) or pads each long (1.16+ vanilla behaviour). Getting it
 * wrong throws nothing: it shifts every block in the schematic and the fleet builds garbage.
 *
 * A round-trip against our own writer CANNOT settle that — it would agree with itself under either
 * scheme. So this file proves it two independent ways:
 *
 *   1. A reference packer that has no concept of longs at all. It ORs every value into one
 *      arbitrary-precision integer at bit offset i*bits, then slices 64-bit windows out of it.
 *      Straddling is not implemented there, it is inherent, so a padded reader cannot pass.
 *   2. A GOLDEN VECTOR derived by hand, bit by bit, in the comment beside it. If both the reader and
 *      the reference packer were wrong in the same direction, this still fails.
 */
import { gzipSync } from 'node:zlib';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

import {
  bitsPerEntryFor,
  getAt,
  longsFromNbt,
  longsNeeded,
  unpackAll,
} from './dist/plan/bitarray.js';
import {
  blockAt,
  countBlocks,
  countPlaceable,
  isAir,
  localIndex,
  normaliseRegionBounds,
  parseLitematic,
} from './dist/plan/litematic.js';
import {
  describe,
  loadBuildFile,
  rotateOffset,
  rotatedSize,
  toWorld,
} from './dist/plan/buildfile.js';
import { formatRejections, placingItemNameFor, resolvePalette } from './dist/plan/palette.js';

const require = createRequire(import.meta.url);
const nbt = require('prismarine-nbt');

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
  const same = actual === expected;
  ok(same ? label : `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`, same);
}
function throws(label, fn, mustMention) {
  let message = null;
  try {
    fn();
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  if (message === null) {
    ok(`${label} (did not throw)`, false);
  } else if (mustMention && !message.toLowerCase().includes(mustMention.toLowerCase())) {
    ok(`${label} (threw, but message lacks "${mustMention}": ${message})`, false);
  } else {
    ok(label, true);
  }
}
async function throwsAsync(label, fn, mustMention) {
  let message = null;
  try {
    await fn();
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  if (message === null) {
    ok(`${label} (did not throw)`, false);
  } else if (mustMention && !message.toLowerCase().includes(mustMention.toLowerCase())) {
    ok(`${label} (threw, but message lacks "${mustMention}": ${message})`, false);
  } else {
    ok(label, true);
  }
}
function section(name) {
  console.log(`\n[${name}]`);
}

/* -------------------------------------------------------------------------- */
/* Independent reference packer — deliberately NOT the algorithm under test.    */
/* -------------------------------------------------------------------------- */

/**
 * Pack values as one contiguous bit stream, then cut 64-bit windows out of it. There is no
 * per-long logic here whatsoever, so entries straddle boundaries because a bit stream has no
 * boundaries — which is exactly what Litematica does.
 */
function packAsBitStream(values, bits) {
  let stream = 0n;
  for (let i = 0; i < values.length; i += 1) {
    stream |= BigInt(values[i]) << BigInt(i * bits);
  }
  const mask = (1n << 64n) - 1n;
  const count = Math.ceil((values.length * bits) / 64);
  const out = new BigUint64Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = (stream >> BigInt(i * 64)) & mask;
  }
  return out;
}

/** The padded 1.16+ chunk-section scheme. Only used to prove the reader REJECTS it. */
function packPadded(values, bits) {
  const per = Math.floor(64 / bits);
  const count = Math.ceil(values.length / per);
  const out = new BigUint64Array(count);
  for (let i = 0; i < values.length; i += 1) {
    const long = Math.floor(i / per);
    const slot = i % per;
    out[long] |= BigInt(values[i]) << BigInt(slot * bits);
  }
  return out;
}

/** Deterministic PRNG — a flaky test on a silent-corruption bug would be worse than no test. */
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
}

/**
 * BOTH halves are signed int32. protodef reads and writes a long with `readInt32BE`/`writeInt32BE`
 * on each word, so an unsigned low word is not merely unidiomatic — it throws ERR_OUT_OF_RANGE on
 * write, and only for longs whose low word happens to exceed 2^31. Small synthetic fixtures never
 * trip it, which is exactly why it is worth pinning here.
 */
function toNbtPairs(longs) {
  return Array.from(longs, (v) => [
    Number(BigInt.asIntN(32, v >> 32n)),
    Number(BigInt.asIntN(32, v & 0xffff_ffffn)),
  ]);
}

/* -------------------------------------------------------------------------- */

section('1. bits per entry (Litematica floors at 2, not vanilla 4)');
eq('a one-entry palette is still 2 bits', bitsPerEntryFor(1), 2);
eq('2 entries', bitsPerEntryFor(2), 2);
eq('3 entries', bitsPerEntryFor(3), 2);
eq('4 entries', bitsPerEntryFor(4), 2);
eq('5 entries needs 3', bitsPerEntryFor(5), 3);
eq('8 entries still 3', bitsPerEntryFor(8), 3);
eq('9 entries needs 4', bitsPerEntryFor(9), 4);
eq('16 entries still 4', bitsPerEntryFor(16), 4);
eq('17 entries needs 5', bitsPerEntryFor(17), 5);
eq('256 entries is 8', bitsPerEntryFor(256), 8);
eq('257 entries is 9', bitsPerEntryFor(257), 9);
throws('a zero-size palette is rejected', () => bitsPerEntryFor(0));

eq('longsNeeded rounds up', longsNeeded(12, 6), 2);
eq('longsNeeded is exact when bits divide 64', longsNeeded(32, 2), 1);

section('2. THE GOLDEN VECTOR — hand-derived, straddling');
/**
 * bits = 6, values = [1,2,3,4,5,6,7,8,9,10,63,62].
 *
 * 64 / 6 = 10.67, so entry 10 begins at bit 60 and spans the boundary: its low 4 bits live in the
 * top of long 0, its high 2 bits in the bottom of long 1. Laid out MSB-first, long 0 is
 *
 *   1111 | 001010 001001 001000 000111 000110 000101 000100 000011 000010 000001
 *   ^^^^   entry9  entry8 entry7 entry6 entry5 entry4 entry3 entry2 entry1 entry0
 *   low 4 bits of entry 10 (63 = 111111 -> 1111)
 *
 * = 1111001010001001001000000111000110000101000100000011000010000001
 * = 0xF289207185103081
 *
 * Long 1 holds entry 10's remaining high bits 11 at positions 0-1, then entry 11 (62 = 111110) at
 * positions 2-7:  bit7..bit0 = 1111 1011 = 0xFB.
 *
 * A padded reader would put entry 10 wholly inside long 1 and read 0 here.
 */
const GOLDEN_BITS = 6;
const GOLDEN_VALUES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 63, 62];
const GOLDEN_LONGS = BigUint64Array.from([0xf289207185103081n, 0x00000000000000fbn]);

const goldenOut = unpackAll(GOLDEN_LONGS, GOLDEN_VALUES.length, GOLDEN_BITS);
eq(
  'the hand-derived long array decodes to the hand-chosen values',
  Array.from(goldenOut).join(','),
  GOLDEN_VALUES.join(','),
);
eq('entry 10 is the straddling one and reads 63', getAt(GOLDEN_LONGS, 10, GOLDEN_BITS), 63);
eq('entry 11 lives entirely in long 1 and reads 62', getAt(GOLDEN_LONGS, 11, GOLDEN_BITS), 62);
ok(
  'the reference packer independently reproduces the hand-derived longs',
  packAsBitStream(GOLDEN_VALUES, GOLDEN_BITS).every((v, i) => v === GOLDEN_LONGS[i]),
);
/**
 * The two schemes need the same number of longs for a vector this small, so length alone cannot
 * separate them here — only the values can. This is why the golden vector exists at all.
 */
ok(
  'a PADDED packing of the same values decodes to something different',
  Array.from(unpackAll(packPadded(GOLDEN_VALUES, GOLDEN_BITS), GOLDEN_VALUES.length, GOLDEN_BITS)).join(',') !==
    GOLDEN_VALUES.join(','),
);

section('2b. the golden vector, adjudicated by two THIRD-PARTY readers');
/**
 * The strongest available evidence, and it needs no schematic and no server.
 *
 * prismarine-chunk ships both packings side by side for its own chunk decoding: `BitArray` is the
 * spanning pre-1.16 scheme that Litematica forked, and `BitArrayNoSpan` is the padded 1.16+ scheme.
 * Two opposed readers, written by someone else for an unrelated purpose, in the same directory.
 *
 * The third assertion is the one that matters: it proves the golden vector actually DISCRIMINATES.
 * A vector both oracles agree on would prove nothing at all, which is the trap a test at 2 or 4
 * bits falls into — at widths that divide 64 the two schemes are byte-identical.
 */
{
  const Spanning = require('prismarine-chunk/src/pc/common/BitArray');
  const Padded = require('prismarine-chunk/src/pc/common/BitArrayNoSpan');

  // BitArray.data is a Uint32Array of [lo0, hi0, lo1, hi1, ...] — little end of each long first.
  const toOracleWords = (longs) => {
    const words = [];
    for (const l of longs) {
      words.push(Number(l & 0xffffffffn));
      words.push(Number(l >> 32n));
    }
    return Uint32Array.from(words);
  };
  const readWith = (Ctor, longs, count, bits) => {
    const array = new Ctor({ bitsPerValue: bits, capacity: count });
    array.data = toOracleWords(longs);
    return Array.from({ length: count }, (_, i) => array.get(i)).join(',');
  };

  const expected = GOLDEN_VALUES.join(',');
  eq(
    "prismarine-chunk's SPANNING reader agrees with ours on the golden vector",
    readWith(Spanning, GOLDEN_LONGS, GOLDEN_VALUES.length, GOLDEN_BITS),
    expected,
  );
  ok(
    "prismarine-chunk's PADDED reader disagrees — so the vector really does discriminate",
    readWith(Padded, GOLDEN_LONGS, GOLDEN_VALUES.length, GOLDEN_BITS) !== expected,
  );

  /**
   * And the converse direction: let the third-party implementation do the PACKING, then decode it
   * with our reader. Neither the writer nor the layout is our code, so agreement cannot come from a
   * shared mistake.
   *
   * Restricted to bits <= 16: the oracle's `get` uses 32-bit ops and a `(1 << bits) - 1` mask, so it
   * is not trustworthy at the widest widths. Those stay covered by packAsBitStream above.
   */
  for (const bits of [2, 3, 5, 6, 7, 9, 11, 13, 16]) {
    const count = 777;
    const rng = lcg(0xc0ffee + bits);
    const max = 2 ** bits - 1;
    const values = Array.from({ length: count }, () => rng() % (max + 1));

    const writer = new Spanning({ bitsPerValue: bits, capacity: count });
    for (let i = 0; i < count; i += 1) {
      writer.set(i, values[i]);
    }
    // Reassemble the oracle's own words into 64-bit longs and hand them to our decoder.
    const longs = new BigUint64Array(writer.data.length / 2);
    for (let i = 0; i < longs.length; i += 1) {
      longs[i] = (BigInt(writer.data[i * 2 + 1] >>> 0) << 32n) | BigInt(writer.data[i * 2] >>> 0);
    }
    const decoded = unpackAll(longs, count, bits);
    ok(
      `${bits} bits: our reader decodes ${count} values packed by prismarine-chunk`,
      values.every((v, i) => decoded[i] === v),
    );
  }
}

section('3. signed 64-bit longs survive the NBT boundary');
const goldenPairs = toNbtPairs(GOLDEN_LONGS);
ok('the golden vector really does have a negative high word', goldenPairs[0][0] < 0);
// And a negative LOW word — 0x85103081. Both halves must be unsigned again before assembly; missing
// the low one corrupts every long whose low word has the top bit set, which is half of them.
ok('...and a negative low word', goldenPairs[0][1] < 0);
ok(
  'longsFromNbt reconstructs it unsigned',
  longsFromNbt(goldenPairs).every((v, i) => v === GOLDEN_LONGS[i]),
);
ok('bigint input passes through', longsFromNbt([-1n])[0] === 0xffff_ffff_ffff_ffffn);
throws('an unrecognised long encoding is rejected, not guessed', () => longsFromNbt(['nope']));
throws('a non-array BlockStates is rejected', () => longsFromNbt({ length: 2 }));

section('4. reader vs independent bit-stream packer, across widths');
for (const bits of [2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 16, 17, 24, 31, 32]) {
  const rng = lcg(0x5eed + bits);
  // 2 ** bits, not 1 << bits: the shift is a 32-bit signed op and goes negative at bits >= 31,
  // which would quietly generate garbage test data for exactly the widest cases.
  const max = 2 ** bits - 1;
  const count = 500;
  const values = Array.from({ length: count }, () => rng() % (max + 1));
  const packed = packAsBitStream(values, bits);
  const unpacked = unpackAll(packed, count, bits);
  const same = values.every((v, i) => unpacked[i] === v);
  ok(`${bits} bits: ${count} values survive the round trip`, same);

  // unpackAll walks an incremental cursor; getAt recomputes from scratch. Agreement between two
  // different implementations is what catches cursor drift on the straddling entries.
  let agree = true;
  for (let i = 0; i < count; i += 1) {
    if (getAt(packed, i, bits) !== unpacked[i]) {
      agree = false;
      break;
    }
  }
  ok(`${bits} bits: the incremental and direct readers agree`, agree);
}

section('5. reading past the end is an error, not a zero');
throws(
  'a short BlockStates array is rejected up front',
  () => unpackAll(packAsBitStream([1, 2, 3], 5), 100, 5),
  'straddle-packed',
);
throws('getAt past the end throws', () => getAt(GOLDEN_LONGS, 999, GOLDEN_BITS), 'array holds');

section('6. negative Size normalisation');
{
  const positive = normaliseRegionBounds({ x: 0, y: 0, z: 0 }, { x: 3, y: 4, z: 5 });
  eq('a positive region keeps its origin', `${positive.min.x},${positive.min.y},${positive.min.z}`, '0,0,0');
  eq('...and its size', `${positive.size.x},${positive.size.y},${positive.size.z}`, '3,4,5');
}
{
  // Dragged in the negative direction: Position is the MAXIMUM corner. A decoder that ignores the
  // sign builds the structure mirrored and offset, with nothing to indicate anything went wrong.
  const negative = normaliseRegionBounds({ x: 10, y: 20, z: 30 }, { x: -3, y: -4, z: -5 });
  eq('a negative region moves its origin to the true minimum', `${negative.min.x},${negative.min.y},${negative.min.z}`, '8,17,26');
  eq('...and its size becomes positive', `${negative.size.x},${negative.size.y},${negative.size.z}`, '3,4,5');
}
{
  const mixed = normaliseRegionBounds({ x: 5, y: 0, z: 5 }, { x: -2, y: 3, z: -2 });
  eq('mixed signs normalise per axis', `${mixed.min.x},${mixed.min.y},${mixed.min.z}`, '4,0,4');
  eq('...sizes all positive', `${mixed.size.x},${mixed.size.y},${mixed.size.z}`, '2,3,2');
}
throws('a zero-length axis is rejected', () => normaliseRegionBounds({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 1 }), 'zero');

section('7. YZX index order');
{
  const size = { x: 3, y: 5, z: 7 };
  eq('origin is index 0', localIndex(size, 0, 0, 0), 0);
  eq('x is the fastest axis', localIndex(size, 1, 0, 0), 1);
  eq('z is next', localIndex(size, 0, 0, 1), 3);
  eq('y is the slowest', localIndex(size, 0, 1, 0), 21);
  eq('the far corner is volume-1', localIndex(size, 2, 4, 6), 3 * 5 * 7 - 1);
  // Every position must map to a distinct index, or blocks silently overwrite each other.
  const seen = new Set();
  for (let y = 0; y < size.y; y += 1) {
    for (let z = 0; z < size.z; z += 1) {
      for (let x = 0; x < size.x; x += 1) {
        seen.add(localIndex(size, x, y, z));
      }
    }
  }
  eq('the mapping is a bijection over the volume', seen.size, size.x * size.y * size.z);
}

/* -------------------------------------------------------------------------- */
/* Synthetic .litematic end to end                                             */
/* -------------------------------------------------------------------------- */

/**
 * Build a real gzipped NBT .litematic in memory. This exercises the whole path the actual file will
 * take — gzip, big-endian NBT, [hi,lo] long pairs, palette, YZX unpacking — without needing the
 * operator's file present.
 */
function buildLitematic({ size, palette, values, bits, longs, version = 6, position = { x: 0, y: 0, z: 0 } }) {
  const packed = longs ?? packAsBitStream(values, bits ?? bitsPerEntryFor(palette.length));
  const vec = (v) => nbt.comp({ x: nbt.int(v.x), y: nbt.int(v.y), z: nbt.int(v.z) });
  const volume = Math.abs(size.x) * Math.abs(size.y) * Math.abs(size.z);

  const root = {
    type: 'compound',
    name: '',
    value: {
      Version: nbt.int(version),
      SubVersion: nbt.int(1),
      MinecraftDataVersion: nbt.int(4189),
      Metadata: nbt.comp({
        Name: nbt.string('synthetic'),
        Author: nbt.string('verify-plan'),
        Description: nbt.string(''),
        RegionCount: nbt.int(1),
        TotalBlocks: nbt.int(values ? values.filter((v) => v !== 0).length : 0),
        TotalVolume: nbt.int(volume),
        EnclosingSize: vec({ x: Math.abs(size.x), y: Math.abs(size.y), z: Math.abs(size.z) }),
      }),
      Regions: nbt.comp({
        Main: nbt.comp({
          Position: vec(position),
          Size: vec(size),
          BlockStatePalette: nbt.list(
            nbt.comp(
              palette.map((entry) =>
                entry.properties
                  ? {
                      Name: nbt.string(entry.name),
                      Properties: nbt.comp(
                        Object.fromEntries(Object.entries(entry.properties).map(([k, v]) => [k, nbt.string(v)])),
                      ),
                    }
                  : { Name: nbt.string(entry.name) },
              ),
            ),
          ),
          BlockStates: nbt.longArray(toNbtPairs(packed)),
        }),
      }),
    },
  };
  return gzipSync(nbt.writeUncompressed(root));
}

section('8. a synthetic .litematic, end to end');
{
  const palette = [
    { name: 'minecraft:air' },
    { name: 'minecraft:chest', properties: { facing: 'north', type: 'single', waterlogged: 'false' } },
    { name: 'minecraft:hopper', properties: { facing: 'down', enabled: 'true' } },
    { name: 'minecraft:obsidian' },
    { name: 'minecraft:stone' },
  ];
  // 5 palette entries -> 3 bits, which does NOT divide 64, so entries genuinely straddle.
  const size = { x: 4, y: 3, z: 2 };
  const volume = size.x * size.y * size.z;
  const values = new Array(volume).fill(0);
  const put = (x, y, z, v) => {
    values[localIndex(size, x, y, z)] = v;
  };
  put(0, 0, 0, 3); // obsidian at the origin
  put(1, 0, 0, 1); // chest
  put(0, 1, 0, 2); // hopper directly above the obsidian
  put(3, 2, 1, 4); // stone at the far corner

  const schematic = await parseLitematic(buildLitematic({ size, palette, values, bits: 3 }));
  const region = schematic.regions[0];

  eq('one region', schematic.regions.length, 1);
  eq('the palette survives', region.palette.length, 5);
  eq('bits per entry is 3', region.bitsPerEntry, 3);
  ok('3 bits does not divide 64, so this file really is straddled', 64 % 3 !== 0);
  eq('volume', region.volume, volume);
  eq('the data version is carried through', schematic.minecraftDataVersion, 4189);

  eq('block at the origin', blockAt(region, 0, 0, 0).name, 'minecraft:obsidian');
  eq('block one step along x', blockAt(region, 1, 0, 0).name, 'minecraft:chest');
  eq('block one step along y', blockAt(region, 0, 1, 0).name, 'minecraft:hopper');
  eq('block at the far corner', blockAt(region, 3, 2, 1).name, 'minecraft:stone');
  eq('an untouched position is air', blockAt(region, 2, 0, 0).name, 'minecraft:air');

  eq('properties survive as strings', blockAt(region, 1, 0, 0).properties['facing'], 'north');
  eq('boolean properties are strings too', blockAt(region, 1, 0, 0).properties['waterlogged'], 'false');
  eq('a property-less entry has an empty map', Object.keys(blockAt(region, 0, 0, 0).properties).length, 0);

  ok('air is recognised', isAir({ name: 'minecraft:air', properties: {} }));
  ok('cave air is air too', isAir({ name: 'minecraft:cave_air', properties: {} }));
  ok('a chest is not air', !isAir(blockAt(region, 1, 0, 0)));

  const counts = countBlocks(schematic);
  eq('the manifest counts chests', counts.get('minecraft:chest'), 1);
  eq('the manifest counts hoppers', counts.get('minecraft:hopper'), 1);
  ok('the manifest excludes air entirely', !counts.has('minecraft:air'));
  eq('total placeable matches what we put in', countPlaceable(schematic), 4);

  throws('reading outside the region throws', () => blockAt(region, 4, 0, 0), 'outside');
}

section('9. the packing self-check rejects a padded file');
{
  // 20 palette entries -> 5 bits. At 1000 entries the two schemes need different long counts
  // (straddled 79, padded 84), so the length check alone is a complete detector here.
  const palette = Array.from({ length: 20 }, (_, i) => ({ name: `minecraft:test_${i}` }));
  const size = { x: 10, y: 10, z: 10 };
  const values = new Array(1000).fill(1);
  eq('straddled long count', longsNeeded(1000, 5), 79);
  eq('padded long count differs', packPadded(values, 5).length, 84);

  await throwsAsync(
    'a padded BlockStates array is refused by name',
    () => parseLitematic(buildLitematic({ size, palette, values, bits: 5, longs: packPadded(values, 5) })),
    'PADDED',
  );
}

section('10. malformed schematics fail loudly');
{
  const palette = [{ name: 'minecraft:air' }, { name: 'minecraft:stone' }];
  const size = { x: 2, y: 2, z: 2 };
  await throwsAsync(
    'an ancient Version is refused rather than misread',
    () => parseLitematic(buildLitematic({ size, palette, values: new Array(8).fill(1), version: 3 })),
    'Version',
  );
  await throwsAsync(
    'a palette index beyond the palette is caught',
    () =>
      parseLitematic(
        // 2 entries -> 2 bits, but write 3s: a value the palette cannot satisfy.
        buildLitematic({ size, palette, values: new Array(8).fill(3), bits: 2 }),
      ),
    'palette index',
  );
}

section('11. build file and orientation');
{
  // A FABRICATED anchor, deliberately near the origin. Real coordinates never appear in a file that
  // is committed, and this one is.
  const FAKE_ANCHOR = { x: 1200, y: 64, z: -3400 };
  const tmp = join(tmpdir(), 'stashbuilder-verify-buildfile.json');
  // `rotation: 'none'` is in the base so each test varies one field; JSON.stringify drops any key an
  // override sets back to undefined, which is how the "no rotation given" cases are expressed.
  const writeBuild = (overrides) => {
    writeFileSync(
      tmp,
      JSON.stringify({
        name: 'fixture',
        schematic: './x.litematic',
        anchor: FAKE_ANCHOR,
        rotation: 'none',
        ...overrides,
      }),
    );
    return tmp;
  };

  eq('rotatedSize is unchanged by a half turn', JSON.stringify(rotatedSize({ x: 3, y: 5, z: 7 }, 'cw180')), JSON.stringify({ x: 3, y: 5, z: 7 }));
  eq('rotatedSize swaps horizontals on a quarter turn', JSON.stringify(rotatedSize({ x: 3, y: 5, z: 7 }, 'cw90')), JSON.stringify({ x: 7, y: 5, z: 3 }));

  // The compass runs north -> east -> south -> west clockwise, and in Minecraft north is -Z, east +X.
  eq('a clockwise quarter turn sends north to east', JSON.stringify(rotateOffset('cw90', 0, 0, -1)), JSON.stringify({ x: 1, y: 0, z: 0 }));
  eq('...and east to south', JSON.stringify(rotateOffset('cw90', 1, 0, 0)), JSON.stringify({ x: 0, y: 0, z: 1 }));
  eq('a half turn negates both horizontals', JSON.stringify(rotateOffset('cw180', 2, 9, -5)), JSON.stringify({ x: -2, y: 9, z: 5 }));
  eq('height is never rotated', rotateOffset('cw270', 4, 77, 6).y, 77);
  {
    let p = { x: 3, y: 1, z: -8 };
    for (let i = 0; i < 4; i += 1) {
      p = rotateOffset('cw90', p.x, p.y, p.z);
    }
    eq('four quarter turns are the identity', JSON.stringify(p), JSON.stringify({ x: 3, y: 1, z: -8 }));
  }

  {
    const placement = loadBuildFile(writeBuild({ rotation: 'none' }));
    eq('an unrotated placement is anchor + region + local', JSON.stringify(toWorld(placement, { x: 2, y: 0, z: -1 }, 10, 3, 5)), JSON.stringify({ x: FAKE_ANCHOR.x + 12, y: FAKE_ANCHOR.y + 3, z: FAKE_ANCHOR.z + 4 }));
    eq('the anchor itself is local origin at region origin', JSON.stringify(toWorld(placement, { x: 0, y: 0, z: 0 }, 0, 0, 0)), JSON.stringify(FAKE_ANCHOR));

    // describe() is the ONLY thing callers should log about a placement.
    const text = describe(placement);
    ok('describe() names the build', text.includes('fixture'));
    ok(
      'describe() leaks no part of the anchor',
      !text.includes(String(FAKE_ANCHOR.x)) && !text.includes(String(FAKE_ANCHOR.z)),
    );
  }

  eq(
    'facing south means no rotation',
    loadBuildFile(writeBuild({ facing: 'south', rotation: undefined })).rotation,
    'none',
  );
  eq('an explicit rotation beats facing', loadBuildFile(writeBuild({ facing: 'west', rotation: 'none' })).rotation, 'none');
  eq('the schematic path resolves relative to the build file', isAbsolute(loadBuildFile(writeBuild({})).schematicPath), true);
  throws(
    'a build file with neither rotation nor facing is rejected',
    () => loadBuildFile(writeBuild({ rotation: undefined })),
    'rotation',
  );

  // Both of these are refused on purpose: the conventions are unverified, and a wrong one builds a
  // correctly shaped structure in the wrong place or back to front.
  throws('an unverified rotation is refused, not guessed', () => loadBuildFile(writeBuild({ rotation: 'cw90' })), 'pivot');
  throws(
    'facing west derives cw90 and is then refused',
    () => loadBuildFile(writeBuild({ facing: 'west', rotation: undefined })),
    'cw90',
  );
  throws('an unverified mirror is refused', () => loadBuildFile(writeBuild({ mirror: 'left-right' })), 'reversed');

  throws('a missing anchor is rejected', () => loadBuildFile(writeBuild({ anchor: undefined })), 'anchor');
  throws('a non-numeric anchor axis is rejected', () => loadBuildFile(writeBuild({ anchor: { x: 1, y: 'sixty', z: 3 } })), 'finite');
  throws('a missing schematic path is rejected', () => loadBuildFile(writeBuild({ schematic: undefined })), 'schematic');
  throws(
    'an unknown facing is rejected',
    () => loadBuildFile(writeBuild({ facing: 'sideways', rotation: undefined })),
    'facing',
  );

  rmSync(tmp, { force: true });
}

section('12. palette resolution against the real 1.20.1 registry');
{
  const P = (name, properties) => ({ name, properties: properties ?? {} });
  const one = (entry) => {
    const r = resolvePalette([entry]);
    return { block: r.entries[0], rejection: r.rejections[0] ?? null, warnings: r.warnings };
  };

  {
    const { block } = one(P('minecraft:air'));
    eq('air resolves to nothing to place', block, null);
  }

  {
    const { block } = one(P('minecraft:chest', { facing: 'north', type: 'single', waterlogged: 'false' }));
    eq('a chest resolves', block.blockName, 'chest');
    // THE ITEM-SPACE TRAP: chest is block id 177 but item id 277. Handing a block id to bot.equip
    // silently equips whatever item happens to share that number.
    eq('the item id is from the ITEM space, not the block space', block.itemId, 277);
    eq('facing is significant — the bot chooses it', block.significantProps['facing'], 'north');
    eq('...via the yaw-opposite strategy', block.facingStrategy, 'yaw-opposite');
    eq('chest type is contextual, not derived — sneak and order decide it', block.contextualProps['type'], 'single');
    eq('waterlogged is server-derived', block.derivedProps['waterlogged'], 'false');
  }

  {
    // ender_chest.drops is [268] = obsidian. Anything that sourced the placing item from drops would
    // send the bot to place obsidian and never notice.
    const { block } = one(P('minecraft:ender_chest', { facing: 'south', waterlogged: 'false' }));
    eq('an ender chest is placed with the ender chest item, not what it drops', block.itemId, 359);
    eq('...and not obsidian', block.itemName, 'ender_chest');
  }

  eq('a shulker box takes facing from the clicked face', one(P('minecraft:shulker_box', { facing: 'up' })).block.facingStrategy, 'clicked-face');
  eq('a coloured shulker box matches by suffix', one(P('minecraft:red_shulker_box', { facing: 'up' })).block.facingStrategy, 'clicked-face');
  {
    const { block } = one(P('minecraft:hopper', { facing: 'down', enabled: 'true' }));
    eq('a hopper has its own facing strategy', block.facingStrategy, 'hopper');
    eq('hopper enabled is server-derived', block.derivedProps['enabled'], 'true');
  }
  {
    const { block } = one(P('minecraft:oak_stairs', { facing: 'east', half: 'bottom', shape: 'straight', waterlogged: 'false' }));
    eq('stairs point away from the placer', block.facingStrategy, 'yaw-direct');
    eq('stairs half is significant — cursor Y picks it', block.significantProps['half'], 'bottom');
    eq('stairs shape is contextual — neighbours decide it', block.contextualProps['shape'], 'straight');
  }
  eq('slab type IS significant, unlike chest type', one(P('minecraft:oak_slab', { type: 'top', waterlogged: 'false' })).block.significantProps['type'], 'top');

  {
    // The only identifier that changed name across the gap, found by diffing the two registries.
    const { block, rejection } = one(P('minecraft:short_grass'));
    eq('short_grass is renamed rather than rejected', rejection, null);
    eq('...to its 1.20.1 name', block.blockName, 'grass');
  }

  {
    const { block, rejection } = one(P('minecraft:crafter'));
    eq('a block that only exists in 1.21.4 is rejected', rejection.reason, 'block-missing-in-target');
    eq('...and never silently becomes air', block, null);
    ok('...with a message that explains why', rejection.detail.includes('1.21.4'));
  }

  eq('a modded block is rejected', one(P('somemod:reactor')).rejection.reason, 'not-vanilla');

  {
    // THE fromProperties TRAP, caught at compile time. facing='up' is not legal for a chest;
    // prismarine-block would have handed back state 2949, which belongs to oak_stairs.
    const { rejection } = one(P('minecraft:chest', { facing: 'up', type: 'single', waterlogged: 'false' }));
    eq('an illegal property value is rejected', rejection.reason, 'unknown-property-value');
    ok('...naming the legal values', rejection.detail.includes('north|south|west|east'));
  }

  eq(
    'a waterlogged block is rejected as unreachable',
    one(P('minecraft:chest', { facing: 'north', type: 'single', waterlogged: 'true' })).rejection.reason,
    'unreachable-state',
  );
  eq(
    'non-persistent leaves are rejected as unreachable',
    one(P('minecraft:oak_leaves', { distance: '7', persistent: 'false', waterlogged: 'false' })).rejection.reason,
    'unreachable-state',
  );

  // Integer properties do not all start at zero: leaves' distance is 1..7, snow's layers is 1..8.
  // Validating them as 0..num_values-1 rejects the top legal value and accepts an illegal zero.
  eq(
    'the top of an integer range is legal',
    one(P('minecraft:oak_leaves', { distance: '7', persistent: 'true', waterlogged: 'false' })).rejection,
    null,
  );
  eq(
    'a value below an integer range is not',
    one(P('minecraft:oak_leaves', { distance: '0', persistent: 'true', waterlogged: 'false' })).rejection.reason,
    'unknown-property-value',
  );
  eq('snow layers count from one', one(P('minecraft:snow', { layers: '8' })).rejection, null);

  {
    // observer has `facing` but no entry in the strategy table. Guessing would build a working,
    // complete, wrongly-oriented structure.
    const { rejection } = one(P('minecraft:observer', { facing: 'north', powered: 'false' }));
    eq('a facing block with no orientation strategy is rejected', rejection.reason, 'unknown-facing-strategy');
    ok('...telling the operator where to add one', rejection.detail.includes('palette.ts'));
  }

  {
    // An unknown KEY is survivable — there is nothing to plan and nothing to verify.
    const { block, rejection, warnings } = one(P('minecraft:chest', { facing: 'north', type: 'single', nonsense: 'yes' }));
    eq('an unknown property key does not reject', rejection, null);
    ok('...but is warned about', warnings.some((w) => w.includes('nonsense')));
    ok('...and is dropped rather than carried', block.significantProps['nonsense'] === undefined);
  }

  // --- placing items: the block name is NOT always the item name -------------------------------
  eq('a fluid is placed from a bucket', placingItemNameFor('water'), 'water_bucket');
  eq('lava likewise', placingItemNameFor('lava'), 'lava_bucket');
  eq('a wall sign is placed with the ordinary sign', placingItemNameFor('oak_wall_sign'), 'oak_sign');
  eq('a wall hanging sign too', placingItemNameFor('spruce_wall_hanging_sign'), 'spruce_hanging_sign');
  eq('a wall banner', placingItemNameFor('white_wall_banner'), 'white_banner');
  eq('a wall skull', placingItemNameFor('skeleton_wall_skull'), 'skeleton_skull');
  eq('a coral wall fan', placingItemNameFor('tube_coral_wall_fan'), 'tube_coral_fan');
  eq('a prefixed wall torch', placingItemNameFor('soul_wall_torch'), 'soul_torch');
  eq('redstone wall torch', placingItemNameFor('redstone_wall_torch'), 'redstone_torch');
  // No material prefix, so the suffix rule cannot reach it — it needs an explicit entry.
  eq('the bare wall torch', placingItemNameFor('wall_torch'), 'torch');
  eq('an ordinary block is its own item', placingItemNameFor('chest'), 'chest');

  {
    const { block, rejection } = one(P('minecraft:oak_wall_sign', { facing: 'north', waterlogged: 'false' }));
    eq('a wall sign resolves rather than being rejected', rejection, null);
    eq('...to the sign item', block.itemName, 'oak_sign');
    eq('...oriented by the clicked face', block.facingStrategy, 'clicked-face');
  }

  // --- stack sizes are not all 64 ---------------------------------------------------------------
  eq('a chest stacks to 64', one(P('minecraft:chest', { facing: 'north', type: 'single', waterlogged: 'false' })).block.stackSize, 64);
  eq('a sign stacks to 16', one(P('minecraft:oak_wall_sign', { facing: 'north', waterlogged: 'false' })).block.stackSize, 16);
  eq('a bucket does not stack at all', one(P('minecraft:water', { level: '0' })).block.stackSize, 1);

  // --- flowing fluid is produced, not placed ----------------------------------------------------
  {
    const source = resolvePalette([P('minecraft:water', { level: '0' })]);
    eq('a water SOURCE is placeable', source.entries[0].itemName, 'water_bucket');
    eq('...and is not skipped', source.skipped.length, 0);

    const flowing = resolvePalette([P('minecraft:water', { level: '3' })]);
    eq('flowing water is not placed', flowing.entries[0], null);
    eq('...and is not a rejection either', flowing.rejections.length, 0);
    eq('...it is recorded as a skip', flowing.skipped[0].reason, 'flowing-fluid');
  }
  eq('air is recorded as a skip too, never silently dropped', resolvePalette([P('minecraft:air')]).skipped[0].reason, 'air');

  {
    // Resolution accumulates: one run reports everything wrong with the schematic.
    const result = resolvePalette([P('minecraft:air'), P('minecraft:crafter'), P('minecraft:chest', { facing: 'up' }), P('minecraft:vault')]);
    eq('every bad entry is reported, not just the first', result.rejections.length, 3);
    eq('the entry array stays index-parallel with the palette', result.entries.length, 4);
    eq('formatRejections produces one line each', formatRejections(result.rejections).length, 3);
  }
}

section('13. the real schematic');
{
  const candidates = [
    './schematics/MelonBank_stash_19K_OW_FINAL.litematic',
    './schematics/melonbank-stash-19k.litematic',
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    console.log('  SKIP the operator schematic is not on this machine yet.');
    console.log(`       Drop it at ${candidates[0]} and re-run to validate against real data.`);
    console.log('       Everything above is synthetic: it proves the decoder self-consistent and');
    console.log('       straddle-correct, but only the real file proves the format assumptions.');
  } else {
    const schematic = await parseLitematic(readFileSync(found));
    ok('the real schematic parses', schematic.regions.length > 0);
    const total = countPlaceable(schematic);
    ok('it contains blocks', total > 0);
    if (schematic.metadata.totalBlocks >= 0) {
      /**
       * THE ADJUDICATOR. Litematica computed and stored this number itself, from the same data, in
       * a different program. Agreement exercises bit width, straddling, YZX index order, negative
       * size normalisation and the air set all at once — and a straddle error changes it. This is
       * the strongest evidence available that the decode is right, and it needs no server.
       */
      eq("our count matches Litematica's own TotalBlocks", total, schematic.metadata.totalBlocks);
    }
    // The real file uses 5 bits per entry, which does not divide 64 — so entries genuinely straddle
    // and the padded scheme would have produced a different answer above.
    ok(
      'the real file exercises straddling (bits do not divide 64)',
      schematic.regions.some((r) => 64 % r.bitsPerEntry !== 0),
    );
    for (const region of schematic.regions) {
      ok(`region "${region.name}" indices are all in palette range`, region.indices.every((i) => i < region.palette.length));
      const resolved = resolvePalette(region.palette);
      ok(
        `region "${region.name}" resolves fully under the 1.20.1 pin`,
        resolved.rejections.length === 0,
      );
      if (resolved.rejections.length > 0) {
        for (const line of formatRejections(resolved.rejections)) {
          console.log(`       ${line}`);
        }
      }
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
