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

Single-HTML で Desktop と同一のローカル直接編集を全ブラウザーに期待すると、ブラウザー差異（Safari / Firefox の `showDirectoryPicker` 非対応、`file://` 下の opaque origin IndexedDB 制約）で破綻する。よって以下の二層契約で明確に分離する。

- **P0（全主要ブラウザー保証）**：埋め込みスナップショット（`window.__WEBCLIP_SNAPSHOT__`）または手動読込 JSON/JSONL の **閲覧・検索・仮注記（タグ・お気に入り・既読・12 色マーカー・引用内メモ・独立メモ）**、および **`.webclip-patch.json` 差分パッチ書き出し／単体 Markdown コピー・ダウンロード**。
- **P0（Desktop 側マージ再統合）**：Desktop 版は `.webclip-patch.json` を取り込み、`item_id`＋`base_updated_at` 照合で正本 `~/Webclip` へ非破壊適用する（衝突時は `.conflict-<ts>.md` 退避または選択 UI）。
- **P1（Chromium デスクトップ限定）**：File System Access API（`showDirectoryPicker({ mode: 'readwrite' })`）によるローカル `~/Webclip` フォルダ直読み書き。非対応ブラウザーでは `RuntimeCapabilities.canOpenLocalFolder === false` となり UI を出さない。

### `.webclip-patch.json` スキーマ（v1）

```json
{
  "schema": 1,
  "exported_at": "2026-12-14T12:00:00Z",
  "source_snapshot_exported_at": "2026-12-14T09:00:00Z",
  "changes": [
    {
      "item_id": "wc-20261031-0142-a9k2",
      "base_updated_at": "2026-11-02T14:02:00Z",
      "fav": true,
      "unread": false,
      "tags_add": ["benchmark"],
      "tags_remove": [],
      "note_md": "## 追記メモ...",
      "markers_upsert": [],
      "markers_delete_ids": []
    }
  ]
}
```

---

## 3. ブラウザー別保証マトリクス（Phase 0.5 スパイクで実測確定）

| ブラウザー                | P0 閲覧・検索・Patch/MD 書出 | `file://` IndexedDB 一時保存                                                       | P1 FS Access 直編集 | P1 PDF/EPUB インライン |
| ------------------------- | ---------------------------- | ---------------------------------------------------------------------------------- | ------------------- | ---------------------- |
| **Chrome / Edge Desktop** | 第一級保証                   | 第一級保証（Phase 0.5 実測）                                                       | 第一級保証          | 第一級保証             |
| **Firefox Desktop**       | 第一級保証                   | 実測確認（制限時はメモリー＋未保存警告）                                           | 非対応              | ベストエフォート       |
| **Safari macOS / iOS**    | 第一級保証                   | `file://` opaque origin 制約あり（メモリー＋書出誘導、ローカル HTTP 配信時は有効） | 非対応              | Phase 0.5 実測後確定   |
| **Chrome Android**        | 保証（390px HUD/スワイプ）   | Phase 0.5 実測後確定                                                               | 非対応              | Phase 0.5 実測後確定   |

---

## 4. `file://` 互換・アセット戦略

- ルーティングは `history.pushState` を使わず **ハッシュ（`#view=`）＋インメモリー状態** を使用（初期 `?view=` も読取互換）。
- Webfont・外部 SVG・外部 CDN スクリプトは一切使用しない。
- PDF.js（P1）を Single-HTML へ内包する場合は Phase 0.5 スパイクで `Blob` URL ベースのインライン Worker 起動を `file://` 環境で事前実証し、バンドルサイズ上限（現行 5 MiB → PDF.js 同梱時の実測予算）を再設定する。
