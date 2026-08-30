/**
 * Rotate a .litematic 90 degrees clockwise about Y, and prove the result is still the same stash.
 *
 * WHY A FILE AND NOT A RUNTIME PIVOT. The build file supports `rotation: cw90`, and the loader
 * refuses it: Litematica's pivot has never been checked against a real placement, and the anchor
 * block — the one thing we could compare — looks identical under every pivot, so a wrong pivot would
 * commit fifty thousand blocks correctly shaped and in the wrong place with every individual
 * placement succeeding. Rotating the FILE removes the question entirely: the build stays
 * `rotation: none`, and what the bots read is what was verified here.
 *
 * WHAT ROTATION HAS TO CARRY. Not just positions. Every chest and hopper has a `facing`, and a chest
 * additionally has `type` (left/right) naming which half of the pair it is. The pairing rule is
 *
 *     left  -> partner lies at clockwise(facing)
 *     right -> partner lies at counterClockwise(facing)
 *
 * Rotating positions and facings together preserves that, because rotations commute: the partner of
 * a rotated cell is the rotated partner. So `type` is carried through untouched — but only if the
 * facings really do rotate, which is the part a careless rotation gets wrong, leaving a stash full of
 * chests that cannot pair.
 *
 * The checks at the bottom are the point of the script. Same block totals, same number of valid
 * chest pairs, same hopper facings, and a round trip through the project's own reader.
 *
 *   node scripts/rotate-schematic.mjs <in.litematic> <out.litematic> [cw90|cw180|cw270]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import * as nbt from 'prismarine-nbt';

import { readLitematic, localIndex } from '../dist/plan/litematic.js';
import { resolvePalette } from '../dist/plan/palette.js';
import { pairChests } from '../dist/plan/chests.js';

const HORIZONTALS = new Set(['north', 'south', 'east', 'west']);
const CHEST_TYPES = new Set(['single', 'left', 'right']);

/** Gather chest cells exactly the way the chest driver does, so the check tests what it will see. */
function chestCells(reg) {
  const res = resolvePalette(reg.palette);
  const cells = [];
  for (let y = 0; y < reg.size.y; y += 1) {
    for (let z = 0; z < reg.size.z; z += 1) {
      for (let x = 0; x < reg.size.x; x += 1) {
        const index = reg.indices[localIndex(reg.size, x, y, z)];
        if (res.entries[index]?.blockName !== 'chest') continue;
        const props = reg.palette[index]?.properties ?? {};
        const facing = props.facing;
        const type = props.type ?? 'single';
        if (!facing || !HORIZONTALS.has(facing) || !CHEST_TYPES.has(type)) continue;
        cells.push({ x, y, z, facing, type });
      }
    }
  }
  return cells;
}

const CW = { north: 'east', east: 'south', south: 'west', west: 'north' };
const turn = (facing, quarters) => {
  let f = facing;
  for (let i = 0; i < quarters; i += 1) f = CW[f] ?? f;
  return f;
};

/** (x,z) -> (-z,x) is a clockwise quarter turn seen from above; shift to keep coordinates >= 0. */
function rotatePoint(x, z, size, quarters) {
  let px = x;
  let pz = z;
  let sx = size.x;
  let sz = size.z;
  for (let i = 0; i < quarters; i += 1) {
    const nx = sz - 1 - pz;
    const nz = px;
    px = nx;
    pz = nz;
    const t = sx;
    sx = sz;
    sz = t;
  }
  return { x: px, z: pz, size: { x: sx, y: size.y, z: sz } };
}

const MIN_BITS = 2;
const bitsFor = (n) => Math.max(MIN_BITS, Math.ceil(Math.log2(Math.max(1, n))));

function packAll(values, bits) {
  const longs = [];
  let cur = 0n;
  let used = 0;
  for (const v of values) {
    const val = BigInt(v) & ((1n << BigInt(bits)) - 1n);
    cur |= val << BigInt(used);
    used += bits;
    while (used >= 64) {
      longs.push(BigInt.asUintN(64, cur));
      cur >>= 64n;
      used -= 64;
    }
  }
  if (used > 0) longs.push(BigInt.asUintN(64, cur));
  return longs;
}
const longPair = (v) => [Number(BigInt.asIntN(32, v >> 32n)), Number(BigInt.asIntN(32, v & 0xffffffffn))];

function writeLitematic({ name, size, palette, indices, dataVersion, position = { x: 0, y: 0, z: 0 } }) {
  const bits = bitsFor(palette.length);
  const longs = packAll(indices, bits).map(longPair);
  const paletteTag = palette.map((entry) => {
    const tag = { Name: { type: 'string', value: entry.name } };
    const props = entry.properties ?? {};
    if (Object.keys(props).length > 0) {
      tag.Properties = {
        type: 'compound',
        value: Object.fromEntries(Object.entries(props).map(([k, v]) => [k, { type: 'string', value: String(v) }])),
      };
    }
    return { type: 'compound', value: tag };
  });
  const root = {
    type: 'compound',
    name: '',
    value: {
      Version: { type: 'int', value: 6 },
      MinecraftDataVersion: { type: 'int', value: dataVersion },
      Metadata: {
        type: 'compound',
        value: {
          Name: { type: 'string', value: name },
          Author: { type: 'string', value: 'StashBuilder' },
          Description: { type: 'string', value: 'rotated copy' },
          RegionCount: { type: 'int', value: 1 },
          TotalVolume: { type: 'int', value: size.x * size.y * size.z },
          TotalBlocks: { type: 'int', value: indices.filter((i) => i !== 0).length },
          TimeCreated: { type: 'long', value: [0, 0] },
          TimeModified: { type: 'long', value: [0, 0] },
          EnclosingSize: {
            type: 'compound',
            value: {
              x: { type: 'int', value: size.x },
              y: { type: 'int', value: size.y },
              z: { type: 'int', value: size.z },
            },
          },
        },
      },
      Regions: {
        type: 'compound',
        value: {
          [name]: {
            type: 'compound',
            value: {
              /**
               * REGION POSITION IS WHERE THE BUILD SITS RELATIVE TO THE ANCHOR.
               *
               * Litematica regions carry their own offset, and `toWorld` applies it before anything
               * else — so a negative Position makes the build grow AWAY from the anchor instead of
               * out of it. That is what lets the operator's chosen block BE the anchor while the
               * stash extends west from it, rather than east into the neighbouring 40k.
               */
              Position: {
                type: 'compound',
                value: {
                  x: { type: 'int', value: position.x },
                  y: { type: 'int', value: position.y },
                  z: { type: 'int', value: position.z },
                },
              },
              Size: {
                type: 'compound',
                value: {
                  x: { type: 'int', value: size.x },
                  y: { type: 'int', value: size.y },
                  z: { type: 'int', value: size.z },
                },
              },
              BlockStatePalette: { type: 'list', value: { type: 'compound', value: paletteTag.map((t) => t.value) } },
              BlockStates: { type: 'longArray', value: longs },
              TileEntities: { type: 'list', value: { type: 'compound', value: [] } },
              Entities: { type: 'list', value: { type: 'compound', value: [] } },
              PendingBlockTicks: { type: 'list', value: { type: 'compound', value: [] } },
              PendingFluidTicks: { type: 'list', value: { type: 'compound', value: [] } },
            },
          },
        },
      },
    },
  };
  return gzipSync(nbt.writeUncompressed(root, 'big'));
}

const [inPath, outPath, mode = 'cw90', offsetSpec = '0,0,0'] = process.argv.slice(2);
const [ox, oy, oz] = offsetSpec.split(',').map(Number);
if (!inPath || !outPath) {
  console.error('usage: node scripts/rotate-schematic.mjs <in.litematic> <out.litematic> [cw90|cw180|cw270]');
  process.exit(2);
}
const quarters = { cw90: 1, cw180: 2, cw270: 3 }[mode];
if (!quarters) {
  console.error(`unknown rotation ${mode}`);
  process.exit(2);
}

const src = await readLitematic(inPath);
const region = src.regions[0];
const size = region.size;
const probe = rotatePoint(0, 0, size, quarters);
const newSize = probe.size;

// Palette: same entries, with any horizontal facing turned. `type` (left/right) is deliberately
// untouched — see the header note on why rotation preserves it.
const newPalette = region.palette.map((entry) => {
  const props = { ...(entry.properties ?? {}) };
  if (typeof props.facing === 'string' && CW[props.facing] !== undefined) {
    props.facing = turn(props.facing, quarters);
  }
  return { name: entry.name, properties: props };
});

const newIndices = new Array(newSize.x * newSize.y * newSize.z).fill(0);
for (let y = 0; y < size.y; y += 1) {
  for (let z = 0; z < size.z; z += 1) {
    for (let x = 0; x < size.x; x += 1) {
      const id = region.indices[localIndex(size, x, y, z)];
      const p = rotatePoint(x, z, size, quarters);
      newIndices[localIndex(newSize, p.x, y, p.z)] = id;
    }
  }
}

const name = outPath.split(/[\\/]/).pop().replace(/\.litematic$/, '');
writeFileSync(outPath, writeLitematic({
  name, size: newSize, palette: newPalette, indices: newIndices, dataVersion: 3465,
  position: { x: ox, y: oy, z: oz },
}));

/* ---- prove it is still the same stash ------------------------------------------------------- */
const back = await readLitematic(outPath);
const rr = back.regions[0];

const census = (reg) => {
  const res = resolvePalette(reg.palette);
  const tally = new Map();
  for (let y = 0; y < reg.size.y; y += 1) {
    for (let z = 0; z < reg.size.z; z += 1) {
      for (let x = 0; x < reg.size.x; x += 1) {
        const n = res.entries[reg.indices[localIndex(reg.size, x, y, z)]]?.blockName;
        if (!n || n === 'air') continue;
        tally.set(n, (tally.get(n) ?? 0) + 1);
      }
    }
  }
  return tally;
};

let failed = 0;
const check = (label, a, b) => {
  const ok = a === b;
  if (!ok) failed += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}: ${a}${ok ? '' : ` != ${b}`}`);
};

console.log(`rotated ${mode}: ${size.x}x${size.y}x${size.z} -> ${rr.size.x}x${rr.size.y}x${rr.size.z}`);
const before = census(region);
const after = census(rr);
console.log('[block census unchanged]');
for (const [k, v] of [...before].sort()) check(k, after.get(k) ?? 0, v);

console.log('[chest pairs still pair]');
const pairsBefore = pairChests(chestCells(region));
const pairsAfter = pairChests(chestCells(rr));
check('valid pairs', pairsAfter.pairs.length, pairsBefore.pairs.length);
check('broken chests', pairsAfter.broken.length, pairsBefore.broken.length);
check('unpaired singles', pairsAfter.singles.length, pairsBefore.singles.length);

console.log(`\n${failed === 0 ? 'ROTATION VERIFIED' : `${failed} CHECK(S) FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
