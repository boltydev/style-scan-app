import ImageResizer from '@bam.tech/react-native-image-resizer';
import { FileSystem } from 'react-native-file-access';
import { decode } from 'jpeg-js';
import type { Face, Point } from '@react-native-ml-kit/face-detection';
import type { SkinTone, SkinToneReading } from './types';

// On-device skin tone reading, built from the photo's pixels.
//
// We sample small patches on both cheeks and the forehead (placed using
// ML Kit's landmarks), drop pixels that aren't skin-colored or are in deep
// shadow / specular highlight, and average the rest. The average color is
// converted to CIELAB, which gives us:
//   - ITA° (Individual Typology Angle), a standard dermatology measure of
//     how light or deep skin is, used for the tone category.
//   - Hue angle, used for undertone: yellower skin reads warm, pinker skin
//     reads cool.
//
// Phone cameras auto-adjust white balance and exposure, so this is an
// estimate. The undertone thresholds are starting values, not trained ones.

// Downscale before decoding: decoding a full photo in JS is slow, and a few
// hundred pixels per patch is plenty for an average.
const SAMPLE_SIZE = 320;

// Patch half-size, as a fraction of the distance between the eyes.
const PATCH_RADIUS = 0.15;

// Undertone hue angle thresholds (degrees in CIELAB a*/b* plane). Deeper
// skin has a lower hue angle overall, so its thresholds sit lower; otherwise
// it would read as cool far too often.
const COOL_BELOW = 50;
const WARM_ABOVE = 60;
const DEEP_SHIFT = 5;

type RGB = [number, number, number];

export async function measureSkinTone(
  photoUri: string,
  face: Face,
  imageWidth: number
): Promise<SkinToneReading | null> {
  const centers = patchCenters(face);
  if (!centers) return null;

  const small = await ImageResizer.createResizedImage(
    photoUri,
    SAMPLE_SIZE,
    SAMPLE_SIZE,
    'JPEG',
    95,
    0,
    null,
    false,
    { mode: 'contain', onlyScaleDown: true }
  );

  let pixels: { width: number; height: number; data: Uint8Array };
  try {
    const base64 = await FileSystem.readFile(small.uri, 'base64');
    pixels = decode(base64ToBytes(base64), { useTArray: true, formatAsRGBA: true });
  } finally {
    FileSystem.unlink(small.uri.replace('file://', '')).catch(() => {});
  }

  const scale = pixels.width / imageWidth;
  const radius = Math.max(3, centers.eyeDistance * PATCH_RADIUS * scale);

  const patches = centers.points
    .map((p) => samplePatch(pixels, p.x * scale, p.y * scale, radius))
    .filter((p): p is PatchSample => p !== null);

  const kept = patches.reduce((n, p) => n + p.count, 0);
  if (patches.length < 2 || kept < 40) return null;

  // Average in linear light, weighted by how many pixels each patch kept.
  const linear: RGB = [0, 0, 0];
  for (const p of patches) {
    for (let i = 0; i < 3; i++) linear[i] += p.linear[i] * p.count;
  }
  for (let i = 0; i < 3; i++) linear[i] /= kept;

  const lab = linearToLab(linear);
  const ita = (Math.atan2(lab.l - 50, lab.b) * 180) / Math.PI;
  const hue = (Math.atan2(lab.b, lab.a) * 180) / Math.PI;

  const tone = toneFromIta(ita);
  const shift = tone === 'Deep' ? DEEP_SHIFT : 0;
  const undertone =
    hue < COOL_BELOW - shift ? 'Cool' : hue > WARM_ABOVE - shift ? 'Warm' : 'Neutral';

  // Uneven lighting shows up as cheeks with very different lightness.
  const cheekL = patches.slice(0, 2).map((p) => linearToLab(p.linear).l);
  const lightingGap = cheekL.length === 2 ? Math.abs(cheekL[0] - cheekL[1]) : 0;
  const keptRatio = kept / patches.reduce((n, p) => n + p.total, 0);

  const confidence =
    lightingGap < 6 && keptRatio > 0.55 && patches.length === 3
      ? 'High'
      : lightingGap < 12 && keptRatio > 0.35
        ? 'Medium'
        : 'Low';

  const notes =
    lightingGap >= 12
      ? 'Lighting was uneven across your face, so this reading may be off. Try facing a window or soft light.'
      : `Measured from ${patches.length === 3 ? 'both cheeks and your forehead' : 'your cheeks'}. Camera white balance can shift the result slightly.`;

  return {
    hex: toHex(linear),
    lab: { l: round1(lab.l), a: round1(lab.a), b: round1(lab.b) },
    ita: round1(ita),
    hue: round1(hue),
    tone,
    undertone,
    confidence,
    notes,
  };
}

// ---------------------------------------------------------------------------
// Where to sample
// ---------------------------------------------------------------------------

function patchCenters(face: Face): { points: Point[]; eyeDistance: number } | null {
  const lm = face.landmarks;
  const leftEye = lm?.leftEye?.position;
  const rightEye = lm?.rightEye?.position;
  if (!leftEye || !rightEye) return null;

  const vx = rightEye.x - leftEye.x;
  const vy = rightEye.y - leftEye.y;
  const eyeDistance = Math.hypot(vx, vy);
  if (eyeDistance <= 0) return null;

  // Perpendicular to the eye line, pointing up the face. Which eye ML Kit
  // calls "left" depends on mirroring, so pick the direction with negative y.
  let ux = vy / eyeDistance;
  let uy = -vx / eyeDistance;
  if (uy > 0) {
    ux = -ux;
    uy = -uy;
  }

  const midX = (leftEye.x + rightEye.x) / 2;
  const midY = (leftEye.y + rightEye.y) / 2;
  const forehead = { x: midX + ux * eyeDistance * 0.65, y: midY + uy * eyeDistance * 0.65 };

  const points: Point[] = [];
  if (lm?.leftCheek?.position) points.push(lm.leftCheek.position);
  if (lm?.rightCheek?.position) points.push(lm.rightCheek.position);
  if (points.length < 2) return null;
  points.push(forehead);

  return { points, eyeDistance };
}

// ---------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------

type PatchSample = { linear: RGB; count: number; total: number };

function samplePatch(
  img: { width: number; height: number; data: Uint8Array },
  cx: number,
  cy: number,
  radius: number
): PatchSample | null {
  const x0 = Math.max(0, Math.round(cx - radius));
  const x1 = Math.min(img.width - 1, Math.round(cx + radius));
  const y0 = Math.max(0, Math.round(cy - radius));
  const y1 = Math.min(img.height - 1, Math.round(cy + radius));

  const skin: { rgb: RGB; luma: number }[] = [];
  let total = 0;

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y * img.width + x) * 4;
      const r = img.data[i];
      const g = img.data[i + 1];
      const b = img.data[i + 2];
      total++;

      // Loose YCbCr skin range: rejects hair, eyebrows, glasses, background.
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
      const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
      if (luma < 35 || cb < 77 || cb > 135 || cr < 130 || cr > 180) continue;

      skin.push({ rgb: [r, g, b], luma });
    }
  }

  // Trim the darkest 20% (shadow) and brightest 10% (shine).
  skin.sort((p, q) => p.luma - q.luma);
  const kept = skin.slice(Math.floor(skin.length * 0.2), Math.ceil(skin.length * 0.9));
  if (kept.length < 10) return null;

  const linear: RGB = [0, 0, 0];
  for (const p of kept) {
    for (let i = 0; i < 3; i++) linear[i] += srgbToLinear(p.rgb[i]);
  }
  for (let i = 0; i < 3; i++) linear[i] /= kept.length;

  return { linear, count: kept.length, total };
}

// ---------------------------------------------------------------------------
// Color math
// ---------------------------------------------------------------------------

function toneFromIta(ita: number): SkinTone {
  if (ita > 55) return 'Fair';
  if (ita > 41) return 'Light';
  if (ita > 28) return 'Medium';
  if (ita > 10) return 'Tan';
  return 'Deep';
}

function srgbToLinear(v: number): number {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c: number): number {
  const v = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, v)) * 255);
}

function linearToLab([r, g, b]: RGB): { l: number; a: number; b: number } {
  // Linear sRGB -> XYZ (D65), normalized by the D65 white point.
  const x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;

  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);

  return { l: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

function toHex(linear: RGB): string {
  return '#' + linear.map((c) => linearToSrgb(c).toString(16).padStart(2, '0')).join('').toUpperCase();
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/* eslint-disable no-bitwise */
function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/[^A-Za-z0-9+/]/g, '');
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let buffer = 0;
  let out = 0;
  for (let i = 0; i < clean.length; i++) {
    buffer = (buffer << 6) | B64.indexOf(clean[i]);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[out++] = (buffer >> bits) & 0xff;
    }
  }
  return bytes;
}
/* eslint-enable no-bitwise */

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
