# Changelog

## [0.3.8.8] — 2026-11-26

### Added

- **Chunk keep** — a switch on her panel gives each companion her own 3×3 ticking area that slides with her, plus an optional particle border drawing the 48×48 outline for the owner only. The setting rides on the Fictoria Ball, so a recalled companion comes back with it, and base defence keeps working in a dimension with no player.
- **Crossbow aim** — in crossbow form she raises the weapon while she has a live target and lowers it after firing. Multishot is fired by her, not by the engine: vanilla mobs ignore it.
- **Death-return balls** — three `_dead` ball items (green / blue / gold), so a ball that brought her back from death reads differently from one you recalled by hand.
- **Localization** — 334 keys in zh_CN / en_US / en_GB covering panels, the manual, item names and every player-facing line.

### Changed

- 18 more companions join the panel command system: follow / random / patrol now works on **34**, not 16.
- Their right-click menu is now two top-level interactions (sit / stand) with the sneak tag driven by `entity_sensor`, instead of `interact` blocks repeated in every component group.
- Posture animation uses our own `dm_state_sit` controller; 17 companions no longer borrow `controller.animation.player.sit`, and dm34's crossbow uses `dm34.crossbow`.
- **dm21 and dm6 were on `format_version` 1.8.0**, where every newer component is silently dropped. Both are now 1.21.50.
- `dm34/` scripts split by responsibility into `core/` `combat/` `gather/` `inventory/` `life/` `ball/`.
- Manual chapter text moved into `.lang`; the script keeps only the flow.

### Fixed

- **Panel inventory reads start at slot 1** — slot 0 is the saddle slot of a horse container, so anything written there was invisible.
- Ball lore lines built with `t()` were dropped by a `typeof string` check, which could wipe her name and status off a recalled ball.
- A `follow_2` arriving while she was already patrolling cleared her patrol list.
- Item names are language keys now, so `模块-GLOCK` and the manual title render in every client instead of Chinese only.

## [0.3.8.6] — 2026-11-23

### Added

- **Death recall** — a companion who dies is sealed into a Fictoria Ball instead of spilling onto the ground. Inventory, tool and weapon records, and her last form all come back with her.
- Spare ball of the same grade if you have one, otherwise one is forged on the spot, otherwise the ball drops at your feet.
- Death cooldown is three times a normal recall: **75 s gold / 45 s blue / 15 s green**, with a red lore line `干员已自行撤回`.
- Only what the ball actually took is swept off the ground, so nothing is deleted twice. Works for all 60 companions, not just dm34.

### Changed

- `scripts/dm_entities/common/` split into `core/` / `tactical/` / `fictoria_logic/` / `travel/`. 56 modules, no behaviour change.
- dm3 melee: `behavior.delayed_attack` → `behavior.melee_box_attack`.
- Shield keeps its pose through the 12-second threat-grace window instead of dropping it the tick the target disappears.

### Fixed

- **Backpack slot 0 is the saddle slot** — purge and `Container.setItem` boundaries are pinned at index 1. Writing 2 deletes the first item the player sees.
- **Armor removal** — `replaceitem … slot.armor.X air` must be sent for all four indices, or the armor stays on.
- **Form on recall** — the death ball used to write variant 0, so a maid who died holding a sword came back idle with her weapon record still live and handed the real sword over on the first right-click. Her form now survives.
- **Name on the ball** — the death ball never set an item name. It now takes `§r` + her custom name, same as a manual recall.
- **Full inventory** — the ball used to spawn inside your body and lose its data, dumping the whole kit back at the death spot. It now lands clear of you, its payload is re-verified before anything is swept, and the ground copy is kept if that check fails.

## [0.3.5.1] — 2026-08-08

The first performance pass. Everything here removes work that was being done many times over, not work that was necessary.

### Performance

- **One drive per unit per tick.** `main.js` called `dimension.getEntities({ types })` once for each of the 34 entries in its type list. `types` is not a valid option — it is `type` — so every call returned the whole dimension, and the same companion was pushed roughly 34 times per tick with 34 stacked impulses. The loop now walks `ActiveMovers` instead: each unit is driven once, `LEGACY_IMPULSE_MULTIPLIER = 34` keeps the old impulse strength so speed feels unchanged, and entries leave the set when velocity reaches zero, the entity dies, she mounts something, or she has not been refreshed for 12 ticks.
- **One enemy snapshot per dimension.** Companions no longer each run their own `getEntities` to look for monsters. The manager builds a 96-block snapshot anchored on players (24-block buckets, at most 24 anchors) and the support system reads that same snapshot rather than querying a second time.
- **Phased tactical clock.** Clocks run a 20-tick cycle in 4 phases of 5 ticks, and each entry caches its entity reference, so the scheduler stops calling `world.getEntity` on every step.
- **No JSON in the hot path.** Melee HP sampling moved from DynamicProperty plus `JSON.parse` / `JSON.stringify` to an in-memory map. Family and type lists are compiled into `Set`s once at load instead of scanned per call. Support pressure is staggered by storing "next allowed tick" rather than an offset, and the aggro lock gained a reverse index (follower → `Set<monster>`) so releasing a lock no longer walks the whole table.
- **Light cleanup** compares squared distance (no `Math.sqrt`), deduplicates clears inside the same tick, and no longer allocates a temporary array every pass.

### Fixed

- The panel showed `Unknown` after switching a companion without a Maid Command item to Follow.
- Boss melee AOE delivered through a projectile is credited to the real caster, so it no longer pollutes threat scoring.
- Clock caches are dropped on world reload instead of leaking from the previous session; per-unit caches and `patrolUnits` are cleared when the entity is removed.
- `unit.isRemoved` → `unit.isValid` in the UI gating path, so a removed unit can no longer pass the check.

### Changed

- Damage multipliers and base stats nudged on several companions (dm24, dm25, dm33, dm60 and others) — the loops were rewritten in the same pass, so the numbers were rebalanced with them.
- High-frequency diagnostic logs now sit behind one switch per module instead of printing by default.
