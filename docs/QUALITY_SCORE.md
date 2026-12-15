# Quality Scorecard

各ドメイン・アーキテクチャ層の実装到達度と品質グレードを追跡する（`/doc-garden` でマイルストーン毎に更新）。
自己採点は厳格に行い、**実測・検証済みでない領域を A にしない**。

| ドメイン / 層                              | Grade  | 現状（2026-12-15 Phase 2B 完了後）                                                                                                                                                                                                          | 次の到達目標（Exit Gate）                                                         |
| ------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **Specs & Architecture Harness**           | **A**  | 要件書 **`Approved (v1.0)`** 凍結（2026-12-15）、ADR-01〜10、Phase 0.5 実測レポート、構造リント（`core/security`・`core/undo`・`core/patch` 含む）・Hooks・CI 完備                                                                          | Phase 3〜7 の実装追従を `/doc-garden` で維持                                      |
| **Core Domain (`src/core/`)**              | **A**  | 12 色＋引用内メモ型、TS/Rust 検索 Conformance 一致、コンパニオン MD 往復、DOMPurify＋CSP HTML 隔離、Markdown レンダラー＆12 色 `<mark>`、20 段 Undo、Rust 一致 FNV-1a `.webclip-patch.json` 差分構築＆非破壊マージ完備                      | Phase 3 外部エディター競合検知・URL 正規化取り込みロジック追加                    |
| **Dual Runtime (`Tauri` + `Single-HTML`)** | **A-** | 分離ビルド・Single-HTML `949.4 KiB`（外部資産 0）・`file://` 13/13 E2E（XSS 遮断・CM6・30k 仮想スクロール・バンドル・ゴミ箱・`.webclip-patch.json` 往復）・Desktop `webclip-clip://`＆全 25 IPC 境界検証完了（Safari/Firefox は Phase 4/7） | Phase 3 外部起動＆設定バックアップ IPC、Phase 4/7 macOS/Safari/Firefox 実機確認   |
| **Rust Core (`webclip-core`)**             | **A**  | `state.db` v1.1＋Two-Tier `index.db`＋`companion.rs` 原子保存＋正規化バンドル作成／並替＋一括操作＋論理ソフト削除＆物理完全削除＋`.webclip-patch.json` 非破壊マージ（`.conflict-<ts>.md` 退避）完了（一時ディレクトリ 13 テスト通過）       | Phase 3 外部エディター監視・URL/D&D 取り込み・`VACUUM INTO` IPC 接続              |
| **UI Shell & DS v3.14.0+12色 (`src/ui/`)** | **A-** | Phase 2B 完了：3 ペイン・30k 仮想リスト・3MEMO・`⌘K`・隔離 HTML/MD/Split・バンドル純粋 `44px` 子行＆連続シート／ピル・2 段 `.vw-bulk-header`・原生 `<dialog role="alertdialog">` 完全削除・CM6＆12 色・PatchDialog 全 E2E 検証済み          | Phase 3 で 5 タブインスペクター高度化・外部変更競合バナー・取り込み・設定モーダル |
| **Raindrop Bidirectional Sync**            | **C**  | 仕様 v1.1 確定＋ローカル HTTP モックサーバーで 12 色・`note` 10k ガード・429 outbox・ゴミ箱/完全削除・全 ID 照合を自動検証済み。Raindrop 本番サーバーとの実通信は未実施                                                                     | Phase 5 で実クライアント実装＋個人 Test Token 実機 5 点スモーク確認               |

- **凡例**：`A` 本番品質＋実測検証完了 / `A-` 設計・実測完備（最終承認または実機スモーク待ち） / `B+` 設計・主要実測検証済み / `B` コア稼働＋自動検証済み / `C` 骨格・契約プロトタイプ稼働 / `D` 仕様のみ未実装
