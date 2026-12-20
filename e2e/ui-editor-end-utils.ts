import type { PNG } from 'pngjs';

export const TERMINAL_GLYPH_COVERAGE_MIN = 0.98;
const INK_LUMINANCE_THRESHOLD = 100;
const TERMINAL_SEARCH_WIDTH_CSS_PX = 48;
const CARET_MIN_RUN_CSS_PX = 8;
const CARET_MIN_DIFF_PIXELS_PER_SCALE = 10;
const CARET_END_DISTANCE_TOLERANCE_CSS_PX = 1.5;

const luminance = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;

function pixelOffset(png: PNG, x: number, y: number) {
  return (png.width * y + x) << 2;
}

function pixelLuminance(png: PNG, x: number, y: number) {
  const idx = pixelOffset(png, x, y);
  return luminance(png.data[idx] ?? 0, png.data[idx + 1] ?? 0, png.data[idx + 2] ?? 0);
}

function isInkPixel(png: PNG, x: number, y: number) {
  return pixelLuminance(png, x, y) >= INK_LUMINANCE_THRESHOLD;
}

function maxChannelDelta(a: PNG, b: PNG, x: number, y: number) {
  const aIdx = pixelOffset(a, x, y);
  const bIdx = pixelOffset(b, x, y);
  return Math.max(
    Math.abs((a.data[aIdx] ?? 0) - (b.data[bIdx] ?? 0)),
    Math.abs((a.data[aIdx + 1] ?? 0) - (b.data[bIdx + 1] ?? 0)),
    Math.abs((a.data[aIdx + 2] ?? 0) - (b.data[bIdx + 2] ?? 0)),
    Math.abs((a.data[aIdx + 3] ?? 0) - (b.data[bIdx + 3] ?? 0)),
  );
}

function assertSameSize(a: PNG, b: PNG, label: string) {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(
      `${label}: screenshot size mismatch ${a.width}x${a.height} vs ${b.width}x${b.height}`,
    );
  }
}

export interface TerminalGlyphTemplate {
  width: number;
  height: number;
  pixelCount: number;
  diffPixelCount: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
  points: Array<{ dx: number; dy: number }>;
}

export function extractTerminalGlyphTemplate(
  referenceFull: PNG,
  referenceWithoutLast: PNG,
  scale: number,
): TerminalGlyphTemplate {
  assertSameSize(referenceFull, referenceWithoutLast, 'terminal glyph reference');

  const verticalInset = Math.max(1, Math.ceil(scale));
  if (referenceFull.height <= verticalInset * 2) {
    throw new Error(
      `terminal glyph reference: height ${referenceFull.height}px is too small for vertical inset ${verticalInset}px`,
    );
  }

  const diffColumns = Array.from({ length: referenceFull.width }, () => 0);
  let diffPixelCount = 0;
  for (let y = verticalInset; y < referenceFull.height - verticalInset; y += 1) {
    for (let x = 0; x < referenceFull.width; x += 1) {
      if (maxChannelDelta(referenceFull, referenceWithoutLast, x, y) > 0) {
        diffColumns[x] = (diffColumns[x] ?? 0) + 1;
        diffPixelCount += 1;
      }
    }
  }

  let right = -1;
  for (let x = referenceFull.width - 1; x >= 0; x -= 1) {
    if ((diffColumns[x] ?? 0) > 0) {
      right = x;
      break;
    }
  }
  if (right < 0) {
    throw new Error('terminal glyph reference: removing the final character produced no pixels');
  }

  let left = right;
  let emptyColumns = 0;
  for (let x = right - 1; x >= 0; x -= 1) {
    if ((diffColumns[x] ?? 0) > 0) {
      left = x;
      emptyColumns = 0;
    } else {
      emptyColumns += 1;
      if (emptyColumns > 1) break;
    }
  }

  let top = -1;
  let bottom = -1;
  for (let y = verticalInset; y < referenceFull.height - verticalInset; y += 1) {
    let rowHasDiff = false;
    for (let x = left; x <= right; x += 1) {
      if (maxChannelDelta(referenceFull, referenceWithoutLast, x, y) > 0) {
        rowHasDiff = true;
        break;
      }
    }
    if (rowHasDiff) {
      if (top < 0) top = y;
      bottom = y;
    }
  }
  if (top < 0 || bottom < 0) {
    throw new Error('terminal glyph reference: final-character diff has no vertical extent');
  }

  const width = right - left + 1;
  const height = bottom - top + 1;
  const points: Array<{ dx: number; dy: number }> = [];
  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      if (isInkPixel(referenceFull, x, y)) points.push({ dx: x - left, dy: y - top });
    }
  }
  if (points.length < 4) {
    throw new Error(
      `terminal glyph reference: final-character ink is too small (${points.length}px)`,
    );
  }

  return {
    width,
    height,
    pixelCount: points.length,
    diffPixelCount,
    bbox: { x0: left, y0: top, x1: right + 1, y1: bottom + 1 },
    points,
  };
}

export interface TerminalGlyphMatch {
  coverage: number;
  intersectionPixels: number;
  referencePixels: number;
  missingPixels: number;
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
}

export function findTerminalGlyphMatch(
  actual: PNG,
  template: TerminalGlyphTemplate,
  scale: number,
): TerminalGlyphMatch {
  if (actual.width < template.width || actual.height < template.height) {
    throw new Error(
      `terminal glyph match: actual input ${actual.width}x${actual.height} is smaller than template ${template.width}x${template.height}`,
    );
  }

  const searchX0 = Math.max(
    0,
    actual.width - Math.round(TERMINAL_SEARCH_WIDTH_CSS_PX * scale) - template.width,
  );
  let best: TerminalGlyphMatch | null = null;
  for (let y = 0; y <= actual.height - template.height; y += 1) {
    for (let x = searchX0; x <= actual.width - template.width; x += 1) {
      let intersectionPixels = 0;
      for (const point of template.points) {
        if (isInkPixel(actual, x + point.dx, y + point.dy)) intersectionPixels += 1;
      }
      const coverage = intersectionPixels / template.pixelCount;
      if (!best || coverage > best.coverage) {
        best = {
          coverage,
          intersectionPixels,
          referencePixels: template.pixelCount,
          missingPixels: template.pixelCount - intersectionPixels,
          x,
          y,
          width: template.width,
          height: template.height,
          right: x + template.width,
        };
      }
    }
  }

  if (!best) throw new Error('terminal glyph match: empty terminal search region');
  return best;
}

export interface CaretFrameAnalysis {
  label: string;
  diffPixels: number;
  maxRunPixels: number;
  column: number | null;
  columns: number[];
}

export interface CaretAnalysis {
  visible: boolean;
  nearTerminalGlyph: boolean;
  leadingDistanceToGlyphRightCssPx: number | null;
  trailingDistanceToGlyphRightCssPx: number | null;
  caretColumnSpan: { left: number; rightExclusive: number } | null;
  bestFrame: CaretFrameAnalysis | null;
  frames: CaretFrameAnalysis[];
}

export function analyzeCaretFrames(
  hideCaret: PNG,
  frames: Array<{ label: string; png: PNG }>,
  scale: number,
  glyphRight: number,
): CaretAnalysis {
  const frameAnalyses: CaretFrameAnalysis[] = [];
  const minRunPixels = Math.max(1, Math.round(CARET_MIN_RUN_CSS_PX * scale));
  const minDiffPixels = Math.max(1, Math.round(CARET_MIN_DIFF_PIXELS_PER_SCALE * scale));

  for (const frame of frames) {
    assertSameSize(hideCaret, frame.png, `caret frame ${frame.label}`);
    const rowsByColumn: Uint8Array[] = Array.from(
      { length: hideCaret.width },
      () => new Uint8Array(hideCaret.height),
    );
    let diffPixels = 0;
    for (let y = 0; y < hideCaret.height; y += 1) {
      for (let x = 0; x < hideCaret.width; x += 1) {
        if (maxChannelDelta(hideCaret, frame.png, x, y) > 0) {
          diffPixels += 1;
          const columnRows = rowsByColumn[x];
          if (columnRows) columnRows[y] = 1;
        }
      }
    }

    let bestColumn: number | null = null;
    let maxRunPixels = 0;
    const qualifiedColumns: number[] = [];
    for (let x = 0; x < hideCaret.width; x += 1) {
      let run = 0;
      let columnMaxRun = 0;
      const rows = rowsByColumn[x];
      if (!rows) continue;
      for (let y = 0; y < hideCaret.height; y += 1) {
        if (rows[y] === 1) {
          run += 1;
          if (run > columnMaxRun) columnMaxRun = run;
        } else {
          run = 0;
        }
      }
      if (columnMaxRun >= minRunPixels) qualifiedColumns.push(x);
      if (columnMaxRun > maxRunPixels) {
        maxRunPixels = columnMaxRun;
        bestColumn = x;
      }
    }

    frameAnalyses.push({
      label: frame.label,
      diffPixels,
      maxRunPixels,
      column: bestColumn,
      columns: qualifiedColumns,
    });
  }

  const visibleFrames = frameAnalyses.filter(
    (frame) =>
      frame.column !== null &&
      frame.maxRunPixels >= minRunPixels &&
      frame.diffPixels >= minDiffPixels,
  );
  const bestFrame =
    visibleFrames.length === 0
      ? null
      : visibleFrames.reduce((best, frame) =>
          frame.maxRunPixels > best.maxRunPixels ||
          (frame.maxRunPixels === best.maxRunPixels && frame.diffPixels > best.diffPixels)
            ? frame
            : best,
        );

  if (!bestFrame || bestFrame.column === null) {
    return {
      visible: false,
      nearTerminalGlyph: false,
      leadingDistanceToGlyphRightCssPx: null,
      trailingDistanceToGlyphRightCssPx: null,
      caretColumnSpan: null,
      bestFrame: null,
      frames: frameAnalyses,
    };
  }

  const nearbyColumns = bestFrame.columns.filter(
    (column) => Math.abs(column - (bestFrame.column ?? column)) <= Math.ceil(scale),
  );
  const caretColumns = nearbyColumns.length > 0 ? nearbyColumns : [bestFrame.column];
  const caretLeft = Math.min(...caretColumns);
  const caretRightExclusive = Math.max(...caretColumns) + 1;
  const leadingDistanceToGlyphRightCssPx = (caretLeft - glyphRight) / scale;
  const trailingDistanceToGlyphRightCssPx = (caretRightExclusive - glyphRight) / scale;
  const nearTerminalGlyph =
    trailingDistanceToGlyphRightCssPx >= -CARET_END_DISTANCE_TOLERANCE_CSS_PX &&
    leadingDistanceToGlyphRightCssPx <= CARET_END_DISTANCE_TOLERANCE_CSS_PX;

  return {
    visible: true,
    nearTerminalGlyph,
    leadingDistanceToGlyphRightCssPx: Math.round(leadingDistanceToGlyphRightCssPx * 1000) / 1000,
    trailingDistanceToGlyphRightCssPx: Math.round(trailingDistanceToGlyphRightCssPx * 1000) / 1000,
    caretColumnSpan: { left: caretLeft, rightExclusive: caretRightExclusive },
    bestFrame,
    frames: frameAnalyses,
  };
}

export interface EditorEndRasterAnalysis {
  template: Omit<TerminalGlyphTemplate, 'points'>;
  glyphMatch: TerminalGlyphMatch;
  glyphCoveragePassed: boolean;
  caret: CaretAnalysis;
  problems: string[];
}

export function analyzeEditorEndRasters(options: {
  actualHideCaret: PNG;
  caretFrames: Array<{ label: string; png: PNG }>;
  referenceFull: PNG;
  referenceWithoutLast: PNG;
  scale: number;
}): EditorEndRasterAnalysis {
  const template = extractTerminalGlyphTemplate(
    options.referenceFull,
    options.referenceWithoutLast,
    options.scale,
  );
  const glyphMatch = findTerminalGlyphMatch(options.actualHideCaret, template, options.scale);
  const caret = analyzeCaretFrames(
    options.actualHideCaret,
    options.caretFrames,
    options.scale,
    glyphMatch.right,
  );

  const glyphCoveragePassed = glyphMatch.coverage >= TERMINAL_GLYPH_COVERAGE_MIN;
  const problems: string[] = [];
  if (!glyphCoveragePassed) {
    problems.push(
      `terminal glyph ink covers ${(glyphMatch.coverage * 100).toFixed(1)}% of the uncropped reference (${glyphMatch.intersectionPixels}/${glyphMatch.referencePixels}px)`,
    );
  }
  if (!caret.visible) {
    problems.push('caret was not visible in any sampled blink phase');
  } else if (!caret.nearTerminalGlyph) {
    problems.push(
      `caret span ${caret.caretColumnSpan?.left}/${caret.caretColumnSpan?.rightExclusive} is ${caret.leadingDistanceToGlyphRightCssPx}/${caret.trailingDistanceToGlyphRightCssPx}px from the terminal glyph right edge`,
    );
  }

  const { points: _points, ...templateWithoutPoints } = template;
  return {
    template: templateWithoutPoints,
    glyphMatch,
    glyphCoveragePassed,
    caret,
    problems,
  };
}
