"""Generate pixel-art ship's wheel icons for Raft Deck extension.

Creates icon16.png, icon48.png, icon128.png from two pixel masters:
 - 16×16 master → direct for icon16, 3× nearest-neighbor for icon48
 - 32×32 master → 4× nearest-neighbor for icon128
"""
from PIL import Image
import math

# Wood palette
WOOD_DARK   = (61, 40, 23, 255)     # outline / shadow
WOOD_BASE   = (139, 90, 60, 255)    # main wood
WOOD_MID    = (192, 132, 87, 255)   # ring body
WOOD_LIGHT  = (212, 165, 116, 255)  # highlight
GOLD        = (233, 196, 106, 255)  # hub center
BG          = (0, 0, 0, 0)          # transparent


def put(img, x, y, c):
    if 0 <= x < img.width and 0 <= y < img.height:
        img.putpixel((x, y), c)


def disk(img, cx, cy, r, color):
    for y in range(cy - r, cy + r + 1):
        for x in range(cx - r, cx + r + 1):
            dx, dy = x - cx, y - cy
            if dx * dx + dy * dy <= r * r:
                put(img, x, y, color)


def ring(img, cx, cy, r_out, r_in, color):
    r_out_sq = r_out * r_out
    r_in_sq = r_in * r_in
    for y in range(cy - r_out, cy + r_out + 1):
        for x in range(cx - r_out, cx + r_out + 1):
            dx, dy = x - cx, y - cy
            d2 = dx * dx + dy * dy
            if r_in_sq < d2 <= r_out_sq:
                put(img, x, y, color)


def spoke(img, cx, cy, angle_deg, r0, r1, color):
    """Draw a radial line from radius r0 to r1 at given angle."""
    rad = math.radians(angle_deg)
    for r in range(r0, r1 + 1):
        x = cx + int(round(math.cos(rad) * r))
        y = cy + int(round(math.sin(rad) * r))
        put(img, x, y, color)


def make_master_32():
    """Build a 32×32 pixel ship's wheel."""
    img = Image.new('RGBA', (32, 32), BG)
    cx, cy = 16, 16

    # 8 handle knobs (at radius 15, extending tip)
    for i in range(8):
        angle = i * 45
        rad = math.radians(angle)
        # handle tip
        tx = cx + int(round(math.cos(rad) * 15))
        ty = cy + int(round(math.sin(rad) * 15))
        # knob outline
        disk(img, tx, ty, 2, WOOD_DARK)
        disk(img, tx, ty, 1, WOOD_LIGHT)

    # Outer ring outline (dark)
    ring(img, cx, cy, 12, 11, WOOD_DARK)
    # Ring body
    ring(img, cx, cy, 11, 8, WOOD_MID)
    # Ring inner highlight
    ring(img, cx, cy, 10, 9, WOOD_LIGHT)
    # Ring inner outline
    ring(img, cx, cy, 8, 7, WOOD_DARK)

    # 8 spokes (from inner hub edge to outer ring inner edge)
    for i in range(8):
        angle = i * 45
        spoke(img, cx, cy, angle, 4, 11, WOOD_DARK)
        # Thicken spokes by drawing parallel pixel offset
        rad = math.radians(angle)
        # Perpendicular offset
        ox = int(round(-math.sin(rad)))
        oy = int(round(math.cos(rad)))
        for r in range(5, 11):
            x = cx + int(round(math.cos(rad) * r))
            y = cy + int(round(math.sin(rad) * r))
            put(img, x + ox, y + oy, WOOD_BASE)

    # Central hub
    disk(img, cx, cy, 4, WOOD_DARK)
    disk(img, cx, cy, 3, WOOD_BASE)
    disk(img, cx, cy, 2, GOLD)
    put(img, cx, cy, WOOD_LIGHT)

    return img


def make_master_16():
    """Build a simpler 16×16 pixel ship's wheel for small icon."""
    img = Image.new('RGBA', (16, 16), BG)
    cx, cy = 8, 8

    # 4 handle knobs at cardinal + 4 at diagonals (simplified)
    handles = [
        (8, 0), (8, 15), (0, 8), (15, 8),   # cardinals
        (2, 2), (13, 2), (2, 13), (13, 13), # diagonals
    ]
    for (hx, hy) in handles:
        put(img, hx, hy, WOOD_DARK)
        # soft knob
        for (dx, dy) in [(-1, 0), (1, 0), (0, -1), (0, 1)]:
            nx, ny = hx + dx, hy + dy
            if 0 <= nx < 16 and 0 <= ny < 16:
                # don't overwrite if outside wheel area near edges
                pass

    # Ring: radius ~6 outer, ~4 inner
    ring(img, cx, cy, 6, 5, WOOD_DARK)
    ring(img, cx, cy, 5, 4, WOOD_MID)
    ring(img, cx, cy, 4, 3, WOOD_DARK)

    # Spokes
    for angle in (0, 45, 90, 135, 180, 225, 270, 315):
        spoke(img, cx, cy, angle, 2, 5, WOOD_DARK)

    # Hub
    disk(img, cx, cy, 2, WOOD_DARK)
    disk(img, cx, cy, 1, GOLD)

    return img


def scale_nearest(img, factor):
    return img.resize(
        (img.width * factor, img.height * factor),
        Image.NEAREST,
    )


def main():
    m32 = make_master_32()
    m16 = make_master_16()

    # icon512 = 32×32 master × 16 (app icon, DMG, dock)
    scale_nearest(m32, 16).save('icon512.png')
    # icon128 = 32×32 master × 4
    scale_nearest(m32, 4).save('icon128.png')
    # icon48 = 16×16 master × 3
    scale_nearest(m16, 3).save('icon48.png')
    # icon16 = 16×16 master direct
    m16.save('icon16.png')

    # Also save masters for debugging (can delete later)
    m32.save('master32.png')
    m16.save('master16.png')
    print('wrote icon16.png icon48.png icon128.png icon512.png')


if __name__ == '__main__':
    main()
