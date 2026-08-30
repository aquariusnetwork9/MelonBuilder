/**
 * Litematica's packed block-state array.
 *
 * This is the single most dangerous piece of decoding in the project, because getting it wrong does
 * not throw — it silently shifts every block in the schematic by a fraction of a block index, and
 * the bot cheerfully builds garbage for hours. So the rules are spelled out here rather than left
 * implicit in the arithmetic.
 *
 * RULE 1 — LITEMATICA STRADDLES, ALWAYS.
 *
 * There are two different packed-long formats in the Minecraft world and they are constantly
 * confused for one another:
 *
 *   - Minecraft's own CHUNK SECTION packing. Before MC 1.16 an entry could span the boundary
 *     between two longs; from 1.16 onward each long is padded and entries never straddle.
 *   - Litematica's `LitematicaBitArray`, used for `.litematic` BlockStates. This is a copy of the
 *     PRE-1.16 vanilla `BitArray`, and Litematica never migrated it. Entries straddle long
 *     boundaries in every schematic version, for every Minecraft version.
 *
 * A schematic authored in 1.21.4 is still straddled. Reading it with the padded 1.16+ scheme
 * produces plausible-looking palette indices for the first few entries and then drifts — which is
 * exactly the failure mode that survives a casual eyeball check.
 *
 * RULE 2 — NBT LONGS ARE SIGNED, JS BITWISE OPS ARE 32-BIT.
 *
 * prismarine-nbt hands back each long as a `[hi, lo]` pair of int32s (hi signed, lo unsigned). Both
 * `>>` and `>>>` in JavaScript coerce to 32 bits, so the obvious implementation is wrong twice over.
 * Everything below converts to unsigned 64-bit BigInt at the boundary and never leaves it. Decoding
 * happens once, offline, so the cost is irrelevant.
 *
 * RULE 3 — BIT OFFSETS CAN EXCEED 2^31.
 *
 * A large schematic times a few bits per entry overflows int32, so offsets use integer division and
 * modulo on Numbers (exact to 2^53) rather than `>> 6` and `& 63`, which would silently wrap.
 */

/**
 * Litematica floors bits-per-entry at 2, unlike vanilla chunk sections which floor at 4. A palette
 * of one or two entries is still stored two bits wide.
 */
export const MIN_BITS_PER_ENTRY = 2;

/**
 * Bits per entry for a palette of this size: `max(2, ceil(log2(size)))`, computed the way Litematica
 * computes it — the bit length of `size - 1`.
 */
export function bitsPerEntryFor(paletteSize: number): number {
  if (!Number.isInteger(paletteSize) || paletteSize < 1) {
    throw new RangeError(`palette size must be a positive integer, got ${paletteSize}`);
  }
  // clz32(0) is 32, so a one-entry palette yields 0 here and is lifted to the floor below.
  const bits = 32 - Math.clz32(paletteSize - 1);
  return Math.max(MIN_BITS_PER_ENTRY, bits);
}

/** How many 64-bit longs a straddled array of `entryCount` entries at `bits` wide occupies. */
export function longsNeeded(entryCount: number, bits: number): number {
  return Math.ceil((entryCount * bits) / 64);
}

/**
 * Normalise whatever shape the NBT layer produced into unsigned 64-bit BigInts.
 *
 * prismarine-nbt 2.8 yields `[hi, lo]` int32 pairs, but the surrounding ecosystem has shipped
 * bigint arrays and plain-number arrays at various times, and a long array that quietly decodes as
 * the wrong shape would produce a working-looking decoder for small palettes only. So every shape is
 * handled explicitly and anything else is a hard error.
 */
export function longsFromNbt(raw: unknown): BigUint64Array {
  if (raw instanceof BigUint64Array) {
    return raw;
  }
  if (raw instanceof BigInt64Array) {
    return new BigUint64Array(raw.buffer.slice(0), raw.byteOffset, raw.length);
  }
  if (!Array.isArray(raw)) {
    throw new TypeError(`BlockStates is not an array (got ${Object.prototype.toString.call(raw)})`);
  }

  const out = new BigUint64Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i] as unknown;
    if (typeof entry === 'bigint') {
      out[i] = BigInt.asUintN(64, entry);
    } else if (typeof entry === 'number') {
      // Only exact below 2^53; a real 64-bit long cannot survive this shape, so reject rather than
      // truncate. Seeing this means the NBT layer changed representation and the caller must adapt.
      if (!Number.isSafeInteger(entry)) {
        throw new TypeError(`BlockStates[${i}] is a non-exact number (${entry}) — 64-bit precision was already lost`);
      }
      out[i] = BigInt.asUintN(64, BigInt(entry));
    } else if (Array.isArray(entry) && entry.length === 2) {
      const [hi, lo] = entry as [number, number];
      // `>>> 0` reinterprets the signed high word as unsigned two's complement, which is the whole
      // point: NBT longs are signed and the top bit is set for roughly half of a dense palette.
      out[i] = (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
    } else {
      throw new TypeError(`BlockStates[${i}] has an unrecognised long encoding: ${JSON.stringify(entry)}`);
    }
  }
  return out;
}

/**
 * Read one entry. This is the pre-1.16 straddling read, transcribed from Litematica's
 * `LitematicaBitArray.getAt`:
 *
 *   startOffset   = index * bits
 *   startLongIdx  = startOffset / 64
 *   endLongIdx    = ((index + 1) * bits - 1) / 64
 *   startBit      = startOffset % 64
 *
 *   same long:  (longs[start] >>> startBit) & maxValue
 *   straddling: ((longs[start] >>> startBit) | (longs[end] << (64 - startBit))) & maxValue
 *
 * The left shift in the straddling branch overflows 64 bits in BigInt where Java would wrap, but the
 * trailing `& maxValue` discards everything at or above `bits`, so the result is identical.
 */
export function getAt(longs: BigUint64Array, index: number, bits: number): number {
  const startOffset = index * bits;
  const startLong = Math.floor(startOffset / 64);
  const endLong = Math.floor((startOffset + bits - 1) / 64);
  const startBit = BigInt(startOffset % 64);
  const maxValue = (1n << BigInt(bits)) - 1n;

  if (startLong >= longs.length || endLong >= longs.length) {
    throw new RangeError(
      `entry ${index} at ${bits} bits needs long ${endLong} but the array holds ${longs.length} — ` +
        'the BlockStates array is shorter than Size implies',
    );
  }

  const first = longs[startLong] as bigint;
  if (startLong === endLong) {
    return Number((first >> startBit) & maxValue);
  }
  const second = longs[endLong] as bigint;
  return Number(((first >> startBit) | (second << (64n - startBit))) & maxValue);
}

/**
 * Unpack every entry in one pass.
 *
 * Returns a `Uint32Array` of palette indices. Callers get a dense typed array rather than a lazy
 * accessor because the build planner walks the volume several times (bounds, block counts, layer
 * ordering) and re-deriving BigInt shifts on each pass is pointless.
 */
export function unpackAll(longs: BigUint64Array, entryCount: number, bits: number): Uint32Array {
  if (!Number.isInteger(entryCount) || entryCount < 0) {
    throw new RangeError(`entryCount must be a non-negative integer, got ${entryCount}`);
  }
  if (!Number.isInteger(bits) || bits < 1 || bits > 32) {
    throw new RangeError(`bits must be an integer in 1..32, got ${bits}`);
  }

  const expected = longsNeeded(entryCount, bits);
  if (longs.length < expected) {
    throw new RangeError(
      `BlockStates holds ${longs.length} longs but ${entryCount} entries at ${bits} bits need ${expected} — ` +
        'either Size is wrong or this array is not straddle-packed',
    );
  }

  const out = new Uint32Array(entryCount);
  const maxValue = (1n << BigInt(bits)) - 1n;
  const bitsBig = BigInt(bits);

  // Manual cursor rather than a getAt() call per entry: this walks tens of millions of entries on a
  // large schematic and re-deriving the long index from a multiply each time is the whole cost.
  let longIndex = 0;
  let bitOffset = 0n;
  for (let i = 0; i < entryCount; i += 1) {
    const first = longs[longIndex] as bigint;
    const remaining = 64n - bitOffset;
    if (remaining >= bitsBig) {
      out[i] = Number((first >> bitOffset) & maxValue);
    } else {
      const second = longs[longIndex + 1] as bigint;
      out[i] = Number(((first >> bitOffset) | (second << remaining)) & maxValue);
    }
    bitOffset += bitsBig;
    while (bitOffset >= 64n) {
      bitOffset -= 64n;
      longIndex += 1;
    }
  }
  return out;
}
