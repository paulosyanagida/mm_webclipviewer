/**
 * Pure EPUB archive-path helpers and package types (platform-agnostic).
 *
 * Everything here is string/structure logic only — no DOM, no parser, no globals —
 * so `src/core/epub/` stays importable in plain Node per the dual-runtime rule.
 * The DOM-dependent package parser that consumes these lives in `src/ui/epub/`.
 */

export interface EpubTocNode {
  readonly label: string;
  /** Spine index of the chapter this node points at. */
  readonly chapterIndex: number;
  /** Fragment within the chapter document, without the leading '#'. */
  readonly fragment: string | null;
  readonly level: 1 | 2 | 3;
  readonly children: readonly EpubTocNode[];
}

export interface EpubChapter {
  readonly index: number;
  /** Resolved path inside the archive, e.g. `OEBPS/ch1.xhtml`. */
  readonly href: string;
  readonly title: string;
}

export interface EpubPackage {
  readonly title: string;
  readonly chapters: readonly EpubChapter[];
  readonly toc: readonly EpubTocNode[];
}

/** Resolves a relative reference against an archive-internal base directory. */
export function resolveArchivePath(baseDir: string, href: string): string {
  const joined = baseDir ? `${baseDir}/${href}` : href;
  const parts = joined.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      // Clamping at the archive root — a reference escaping the package is simply
      // unresolvable and never matches a chapter.
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join('/');
}

export function splitFragment(ref: string): { path: string; fragment: string | null } {
  const idx = ref.indexOf('#');
  if (idx < 0) return { path: ref, fragment: null };
  return { path: ref.slice(0, idx), fragment: ref.slice(idx + 1) || null };
}

export function decodePathComponent(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}
