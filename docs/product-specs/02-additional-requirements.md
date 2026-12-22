# 追加要件定義書（v1.0 — ADR-01〜10 ＆ Phase 0.5 スパイク実測反映版）

- **ステータス**：`Approved (v1.0)`（承認者：Product Owner / 承認日：2026-12-15 / 根拠：[08-phase05-spike-report.md](../design-docs/08-phase05-spike-report.md)）
- **参照**：決定事項正本 [05-decisions-adr.md](../design-docs/05-decisions-adr.md)

---

## 1. デュアルランタイム ＆ ブラウザー保証マトリクス（`REQ-DUAL`）

- **`REQ-DUAL-01` `[New Decision]` `[P0]`（ポート分離）**：UI・状態・ドメイン層から `@tauri-apps/*` への直接 import を禁止し、すべての I/O を `BackendPort` と `RuntimeCapabilities` で抽象化する（`scripts/check-architecture.mjs` で機械強制）。
- **`REQ-DUAL-02` `[New Decision: ADR-13]` `[P0]`（ビルド分離と Single-HTML 純度）**：Tauri 向け通常分割ビルド（`dist/`）と `vite-plugin-singlefile` による単独 HTML ビルド（`dist-singlehtml/mm-webclipviewer.html`）を分離し、Single-HTML は外部 `<script>`/`<link>`/フォント通信 0 件・`file://` 単独起動を機械検証する。
- **`REQ-DUAL-03a` `[New Decision: ADR-05/ADR-12]` `[P0]`（Single-HTML Portable mode：ポータブル閲覧・仮注記・差分書き出し）**：全主要ブラウザーで、埋め込みスナップショット（`window.__WEBCLIP_SNAPSHOT__`）または手動読込 JSONL/JSON の閲覧・検索・仮注記（タグ・お気に入り・既読・12 色マーカー・引用内メモ・独立メモ）を行え、編集結果を **差分パッチ（`.webclip-patch.json`）** または単体 Markdown としてエクスポートできる。Portable mode は単体 `.html` を開いただけの非接続状態とし、新規取り込み・URL/本文編集・リンク/バンドル/コレクション構造変更・原本バイナリ保存を永続操作として提供してはならない。これらは Workspace mode 接続時にのみ有効化するか、接続までのセッション限定下書きであることを操作前に明示する。差分パッチ UI は、パッチに入る注記・状態変更と、新規取り込み・URL/本文変更・完全削除・リンク/バンドル/コレクション構造変更などパッチ schema v1 の対象外変更を混同させず、検出した対象外件数と完全な持ち出し方法を明示する。
- **`REQ-DUAL-03b` `[New Decision: ADR-05]` `[P0]`（Desktop での差分パッチ再統合）**：Desktop 版は Single-HTML から書き出された `.webclip-patch.json` を取り込み、アイテム ID とタイムスタンプに基づく非破壊マージ（競合時は `.conflict-<ts>.md` 退避または選択 UI）で正本 `~/Webclip` へ再統合できる。
- **`REQ-DUAL-03c` `[New Decision: ADR-05/ADR-12]` `[P1]`（Single-HTML Workspace mode：ローカルフォルダ直開き）**：Chromium デスクトップ環境において File System Access API（`showDirectoryPicker`）で `~/Webclip` または隔離テストフォルダーを利用者が明示接続した場合のみ、Desktop と同じ `catalog.jsonl`・`clips/`・コンパニオン Markdown 構造を正本として閲覧・検索・注記・新規取り込み・編集できる。PDF・EPUB・画像・動画などの原本バイナリは `clips/YYYY/MM/DD/<id>-<slug>/original.<ext>` へ保存し、IndexedDB を原本バイナリの永続正本として使用してはならない。フォルダー未接続の Chrome/Edge および非対応ブラウザーは Portable mode として扱う。
- **`REQ-DUAL-04` `[New Decision: ADR-10]` `[P2]`（Desktop → Single-HTML 一括書き出し）**：Desktop 版から選択コレクション／検索結果を Single-HTML テンプレートへ埋め込んで 1 ファイルポータブルアーカイブを書き出す。
- **`REQ-DUAL-05` `[New Decision: ADR-05]` `[P0]`（ブラウザー別動作保証マトリクス）**：Single-HTML は以下の保証水準を明示し、非対応環境では `RuntimeCapabilities` に応じて安全に機能を制限・代替表示する。IndexedDB は注記下書き・設定・一時キャッシュに限定し、原本バイナリやコンテンツ正本の永続先として使わない。Chromium `file://` の IndexedDB は全ローカルファイル間でオリジン共有されるため、一時キャッシュを使う場合も DB 名を `mm-webclipviewer-v1-<snapshotId>` で名前空間分離する。

| ブラウザー / 環境            | Portable mode：閲覧・検索・MD/Patch 書出 (`P0`) | `file://` 下の IndexedDB 一時注記キャッシュ (`P0`・原本非対象)                  | Workspace mode：FS Access 直編集 (`P1`) | PDF/EPUB インライン閲覧 (`P1`)                                |
| ---------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------- |
| **Chrome / Edge（Desktop）** | 第一級保証                                      | 第一級保証（Phase 0.5 Chromium 実測確認済み・DB 名空間分離）                    | 第一級保証                              | 第一級保証（Phase 0.5 インライン `Blob` Worker 動作実証済み） |
| **Firefox（Desktop）**       | 第一級保証                                      | 制限確認の上で保証（非対応時はメモリー＋手動書出警告、Phase 4/7 実機確認）      | 非対応（UI 非表示）                     | ベストエフォート（Phase 4/7 実機確認）                        |
| **Safari（macOS / iOS）**    | 第一級保証                                      | `file://` opaque origin 制約あり（既定はメモリー＋書出誘導、HTTP 配信時は有効） | 非対応（UI 非表示）                     | Phase 4/7 macOS/iOS 実機確認の上で確定                        |
| **Chrome（Android）**        | 保証（狭幅 HUD・スワイプ含む）                  | Phase 4/7 実機確認（非対応時はメモリー＋手動書出誘導）                          | 非対応（UI 非表示）                     | Phase 4/7 実機確認                                            |

---

## 2. ローカル正本・投影・検索仕様（`REQ-DATA`）

詳細スキーマは [02-data-schema.md](../design-docs/02-data-schema.md)（v1.2）、検索仕様は [06-search-contract.md](../design-docs/06-search-contract.md) に定義する。

- **`REQ-DATA-01` `[New Decision]` `[P0]`（正本と投影・派生物の厳格分離）**：
  - **コンテンツ正本**：`catalog.jsonl`＋`clips/YYYY/MM/DD/<id>-<slug>/`（元ファイル・`article.md`・`assets/`）。
  - **人間可読注釈正本**：`<slug>_quotation.md`（12 色＋引用内メモ＋アンカーメタ含む）・`<slug>_note.md`。
  - **ローカル状態正本**：`state.db`（`collections`［システム固定 `unsorted` 含む］・`tags`・`item_tags`・`bundle_children`・`markers`・`item_links`・`trashed_at`・`sync_outbox`・`sync_conflicts`・`sync_history`・`app_settings`）。`state.db.items` のコンテンツ列（`title`/`url`/`path`/`excerpt`/`cover_path` 等）は **`catalog.jsonl` からの読取投影キャッシュ** と位置づける。
  - **完全派生物（再構築可能）**：`index.db`・`cache/`。
- **`REQ-DATA-02` `[New Decision]` `[P0]`（ID・ディレクトリ・slug 安定化規約）**：ID は `wc-YYYYMMDD-HHMM-<4文字base32>`（旧 `wc-YYYYMMDD-HHMM` 後方互換）。ディレクトリは `clips/YYYY/MM/DD/<id>-<slug>/` で統一し、作成後はタイトル変更しても物理パスを変更しない（リンク・Finder・引用参照の破損防止）。
- **`REQ-DATA-03` `[New Decision]` `[P0]`（原子書き込み・WAL・マイグレーション）**：ファイル更新は一時ファイル＋`sync_all`＋原子 `rename`。SQLite は `WAL` + `NORMAL` + `foreign_keys = ON`。スキーマ変更は `schema_migrations` / `PRAGMA user_version` による前方トランザクションマイグレーション（実行前に `state.db.bak` 自動作成）で行う。
- **`REQ-DATA-04` `[New Decision]` `[P0]`（論理ソフト削除一本化）**：ソフト削除は物理パスを移動せず `trashed_at` / `trashed_by` の論理フラグのみで表現する（引用・メモ・リンク・復元・Finder 参照を一切壊さない）。完全削除時のみ実ディレクトリ・SQLite 行・索引・キャッシュを消去する。
- **`REQ-DATA-05` `[New Decision]` `[P0]`（正規化バンドル子ページとカバーメタデータ）**：バンドル子ページは `state.db.bundle_children` に正規化し、選択・D&D 並び替え・子ページ別マーカー・検索を第一級サポートする。`cover_url` / `cover_path` / `thumb_path` / `media_meta_status` を保持し、サムネイル・解像度・再生時間・ページ数は取り込みワーカーで非同期抽出する。
- **`REQ-DATA-06` `[New Decision]` `[P0]`（TS／SQLite Two-Tier 検索一致契約）**：`index.db` は Phase 0.5 スパイクで確定した **Two-Tier 構造**（Tier 1：`doc_meta`＋`doc_meta_fts`＋2 文字専用 `doc_bigrams`、Tier 2：`doc_body`＋`doc_body_fts`）で `title / url / quotes / note / body / tags / excerpt`（バンドル子ページ含む）を NFKC＋小文字化正規化して索引化する。Single-HTML（TS）と Desktop（Rust/SQLite）は共通フィクスチャ `tests/fixtures/search-conformance.json` で同一結果を機械検証する。

---

## 3. 取り込み・重複・失敗処理・HTML 隔離・外部連携（`REQ-INGEST`）

詳細セキュリティ設計は [07-security-and-benchmarks.md](../design-docs/07-security-and-benchmarks.md) に定義する。

- **`REQ-INGEST-01` `[New Decision]` `[P0(手動/D&D) / P1(inbox 監視・Raindrop)]`（4 取り込み経路）**：手動 URL 追加、ローカルファイル D&D、`inbox/` 監視フォルダ、Raindrop 同期。
- **`REQ-INGEST-02` `[New Decision: ADR-07]` `[P0]`（重複 URL ポリシー）**：正規化 URL で重複判定。自動経路（Raindrop / `inbox/`）は既存引用・メモを非破壊保持しつつマージ更新、手動 URL 追加時は「既存を開く／本文再取得／別アイテム新規保存」を選択可能にする。
- **`REQ-INGEST-03` `[New Decision]` `[P0]`（取り込み失敗の安全な処理）**：認証壁・Paywall・HTTP 403/404・タイムアウト・上限超過ファイル（既定警告閾値 100MB）・破損 PDF/EPUB の場合、アプリをクラッシュさせず「リンクのみ保存＋失敗理由記録＋手動再試行」またはエラー通知で安全に退避する。
- **`REQ-INGEST-04` `[New Decision]` `[P0]`（ランタイム別 HTML 隔離・CSP）**：
  - **Tauri 2 Desktop**：アプリ本体と別オリジンのカスタムプロトコル（`webclip-clip://`）で配信し、HTTP レスポンスヘッダーに厳格 CSP（`script-src 'none'; object-src 'none'; connect-src 'none'`）を付与＋`sandbox=""`（IPC 露出ゼロ）。SVG／EPUB 内 HTML の active content（`<script>`, `on*`, `<foreignObject>` スクリプト）も取り込み・表示時に除去。
  - **Single-HTML**：DOMPurify 厳格サニタイズ＋`<iframe sandbox="">`（`allow-same-origin` も `allow-scripts` も付与しない）＋`<meta>` CSP（Phase 0.5 Playwright `file://` E2E 検証済み）。
  - テキスト選択によるマーカー作成は MD ビューを主面とし、隔離元 HTML ビューは原レイアウト参照専用とする（HTML ビュー内マーカーは Phase 4+ 検討）。
- **`REQ-INGEST-05` `[New Decision: ADR-09]` `[P0]`（外部エディター連携と編集競合保護）**：設定可能外部エディター（既定 OS デフォルト `.md` アプリ／任意 `mm_editor` コマンド）でコンパニオン MD を開く。未編集時の外部変更はファイル監視（debounce 300ms + SHA-256）で自動再読込し、Viewer 編集中に外部変更を検知した場合は警告バナーから「外部再読込（Viewer 側退避）」または「Viewer 上書き（外部側退避）」を選び、敗者側を `<name>.conflict-<timestamp>.md` へ必ず保存する。

---

## 4. Raindrop.io 双方向同期（`REQ-SYNC`）

詳細プロトコルは [03-raindrop-sync-spec.md](../design-docs/03-raindrop-sync-spec.md)（v1.1）に定義する。

- **`REQ-SYNC-01` `[New Decision: ADR-04]` `[P1(Test Token) / P2(OAuth 2.0)]`（認証と鍵管理）**：v1.1 は Test Token を OS Keychain（`keyring` クレート）へ保管し、`state.db`・設定 JSON・ログへ平文保存しない。v1.2 で OAuth 2.0（固定リダイレクト・リフレッシュ・401 再認証 UX）を追加する。
- **`REQ-SYNC-02` `[New Decision: ADR-01 / ADR-02 / ADR-08]` `[P1]`（全フィールド双方向同期と非破壊保証）**：
  - 双方向同期：`title`、`url`、`collection`（`unsorted ↔ -1` 含む階層）、`tags`、`fav`（`important`）、**ブックマーク `note` ↔ `_note.md`**（10,000 文字上限チェック）、**12 色 `highlights` ＋ハイライト内 `note` ↔ `markers`＋`_quotation.md`**。
  - ローカル専有：`unread`、`item_links`、バンドル構造、ローカル実ファイル（`file://` / `clips/`）。
- **`REQ-SYNC-03` `[New Decision: ADR-03]` `[P1]`（削除・完全削除と定期照合）**：通常削除（ゴミ箱移動）と復元は双方向同期。ローカル完全削除は確認ダイアログ明示のうえで Raindrop Trash（`-99`）からも完全削除。Raindrop 側での完全削除を定期全 ID 照合で検知した場合はローカル無断消去せず「要確認」へ隔離する。
- **`REQ-SYNC-04` `[New Decision]` `[P1]`（永続 Outbox とレート制御）**：ローカル変更は `state.db.sync_outbox` に永続化し、アプリ再起動・ネットワーク断・HTTP 429（120 req/min 制限）後も冪等に再試行・再開する。

---

## 5. 測定可能な非機能要件 ＆ バックアップ（`REQ-NFR`）

ベンチマーク条件・測定手順の詳細は [07-security-and-benchmarks.md](../design-docs/07-security-and-benchmarks.md)（v1.1）および [08-phase05-spike-report.md](../design-docs/08-phase05-spike-report.md) に定義する。

- **`REQ-NFR-01` `[New Decision]` `[P0]`（測定可能な 30,000 件 SLA — Phase 0.5 実測反映）**：合成 30,000 件ベンチマークデータセット（HTML 60%・PDF 15%・画像 10%・動画リンク 5%・EPUB 5%・バンドル 5%、約 647 MiB 生テキスト）に対し、以下を目標とする：
  - コールドスタート〜一覧初期描画：`< 1.0 秒` / ウォームスタート：`< 0.4 秒`（Apple Silicon 基準）
  - 仮想スクロール：`p95 フレーム時間 <= 16.7ms`（ドロップフレーム `< 1%`、DOM 行 `< 100`）
  - 3 文字以上検索（Stage 1 `doc_meta_fts`）：SQLite **p95 `< 25ms`**（Linux 2 vCPU 実測 `14.03ms`）、UI 反映込み `< 80ms`
  - 2 文字短語検索（Stage 1 `doc_bigrams`）：SQLite **p95 `< 10ms`**（Linux 2 vCPU 実測 `3.46ms`）
  - 1 文字短語検索（Stage 1 `doc_meta`）：SQLite **p50 `< 40ms`**（Linux 2 vCPU 実測 `35.44ms`）
  - Stage 2 本文補完（`doc_body_fts` / `doc_body`）：Stage 1 即時表示後に非同期追記（入力非阻害）
  - 差分索引更新：`< 200ms / 件`、全 30,000 件 2 段階再構築：**Phase A（メタ＋2-gram 検索可能化）`< 20 秒`**（Linux 2 vCPU 実測 `18.95s`）、**Phase B（`doc_body_fts` 全文本文）** は UI 非阻害ストリーミング構築、アイドルメモリー：`< 300 MB`
- **`REQ-NFR-02` `[New Decision]` `[P0]`（バックアップと完全復元）**：
  - クイックバックアップ（UI 設定「バックアップ → 書き出す」）：SQLite `VACUUM INTO` で `state.db` の整合スナップショットを保存。
  - 完全バックアップ／復元手順：`~/Webclip` の正本資産（`catalog.jsonl`・`clips/`・`notes/`・`quotes/`・`state.db`）の丸ごと退避・復元（`index.db` と `cache/` は復元後に自動再構築可能）をドキュメントおよび検証スクリプトで保証する。
- **`REQ-NFR-03` `[New Decision]` `[P0]`（自動テストのデータ安全性）**：自動テスト（Vitest / Rust / Playwright）は常に一時ディレクトリ（`tempfile` 等）で実行し、実ユーザーの `~/Webclip` へ一切アクセスしてはならない。
