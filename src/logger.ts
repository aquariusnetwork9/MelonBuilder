/**
 * Coordinate-scrubbing logger.
 *
 * GOLDEN RULE for this box: never log, echo, or persist real 6b6t coordinates. A stash is only as
 * safe as the thing least likely to leak it, and a log file that ends up in a paste, a screenshot,
 * or a support channel is exactly that thing.
 *
 * So this logger is defensive rather than polite: every message is run through `scrub()` before it
 * is emitted, which redacts anything shaped like a coordinate. Prefer the safe formatters below
 * (`dist`, `progress`, `column`) over interpolating positions and trusting yourself to remember.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Matches numeric triples in the shapes we actually produce: `(123, 64, -456)`, `123, 64, -456`,
 * `123 64 -456`, and Vec3's `(123, 64, -456)` toString. Decimals and signs included.
 */
const COORD_TRIPLE = /-?\d+(?:\.\d+)?\s*[, ]\s*-?\d+(?:\.\d+)?\s*[, ]\s*-?\d+(?:\.\d+)?/g;

/** Matches `x=123 y=64 z=-456` / `x:123,y:64,z:-456` style. */
const LABELLED_COORD = /\bx\s*[:=]\s*-?\d+(?:\.\d+)?[\s,]*y\s*[:=]\s*-?\d+(?:\.\d+)?[\s,]*z\s*[:=]\s*-?\d+(?:\.\d+)?/gi;

/** Redact anything that looks like a position. Exported so callers can scrub third-party strings. */
export function scrub(text: string): string {
  return text.replace(LABELLED_COORD, '<pos redacted>').replace(COORD_TRIPLE, '<pos redacted>');
}

export class Logger {
  constructor(
    private readonly name: string,
    private readonly level: LogLevel = 'info',
  ) {}

  child(suffix: string): Logger {
    return new Logger(`${this.name}:${suffix}`, this.level);
  }

  debug(message: string): void {
    this.emit('debug', message);
  }

  info(message: string): void {
    this.emit('info', message);
  }

  warn(message: string): void {
    this.emit('warn', message);
  }

  error(message: string): void {
    this.emit('error', message);
  }

  /** Log an error object without leaking coordinates that may be embedded in its message. */
  fail(context: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    this.emit('error', `${context}: ${detail}`);
  }

  private emit(level: LogLevel, message: string): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) {
      return;
    }
    const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${this.name} ${scrub(message)}`;
    if (level === 'error' || level === 'warn') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }
}

// --- Safe formatters ---------------------------------------------------------------------------
// Use these instead of interpolating a position. They are lossy on purpose.

/** "312 blocks" — a scalar distance carries no location. */
export function dist(blocks: number): string {
  return `${Math.round(blocks)} blocks`;
}

/** "1204/4320 placed (27%)" */
/**
 * THIS LINE USED TO SAY "placed" AND IT WAS A LIE.
 *
 * `done` is the ITERATION counter — how many targets the loop has considered, including every one it
 * skipped as unreachable. On 2026-08-12 the fleet ran four and a half hours emitting healthy-looking
 * "500/601 placed (83%)" lines while placing NOTHING, because every target in the band was out of
 * reach; I read those lines as placements, reported them to the operator, and switched the whole
 * fleet's movement mode on the strength of them.
 *
 * So the counter that matters is now REQUIRED, not optional. A caller must pass what it actually
 * put in the world, and the line says both.
 */
export function progress(done: number, total: number, placed: number): string {
  const pct = total === 0 ? 100 : Math.floor((done / total) * 100);
  const rate = done === 0 ? 0 : Math.round((placed / done) * 100);
  return `${done}/${total} targets (${pct}%) — ${placed} actually placed, ${rate}% hit rate`;
}

/** Describe a build position by its offset within the tower, never its world position. */
export function local(offsetX: number, layer: number, offsetZ: number): string {
  return `tower-local[${offsetX},L${layer},${offsetZ}]`;
}
