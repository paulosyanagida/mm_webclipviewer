# Quality Scorecard

各ドメイン・アーキテクチャ層の実装到達度と品質グレードを追跡する（`/doc-garden` でマイルストーン毎に更新）。
自己採点は厳格に行い、**実測・検証済みでない領域を A にしない**。

| ドメイン / 層                              | Grade  | 現状（2026-12-15 Phase 0.5 スパイク完了後）                                                                                                                                                 | 次の到達目標（Exit Gate）                                                    |
| ------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **Specs & Architecture Harness**           | **A-** | ADR-01〜10 確定、Phase 0.5 の 4 スパイク実測レポート（[08-phase05-spike-report.md](./design-docs/08-phase05-spike-report.md)）完備、要件 `v1.0-rc` 到達。オーナー最終凍結承認待ち           | オーナー v1.0 承認で `A`                                                     |
| **Core Domain (`src/core/`)**              | **B+** | 12 色＋引用内メモ型、検索構文パーサー（NFKC/OR/AND/閉区間）、コンパニオン MD 往復（12 色・引用内メモ・Obsidian 4 種コールアウト 100% 冪等）、TS/Rust 共通 Conformance 通過                  | `.webclip-patch.json` マージ純粋ロジック追加（Phase 2B）                     |
| **Dual Runtime (`Tauri` + `Single-HTML`)** | **B+** | 分離ビルド・`vite-plugin-singlefile` 外部資産ゼロ・`file://` CSP/XSS 遮断 ＆ インライン Blob Worker 実測通過。Safari/Firefox 実機 `file://` のみ未実測                                      | Phase 1A Tauri IPC 接続・Phase 2B パッチ再統合・Phase 4/7 実機ブラウザー確認 |
| **Rust Core (`webclip-core`)**             | **B+** | `catalog.jsonl` 原子読み書き・**Two-Tier 索引（`doc_meta_fts` p95 14ms + `doc_bigrams` p95 3.5ms + `doc_body_fts`）** 30,000 件実測完了・共通 Conformance 通過。`state.db` DDL は次フェーズ | Phase 1A で `state.db` v1.1 DDL＋`schema_migrations`＋Read-Only IPC 実装     |
| **UI Shell & DS v3.14.0+12色 (`src/ui/`)** | **C+** | DS v3.14.0 正本トークン＋12 色拡張トークン＋最小 3 ペインシェル＋`prefers-reduced-motion` 動作確認。CodeMirror 6 Live-Preview 採用確定                                                      | Phase 1B〜4 で 30k 仮想リスト・全 19 画面・CM6 ライブ編集実装                |
| **Raindrop Bidirectional Sync**            | **C**  | 仕様 v1.1 確定＋ローカル HTTP モックサーバーで 12 色・`note` 10k ガード・429 outbox・ゴミ箱/完全削除・全 ID 照合を自動検証済み。Raindrop 本番サーバーとの実通信は未実施                     | Phase 5 で実クライアント実装＋個人 Test Token 実機 5 点スモーク確認          |

- **凡例**：`A` 本番品質＋実測検証完了 / `A-` 設計・実測完備（最終承認または実機スモーク待ち） / `B+` 設計・主要実測検証済み / `B` コア稼働＋自動検証済み / `C` 骨格・契約プロトタイプ稼働 / `D` 仕様のみ未実装
