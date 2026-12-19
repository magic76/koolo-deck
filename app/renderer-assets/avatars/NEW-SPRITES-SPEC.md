# New Role Sprite Spec — for agy-image generation

> **Handoff note:** The user will verify every generated sprite against the
> checklist in §4 before accepting. Do NOT mark the task done until user
> confirms each sheet passes. Iterate on failures; do not bulk-submit
> unverified art.

## 1. Output format (HARD — non-negotiable)

Each sprite is ONE PNG file, exact dimensions:

```
384 × 256 px
6 columns × 2 rows grid
each frame = 64 × 128 px
transparent background (alpha channel)
```

Layout:
```
row 0 (y=0..127):   walk cycle — 6 frames, character walking toward the viewer, feet close together under the body stepping forward, left/right feet alternating
row 1 (y=128..255): sit cycle — 6 frames, character seated facing forward (can be near-identical frames with minor arm movement)
```

Filename: `<sprite-name>.png` (lowercase, hyphenated, no extension in manifest entry).

Style: **original chibi pixel art** (all bundled sprites are original AI-generated artwork; see README.md in this folder). Big round head about half the total height, tiny short body, dark outline, limited palette, saturated hair colors (no white/pale hair). `image-rendering: pixelated` will be applied in CSS — art must be crisp at 1× zoom.

## 2. Style guide

- **Palette family:** pick ONE of `warm` / `cool` / `vivid` per character (see §3). Stay within that family for clothing; skin tones can vary.
- **Outline:** 2 px darker shade of the darkest body color, OR a near-black `#222` if the body is already dark.
- **Props:** keep readable at 64×128. A shield = 8×10 px shape max. Avoid fine detail (text, logos) — they will not survive 1× zoom.
- **Facing:** walk cycle faces the viewer, stepping forward (feet never spread sideways or diagonal). Sit cycle faces forward.
- **Background:** fully transparent. No floor shadow baked in (CSS adds one).
- **Frame alignment:** character feet must stay on the same y baseline across all 6 walk frames (no vertical bob > 1 px). The sit cycle's chair should be at the same x position across all 6 frames.

## 3. The 11 characters to generate

Each row: `filename` | role it fills | prop / visual identity | palette | notes.

| # | filename | role | prop / identity | palette | notes |
|---|---|---|---|---|---|
| 1 | `analyst` | `analytics` | round glasses, tablet with bar chart | cool | contemplative, slight squint |
| 3 | `dba` | `database` | mini server rack (2U tower) under one arm | cool | grounded stance, serious |
| 4 | `sre-wrench` | `sre` | wrench in belt, heartbeat/ECG line on shirt | vivid | alert posture, hard hat optional |
| 5 | `devops-cloud` | `devops` | cloud icon on chest, small rocket keychain | cool | confident, rolled-up sleeves |
| 6 | `security-shield` | `security` | shield with lock emblem, dark hoodie | vivid | hood down, watchful eyes |
| 7 | `architect` | `architect` | rolled blueprint under arm, compass on lanyard | cool | measured, calm |
| 8 | `ai-bot` | `ai-engineer` | small robot companion on shoulder, chip badge | vivid | curious tilt of head |
| 9 | `mobile-phone` | `mobile` | smartphone in hand, stylus in other | warm | casual, modern |
| 10 | `proto-sketch` | `prototyper` | sketchpad + pencil, rough wireframe visible | warm | dynamic, mid-draw pose |
| 11 | `social-mic` | `social` | compact megaphone OR speech-bubble cluster | warm | friendly wave |
| 12 | `writer-doc` | `tech-writer` | clipboard with doc pages, pen behind ear | warm | seated-leaning, focused |

## 4. Verification checklist (user runs this before accept)

For each generated PNG, user checks:

- [ ] File is exactly 384×256 px (run `file <name>.png` or `sips -g pixelWidth -g pixelHeight <name>.png`).
- [ ] Has alpha channel (run `sips -g hasAlpha <name>.png` → should print `hasAlpha: yes`).
- [ ] Opens cleanly on a dark background — no white/colored box around the character.
- [ ] 6 distinct frames visible in row 0 (walk) — not 6 identical copies.
- [ ] 6 frames visible in row 1 (sit) — can be near-identical but must show the chair.
- [ ] Character baseline (feet y) consistent across all 6 walk frames.
- [ ] Character fits inside 16×32 frame (no clipping at frame edges).
- [ ] Prop is recognizable at 1× zoom (squint test).
- [ ] Palette matches the assigned family (warm/cool/vivid).
- [ ] No anti-aliasing on outlines (zoom to 400% — edges should be hard pixel steps, not blurry).
- [ ] No embedded text or logos.

Any failure → return to agy-image with the specific failure item, ask for a re-gen of that single file.

## 5. After user accepts

User will:

1. Copy accepted PNGs into `app/renderer-assets/avatars/`.
2. Append entries to `app/renderer-assets/avatars/manifest.json` — one entry per sprite:
   ```json
   { "name": "analyst", "label": "Analyst", "tags": ["worker"] }
   ```
   (Match existing manifest entry shape — read it first for exact fields.)
3. Update `ROLE_TEMPLATES` in `app/renderer/roles.ts` — set the `sprite:` field on each of the 12 corresponding templates (currently `sprite: ''`) to the new sprite name.
4. Reload the app — picker in the roles editor will auto-discover the new sprites.

No TypeScript or build changes required. The picker discovers sprites from manifest at runtime.

## 6. If agy-image cannot produce precise 96×64 grids

Pixel-perfect 6×2 grids are hard for general image models. Fallback path:

1. agy-image generates a larger source illustration per character (e.g. 256×256 single pose, transparent bg, pixel art style).
2. User runs `app/renderer-assets/avatars/convert-sprite.py` (existing tool — read its header comment for usage) to slice/resize into the 96×64 sheet format.
3. User verifies the converted sheet against §4.

If the converter does not handle single-pose → 6-frame walk cycle, the source art needs to include at least the 6 walk frames laid out horizontally; the converter just resizes + tiles into row 0, with row 1 left blank or duplicated from row 0 (acceptable — sit cycle can be a later pass).
