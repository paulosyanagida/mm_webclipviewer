import { describe, expect, it } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';

describe('REQ-DUAL-01/03: MemoryBackend (Single-HTML BackendPort contract)', () => {
  it('computes accurate nav counts and filters by noted / color / collection', async () => {
    const backend = new MemoryBackend();
    const counts = await backend.getNavCounts();
    expect(counts.all).toBe(6);
    expect(counts.noted).toBe(2);
    expect(counts.colors.amber).toBe(1);
    expect(counts.colors.blue).toBe(1);

    const noted = await backend.queryItems({ nav: 'noted', search: '', sort: 'saved-desc' });
    expect(noted).toHaveLength(2);

    const amber = await backend.queryItems({
      nav: 'color-amber',
      search: '',
      sort: 'saved-desc',
    });
    expect(amber).toHaveLength(1);
    expect(amber[0]?.item.id).toBe('wc-20261031-0142');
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
});
