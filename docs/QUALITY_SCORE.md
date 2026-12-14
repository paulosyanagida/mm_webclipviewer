# Quality Scorecard

各ドメイン・アーキテクチャ層の実装到達度と品質グレードを追跡する（`/doc-garden` でマイルストーン毎に更新）。

| ドメイン / 層                              | Grade  | 現状                                                                                                                | 次の目標（Plan Phase）                                                            |
| ------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **Specs & Architecture Harness**           | **A**  | 全 19 画面遡行要件・追加要件・構造リント・Hooks・Skills・CI 完備                                                    | 各フェーズで `/doc-garden` 同期維持                                               |
| **Core Domain (`src/core/`)**              | **B**  | 型定義・検索クエリパーサー（全演算子＋未知警告）・`BackendPort` 実装＋Vitest テスト通過                             | MD シリアライザー・3-way マージ純粋ロジック追加（Phase 2-5）                      |
| **Dual Runtime (`Tauri` + `Single-HTML`)** | **B+** | 分離ビルド・`vite-plugin-singlefile` 検証・Playwright `file://` E2E 通過                                            | File System Access API / IndexedDB / Tauri IPC 実接続（Phase 1-3）                |
| **Rust Core (`webclip-core`)**             | **B**  | `catalog.jsonl` 原子読み書き・SQLite WAL + FTS5 trigram + 2文字 LIKE フォールバック実装＋`cargo test`/`clippy` 通過 | ファイル監視・取り込みパイプライン・Raindrop 同期実装（Phase 2-5）                |
| **UI Shell & DS v3.14.0 (`src/ui/`)**      | **C+** | DS v3.14.0 正本トークン＋最小 3 ペインシェル（Header / LeftNav / List+Search / Document / Theme）動作確認           | 全 19 画面・6 形式ビューア・5 タブインスペクター・スワイプ/A11y 実装（Phase 1-4） |
| **Raindrop Bidirectional Sync**            | **D**  | 仕様確定済み（`03-raindrop-sync-spec.md`）                                                                          | Phase 5 で実装・モック統合テスト追加                                              |

- **凡例**：`A` 本番品質＋高カバレッジ / `B` コア稼働＋自動検証済み / `C` 骨格・垂直スライス稼働 / `D` 仕様のみ未実装
