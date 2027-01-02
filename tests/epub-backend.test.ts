/**
 * FsWorkspaceBackend.getOriginalBinary for `original.epub` (REQ-DOC-03d backend port,
 * Slice 4B) — byte-exact reads, fail-closed nulls, traversal refusal. Mirrors the
 * Slice 4A PDF contract through the same virtual-FS workspace.
 */
import { describe, expect, it } from 'vitest';
import { FsWorkspaceBackend } from '../src/adapters/fs/fsWorkspaceBackend';
import { generateEpubFixture } from './helpers/epubFixture';
import { createVirtualFsRoot } from './helpers/virtualFs';

const EPUB_ITEM_ID = 'wc-20261231-epub1';
const EPUB_DIR = 'clips/2026/12/31/wc-20261231-epub1-book/';

function epubCatalogLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 1,
    id: EPUB_ITEM_ID,
    title: 'EPUB book',
    url: 'file:///local/book.epub',
    host: '',
    format: 'epub',
    path: EPUB_DIR,
    file_stem: 'book',
    saved_at: '2026-12-31T00:00:00Z',
    updated_at: '2026-12-31T00:00:00Z',
    size_bytes: 4096,
    excerpt: 'EPUB',
    ...overrides,
  });
}

describe('FsWorkspaceBackend.getOriginalBinary — original.epub (REQ-DOC-03d)', () => {
  it('reads original.epub bytes exactly as stored on disk', async () => {
    const epubBytes = await generateEpubFixture();
    const root = createVirtualFsRoot(
      {
        'catalog.jsonl': `${epubCatalogLine()}\n`,
        clips: {
          '2026': {
            '12': {
              '31': {
                'wc-20261231-epub1-book': {
                  'original.epub': epubBytes,
                },
              },
            },
          },
        },
      } as never,
      'EpubWS',
    );
    const backend = await FsWorkspaceBackend.connect(root);
    const bytes = await backend.getOriginalBinary(EPUB_ITEM_ID);
    expect(bytes).not.toBeNull();
    expect(bytes?.byteLength).toBe(epubBytes.byteLength);
    expect(Array.from(bytes ?? [])).toEqual(Array.from(epubBytes));
    await backend.dispose();
  });

  it('refuses clip directories with parent traversal — fail-closed null', async () => {
    const root = createVirtualFsRoot(
      {
        'catalog.jsonl': `${epubCatalogLine({ path: 'clips/../../etc/' })}\n`,
        'workspace-state.json': '{"schema":1}',
      } as never,
      'EpubWS',
    );
    const backend = await FsWorkspaceBackend.connect(root);
    expect(await backend.getOriginalBinary(EPUB_ITEM_ID)).toBeNull();
    await backend.dispose();
  });
});
