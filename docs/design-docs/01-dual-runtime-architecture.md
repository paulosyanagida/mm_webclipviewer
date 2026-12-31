# 01. デュアルランタイム設計（v1.1 — Tauri 2 ＋ Single-HTML ＆ ブラウザー保証）

関連要件：`REQ-DUAL-01`〜`REQ-DUAL-05`、ADR-05、ADR-10

---

## 1. ポート分離とビルドモード分離

`vite-plugin-singlefile` は Tauri のアセット埋め込みプロトコルと競合するため、以下の 3 層分離を徹底する。

1. **ポート分離（`src/core/ports/backend.ts`）**：データ取得・検索・編集・同期・OS 連携を `BackendPort` へ集約。
2. **ビルドモード分離（`vite.config.ts`）**：
   - `pnpm build`（通常モード）：`dist/`（Tauri `frontendDist: "../dist"` 向け通常分割バンドル）。
   - `pnpm build:singlehtml`（`--mode singlehtml`）：`dist-singlehtml/mm-webclipviewer.html`（`vite-plugin-singlefile`、外部資産 0 件、`file://` 起動可能）。
3. **ビルド時ツリーシェイキング（`src/adapters/runtime.ts`）**：`__APP_RUNTIME_MODE__ === 'singlehtml'` の定数畳み込みで `@tauri-apps/*` を Single-HTML から完全除去（`scripts/verify-singlehtml.mjs` で機械強制）。

---

## 2. Single-HTML の役割分担と正本再統合（ADR-05）

Single-HTML で Desktop と同一のローカル直接編集を全ブラウザーに期待すると、ブラウザー差異（Safari / Firefox の `showDirectoryPicker` 非対応、`file://` 下の opaque origin IndexedDB 制約）で破綻する。よって Single-HTML を **Portable mode** と **Workspace mode** に明確に分離する。

| モード                                              | 起動状態                                                                                                  | 保証する用途                                                                                                          | 永続化境界                                                                                                                                                                                             |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Portable mode**（P0・全主要ブラウザー）           | 単体 `.html` を開いただけの非接続状態                                                                     | 埋め込みスナップショットまたは手動読込 JSON/JSONL の閲覧・検索・仮注記、`.webclip-patch.json`／単体 Markdown 書き出し | 仮注記は差分パッチで持ち出す。新規取り込み・URL/本文編集・リンク/バンドル/コレクション構造変更・原本バイナリ保存は永続操作として提供しない（未接続時に許す場合もセッション限定下書きと操作前明示する） |
| **Workspace mode**（P1・Chromium デスクトップ限定） | 利用者が `showDirectoryPicker({ mode: 'readwrite' })` で `~/Webclip` または隔離テストフォルダーを明示接続 | Desktop と同じ `catalog.jsonl`・`clips/`・コンパニオン Markdown を正本とする閲覧・検索・注記・新規取り込み・編集      | PDF・EPUB・画像・動画などの原本バイナリは `clips/YYYY/MM/DD/<id>-<slug>/original.<ext>` へ保存する。IndexedDB を原本バイナリやコンテンツ正本の永続先にしない                                           |

- **P0（Desktop 側マージ再統合）**：Desktop 版は `.webclip-patch.json` を取り込み、`itemId`＋`baseNoteHash` 照合で正本 `~/Webclip` へ非破壊適用する（衝突時は `.conflict-<ts>.md` 退避または選択 UI）。
- **モード判定**：Workspace mode はフォルダー接続が成功した時だけ有効化する。Chrome/Edge であっても未接続なら Portable mode、Safari/Firefox では常に Portable mode とし、`RuntimeCapabilities.canOpenLocalFolder === false` の環境では接続 UI を出さない。
- **単体ファイル境界**：ブラウザーは開いている `.html` 自身を自動上書きできない。Workspace mode が書き換えるのは接続された Webclip フォルダー内の正本ファイルであり、Portable `.html` の埋め込みスナップショットではない。IndexedDB は注記下書き・設定・一時キャッシュに限定し、原本バイナリを保存する独自ストアは設けない。

### `.webclip-patch.json` スキーマ（v1）

実装の wire format は camelCase とする。`items` には、既存アイテムへの注記・状態変更だけを入れる。

```json
{
  "schema": 1,
  "exportedAt": "2026-12-14T12:00:00Z",
  "baseSnapshotAt": "2026-12-14T09:00:00Z",
  "sourceRuntime": "singlehtml-memory",
  "items": [
    {
      "itemId": "wc-20261031-0142-a9k2",
      "updatedAt": "2026-12-14T12:00:00Z",
      "fav": true,
      "unread": false,
      "collection": "調査",
      "tagsAdd": ["benchmark"],
      "tagsRemove": [],
      "trashedAt": null,
      "markers": [],
      "note": "## 追記メモ...",
      "baseNoteHash": "a430d84680aabd0b"
    }
  ],
  "outOfScope": {
    "newItems": 1,
    "contentItems": 0,
    "removedItems": 0,
    "structureChanges": 0
  }
}
```

`outOfScope` は後方互換な optional metadata であり、マージ入力としては解釈しない。新規取り込み・URL/本文/原本などの内容変更・完全削除はアイテム単位の net change 件数、リンク/バンドル/コレクション構造の変更はセッション内操作件数として記録する。書き出し UI はこの件数と「完全な持ち出しには Desktop バックアップまたはスナップショット書き出しが必要」であることを示し、差分パッチを完全なバックアップと誤解させない。

---

## 3. ブラウザー別保証マトリクス（Phase 0.5 スパイクで実測確定）

| ブラウザー                | P0 Portable mode（閲覧・検索・Patch/MD 書出） | `file://` IndexedDB 一時注記キャッシュ（原本非対象）                               | P1 Workspace mode（FS Access 直編集） | P1 PDF/EPUB インライン |
| ------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------- | ---------------------- |
| **Chrome / Edge Desktop** | 第一級保証                                    | 第一級保証（Phase 0.5 実測）                                                       | 第一級保証                            | 第一級保証             |
| **Firefox Desktop**       | 第一級保証                                    | 実測確認（制限時はメモリー＋未保存警告）                                           | 非対応                                | ベストエフォート       |
| **Safari macOS / iOS**    | 第一級保証                                    | `file://` opaque origin 制約あり（メモリー＋書出誘導、ローカル HTTP 配信時は有効） | 非対応                                | Phase 0.5 実測後確定   |
| **Chrome Android**        | 保証（390px HUD/スワイプ）                    | Phase 0.5 実測後確定                                                               | 非対応                                | Phase 0.5 実測後確定   |

---

## 4. `file://` 互換・アセット戦略

- ルーティングは `history.pushState` を使わず **ハッシュ（`#view=`）＋インメモリー状態** を使用（初期 `?view=` も読取互換）。
- Webfont・外部 SVG・外部 CDN スクリプトは一切使用しない。
- PDF.js（P1）を Single-HTML へ内包する場合は Phase 0.5 スパイクで `Blob` URL ベースのインライン Worker 起動を `file://` 環境で事前実証し、バンドルサイズ上限（現行 5 MiB → PDF.js 同梱時の実測予算）を再設定する。
- **Phase 4 Slice 4A 実測記録（2026-12-31）**：`pdfjs-dist` 6.5.438 を `?raw` インライン化し、パース Worker（`pdf.worker.min.mjs` 約 1.24 MB）とレンダラー Worker（`pdf.renderer.min.mjs` 約 119 KiB）の双方を `Blob` URL・`type: "module"` で起動する方式を採用。`file://` Single-HTML で 48 ページ PDF の実描画・テキスト層抽出・外部ネットワーク通信 0 件を Playwright で検証済み（CMap は Worker 内包パックを使用、CMap/標準フォント URL は未設定でネットワークフェッチ経路を構造的に排除）。同梱後の Single-HTML 実測は **2951.6 KiB**（gzip 換算 924 KiB。`pdf.worker.min.mjs` 実測 1,271,915 バイト・`pdf.min.mjs` 474,284 バイト・`pdf.renderer.min.mjs` 121,785 バイトが主要因）で、現行 **5 MiB 予算を維持**する（`scripts/verify-singlehtml.mjs`・変更なし）。jsdom 等 Worker 不可環境では抽出テキスト＋明示プレースホルダーへ安全フォールバックする。
