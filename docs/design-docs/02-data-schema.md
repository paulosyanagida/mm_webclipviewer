# 02. ローカル正本ストレージ ＆ SQLite スキーマ設計（v1.1）

関連要件：`REQ-DATA-01`〜`REQ-DATA-06`、`REQ-NFR-01`〜`REQ-NFR-03`、ADR-01/02/03/08/09

---

## 1. 正本（SSOT）と投影・派生物の責務境界

| 格納先                                   | 役割                                                                                                                                                          | 正本 / 派生                                                                | 変更時の更新方向                                                                                |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `catalog.jsonl` ＋ `clips/**`            | クリップ実体ファイル・URL・保存日・サイズ・バンドル子ページ構成                                                                                               | **正本（コンテンツ）**                                                     | 取り込み・タイトル/URL/バンドル変更時に原子更新 → `state.db.items` / `bundle_children` へ投影   |
| `<slug>_quotation.md` / `<slug>_note.md` | 人間可読な引用（12 色＋引用内メモ）および独立メモ                                                                                                             | **正本（注釈）**                                                           | Viewer 編集・外部エディター編集の双方を SHA-256 監視で相互同期（競合時 ADR-09 退避）            |
| `state.db`                               | コレクション（システム `unsorted` 含む）・タグ・未読・お気に入り・マーカーアンカー・リンク・論理削除（`trashed_at`）・同期キュー（`sync_outbox`）・競合・設定 | **正本（ローカル状態）** ＋ **読取投影キャッシュ**（`items` コンテンツ列） | 状態変更は `state.db` を直接トランザクション更新。コンテンツ列は `catalog.jsonl` から再投影可能 |
| `index.db` / `cache/`                    | FTS5 trigram 全文索引・サムネイル WebP・PDF レンダリングキャッシュ                                                                                            | **完全派生物（再構築可能）**                                               | 破損・削除しても `catalog.jsonl` + `clips/**` + `state.db` から 100% 再生成                     |

---

## 2. ディレクトリ構成・ID・ファイル名安定化規約

```text
~/Webclip/
├─ catalog.jsonl                                      # コンテンツ正本目録（UTF-8 LF、1行1JSON）
├─ state.db                                           # ローカル状態正本＋読取投影 (SQLite WAL)
├─ index.db                                           # 派生検索索引 (SQLite WAL + FTS5 trigram)
├─ inbox/                                             # 取り込み監視キュー
├─ clips/
│  └─ YYYY/MM/DD/<id>-<slug>/                         # 例: clips/2026/10/31/wc-20261031-0142-a9k2-sqlite-fts5/
│     ├─ original.<ext>                               # 元ファイル (html/pdf/jpg/png/webp/epub/mp4)
│     ├─ article.md                                   # 変換済み Markdown 本文
│     ├─ cover.<ext>                                  # 取得済みローカルカバー画像（任意）
│     ├─ assets/                                      # ローカル化画像・スタイル資産
│     ├─ pages/                                       # バンドル子ページ格納（bundle 形式のみ）
│     │  └─ <child_id>.{html,md}
│     ├─ <file_stem>_quotation.md                     # 引用コンパニオン MD
│     └─ <file_stem>_note.md                          # 独立メモコンパニオン MD
├─ notes/<id>/<file_stem>_note.md                     # リンクのみアイテム用メモ（同位置の `*_quotation.md` は pre-TD-12 互換配置。現行は書き込まず昇格・移行時に救済）
├─ quotes/<id>/<file_stem>_quotation.md               # リンクのみアイテム用引用（現行の正規書込先）
├─ .webclip-migrations/link-only-promotion/<id>.json  # 昇格中断再開用の一時ジャーナル（正本ではなく完了後削除）
├─ .webclip-migrations/link-only-promotion/archived/<id>/  # 昇格で退避した旧注記の安全アーカイブ（完全削除時に除去）
└─ cache/
   └─ thumbs/<id>.webp                                # 再生成可能な一覧サムネイルキャッシュ
```

### ID・Slug・パス不変規約

- **アイテム ID**：`wc-YYYYMMDD-HHMM-<4文字base32>`（例：`wc-20261031-0142-a9k2`）。旧 `wc-YYYYMMDD-HHMM` 形式も読取互換とする。
- **Slug 生成規則**：タイトルを Unicode NFC 正規化 → ファイルシステム禁止文字（`/ \ : * ? " < > |` および制御文字）を `-` へ置換 → 連続ハイフン縮約 → 最大 48 文字で切り詰め → OS 予約名（`CON`, `NUL` 等）回避。
- **パス不変性**：一度作成した `<id>-<slug>` ディレクトリおよび `<file_stem>` は、ユーザーが後から記事タイトルを変更しても**リネームしない**（Finder 参照・リンク・外部エディター・同期パスの破損を防止）。
- **ソフト削除の物理配置（論理フラグ一本化）**：ソフト削除中（ゴミ箱内）は物理ディレクトリを移動しない（`.trash/` への物理移動は廃止）。`state.db.items.trashed_at` / `trashed_by` のみで論理削除を表現し、完全削除時のみディレクトリ・SQLite 行・索引・キャッシュを一括消去する。

### リンクのみ → 本文あり昇格時の注記移行規約（2026-12-17 1A）

- 移行対象は `<file_stem>_note.md` と `<file_stem>_quotation.md`。リンクのみ引用の現行書込先はスキーマ正本位置 `quotes/<id>/`（TD-12 解消済み）。`notes/<id>/` の `<file_stem>_quotation.md` は pre-TD-12 互換位置であり、現行実装はそこへ書き込まないが、昇格・移行時の救済は `quotes/<id>/`・`notes/<id>/` の両方を読む。旧 `file_stem` を持つファイルも suffix 走査で拾い、内容が失われないことを優先する。
- `catalog.jsonl`・`state.db` の参照先を変更する前に `.webclip-migrations/link-only-promotion/<id>.json` を原子書き込みし、移行先・旧候補・状態を記録する。ジャーナルは中断再開のための派生情報であり、正本ではない。`has_note` 投影、昇格入力のタグ反映、最終 `index.db` 同期が完了するまで削除しない。最終同期が失敗した場合は completed ジャーナルを残し、起動時再開で現在のタグ・注記を索引へ再投影してから退役する。
- 本文・原本・メモ・引用は新しい保存先へ原子書き込み後に読み戻して byte-for-byte で照合する。カタログ／状態投影前に中断した場合、リンクのみアイテムの旧パスは依然として利用者編集の正本である。再試行では準備コピーより旧パスの現在内容と削除を優先し、古い準備コピーは conflict コピーへ退避してからアクティブファイルを更新する。カタログ／状態投影の直前にも旧パスを再読し、投影前の削除で準備コピーを復活させず、投影前の編集を優先する。投影前に旧引用が消失した場合は、既に採用済みの marker 状態を conflict 保存のうえクリアし、後続の引用保存が削除済みファイルを再生成しないようにする。ファイルシステム上の同時編集を完全に直列化できないため、この再読は競合窓を最小化する保護であり、後続の冪等救済でも新しい旧パス内容を再度照合する。
- 新旧の内容が異なる場合はアクティブ側を上書きせず、旧内容を `<stem>_<kind>.conflict-promotion-<timestamp>.md` として保存する。引用コンパニオン Markdown は注釈正本なので、移行後のアクティブ引用ファイルを `state.db` のマーカーへ再投影し、後続の引用保存が状態だけからファイルを再生成して救済済み内容を消さないようにする。現行 Markdown 形式が表現できない `child_id` は、同じ marker ID が残る場合に限り既存状態から引き継ぐ。外部編集や破損により marker ID が同一ファイル内で重複する、または他アイテムの ID と衝突する場合は、内容を落とさず決定的な `-rescued-N` IDへ分離してから `state.db` へ投影し、起動を失敗させない。
- `markers.id` は item をまたぐ global primary key なので、救済後の ID を削除 Undo や patch で復元するときも、他 item が所有する行を上書き・移動しない。Desktop の単件 `upsert` は所有者確認を SQLite immediate transaction 内の書き込みと原子化し、共有ワークスペースへの同時書込で所有者と内容が分岐しない。Desktop と Single-HTML の双方で、単件復元は未使用の `-restored-N`、コンパニオン採用は決定的な `-rescued-N` へ内容を分離し、引用本文とメモを残す。採用ファイル内の全 original marker ID を採番前に予約し、重複 ID の救済先が後続の正当な ID を消費しない。Single-HTML の marker 置換でも入力全体の original ID を同じく予約する。patch 復元で他 item が元 ID を所有する場合は `patch-rescue-<hex(item ID)>-<hex(base marker ID)>-<hex(created)>-<attempt>` を使う。`hex(...)` は UTF-8 バイト列の小文字 hex で、ID 自体から救済由来を検証できる。patch 内の全 original marker ID を適用前に予約し、後続の正当な marker を生成 ID で消費しない。同じ patch の再適用では、元 ID が後から空いている場合でも、対象 item にある同じ item・base ID・created の救済 ID を `created` 値と照合して先に再利用し、増殖させない。由来が一致しない既存 ID は無関係な引用として上書きしない。
- `catalog.jsonl` 書き込みと `state.db` 投影の成功をジャーナルへ記録した後にだけ旧ファイル掃除へ進む。掃除では旧ファイルを元パスで直接削除せず、`.webclip-migrations/link-only-promotion/archived/<id>/` へ原子 rename して退避する。rename 前に現在 bytes を読み、アクティブ注記または conflict コピーへ保全できない場合は退避を中止する。rename 後にも退避 bytes を再照合し、外部エディターが開いたままの inode への遅延書込を失わないため、この安全アーカイブは移行後も保持し、アイテム完全削除時にだけ除去する。外部エディターが元パスへファイルを作り直した場合はそれを削除せず、次回の冪等救済で conflict 照合する。
- 途中終了後は同一 ID・同一移行先で冪等に再開し、既に昇格済みの項目は起動時に同じ照合手順で救済する。読めない・形式不正なジャーナルはワークスペース起動を妨げず、証跡として残す。未投影アイテムのジャーナルは、対象パスがそのアイテム ID 専用の `clips/.../<id>-.../` であることを検証できない限り再開しない。項目行に既存パスがある場合はその完全一致だけを信頼し、未投影パスでは項目行を実在証拠として完全な `<id>-...` leaf を検証し、既存項目 ID と hyphen 接続で prefix 関係にある曖昧な所有は fail-closed で残す。この trusted-row 経路では旧 suffix なし ID も読取互換の対象とする。symlink または symlink を含む親ディレクトリ配下の候補は救済・削除対象から除外し、ワークスペース外を読み書きしない。起動時の昇格ジャーナル再処理でも、注記保存先ファイルそのものまたは親 chain に symlink がある場合、あるいは保存先が通常ファイルとして安全でない場合は再開を試みず、ジャーナルを証跡として残したままワークスペース起動を継続する。完全削除では削除対象パスの末尾区切りを除去してから leaf を `symlink_metadata` で検査し、クリップ／注記ディレクトリの symlink を辿らず、中断ジャーナルに記録された対象 ID 専用の準備先も検証した上で除去する。ジャーナルが読めない・形式不正・項目 ID / 対象パス検証に一致しない場合は、準備先を安全に確認できないためジャーナルを残す。検証済みの準備先を除去できなかった場合もジャーナルを回復証跡として残し、準備先が検証済みで残っていない場合にだけ削除する。項目行が完全削除で消えた後に残った有効ジャーナルは、起動時にジャーナルファイル名・完全な生成 ID（suffix なし旧形式は orphan では証拠不足のため残す）・パス日付・leaf 所有・既存項目 ID との prefix 非衝突を再検証し、no-follow の準備先掃除だけをベストエフォートで再試行する。起動時・purge 実行時のいずれでも親 symlink が切れている間は対象不存在とみなさずジャーナルを残し、準備先そのものが symlink の場合はリンク本体だけを外してリンク先を残す。

---

## 3. `catalog.jsonl` スキーマ（v1.1）

更新時は同一ディレクトリに `.catalog.jsonl.tmp` を書き出し `sync_all()` 後に原子 `rename` する。

```json
{
  "schema": 1,
  "id": "wc-20261031-0142-a9k2",
  "title": "SQLite FTS5 trigram で日本語全文検索を組む",
  "url": "https://zenn.dev/example/articles/sqlite-fts5-trigram",
  "host": "zenn.dev",
  "format": "html",
  "path": "clips/2026/10/31/wc-20261031-0142-a9k2-sqlite-fts5/",
  "file_stem": "sqlite-fts5-trigram",
  "saved_at": "2026-10-31T01:42:00Z",
  "updated_at": "2026-11-02T14:02:00Z",
  "size_bytes": 421888,
  "excerpt": "形態素解析を使わずに、3文字単位の索引で日本語の部分一致を高速に返す構成…",
  "cover_url": "https://zenn.dev/og/sqlite-fts5.png",
  "cover_path": "clips/2026/10/31/wc-20261031-0142-a9k2-sqlite-fts5/cover.png",
  "link_only": false,
  "pages": null,
  "duration_sec": null,
  "dimensions": null,
  "children": []
}
```

- バンドル（`format: "bundle"`）の場合、`children` に順序付き配列で子ページ正本メタ（`id`, `title`, `url`, `host`, `file_rel_path`, `saved_at`, `updated_at`, `size_bytes`, `excerpt`, `headings`）を保持し、`state.db.bundle_children` へ投影する。

---

## 4. `state.db` スキーマ（v1.1 — SQLite WAL）

### 4.1 マイグレーション方針

- `PRAGMA user_version` と `schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, description TEXT NOT NULL)` で管理する。
- アプリ起動時に現在バージョン `< 最新バージョン` の場合、① `state.db.bak-v<old>-<ts>` を `VACUUM INTO` で自動退避 → ② 単一トランザクション内で前方マイグレーション実行 → ③ 失敗時はロールバックして起動エラー＋復旧案内を表示する。

### 4.2 DDL（v1.1）

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL,
  description TEXT NOT NULL
);

-- コレクション（システム固定 unsorted ↔ Raindrop Unsorted _id=-1 を含む: ADR-08）
CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id TEXT REFERENCES collections(id) ON DELETE SET NULL,
  raindrop_id INTEGER UNIQUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO collections (id, name, parent_id, raindrop_id, sort_order, is_system, updated_at)
VALUES ('unsorted', '未分類', NULL, -1, 0, 1, '1970-01-01T00:00:00Z');

-- アイテム（コンテンツ列＝catalog.jsonl からの読取投影キャッシュ、状態列＝state.db 正本）
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  -- [Projection from catalog.jsonl]
  title TEXT NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  canonical_url TEXT NOT NULL DEFAULT '',
  host TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL CHECK (format IN ('html','pdf','image','video','epub','bundle')),
  path TEXT NOT NULL DEFAULT '',
  file_stem TEXT NOT NULL DEFAULT '',
  excerpt TEXT NOT NULL DEFAULT '',
  cover_url TEXT,
  cover_path TEXT,
  thumb_path TEXT,
  media_meta_status TEXT NOT NULL DEFAULT 'ready' CHECK (media_meta_status IN ('pending','ready','failed')),
  saved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  pages INTEGER,
  duration_sec INTEGER,
  dimensions TEXT,
  link_only INTEGER NOT NULL DEFAULT 0,
  -- [State SSOT]
  collection_id TEXT NOT NULL DEFAULT 'unsorted' REFERENCES collections(id) ON DELETE SET DEFAULT,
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
CREATE INDEX IF NOT EXISTS idx_items_canonical_url ON items(canonical_url) WHERE trashed_at IS NULL AND canonical_url <> '';

-- 正規化バンドル子ページ（選択・D&D並替・個別注釈・検索の第一級エンティティ）
CREATE TABLE IF NOT EXISTS bundle_children (
  id TEXT PRIMARY KEY,
  bundle_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  host TEXT NOT NULL DEFAULT '',
  file_rel_path TEXT NOT NULL,
  excerpt TEXT NOT NULL DEFAULT '',
  headings_json TEXT NOT NULL DEFAULT '[]',
  saved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 1,
  fav INTEGER NOT NULL DEFAULT 0,
  trashed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_bundle_children_order ON bundle_children(bundle_id, sort_order) WHERE trashed_at IS NULL;

CREATE TABLE IF NOT EXISTS tags (
  name TEXT PRIMARY KEY COLLATE NOCASE
);

CREATE TABLE IF NOT EXISTS item_tags (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  tag_name TEXT NOT NULL REFERENCES tags(name) ON DELETE CASCADE,
  PRIMARY KEY (item_id, tag_name)
);

-- マーカー（Raindrop 互換 12 色 + 引用内メモ note: ADR-01 / ADR-02）
CREATE TABLE IF NOT EXISTS markers (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  child_id TEXT REFERENCES bundle_children(id) ON DELETE CASCADE,
  sort_order REAL NOT NULL,
  color TEXT NOT NULL CHECK (color IN (
    'yellow','orange','red','pink','purple','indigo',
    'blue','cyan','teal','green','brown','gray'
  )),
  quote TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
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

-- 永続同期送信キュー（アプリ再起動・429・ネットワーク断からの冪等再開用）
CREATE TABLE IF NOT EXISTS sync_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('collection','item','marker','note')),
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert','trash','restore','purge')),
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_outbox_due ON sync_outbox(next_retry_at, id);

CREATE TABLE IF NOT EXISTS sync_conflicts (
  id TEXT PRIMARY KEY,
  item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
  raindrop_id INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('field_conflict','remote_deleted','note_truncated')),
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

- **カバー／メディアメタデータ抽出タイミング**：取り込み直後は `media_meta_status = 'pending'` で即一覧表示し、バックグラウンドワーカーが OGP カバー取得・サムネイル WebP 化・画像解像度／PDF ページ数／動画長抽出を完了した時点で `ready`（失敗時は `failed`）へ更新する。

---

## 5. `index.db` スキーマ（v1.2 — Phase 0.5 スパイク確定 Two-Tier FTS5 ＋ 2-gram）

Phase 0.5 スパイク 1（30,000 件 / 647.1 MiB 実測：[08-phase05-spike-report.md](./08-phase05-spike-report.md)）により、単一表では `body` オーバーフロー頁走査と頻出語 `bm25` 採点が SLA `<50ms` を超過することが判明したため、**軽量メタ層（Tier 1：`doc_meta` + `doc_meta_fts` + `doc_bigrams`）** と **本文層（Tier 2：`doc_body` + `doc_body_fts`）** へ分離する。

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA cache_size = -65536;
PRAGMA temp_store = MEMORY;

-- Tier 1: 高速メタデータ本体（body オーバーフロー頁を混在させない）
CREATE TABLE IF NOT EXISTS doc_meta (
  doc_rowid INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  quotes TEXT NOT NULL,
  note TEXT NOT NULL,
  tags TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  content_hash TEXT NOT NULL
);

-- Tier 1: 2 文字短語専用転置表（30,000 件で p95 3.46ms / 約 95 MiB）
CREATE TABLE IF NOT EXISTS doc_bigrams (
  gram TEXT NOT NULL,
  priority INTEGER NOT NULL,
  item_id TEXT NOT NULL,
  PRIMARY KEY (gram, priority, item_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_doc_bigrams_item ON doc_bigrams(item_id);

-- Tier 1: メタ 6 列 FTS5 trigram（30,000 件で構築 5.3s / 32 MiB / p95 14.0ms）
CREATE VIRTUAL TABLE IF NOT EXISTS doc_meta_fts USING fts5(
  title,
  url,
  quotes,
  note,
  tags,
  excerpt,
  content='doc_meta',
  content_rowid='doc_rowid',
  tokenize='trigram'
);

-- Tier 2: 本文隔離テーブル ＋ FTS5 trigram（バンドル時は非削除子ページ連結）
CREATE TABLE IF NOT EXISTS doc_body (
  doc_rowid INTEGER PRIMARY KEY REFERENCES doc_meta(doc_rowid) ON DELETE CASCADE,
  body TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS doc_body_fts USING fts5(
  body,
  content='doc_body',
  content_rowid='doc_rowid',
  tokenize='trigram'
);
```

- 格納時に全テキストを Unicode NFKC＋小文字化で正規化し、TypeScript 検索エンジンと完全一致させる。
- Stage 1（`doc_meta_fts`：`bm25(10.0, 8.0, 6.0, 5.0, 2.0, 1.0)`、2 文字時は `doc_bigrams`、1 文字時は `doc_meta` `LIKE`）を即時返却し、Stage 2（`doc_body_fts` / `doc_body`）で本文一致を追記マージする。
- `quotes` 列には各マーカーの `quote` 本文と引用内メモ `note` の双方を連結格納する（ADR-02 反映）。

---

## 6. コンパニオン Markdown 往復仕様（v1.1 — 12 色 ＋ 引用内メモ対応）

### `<file_stem>_quotation.md`

```markdown
# SQLite FTS5 trigram で日本語全文検索を組む_quotation

> trigram トークナイザーは3文字未満の語を索引しないため、2文字の検索語は LIKE へ切り替える。
<!-- wc:id=mk-0912 color=yellow order=10 anchor=§2「短い語の扱い」 -->

短い語は 30,000 件ベンチで優先走査方式を検証する。

---

> 索引は本文の約3倍の容量になるが、30,000件規模ならローカルで十分に扱える。
<!-- wc:id=mk-0913 color=teal order=20 anchor=§3「容量」 -->
```

- 引用直後の `<!-- wc:... -->` に ID・12 色名・順序・アンカーを保持し、その次の空行を挟んだ非引用段落を **引用内メモ（`markers.note`）** として往復シリアライズする（ADR-02）。単独行の `---` は、直後の引用ブロックにメタデータが続く場合だけ次引用の境界とする。外部編集で引用行が Markdown 相当の 0〜3 スペースで字下げされていても引用として読むが、4 スペース以上で字下げされた `---` はコード行なので境界にしない。引用内メモ中の水平線は分割せず、バッククォート／チルダの fenced code block の中にある `---` も境界にしない。バッククォート fence の info string にバッククォートを含む行は fence 開始とみなさず、終了 fence は同種・同長以上で後ろが空白だけの行に限る。list item 内で開始した fence の字下げは項目本文の開始桁を基準にし、本文開始桁は入れ子 list ごとに保持して、字下げが戻ったときは抜けた子階層だけを取り除き親階層を復元する。タブは 4 列タブストップへ展開した表示桁で比較し、文字列の切り出し位置は元のオフセットを使う。list 追跡では、同じ `-` / `_` / `*` が空白を挟んで 3 個以上並ぶ行を水平線として list marker より優先する。引用境界と確定した `---` でブロックを閉じた後は、次引用へ list 階層を持ち越さない。list の外へ戻った行以降へ fence 状態を持ち越さない。メタデータのない旧形式引用は引用行だけで終端または次境界まで続く場合に限り引用として読む。引用風の行に本文が続く曖昧な入力は、勝手に別引用へ変換せず元メモ内の記述として保持する。
- ファイルだけに存在する引用を `state.db` へ採用するとき、アクティブファイルが現在の marker 状態をシリアライズした bytes と完全一致する場合は再解析・状態置換を行わず、既存 ID・順序・メモ全文・`child_id` をそのまま保持する。一致しない場合だけ構造とメタデータを確認して採用する。
- `Markdown をコピー` 実行時は `<!-- wc:... -->` メタコメント行を除去した純粋 Markdown をクリップボードへ出力する。
- 旧 4 色名（`amber` → `yellow`、`violet` → `purple`）は読み込み時に自動正規化する。

### `<file_stem>_note.md`

```markdown
# SQLite FTS5 trigram で日本語全文検索を組む_note

## 実装メモ

- 2文字以下のクエリはベンチ結果に基づいて経路選択する

> [!NOTE]
> 30,000 件規模でも索引サイズはローカルに十分収まる。
```

- 先頭 `# <title>_note` H1 はファイル保存・コピー時のみ付与し、Viewer の WYSIWYG キャンバス上では非表示とする。
- Raindrop ブックマーク本体の `note`（最大 10,000 文字）との双方向同期時は、先頭 H1 を除いた本文をやり取りする（ADR-02）。
- アクティブまたは旧形式救済候補の `_note.md` が不正 UTF-8 な場合は、ワークスペース起動を失敗させず、bytes を conflict コピーとして保全した上で不正ファイルをアクティブ注記から外す。外す際は読み取った bytes の conflict 保全を確認してから canonical path を安全アーカイブへ原子 rename し、退避前に外部エディターの保存へ置き換わっていた場合は rename 後の bytes も conflict 保全する。旧形式が正本で有効な候補がない場合、古い準備コピーをアクティブな正本として残さない。無効 bytes を文字列化して破損したり、有効な別候補まで巻き込んで失わせたりしない。
