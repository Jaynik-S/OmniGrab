// Quantize light rather than individual RGB channels so skin, sky and foliage
// keep their hue. Shadows lean toward pine, highlights toward warm paper.
export function illustrate(pixels: Uint8ClampedArray, width: number): void {
  if (width <= 0 || pixels.length < 4) return;
  const height = Math.floor(pixels.length / 4 / width);
  if (height <= 0) return;
  const count = width * height;
  const light = new Uint8Array(count);
  for (let i = 0, p = 0; i < count; i++, p += 4) {
    light[i] = (pixels[p] * 3 + pixels[p + 1] * 6 + pixels[p + 2]) / 10;
  }
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      const lum = light[i];
      let edge = 0;
      if (x > 0) {
        const d = light[i - 1] - lum;
        if (d > edge) edge = d;
      }
      if (x + 1 < width) {
        const d = light[i + 1] - lum;
        if (d > edge) edge = d;
      }
      if (y > 0) {
        const d = light[i - width] - lum;
        if (d > edge) edge = d;
      }
      if (y + 1 < height) {
        const d = light[i + width] - lum;
        if (d > edge) edge = d;
      }
      const p = i * 4;
      const r = pixels[p];
      const g = pixels[p + 1];
      const b = pixels[p + 2];
      const value = (3 * r + 6 * g + b) / 10;
      const band = Math.round(value / 28) * 28;
      const ink = Math.min(26, Math.max(0, edge - 38) * 0.28);
      const grain = ((i * 137 + y * 71) % 11 - 5) * 0.6;
      const tone = band * 0.72 + value * 0.28 - ink + grain;
      const t = tone / 255;
      pixels[p] = 24 + 228 * t + (r - value) * 0.64;
      pixels[p + 1] = 46 + 194 * t + (g - value) * 0.64;
      pixels[p + 2] = 46 + 163 * t + (b - value) * 0.62;
    }
  }
}

export function stylizeCanvas(context: CanvasRenderingContext2D, width: number, height: number): void {
  if (width <= 0 || height <= 0) return;
  const frame = context.getImageData(0, 0, width, height);
  illustrate(frame.data, frame.width);
  context.putImageData(frame, 0, 0);
}

export async function stylize(data: string): Promise<string> {
  const image = new Image();
  image.src = data;
  await image.decode();
  if (!image.naturalWidth || !image.naturalHeight) return data;
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) return data;
  context.drawImage(image, 0, 0);
  stylizeCanvas(context, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.85);
}
