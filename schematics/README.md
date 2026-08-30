# schematics/

Drop `.litematic` files here. **Everything in this directory except this README is gitignored** — a
schematic encodes a real build, and the placement anchor that goes with it is a real coordinate.

## Getting a schematic onto this machine

The build file under `sites/` names the schematic by path. Litematica saves to:

```
<launcher instance>/minecraft/schematics/       (PrismLauncher / MultiMC)
%APPDATA%\.minecraft\schematics\                (vanilla launcher)
```

Copy the file into this directory, keeping the name the build file expects.

## Checking it

```
npm run build && npm run schematic
```

That reads the file named by `STASH_BUILD_FILE`, or takes an explicit path:

```
node dist/index.js schematic ./schematics/whatever.litematic
```

It reports dimensions, a material bill, and runs the registry gate. Exit codes:

| code | meaning |
|-----:|---------|
| 0 | every palette entry resolves under the 1.20.1 pin |
| 1 | the file could not be read |
| 2 | our block count disagrees with the one Litematica stored — the data is being misread, do not build |
| 3 | one or more palette entries cannot be built under the pin |

Exit 2 is the important one. Litematica writes its own `TotalBlocks`, and a bit-unpacking error
changes it, so agreement between that number and ours is the strongest end-to-end evidence the
decode is correct — it exercises bit width, index order, size normalisation and the air set in one
comparison.

## Why a 1.21.4 schematic hits a 1.20.1 wall

The bot's protocol is pinned to 1.20.1 and that pin is load-bearing: 6b6t runs a modern server
behind ViaVersion, and mineflayer's container clicks silently no-op on the modern protocol, which is
what makes shulker restocking work at all. So the registry the bot resolves blocks against is
1.20.1, while a schematic authored in 1.21.4 can contain blocks that simply do not exist there — 93
identifiers, mostly the copper, pale oak, tuff and trial-chamber families.

Those are reported, never substituted. Silently replacing an unknown block with air is the failure
mode that leaves holes all through a finished build with nothing to indicate it happened.
