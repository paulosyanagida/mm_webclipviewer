import { describe, expect, it } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import { resolveImageDisplaySrc } from '../src/core/security/htmlIsolation';
import type { ClipItem } from '../src/core/types/clip';

function imageIngestInput(url: string, fileName: string) {
  return {
    title: fileName,
    url,
    format: 'image' as const,
    collection: '未分類',
    tags: [],
    body: `画像ファイル: ${fileName}`,
    fileName,
    duplicatePolicy: 'detect' as const,
  };
}

describe('Slice 1F-1: local file dedup scoping (memory runtime)', () => {
  it('does not deduplicate same-name different-content local file imports', async () => {
    const backend = new MemoryBackend();
    const first = await backend.ingestClip(
      imageIngestInput('file:///local/photo.png', 'photo.png'),
    );
    expect(first.status).toBe('created');
    const second = await backend.ingestClip(
      imageIngestInput('file:///local/photo.png', 'photo.png'),
    );
    expect(second.status).toBe('created');
    if (first.status === 'created' && second.status === 'created') {
      expect(second.item.id).not.toBe(first.item.id);
    }
  });

  it('keeps ADR-07 duplicate detection for real web URLs', async () => {
    const backend = new MemoryBackend();
    const input = imageIngestInput('https://example.com/photo.png', 'photo.png');
    const first = await backend.ingestClip(input);
    expect(first.status).toBe('created');
    const second = await backend.ingestClip(input);
    expect(second.status).toBe('duplicate_found');
  });

  it('duplicate probe ignores local file urls but matches web urls', async () => {
    const backend = new MemoryBackend();
    await backend.ingestClip(imageIngestInput('file:///local/photo.png', 'photo.png'));
    expect(await backend.checkDuplicateClip('file:///local/photo.png')).toBeNull();
    await backend.ingestClip(imageIngestInput('https://example.com/pic.png', 'pic.png'));
    expect(await backend.checkDuplicateClip('https://example.com/pic.png')).not.toBeNull();
  });
});

describe('Slice 1F-1: image display URL resolution (REQ-DOC-03c)', () => {
  const baseItem = {
    id: 'wc-img-1',
    title: 'photo',
    host: '',
    url: 'file:///local/photo.png',
    format: 'image' as const,
    saved: '2026-12-15',
    updated: '2026-12-15',
    collection: '未分類',
    tags: [],
    unread: false,
    fav: false,
    path: 'clips/2026/12/15/wc-img-1-photo/',
    excerpt: '',
    size: '1 KB',
    body: '',
  };

  it('resolves the desktop protocol URL from coverPath in the tauri runtime', () => {
    const item: ClipItem = { ...baseItem, coverPath: 'original.png' };
    expect(resolveImageDisplaySrc(item, 'tauri')).toBe(
      'webclip-clip://localhost/wc-img-1/original.png',
    );
  });

  it('resolves jpeg/webp/gif/svg cover paths identically', () => {
    for (const ext of ['jpeg', 'webp', 'gif', 'svg'] as const) {
      const item: ClipItem = { ...baseItem, coverPath: `original.${ext}` };
      expect(resolveImageDisplaySrc(item, 'tauri')).toBe(
        `webclip-clip://localhost/wc-img-1/original.${ext}`,
      );
    }
  });

  it('prefers coverUrl when present (remote/fixture images)', () => {
    const item: ClipItem = {
      ...baseItem,
      coverPath: 'original.png',
      coverUrl: 'https://img.example.com/cover.png',
    };
    expect(resolveImageDisplaySrc(item, 'tauri')).toBe('https://img.example.com/cover.png');
  });

  it('returns null outside the tauri runtime even with coverPath', () => {
    const item: ClipItem = { ...baseItem, coverPath: 'original.png' };
    expect(resolveImageDisplaySrc(item, 'singlehtml-memory')).toBeNull();
    expect(resolveImageDisplaySrc(item, null)).toBeNull();
  });

  it('returns null when neither coverUrl nor coverPath exists (placeholder)', () => {
    expect(resolveImageDisplaySrc(baseItem, 'tauri')).toBeNull();
  });

  it('normalizes workspace-relative coverPath to the clip-relative asset path', () => {
    // Regression (Devin 5048773869 / Codex 5048792157): rows may carry a workspace-relative
    // coverPath — it must resolve to the same clip asset URL as the clip-relative form.
    const item: ClipItem = {
      ...baseItem,
      coverPath: 'clips/2026/12/15/wc-img-1-photo/original.png',
    };
    expect(resolveImageDisplaySrc(item, 'tauri')).toBe(
      'webclip-clip://localhost/wc-img-1/original.png',
    );
  });

  it('keeps clip-relative coverPath as-is', () => {
    const item: ClipItem = { ...baseItem, coverPath: 'original.png' };
    expect(resolveImageDisplaySrc(item, 'tauri')).toBe(
      'webclip-clip://localhost/wc-img-1/original.png',
    );
  });

  it('falls back safely when coverPath escapes the item clip directory', () => {
    const foreign: ClipItem = {
      ...baseItem,
      coverPath: 'clips/2026/12/15/wc-other-item/original.png',
    };
    expect(resolveImageDisplaySrc(foreign, 'tauri')).toBeNull();
    const traversal: ClipItem = { ...baseItem, coverPath: '../outside.png' };
    expect(resolveImageDisplaySrc(traversal, 'tauri')).toBeNull();
  });
});

describe('Slice 1F final round: Desktop CSP allows the clip asset protocol', () => {
  it('tauri.conf.json CSP permits webclip-clip for images and frames without opening external origins', async () => {
    const { readFileSync } = await import('node:fs');
    const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8')) as {
      app?: { security?: { csp?: string } };
    };
    const csp = config.app?.security?.csp ?? '';
    expect(csp).not.toBe('');
    const directives = Object.fromEntries(
      csp
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const [name, ...values] = part.split(/\s+/);
          return [name, values];
        }),
    ) as Record<string, string[]>;
    for (const directive of ['img-src', 'frame-src'] as const) {
      const values = directives[directive] ?? [];
      expect(
        values.some(
          (v) =>
            v === 'webclip-clip:' ||
            v === 'http://webclip-clip.localhost' ||
            v === 'https://webclip-clip.localhost',
        ),
        `${directive} must allow the webclip-clip protocol`,
      ).toBe(true);
      expect(values).not.toContain('https:');
      expect(values).not.toContain('http:');
      expect(values).not.toContain('*');
    }
  });
});
