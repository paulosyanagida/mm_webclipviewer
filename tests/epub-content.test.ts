/**
 * Chapter content preparation contract — in-archive image resolution to object URLs
 * with deterministic dependency injection, sanitize integration, fail-closed reads.
 * Red phase: src/core/epub/epubContent.ts does not exist yet.
 */
import { describe, expect, it } from 'vitest';
import { prepareChapterHtml } from '../src/core/epub/epubContent';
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
