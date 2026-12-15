# Quality Scorecard

各ドメイン・アーキテクチャ層の実装到達度と品質グレードを追跡する（`/doc-garden` でマイルストーン毎に更新）。
自己採点は厳格に行い、**実測・検証済みでない領域を A にしない**。

| ドメイン / 層                              | Grade  | 現状（2026-12-15 Phase 1A 完了後）                                                                                                                                                                      | 次の到達目標（Exit Gate）                                                  |
| ------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **Specs & Architecture Harness**           | **A**  | 要件書 **`Approved (v1.0)`** 凍結（2026-12-15）、ADR-01〜10、Phase 0.5 実測レポート、構造リント・Hooks・CI（Linux/macOS Tauri シェル含む）完備                                                          | Phase 1B〜7 の実装追従を `/doc-garden` で維持                              |
| **Core Domain (`src/core/`)**              | **B+** | 12 色＋引用内メモ型、検索構文パーサー（NFKC/OR/AND/閉区間）、コンパニオン MD 往復（12 色・引用内メモ・Obsidian 4 種コールアウト 100% 冪等）、TS/Rust 共通 Conformance（自由語＋演算子＋ソート）完全一致 | `.webclip-patch.json` マージ純粋ロジック追加（Phase 2B）                   |
| **Dual Runtime (`Tauri` + `Single-HTML`)** | **B+** | 分離ビルド・Single-HTML 外部資産ゼロ・`file://` CSP/XSS ＆ Blob Worker 実測通過・**Read-Only Tauri IPC 型付きバインディング＆境界検証**完了。書込 IPC は Phase 2A、Safari/Firefox 実機は Phase 4/7      | Phase 2A 書込 IPC ＆ Phase 2B パッチ再統合・Phase 4/7 実機ブラウザー確認   |
| **Rust Core (`webclip-core`)**             | **A-** | `state.db` v1.1 DDL＋前方マイグレーション＋`VACUUM INTO` 自動退避＋システム `unsorted`＋`bundle_children`＋Two-Tier `index.db`＋`LibraryWorkspace`＋30k 実測（初期 50 行 `0.90ms`・検索 `4.27ms`）      | Phase 2A で原子的書込コマンド・コンパニオン MD 書戻し・ファイル監視を追加  |
| **UI Shell & DS v3.14.0+12色 (`src/ui/`)** | **C+** | DS v3.14.0 正本トークン＋12 色拡張トークン＋最小 3 ペインシェル＋`prefers-reduced-motion` 動作確認。CodeMirror 6 Live-Preview 採用確定                                                                  | Phase 1B で 30k 仮想リスト・全左ナビ・3MEMO フィルタ・コマンドパレット実装 |
| **Raindrop Bidirectional Sync**            | **C**  | 仕様 v1.1 確定＋ローカル HTTP モックサーバーで 12 色・`note` 10k ガード・429 outbox・ゴミ箱/完全削除・全 ID 照合を自動検証済み。Raindrop 本番サーバーとの実通信は未実施                                 | Phase 5 で実クライアント実装＋個人 Test Token 実機 5 点スモーク確認        |

- **凡例**：`A` 本番品質＋実測検証完了 / `A-` 設計・実測完備（最終承認または実機スモーク待ち） / `B+` 設計・主要実測検証済み / `B` コア稼働＋自動検証済み / `C` 骨格・契約プロトタイプ稼働 / `D` 仕様のみ未実装
