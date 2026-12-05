#!/usr/bin/env python3
"""
Convert an external character spritesheet into our 96×64 avatar format.

Our format:
  96 × 64 PNG
  Row 0 (y=0-31):  6 walk frames of 16×32 (down-facing)
  Row 1 (y=32-63): 6 sit  frames of 16×32 (idle/seated)
  Transparent background, pixel-perfect.

External sheets rarely match this exactly — they use different frame sizes,
frame counts, row orderings. This script lets you describe the source layout
and it does the crop+pad+tile math.

Usage:
  # Sprout Lands (Cup Nooble) basic character — chibi 16×16 with 4-direction walk
  python3 convert-sprite.py \\
      --src "../pack/Characters/Basic Charakter Spritesheet.png" \\
      --out sprout.png \\
      --frame-size 16 16 \\
      --walk-cells "(1,1) (4,1) (7,1) (10,1)" \\
      --sit-cell  "(1,1)"

Coordinates are (col, row) in units of frame-size — so (4,1) on a 16×16 source
means pixel position (64, 16).
"""
import argparse, re, sys
from PIL import Image


def parse_cells(s: str):
    """Parse '(c,r) (c,r) ...' into list of (col, row) tuples."""
    matches = re.findall(r'\((\d+)\s*,\s*(\d+)\)', s)
    if not matches:
        raise ValueError(f"no (c,r) tuples in '{s}'")
    return [(int(c), int(r)) for c, r in matches]


def main():
    ap = argparse.ArgumentParser(description='Convert a sprite sheet into our 96x64 avatar format.')
    ap.add_argument('--src', required=True, help='Source spritesheet PNG path')
    ap.add_argument('--out', required=True, help='Output PNG path (written into this folder)')
    ap.add_argument('--frame-size', nargs=2, type=int, metavar=('W', 'H'), default=[16, 16],
                    help='Frame size in source sheet (default: 16 16)')
    ap.add_argument('--walk-cells', required=True,
                    help='Walk frame cells as "(col,row) (col,row) ...". 1-8 cells; will be tiled/ping-ponged to fill 6 output frames.')
    ap.add_argument('--sit-cell', required=True,
                    help='Sit frame cell as "(col,row)". Used for all 6 sit frames.')
    ap.add_argument('--v-align', choices=['top', 'center', 'bottom'], default='bottom',
                    help='How to place the source frame inside the 16x32 output cell. '
                         'Sprout Lands is 16x16 — align bottom so feet land on desk. Default: bottom.')
    args = ap.parse_args()

    fw, fh = args.frame_size
    walk = parse_cells(args.walk_cells)
    sit = parse_cells(args.sit_cell)
    if not 1 <= len(walk) <= 8:
        print(f"error: need 1-8 walk cells, got {len(walk)}", file=sys.stderr); sys.exit(2)
    if len(sit) != 1:
        print(f"error: need exactly 1 sit cell, got {len(sit)}", file=sys.stderr); sys.exit(2)

    src = Image.open(args.src).convert('RGBA')

    def read_cell(c: int, r: int) -> Image.Image:
        x, y = c * fw, r * fh
        return src.crop((x, y, x + fw, y + fh))

    # Build a 6-frame walk sequence by ping-pong if we have fewer than 6 frames.
    # Example: 4 frames → [0,1,2,3,2,1]; 3 frames → [0,1,2,1,0,1]; 6+ frames → truncate to 6.
    n = len(walk)
    if n >= 6:
        seq = list(range(6))
    elif n == 1:
        seq = [0] * 6
    else:
        # Ping-pong: 0,1,...,n-1,n-2,...,1,0,1,...
        pp = list(range(n)) + list(range(n - 2, 0, -1))  # length 2n-2
        seq = [pp[i % len(pp)] for i in range(6)]

    out = Image.new('RGBA', (96, 64), (0, 0, 0, 0))
    OUTPUT_FRAME_H = 32

    # Helper: how much vertical offset to apply when pasting a fh-tall frame
    # into a 32-tall output cell.
    def v_offset():
        if args.v_align == 'top':    return 0
        if args.v_align == 'center': return (OUTPUT_FRAME_H - fh) // 2
        return OUTPUT_FRAME_H - fh  # bottom

    y_pad = v_offset()

    # Walk row (y=0..31)
    for i, idx in enumerate(seq):
        c, r = walk[idx]
        frame = read_cell(c, r)
        # If source frame is wider than 16, shrink (preserving aspect); if narrower, center.
        if fw != 16:
            frame = frame.resize((16, fh), Image.NEAREST)
        out.paste(frame, (i * 16, 0 + y_pad), frame)

    # Sit row (y=32..63)
    c, r = sit[0]
    sit_frame = read_cell(c, r)
    if fw != 16:
        sit_frame = sit_frame.resize((16, fh), Image.NEAREST)
    for i in range(6):
        out.paste(sit_frame, (i * 16, 32 + y_pad), sit_frame)

    out.save(args.out)
    print(f"wrote {args.out} from {args.src}")
    print(f"  walk sequence indices: {seq}")
    print(f"  cell size: {fw}x{fh}, v_align: {args.v_align}")


if __name__ == '__main__':
    main()
