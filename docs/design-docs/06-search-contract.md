# 06. 検索仕様（Truth Table ＆ Dual-Engine Conformance 契約）

関連要件：`REQ-LIST-01a`〜`01c`、`REQ-DATA-04`、`REQ-DATA-06`、`REQ-NFR-01`

Single-HTML（TypeScript 検索）と Desktop（Rust / SQLite FTS5 検索）の双方で**同一クエリに対し同一アイテム集合・同一並び順・同一一致理由を返す**ことを保証する正本仕様。共通テストフィクスチャ [`tests/fixtures/search-conformance.json`](../../tests/fixtures/search-conformance.json) を Vitest と `cargo test` の両方から実行して機械検証する。

---

## 1. クエリ構文 Truth Table

| 構文 / 入力                            | 評価規則                                                                                                         | 例                              | 期待挙動                                                 |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------- |
| **複数の自由語**                       | **AND**（すべて一致）                                                                                            | `SQLite 索引`                   | 両語を含む項目のみ一致                                   |
| **引用符付きフレーズ**                 | 空白を含む 1 トークン（AND 参加）                                                                                | `"trigram 索引"`                | 連続部分文字列として一致                                 |
| **同一演算子の複数指定：`type:`**      | **OR**                                                                                                           | `type:html type:pdf`            | `html` または `pdf`                                      |
| **同一演算子の複数指定：`col:`**       | **OR**                                                                                                           | `col:開発 col:Rust`             | `開発` または `Rust`                                     |
| **同一演算子の複数指定：`tag:`**       | **AND**                                                                                                          | `tag:rust tag:sqlite`           | `rust` と `sqlite` の両タグを保持                        |
| **同一演算子の複数指定：`is:`**        | **AND**                                                                                                          | `is:unread is:fav`              | 未読かつお気に入り                                       |
| **異なる演算子間の結合**               | **AND**                                                                                                          | `type:html tag:rust is:unread`  | すべてを満たす項目のみ一致                               |
| **`saved:<N>d` 境界**                  | `referenceDate`（ユーザー現地日付 00:00 基準、テスト時注入）から `0 <= diffDays <= N` の **閉区間（inclusive）** | `saved:3d`（基準 `2026-11-03`） | `2026-10-31`〜`2026-11-03` を含む（`2026-10-30` は除外） |
| **大文字・小文字 / 全角・半角**        | Unicode **NFKC** 正規化 ＋ ASCII 小文字化（`toLowerCase()`）で照合                                               | `ｆｔｓ５` / `FTS5` / `fts5`    | すべて同一語として一致                                   |
| **演算子値の引用符**                   | 空白入りコレクション名・タグ名に対応                                                                             | `col:"Design System"`           | `Design System` として解析                               |
| **未対応演算子**                       | エラー終了せず `unknown[]` に格納して警告チップ表示（フィルタ条件には加えない）                                  | `foo:bar type:pdf`              | `type:pdf` は有効、`foo:bar` は警告チップ                |
| **左ナビ・ツールバーフィルタとの結合** | 左ナビ選択 ∩ ツールバー（形式・タグ・色）∩ 検索クエリ                                                            | 左ナビ `未読` + `type:pdf`      | 未読かつ PDF                                             |

---

## 2. 一致対象フィールドと一致理由・重み優先順

自由語検索の対象は以下の 7 領域とし、先頭自由語が最初に一致した高優先フィールドを「一致理由」ラベルとする（`index.db` の `doc_fts` 列順・`bm25` 重みと完全一致）。

| 優先順 | 一致理由ラベル | 対象データ                                           | `doc_fts` 列 | `bm25` 重み |
| ------ | -------------- | ---------------------------------------------------- | ------------ | ----------- |
| 1      | `タイトル`     | `item.title`                                         | `title`      | `10.0`      |
| 2      | `URL`          | `item.host` + `item.url`                             | `url`        | `8.0`       |
| 3      | `引用`         | `markers[].quote` + `markers[].note`                 | `quotes`     | `6.0`       |
| 4      | `メモ`         | `<file_stem>_note.md` 本文（H1 除く）                | `note`       | `5.0`       |
| 5      | `本文`         | `article.md`（バンドル時は非削除子ページ全本文連結） | `body`       | `3.0`       |
| 6      | `タグ`         | `item.tags`                                          | `tags`       | `2.0`       |
| 7      | `抜粋`         | `item.excerpt`                                       | `excerpt`    | `1.0`       |

---

## 3. 1〜2 文字短語検索 ＆ Two-Tier 検索方式（Phase 0.5 スパイク確定）

30,000 件（647.1 MiB 生テキスト）実測（[08-phase05-spike-report.md](./08-phase05-spike-report.md)）により、単一表全列 `LIKE` は p95 `1,441ms`、頻出語 3 文字以上の全行 `bm25` も p95 `226ms` となることが判明したため、以下の **ハイブリッド Two-Tier 方式** を正式採用する：

| クエリ長       | Stage 1（即時応答：メタ 6 列）                           | Linux 2 vCPU 30k 実測             | Stage 2（本文補完：`body`）                              |
| -------------- | -------------------------------------------------------- | --------------------------------- | -------------------------------------------------------- |
| **3 文字以上** | `doc_meta_fts`（FTS5 trigram + `bm25(10,8,6,5,2,1)`）    | **p50 `2.75ms` / p95 `14.03ms`**  | `doc_body_fts`（FTS5 trigram、件数不足または非同期追記） |
| **2 文字**     | `doc_bigrams`（メタ 2-gram `WITHOUT ROWID`）             | **p50 `1.32ms` / p95 `3.46ms`**   | `doc_body` エスケープ `LIKE`（非同期追記）               |
| **1 文字**     | コンパクト `doc_meta` エスケープ `LIKE`（`body` 非接触） | **p50 `35.44ms` / p95 `52.15ms`** | `doc_body` エスケープ `LIKE`（非同期追記）               |

- 両ステージとも `item_id` 重複を除去してマージし、Single-HTML（TS 検索）と結果集合・決定論的並び順を一致させる。

---

## 4. ソート決定性規則

- 同値キー（例：同日 `saved_at`）のタイブレークは常に **`id DESC`** で決定論的に固定し、TS 実装と SQLite 実装で順序が揺れないようにする。
- `title-asc` / `title-desc` は日本語ロケール＋自然順（`ja`, `numeric: true`）を基準とする。

---

## 5. 索引ライフサイクル（ゴミ箱復元）

- ゴミ箱内アイテムは通常検索の対象外とし、この仕様を変えない。ゴミ箱内で救済・編集された注記は、復元確定時に対象 ID ごとの `index.db` ドキュメントへ反映する。
- `restore_items` は `state.db` の復元後に現在の本文・メモ・引用から索引を更新できた場合だけ成功とする。索引更新が失敗した場合はエラーを返し、対象 ID の `trashed_at` / `trashed_by` を直前値へ戻してゴミ箱から消えないようにする。再試行で同じ ID を冪等に upsert して重複・欠落を防ぐ。全件再構築や検索時の全件走査で回避しない。

---

## 6. ページ取得と暫定／確定契約（Slice 2C / 2D 共通）

30,000 件規模で全件 IPC 転送とページ外ファイルのディスク読込を排除するため、一覧・検索 API（`BackendPort.queryItemsPage` / Tauri IPC `query_items_page` / Rust `LibraryWorkspace::query_items_page`）は同一クエリ条件から件数と 1 ページ分の項目を同時に返す **`ListPage`** 契約を採用する。

| フィールド          | 型（TS / Rust）                                                          | 意味                                                                                                     |
| ------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `items`             | `readonly ListEntry[]` / `Vec<ListEntry>`                                | 要求範囲 `[offset, offset + limit)` の項目列（一覧行の `item.body` は空とし詳細は `getItem` で取得する） |
| `totalCount`        | `number` / `u64`                                                         | 同一フィルタ・検索条件に一致する総件数                                                                   |
| `offset`            | `number` / `usize`                                                       | 適用された開始位置（0 始まり）                                                                           |
| `limit`             | `number` / `usize`                                                       | 適用された 1 ページ上限件数（UI 初期取得は `50`、IPC 上限は `200`）                                      |
| `hasMore`           | `boolean` / `bool`                                                       | `offset + items.length < totalCount`                                                                     |
| `completeness`      | `'final' \| 'provisional'` / `QueryCompleteness`                         | 結果の確定状態（下表）                                                                                   |
| `provisionalReason` | `'index-rebuilding' \| 'body-index-pending' \| 'index-degraded'`（任意） | `completeness === 'provisional'` のときのみ設定される理由コード                                          |

### 暫定（`provisional`）と確定（`final`）の意味

| `completeness`    | 意味                                                                                                                                                                                   | Slice 2C での扱い                         | Slice 2D での扱い                                           |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------- |
| **`final`**       | メタ・本文・メモ・引用・構造フィルタの全層が整合した最新索引で評価済みであり、`totalCount` と `items` が確定値                                                                         | 常に `final` を返す                       | 索引構築・同期完了後に `final` へ遷移                       |
| **`provisional`** | 段階再構築（Phase A メタ＋2-gram 完了・Phase B 本文索引待ち等）や縮退中に返す暫定値。`totalCount`・`items` は増加または更新され得るため、UI は「該当なし」と確定表示せず暫定状態を示す | 型・状態・UI 受け皿を定義し安全に受け渡す | 再構築進捗と連携し、完了時に再クエリして `final` へ自動切替 |

### ページ境界・非 N+1・非ディスク走査の不変条件

- ページ連結の一致性：同一条件で `offset = 0, limit, 2*limit, ...` を連結した ID 列は、全件評価した単一クエリの ID 列と重複・欠落・順序差ゼロで一致する。
- ページ外非接触：自由語検索時でも `article.md`・`_note.md` のファイル読込は返却ページ内の項目（かつタイトル・URL・引用で既に一致理由が確定しない項目）のみに限定し、ページ外の本文ファイルを読まない。
- 非 N+1：候補行・タグ・マーカーの取得はバルク SQL で行い、候補件数に比例する SQL 発行を行わない。

### 一覧キャッシュと操作対象の分離（REQ-LIST-05 / REQ-KBD-02 / REQ-MGMT-02 / REQ-INGEST-02 / REQ-INSP-05）

- 全選択・Shift 範囲選択は一覧と同じ検索条件・順序の `queryItemIds` から ID を取得する。`findItemPositionsInQuery` はページ指定を無視し、各 ID の絶対位置（対象外は `null`）を入力順で返す。一覧更新後も条件に合うチェックだけを保持し、取り込み対象は該当行の取得後に選択する。
- Undo 用の変更前情報と完全削除の確認には `getItemsByIds` を使い、本文・原文 HTML を含まないメタデータを入力順に取得する。これらの ID・位置・メタデータ取得は IPC 1 メッセージにつき最大 200 件。200 件を超える範囲も検索評価は 1 回とし、Desktop は `stream_item_ids` で ID 列を分割送信する。全対象が確定するまで一括変更しない。
- `searchLinkCandidates` は一覧の絞り込み・ページとは独立に、タイトルとホストを正規化して部分一致で検索する。自分自身・ゴミ箱・リンク済みの送信先を除き、保存日降順で最大 10 件を返す。

### 2 段階バックグラウンド再構築と `provisional → final` 遷移契約（Slice 2D / TD-10）

- **起動非阻害**：Desktop 起動経路（`LibraryWorkspace::open_deferred_index_rebuild` / `WorkspaceState::open_at`）は `index.db` 欠損・空・中断マーカー（`index_meta.rebuild_state` が `in_progress_phase_a` / `in_progress_phase_b` / `failed`）を検知しても同期再構築で起動を止めず、`IndexRebuildPhase::Queued` で即時起動してバックグラウンド 2 段階ワーカー（`IndexRebuildCoordinator`）を開始する。
- **2 段階と検索完全性**：
  - **Phase A（`phase-a-meta`）**：3 本のバルク SQL でメタデータスナップショットを取得し、ロック外で `_note.md` 読込・NFKC 正規化・2-gram 抽出を行って `doc_meta` / `doc_meta_fts` / `doc_bigrams` をバッチ確定する。この間の自由語検索は `completeness: 'provisional'`・`provisionalReason: 'index-rebuilding'`、自由語なしの一覧・ソート・絞り込みは `state.db` のみで完結するため常に `completeness: 'final'`。
  - **Phase B（`phase-b-body`）**：Phase A 完了時点で全件のメタデータ＋2 文字検索が利用可能となり、本文（`article.md`）を件数・バイト上限（256 KiB）付きバッチで `doc_body` / `doc_body_fts` へストリーミング反映する。この間の自由語検索は `provisionalReason: 'body-index-pending'`。
  - **完了・失敗・部分縮退**：Phase B 完了後に再構築中の同時更新・完全削除を原子的に調停して `ready` へ遷移し、UI は自動再クエリで `final` へ切り替える。致命エラー時は `failed`（`canRetry: true`・自由語検索は `index-degraded`）を表示し、利用者の明示的な「再試行」操作で新世代の再構築を開始できる。単一ファイルの I/O 読取失敗は全体中断せず `degradedItems` へ計上して残りを継続する。
