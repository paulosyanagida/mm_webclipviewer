# 01. デュアルランタイム設計（Tauri 2 ＋ Single-HTML）

関連要件：`REQ-DUAL-01`〜`REQ-DUAL-05`、`REQ-NFR-01`

## 1. 課題と解決方針

`vite-plugin-singlefile` を Tauri 2 の標準ビルドへ直接組み込むと、Tauri のアセット埋め込みプロトコルやチャンク最適化と競合することが実例として報告されている。また、UI コンポーネントが `@tauri-apps/api` を直接 import すると、Single-HTML ビルド時にランタイムエラーやバンドル肥大を引き起こす。

本プロジェクトは以下の 3 層分離でこの課題を根本解決する。

1. **ポート分離（`src/core/ports/backend.ts`）**：データ取得・検索・編集・同期・OS 連携を `BackendPort` インターフェースへ集約する。
2. **ビルドモード分離（`vite.config.ts`）**：
   - `pnpm build`（通常モード）：`outDir: "dist"`、コード分割あり、Tauri 2 `frontendDist: "../dist"` 向け。
   - `pnpm build:singlehtml`（`--mode singlehtml`）：`outDir: "dist-singlehtml"`、`vite-plugin-singlefile` 有効、`assetsInlineLimit: 100_000_000`、`cssCodeSplit: false`、ビルド後に `dist-singlehtml/index.html` を `dist-singlehtml/mm-webclipviewer.html` へ出力。
3. **ビルド時ツリーシェイキング（`src/adapters/runtime.ts`）**：`import.meta.env.MODE === 'singlehtml'` の定数畳み込みにより、Single-HTML バンドルから `src/adapters/tauri/*` および `@tauri-apps/*` を完全に除去する（`scripts/verify-singlehtml.mjs` で機械検査）。

## 2. `BackendPort` 契約と `RuntimeCapabilities`

```ts
export interface RuntimeCapabilities {
  runtime: 'tauri' | 'singlehtml-fs' | 'singlehtml-memory';
  canRevealInFileManager: boolean;
  canOpenExternalEditor: boolean;
  canWatchFilesystem: boolean;
  canSyncRaindrop: boolean;
  canExportSingleHtml: boolean;
  canOpenLocalFolder: boolean; // File System Access API (Single-HTML)
  canImportSnapshot: boolean;
}
```

UI は `capabilities` を見て操作表示を適応させる：

- `canRevealInFileManager === false` → `Finder で表示` を隠し、必要に応じ `Markdown をダウンロード` 等へ切替。
- `canOpenLocalFolder === true` → 設定・空状態に「ローカル Webclip フォルダを開く」導線を表示（Chromium `showDirectoryPicker`）。
- `canExportSingleHtml === true`（Tauri 版）→ 選択範囲／コレクションをデータ埋め込み済み Single-HTML として書き出す。

## 3. Single-HTML での各機能実装戦略

### 3.1 ルーティングと `file://` 互換

- `history.pushState` のパス変更は `file://` で SecurityError になるため、URL 状態は **ハッシュ（`#view=...`）＋インメモリー状態** のみを使用する。
- 初期ビュー指定は `?view=` と `#view=` の双方を読み取り可能にする（`mm_2.0_ui` プレビュー URL 規約と互換）。

### 3.2 ストレージと検索

- **File System Access API モード**：`showDirectoryPicker({ mode: 'readwrite' })` で `~/Webclip` 相当を選択し、`catalog.jsonl` と各クリップフォルダを読み込み、変更した `_note.md` / `_quotation.md` を直接書き戻す。
- **スナップショット／IndexedDB モード**：`window.__WEBCLIP_SNAPSHOT__` が埋め込まれていればそれを初期読込し、ユーザー編集差分を IndexedDB（データベース名 `mm_webclipviewer_v1`）へ永続化する。いつでもポータブル JSONL / Markdown としてエクスポート可能。
- **検索エンジン**：`src/core/query/search.ts` の純粋 TypeScript クエリパーサー（`type:` `col:` `tag:` `is:` `saved:`）とインメモリー日本語部分一致＋スニペット抽出を Single-HTML 側でそのまま利用する（Tauri 側では SQLite FTS5 trigram へ委譲し、構文パーサー仕様を両者で一致させる）。

### 3.3 PDF / EPUB / 静的アセットのインライン化制約

- Webfont（Google Fonts 等）は一切読み込まない（OS 標準の Noto Sans / Noto Sans JP / Noto Serif JP / Menlo へフォールバック、`mm_2.0_ui` C3-ds3 方針と同一）。
- SVG アイコンはビルド時にインライン React コンポーネント／文字列としてバンドルし、外部 `.svg` 参照を持たない。
- PDF.js（Phase 4 導入予定）を Single-HTML へ組み込む際は、Worker スクリプトを `Blob` URL 経由で起動するインライン Worker 構成、または Single-HTML 向け軽量バンドルオプションを採用し、`file://` での CORS エラーを回避する。
