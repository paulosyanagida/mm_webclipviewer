/**
 * REQ-DOC-03d / REQ-INSP-02 — EPUB package parsing contract.
 * Red phase: src/core/epub/epubParser.ts does not exist yet.
 */
import { describe, expect, it } from 'vitest';
import { parseEpubPackage } from '../src/core/epub/epubParser';
import { openZipArchive } from '../src/core/epub/zipReader';
import { generateCorruptEpub, generateEpubFixture } from './helpers/epubFixture';

async function parse(bytes: Uint8Array) {
  const zip = await openZipArchive(bytes);
  expect(zip.ok).toBe(true);
  if (!zip.ok) return null;
  return parseEpubPackage(zip.archive);
}

describe('epubParser — EPUB 3 navigation document', () => {
  it('parses spine chapters in order with resolved archive paths', async () => {
    const pkg = await parse(await generateEpubFixture({ chapters: 4 }));
    expect(pkg).not.toBeNull();
    if (!pkg) return;
    expect(pkg.chapters.length).toBe(4);
    expect(pkg.chapters.map((c) => c.href)).toEqual([
      'OEBPS/ch1.xhtml',
      'OEBPS/ch2.xhtml',
      'OEBPS/ch3.xhtml',
      'OEBPS/ch4.xhtml',
    ]);
    expect(pkg.chapters[0]?.index).toBe(0);
    expect(pkg.chapters[3]?.index).toBe(3);
    expect(pkg.title).toBe('Fixture EPUB Title');
  });

  it('parses the 3-level nav toc with chapterIndex and fragments', async () => {
    const pkg = await parse(await generateEpubFixture({ chapters: 4 }));
    expect(pkg?.toc.length).toBeGreaterThanOrEqual(3);
    if (!pkg) return;
    const root = pkg.toc[0];
    expect(root?.label).toBe('Chapter 1 Heading');
    expect(root?.level).toBe(1);
    expect(root?.chapterIndex).toBe(0);
    expect(root?.fragment).toBeNull();
    const level2 = root?.children[0];
    expect(level2?.label).toBe('Section 1.1');
    expect(level2?.level).toBe(2);
    expect(level2?.chapterIndex).toBe(0);
    expect(level2?.fragment).toBe('ch1-sec');
    const level3 = level2?.children[0];
    expect(level3?.label).toBe('Deep Section 2.1');
    expect(level3?.level).toBe(3);
    // Deep link targets chapter 2 — the node must carry the TARGET chapter, not its parent.
    expect(level3?.chapterIndex).toBe(1);
    expect(level3?.fragment).toBe('ch2-sec');
    // Nav nesting deeper than 3 levels is clamped away — children arrays end at level 3.
    expect(level3?.children.length).toBe(0);
  });
});

describe('epubParser — EPUB 2 NCX and fallbacks', () => {
  it('parses toc.ncx navMap when nav.xhtml is absent', async () => {
    const pkg = await parse(await generateEpubFixture({ chapters: 3, epub3Nav: false }));
    expect(pkg).not.toBeNull();
    if (!pkg) return;
    expect(pkg.toc.length).toBe(3);
    expect(pkg.toc[0]?.label).toContain('Chapter 1');
    expect(pkg.toc[0]?.chapterIndex).toBe(0);
    expect(pkg.toc[0]?.fragment).toBe('ch1-sec');
    expect(pkg.toc[1]?.chapterIndex).toBe(1);
  });

  it('falls back to spine chapter titles when neither nav nor ncx exists', async () => {
    const pkg = await parse(await generateEpubFixture({ chapters: 3, noToc: true }));
    expect(pkg).not.toBeNull();
    if (!pkg) return;
    expect(pkg.toc.length).toBe(3);
    expect(pkg.toc.every((n) => n.level === 1 && n.fragment === null)).toBe(true);
    expect(pkg.toc.map((n) => n.chapterIndex)).toEqual([0, 1, 2]);
    expect(pkg.toc[0]?.label.length).toBeGreaterThan(0);
  });

  it('returns null for corrupt or non-epub archives without throwing', async () => {
    const corrupt = await openZipArchive(generateCorruptEpub());
    expect(corrupt.ok).toBe(false);
    // A zip without container.xml parses to null, not an exception.
    const { buildZip } = await import('./helpers/epubFixture');
    const zip = await openZipArchive(
      await buildZip([{ name: 'random.txt', data: new TextEncoder().encode('x') }]),
    );
    expect(zip.ok).toBe(true);
    if (!zip.ok) return;
    expect(await parseEpubPackage(zip.archive)).toBeNull();
  });
});
