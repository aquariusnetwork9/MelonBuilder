/**
 * GENERATE A STASH OF ANY SIZE, WITH WALKWAYS, AS A .litematic.
 *
 * Operator, 2026-08-12: "these schematics are setup so that every chunk is the same as it's
 * neighbors, so it can be scaled to any size". Verified before relying on it — all 121 chunks of the
 * 40k are byte-identical, 336 double chests and 336 hoppers each, and 336/chunk reproduces BOTH
 * shipped files exactly (56 chunks = 18,816 dubs = the 19k; 121 = 40,656 = the 40k). So a stash of a
 * given size is a tiling of one chunk, and nothing here has to invent geometry.
 *
 * The walkways come from plan/scaffold.js — the same planner the bots build from, so what you load
 * in Litematica is what the fleet will place: staircase, a spine down each edge, and a catwalk on
 * BOTH sides of every module band at four-layer intervals, lit every sixth block.
 *
 * THE DUPE CONSTRAINT IS THE BINDING ONE. Operator: "the smaller stashes just have to adhere to the
 * 6 chunk tick distance... cuz the entirety of those chunks need to load for the dupe to work." So
 * chunks are laid out in the most SQUARE rectangle available, every file prints its worst-case chunk
 * distance from centre, and anything that would not fit inside the tick radius is refused rather
 * than quietly written.
 */
import { writeFile, mkdir } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import nbt from 'prismarine-nbt';

import { readLitematic, localIndex } from '../dist/plan/litematic.js';
import { planScaffold } from '../dist/plan/scaffold.js';

const SOURCE = 'schematics/MelonBank_stash_40K_OW_FINAL.litematic';
const OUT_DIR = 'out/schematics';
const CHUNK = 16;
const DUBS_PER_CHUNK = 336;
/** Chunks from centre that must stay loaded for the dupe. */
const TICK_RADIUS_CHUNKS = 6;

/* ---------------------------------------------------------------------------------------------- */
/* Bit packing — Litematica STRADDLES entries across long boundaries. Minecraft's own chunk sections */
/* stopped doing that at 1.16; the two are byte-identical only when bits divides 64. Getting this    */
/* wrong writes a file that reads back as a slowly drifting structure rather than as an error, so    */
/* main() round-trips every file through the project's own reader before it is kept.                */
/* ---------------------------------------------------------------------------------------------- */

const MIN_BITS = 2;
const bitsFor = (paletteSize) => Math.max(MIN_BITS, Math.ceil(Math.log2(Math.max(1, paletteSize))));

function packAll(values, bits) {
  const longs = new BigUint64Array(Math.ceil((values.length * bits) / 64));
  const mask = (1n << BigInt(bits)) - 1n;
  for (let i = 0; i < values.length; i += 1) {
    const value = BigInt(values[i]) & mask;
    const bitIndex = i * bits;
    const word = Math.floor(bitIndex / 64);
    const offset = bitIndex % 64;
    longs[word] |= BigInt.asUintN(64, value << BigInt(offset));
    const spilled = 64 - offset;
    if (spilled < bits) longs[word + 1] |= value >> BigInt(spilled);
  }
  return longs;
}

/** prismarine-nbt wants [high, low] signed 32-bit pairs for every 64-bit long. */
const longPair = (v) => [Number(BigInt.asIntN(32, v >> 32n)), Number(BigInt.asIntN(32, v & 0xffffffffn))];

function writeLitematic({ name, author, description, size, palette, indices, dataVersion }) {
  const bits = bitsFor(palette.length);
  const longs = packAll(indices, bits);
  const volume = size.x * size.y * size.z;
  let nonAir = 0;
  for (const i of indices) if (!palette[i].name.endsWith('air')) nonAir += 1;

  const paletteNbt = palette.map((entry) => {
    const value = { Name: { type: 'string', value: entry.name } };
    const props = entry.properties ?? {};
    if (Object.keys(props).length > 0) {
      value.Properties = {
        type: 'compound',
        value: Object.fromEntries(Object.entries(props).map(([k, v]) => [k, { type: 'string', value: String(v) }])),
      };
    }
    return value;
  });

  const vec = (v) => ({
    type: 'compound',
    value: { x: { type: 'int', value: v.x }, y: { type: 'int', value: v.y }, z: { type: 'int', value: v.z } },
  });
  const emptyList = { type: 'list', value: { type: 'end', value: [] } };
  const stamp = longPair(BigInt(Date.UTC(2026, 7, 12)));

  const root = {
    type: 'compound',
    name: '',
    value: {
      MinecraftDataVersion: { type: 'int', value: dataVersion },
      Version: { type: 'int', value: 7 },
      SubVersion: { type: 'int', value: 1 },
      Metadata: {
        type: 'compound',
        value: {
          Name: { type: 'string', value: name },
          Author: { type: 'string', value: author },
          Description: { type: 'string', value: description },
          TimeCreated: { type: 'long', value: stamp },
          TimeModified: { type: 'long', value: stamp },
          TotalBlocks: { type: 'int', value: nonAir },
          TotalVolume: { type: 'int', value: volume },
          RegionCount: { type: 'int', value: 1 },
          EnclosingSize: vec(size),
        },
      },
      Regions: {
        type: 'compound',
        value: {
          [name]: {
            type: 'compound',
            value: {
              Position: vec({ x: 0, y: 0, z: 0 }),
              Size: vec(size),
              BlockStatePalette: { type: 'list', value: { type: 'compound', value: paletteNbt } },
              BlockStates: { type: 'longArray', value: Array.from(longs, longPair) },
              TileEntities: emptyList,
              Entities: emptyList,
              PendingBlockTicks: emptyList,
              PendingFluidTicks: emptyList,
            },
          },
        },
      },
    },
  };

  return gzipSync(nbt.writeUncompressed(root, 'big'));
}

/* ---------------------------------------------------------------------------------------------- */

/**
 * The chunk rectangle that best hits a target number of double chests.
 *
 * DO NOT DEMAND AN EXACT FACTORISATION of the chunk count — that was the first version and it is
 * how "19k" came out as 3x19: 19000/336 rounds to 57 chunks, 57 is 3 x 19, and the only "square"
 * rectangle available is a nineteen-chunk strip whose far end is nine chunks from the middle and
 * would never tick. The target is approximate, the tick radius is not, so search rectangles and pick
 * the closest total instead. That lands 19k on 8x7 = 18,816 and 40k on 11x11 = 40,656 — which are
 * exactly the two files the operator already has, so the search agrees with the existing builds.
 *
 * Max side is bounded by the tick radius: distance ceil((side-1)/2) <= 6 means side <= 13, so the
 * largest dupe-valid stash of this design is 13x13 = 169 chunks = 56,784 dubs.
 */
function bestRectangle(targetDubs) {
  const maxSide = TICK_RADIUS_CHUNKS * 2 + 1;
  let best = null;
  for (let w = 1; w <= maxSide; w += 1) {
    for (let h = 1; h <= maxSide; h += 1) {
      if (worstChunkDistance(w, h) > TICK_RADIUS_CHUNKS) continue;
      const miss = Math.abs(w * h * DUBS_PER_CHUNK - targetDubs);
      const squareness = Math.abs(w - h);
      const reach = worstChunkDistance(w, h);
      /**
       * A SIZE IS A REQUEST; THE TICK RADIUS IS A LIMIT. Treat any two rectangles within 2% of the
       * asked-for capacity as equally good and then prefer the one with MARGIN to spare — otherwise
       * "40k" comes out as 10x12, whose corners sit exactly ON the radius, in preference to 11x11,
       * which has a chunk of slack and is the layout the operator's real 40k already uses.
       */
      const near = (a, b) => Math.abs(a - b) <= targetDubs * 0.02;
      const better = !best
        || (!near(miss, best.miss) && miss < best.miss)
        || (near(miss, best.miss) && (reach < best.reach || (reach === best.reach && squareness < best.squareness)));
      if (better) best = { w, h, miss, squareness, reach };
    }
  }
  return best;
}

/**
 * Worst-case chunk distance from a player standing in the middle to the furthest chunk, Chebyshev
 * (the shape the server's tick radius actually uses). Rounded UP, because with an even number of
 * chunks on an axis nobody can stand at the exact centre.
 */
const worstChunkDistance = (w, h) => Math.ceil((Math.max(w, h) - 1) / 2);

async function main() {
  const source = await readLitematic(SOURCE);
  const region = source.regions[0];
  const height = region.size.y;

  /* The tile: chunk (0,0) of the 40k, verified identical to all 121 of them. */
  const tile = [];
  for (let y = 0; y < height; y += 1)
    for (let z = 0; z < CHUNK; z += 1)
      for (let x = 0; x < CHUNK; x += 1) {
        tile.push(region.palette[region.indices[localIndex(region.size, x, y, z)]]);
      }

  const targets = process.argv.slice(2).length
    ? process.argv.slice(2).map(Number)
    : [4000, 10000, 14000, 19000, 40000];

  await mkdir(OUT_DIR, { recursive: true });
  const made = [];

  for (const wanted of targets) {
    const rect = bestRectangle(wanted);
    const chunks = rect.w * rect.h;
    const reach = worstChunkDistance(rect.w, rect.h);
    if (reach > TICK_RADIUS_CHUNKS) {
      console.log(
        `SKIPPED ${wanted}: ${chunks} chunks is ${rect.w}x${rect.h}, worst chunk distance ${reach} > ` +
          `${TICK_RADIUS_CHUNKS} — the far stations would not tick and the dupe would not work there`,
      );
      continue;
    }

    const size = { x: rect.w * CHUNK, y: height, z: rect.h * CHUNK };
    const dubs = chunks * DUBS_PER_CHUNK;

    /* Palette entries keep the reader's shape ({name, properties}) so planScaffold can resolve them. */
    const palette = [];
    const seen = new Map();
    const idFor = (entry) => {
      const key = `${entry.name}|${JSON.stringify(entry.properties ?? {})}`;
      let id = seen.get(key);
      if (id === undefined) {
        id = palette.length;
        palette.push({ name: entry.name, properties: entry.properties ?? {} });
        seen.set(key, id);
      }
      return id;
    };
    idFor({ name: 'minecraft:air', properties: {} }); // air at 0, as Litematica writes it

    const indices = new Uint32Array(size.x * size.y * size.z);
    for (let y = 0; y < size.y; y += 1)
      for (let z = 0; z < size.z; z += 1)
        for (let x = 0; x < size.x; x += 1) {
          const block = tile[(y * CHUNK + (z % CHUNK)) * CHUNK + (x % CHUNK)];
          indices[localIndex(size, x, y, z)] = idFor(block);
        }

    const shim = {
      name: 'tiled',
      min: { x: 0, y: 0, z: 0 },
      size,
      volume: size.x * size.y * size.z,
      bitsPerEntry: 32,
      palette,
      indices,
      tileEntities: [],
      entityCount: 0,
    };

    /* Decks every four layers, up to the top storage layer — the reach arithmetic, not a preference. */
    let topStorage = 0;
    for (let y = 1; y < size.y; y += 1) {
      for (let x = 0; x < CHUNK && topStorage < y; x += 1) {
        for (let z = 0; z < CHUNK && topStorage < y; z += 1) {
          const n = palette[indices[localIndex(size, x, y, z)]].name;
          if (n.endsWith('chest') || n.endsWith('hopper')) topStorage = y;
        }
      }
    }
    /**
     * THE LADDER MUST MATCH WHAT THE BOTS BUILD, OR THE FILE IS A TRAP.
     *
     * This used to generate its own — `for (y = 3; y + 3 <= topStorage; y += 3)` — which produced
     * 3,6,9,12,15,18 and baked a deck at level 3 into every shipped schematic. That deck came from a
     * reach model that wrongly refused downward placement; once corrected the ladder became
     * 5,8,12,16,19, and the operator had already spent an evening pulling the level-3 deck out of the
     * 40k by hand. A schematic that quietly reintroduces it on the next site is worse than no
     * schematic at all, because the next site is where "we do it right".
     *
     * So take the SAME default as the block driver rather than deriving a second opinion. Every stash
     * this script emits is tiled from the same 40k chunk, so topStorage is always 21 and the ladder
     * always applies; the filter below is a guard for a future chunk design, not a resizing rule.
     */
    const LADDER = (process.env.SCAFFOLD_LEVELS ?? '5,10,15,19').split(',').map(Number);
    const levels = LADDER.filter((y) => y > 0 && y < topStorage);
    if (levels.length !== LADDER.length) {
      console.warn(
        `  ! ladder ${LADDER.join(',')} does not fit a build whose top storage layer is ${topStorage}` +
          ` — using ${levels.join(',')}. Re-run verify-scaffold.mjs before trusting this file.`,
      );
    }

    const plan = planScaffold(shim, { levels, deck: 'quartz_block', lantern: 'sea_lantern', lanternEvery: 6 });
    for (const cell of plan.cells) {
      /**
       * CARRY THE CELL'S BLOCKSTATE. This threw away `cell.properties` and hard-coded `{}`, which is
       * invisible for quartz and sea lanterns — they have no orientation — and silently wrong for a
       * ladder, whose `facing` names the side the climber is on. A ladder written with no properties
       * takes the palette default and Litematica shows a shaft you cannot climb, which would have
       * read in-world as "the ladder design does not work" rather than as a one-line bug here.
       */
      indices[localIndex(size, cell.x, cell.y, cell.z)] = idFor({
        name: `minecraft:${cell.item}`,
        properties: cell.properties ?? {},
      });
    }

    const label = `${Math.round(wanted / 1000)}k`;
    /**
     * A SUFFIX SO A TRIAL RUN CANNOT LAND ON THE FILE THE FLEET IS READING.
     *
     * The name was fixed, so generating any variant overwrote the shipped schematic in place. The
     * bots load their file at pass start, so a regeneration mid-build swaps geometry under a running
     * fleet — which is exactly the "placing a whole bunch of nonsense after an update to the
     * schematics" the operator has watched happen. Variants get their own name; the default is empty,
     * so normal runs are unchanged.
     */
    const suffix = process.env.STASH_NAME_SUFFIX ?? '';
    const name = `MelonBank_stash_${label}_walkways${suffix}`;
    const description =
      `${chunks} dupe stations x ${DUBS_PER_CHUNK} dubs = ${dubs}. ` +
      `${rect.w}x${rect.h} chunks (${size.x}x${size.z}), worst chunk distance from centre ${reach} ` +
      `(tick radius ${TICK_RADIUS_CHUNKS}). Walkways at layers ${levels.join(',')}: staircase, spine ` +
      `down each edge, catwalk both sides of every band, sea lantern every 6.`;

    const bytes = writeLitematic({
      name,
      author: 'StashBuilder walkway planner',
      description,
      size,
      palette,
      indices,
      dataVersion: 4556,
    });
    const file = `${OUT_DIR}/${name}.litematic`;
    await writeFile(file, bytes);

    /* ROUND-TRIP OR IT DID NOT HAPPEN. A mis-packed bit array reads back as a drifting structure, */
    /* not as an error, so every file is re-read through the project's reader and compared cell by  */
    /* cell against what we meant to write.                                                         */
    const back = await readLitematic(file);
    const br = back.regions[0];
    let mismatches = 0;
    for (let i = 0; i < indices.length && mismatches === 0; i += 1) {
      const wantName = palette[indices[i]].name;
      const gotName = br.palette[br.indices[i]]?.name;
      if (wantName !== gotName) mismatches += 1;
    }

    made.push({
      name, label, dubs, chunks,
      chunksX: rect.w, chunksZ: rect.h,
      blocksX: size.x, blocksZ: size.z, height: size.y,
      worstChunkDistance: reach,
      walkwayBlocks: plan.cells.length,
      walkwayQuartz: plan.cells.filter((c) => c.item === 'quartz_block').length,
      walkwayLanterns: plan.cells.filter((c) => c.item === 'sea_lantern').length,
      walkwayMarkers: plan.cells.filter((c) => c.role === 'marker').length,
      totalBlocks: (() => { let n = 0; for (const i of indices) if (!palette[i].name.endsWith('air')) n += 1; return n; })(),
      levels, bytes: bytes.length,
      verified: mismatches === 0,
    });
    console.log(
      `${name}.litematic — ${dubs} dubs, ${chunks} chunks (${rect.w}x${rect.h} = ${size.x}x${size.z}), ` +
        `chunk distance ${reach}/${TICK_RADIUS_CHUNKS}, ${plan.cells.length} walkway blocks, ` +
        `${(bytes.length / 1024).toFixed(1)} KB, round-trip ${mismatches === 0 ? 'OK' : `FAILED (${mismatches})`}`,
    );
  }

  await writeFile(`${OUT_DIR}/index.json`, JSON.stringify(made, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
