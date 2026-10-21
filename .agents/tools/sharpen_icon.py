from PIL import Image, ImageFilter, ImageEnhance
import numpy as np

def sharpen_image(path):
    img = Image.open(path).convert("RGBA")
    r, g, b, a = img.split()

    # Merge RGB
    rgb = Image.merge("RGB", (r, g, b))

    # Apply unsharp mask to RGB
    rgb_sharp = rgb.filter(ImageFilter.UnsharpMask(radius=1.5, percent=180, threshold=2))
    enhancer = ImageEnhance.Sharpness(rgb_sharp)
    rgb_final = enhancer.enhance(1.6)

    # Clean and tighten alpha channel so edges are crisp, not blurry
    # Convert alpha to numpy array to enhance gradient transitions
    a_arr = np.array(a, dtype=np.float32) / 255.0
    # Sigmoidal edge steepening for crisp edges while keeping smooth AA
    # x -> 3x^2 - 2x^3 (smoothstep) applied moderately
    a_steep = np.where(a_arr > 0.05, np.power(a_arr, 0.85), a_arr)
    a_final_arr = np.clip(a_steep * 255.0, 0, 255).astype(np.uint8)
    a_final = Image.fromarray(a_final_arr, mode="L")

    # Combine back
    r_s, g_s, b_s = rgb_final.split()
    sharpened = Image.merge("RGBA", (r_s, g_s, b_s, a_final))

    sharpened.save(path, "PNG", optimize=True)
    print(f"Sharpened {path}: {sharpened.size}")

if __name__ == "__main__":
    sharpen_image("public/images/logo_app.png")
