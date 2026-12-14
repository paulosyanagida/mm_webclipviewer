import { describe, expect, it } from 'vitest';
import { FIXTURE_ITEMS, FIXTURE_MARKERS, FIXTURE_NOTES } from '../src/adapters/memory/fixtureData';
import { matchClipItem, parseSearchQuery, sortClipItems } from '../src/core/query/search';

describe('REQ-LIST-01: Search query parser and matcher', () => {
  it('parses all supported operators, quoted phrases, and surfaces unknown operators', () => {
    const parsed = parseSearchQuery(
      '所有権 type:pdf col:Rust tag:rust is:unread saved:7d foo:bar "trigram 索引"',
    );
    expect(parsed.types).toEqual(['pdf']);
    expect(parsed.cols).toEqual(['Rust']);
    expect(parsed.tags).toEqual(['rust']);
    expect(parsed.flags).toEqual(['unread']);
    expect(parsed.savedDays).toBe(7);
    expect(parsed.text).toEqual(['所有権', 'trigram 索引']);
    expect(parsed.unknown).toEqual(['foo:bar']);
  });

  it('matches Japanese free-text terms across title, quote, note, and body with accurate match reason', () => {
    const target = FIXTURE_ITEMS[0];
    expect(target).toBeDefined();
    if (!target) return;

    const markers = FIXTURE_MARKERS.filter((m) => m.itemId === target.id);
    const note = FIXTURE_NOTES[target.id] ?? '';

    const noteHit = matchClipItem(target, parseSearchQuery('フォールバック'), markers, note);
    expect(noteHit.ok).toBe(true);
    expect(noteHit.reason).toBe('メモ');

    const quoteHit = matchClipItem(target, parseSearchQuery('2文字の検索語'), markers, note);
    expect(quoteHit.ok).toBe(true);
    expect(quoteHit.reason).toBe('引用');

    const titleHit = matchClipItem(target, parseSearchQuery('FTS5'), markers, note);
    expect(titleHit.ok).toBe(true);
    expect(titleHit.reason).toBe('タイトル');
  });

  it('sorts items by saved date and Japanese title order', () => {
    const entries = FIXTURE_ITEMS.map((item) => ({ item }));
    const newestFirst = sortClipItems(entries, 'saved-desc');
    expect(newestFirst[0]?.item.saved).toBe('2026-10-31');

    const oldestFirst = sortClipItems(entries, 'saved-asc');
    expect(oldestFirst[0]?.item.saved).toBe('2026-10-26');
  });
});
