import type { ClipItem, Marker, MatchReason, ParsedSearchQuery, SortOption } from '../types/clip';

const VALID_FLAGS = new Set(['unread', 'fav', 'local', 'link']);

/**
 * Parse structured Webclip Viewer search syntax (REQ-LIST-01):
 *   type:<fmt>  col:<name>  tag:<tag>  is:unread|fav|local|link  saved:<N>d
 *   plus space-separated free text / quoted phrases.
 * Unknown operators are surfaced as warning chips instead of silently ignored.
 */
export function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  const types: string[] = [];
  const cols: string[] = [];
  const tags: string[] = [];
  const flags: ('unread' | 'fav' | 'local' | 'link')[] = [];
  const text: string[] = [];
  const unknown: string[] = [];
  let savedDays: number | null = null;

  const tokens = tokenizeQuery(rawQuery);
  for (const tok of tokens) {
    const match = tok.match(/^([a-zA-Z_-]+):(.+)$/);
    if (match) {
      const key = (match[1] ?? '').toLowerCase();
      const val = (match[2] ?? '').replace(/^"|"$/g, '');
      if (key === 'type') {
        types.push(val.toLowerCase());
      } else if (key === 'col') {
        cols.push(val);
      } else if (key === 'tag') {
        tags.push(val.toLowerCase());
      } else if (key === 'is' && VALID_FLAGS.has(val.toLowerCase())) {
        flags.push(val.toLowerCase() as 'unread' | 'fav' | 'local' | 'link');
      } else if (key === 'saved' && /^\d+d$/i.test(val)) {
        savedDays = Number.parseInt(val, 10);
      } else {
        unknown.push(tok);
      }
    } else {
      const cleaned = tok.replace(/^"|"$/g, '').trim();
      if (cleaned) text.push(cleaned);
    }
  }

  return { types, cols, tags, flags, savedDays, text, unknown };
}

function tokenizeQuery(input: string): string[] {
  const out: string[] = [];
  const re = /([a-zA-Z_-]+:"[^"]+"|"[^"]+"|\S+)/g;
  for (const m of input.trim().matchAll(re)) {
    if (m[0]) out.push(m[0]);
  }
  return out;
}

export interface MatchOutcome {
  readonly ok: boolean;
  readonly reason: MatchReason;
  readonly snippet: string;
}

export function matchClipItem(
  item: ClipItem,
  parsed: ParsedSearchQuery,
  itemMarkers: readonly Marker[],
  noteText: string,
  referenceDate: Date = new Date('2026-11-03T00:00:00Z'),
): MatchOutcome {
  if (parsed.types.length > 0 && !parsed.types.includes(item.format)) {
    return { ok: false, reason: '', snippet: '' };
  }
  if (parsed.cols.length > 0 && !parsed.cols.includes(item.collection)) {
    return { ok: false, reason: '', snippet: '' };
  }
  if (parsed.tags.length > 0) {
    const lowerTags = item.tags.map((t) => t.toLowerCase());
    if (!parsed.tags.every((t) => lowerTags.includes(t))) {
      return { ok: false, reason: '', snippet: '' };
    }
  }
  if (parsed.flags.includes('unread') && !item.unread) {
    return { ok: false, reason: '', snippet: '' };
  }
  if (parsed.flags.includes('fav') && !item.fav) {
    return { ok: false, reason: '', snippet: '' };
  }
  if (parsed.flags.includes('local') && item.linkOnly) {
    return { ok: false, reason: '', snippet: '' };
  }
  if (parsed.flags.includes('link') && !item.linkOnly) {
    return { ok: false, reason: '', snippet: '' };
  }
  if (parsed.savedDays !== null) {
    const savedDate = new Date(`${item.saved}T00:00:00Z`);
    const diffDays = (referenceDate.getTime() - savedDate.getTime()) / 86_400_000;
    if (diffDays > parsed.savedDays) {
      return { ok: false, reason: '', snippet: '' };
    }
  }

  if (parsed.text.length === 0) {
    return { ok: true, reason: '', snippet: '' };
  }

  const titleL = item.title.toLowerCase();
  const urlL = `${item.host} ${item.url}`.toLowerCase();
  const excerptL = item.excerpt.toLowerCase();
  const tagL = item.tags.join(' ').toLowerCase();
  const bodyL = item.body.toLowerCase();
  const quotesJoined = itemMarkers.map((m) => m.quote).join(' ');
  const quotesL = quotesJoined.toLowerCase();
  const noteL = noteText.toLowerCase();
  const full = `${titleL} ${urlL} ${excerptL} ${tagL} ${bodyL} ${quotesL} ${noteL}`;

  for (const term of parsed.text) {
    if (!full.includes(term.toLowerCase())) {
      return { ok: false, reason: '', snippet: '' };
    }
  }

  const firstTerm = (parsed.text[0] ?? '').toLowerCase();
  if (titleL.includes(firstTerm)) return { ok: true, reason: 'タイトル', snippet: item.excerpt };
  if (urlL.includes(firstTerm)) return { ok: true, reason: 'URL', snippet: item.url };
  if (quotesL.includes(firstTerm)) {
    const hit = itemMarkers.find((m) => m.quote.toLowerCase().includes(firstTerm));
    return { ok: true, reason: '引用', snippet: hit ? hit.quote : item.excerpt };
  }
  if (noteL.includes(firstTerm)) {
    return { ok: true, reason: 'メモ', snippet: buildSnippet(noteText, noteL.indexOf(firstTerm)) };
  }
  if (bodyL.includes(firstTerm)) {
    return { ok: true, reason: '本文', snippet: buildSnippet(item.body, bodyL.indexOf(firstTerm)) };
  }
  if (tagL.includes(firstTerm)) {
    return { ok: true, reason: 'タグ', snippet: item.tags.map((t) => `#${t}`).join(' ') };
  }
  return { ok: true, reason: '抜粋', snippet: item.excerpt };
}

function buildSnippet(source: string, matchIdx: number): string {
  const normalized = source.replace(/\s+/g, ' ');
  const start = Math.max(0, matchIdx - 18);
  const prefix = start > 0 ? '…' : '';
  return `${prefix}${normalized.slice(start, start + 72)}`;
}

export function sortClipItems<T extends { readonly item: ClipItem }>(
  entries: readonly T[],
  sort: SortOption,
): T[] {
  const copy = [...entries];
  if (sort === 'saved-asc') {
    copy.sort((a, b) => a.item.saved.localeCompare(b.item.saved));
  } else if (sort === 'title-asc') {
    copy.sort((a, b) => a.item.title.localeCompare(b.item.title, 'ja', { numeric: true }));
  } else if (sort === 'title-desc') {
    copy.sort((a, b) => b.item.title.localeCompare(a.item.title, 'ja', { numeric: true }));
  } else {
    copy.sort((a, b) => b.item.saved.localeCompare(a.item.saved));
  }
  return copy;
}
