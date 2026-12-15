# Quality Scorecard

各ドメイン・アーキテクチャ層の実装到達度と品質グレードを追跡する（`/doc-garden` でマイルストーン毎に更新）。
自己採点は厳格に行い、**実測・検証済みでない領域を A にしない**。

| ドメイン / 層                              | Grade  | 現状（2026-12-15 Phase 2A 完了後）                                                                                                                                                                                       | 次の到達目標（Exit Gate）                                                   |
| ------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| **Specs & Architecture Harness**           | **A**  | 要件書 **`Approved (v1.0)`** 凍結（2026-12-15）、ADR-01〜10、Phase 0.5 実測レポート、構造リント（`core/security`・`core/undo` 含む）・Hooks・CI 完備                                                                     | Phase 2B〜7 の実装追従を `/doc-garden` で維持                               |
| **Core Domain (`src/core/`)**              | **A-** | 12 色＋引用内メモ型、検索構文＆TS/Rust Conformance 一致、コンパニオン MD 往復、DOMPurify＋CSP HTML 隔離サニタイザ、Markdown レンダラー＆12 色 `<mark>` 分割、20 段 Undo スタック実装・全単体検証完了                     | `.webclip-patch.json` マージ純粋ロジック追加（Phase 2B）                    |
| **Dual Runtime (`Tauri` + `Single-HTML`)** | **A-** | 分離ビルド・Single-HTML `904.0 KiB`（外部資産 0）・`file://` XSS 遮断＆CM6＆30k 仮想スクロール（`p95=16.7ms`）E2E 通過・Desktop `webclip-clip://` 隔離 CSP ＆ 全書込 IPC 境界検証完了（Safari/Firefox 実機は Phase 4/7） | Phase 2B `.webclip-patch.json` 書出・非破壊マージ再統合、Phase 4/7 実機確認 |
| **Rust Core (`webclip-core`)**             | **A-** | `state.db` v1.1＋Two-Tier `index.db`＋`companion.rs` 原子保存（`_quotation.md`/`_note.md`）＋トランザクション書込＆索引差分更新＋`read_clip_asset` パス脱出／シンボリックリンク遮断完了（11 テスト通過）                 | Phase 2B でバンドル操作・ソフト削除／完全削除・差分パッチ適用コマンドを追加 |
| **UI Shell & DS v3.14.0+12色 (`src/ui/`)** | **A-** | Phase 2A 完了：3 ペインシェル・30k 仮想リスト・3MEMO・`⌘K` パレット・隔離 HTML/MD/Split・画像ズーム・動画ステージ・12 色 `<mark>`＆引用内メモ・CodeMirror 6 ライブ編集＋Obsidian 4 コールアウト・20 段 `Z` Undo 検証済み | Phase 2B でバンドル子行展開＆D&D・複数選択一括バー・ゴミ箱＆完全削除 dialog |
| **Raindrop Bidirectional Sync**            | **C**  | 仕様 v1.1 確定＋ローカル HTTP モックサーバーで 12 色・`note` 10k ガード・429 outbox・ゴミ箱/完全削除・全 ID 照合を自動検証済み。Raindrop 本番サーバーとの実通信は未実施                                                  | Phase 5 で実クライアント実装＋個人 Test Token 実機 5 点スモーク確認         |

- **凡例**：`A` 本番品質＋実測検証完了 / `A-` 設計・実測完備（最終承認または実機スモーク待ち） / `B+` 設計・主要実測検証済み / `B` コア稼働＋自動検証済み / `C` 骨格・契約プロトタイプ稼働 / `D` 仕様のみ未実装
