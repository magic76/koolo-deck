# Agent Avatar Sprites

Pixel-character sprite sheets used for the animated avatars on agent sidebar cards.
Source: **[Modern Interiors by LimeZu](https://limezu.itch.io/moderninteriors)** (free pack).

## Adding a new character — 2 steps

1. Drop `yourname.png` into this folder.
2. Add one line to `manifest.json`:

```json
{ "name": "yourname", "label": "Your Name (short description)" }
```

Rebuild (`cd extension && npm run build`) and reload the extension — the sprite appears in the roles editor picker. **No TypeScript changes needed.**

## Sprite sheet format

- Size: **96 × 64 px**
- Layout: **6 × 2 grid of 16 × 32 px frames**
  - Row 0 (top): `walk` — 6-frame down-facing walk cycle
  - Row 1 (bottom): `sit` — 6-frame sitting-idle cycle
- Transparent background
- `image-rendering: pixelated` in CSS preserves crisp pixels

```
+---+---+---+---+---+---+    y=0  walk cycle (animated when state=working/idle)
| 0 | 1 | 2 | 3 | 4 | 5 |
+---+---+---+---+---+---+
+---+---+---+---+---+---+    y=32 sit cycle (animated when state=sitting)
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

## Getting more characters from LimeZu

1. Go to https://limezu.itch.io/moderninteriors — the free pack includes ~15 character variants.
2. In the download, look for the `Characters/` folder (or similar — names vary).
3. Each character is typically a multi-directional spritesheet. You need the **down-facing walk cycle** and a **sitting pose**:
   - Use Aseprite / Piskel / any pixel editor
   - Export or crop to 96×64 using the layout above
4. Save as `charname.png` in this folder
5. Add to `manifest.json`

**Tip**: The 4 bundled characters (adam, bob, alex, amelia) are ready-made 96×64 crops. You can open them in a pixel editor to use as a template.

## Converting external sprite packs (Sprout Lands, etc.)

If you have a sprite pack that isn't pre-formatted to 96×64 (e.g. Cup Nooble's
Sprout Lands, where chars are 16×16 chibi), use `convert-sprite.py`:

```bash
python3 convert-sprite.py \
  --src "../pack/Characters/Basic Charakter Spritesheet.png" \
  --out sprout.png \
  --frame-size 16 16 \
  --walk-cells "(1,1) (4,1) (7,1) (10,1)" \
  --sit-cell  "(1,7)" \
  --v-align bottom
```

- `--src` — source spritesheet path
- `--frame-size` — native frame size in the source (Sprout Lands is 16 16; LimeZu chars are typically 16 32)
- `--walk-cells` — list of `(col, row)` cells in the source for the down-facing walk cycle (1–8 cells, auto-ping-pong to fill 6 frames)
- `--sit-cell` — single `(col, row)` for the idle/sit pose
- `--v-align` — `top`, `center`, or `bottom`. Use `bottom` when source is shorter than 32px so feet land on desk baseline.

The script pads/tiles to produce a proper 96×64 output, then you add the name
to `manifest.json` and rebuild.

**Sprout source packs are kept in `extension/assets/pack/`** — that folder is
excluded from the built extension and the distribution zip; it only exists so
you can re-run `convert-sprite.py` later.

## Companion packs (same author, same format)

- **Modern Office** by LimeZu — business-themed characters (suits, ties); perfect for the office view
- **Modern Exteriors** — outdoor characters
- **Mega 8-Direction Character Base** — provides all 8 directions if you want to extend to multi-directional walking

All use the same pixel grid and drop-in with zero changes.
