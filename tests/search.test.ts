import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIXTURE_ITEMS, FIXTURE_MARKERS, FIXTURE_NOTES } from '../src/adapters/memory/fixtureData';
import {
  matchClipItem,
  parseSearchQuery,
  removeSearchOperatorToken,
  sortClipItems,
} from '../src/core/query/search';
import {
  type ClipFormat,
  type ClipItem,
  type Marker,
  normalizeMarkerColor,
} from '../src/core/types/clip';

interface ConformanceDoc {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly host: string;
  readonly format: ClipFormat;
  readonly collection: string;
  readonly tags: readonly string[];
  readonly unread: boolean;
  readonly fav: boolean;
  readonly linkOnly: boolean;
  readonly saved: string;
  readonly excerpt: string;
  readonly body: string;
  readonly quotes: readonly string[];
  readonly quoteNotes: readonly string[];
  readonly note: string;
}

interface ConformanceFixture {
  readonly referenceDate: string;
  readonly documents: readonly ConformanceDoc[];
  readonly freeTextCases: readonly {
    readonly name: string;
    readonly term: string;
    readonly expectedIds: readonly string[];
    readonly expectedTopReason: string;
  }[];
  readonly operatorCases: readonly {
    readonly name: string;
    readonly query: string;
    readonly expectedIds: readonly string[];
    readonly expectedUnknown?: readonly string[];
  }[];
  readonly sortCases: readonly {
    readonly name: string;
    readonly sort: 'saved-desc' | 'saved-asc' | 'title-asc' | 'title-desc';
    readonly expectedIds: readonly string[];
  }[];
}

const conformanceFixture: ConformanceFixture = JSON.parse(
  readFileSync(path.resolve(process.cwd(), 'tests/fixtures/search-conformance.json'), 'utf8'),
) as ConformanceFixture;

function toClipItem(doc: ConformanceDoc): ClipItem {
  return {
    id: doc.id,
    title: doc.title,
    url: doc.url,
    host: doc.host,
    format: doc.format,
    collection: doc.collection,
    tags: doc.tags,
    unread: doc.unread,
    fav: doc.fav,
    linkOnly: doc.linkOnly,
    saved: doc.saved,
    updated: doc.saved,
    path: '',
    excerpt: doc.excerpt,
    size: '1 KB',
    body: doc.body,
  };
}

function toMarkers(doc: ConformanceDoc): readonly Marker[] {
  return doc.quotes.map((quote, idx) => {
    const note = doc.quoteNotes[idx];
    return {
      id: `${doc.id}-m${idx}`,
      itemId: doc.id,
      order: (idx + 1) * 10,
      color: 'yellow',
      quote,
      ...(note ? { note } : {}),
      anchor: '',
      created: doc.saved,
    };
  });
}

describe('REQ-LIST-01a/b/c: Search query parser, matcher, and shared conformance contract', () => {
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

  it('passes all shared free-text cases in tests/fixtures/search-conformance.json', () => {
    const refDate = new Date(conformanceFixture.referenceDate);
    for (const tc of conformanceFixture.freeTextCases) {
      const parsed = parseSearchQuery(tc.term);
      const matched = conformanceFixture.documents
        .map((doc) => ({
          doc,
          outcome: matchClipItem(toClipItem(doc), parsed, toMarkers(doc), doc.note, refDate),
        }))
        .filter((entry) => entry.outcome.ok);

      expect(
        matched.map((e) => e.doc.id),
        `freeTextCase: ${tc.name}`,
      ).toEqual(tc.expectedIds);
      expect(matched[0]?.outcome.reason, `topReason: ${tc.name}`).toBe(tc.expectedTopReason);
    }
  });

  it('passes all shared operator truth-table cases in tests/fixtures/search-conformance.json', () => {
    const refDate = new Date(conformanceFixture.referenceDate);
    for (const tc of conformanceFixture.operatorCases) {
      const parsed = parseSearchQuery(tc.query);
      const matchedIds = conformanceFixture.documents
        .filter(
          (doc) => matchClipItem(toClipItem(doc), parsed, toMarkers(doc), doc.note, refDate).ok,
        )
        .map((doc) => doc.id);

      expect(matchedIds, `operatorCase: ${tc.name}`).toEqual(tc.expectedIds);
      if (tc.expectedUnknown) {
        expect(parsed.unknown, `unknown: ${tc.name}`).toEqual(tc.expectedUnknown);
      }
    }
  });

  it('passes all shared deterministic sort cases in tests/fixtures/search-conformance.json', () => {
    const baseEntries = conformanceFixture.documents.map((doc) => ({ item: toClipItem(doc) }));
    for (const sc of conformanceFixture.sortCases) {
      const sortedIds = sortClipItems(baseEntries, sc.sort).map((e) => e.item.id);
      expect(sortedIds, `sortCase: ${sc.name}`).toEqual(sc.expectedIds);
    }
  });

  it('matches Japanese free-text terms across title, quote, quote-note, note, and body', () => {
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

    const quoteNoteHit = matchClipItem(target, parseSearchQuery('優先走査方式'), markers, note);
    expect(quoteNoteHit.ok).toBe(true);
    expect(quoteNoteHit.reason).toBe('引用');

    const titleHit = matchClipItem(target, parseSearchQuery('ＦＴＳ５'), markers, note);
    expect(titleHit.ok).toBe(true);
    expect(titleHit.reason).toBe('タイトル');
  });

  it('sorts items deterministically with id DESC tie-breaking', () => {
    const entries = FIXTURE_ITEMS.map((item) => ({ item }));
    const newestFirst = sortClipItems(entries, 'saved-desc');
    expect(newestFirst[0]?.item.saved).toBe('2026-10-31');
    // Same saved date (2026-10-29): higher id comes first deterministically
    const sameDay = newestFirst.filter((e) => e.item.saved === '2026-10-29').map((e) => e.item.id);
    expect(sameDay).toEqual(['wc-20261029-2204', 'wc-20261029-1530']);

    const oldestFirst = sortClipItems(entries, 'saved-asc');
    expect(oldestFirst[0]?.item.saved).toBe('2026-10-26');
  });

  it('normalizes legacy 4-color marker names to Raindrop 12-color canonical names (ADR-01)', () => {
    expect(normalizeMarkerColor('amber')).toBe('yellow');
    expect(normalizeMarkerColor('violet')).toBe('purple');
    expect(normalizeMarkerColor('ORANGE')).toBe('orange');
    expect(normalizeMarkerColor('unknown-hue')).toBe('yellow');
  });

  it('removes individual operator and unknown-operator chip tokens while preserving remaining query', () => {
    expect(
      removeSearchOperatorToken(
        '所有権 type:pdf col:"Design System" bogus:123 "trigram 索引"',
        'type:pdf',
      ),
    ).toBe('所有権 col:"Design System" bogus:123 "trigram 索引"');

    expect(removeSearchOperatorToken('col:"Design System" tag:rust', 'col:Design System')).toBe(
      'tag:rust',
    );

    expect(removeSearchOperatorToken('type:pdf unknown:op', 'unknown:op')).toBe('type:pdf');
  });
});
