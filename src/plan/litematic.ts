/**
 * Litematica `.litematic` reader.
 *
 * Offline and side-effect free apart from reading the file: no mineflayer, no network, no account.
 * That is deliberate — the compiler is the one part of the build pipeline that can be proved correct
 * without touching a server, so it is kept provable.
 *
 * PRIVACY: a schematic holds no world coordinates (region positions are schematic-relative and the
 * placement anchor lives in a separate gitignored file), but tile-entity NBT is arbitrary and can
 * carry anything a player put in a container. Nothing in this module logs tile-entity contents, and
 * nothing that consumes it should either.
 */
import { readFile } from 'node:fs/promises';

import { parse, simplify } from 'prismarine-nbt';

import { bitsPerEntryFor, getAt, longsFromNbt, longsNeeded, unpackAll } from './bitarray.js';

export interface Vec3i {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface PaletteEntry {
  /** Namespaced id exactly as the schematic stored it, e.g. `minecraft:chest`. */
  readonly name: string;
  /** Block-state properties as strings, e.g. `{ facing: 'north', type: 'single' }`. */
  readonly properties: Readonly<Record<string, string>>;
}

export interface TileEntityRecord {
  /** Region-local position. Never world-absolute — see the note in readRegion. */
  readonly local: Vec3i;
  readonly id: string | null;
  /** Raw NBT minus the position keys. Treated as opaque; never logged. */
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface Region {
  readonly name: string;
  /** Schematic-relative minimum corner, after negative-Size normalisation. */
  readonly min: Vec3i;
  /** Always positive. Local (0,0,0) is `min`. */
  readonly size: Vec3i;
  readonly volume: number;
  readonly bitsPerEntry: number;
  readonly palette: readonly PaletteEntry[];
  /** Palette index per position, in YZX order. Length === volume. */
  readonly indices: Uint32Array;
  readonly tileEntities: readonly TileEntityRecord[];
  readonly entityCount: number;
}

export interface SchematicMetadata {
  readonly name: string;
  readonly author: string;
  readonly description: string;
  readonly regionCount: number;
  /** The author's own block count. Cross-checked against what we decode. */
  readonly totalBlocks: number;
  readonly totalVolume: number;
  readonly enclosingSize: Vec3i | null;
}

export interface Schematic {
  readonly version: number;
  readonly subVersion: number | null;
  /** Minecraft data version the schematic was authored at. 1.20.1 is 3465; 1.21.4 is 4189. */
  readonly minecraftDataVersion: number;
  readonly metadata: SchematicMetadata;
  readonly regions: readonly Region[];
  /**
   * Things that are not decode errors but that a human must see before a fleet spends hours acting
   * on them — an unexercised code path taken for the first time, or content the builder cannot
   * reproduce. Unambiguous corruption throws instead of landing here.
   */
  readonly warnings: readonly string[];
}

const AIR_BLOCKS = new Set(['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air']);

export function isAir(entry: PaletteEntry): boolean {
  return AIR_BLOCKS.has(entry.name);
}

/* -------------------------------------------------------------------------- */
/* NBT access                                                                  */
/* -------------------------------------------------------------------------- */

type Simplified = Record<string, unknown>;

function asRecord(value: unknown, where: string): Simplified {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${where} is not a compound tag`);
  }
  return value as Simplified;
}

function asInt(value: unknown, where: string): number {
  // Longs simplify to [hi, lo]; anything we read as an int here should never be one, but a schematic
  // that stored a count as a long would otherwise silently become NaN.
  if (Array.isArray(value) && value.length === 2) {
    const [hi, lo] = value as [number, number];
    return hi * 0x1_0000_0000 + (lo >>> 0);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${where} is not a number (got ${JSON.stringify(value)})`);
  }
  return value;
}

function asOptionalInt(value: unknown, fallback: number): number {
  return value === undefined || value === null ? fallback : asInt(value, 'value');
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function asVec3i(value: unknown, where: string): Vec3i {
  const rec = asRecord(value, where);
  return {
    x: asInt(rec['x'], `${where}.x`),
    y: asInt(rec['y'], `${where}.y`),
    z: asInt(rec['z'], `${where}.z`),
  };
}

/* -------------------------------------------------------------------------- */
/* Geometry normalisation                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Litematica records a region as an origin plus a signed size, where the sign encodes which
 * direction the player dragged the selection. A region dragged north-west has negative components,
 * and its `Position` is then the MAXIMUM corner, not the minimum.
 *
 * The packed block array, however, is always stored from the minimum corner with absolute
 * dimensions. So a decoder that ignores the sign reads the right bits into the wrong place —
 * building the structure mirrored and offset, with no error anywhere.
 *
 * This is Litematica's own `getRelativeEndPositionFromAreaSize` followed by a per-axis min: shrink
 * the size by one toward zero to get the far corner, then take the componentwise minimum.
 */
export function normaliseRegionBounds(position: Vec3i, size: Vec3i): { min: Vec3i; size: Vec3i } {
  for (const axis of ['x', 'y', 'z'] as const) {
    if (size[axis] === 0) {
      throw new Error(`region Size.${axis} is zero — a region must be at least one block on every axis`);
    }
  }
  const shrink = (n: number): number => (n >= 0 ? n - 1 : n + 1);
  const end: Vec3i = {
    x: position.x + shrink(size.x),
    y: position.y + shrink(size.y),
    z: position.z + shrink(size.z),
  };
  return {
    min: {
      x: Math.min(position.x, end.x),
      y: Math.min(position.y, end.y),
      z: Math.min(position.z, end.z),
    },
    size: { x: Math.abs(size.x), y: Math.abs(size.y), z: Math.abs(size.z) },
  };
}

/**
 * Linear index for a region-local position. Litematica stores YZX order — y is the slowest axis,
 * x the fastest — which is also the order a layer-by-layer builder wants to walk.
 */
export function localIndex(size: Vec3i, x: number, y: number, z: number): number {
  return (y * size.z + z) * size.x + x;
}

export function paletteIndexAt(region: Region, x: number, y: number, z: number): number {
  if (x < 0 || y < 0 || z < 0 || x >= region.size.x || y >= region.size.y || z >= region.size.z) {
    throw new RangeError(`local (${x},${y},${z}) is outside region "${region.name}"`);
  }
  return region.indices[localIndex(region.size, x, y, z)] as number;
}

export function blockAt(region: Region, x: number, y: number, z: number): PaletteEntry {
  const index = paletteIndexAt(region, x, y, z);
  const entry = region.palette[index];
  if (!entry) {
    throw new RangeError(`palette index ${index} at local (${x},${y},${z}) exceeds palette size ${region.palette.length}`);
  }
  return entry;
}

/* -------------------------------------------------------------------------- */
/* Parsing                                                                     */
/* -------------------------------------------------------------------------- */

function readPalette(raw: unknown, regionName: string): PaletteEntry[] {
  if (!Array.isArray(raw)) {
    throw new Error(`region "${regionName}" has no BlockStatePalette list`);
  }
  return raw.map((item, i) => {
    const rec = asRecord(item, `region "${regionName}" palette[${i}]`);
    const name = rec['Name'];
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error(`region "${regionName}" palette[${i}] has no Name`);
    }
    const props: Record<string, string> = {};
    const rawProps = rec['Properties'];
    if (rawProps && typeof rawProps === 'object' && !Array.isArray(rawProps)) {
      for (const [key, value] of Object.entries(rawProps as Record<string, unknown>)) {
        // Litematica writes every property value as a string, including booleans and integers.
        props[key] = typeof value === 'string' ? value : String(value);
      }
    }
    return { name, properties: props };
  });
}

function readTileEntities(raw: unknown): TileEntityRecord[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map((item) => {
    const rec = asRecord(item, 'tile entity');
    const { x, y, z, id, ...rest } = rec as Record<string, unknown>;
    return {
      local: { x: asInt(x, 'tile entity x'), y: asInt(y, 'tile entity y'), z: asInt(z, 'tile entity z') },
      id: typeof id === 'string' ? id : null,
      raw: rest,
    };
  });
}

function readRegion(name: string, raw: unknown, warnings: string[]): Region {
  const rec = asRecord(raw, `region "${name}"`);

  const rawSize = asVec3i(rec['Size'], `region "${name}" Size`);
  const { min, size } = normaliseRegionBounds(asVec3i(rec['Position'], `region "${name}" Position`), rawSize);
  const volume = size.x * size.y * size.z;

  // Negative sizes have only ever been exercised synthetically. Record it when a real file finally
  // uses one, so the first occurrence is visible rather than assumed to have worked.
  const negativeAxes = (['x', 'y', 'z'] as const).filter((axis) => rawSize[axis] < 0);
  if (negativeAxes.length > 0) {
    warnings.push(
      `region "${name}" has a negative Size on ${negativeAxes.join('/')} — the min corner was normalised, ` +
        'which is correct in principle but has not been checked against a real placement',
    );
  }

  const palette = readPalette(rec['BlockStatePalette'], name);
  const bits = bitsPerEntryFor(palette.length);
  const longs = longsFromNbt(rec['BlockStates']);

  /**
   * THE PACKING SELF-CHECK.
   *
   * Litematica straddles entries across long boundaries; Minecraft's own chunk sections stopped
   * doing that at 1.16. The two schemes are byte-identical when `bits` divides 64 (no entry can
   * straddle) and diverge otherwise — and in exactly those cases they need a different number of
   * longs for any region big enough to matter. So comparing the array length against the straddled
   * requirement is not a sanity check, it is a complete detector: if this file were padded-packed,
   * this throws instead of quietly building a drifting structure.
   */
  const expected = longsNeeded(volume, bits);
  if (longs.length !== expected) {
    const perLong = Math.floor(64 / bits);
    const padded = Math.ceil(volume / perLong);
    const hint =
      longs.length === padded
        ? ' — that is exactly the PADDED (Minecraft 1.16+ chunk) long count, so this file is not ' +
          'straddle-packed and the reader would silently misdecode it'
        : '';
    throw new Error(
      `region "${name}": BlockStates holds ${longs.length} longs but ${volume} entries at ${bits} bits ` +
        `straddle-packed need ${expected}${hint}`,
    );
  }

  const indices = unpackAll(longs, volume, bits);

  // Nothing may index past the palette. A single out-of-range index means the bit width is wrong,
  // which means every index after it is wrong too.
  for (let i = 0; i < indices.length; i += 1) {
    if ((indices[i] as number) >= palette.length) {
      throw new Error(
        `region "${name}": entry ${i} decodes to palette index ${indices[i]} but the palette holds ` +
          `${palette.length} entries — bits-per-entry is wrong`,
      );
    }
  }

  const entities = rec['Entities'];

  /**
   * TileEntity positions are believed to be region-local — a schematic is position-independent by
   * design, so it cannot store absolute coordinates. "Believed" is the operative word: nothing in
   * this project has yet decoded a real file, so the belief is checked rather than commented.
   *
   * A bounds check is a genuine test here, not a formality. If these were world-absolute, or
   * measured from `Position` rather than the normalised minimum corner, the values would be wildly
   * outside the region and this throws immediately instead of silently mis-siting every chest.
   */
  const tileEntities = readTileEntities(rec['TileEntities']);
  for (let i = 0; i < tileEntities.length; i += 1) {
    const te = tileEntities[i] as TileEntityRecord;
    const { x, y, z } = te.local;
    if (x < 0 || y < 0 || z < 0 || x >= size.x || y >= size.y || z >= size.z) {
      throw new Error(
        `region "${name}": tile entity ${i} (${te.id ?? 'unnamed'}) sits outside the region once ` +
          'normalised — its coordinates are not region-local the way this reader assumes, so every ' +
          'block entity in this schematic would be attached to the wrong block',
      );
    }
  }

  return {
    name,
    min,
    size,
    volume,
    bitsPerEntry: bits,
    palette,
    indices,
    tileEntities,
    entityCount: Array.isArray(entities) ? entities.length : 0,
  };
}

/** Parse an in-memory `.litematic`. Accepts the gzipped file bytes; prismarine-nbt gunzips. */
export async function parseLitematic(bytes: Buffer): Promise<Schematic> {
  /**
   * The format is passed explicitly. Called as `parse(bytes)`, prismarine-nbt does not default to
   * big-endian — it TRIES big, then little, then littleVarint, accepting whichever one satisfies a
   * loose end-of-buffer heuristic. A damaged file can therefore come back as a plausible-looking
   * little-endian tree instead of an error. Naming the format makes a bad file throw an NBT error,
   * which is the outcome we want; the type guard below then costs nothing and documents the intent.
   */
  const { parsed, type } = await parse(bytes, 'big');
  if (type !== 'big') {
    throw new Error(`.litematic must be big-endian java NBT, got "${type}"`);
  }

  const root = simplify(parsed) as Simplified;
  const version = asOptionalInt(root['Version'], 0);
  if (version < 4) {
    throw new Error(
      `unsupported .litematic Version ${version} — this reader handles the modern layout (Version 4+); ` +
        're-save the schematic with a current Litematica',
    );
  }

  const rawRegions = root['Regions'];
  if (!rawRegions || typeof rawRegions !== 'object' || Array.isArray(rawRegions)) {
    throw new Error('.litematic has no Regions compound');
  }
  const warnings: string[] = [];
  const regions = Object.entries(rawRegions as Record<string, unknown>).map(([name, raw]) =>
    readRegion(name, raw, warnings),
  );
  if (regions.length === 0) {
    throw new Error('.litematic contains no regions');
  }

  const md = (root['Metadata'] && typeof root['Metadata'] === 'object' ? root['Metadata'] : {}) as Simplified;
  const enclosing = md['EnclosingSize'];
  const enclosingSize = enclosing ? asVec3i(enclosing, 'Metadata.EnclosingSize') : null;

  // Multi-region normalisation and inter-region offsets have never been exercised against a real
  // file. One region is the case everything here was written and tested for.
  if (regions.length > 1) {
    warnings.push(
      `${regions.length} regions — inter-region offsets have never been checked against a real ` +
        'placement, so verify a block from each region before trusting the whole build',
    );
  }

  /**
   * EnclosingSize should be the union of the normalised region boxes. Disagreeing means the sign
   * convention in normaliseRegionBounds is wrong — which a single-region, positively-sized file
   * would otherwise hide completely.
   */
  if (enclosingSize) {
    const lo = { x: Infinity, y: Infinity, z: Infinity };
    const hi = { x: -Infinity, y: -Infinity, z: -Infinity };
    for (const region of regions) {
      for (const axis of ['x', 'y', 'z'] as const) {
        lo[axis] = Math.min(lo[axis], region.min[axis]);
        hi[axis] = Math.max(hi[axis], region.min[axis] + region.size[axis]);
      }
    }
    const union = { x: hi.x - lo.x, y: hi.y - lo.y, z: hi.z - lo.z };
    const declared = { x: Math.abs(enclosingSize.x), y: Math.abs(enclosingSize.y), z: Math.abs(enclosingSize.z) };
    if (union.x !== declared.x || union.y !== declared.y || union.z !== declared.z) {
      warnings.push(
        `Metadata.EnclosingSize declares ${declared.x} x ${declared.y} x ${declared.z} but the regions ` +
          `span ${union.x} x ${union.y} x ${union.z} — the region bounds are being normalised wrongly`,
      );
    }
  }

  // The builder places blocks. It cannot place armour stands, item frames or paintings, so a
  // schematic containing them would come out incomplete with nothing to say so.
  const entityTotal = regions.reduce((sum, r) => sum + r.entityCount, 0);
  if (entityTotal > 0) {
    warnings.push(`${entityTotal} entities in the schematic — the builder places blocks only, and will omit them`);
  }

  // Container contents are a separate channel from the block palette. Report the count so a stash
  // meant to arrive pre-filled is not silently built empty. NEVER report what is in them.
  const filled = regions.reduce(
    (sum, r) => sum + r.tileEntities.filter((te) => Array.isArray(te.raw['Items']) && (te.raw['Items'] as unknown[]).length > 0).length,
    0,
  );
  if (filled > 0) {
    warnings.push(`${filled} block entities carry contents — the builder places containers empty`);
  }

  return {
    version,
    subVersion: root['SubVersion'] === undefined ? null : asInt(root['SubVersion'], 'SubVersion'),
    minecraftDataVersion: asOptionalInt(root['MinecraftDataVersion'], 0),
    metadata: {
      name: asString(md['Name'], '(unnamed)'),
      author: asString(md['Author'], '(unknown)'),
      description: asString(md['Description'], ''),
      regionCount: asOptionalInt(md['RegionCount'], regions.length),
      totalBlocks: asOptionalInt(md['TotalBlocks'], -1),
      totalVolume: asOptionalInt(md['TotalVolume'], -1),
      enclosingSize,
    },
    regions,
    warnings,
  };
}

export async function readLitematic(path: string): Promise<Schematic> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`could not read schematic at ${path}: ${detail}`);
  }
  return parseLitematic(bytes);
}

/* -------------------------------------------------------------------------- */
/* Summaries                                                                   */
/* -------------------------------------------------------------------------- */

/** Non-air block count per palette name, for the material manifest. */
export function countBlocks(schematic: Schematic): Map<string, number> {
  const counts = new Map<string, number>();
  for (const region of schematic.regions) {
    // Count palette hits first, then attribute — one pass over the volume rather than one map
    // lookup per block, which matters at tens of millions of positions.
    const perIndex = new Uint32Array(region.palette.length);
    for (let i = 0; i < region.indices.length; i += 1) {
      perIndex[region.indices[i] as number] += 1;
    }
    for (let p = 0; p < region.palette.length; p += 1) {
      const entry = region.palette[p] as PaletteEntry;
      const n = perIndex[p] as number;
      if (n === 0 || isAir(entry)) {
        continue;
      }
      counts.set(entry.name, (counts.get(entry.name) ?? 0) + n);
    }
  }
  return counts;
}

/** Total non-air blocks, for cross-checking the author's own TotalBlocks. */
export function countPlaceable(schematic: Schematic): number {
  let total = 0;
  for (const n of countBlocks(schematic).values()) {
    total += n;
  }
  return total;
}

/** Re-export so callers can spot-check one entry without importing the bit layer directly. */
export { getAt as readPackedEntry };
