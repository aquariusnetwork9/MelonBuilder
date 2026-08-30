/**
 * Unix seconds of the most recent disconnect, for the reconnect quarantine clock.
 *
 * The operator's rule is "at least 5 minutes from a bot's disconnect" — measured from the
 * DISCONNECT, not from when a watcher happened to start. Restarting the watcher an hour later must
 * not re-impose a wait that has already been served.
 *
 * Prints nothing on any failure, so the caller falls back to now and waits the full quarantine.
 * Silence is the safe direction here: waiting too long costs build time, logging in too early costs
 * a verification gate that has to be cleared by hand through the bot's own proxy.
 */
import { readFileSync } from 'node:fs';

try {
  const lines = readFileSync('logs/disconnects.jsonl', 'utf8').split('\n');
  let newest = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const at = Date.parse(JSON.parse(line).at);
      if (Number.isFinite(at) && at > newest) newest = at;
    } catch {
      /* a truncated final line is normal while a bot is writing; skip it */
    }
  }
  if (newest > 0) process.stdout.write(String(Math.floor(newest / 1000)));
} catch {
  /* no log yet — caller falls back to now */
}
