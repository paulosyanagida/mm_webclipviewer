/**
 * UI-4: client-side detection of whether a font family is actually installed on this
 * device, and the CSS value builder for the custom reading font.
 *
 * Why not `document.fonts.check()` alone: per the CSS Font Loading spec, `check()`
 * returns `true` even for entirely made-up family names (they simply fall back through
 * font matching), so it can never prove a font is MISSING. The reliable signal is a
 * width comparison: render a representative string with `"<name>", monospace` and with
 * `monospace` alone — if the widths differ for at least one of the three generic
 * references (monospace / sans-serif / serif), the named font genuinely resolved.
 */

const PROBE_STRING = 'mmmmllllwwwwあいうえお日本語テスト';
const GENERIC_REFERENCES = ['monospace', 'sans-serif', 'serif'] as const;

export interface ReadingFontDetectionContext {
  /** Already-loaded OS font family list (Desktop IPC / queryLocalFonts). Wins first. */
  readonly systemFonts?: readonly string[] | null;
}

let probeContext: CanvasRenderingContext2D | null | undefined;

function getProbeContext(): CanvasRenderingContext2D | null {
  if (probeContext !== undefined) return probeContext;
  try {
    probeContext = document.createElement('canvas').getContext('2d');
  } catch {
    probeContext = null;
  }
  return probeContext;
}

function measureWidth(ctx: CanvasRenderingContext2D, fontFamily: string): number {
  ctx.font = `16px ${fontFamily}`;
  return ctx.measureText(PROBE_STRING).width;
}

/**
 * Determines whether `name` is usable as a font family on this device.
 *
 * Resolution order:
 * 1. A loaded system-font list — case-insensitive exact match (ground truth from the OS).
 * 2. `document.fonts.check()` returning `false` — a strong negative signal.
 * 3. Canvas width comparison against all three generic references — identical widths
 *    across every reference means the name fell through font matching (not installed).
 * 4. Canvas-less environments (jsdom): fall back to the `document.fonts.check` verdict
 *    (mocked in tests); if nothing can decide, the safe answer is `false`.
 */
export function isReadingFontInstalled(
  rawName: string,
  context: ReadingFontDetectionContext = {},
): boolean {
  const name = rawName.trim();
  if (!name) return false;

  if (context.systemFonts) {
    const lowered = name.toLowerCase();
    return context.systemFonts.some((f) => f.trim().toLowerCase() === lowered);
  }

  const fontsApi =
    typeof document !== 'undefined'
      ? (document as Document & { fonts?: { check?: (font: string) => boolean } }).fonts
      : undefined;
  const checkResult = fontsApi?.check?.(`16px "${name}"`);
  if (checkResult === false) return false;

  const ctx = typeof document !== 'undefined' ? getProbeContext() : null;
  if (ctx) {
    return GENERIC_REFERENCES.some(
      (ref) => measureWidth(ctx, `"${name}", ${ref}`) !== measureWidth(ctx, ref),
    );
  }

  // Canvas-less fallback: trust the Font Loading API verdict when it exists.
  if (typeof checkResult === 'boolean') return checkResult;
  return false;
}

/**
 * Quotes the family name for safe use inside the `--reading-font-custom` custom
 * property. The name is already sanitized at persistence time (no quotes, backslashes,
 * or CSS structure characters can survive), so plain double-quoting is airtight.
 */
export function buildReadingFontCssValue(name: string): string {
  return `"${name.trim()}"`;
}
