/**
 * Chapter content preparation contract — in-archive image resolution to object URLs
 * with deterministic dependency injection, sanitize integration, fail-closed reads.
 * Red phase: src/core/epub/epubContent.ts does not exist yet.
 */
import { describe, expect, it } from 'vitest';
import { prepareChapterHtml } from '../src/ui/epub/epubContent';
import {
  clearEpubDocumentCacheForTests,
  loadEpubDocument,
} from '../src/ui/epub/epubDocumentCache';
import { openZipArchive } from '../src/core/epub/zipReader';
import { generateEpubFixture } from './helpers/epubFixture';

async function fixtureArchive() {
  const bytes = await generateEpubFixture();
  const result = await openZipArchive(bytes);
  if (!result.ok) throw new Error(`fixture must open: ${result.error}`);
  return result.archive;
}

function fakeObjectUrlFactory() {
  let counter = 0;
  const created: string[] = [];
  return {
    created,
    create: (_blob: Blob) => {
      counter += 1;
      const url = `blob:fake/${counter}`;
      created.push(url);
      return url;
    },
  };
}

describe('prepareChapterHtml — image resolution + sanitize integration', () => {
  it('resolves in-archive images to object URLs and reports them for revocation', async () => {
    const archive = await fixtureArchive();
    const factory = fakeObjectUrlFactory();
    // ch4 is the hostile chapter — it also carries the one legitimate in-archive image.
    const xhtml = await archive.readTextFile('OEBPS/ch4.xhtml');
    expect(xhtml).toBeTruthy();
    const prepared = await prepareChapterHtml(archive, 'OEBPS', xhtml ?? '', {
      createObjectUrl: factory.create,
    });
    expect(prepared).not.toBeNull();
    expect(prepared?.html).toContain('blob:fake/');
    expect(prepared?.html).not.toContain('src="images/cover.png"');
    expect(prepared?.objectUrls.length).toBe(1);
    expect(prepared?.objectUrls).toEqual(factory.created);
  });

  it('neutralizes hostile content while keeping the legitimate archive image', async () => {
    const archive = await fixtureArchive();
    const factory = fakeObjectUrlFactory();
    const xhtml = await archive.readTextFile('OEBPS/ch4.xhtml');
    const prepared = await prepareChapterHtml(archive, 'OEBPS', xhtml ?? '', {
      createObjectUrl: factory.create,
    });
    expect(prepared).not.toBeNull();
    expect(prepared?.html).not.toContain('<script');
    expect(prepared?.html).not.toContain('onerror');
    expect(prepared?.html).not.toContain('evil.example');
    expect(prepared?.html).not.toContain('javascript:');
    expect(prepared?.html).not.toContain('<iframe');
    // Exactly one object URL — the in-archive cover.png, never the external pixels.
    expect(factory.created.length).toBe(1);
    // The hostile chapter's ordinary text survives sanitization.
    expect(prepared?.html).toContain('EPUBHOSTILE');
  });

  it('does not resolve images for chapters without any references', async () => {
    const archive = await fixtureArchive();
    const factory = fakeObjectUrlFactory();
    const xhtml = await archive.readTextFile('OEBPS/ch1.xhtml');
    const prepared = await prepareChapterHtml(archive, 'OEBPS', xhtml ?? '', {
      createObjectUrl: factory.create,
    });
    expect(prepared).not.toBeNull();
    expect(factory.created.length).toBe(0);
    expect(prepared?.html).toContain('EPUBCH1A');
  });

  it('fails closed — empty input sanitizes to empty html without throwing', async () => {
    const archive = await fixtureArchive();
    const factory = fakeObjectUrlFactory();
    const prepared = await prepareChapterHtml(archive, 'OEBPS', '', {
      createObjectUrl: factory.create,
    });
    expect(prepared).not.toBeNull();
    expect(prepared?.html).toBe('');
  });
});

describe('epubDocumentCache — content-fingerprint key (P2 5117922340)', () => {
  it('same itemId with different bytes never returns the stale book', async () => {
    clearEpubDocumentCacheForTests();
    const { generateEpubFixture } = await import('./helpers/epubFixture');
    const bytesA = await generateEpubFixture();
    // variant B: EPUB 2 NCX instead of nav — structurally different bytes, different parse
    const bytesB = await generateEpubFixture({ epub3Nav: false });
    expect(bytesA.length === bytesB.length && bytesA.every((b, i) => b === bytesB[i])).toBe(false);

    const first = await loadEpubDocument('same-item', bytesA);
    expect(first.ok).toBe(true);
    // Now the book file is replaced under the SAME item id — the cache must not
    // hand back the stale parse.
    const second = await loadEpubDocument('same-item', bytesB);
    expect(second.ok).toBe(true);
    if (!second.ok || !first.ok) return;
    // B is the NCX variant: its parse must differ from A in a content-visible way
    // (the NCX fallback chain yields different toc labels or the byte lengths differ).
    const sameDocument = second.document.pkg === first.document.pkg;
    expect(sameDocument).toBe(false);
  });

  it('identical bytes under the same itemId reuse the cached parse', async () => {
    clearEpubDocumentCacheForTests();
    const { generateEpubFixture } = await import('./helpers/epubFixture');
    const bytes = await generateEpubFixture();
    const first = await loadEpubDocument('stable-item', bytes);
    const second = await loadEpubDocument('stable-item', bytes);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.document.pkg).toBe(first.document.pkg);
  });
});
