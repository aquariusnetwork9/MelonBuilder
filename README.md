# Melon Builder

A headless Minecraft building fleet. Several [Mineflayer](https://github.com/PrismarineJS/mineflayer)
bots read a [Litematica](https://github.com/maruohon/litematica) schematic, split the work between
themselves, and place it block by block — walking, restocking from chests and shulkers, and recovering
from the many ways a survival server interrupts that.

It was written to build very large chest/hopper storage on an anarchy server and is being generalised.
Everything below is what it actually does today, not a plan.

```
npm install
cp .env.example .env                        # account, protocol version, tuning
cp sites/site.example.json sites/site.json  # where to build (gitignored)
npm run build
npm run plan          # dry run: material bill and reach check, no connection made
npm test              # 1,234 offline assertions
```

## What it does

- **Reads a schematic** and turns it into a work list of world positions, per block type.
- **Splits work between bots** with an even shard, so no bot is handed an empty slice while others
  are still working (`src/shard.ts`).
- **Places from a standing spot it chooses**, ranked by how much reach margin it leaves and filtered
  by whether a bot on foot can actually get there (`src/blockers.ts`).
- **Restocks itself** from a supply chest and from shulker boxes, and re-arms its own gear.
- **Verifies rather than infers.** A phase is complete when an independent re-probe says the work is
  gone, never because a bot's process exited.
- **Survives the server.** Reconnects, lobby/queue escapes, stale-connection detection, and a
  disconnect ledger that records why every session ended.

## Layout

| path | what |
|---|---|
| `src/chests.ts`, `src/hoppers.ts`, `src/blocks.ts` | the three placement drivers |
| `src/passloop.ts` | the pass loop: one login, many passes |
| `src/shard.ts` | splitting a work list between bots |
| `src/session.ts`, `src/join.ts`, `src/worldstate.ts` | connecting, and deciding whether the bot is really in the world |
| `src/plan/` | schematic parsing and the placement plan |
| `scripts/` | the shell supervisor that runs a build layer by layer |
| `verify-*.mjs` | the test suite — all offline, no server needed |

## Testing

Everything runs without a Minecraft server. The suite includes stub worlds, stub SOCKS proxies and a
real protocol-speaking stub server for the connection tests.

**A test here is expected to have been seen to fail.** This project shipped seven tests that passed
while the thing they checked was broken — one reported three passing assertions against an empty
string after a rename, another scored a *crashing* child process as a pass, and a third's stub server
hung up on the client, which made the very bug it was written for undetectable. Several verifiers
carry a note in their header describing the specific mistake they were built to avoid. Those notes are
the most useful documentation in the repo.

## Publishing safety

`verify-publish-safety.mjs` runs first in `npm test` and fails the build if anything git would track
contains a real account name, a real build coordinate, a proxy address or credential, or a live
verification code — and if any secret-bearing file is staged. It checks only what git would actually
track, and its own patterns are assembled from fragments so it does not match itself.

Real rosters (`fleet.json`), egress credentials (`proxies.json`), auth caches (`.msa-cache/`),
coordinates (`sites/`, `schematics/`) and logs stay out of the repo. Keep them there.

## Status

The storage build this was written for reached about half its 26,000 placements before being archived.
The limit was never placement speed — it was that each pass was a separate process, so the fleet spent
roughly 80% of its life logging in and walking to work rather than building. `POSTMORTEM.md` has the
measurements; `PERSISTENT-SESSIONS.md` has the fix and what is left to wire up.
