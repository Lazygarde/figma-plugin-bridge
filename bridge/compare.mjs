// Pixel comparison of two PNG files (pngjs + pixelmatch). Used by the figma_compare_* tools.
// Compares the overlapping top-left area when sizes differ, and reports both sizes.

import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

const BAND = 16;
const TOP_BANDS = 5;

/** Copy the top-left w x h area of an RGBA buffer. */
function crop(img, w, h) {
  if (img.width === w && img.height === h) return img.data;
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    img.data.copy(out, y * w * 4, y * img.width * 4, y * img.width * 4 + w * 4);
  }
  return out;
}

/**
 * @returns {{width:number, height:number, sizes:{a:{width:number,height:number}, b:{width:number,height:number}},
 *   sizeMismatch:boolean, diffPixels:number, diffPercent:number, diffImage:string,
 *   worstBands:{y0:number, y1:number, percent:number}[]}}
 */
export function compareImages(aPath, bPath, outPath) {
  const a = PNG.sync.read(fs.readFileSync(aPath));
  const b = PNG.sync.read(fs.readFileSync(bPath));
  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  const diff = new PNG({ width, height });

  const diffPixels = pixelmatch(crop(a, width, height), crop(b, width, height), diff.data, width, height, {
    threshold: 0.1,
    diffColor: [255, 0, 0],
    diffColorAlt: [255, 0, 0],
  });

  // Per-row count of changed pixels (changed pixels are painted pure red in the diff image).
  const rowDiff = new Uint32Array(height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (diff.data[i] === 255 && diff.data[i + 1] === 0 && diff.data[i + 2] === 0 && diff.data[i + 3] === 255) rowDiff[y]++;
    }
  }
  const bands = [];
  for (let y0 = 0; y0 < height; y0 += BAND) {
    const y1 = Math.min(y0 + BAND, height);
    let n = 0;
    for (let y = y0; y < y1; y++) n += rowDiff[y];
    if (n > 0) bands.push({ y0, y1, percent: (n / ((y1 - y0) * width)) * 100 });
  }
  bands.sort((p, q) => q.percent - p.percent);

  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, PNG.sync.write(diff));

  const total = width * height;
  return {
    width,
    height,
    sizes: { a: { width: a.width, height: a.height }, b: { width: b.width, height: b.height } },
    sizeMismatch: a.width !== b.width || a.height !== b.height,
    diffPixels,
    diffPercent: total ? (diffPixels / total) * 100 : 0,
    diffImage: path.resolve(outPath),
    worstBands: bands.slice(0, TOP_BANDS),
  };
}
