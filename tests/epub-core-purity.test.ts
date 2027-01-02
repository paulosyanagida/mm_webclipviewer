/**
 * dual-runtime rule #1 — `src/core/epub/` must stay 100% platform-agnostic.
 *
 * DOM-dependent EPUB modules live in `src/ui/epub/`; the core directory may only
 * contain pure logic (zipReader, the CFI string codec, archive-path helpers). This
 * test scans the actual sources for forbidden DOM globals so a future regression
 * fails mechanically rather than by inspection.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const CORE_EPUB_DIR = join(__dirname, '..', 'src', 'core', 'epub');

// Bare DOM globals that must never appear as free references in core sources.
// `Node`/`Text`/`Element` are matched as standalone identifiers (word boundary,
// not part of a type name like `EpubTocNode` or a comment word).
const FORBIDDEN_PATTERNS: readonly { label: string; pattern: RegExp }[] = [
  { label: 'DOMParser', pattern: /\bDOMParser\b/ },
  { label: 'DOMPurify', pattern: /\bDOMPurify\b|from 'dompurify'/ },
  { label: 'window', pattern: /\bwindow\b/ },
  { label: 'document', pattern: /\bdocument\b/ },
  { label: 'Node (DOM)', pattern: /[^.\w]Node(?:\.|\b(?!\w))/ },
  { label: 'Text (DOM)', pattern: /[^.\w]Text\b(?!\w)(?!Decoder|Encoder)/ },
  { label: 'Element (DOM)', pattern: /[^.\w]Element\b/ },
  { label: 'URL.createObjectURL', pattern: /createObjectURL/ },
];

describe('core/epub purity (dual-runtime rule #1)', () => {
  it('contains only the pure modules', () => {
    const files = readdirSync(CORE_EPUB_DIR).filter((f) => f.endsWith('.ts'));
    expect(files.sort()).toEqual(['epubCfi.ts', 'epubPath.ts', 'zipReader.ts']);
  });

  it('no core/epub source references DOM globals', () => {
    const files = readdirSync(CORE_EPUB_DIR).filter((f) => f.endsWith('.ts'));
    const offenders: string[] = [];
    for (const file of files) {
      const src = readFileSync(join(CORE_EPUB_DIR, file), 'utf-8');
      // Strip comments and strings so prose mentioning the globals cannot false-positive.
      const stripped = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '')
        .replace(/'(?:[^'\\]|\\.)*'/g, "''")
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        .replace(/`(?:[^`\\]|\\.)*`/g, '``');
      for (const { label, pattern } of FORBIDDEN_PATTERNS) {
        if (pattern.test(stripped)) offenders.push(`${file}: ${label}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
