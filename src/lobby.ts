import type { Bot } from 'mineflayer';

import type { JoinTap } from './join.js';
import { namedEntities, namedHotbarItems } from './join.js';
import type { Logger } from './logger.js';
import { scrub } from './logger.js';
import { classify } from './worldstate.js';

/**
 * Lobby reconnaissance.
 *
 * This is the tool that answers the question the rest of the join flow is designed around: what does
 * 6b6t's lobby actually look like, and which escape does it offer? It runs with requireWorld:false
 * and LOBBY_ESCAPE at its default `observe`, so it sends no chat and takes no physical action — it
 * connects, watches, and reports.
 *
 * Two bugs from the first version are worth recording, because both made this tool incapable of
 * doing its one job in exactly the situation it was written for:
 *
 *  - It waited with `bot.waitForTicks(10)`. tickPhysics early-returns when there is no chunk under
 *    the bot (physics.js:78-79), so no physicsTick fires and waitForTicks REJECTS. In a chunkless
 *    lobby the recon threw instead of reporting.
 *  - It read entity names from `entity.displayName`, which entities.js:164 assigns from the registry
 *    TYPE name ("Villager"). It could never have surfaced an NPC's actual label — the single most
 *    useful piece of evidence a lobby has to offer. `getCustomName()` reads metadata[2].
 */
export interface LobbyReport {
  readonly verdict: string;
  readonly chatLines: number;
  readonly namedEntities: string[];
  readonly menuIcons: string[];
  readonly offers: string[];
}

export async function diagnoseLobby(
  bot: Bot,
  tap: JoinTap,
  log: Logger,
  durationMs: number,
): Promise<LobbyReport> {
  const entities = new Set<string>();
  const menuIcons = new Set<string>();

  log.info('--- lobby recon: observing, sending nothing ---');
  const deadline = Date.now() + durationMs;
  while (Date.now() < deadline) {
    for (const entity of namedEntities(bot, 24)) {
      entities.add(scrub(entity.label));
    }
    for (const item of namedHotbarItems(bot)) {
      menuIcons.add(`hotbar slot ${item.slot}: ${item.name} — "${scrub(item.label)}"`);
    }
    const window = bot.currentWindow;
    if (window) {
      for (const item of (window as unknown as { containerItems(): { slot: number; name: string }[] }).containerItems()) {
        menuIcons.add(`menu slot ${item.slot}: ${item.name}`);
      }
    }
    // Wall-clock: physics may not be running here, which is the whole point of this tool.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  const assessment = classify(tap.snapshot());
  const offers = tap.offers().map((o) => `${o.literal} (${o.source})`);

  log.info('--- lobby recon: findings ---');
  log.info(`verdict:        ${assessment.verdict} (${assessment.confidence}) — ${assessment.reason}`);
  log.info(`fingerprint:    ${JSON.stringify(tap.fingerprint())}`);
  log.info(`transfers:      ${tap.transfers()}`);
  log.info(`server offers:  ${offers.join(', ') || 'nothing usable'}`);

  log.info(`named entities (${entities.size}):`);
  for (const name of [...entities].slice(0, 40)) {
    log.info(`  ${name}`);
  }
  if (entities.size === 0) {
    // NOT "there is no NPC" — on the 1.20.1 pin, entities.js:215-224 drops named_entity_spawn for
    // any UUID missing from bot.uuidToUsername, so a tablist-hidden NPC never enters bot.entities.
    log.info('  none visible — note the 1.20.1 named_entity_spawn tablist guard may be hiding them');
  }

  log.info(`named items / menu icons (${menuIcons.size}):`);
  for (const icon of [...menuIcons].slice(0, 40)) {
    log.info(`  ${icon}`);
  }

  const lines = tap.recentLines();
  log.info(`server messages (${lines.length}):`);
  for (const line of lines.slice(-30)) {
    log.info(`  ${line}`);
  }

  return {
    verdict: assessment.verdict,
    chatLines: lines.length,
    namedEntities: [...entities],
    menuIcons: [...menuIcons],
    offers,
  };
}
