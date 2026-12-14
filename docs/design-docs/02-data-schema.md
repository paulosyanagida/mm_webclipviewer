# 02. ローカル正本ストレージ ＆ SQLite スキーマ設計

関連要件：`REQ-DATA-01`〜`REQ-DATA-06`、`REQ-NFR-01`、`REQ-NFR-03`

## 1. ディレクトリ構成（既定ルート：`~/Webclip`）

```text
~/Webclip/
├─ catalog.jsonl                     # 正本アイテム目録（1行1JSON、UTF-8 LF）
├─ state.db                          # ローカル状態 SQLite (WAL) — コレクション・タグ・マーカー・リンク・同期メタ・設定
├─ index.db                          # 派生検索索引 SQLite (WAL + FTS5 trigram) — 正本から100%再構築可能
├─ inbox/                            # 取り込み監視キュー（外部クリッパー・CLI・ドラッグ＆ドロップ供給先）
├─ clips/
│  └─ YYYY/MM/DD/<id>-<slug>/
│     ├─ original.html               # 元ファイル (original.{html,pdf,jpg,png,epub,mp4})
│     ├─ article.md                  # 変換済み Markdown 本文
│     ├─ assets/                     # 記事内ローカル化画像・リソース
│     ├─ <title_slug>_quotation.md   # 引用コンパニオン MD
│     └─ <title_slug>_note.md        # 独立メモコンパニオン MD
├─ notes/<id>/<title_slug>_note.md   # リンクのみアイテム用メモ
├─ quotes/<id>/<title_slug>_quotation.md # リンクのみアイテム用引用
├─ .trash/                           # ソフト削除退避領域（または state.db 論理フラグ）
└─ cache/
   └─ thumbs/<id>.webp               # 再生成可能なサムネイルキャッシュ
```

## 2. `catalog.jsonl` スキーマ（v1）

1 行 1 アイテムの NDJSON。更新時は `.catalog.jsonl.tmp` へ書き出し `sync_all` 後に原子 `rename` する。

```json
{
  "schema": 1,
  "id": "wc-20261031-0142-a9k2",
  "title": "SQLite FTS5 trigram で日本語全文検索を組む",
  "url": "https://zenn.dev/example/articles/sqlite-fts5-trigram",
  "host": "zenn.dev",
  "format": "html",
  "path": "clips/2026/10/31/0142-sqlite-fts5/",
  "saved_at": "2026-10-31T01:42:00Z",
  "updated_at": "2026-11-02T14:02:00Z",
  "size_bytes": 421888,
  "excerpt": "形態素解析を使わずに、3文字単位の索引で日本語の部分一致を高速に返す構成…",
  "link_only": false,
  "pages": null,
  "duration_sec": null,
  "dimensions": null,
  "children": []
}
```

- バンドル（`format: "bundle"`）の場合、`children` に順序付き配列で子ページメタ（`id`, `title`, `url`, `host`, `file`, `saved_at`, `size_bytes`, `excerpt`, `headings`）を保持する。

## 3. `state.db` スキーマ（SQLite WAL）

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id TEXT REFERENCES collections(id) ON DELETE SET NULL,
  raindrop_id INTEGER UNIQUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  host TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL CHECK (format IN ('html','pdf','image','video','epub','bundle')),
  path TEXT NOT NULL DEFAULT '',
  excerpt TEXT NOT NULL DEFAULT '',
  saved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  pages INTEGER,
  duration_sec INTEGER,
  dimensions TEXT,
  link_only INTEGER NOT NULL DEFAULT 0,
  collection_id TEXT REFERENCES collections(id) ON DELETE SET NULL,
  unread INTEGER NOT NULL DEFAULT 1,
  fav INTEGER NOT NULL DEFAULT 0,
  has_note INTEGER NOT NULL DEFAULT 0,
  quote_count INTEGER NOT NULL DEFAULT 0,
  trashed_at TEXT,
  trashed_by TEXT,
  raindrop_id INTEGER UNIQUE,
  sync_base_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_items_active_saved ON items(trashed_at, saved_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_collection ON items(collection_id) WHERE trashed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_items_flags ON items(unread, fav, has_note) WHERE trashed_at IS NULL;

CREATE TABLE IF NOT EXISTS tags (
  name TEXT PRIMARY KEY COLLATE NOCASE
);

CREATE TABLE IF NOT EXISTS item_tags (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  tag_name TEXT NOT NULL REFERENCES tags(name) ON DELETE CASCADE,
  PRIMARY KEY (item_id, tag_name)
);

CREATE TABLE IF NOT EXISTS markers (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  sort_order REAL NOT NULL,
  color TEXT NOT NULL CHECK (color IN ('amber','teal','violet','blue')),
  quote TEXT NOT NULL,
  anchor_kind TEXT NOT NULL CHECK (anchor_kind IN ('text_quote','pdf_rect','epub_cfi','image_region','manual')),
  anchor_json TEXT NOT NULL,
  anchor_label TEXT NOT NULL DEFAULT '',
  manual INTEGER NOT NULL DEFAULT 0,
  anchor_linked INTEGER NOT NULL DEFAULT 1,
  raindrop_highlight_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_markers_item_order ON markers(item_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_markers_color ON markers(color, item_id);

CREATE TABLE IF NOT EXISTS item_links (
  source_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (source_id, target_id),
  CHECK (source_id <> target_id)
);

CREATE INDEX IF NOT EXISTS idx_item_links_target ON item_links(target_id);

CREATE TABLE IF NOT EXISTS sync_conflicts (
  id TEXT PRIMARY KEY,
  item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
  raindrop_id INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('field_conflict','remote_deleted')),
  field_name TEXT,
  local_value TEXT,
  remote_value TEXT,
  local_updated_at TEXT,
  remote_updated_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ran_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok','partial','error')),
  summary TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);
```

## 4. `index.db` スキーマ（再構築可能 FTS5 trigram）

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS doc_corpus (
  doc_rowid INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  tags TEXT NOT NULL,
  quotes TEXT NOT NULL,
  note TEXT NOT NULL,
  body TEXT NOT NULL,
  content_hash TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(
  title,
  url,
  tags,
  quotes,
  note,
  body,
  content='doc_corpus',
  content_rowid='doc_rowid',
  tokenize='trigram'
);
```

### 短語（1〜2 文字）検索フォールバック規則

- 自由語トークンを Unicode スカラー値数（`term.chars().count()`）で判定する。
- `>= 3` 文字：`doc_fts MATCH ?`（FTS5 フレーズエスケープ済み）＋ `bm25(doc_fts, 10.0, 4.0, 5.0, 6.0, 5.0, 1.0)`。
- `1..2` 文字：`doc_corpus` に対するエスケープ済み `LIKE '%' || ? || '%' ESCAPE '\'` へ自動フォールバックし、30,000 件でも `catalog` 条件と併用して数十ミリ秒以内に応答する。

## 5. コンパニオン Markdown 往復仕様

### `<slug>_quotation.md`

```markdown
# SQLite FTS5 trigram で日本語全文検索を組む_quotation

> trigram トークナイザーは3文字未満の語を索引しないため、2文字の検索語は LIKE へ切り替える。
<!-- wc:id=mk-0912 color=amber order=10 anchor=§2「短い語の扱い」 -->

---

> 索引は本文の約3倍の容量になるが、30,000件規模ならローカルで十分に扱える。
<!-- wc:id=mk-0913 color=teal order=20 anchor=§3「容量」 -->
```

- UI クリップボードコピー（`Markdown をコピー`）時は `<!-- wc:... -->` 行を取り除いた純粋 Markdown を出力する。
- Viewer UI 上では先頭 `# ..._quotation` H1 は非表示とする（`REQ-INSP-03`）。

### `<slug>_note.md`

```markdown
# SQLite FTS5 trigram で日本語全文検索を組む_note

## 実装メモ

- 2文字以下のクエリは `LIKE` へフォールバックする経路を先に実装

> [!NOTE]
> 30,000 件規模でも索引サイズはローカルに十分収まる。
```

- 先頭 `# ..._note` H1 はファイル保存・コピー時のみ付与し、Viewer の WYSIWYG キャンバス上では非表示とする（`REQ-INSP-04`）。
