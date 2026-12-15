# Quality Scorecard

各ドメイン・アーキテクチャ層の実装到達度と品質グレードを追跡する（`/doc-garden` でマイルストーン毎に更新）。
自己採点は厳格に行い、**実測・検証済みでない領域を A にしない**。

| ドメイン / 層                              | Grade  | 現状（2026-12-14 改訂後）                                                                                                                                                                   | 次の到達目標（Exit Gate）                                                         |
| ------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **Specs & Architecture Harness**           | **B+** | 遡行・追加要件を Draft v0.9 へ改訂、全 10 件 ADR 確定、スキーマ v1.1・検索 Truth Table・セキュリティ/ベンチ設計・構造リント・Hooks・CI 完備。**Phase 0.5 スパイク実測前のため v1.0 凍結前** | Phase 0.5 の 4 スパイク完了後に v1.0 凍結 → `A`                                   |
| **Core Domain (`src/core/`)**              | **B**  | 12 色＋引用内メモ型、検索構文パーサー（OR/AND/NFKC/閉区間 `saved:`/未知警告）、TS/Rust 共通 Conformance Fixture 通過                                                                        | コンパニオン MD 往復・`.webclip-patch.json` マージ純粋ロジック追加（Phase 2A/2B） |
| **Dual Runtime (`Tauri` + `Single-HTML`)** | **B**  | 分離ビルド・`vite-plugin-singlefile` 外部資産ゼロ・Playwright `file://` E2E 通過。Safari/Firefox `file://` IndexedDB ＆ PDF.js inline Worker は未実測                                       | Phase 0.5 ブラウザー実測＋Phase 1A/2B で実接続・パッチ再統合                      |
| **Rust Core (`webclip-core`)**             | **B**  | `catalog.jsonl` 原子読み書き・SQLite WAL＋`excerpt` 統合 FTS5 trigram＋2 文字 LIKE フォールバック実装＋共通 Conformance テスト通過。30k 件実測と `state.db` マイグレーションは未実施        | Phase 0.5 30k ベンチ＋Phase 1A で `state.db` v1.1 マイグレーション実装            |
| **UI Shell & DS v3.14.0+12色 (`src/ui/`)** | **C+** | DS v3.14.0 正本トークン＋12 色拡張トークン＋最小 3 ペインシェル動作確認                                                                                                                     | Phase 1B〜4 で 30k 仮想リスト・全 19 画面・12 色＋引用内メモ UI 実装              |
| **Raindrop Bidirectional Sync**            | **D**  | 仕様 v1.1（12 色・note 双方向・削除/完全削除・Test Token/OAuth・outbox・定期 ID 照合）確定済み                                                                                              | Phase 0.5 実疎通スパイク → Phase 5 実装＋モック統合テスト                         |

- **凡例**：`A` 本番品質＋実測検証完了 / `B+` 設計・契約整備済み（実測ゲート待ち） / `B` コア稼働＋自動検証済み / `C` 骨格・垂直スライス稼働 / `D` 仕様のみ未実装
