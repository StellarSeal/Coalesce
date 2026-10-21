import os
from PIL import Image, ImageFont, ImageDraw

def render_high_res_logo():
    # Paths
    icon_path = "public/images/logo_app.png"
    font_path = ".agents/cache/MeaCulpa.ttf"
    output_path = "public/images/logo.png"

    # Load and crop logo_app.png
    logo_app = Image.open(icon_path).convert("RGBA")
    bbox = logo_app.getbbox()
    if bbox:
        logo_app = logo_app.crop(bbox)

    # Scale factor for supersampled 4x crisp output
    scale = 4

    # HTML specs:
    # Logo height: 220px -> 220 * scale
    # Font size: 90px -> 90 * scale
    # Gap: 50px -> 50 * scale
    icon_target_h = int(220 * scale)
    icon_target_w = int(logo_app.width * (icon_target_h / logo_app.height))
    icon_resized = logo_app.resize((icon_target_w, icon_target_h), Image.Resampling.LANCZOS)

    font_size = int(90 * scale)
    font = ImageFont.truetype(font_path, font_size)

    text = "Coalesce"
    text_bbox = font.getbbox(text) # (x0, y0, x1, y1)
    text_w = text_bbox[2] - text_bbox[0]
    text_h = text_bbox[3] - text_bbox[1]

    gap = int(50 * scale)

    # Padding around the logo
    padding_x = int(30 * scale)
    padding_y = int(30 * scale)

    total_w = padding_x * 2 + icon_target_w + gap + text_w
    total_h = padding_y * 2 + max(icon_target_h, text_h)

    # Create transparent RGBA canvas
    canvas = Image.new("RGBA", (total_w, total_h), (0, 0, 0, 0))

    # Calculate vertical centering
    # Content vertical center line
    center_y = total_h // 2

    icon_x = padding_x
    icon_y = center_y - (icon_target_h // 2)

    # Paste icon
    canvas.paste(icon_resized, (icon_x, icon_y), icon_resized)

    # Draw text
    draw = ImageDraw.Draw(canvas)
    text_x = icon_x + icon_target_w + gap - text_bbox[0]
    # Center text visually
    text_y = center_y - (text_h // 2) - text_bbox[1]

    # Slight vertical alignment offset as specified in HTML: "pt-1"
    text_y += int(4 * scale)

    draw.text((text_x, text_y), text, font=font, fill=(255, 255, 255, 255))

    # Crop to actual bounding box + a clean border
    content_bbox = canvas.getbbox()
    if content_bbox:
        margin = int(16 * scale)
        crop_box = (
            max(0, content_bbox[0] - margin),
            max(0, content_bbox[1] - margin),
            min(total_w, content_bbox[2] + margin),
            min(total_h, content_bbox[3] + margin),
        )
        canvas = canvas.crop(crop_box)

    # Downsample slightly to 2x for optimal file size and Retina display perfection
    final_w = canvas.width // 2
    final_h = canvas.height // 2
    final_img = canvas.resize((final_w, final_h), Image.Resampling.LANCZOS)

    final_img.save(output_path, "PNG", optimize=True)
    print(f"Rendered high-res logo to {output_path}: {final_img.size}")

if __name__ == "__main__":
    render_high_res_logo()
