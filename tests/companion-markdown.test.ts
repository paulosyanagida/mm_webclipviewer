import { describe, expect, it } from 'vitest';
import {
  formatNoteForDisk,
  parseNoteBlocks,
  parseQuotationMarkdown,
  serializeNoteBlocks,
  serializeQuotationMarkdown,
  stripNoteDiskHeader,
  stripQuotationMetaForClipboard,
} from '../src/core/markdown/companion';
import { MARKER_COLORS, type Marker } from '../src/core/types/clip';

describe('Phase 0.5 Spike 3: Companion Markdown lossless round-trip (ADR-01 / ADR-02 / REQ-INSP-03/04)', () => {
  it('round-trips all 12 Raindrop marker colors, anchors, and inline quote notes idempotently', () => {
    const markers: Marker[] = MARKER_COLORS.map((color, idx) => ({
      id: `mk-${idx + 1}`,
      itemId: 'wc-20261031-0142',
      order: (idx + 1) * 10,
      color,
      quote:
        idx === 0
          ? '1行目の引用テキスト。\n2行目の継続引用（日本語「括弧」付き）。'
          : `色 ${color} の引用抜粋 #${idx + 1}`,
      ...(idx % 2 === 0 ? { note: `引用内メモ (${color}): 30,000 件ベンチで検証する。` } : {}),
      anchor: idx === 0 ? '§2「短い語の扱い」' : `p.${idx + 1}`,
      created: '2026-12-14',
      ...(idx === 11 ? { manual: true } : {}),
    }));

    const md1 = serializeQuotationMarkdown('SQLite FTS5 trigram', markers);
    const parsed1 = parseQuotationMarkdown('wc-20261031-0142', md1);
    expect(parsed1).toEqual(markers);

    const md2 = serializeQuotationMarkdown('SQLite FTS5 trigram', parsed1);
    expect(md2).toBe(md1);

    // Clipboard copy strips internal <!-- wc:... --> lines while keeping quotes and inline notes
    const clip = stripQuotationMetaForClipboard(md1);
    expect(clip).not.toContain('<!-- wc:');
    expect(clip).toContain('> 1行目の引用テキスト。');
    expect(clip).toContain('引用内メモ (yellow): 30,000 件ベンチで検証する。');
  });

  it('preserves a thematic break inside an inline note while still splitting a real next quote', () => {
    const markers: Marker[] = [
      {
        id: 'quote-note-break',
        itemId: 'wc-1',
        order: 10,
        color: 'blue',
        quote: '水平線を含む引用',
        note: '前半\n\n---\n\n後半',
        anchor: '§1',
        created: '2026-12-15T10:00:00Z',
        manual: true,
      },
      {
        id: 'real-next-quote',
        itemId: 'wc-1',
        order: 20,
        color: 'teal',
        quote: '本物の次の引用',
        note: '次の引用メモ',
        anchor: '§2',
        created: '2026-12-15T10:00:00Z',
        manual: true,
      },
    ];

    const markdown = serializeQuotationMarkdown('Review', markers);
    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toEqual(markers);
    expect(serializeQuotationMarkdown('Review', parsed)).toBe(markdown);
  });

  it('keeps ambiguous metadata-free quote-looking text inside an inline note', () => {
    const markdown = [
      '# Review_quotation',
      '',
      '> 元の引用',
      '<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->',
      '',
      '前半',
      '',
      '---',
      '',
      '> メモ内の引用表現',
      '',
      '後半',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.id).toBe('quote1');
    expect(parsed[0]?.note).toBe('前半\n\n---\n\n> メモ内の引用表現\n\n後半');
  });

  it('keeps metadata and IDs on external quotes indented by up to three spaces', () => {
    const markdown = [
      '# Review_quotation',
      '',
      '> 最初の引用',
      '<!-- wc:id=first color=blue order=10 created=2026-12-15T10:00:00Z manual=1 -->',
      '',
      '---',
      '',
      '   > 字下げ外部引用',
      '   > 続き',
      '<!-- wc:id=indented color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toHaveLength(2);
    expect(parsed[1]?.id).toBe('indented');
    expect(parsed[1]?.quote).toBe('字下げ外部引用\n続き');
    expect(parsed[1]?.color).toBe('teal');
  });

  it('keeps thematic breaks inside a fenced code example in an inline note', () => {
    const markdown = [
      '# Review_quotation',
      '',
      '> 元の引用',
      '<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->',
      '',
      'コード例:',
      '',
      '```md',
      '---',
      '   > 例',
      '---',
      '```',
      '',
      '---',
      '',
      '> 本物の次の引用',
      '<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.note).toBe('コード例:\n\n```md\n---\n   > 例\n---\n```');
    expect(parsed[1]?.id).toBe('next');
    expect(parsed[1]?.quote).toBe('本物の次の引用');
  });

  it('keeps thematic breaks inside a list-item fenced code example', () => {
    const markdown = [
      '# Review_quotation',
      '',
      '> 元の引用',
      '<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->',
      '',
      '- ```md',
      '  ---',
      '  > 例',
      '  ---',
      '  ```',
      '',
      '---',
      '',
      '> 本物の次の引用',
      '<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.note).toBe('- ```md\n  ---\n  > 例\n  ---\n  ```');
    expect(parsed[1]?.id).toBe('next');
  });

  it('keeps tab-indented list fence content inside the inline note', () => {
    const markdown = [
      '# Review_quotation',
      '',
      '> 元の引用',
      '<!-- wc:id=first color=blue order=10 created=2026-12-15 manual=1 -->',
      '',
      '- ```md',
      '\ttext',
      '  ---',
      '  > sample',
      '  <!-- wc:id=sample color=blue order=10 -->',
      '  ```',
      '',
      '---',
      '',
      '> 本物の次の引用',
      '<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.id).toBe('first');
    expect(parsed[0]?.note).toBe(
      '- ```md\n\ttext\n  ---\n  > sample\n  <!-- wc:id=sample color=blue order=10 -->\n  ```',
    );
    expect(parsed[1]?.id).toBe('next');
  });

  it('restores the parent list indentation when returning to a parent fence', () => {
    const markdown = [
      '# Review_quotation',
      '',
      '> 元の引用',
      '<!-- wc:id=first color=blue order=10 created=2026-12-15 manual=1 -->',
      '',
      '- outer',
      '  \t- inner',
      '  ```md',
      '  example',
      '  \t```',
      '',
      '---',
      '',
      '> 本物の次の引用',
      '<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.id).toBe('first');
    expect(parsed[0]?.note).toBe('- outer\n  \t- inner\n  ```md\n  example\n  \t```');
    expect(parsed[1]?.id).toBe('next');
  });

  it('does not track a thematic break as a nested list before a fenced example', () => {
    const markdown = [
      '# Review_quotation',
      '',
      '> 元の引用',
      '<!-- wc:id=first color=blue order=10 created=2026-12-15 manual=1 -->',
      '',
      '* * *',
      '',
      '  ```md',
      '  example',
      '```',
      '',
      '---',
      '',
      '> 本物の次の引用',
      '<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.id).toBe('first');
    expect(parsed[0]?.note).toBe('* * *\n\n  ```md\n  example\n```');
    expect(parsed[1]?.id).toBe('next');
  });

  it('clears list state at an indented quotation boundary', () => {
    const markdown = [
      '# Review_quotation',
      '',
      '> 最初の引用',
      '<!-- wc:id=first color=blue order=10 created=2026-12-15 manual=1 -->',
      '',
      '- outer',
      '  - inner',
      '  ---',
      '  > 二件目の引用',
      '  <!-- wc:id=second color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->',
      '',
      '  ```md',
      '  example',
      '```',
      '',
      '---',
      '',
      '> 三件目の引用',
      '<!-- wc:id=third color=blue order=30 created=2026-12-15T10:00:00Z manual=1 -->',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toHaveLength(3);
    expect(parsed.map((marker) => marker.id)).toEqual(['first', 'second', 'third']);
    expect(parsed[0]?.note).toBe('- outer\n  - inner');
    expect(parsed[1]?.note).toBe('```md\n  example\n```');
  });

  it('does not treat an inline backtick code line as a fence that hides the next quote', () => {
    const markdown = [
      '# Review_quotation',
      '',
      '> 元の引用',
      '<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->',
      '',
      '```inline```',
      '',
      '---',
      '',
      '> 本物の次の引用',
      '<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.note).toBe('```inline```');
    expect(parsed[1]?.id).toBe('next');
  });

  it('treats a closing fence with trailing text as code rather than a fence close', () => {
    const markdown = [
      '# Review_quotation',
      '',
      '> 元の引用',
      '<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->',
      '',
      '```md',
      '```example',
      '```',
      '',
      '---',
      '',
      '> 本物の次の引用',
      '<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.note).toBe('```md\n```example\n```');
    expect(parsed[1]?.id).toBe('next');
  });

  it('closes an ordered-list fence using the list content indentation', () => {
    const markdown = [
      '# Review_quotation',
      '',
      '> 元の引用',
      '<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->',
      '',
      '10. ```',
      '    code',
      '    ```',
      '',
      '---',
      '',
      '> 本物の次の引用',
      '<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.note).toBe('10. ```\n    code\n    ```');
    expect(parsed[1]?.id).toBe('next');
  });

  it('does not treat a four-space-indented ordered-list-like fence as a container fence', () => {
    const markdown = [
      '# Review_quotation',
      '',
      '> 元の引用',
      '<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->',
      '',
      '    10. ```',
      '    code',
      '    ```',
      '',
      '---',
      '',
      '> 本物の次の引用',
      '<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toHaveLength(2);
    expect(parsed[1]?.id).toBe('next');
  });

  it('treats a four-space-indented thematic line as code inside an inline note', () => {
    const markdown = [
      '# Review_quotation',
      '',
      '> 元の引用',
      '<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->',
      '',
      '設定例:',
      '',
      '    ---',
      '',
      '> 仕様書からの補足',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-1', markdown);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.note).toBe('設定例:\n\n    ---\n\n> 仕様書からの補足');
  });

  it('migrates legacy 4-color names (amber -> yellow, violet -> purple) and tolerates external edits without metadata', () => {
    const legacyMd = [
      '# 記事タイトル_quotation',
      '',
      '> 旧アンバー色の引用',
      '<!-- wc:id=mk-old-1 color=amber order=10 anchor=p.3 -->',
      '',
      '旧形式からの引き継ぎメモ',
      '',
      '---',
      '',
      '> 旧バイオレット色の引用',
      '<!-- wc:id=mk-old-2 color=violet order=20 -->',
      '',
      '---',
      '',
      '> 外部エディターで手書き追加された引用（メタコメントなし）',
    ].join('\n');

    const parsed = parseQuotationMarkdown('wc-legacy', legacyMd);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]?.color).toBe('yellow');
    expect(parsed[0]?.note).toBe('旧形式からの引き継ぎメモ');
    expect(parsed[1]?.color).toBe('purple');
    expect(parsed[1]?.note).toBeUndefined();
    expect(parsed[2]?.color).toBe('yellow');
    expect(parsed[2]?.manual).toBe(true);
    expect(parsed[2]?.quote).toBe('外部エディターで手書き追加された引用（メタコメントなし）');
  });

  it('round-trips _note.md including H1 strip/restore, Obsidian 4 callouts, lists, blockquotes, and code fences', () => {
    const noteBody = [
      '## 実装メモ',
      '',
      '本文中の **太字**・*斜体*・`インラインコード`・[リンク](https://example.com) と日本語約物「テスト」。',
      '',
      '### 検証項目',
      '',
      '- 1〜2 文字短語クエリは実測ベンチで方式決定する',
      '- `index.db` は正本から完全再構築可能にする',
      '',
      '> [!NOTE]',
      '> 30,000 件規模でも索引サイズはローカルに収まる。',
      '',
      '> [!TIP] 検索のコツ',
      '> `type:pdf` と `tag:rust` を組み合わせる。',
      '',
      '> [!WARNING]',
      '> 完全削除は Raindrop Trash からも消去される。',
      '',
      '> [!CAUTION] 競合時',
      '> 外部エディター保存分は `.conflict-<ts>.md` へ退避する。',
      '',
      '> 通常の引用ブロック（コールアウトではない）。',
      '',
      '```sql',
      '-- コードブロック内の見出しや引用記号は誤解釈されない',
      '## NOT A HEADING',
      '> [!NOTE] NOT A CALLOUT',
      'SELECT * FROM doc_fts;',
      '```',
    ].join('\n');

    const diskMd = formatNoteForDisk('SQLite FTS5 trigram', noteBody);
    expect(diskMd.startsWith('# SQLite FTS5 trigram_note\n\n')).toBe(true);

    // Stripping disk H1 restores exact body (used by WYSIWYG canvas & Raindrop note sync)
    expect(stripNoteDiskHeader(diskMd)).toBe(noteBody);

    // Block parse -> serialize is 100% lossless and idempotent
    const blocks = parseNoteBlocks(diskMd);
    expect(blocks.filter((b) => b.kind === 'callout')).toHaveLength(4);
    expect(blocks.filter((b) => b.kind === 'code')).toHaveLength(1);
    expect(blocks.filter((b) => b.kind === 'blockquote')).toHaveLength(1);

    const reserialized = serializeNoteBlocks(blocks);
    expect(reserialized).toBe(noteBody);
    expect(serializeNoteBlocks(parseNoteBlocks(reserialized))).toBe(noteBody);
  });
});
