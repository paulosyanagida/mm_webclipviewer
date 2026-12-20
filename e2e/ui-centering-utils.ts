import { execFileSync } from 'node:child_process';
import type { Locator, Page } from '@playwright/test';
import { PNG } from 'pngjs';

export interface CssBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface InkTarget {
  name: string;
  frame: Locator;
  sample?: Locator;
  leftInset?: number;
  rightInset?: number;
}

export interface InkRegion {
  name: string;
  frame: CssBox;
  sample?: CssBox;
  leftInset?: number;
  rightInset?: number;
}

export interface InkMeasurement {
  name: string;
  offset: number;
  inkHeight: number;
  firstRow: number;
  lastRow: number;
  frameHeight: number;
}

export interface GeometryMeasurement {
  name: string;
  frame: CssBox;
  sample: CssBox;
  centerOffset: number;
  insetTop: number;
  insetRight: number;
  insetBottom: number;
  insetLeft: number;
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;

export function measureBoxGeometry(
  name: string,
  frame: CssBox,
  sample: CssBox,
): GeometryMeasurement {
  return {
    name,
    frame,
    sample,
    centerOffset: round3(sample.y + sample.height / 2 - (frame.y + frame.height / 2)),
    insetTop: round3(sample.y - frame.y),
    insetRight: round3(frame.x + frame.width - (sample.x + sample.width)),
    insetBottom: round3(frame.y + frame.height - (sample.y + sample.height)),
    insetLeft: round3(sample.x - frame.x),
  };
}

export async function measurePageGeometry(targets: InkTarget[]): Promise<GeometryMeasurement[]> {
  const measurements: GeometryMeasurement[] = [];
  for (const target of targets) {
    const frame = await target.frame.boundingBox();
    if (!frame) throw new Error(`${target.name}: frame is not visible`);
    const sampleLocator = target.sample ?? target.frame;
    const sample = await sampleLocator.boundingBox();
    if (!sample) throw new Error(`${target.name}: sample is not visible`);
    measurements.push(measureBoxGeometry(target.name, frame, sample));
  }
  return measurements;
}

const luminance = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;

export interface InkRasterMeasurement extends InkMeasurement {
  inkPixels: number;
  rowInk: number[];
  rowStart: number;
}

export function measureInkRasterInPng(
  png: PNG,
  region: InkRegion,
  scale: number,
): InkRasterMeasurement {
  const sample = region.sample ?? region.frame;
  const leftInset = region.leftInset ?? 0;
  const rightInset = region.rightInset ?? 0;
  const x0 = Math.max(0, Math.round((sample.x + leftInset) * scale));
  const x1 = Math.min(png.width, Math.round((sample.x + sample.width - rightInset) * scale));
  const y0 = Math.max(0, Math.round(region.frame.y * scale));
  const y1 = Math.min(png.height, Math.round((region.frame.y + region.frame.height) * scale));

  if (x1 <= x0 || y1 <= y0) {
    throw new Error(`${region.name}: empty measurement region (${x0},${y0})-(${x1},${y1})`);
  }

  let firstRow = -1;
  let lastRow = -1;
  let inkPixels = 0;
  const rowInk = Array.from({ length: y1 - y0 }, () => 0);
  for (let y = y0; y < y1; y += 1) {
    let rowInkPixels = 0;
    for (let x = x0; x < x1; x += 1) {
      const idx = (png.width * y + x) << 2;
      const lum = luminance(png.data[idx] ?? 0, png.data[idx + 1] ?? 0, png.data[idx + 2] ?? 0);
      if (lum >= 64) rowInkPixels += 1;
    }
    rowInk[y - y0] = rowInkPixels;
    inkPixels += rowInkPixels;
    if (rowInkPixels > 0) {
      if (firstRow < 0) firstRow = y;
      lastRow = y;
    }
  }

  const hasInk = firstRow >= 0 && lastRow >= 0;
  const inkCenterCss = hasInk ? (firstRow + lastRow + 1) / (2 * scale) : 0;
  const frameCenterCss = region.frame.y + region.frame.height / 2;

  return {
    name: region.name,
    offset: hasInk ? Math.round((inkCenterCss - frameCenterCss) * 1000) / 1000 : 0,
    inkHeight: hasInk ? Math.round(((lastRow - firstRow + 1) / scale) * 1000) / 1000 : 0,
    firstRow,
    lastRow,
    frameHeight: region.frame.height,
    inkPixels,
    rowInk,
    rowStart: y0,
  };
}

export interface InkClippingComparison {
  name: string;
  targetInkHeight: number;
  referenceInkHeight: number;
  targetInkPixels: number;
  referenceInkPixels: number;
  alignedInkPixels: number;
  alignmentShiftRows: number;
  referenceCoverage: number;
  targetCoverage: number;
  heightDeficit: number;
  problems: string[];
}

function alignRowProfiles(targetRows: number[], referenceRows: number[]) {
  const shiftLimit = Math.max(targetRows.length, referenceRows.length) + 4;
  let bestShift = 0;
  let bestScore = -1;
  for (let shift = -shiftLimit; shift <= shiftLimit; shift += 1) {
    let score = 0;
    for (let targetRow = 0; targetRow < targetRows.length; targetRow += 1) {
      const referenceRow = targetRow + shift;
      if (referenceRow < 0 || referenceRow >= referenceRows.length) continue;
      score += Math.min(targetRows[targetRow] ?? 0, referenceRows[referenceRow] ?? 0);
    }
    if (score > bestScore) {
      bestScore = score;
      bestShift = shift;
    }
  }
  return { shift: bestShift, score: Math.max(0, bestScore) };
}

export function compareInkRasterForClipping(
  name: string,
  target: InkRasterMeasurement,
  reference: InkRasterMeasurement,
): InkClippingComparison {
  const alignment = alignRowProfiles(target.rowInk, reference.rowInk);
  const referenceCoverageRaw = reference.inkPixels > 0 ? alignment.score / reference.inkPixels : 0;
  const targetCoverageRaw = target.inkPixels > 0 ? alignment.score / target.inkPixels : 0;
  const heightDeficitRaw = reference.inkHeight - target.inkHeight;
  const problems: string[] = [];

  if (reference.inkPixels === 0) {
    problems.push(`${name}: unclipped reference has no visible ink`);
  } else if (target.inkPixels === 0) {
    problems.push(`${name}: no visible ink (reference has ${reference.inkPixels}px)`);
  } else {
    const strongCoverageLoss = referenceCoverageRaw < 0.9;
    const heightLossWithCoverageLoss = heightDeficitRaw > 0.5 && referenceCoverageRaw < 0.98;
    if (strongCoverageLoss || heightLossWithCoverageLoss) {
      problems.push(
        `${name}: visible ink covers ${(referenceCoverageRaw * 100).toFixed(1)}% of the unclipped reference (height ${target.inkHeight}px / ${reference.inkHeight}px)`,
      );
    }
  }

  return {
    name,
    targetInkHeight: target.inkHeight,
    referenceInkHeight: reference.inkHeight,
    targetInkPixels: target.inkPixels,
    referenceInkPixels: reference.inkPixels,
    alignedInkPixels: alignment.score,
    alignmentShiftRows: alignment.shift,
    referenceCoverage: round3(referenceCoverageRaw),
    targetCoverage: round3(targetCoverageRaw),
    heightDeficit: round3(heightDeficitRaw),
    problems,
  };
}

export async function measurePageInkRaster(
  page: Page,
  targets: InkTarget[],
): Promise<InkRasterMeasurement[]> {
  const regions: InkRegion[] = [];
  for (const target of targets) {
    const frame = await target.frame.boundingBox();
    if (!frame) throw new Error(`${target.name}: frame is not visible`);
    const sample = target.sample ? await target.sample.boundingBox() : null;
    if (target.sample && !sample) throw new Error(`${target.name}: sample is not visible`);
    regions.push({
      name: target.name,
      frame,
      ...(sample ? { sample } : {}),
      ...(target.leftInset !== undefined ? { leftInset: target.leftInset } : {}),
      ...(target.rightInset !== undefined ? { rightInset: target.rightInset } : {}),
    });
  }

  const scale = await page.evaluate(() => window.devicePixelRatio);
  const png = PNG.sync.read(await page.screenshot({ caret: 'hide' }));
  return regions.map((region) => measureInkRasterInPng(png, region, scale));
}

export interface PngDiffResult {
  width: number;
  height: number;
  differentPixels: number;
  maxChannelDelta: number;
}

export function diffPngBuffers(before: Buffer, after: Buffer, tolerance = 0): PngDiffResult {
  const a = PNG.sync.read(before);
  const b = PNG.sync.read(after);
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`screenshot size mismatch: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  }

  let differentPixels = 0;
  let maxChannelDelta = 0;
  for (let idx = 0; idx < a.data.length; idx += 4) {
    const delta = Math.max(
      Math.abs((a.data[idx] ?? 0) - (b.data[idx] ?? 0)),
      Math.abs((a.data[idx + 1] ?? 0) - (b.data[idx + 1] ?? 0)),
      Math.abs((a.data[idx + 2] ?? 0) - (b.data[idx + 2] ?? 0)),
      Math.abs((a.data[idx + 3] ?? 0) - (b.data[idx + 3] ?? 0)),
    );
    if (delta > maxChannelDelta) maxChannelDelta = delta;
    if (delta > tolerance) differentPixels += 1;
  }
  return { width: a.width, height: a.height, differentPixels, maxChannelDelta };
}

export interface FontResolution {
  requested: string;
  exact: boolean;
  resolved: string[];
  error?: string;
}

export function resolveFontFamily(requested: string): FontResolution {
  try {
    const stdout = execFileSync('fc-match', ['-f', '%{family}', requested], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const resolved = stdout
      .split(',')
      .map((family) => family.trim())
      .filter(Boolean);
    return { requested, exact: resolved.includes(requested), resolved };
  } catch (error) {
    return { requested, exact: false, resolved: [], error: String(error) };
  }
}
