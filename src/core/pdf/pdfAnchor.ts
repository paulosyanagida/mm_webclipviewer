/**
 * PDF rectangular marker anchor codec (REQ-DOC-03d).
 *
 * Anchors ride the existing `Marker.anchor` string column and companion `_quotation.md`
 * round-trip with zero schema change, in a backward-compatible structured form:
 *   `pdf-rect:p=<1..N>;x=<0..1>;y=<0..1>;w=<0..1>;h=<0..1>`
 * Coordinates are normalized to the page box (0..1, origin top-left) so they survive
 * zoom changes by construction.
 */

export interface PdfRectAnchor {
  /** 1-based page number. */
  readonly page: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

const ANCHOR_PREFIX = 'pdf-rect:';

function formatUnit(value: number): string {
  // Compact but exact round-trip: trim trailing zeros without losing precision.
  return String(Math.round(value * 1_000_000) / 1_000_000);
}

export function encodePdfRectAnchor(rect: PdfRectAnchor): string {
  return (
    `${ANCHOR_PREFIX}p=${rect.page};x=${formatUnit(rect.x)};y=${formatUnit(rect.y)};` +
    `w=${formatUnit(rect.w)};h=${formatUnit(rect.h)}`
  );
}

function parseUnit(raw: string): number | null {
  if (!/^-?\d+(\.\d+)?$/.test(raw)) return null;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * Parses a `pdf-rect:` anchor, enforcing every invariant: integer page >= 1, all unit
 * coordinates inside 0..1, strictly positive extent, and the rect fully inside the page.
 * Returns null for any malformed or out-of-range input — callers treat null as
 * "not a rectangular PDF anchor" and never partially trust the values.
 */
export function parsePdfRectAnchor(anchor: string): PdfRectAnchor | null {
  if (!anchor.startsWith(ANCHOR_PREFIX)) return null;
  const fields = new Map<string, string>();
  for (const part of anchor.slice(ANCHOR_PREFIX.length).split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    const key = part.slice(0, eq);
    if (fields.has(key)) return null;
    fields.set(key, part.slice(eq + 1));
  }
  const pRaw = fields.get('p');
  const xRaw = fields.get('x');
  const yRaw = fields.get('y');
  const wRaw = fields.get('w');
  const hRaw = fields.get('h');
  if (pRaw === undefined || xRaw === undefined || yRaw === undefined) return null;
  if (wRaw === undefined || hRaw === undefined) return null;
  if (!/^\d+$/.test(pRaw)) return null;
  const page = Number.parseInt(pRaw, 10);
  if (!Number.isSafeInteger(page) || page < 1) return null;
  const x = parseUnit(xRaw);
  const y = parseUnit(yRaw);
  const w = parseUnit(wRaw);
  const h = parseUnit(hRaw);
  if (x === null || y === null || w === null || h === null) return null;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  if (w <= 0 || w > 1 || h <= 0 || h > 1) return null;
  if (x + w > 1 + 1e-9 || y + h > 1 + 1e-9) return null;
  return { page, x, y, w, h };
}

/**
 * True when the marker has no usable rectangular anchor for this document: either the
 * anchor is not a `pdf-rect` at all, or it points past the last page (e.g. the PDF was
 * replaced by a shorter revision). Drives the unresolved-anchor banner (REQ-DOC-03d).
 */
export function isPdfRectAnchorUnresolved(anchor: string, numPages: number): boolean {
  const rect = parsePdfRectAnchor(anchor);
  if (!rect) return true;
  return rect.page > numPages;
}

/** Clamps a 1-based page input into `1..totalPages`, truncating fractional input. */
export function clampPageNumber(input: number, totalPages: number): number {
  const total = Math.max(1, Math.floor(totalPages));
  if (!Number.isFinite(input)) return 1;
  const truncated = Math.trunc(input);
  return Math.max(1, Math.min(total, truncated));
}
