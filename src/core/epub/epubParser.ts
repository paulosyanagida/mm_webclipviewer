/**
 * EPUB package parser (REQ-DOC-03d / REQ-INSP-02).
 *
 * Resolves `META-INF/container.xml` → OPF → spine-ordered chapter list and a
 * normalized max-3-level TOC: EPUB 3 `nav.xhtml` (`epub:type="toc"`) wins, EPUB 2
 * `toc.ncx` is the fallback, and spine titles are the last resort. Everything is
 * fail-closed — corrupt or non-EPUB archives return null rather than throwing so the
 * viewer can degrade to extracted text (REQ-INGEST-03).
 */
import type { ZipArchive } from './zipReader';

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

function parseXml(text: string): Document | null {
  try {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    // DOMParser signals malformed XML with a parsererror element rather than throwing.
    if (doc.querySelector('parsererror')) return null;
    return doc;
  } catch {
    return null;
  }
}

function dirOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx < 0 ? '' : path.slice(0, idx);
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

function splitFragment(ref: string): { path: string; fragment: string | null } {
  const idx = ref.indexOf('#');
  if (idx < 0) return { path: ref, fragment: null };
  return { path: ref.slice(0, idx), fragment: ref.slice(idx + 1) || null };
}

function decodePathComponent(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function findTocNavElement(doc: Document): Element | null {
  // EPUB 3 nav documents mark the toc nav with epub:type="toc". The epub namespace
  // attribute shows up as `epub:type` in XML parsing — match leniently because some
  // real-world books misplace it.
  for (const nav of Array.from(doc.getElementsByTagName('nav'))) {
    const type = nav.getAttribute('epub:type') ?? nav.getAttributeNS?.('http://www.idpf.org/2007/ops', 'type');
    if (type && type.split(/\s+/).includes('toc')) return nav;
  }
  // Single-nav documents are the toc by construction.
  const navs = doc.getElementsByTagName('nav');
  return navs.length === 1 ? (navs.item(0) ?? null) : null;
}

function textOf(el: Element | null): string {
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Recursively walks a nav `<ol>` into toc nodes. Levels deeper than 3 are flattened
 * away — the outline tab contract caps the tree at three levels (REQ-INSP-02).
 */
function walkNavList(
  ol: Element,
  level: 1 | 2 | 3,
  baseDir: string,
  chapterIndexByPath: ReadonlyMap<string, number>,
): EpubTocNode[] {
  const nodes: EpubTocNode[] = [];
  for (const li of Array.from(ol.children).filter((c) => c.tagName.toLowerCase() === 'li')) {
    const anchor = li.querySelector(':scope > a');
    const href = anchor?.getAttribute('href') ?? '';
    const { path, fragment } = splitFragment(href);
    const resolved = decodePathComponent(resolveArchivePath(baseDir, path));
    const chapterIndex = chapterIndexByPath.get(resolved);
    const label = textOf(anchor) || textOf(li.querySelector(':scope > span'));
    if (chapterIndex === undefined || !label) {
      // Unresolvable entries are skipped entirely — a toc pointing nowhere is worse
      // than no entry (fail-closed, matching the viewer's degrade philosophy).
    } else {
      const childOl = Array.from(li.children).find((c) => c.tagName.toLowerCase() === 'ol');
      const children =
        level < 3 && childOl
          ? walkNavList(
              childOl as Element,
              (level + 1) as 1 | 2 | 3,
              baseDir,
              chapterIndexByPath,
            )
          : [];
      nodes.push({ label, chapterIndex, fragment, level, children });
    }
    // Skipped entries can still carry resolvable descendants — lift them one level
    // rather than dropping the information entirely.
    if (chapterIndex === undefined) {
      const childOl = Array.from(li.children).find((c) => c.tagName.toLowerCase() === 'ol');
      if (childOl && level < 3) {
        nodes.push(
          ...walkNavList(childOl as Element, (level + 1) as 1 | 2 | 3, baseDir, chapterIndexByPath),
        );
      }
    }
  }
  return nodes;
}

function parseNcx(
  doc: Document,
  baseDir: string,
  chapterIndexByPath: ReadonlyMap<string, number>,
): EpubTocNode[] {
  const nodes: EpubTocNode[] = [];
  const walkPoints = (parent: Element, level: 1 | 2 | 3): EpubTocNode[] => {
    const out: EpubTocNode[] = [];
    for (const np of Array.from(parent.children).filter((c) => c.tagName === 'navPoint')) {
      const label = textOf(np.querySelector('navLabel > text'));
      const src = np.querySelector('content')?.getAttribute('src') ?? '';
      const { path, fragment } = splitFragment(src);
      const resolved = decodePathComponent(resolveArchivePath(baseDir, path));
      const chapterIndex = chapterIndexByPath.get(resolved);
      if (chapterIndex !== undefined && label) {
        out.push({
          label,
          chapterIndex,
          fragment,
          level,
          children: level < 3 ? walkPoints(np, (level + 1) as 1 | 2 | 3) : [],
        });
      }
    }
    return out;
  };
  const navMap = doc.getElementsByTagName('navMap').item(0);
  if (navMap) nodes.push(...walkPoints(navMap, 1));
  return nodes;
}

/**
 * Parses the OPF package of an open ZIP archive. Null on any structural failure —
 * the caller degrades to extracted text.
 */
export async function parseEpubPackage(archive: ZipArchive): Promise<EpubPackage | null> {
  try {
    const containerText = await archive.readTextFile('META-INF/container.xml');
    if (!containerText) return null;
    const containerDoc = parseXml(containerText);
    if (!containerDoc) return null;
    const rootfile = containerDoc.getElementsByTagName('rootfile').item(0);
    const opfPath = rootfile?.getAttribute('full-path') ?? '';
    if (!opfPath) return null;

    const opfText = await archive.readTextFile(opfPath);
    if (!opfText) return null;
    const opf = parseXml(opfText);
    if (!opf) return null;

    const opfDir = dirOf(opfPath);
    const title =
      textOf(opf.getElementsByTagNameNS('http://purl.org/dc/elements/1.1/', 'title').item(0)) ||
      textOf(opf.getElementsByTagName('dc:title').item(0)) ||
      textOf(opf.getElementsByTagName('title').item(0)) ||
      'EPUB';

    // Manifest: id → { href, properties, mediaType }.
    const manifest = new Map<string, { href: string; properties: string; mediaType: string }>();
    for (const item of Array.from(opf.getElementsByTagName('item'))) {
      const id = item.getAttribute('id');
      const href = item.getAttribute('href');
      if (!id || !href) continue;
      manifest.set(id, {
        href: decodePathComponent(resolveArchivePath(opfDir, href)),
        properties: item.getAttribute('properties') ?? '',
        mediaType: item.getAttribute('media-type') ?? '',
      });
    }

    // Spine order defines the reading order — the chapter list never reorders.
    const spineEl = opf.getElementsByTagName('spine').item(0);
    if (!spineEl) return null;
    const chapters: EpubChapter[] = [];
    for (const ref of Array.from(spineEl.getElementsByTagName('itemref'))) {
      const idref = ref.getAttribute('idref') ?? '';
      const entry = manifest.get(idref);
      if (!entry) continue;
      if (ref.getAttribute('linear') === 'no') continue;
      chapters.push({ index: chapters.length, href: entry.href, title: '' });
    }
    if (chapters.length === 0) return null;

    const chapterIndexByPath = new Map<string, number>();
    for (const ch of chapters) chapterIndexByPath.set(ch.href, ch.index);

    // Chapter titles: prefer nav labels later; read each chapter's <title> once here —
    // cheap, deterministic, and needed for the no-toc fallback anyway.
    const titledChapters: EpubChapter[] = [];
    for (const ch of chapters) {
      let chapterTitle = '';
      const xhtml = await archive.readTextFile(ch.href);
      if (xhtml) {
        const doc = parseXml(xhtml);
        chapterTitle = textOf(doc?.getElementsByTagName('title').item(0));
      }
      titledChapters.push({ ...ch, title: chapterTitle || `Chapter ${ch.index + 1}` });
    }

    // TOC resolution chain: EPUB 3 nav → EPUB 2 ncx → spine titles.
    let toc: EpubTocNode[] = [];
    const navEntry = Array.from(manifest.values()).find((e) =>
      e.properties.split(/\s+/).includes('nav'),
    );
    if (navEntry) {
      const navText = await archive.readTextFile(navEntry.href);
      const navDoc = navText ? parseXml(navText) : null;
      const navEl = navDoc ? findTocNavElement(navDoc) : null;
      const firstOl = navEl?.getElementsByTagName('ol').item(0);
      if (navEl && firstOl) {
        toc = walkNavList(firstOl, 1, dirOf(navEntry.href), chapterIndexByPath);
      }
    }
    if (toc.length === 0) {
      const ncxRef = spineEl.getAttribute('toc');
      const ncxEntry = ncxRef
        ? manifest.get(ncxRef)
        : Array.from(manifest.values()).find((e) => e.mediaType === 'application/x-dtbncx+xml');
      if (ncxEntry) {
        const ncxText = await archive.readTextFile(ncxEntry.href);
        const ncxDoc = ncxText ? parseXml(ncxText) : null;
        if (ncxDoc) toc = parseNcx(ncxDoc, dirOf(ncxEntry.href), chapterIndexByPath);
      }
    }
    if (toc.length === 0) {
      toc = titledChapters.map((ch) => ({
        label: ch.title,
        chapterIndex: ch.index,
        fragment: null,
        level: 1 as const,
        children: [],
      }));
    }

    return { title, chapters: titledChapters, toc };
  } catch {
    return null;
  }
}
