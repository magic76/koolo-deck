import sys, os
from collections import deque
from PIL import Image

def process_single_sophia_sprite(raw_path, out_path):
    if not os.path.exists(raw_path):
        print(f"Skipping {raw_path} (not found)")
        return
        
    img = Image.open(raw_path).convert('RGBA')
    W, H = img.size
    
    # 1. Background removal using deque (O(1) popleft)
    pixels = img.load()
    mask = Image.new("L", (W, H), 0)
    visited = set()
    queue = deque()
    threshold = 235
    
    for x in range(W):
        for y in [0, H - 1]:
            r, g, b, a = pixels[x, y]
            if r >= threshold and g >= threshold and b >= threshold:
                queue.append((x, y))
                visited.add((x, y))
    for y in range(H):
        for x in [0, W - 1]:
            r, g, b, a = pixels[x, y]
            if r >= threshold and g >= threshold and b >= threshold and (x, y) not in visited:
                queue.append((x, y))
                visited.add((x, y))
                
    while queue:
        cx, cy = queue.popleft()
        mask.putpixel((cx, cy), 255)
        for dx, dy in [(-1, 0), (1, 0), (0, -1), (0, 1)]:
            nx, ny = cx + dx, cy + dy
            if 0 <= nx < W and 0 <= ny < H and (nx, ny) not in visited:
                r, g, b, a = pixels[nx, ny]
                if r >= threshold and g >= threshold and b >= threshold:
                    visited.add((nx, ny))
                    queue.append((nx, ny))
                    
    transparent = Image.new("RGBA", (W, H))
    t_pix = transparent.load()
    for x in range(W):
        for y in range(H):
            if mask.getpixel((x, y)) == 255:
                t_pix[x, y] = (0, 0, 0, 0)
            else:
                t_pix[x, y] = pixels[x, y]

    half_h = H // 2
    row0_img = transparent.crop((0, 0, W, half_h))
    row1_img = transparent.crop((0, half_h, W, H))

    def extract_6_frames(half_image):
        h_w, h_h = half_image.size
        c_w = h_w // 6
        frames = []
        for c in range(6):
            cell = half_image.crop((c * c_w, 0, (c + 1) * c_w, h_h))
            bbox = cell.getbbox()
            if bbox:
                fig = cell.crop((bbox[0], bbox[1], bbox[2], min(bbox[3], int(h_h * 0.85))))
                frames.append(fig)
            else:
                frames.append(cell)
        return frames

    r0_frames = extract_6_frames(row0_img)
    r1_frames = extract_6_frames(row1_img)

    final_sheet = Image.new("RGBA", (192, 128), (0, 0, 0, 0))

    def fit_into_cell(fig_img):
        f_bbox = fig_img.getbbox()
        if f_bbox:
            cropped = fig_img.crop(f_bbox)
        else:
            cropped = fig_img
            
        cw, ch = cropped.size
        target_h = 44
        target_w = max(1, int(cw * target_h / ch))
        if target_w > 30:
            target_w = 30
            
        resized = cropped.resize((target_w, target_h), Image.Resampling.LANCZOS)
        
        cell_canvas = Image.new("RGBA", (32, 64), (0, 0, 0, 0))
        x_off = (32 - target_w) // 2
        y_off = 18
        cell_canvas.paste(resized, (x_off, y_off), resized)
        return cell_canvas

    for c in range(6):
        f0 = fit_into_cell(r0_frames[c])
        final_sheet.paste(f0, (c * 32, 0), f0)
        
        f1 = fit_into_cell(r1_frames[c])
        final_sheet.paste(f1, (c * 32, 64), f1)

    final_sheet.save(out_path)
    print(f"Processed {os.path.basename(raw_path)} -> {os.path.basename(out_path)} (sophia-style 192x128)")

# 10 sprites (excluding growth-mkt and analyst)
raw_files = [
    ('dba_anime_v3_raw_1785399621389.jpg', 'dba.png'),
    ('sre_wrench_anime_v3_raw_1785399681328.jpg', 'sre-wrench.png'),
    ('devops_cloud_anime_v3_raw_1785399711143.jpg', 'devops-cloud.png'),
    ('security_shield_anime_v3_raw_1785399741474.jpg', 'security-shield.png'),
    ('architect_anime_v3_raw_1785399770544.jpg', 'architect.png'),
    ('ai_bot_anime_v3_raw_1785399797350.jpg', 'ai-bot.png'),
    ('mobile_phone_anime_v3_raw_1785399827089.jpg', 'mobile-phone.png'),
    ('proto_sketch_anime_v3_raw_1785399881758.jpg', 'proto-sketch.png'),
    ('social_mic_anime_v3_raw_1785399934797.jpg', 'social-mic.png'),
    ('writer_doc_raw_1785381927978.jpg', 'writer-doc.png')
]

brain_dir = "/Users/ly.x/.gemini/antigravity-cli/brain/6b845cbe-8f72-4cfd-9338-adeca5d4330e/"
out_dir = os.path.dirname(os.path.abspath(__file__))

for raw_name, out_name in raw_files:
    process_single_sophia_sprite(os.path.join(brain_dir, raw_name), os.path.join(out_dir, out_name))

print("ALL 10 FRESH 2D ANIME ILLUSTRATION SPRITES PROCESSED FAST!")
