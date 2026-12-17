import { describe, expect, it } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';

describe('REQ-DUAL-01/03: MemoryBackend (Single-HTML BackendPort contract)', () => {
  it('computes accurate nav counts across 12 colors and marks unsorted as system (ADR-01/08)', async () => {
    const backend = new MemoryBackend();
    const collections = await backend.listCollections();
    expect(collections[0]?.id).toBe('unsorted');
    expect(collections[0]?.isSystem).toBe(true);

    const counts = await backend.getNavCounts();
    expect(counts.all).toBe(6);
    expect(counts.noted).toBe(2);
    expect(counts.colors.yellow).toBe(1);
    expect(counts.colors.blue).toBe(1);
    expect(counts.colors.orange).toBe(0);

    const noted = await backend.queryItems({ nav: 'noted', search: '', sort: 'saved-desc' });
    expect(noted).toHaveLength(2);

    const yellow = await backend.queryItems({
      nav: 'color-yellow',
      search: '',
      sort: 'saved-desc',
    });
    expect(yellow).toHaveLength(1);
    expect(yellow[0]?.item.id).toBe('wc-20261031-0142');
  });

  it('persists note edits and updates noted count dynamically (REQ-INSP-04)', async () => {
    const backend = new MemoryBackend();
    await backend.saveNote('wc-20261030-0911', '## 新規メモ\n- テスト');
    const countsAfterAdd = await backend.getNavCounts();
    expect(countsAfterAdd.noted).toBe(3);

    await backend.saveNote('wc-20261030-0911', '   ');
    const countsAfterClear = await backend.getNavCounts();
    expect(countsAfterClear.noted).toBe(2);
  });

  it('reports Portable mode until Workspace mode is implemented, even when the browser exposes FS Access (REQ-DUAL-03a/03c)', () => {
    const picker = () => Promise.resolve({});
    Object.defineProperty(window, 'showDirectoryPicker', {
      configurable: true,
      value: picker,
    });
    try {
      const capabilities = new MemoryBackend().capabilities();
      expect(capabilities.runtime).toBe('singlehtml-memory');
      expect(capabilities.canOpenLocalFolder).toBe(false);
    } finally {
      delete (window as { showDirectoryPicker?: unknown }).showDirectoryPicker;
    }
  });
});
