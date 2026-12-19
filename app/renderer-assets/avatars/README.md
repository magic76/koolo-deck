# Agent Avatar Sprites

Pixel-character sprite sheets used for the animated avatars on agent sidebar cards.
All bundled characters are original AI-generated artwork made for Koolo Deck
(the first 21 entries in `manifest.json` replaced earlier third-party
open-source sprites on 2026-12-19, keeping the same file names so existing
role assignments keep working).

## Adding a new character — 2 steps

1. Drop `yourname.png` into this folder.
2. Add one line to `manifest.json`:

```json
{ "name": "yourname", "label": "Your Name (short description)" }
```

Rebuild and reload — the sprite appears in the roles editor picker.
**No TypeScript changes needed.**

## Sprite sheet format

- Layout: **6 × 2 grid**
  - Row 0 (top): `walk` — 6-frame down-facing walk cycle
  - Row 1 (bottom): `sit` — 6-frame sitting-idle cycle
- Sheet size: **384 × 256 px** (64 × 128 frames) for the chibi set;
  some earlier characters are 192 × 128 (32 × 64 frames). CSS scales the
  whole sheet, so either size drops in.
- Transparent background
- `image-rendering: pixelated` in CSS preserves crisp pixels
- Keep files palette-quantized (256 colors) — bundled sheets are ~10–30 KB.

```
+---+---+---+---+---+---+    walk cycle (animated when state=working/idle)
| 0 | 1 | 2 | 3 | 4 | 5 |
+---+---+---+---+---+---+
+---+---+---+---+---+---+    sit cycle (animated when state=sitting)
| 0 | 1 | 2 | 3 | 4 | 5 |
+---+---+---+---+---+---+
```

## Animations (CSS driven)

| State | Class | Behaviour |
|-------|-------|-----------|
| `working`  | `.avatar-sprite.working`  | Walk cycle, fast (0.6s, steps(6)) |
| `thinking` | `.avatar-sprite.thinking` | Walk cycle, slow (1.1s) |
| `idle`     | `.avatar-sprite.idle`     | Slow standing walk (2.8s) — no sit |
| `done`     | `.avatar-sprite.done`     | Stand + green glow |

## Converting external sprite packs

If you have a sprite pack that isn't pre-formatted to the 6 × 2 layout,
use `convert-sprite.py`:

```bash
python3 convert-sprite.py \
  --src "../pack/Characters/Basic Charakter Spritesheet.png" \
  --out yourname.png \
  --frame-size 16 16 \
  --walk-cells "(1,1) (4,1) (7,1) (10,1)" \
  --sit-cell  "(1,7)" \
  --v-align bottom
```

- `--src` — source spritesheet path
- `--frame-size` — native frame size in the source
- `--walk-cells` — list of `(col, row)` cells in the source for the down-facing walk cycle (1–8 cells, auto-ping-pong to fill 6 frames)
- `--sit-cell` — single `(col, row)` for the idle/sit pose
- `--v-align` — `top`, `center`, or `bottom`. Use `bottom` when the source is shorter than the frame so feet land on the baseline.

Then add the name to `manifest.json` and rebuild. Only add artwork you
have the rights to ship.
