# 08. Phase 0.5 技術スパイク実測レポート ＆ 確定判断

- **実施日**：2026-12-15（UTC）
- **実行環境**：Linux VM（Ubuntu 24.04、2 vCPU Intel Xeon @ 2.30 GHz、7.8 GiB RAM、Node v22.23.5、Rust 1.100.0、Google Chrome Headless）
- **テスト安全性**：全スパイクは OS 一時ディレクトリ（`tempfile::tempdir()` / `os.tmpdir()`）上で実行し、実データ領域には一切触れていない。

---

## スパイク 1：30,000 件 SQLite FTS5 ＆ 1〜2 文字短語検索ベンチマーク

- **実行ハーネス**：[`src-tauri/crates/webclip-core/examples/bench_30k.rs`](../../src-tauri/crates/webclip-core/examples/bench_30k.rs)（決定論的シード `20261214`、形式比率 `html 60% / pdf 15% / image 10% / video 5% / epub 5% / bundle 5%`、総生テキスト **`647.1 MiB`**）
- **再現コマンド**：`cargo run --release --example bench_30k --manifest-path src-tauri/crates/webclip-core/Cargo.toml -- 30000`

### 実測結果（30,000 件 / 647.1 MiB 生テキスト）

| 方式 / 項目                                                             |   構築時間 |     索引容量 |         p50 |             p95 |          max | 判定                                          |
| ----------------------------------------------------------------------- | ---------: | -----------: | ----------: | --------------: | -----------: | --------------------------------------------- |
| ベースライン：単一表 `doc_corpus` + `doc_fts`（全 7 列）                |   142.65 s |  1,422.2 MiB |           — |               — |            — | 一括構築・容量とも重い                        |
| ベースライン：差分単件 `upsert`（50 回）                                |          — |            — |    12.81 ms |       191.14 ms |    268.02 ms | `<200ms` 境界付近                             |
| ベースライン：3 文字以上 FTS5（20 クエリ、最悪頻出語含む）              |          — |            — |    12.03 ms |   **226.47 ms** |    231.36 ms | 25,500 件同時ヒット語の `bm25` 全行採点が律速 |
| ベースライン：1〜2 文字全列 `LIKE`（8 クエリ）                          |          — |            — |   523.30 ms | **1,441.46 ms** |  1,441.46 ms | **不合格（SLA 超過 28 倍）**                  |
| **案 A**：`doc_meta`／`doc_body` 分離 Stage 1（1〜2 文字 `LIKE`）       |    42.62 s |    668.1 MiB |    35.44 ms |        52.15 ms |     52.15 ms | オーバーフロー頁回避で 28 倍高速化            |
| **案 B**：メタ 2-gram 転置表 `doc_bigrams`（`WITHOUT ROWID`、3.12M 行） |    13.63 s |     94.8 MiB | **1.32 ms** |     **3.46 ms** |  **3.46 ms** | **2 文字クエリを 417 倍高速化**               |
| **採用：Two-Tier Stage 1 `doc_meta_fts`（メタ 6 列 FTS5）**             | **5.32 s** | **32.2 MiB** | **2.75 ms** |    **14.03 ms** | **15.66 ms** | **SLA `<50ms` を全クエリで余裕合格**          |

### 確定した設計判断（`webclip-core/src/index.rs` へ即時実装済み）

1. **Two-Tier 索引構造を採用**：`doc_meta`（`title, url, quotes, note, tags, excerpt`）＋ `doc_meta_fts`（trigram）＋ `doc_bigrams`（2 文字メタ転置表 `WITHOUT ROWID`）を軽量な Tier 1 として、`doc_body` ＋ `doc_body_fts`（trigram）を独立した Tier 2 へ分離する。
2. **2 段階検索（Stage 1 即時＋Stage 2 本文非同期）**：
   - **3 文字以上**：`doc_meta_fts` を即時実行（**p95 `14.03ms`**）、件数が `limit` 未満または本文拡張時に `doc_body_fts` を非同期追記。
   - **2 文字**：`doc_bigrams` を即時実行（**p95 `3.46ms`**）＋必要に応じ `doc_body` 非同期追記。
   - **1 文字**：コンパクトな `doc_meta` のみ `LIKE`（**p50 `35.44ms`**）＋必要に応じ `doc_body` 非同期追記。
3. **2 段階バックグラウンド再構築（SLA 見直し）**：647 MiB の日本語 trigram 全文一括構築を 30 秒以内に終わらせる旧 SLA は非現実的だったため、**Phase A（全 30,000 件のメタ＋2-gram 検索可能化）を `< 20 秒`（Linux 2 vCPU 実測 `18.95s` / Apple Silicon 見込み `< 8s`）**、**Phase B（`doc_body_fts` 全文本文索引）を UI 非阻害のストリーミング構築**へ改定する。

---

## スパイク 2：Single-HTML `file://` 隔離・CSP・インライン Blob Worker・ストレージ実測

- **実行ハーネス**：[`e2e/spike-singlehtml-security.spec.ts`](../../e2e/spike-singlehtml-security.spec.ts)（Playwright Google Chrome Headless、`file://` 起動）

### 実測結果（Chromium `file://`）

| 検証項目                                                              | 結果           | 実測詳細                                                                                                                                                                                                                  |
| --------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<iframe sandbox="" referrerpolicy="no-referrer" srcdoc>` ＋ Meta CSP | **PASS**       | `<script>`, `<img onerror>`, `<svg onload>`, `javascript:` URL, 外部画像 `https://evil.invalid/pixel.png`, 外部 CSS `@import` を **100% 遮断**（外部通信 `0 件`、`__XSS_PWNED === undefined`）。正常 HTML 本文は描画成功  |
| インライン `Blob` URL Web Worker（PDF.js Worker 機構）                | **PASS**       | `file://` 下で `new Worker(URL.createObjectURL(new Blob(...)))` が起動し `postMessage` 往復成功（`blobWorkerOk: true`）                                                                                                   |
| `file://` 下の `indexedDB` / `localStorage` / `showDirectoryPicker`   | **計測完了**   | Chromium `file://` では `origin: "file://"`, `indexedDbOk: true`, `localStorageOk: true`, `hasShowDirectoryPicker: true` を確認                                                                                           |
| パッケージ容量確認（`pdfjs-dist@6.5.438`）                            | **注意点特定** | unpacked `37.6 MB`（全 CMap／標準フォント込み）。Single-HTML 内包時は `pdf.min.mjs`＋インライン `pdf.worker.min.mjs`＋日本語最小 CMap のみに厳選し、合計 `<= 5 MiB`（必要に応じて PDF.js なし軽量プロファイル分離）とする |

### 確定した設計判断 ＆ 未検証境界

- Chromium `file://` は全ローカル HTML ファイルで `file://` オリジンを共有するため、IndexedDB データベース名は **`mm-webclipviewer-v1-<snapshotId>`** で名前空間分離する。
- **未検証（実機手動確認が必要）**：Safari macOS/iOS（`file://` opaque origin 制約）・Firefox Desktop・Chrome Android の実機挙動は Linux VM では計測不可のため、Phase 4/7 の実機受け入れチェックリストへ明記して混同しない。

---

## スパイク 3：コンパニオン Markdown 往復精度 ＆ WYSIWYG エディター選定

- **実装 ＆ テスト**：[`src/core/markdown/companion.ts`](../../src/core/markdown/companion.ts) / [`tests/companion-markdown.test.ts`](../../tests/companion-markdown.test.ts)（3/3 通過）
- **往復検証結果**：
  - `<file_stem>_quotation.md`：全 12 色・複数行引用・日本語アンカー・引用内メモ（ADR-02）・旧 4 色エイリアス（`amber→yellow`, `violet→purple`）・外部手書き追記（メタなし）の往復および再シリアライズ冪等性 **100% 合格**。クリップボードコピー時の `<!-- wc:... -->` 除去も確認。
  - `<file_stem>_note.md`：ディスク先頭 `# <title>_note` H1 の着脱、`##`/`###`、箇条書き、通常引用、**Obsidian 4 種コールアウト（`NOTE`/`TIP`/`WARNING`/`CAUTION`）**、コードフェンス内誤解釈防止の往復冪等性 **100% 合格**。

### WYSIWYG エディター候補比較（2026-12 npm 実測）

| 候補                                                                            | 最新版 / unpacked サイズ                      | 往復安全性                                                     | Single-HTML 適合 | 判定                        |
| ------------------------------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------- | ---------------- | --------------------------- |
| **CodeMirror 6 Live-Preview**（`@codemirror/view` + `state` + `lang-markdown`） | `6.44.3` / 計 `1.80 MB`（minified 約 150 KB） | **最高**（正本バッファが純粋 Markdown 文字列、AST 変換ロス 0） | **最良**         | **採用（`_note.md` 本命）** |
| TipTap v3 + ProseMirror（`@tiptap/core` + `starter-kit`）                       | `3.35.2` / 計 `3.40 MB`＋独自 MD シリアライザ | 中（コールアウト・日本語表の往復独自実装が必要）               | 中（バンドル増） | 不採用                      |
| Milkdown（`@milkdown/core`）                                                    | `7.25.0`＋ProseMirror＋Remark 依存群          | 中〜高（Remark 依存で大規模）                                  | 低（バンドル増） | 不採用                      |

- **確定方針**：Phase 2A の `_note.md` ライブエディターは **Obsidian 型の CodeMirror 6 Live-Preview**（非フォーカス行を Decoration で WYSIWYG 描画し、カーソル行で Markdown 構文を編集可能）を採用し、`_quotation.md` は `companion.ts` 駆動の構造化ブロックリストとして実装する。

---

## スパイク 4：Raindrop REST v1 契約・12 色・`note`・削除・429 モック検証

- **実装 ＆ テスト**：[`tests/spike-raindrop-contract.test.ts`](../../tests/spike-raindrop-contract.test.ts)（ローカル `node:http` Raindrop REST v1 モックサーバーに対する 3 結合テスト全通過）
- **検証済み契約**：
  1. Bearer Test Token 認証とログへのトークン非漏洩（ADR-04）。
  2. **12 色ハイライト**＋**ハイライト `note`** の非破壊往復、および `{ _id, text: "" }` による単一ハイライト削除（ADR-01/02）。
  3. **ブックマーク `note` 10,000 文字ガード**：超過時はリモートを切り詰めず送信保留し `note_truncated` 競合を記録（ADR-02）。
  4. **HTTP 429 リトライ ＆ 永続 `sync_outbox`**：429 受信時は outbox に残して `attempts` を加算し、次回フラッシュで冪等完了。
  5. **ゴミ箱 `-99`／復元／完全削除（`DELETE /raindrops/-99`）＆ 全 ID 照合**：リモート側完全削除を `remote_deleted` 競合として検出し、ローカル実体を保護（ADR-03）。Unsorted `_id = -1` 対応（ADR-08）。

### 実 Raindrop API スモーク確認チェックリスト（Phase 5 着手時に個人 Test Token で実機実施）

> 注記：上記はローカルモックサーバーでの契約検証であり、Raindrop 本番サーバーとの実通信は未実施。Phase 5 で以下 5 点をテスト用 Raindrop コレクション上で 1 回実測確認する：
1. `GET /rest/v1/user` が Test Token で `200` を返すこと。
2. 12 色すべてのハイライト＋`note` を `PUT /rest/v1/raindrop/{id}` で保存し、再取得で色・`note` が完全一致すること。
3. `{ _id, text: "" }` で単一ハイライトが削除されること。
4. `note` 10,001 文字送信時の実サーバー応答ステータスと上限挙動を確認すること。
5. `DELETE /rest/v1/raindrop/{id}`（Trash `-99` 移動）後に `DELETE /rest/v1/raindrops/-99`（`ids` 指定）で完全削除されること。
