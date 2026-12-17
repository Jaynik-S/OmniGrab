// Quantize light rather than individual RGB channels so skin, sky and foliage
// keep their hue. Shadows lean toward pine, highlights toward warm paper.
export function illustrate(pixels: Uint8ClampedArray, width: number): void {
  const source = pixels.slice();
  const height = pixels.length / 4 / width;
  const light = new Uint8Array(width * height);
  for (let i = 0; i < light.length; i++) {
    light[i] = (source[i * 4] * 3 + source[i * 4 + 1] * 6 + source[i * 4 + 2]) / 10;
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      let r = 0, g = 0, b = 0, count = 0, edge = 0;
      // Average similar nearby tones without blurring across outlines.
      for (let v = Math.max(0, y - 2); v <= Math.min(height - 1, y + 2); v++) {
        for (let u = Math.max(0, x - 2); u <= Math.min(width - 1, x + 2); u++) {
          const j = v * width + u;
          const delta = light[j] - light[i];
          if (Math.abs(v - y) + Math.abs(u - x) === 1) edge = Math.max(edge, delta);
          if (Math.abs(delta) > 32) continue;
          r += source[4 * j];
          g += source[4 * j + 1];
          b += source[4 * j + 2];
          count++;
        }
      }
      const value = (3 * r + 6 * g + b) / (10 * count);
      const band = Math.round(value / 28) * 28;
      const ink = Math.min(26, Math.max(0, edge - 38) * 0.28);
      const grain = ((i * 137 + y * 71) % 11 - 5) * 0.6;
      const tone = band * 0.72 + value * 0.28 - ink + grain;
      const t = tone / 255;
      pixels[4 * i] = 24 + 228 * t + (r / count - value) * 0.64;
      pixels[4 * i + 1] = 46 + 194 * t + (g / count - value) * 0.64;
      pixels[4 * i + 2] = 46 + 163 * t + (b / count - value) * 0.62;
    }
  }
}

export async function stylize(data: string): Promise<string> {
  const image = new Image();
  image.src = data;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d');
  if (!context) return data;
  context.drawImage(image, 0, 0);
  const frame = context.getImageData(0, 0, canvas.width, canvas.height);
  illustrate(frame.data, frame.width);
  context.putImageData(frame, 0, 0);
  return canvas.toDataURL();
}
