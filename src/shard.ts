/**
 * Splitting a work list between bots, evenly, with no starved tail.
 *
 * THE BUG THIS EXISTS TO DELETE. Two of the three drivers sliced with `Math.ceil`:
 *
 *     const per = Math.ceil(work.length / of);
 *     const mine = work.slice((index - 1) * per, index * per);
 *
 * which is fine when the work divides and badly wrong when it does not. With 8 cells and 7 bots,
 * `per` is 2 and the slices are [2,2,2,2,0,0,0] — four bots do everything and three log in, draw an
 * empty slice, and log out. Near the end of a layer, which is exactly when the remaining work is
 * small, most of the fleet is doing nothing. The chest driver worked this out the expensive way and
 * carries the incident in its comments; its two siblings never got the fix, which is the drift this
 * project kept paying for.
 *
 * So there is now one implementation and all three call it. The remainder is spread one item at a
 * time across the low-indexed shards, so sizes differ by at most one and no shard is empty while
 * there is more work than bots.
 */

export interface Slice {
  readonly start: number;
  /** Exclusive, so `items.slice(start, end)` is the shard. */
  readonly end: number;
}

/**
 * The half-open range of `length` items belonging to shard `index` of `of`.
 *
 * `index` is 1-based, matching the "4/7" notation used in the logs and on the command line.
 */
export function evenSlice(length: number, index: number, of: number): Slice {
  if (!Number.isFinite(length) || length <= 0) return { start: 0, end: 0 };
  if (!Number.isFinite(of) || of < 1) return { start: 0, end: length };
  // A shard number outside the fleet gets nothing rather than silently wrapping onto someone else's
  // work — two bots on one cell is worse than one bot idle, and for chests it can corrupt a pair.
  if (!Number.isFinite(index) || index < 1 || index > of) return { start: 0, end: 0 };

  const base = Math.floor(length / of);
  const remainder = length % of;
  const before = index - 1;
  const start = before * base + Math.min(before, remainder);
  const end = start + base + (before < remainder ? 1 : 0);
  return { start, end };
}

/** `evenSlice` applied, for the common case where the caller just wants the items. */
export function shardOf<T>(items: readonly T[], index: number, of: number): T[] {
  const { start, end } = evenSlice(items.length, index, of);
  return items.slice(start, end);
}
