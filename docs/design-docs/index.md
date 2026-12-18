# Design Docs Index

| ドキュメント                                                               | 内容                                                                                                           | 状態                  |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | --------------------- |
| [core-beliefs.md](./core-beliefs.md)                                       | 開発・設計・エージェント運用の基本原則（Golden Principles）                                                    | Active                |
| [05-decisions-adr.md](./05-decisions-adr.md)                               | プロダクトオーナー承認済み意思決定台帳（ADR-01〜ADR-13）                                                       | **Decided (v1.0)**    |
| [01-dual-runtime-architecture.md](./01-dual-runtime-architecture.md)       | Tauri 2 ＆ Single-HTML 両立設計・ブラウザー保証マトリクス・`.webclip-patch.json` 再統合仕様                    | v1.1 (Spike Verified) |
| [02-data-schema.md](./02-data-schema.md)                                   | ローカル正本・投影キャッシュ・正規化バンドル・12 色＋引用内メモ・`sync_outbox`・Two-Tier FTS5+2gram スキーマ   | v1.2 (Spike Verified) |
| [03-raindrop-sync-spec.md](./03-raindrop-sync-spec.md)                     | Raindrop.io REST API v1 双方向同期（12 色・note・削除/完全削除・Test Token/OAuth・outbox・定期 ID 照合）       | v1.1 (Mock Verified)  |
| [04-vibe-coding-harness-research.md](./04-vibe-coding-harness-research.md) | バイブコーディング環境ベストプラクティス調査報告と本リポジトリでの実装対応                                     | Active                |
| [06-search-contract.md](./06-search-contract.md)                           | 検索構文 Truth Table・一致理由優先順・Two-Tier 検索方式・TS／SQLite Conformance 契約                           | v1.1 (Spike Verified) |
| [07-security-and-benchmarks.md](./07-security-and-benchmarks.md)           | ランタイム別 HTML 隔離／CSP 設計・30,000 件 Two-Tier 実測 SLA 仕様                                             | v1.1 (Spike Verified) |
| [08-phase05-spike-report.md](./08-phase05-spike-report.md)                 | Phase 0.5 技術スパイク 4 本の実測レポート・採用決定（Two-Tier 索引・CodeMirror 6・Blob Worker・Raindrop 契約） | **Completed**         |
