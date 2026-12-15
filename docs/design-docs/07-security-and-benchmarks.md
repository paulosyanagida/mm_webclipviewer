# 07. HTML 隔離セキュリティ設計 ＆ 30,000 件ベンチマーク仕様

関連要件：`REQ-INGEST-03`、`REQ-INGEST-04`、`REQ-NFR-01`〜`REQ-NFR-03`

---

## 1. ランタイム別 HTML 隔離・CSP 設計

取り込んだ外部 Web ページの「元 HTML 表示」は最優先の攻撃対象面（XSS・トラッキング通信・Tauri IPC 権限奪取）であるため、Desktop と Single-HTML で**異なる実行制約に応じた独立の隔離機構**を採用する。

### 1.1 Tauri 2 Desktop（別オリジン・カスタムプロトコル隔離）

- **配信方式**：アプリ本体（`tauri://localhost`）とは**別オリジン**のカスタムプロトコル **`webclip-clip://localhost/<item_id>/<rel_path>`** を Rust 側で登録し、`<iframe src="webclip-clip://localhost/...">` で描画する。
  - _理由_：`srcdoc` に `sandbox="allow-same-origin"` を付けると親アプリと同一オリジンになり危険。別プロトコルで完全にオリジンを分離する。
- **HTTP レスポンスヘッダー CSP**：Rust プロトコルハンドラが以下を強制付与する：

  ```http
  Content-Security-Policy: default-src 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; media-src 'self' blob:; script-src 'none'; object-src 'none'; connect-src 'none'; frame-ancestors 'self' tauri://localhost http://localhost:1420
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  ```
- **iframe 属性**：`sandbox=""`（スクリプト・フォーム送信・トップナビゲーション・ポップアップ・同一オリジン昇格をすべて無効化）＋ `referrerpolicy="no-referrer"`。
- **Tauri Asset Protocol Scope**：画像・動画・ローカル資産は設定済み `WebclipRoot` 配下へ厳格にスコープ限定し、Rust 側で `canonicalize()` 後の前方一致検証を行ってパストラバーサル（`../`・シンボリックリンク脱出）を拒否する。

### 1.2 Single-HTML（HTTP ヘッダー不可環境での `srcdoc` 厳格隔離）

- **配信方式**：取り込み／スナップショット展開時に DOMPurify（厳格プロファイル）で `<script>`, `<iframe>`, `<object>`, `<embed>`, 全 `on*` イベント属性, `javascript:`/`vbscript:` URL, 外部 `http(s):` CSS `@import` を除去した上で、`<iframe sandbox="" referrerpolicy="no-referrer" srcdoc="...">` に描画する（**`allow-same-origin` も `allow-scripts` も一切付与しない**）。
- **Meta CSP 注入**：`srcdoc` の `<head>` 先頭に `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'none'; connect-src 'none';">` を注入する。

### 1.3 SVG・EPUB・外部リソース・マーカー選択の境界

- **SVG / EPUB 内 XHTML**：`<script>`, `<foreignObject>` 内スクリプト, SMIL/イベントハンドラをサニタイザで必ず除去する。
- **外部画像・CSS・フォント**：取り込み時に同一ページ内の主要画像を `clips/.../assets/` へローカル化し、元 HTML 表示中の外部ネットワーク通信（トラッキングピクセル等）は `connect-src 'none'`＋`img-src` 制限で既定遮断する。
- **テキスト選択とマーカー作成**：マーカー作成の主編集面は **Markdown ビュー**（アプリ内 DOM、DOMPurify 済み安全レンダリング）とし、隔離 `<iframe sandbox="">` の元 HTML ビューはレイアウト照合用の読み取り専用表示とする（iframe 越しのマーカー選択は Phase 4 以降に安全な `postMessage` 設計として別途検討）。

---

## 2. 測定可能な 30,000 件パフォーマンス SLA ＆ ベンチマーク規約

### 2.1 合成ベンチマークデータセット仕様（Phase 0.5 / 1A で生成スクリプト作成）

`scripts/gen-benchmark-corpus.mjs`（または Rust `cargo run --bin gen_bench`）で決定論的シード（`seed=20261214`）から一時ディレクトリへ以下を生成する：

| 形式     |     比率 |       件数 | 本文・メタデータ仕様                                                                                   |
| -------- | -------: | ---------: | ------------------------------------------------------------------------------------------------------ |
| `html`   |      60% |     18,000 | 日本語＋英語混在、平均本文 18 KB・最大 500 KB（正規分布＋長尾）、平均 2.5 タグ、20% に引用、15% にメモ |
| `pdf`    |      15% |      4,500 | 抽出テキスト平均 35 KB、ページ数 4〜120p（実ファイル参照モック）                                       |
| `image`  |      10% |      3,000 | 解像度メタ＋10% に手動引用                                                                             |
| `video`  |       5% |      1,500 | `link_only=true`、再生時間メタ＋抜粋                                                                   |
| `epub`   |       5% |      1,500 | 抽出テキスト平均 80 KB、3 階層目次                                                                     |
| `bundle` |       5% |      1,500 | 平均 3 子ページ（計 4,500 `bundle_children` 行）                                                       |
| **合計** | **100%** | **30,000** | コレクション 25 件（2 階層）、タグ 120 件、マーカー 15,000 件、メモ 4,500 件                           |

### 2.2 測定条件と合格基準（SLA）

- **基準ハードウェア**：Apple Silicon M1/M2（16 GB RAM, SSD, macOS）＋ Linux CI（相対回帰基準を別記録）。
- **コールド起動 vs ウォーム起動**：
  - コールド起動（OS ファイルキャッシュ未温め想定の初回プロセス起動〜一覧初期 50 行描画完了）：`< 1.0 秒`
  - ウォーム起動（2 回目以降起動〜一覧描画完了）：`< 0.4 秒`
- **仮想スクロール 60fps**：30,000 行高速スクロール（5 秒連続）で **`p95 フレーム時間 <= 16.7ms`**、ドロップフレーム（`> 20ms`）`< 1%`、同時マウント DOM 行数 `< 100`。
- **検索レイテンシー（SQLite 側と UI 側を分離計測 — Phase 0.5 実測反映）**：
  - 3 文字以上 Stage 1（`doc_meta_fts`）：SQLite 応答 **p95 `< 25ms`**（Linux 2 vCPU 30k 実測 `14.03ms`）、IPC＋React 再描画込み **p95 `< 80ms`**。
  - 2 文字短語 Stage 1（`doc_bigrams`）：SQLite 応答 **p95 `< 10ms`**（Linux 2 vCPU 30k 実測 `3.46ms`）。
  - 1 文字短語 Stage 1（`doc_meta`）：SQLite 応答 **p50 `< 40ms`**（Linux 2 vCPU 30k 実測 `35.44ms`）。
  - Stage 2 本文補完（`doc_body_fts` / `doc_body`）：Stage 1 即時描画後にバックグラウンド追記し、キー入力応答を一切阻害しない。
- **索引更新・再構築・メモリー（2 段階再構築へ改定）**：
  - 差分更新：`< 200ms / 件`（Linux 2 vCPU 30k 実測 p50 `12.8ms` / p95 `191ms`、Tier 分離によりさらに短縮見込み）。
  - 30,000 件全再構築（647 MiB 級コーパス）：**Phase A（メタ 6 列 FTS5＋2-gram 検索可能化）`< 20 秒`**（Linux 2 vCPU 実測 `18.95s`、Apple Silicon 見込み `< 8s`）、**Phase B（`doc_body_fts` 全文本文索引）** は UI 非阻害のバックグラウンドストリーミング構築。
  - アイドルメモリー：`< 300 MB`。
