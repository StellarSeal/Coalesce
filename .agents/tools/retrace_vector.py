import os
import shutil
import numpy as np
from PIL import Image, ImageDraw
import contourpy

def get_gradient_color(t):
    """
    Interpolate along Coalesce 4-stop linear gradient:
    0%: #FF5E97 (255, 94, 151)
    33%: #FF2A4B (255, 42, 75)
    66%: #E024C3 (224, 36, 195)
    100%: #8A2BE2 (138, 43, 226)
    """
    stops = [
        (0.00, np.array([255, 94, 151], dtype=float)),
        (0.33, np.array([255, 42, 75], dtype=float)),
        (0.66, np.array([224, 36, 195], dtype=float)),
        (1.00, np.array([138, 43, 226], dtype=float)),
    ]
    t = np.clip(t, 0.0, 1.0)
    for i in range(len(stops) - 1):
        t0, c0 = stops[i]
        t1, c1 = stops[i + 1]
        if t <= t1:
            local_t = (t - t0) / (t1 - t0)
            return (1.0 - local_t) * c0 + local_t * c1
    return stops[-1][1]

def smooth_closed_contour(pts, window_size=9, passes=2):
    """
    Smooth closed contour polygon using periodic circular convolution.
    Eliminates discrete 1px pixel staircases while preserving shape boundaries.
    """
    is_closed = np.allclose(pts[0], pts[-1], atol=1.5)
    p = pts[:-1] if is_closed else pts
    n = len(p)
    if n < window_size:
        return pts
    half = window_size // 2
    weights = np.exp(-0.5 * (np.arange(-half, half + 1) / (half / 2.0)) ** 2)
    weights /= weights.sum()

    smoothed = p.copy()
    for _ in range(passes):
        ext = np.vstack([smoothed[-half:], smoothed, smoothed[:half]]) if is_closed else np.pad(smoothed, ((half, half), (0, 0)), mode="edge")
        res = np.zeros_like(smoothed)
        for d in range(2):
            res[:, d] = np.convolve(ext[:, d], weights, mode="valid")
        smoothed = res

    if is_closed:
        smoothed = np.vstack([smoothed, smoothed[0:1]])
    return smoothed

def retrace_logo_lines(
    input_path="public/images/logo_app.png",
    output_path="public/images/logo_app.png",
    stroke_px=1.8,
    scale=4,
):
    img = Image.open(input_path).convert("RGBA")
    w, h = img.size
    alpha = np.array(img)[:, :, 3].astype(np.float64)

    # Extract vector contours at alpha threshold
    cgen = contourpy.contour_generator(z=alpha)
    lines = cgen.lines(128.0)

    # Filter out single-pixel noise, smooth remaining contours
    valid_contours = []
    for line in lines:
        diffs = np.diff(line, axis=0)
        perim = np.sum(np.hypot(diffs[:, 0], diffs[:, 1]))
        if perim >= 8.0:
            valid_contours.append(smooth_closed_contour(line, window_size=9, passes=2))

    # Render supersampled anti-aliased thin vector lines
    sw, sh = w * scale, h * scale
    base_hi = img.resize((sw, sh), Image.Resampling.LANCZOS)
    vec_layer = Image.new("RGBA", (sw, sh), (0, 0, 0, 0))
    draw = ImageDraw.Draw(vec_layer)

    stroke_w = int(round(stroke_px * scale))
    x_min, x_max = 13.0, 285.0

    for contour in valid_contours:
        scaled_pts = contour * scale
        for j in range(len(scaled_pts) - 1):
            p0 = tuple(scaled_pts[j])
            p1 = tuple(scaled_pts[j + 1])
            mid_x = (contour[j, 0] + contour[j + 1, 0]) / 2.0
            t = (mid_x - x_min) / (x_max - x_min)
            rgb = get_gradient_color(t).astype(int)
            color = (int(rgb[0]), int(rgb[1]), int(rgb[2]), 255)
            draw.line([p0, p1], fill=color, width=stroke_w)

    # Alpha composite thin vector lines onto base logo
    composite_hi = Image.alpha_composite(base_hi, vec_layer)
    result = composite_hi.resize((w, h), Image.Resampling.LANCZOS)
    result.save(output_path, "PNG", optimize=True)
    print(f"Retraced thin vector lines on {output_path} ({w}x{h}, stroke={stroke_px}px)")

    # Also generate pure vector SVG
    svg_paths = []
    for contour in valid_contours:
        d = [f"M {contour[0, 0]:.2f} {contour[0, 1]:.2f}"]
        for pt in contour[1:]:
            d.append(f"L {pt[0]:.2f} {pt[1]:.2f}")
        d.append("Z")
        svg_paths.append(" ".join(d))
    combined_d = " ".join(svg_paths)

    svg_content = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}">
  <defs>
    <linearGradient id="coalesceGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#FF5E97" />
      <stop offset="33%" stop-color="#FF2A4B" />
      <stop offset="66%" stop-color="#E024C3" />
      <stop offset="100%" stop-color="#8A2BE2" />
    </linearGradient>
  </defs>
  <path d="{combined_d}" fill="url(#coalesceGrad)" fill-rule="evenodd" stroke="url(#coalesceGrad)" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round" />
</svg>"""

    svg_path = "public/images/logo_app.svg"
    with open(svg_path, "w", encoding="utf-8") as f:
        f.write(svg_content)
    print(f"Exported SVG vector assets to {svg_path}")

    # Copy to apps/desktop public assets
    desktop_app_icon = "apps/desktop/public/logo_app.png"
    desktop_favicon = "apps/desktop/public/favicon.png"
    shutil.copyfile(output_path, desktop_app_icon)
    shutil.copyfile(output_path, desktop_favicon)
    print("Synchronized desktop public icons.")

if __name__ == "__main__":
    retrace_logo_lines()
