# 追加要件定義書（UI モックアップ単独では決定できない仕様）

- **目的**：UI モックアップ（`mm_2.0_ui` v3.14.0）には表現されない実行環境、データ永続化、ファイルシステム正本、外部同期、セキュリティ、パフォーマンス、および **Tauri 2 デスクトップ＋Single-HTML スタンドアロン両立** の要件を正本定義する。

---

## 1. デュアルターゲット実行形態（`REQ-DUAL`）

本アプリは**単一のフロントエンドコードベース（React + TypeScript + Neutral Workspace DS）**から、以下の 2 形態をビルド・配布可能であることを必須条件とする。

1. **Desktop App（Tauri 2）**：macOS 主軸（将来 Windows/Linux 対応可）のネイティブデスクトップアプリ。Rust バックエンド（`mm-webclip-core`）＋SQLite FTS5＋ローカル FS＋OS Keychain＋ファイル監視＋Raindrop 双方向同期を備える主製品。
2. **Single-HTML App（Standalone `.html`）**：`vite-plugin-singlefile` により JS・CSS・SVG アイコン・全資産を **1 ファイルの自己完結 HTML（`dist-singlehtml/mm-webclipviewer.html`）** へ内包したポータブルアプリ。外部 CDN・外部フォント・外部スクリプトへの参照を一切持たず、ローカルディスクから `file://` で直接開いても完全動作する。

### 1.1 ランタイム別機能マトリクス

- **`REQ-DUAL-01`（ポート抽象化の徹底）**：UI 層・状態層・ドメイン層は `@tauri-apps/*` を直接 import してはならない。すべての外部 I/O は `BackendPort`（`src/core/ports/backend.ts`）を経由し、ビルド時／起動時に `TauriAdapter` と `SingleHtmlAdapter` を切り替える（アーキテクチャリントで機械強制）。
- **`REQ-DUAL-02`（ビルド分離）**：`vite-plugin-singlefile` は Tauri のアセット埋め込みと競合するため、Tauri 向けビルド（`pnpm build` → `dist/` の通常分割バンドル）と Single-HTML 向けビルド（`pnpm build:singlehtml` → `dist-singlehtml/mm-webclipviewer.html`）を完全に分離する。
- **`REQ-DUAL-03`（Single-HTML の 3 つの動作モード）**：
  1. **ローカルフォルダ接続モード（Chromium File System Access API）**：`showDirectoryPicker()` で手元の `~/Webclip` フォルダを直接開き、`catalog.jsonl`・`clips/`・`_quotation.md`・`_note.md` の閲覧・検索・編集書き戻しを行う。
  2. **ポータブルスナップショット／アーカイブモード**：HTML 内に埋め込まれた `window.__WEBCLIP_SNAPSHOT__`、またはドラッグ＆ドロップ／ファイル選択で読み込んだ `.jsonl`／ポータブル JSON／ZIP を IndexedDB に永続化し、インブラウザー検索（trigram＋部分一致）付きでオフライン閲覧・マーカー・メモ編集・エクスポートを行う。
  3. **デモ／検証モード**：同梱の軽量フィクスチャデータセットで起動し、Playwright E2E・UI リグレッション・デザイン確認を Tauri なしで実行可能にする。
- **`REQ-DUAL-04`（Desktop → Single-HTML 書き出し連携）**：Tauri デスクトップ版は、選択中のコレクション・検索結果・クリップ群を Single-HTML テンプレートへデータ埋め込みして「1 ファイル共有／長期保管用アーカイブ（`.html`）」として書き出せる機能を備える（Phase 6）。
- **`REQ-DUAL-05`（機能差異の明示とグレースフルデグレード）**：`RuntimeCapabilities` フラグにより UI は利用可能機能を判定する。Single-HTML で利用不可な OS 固有機能（`Finder で表示`、`エディターで開く`、`ファイル監視`、`OS Keychain`）は隠すか代替操作（例：Markdown ダウンロード／コピー、フォルダ再スキャン、任意トークン入力）へ安全にフォールバックする。

| 機能領域                                            | Tauri 2 Desktop                      | Single-HTML（FS Access）           | Single-HTML（Snapshot / IndexedDB） |
| --------------------------------------------------- | ------------------------------------ | ---------------------------------- | ----------------------------------- |
| 3 ペイン UI・全 19 画面・DS v3.14.0・Dark/Light     | 完全対応                             | 完全対応                           | 完全対応                            |
| 全文検索（日本語部分一致・演算子）                  | SQLite FTS5 trigram + LIKE           | インメモリー＋IndexedDB 索引       | インメモリー＋IndexedDB 索引        |
| HTML / MD / Split / 画像 / 動画 / バンドル閲覧      | 完全対応（カスタムプロトコル配信）   | 完全対応（Blob/Object URL）        | 埋め込み資産・リンクのみ対応        |
| PDF / EPUB 閲覧・マーカー                           | 完全対応（ローカル PDF.js / EPUB）   | 完全対応（インライン Worker）      | 埋め込み／読み込みファイル対応      |
| 引用 MD・メモ MD 編集＆永続化                       | ローカル `.md` 原子書き込み＋SQLite  | 許可フォルダ内 `.md` 書き込み      | IndexedDB 保存＋MD/JSON 書き出し    |
| Raindrop 双方向同期                                 | Rust HTTP＋OS Keychain＋定期同期     | 任意テストトークン手動同期（CORS） | 非対応（同期センターで案内）        |
| ファイル監視 / `Finder で表示` / `エディターで開く` | 完全対応（`notify` / OS ネイティブ） | 手動再スキャン / ダウンロード代替  | ダウンロード・コピー代替            |
| 30,000 件規模スケーラビリティ                       | SQLite＋仮想リスト（主対象）         | 数千件目安（仮想リスト）           | 埋め込みサイズ上限（推奨 <=50MB）   |

---

## 2. ローカル正本ストレージ仕様（`REQ-DATA`）

詳細スキーマは [docs/design-docs/02-data-schema.md](../design-docs/02-data-schema.md) に定義する。

- **`REQ-DATA-01`（正本と派生データの分離原則）**：
  - **正本（Human-readable & VCS/Backup-friendly）**：`catalog.jsonl`、`clips/YYYY/MM/DD/<id>-<slug>/`（元ファイル＋変換 MD＋添付アセット＋コンパニオン `<slug>_quotation.md` / `<slug>_note.md`）、およびアプリローカル状態としての `state.db`（タグ・コレクション・マーカーアンカー・リンク・同期メタ・ゴミ箱メタ）。
  - **派生キャッシュ（再構築可能）**：`index.db`（FTS5 全文検索索引）および `cache/`（サムネイル・PDF レンダリングキャッシュ）。これらは削除しても正本から 100% 再構築可能でなければならない。
- **`REQ-DATA-02`（アイテム ID 規約）**：
  - 形式：`wc-YYYYMMDD-HHMM-<4文字base32>`（例：`wc-20261031-0142-a9k2`。既存 `wc-YYYYMMDD-HHMM` 形式も後方互換として受理）。衝突防止と保存日時ソート性を両立する。
- **`REQ-DATA-03`（原子書き込みとクラッシュ耐性）**：
  - `catalog.jsonl`・`_quotation.md`・`_note.md` の更新はすべて「同一ディレクトリに一時ファイル書き出し → `fsync` → `rename`」の原子置換で行う。
  - SQLite（`state.db` / `index.db`）は `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;` を必須とする。
- **`REQ-DATA-04`（SQLite FTS5 trigram＋短語フォールバック）**：
  - `index.db` の仮想テーブルは `fts5(title, body, url, tags, quotes, note, tokenize='trigram')` を採用し、形態素解析辞書なしで日本語・英語の部分一致を実現する。
  - 検索トークンが **1〜2 文字** の場合、trigram で索引されないため自動的に `LIKE '%term%'` 経路へフォールバックする。
  - 順位付けは `bm25()`、一致箇所抽出は `snippet()` を使用し、一致フィールド優先順（タイトル → URL → 引用 → メモ → 本文 → タグ → 抜粋）で理由ラベルを返す。
- **`REQ-DATA-05`（コンパニオン Markdown の双方向整合）**：
  - 各アイテムフォルダ内に `<記事名サニタイズ>_quotation.md` と `<記事名サニタイズ>_note.md` を配置する（リンクのみアイテムは `notes/<id>/`・`quotes/<id>/` に配置）。
  - `_quotation.md` のファイル末尾（または各引用直下）に非侵入な HTML コメントメタデータ（`<!-- wc:id=mk-0912 color=amber anchor=... -->`）を保持し、外部エディター編集後の再読込でも色・アンカー・順序を極力復元する。「Markdown をコピー」時は純粋な `# <title>_quotation` + `> quote` + `---` 形式（メタコメント除去）を出力する。
  - 外部エディターによる変更はファイル監視（`notify`、debounce 300ms、SHA-256 ハッシュ比較）で検知し、Viewer が編集中でない場合は自動再読込、編集中に衝突した場合は外部変更バナーで解決を促す。
- **`REQ-DATA-06`（ゴミ箱とソフト削除の物理配置）**：
  - 削除操作（ソフト削除）では実ファイルを削除せず、`state.db` の `deleted_at` / `deleted_by` を立てて物理ディレクトリは保持（または `.trash/<id>/` へ原子移動）し、引用・メモ・リンクも復元可能に維持する。完全削除時のみディレクトリ・SQLite レコード・索引エントリ・キャッシュを一括消去する。

---

## 3. コンテンツ取り込み・変換・レンダリング安全性（`REQ-INGEST`）

- **`REQ-INGEST-01`（入力経路）**：以下の 4 経路から新規アイテムを取り込めること。
  1. `inbox/` 監視フォルダ（外部 Web クリッパー／ブラウザ拡張／CLI が配置した `.html`/`.md`/`.pdf`/`.epub`/画像／JSON マニフェストを自動処理）。
  2. アプリ内 URL 追加（コマンドパレット／「最初の1件を保存」／URL 貼り付けで取得→HTML 保存＋本文抽出 MD 化＋OGP サムネイル取得）。
  3. ローカルファイルのドラッグ＆ドロップ取り込み（PDF・EPUB・HTML・Markdown・PNG/JPG/WebP/SVG・MP4/WebM）。
  4. Raindrop.io 同期による新規ブックマーク取り込み（本文取得は設定に応じて自動またはオンデマンド）。
- **`REQ-INGEST-02`（HTML サニタイズと隔離表示）**：
  - 取り込んだ元 HTML の「HTML 表示」は **サンドボックス化 `<iframe sandbox="allow-same-origin" referrerpolicy="no-referrer">`** かつ厳格な CSP（`script-src 'none'; object-src 'none'; connect-src 'none'; img-src 'self' data: blob: webclip:`）で描画し、クリップ内 JavaScript 実行・トラッキングピクセル通信・親アプリへの XSS を完全に遮断する。
  - Markdown 変換（Readability 相当の本文抽出＋HTML→MD 変換）および WYSIWYG 描画も DOMPurify 相当のサニタイズを通す。
- **`REQ-INGEST-03`（マーカーアンカーの多形式表現）**：
  - HTML/MD：W3C Web Annotation 準拠 `TextQuoteSelector`（`exact`, `prefix`, `suffix`）＋見出しコンテキスト＋文字オフセットヒント（本文軽微変化時のファジー再照合対応）。
  - PDF：ページ番号＋テキスト選択文字列＋正規化矩形座標配列（`0..1` 比率、ズーム非依存）。
  - EPUB：EPUB CFI（例：`epubcfi(/6/14!/4/2/18)`）＋抜粋文字列。
  - 画像：正規化バウンディングボックス（`x, y, w, h` in `0..1`）＋ユーザー記述テキスト。
  - アンカー解決失敗時は記事上部に未特定警告バナーと「再指定」フローを表示する（`REQ-DOC-03` 連動）。
- **`REQ-INGEST-04`（外部エディター連携）**：
  - `エディターで開く` は設定の外部エディター指定（既定：OS デフォルト `.md` アプリ、任意指定：`mm_editor` カスタムコマンド／CLI／URI スキーム）でコンパニオン `.md` ファイルを開く。ファイル未作成時は空の H1 テンプレートを生成してから開く。

---

## 4. Raindrop.io 双方向同期仕様（`REQ-SYNC`）

詳細プロトコルは [docs/design-docs/03-raindrop-sync-spec.md](../design-docs/03-raindrop-sync-spec.md) に定義する。

- **`REQ-SYNC-01`（認証と秘密情報保護）**：
  - OAuth 2.0（ブラウザ認証＋ローカルループバックコールバック）および開発・個人向け **Test Token（Bearer Token）** に対応。
  - トークンは OS ネイティブキーチェーン（macOS Keychain / Windows Credential Manager / Linux Secret Service、`keyring` クレート）へ保存し、`state.db`・設定 JSON・ログには絶対に平文保存・出力しない。
- **`REQ-SYNC-02`（レート制限と差分取得）**：
  - Raindrop.io REST API v1（`https://api.raindrop.io/rest/v1/`）のレート制限 **120 req/min** を遵守し、トークンバケット制限＋HTTP `429`/`5xx` 時の指数バックオフ＆ジッター再試行を実装する。
  - 差分取得は `GET /raindrops/0?sort=-lastUpdate&perpage=50` で `last_synced_at` より新しい項目まで遡る。ゴミ箱コレクション（`_id = -99`）も別途差分確認する。
- **`REQ-SYNC-03`（同期対象フィールドと所有権）**：
  - **双方向同期**：`title`、`url`（`link`）、`collection`（階層コレクション同期）、`tags`、`fav`（`important`）、`highlights`（4 色マッピング：`yellow↔amber`, `green↔teal`, `purple/red↔violet`, `blue↔blue`）。
  - **ローカル専有（Raindrop へ送らない）**：`unread`、`note`（`_note.md`）、`links`/`backlinks`、バンドル構造、ローカル実ファイル（`file://` および `clips/` 実体）。
- **`REQ-SYNC-04`（3-way 競合検知と安全な削除ポリシー）**：
  - 各アイテムの最終同期スナップショット（`sync_base_json`）を `state.db` に保持し、ローカル・リモート双方が同一フィールドを異値へ変更した場合のみ競合（`要確認`）として記録する。
  - Raindrop 側で削除（`_id = -99` 移動または消失）されたアイテムは、**ローカル実ファイルを無断削除せず必ず `要確認` の削除候補へ積む**。ユーザーが「ローカルを残す（Raindrop 連携解除）」または「削除（ゴミ箱へ移動）」を明示選択する。

---

## 5. 非機能要件（`REQ-NFR`）

- **`REQ-NFR-01`（30,000 件規模パフォーマンス SLA）**：
  - コールドスタート〜一覧初期表示：`< 1.0 秒`（Apple Silicon Mac 基準）。
  - 30,000 件一覧スクロール：仮想スクロール（`@tanstack/react-virtual`）により `60fps` 維持、DOM ノード数 `< 100` 行。
  - ページネーション／キーセット取得：Rust IPC は 1 回あたりページ単位（例：100〜200 件）または軽量行 DTO のみを返し、本文は選択時に遅延ロードする。
  - FTS5 trigram 検索応答：p95 `< 50ms`（30,000 件）。
  - 差分索引更新：`< 200ms / 件`、全件再構築：`< 30 秒`（バックグラウンド進捗通知、UI 非ブロック）。
  - アイドル時メモリー使用量：`< 300 MB`。
- **`REQ-NFR-02`（セキュリティ）**：
  - Tauri v2 最小権限 Capabilities（許可されたコマンドと設定済みコンテンツルート配下のみアクセス、パストラバーサル拒否）。
  - クリップ HTML からの外部通信・スクリプト実行禁止（`REQ-INGEST-02`）。
  - ログ・エラー表示へのトークン／機密パス漏洩防止。
- **`REQ-NFR-03`（バックアップとポータビリティ）**：
  - 設定「バックアップ → 書き出す」は SQLite `VACUUM INTO` で整合的な `state.db` スナップショットを保存する。
  - `index.db` 破損時は自動検知して正本からの再構築を提案・実行する。
- **`REQ-NFR-04`（配布と自動更新の将来拡張）**：
  - Tauri 2：macOS Universal / Apple Silicon `.dmg`・`.app`（将来 Windows `.msi`/`.exe`・Linux `.AppImage`/`.deb`）。
  - Single-HTML：`dist-singlehtml/mm-webclipviewer.html`（単一ファイル、GitHub Releases 添付およびオフライン配布可能）。
