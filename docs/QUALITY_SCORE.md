# Quality Scorecard

各ドメイン・アーキテクチャ層の実装到達度と品質グレードを追跡する（`/doc-garden` でマイルストーン毎に更新）。
自己採点は厳格に行い、**実測・検証済みでない領域を A にしない**。

## 2026-12-17 再評価

外部レビューで指摘された保存・復元・検索完全性の欠陥に対する Phase 3.1 ホットフィックスを反映した。macOS 実機 Tauri **dev-shell の実 WKWebView** では PDF/PNG 原本バイナリ保存・再起動・検索・Finder/外部エディター経路を確認済みだが、**release `.app` スモーク、障害注入（空き容量不足 / 中断 / 書込失敗）、Safari / Firefox 実機確認は未完了**のため、v1.0 受け入れは引き続き保留とする。

| ドメイン / 層                              | Grade  | 現状（2026-12-17 Phase 3.1 macOS 実機 dev-shell 検収後）                                                                                                                                                                                                                                                                                                               | 次の到達目標（Exit Gate）                                                                                                  |
| ------------------------------------------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| **Specs & Architecture Harness**           | **A-** | `REQ-DUAL-03a/03c/05` と ADR-05 を Portable / Workspace mode に改訂。`pnpm check:fast`（Biome・`tsc`・構造 / DS / doc-link 検証）通過。Master Plan は v1.0 受け入れ保留と Phase 3.1 / 3.2 を明示。macOS 実機検収手順を acceptance checklist に記録。要件凍結後の再承認プロセスは未完                                                                                   | Phase 3.1 の残ゲート完了後に v1.0 受け入れ表を更新し、Phase 3.2 Workspace mode の仕様・テストを追加                        |
| **Core Domain (`src/core/`)**              | **A-** | TS/Rust 検索 Conformance、URL 正規化、コンパニオン MD、patch merge、取り込み型（`originalFileBytes` / `assetToken`）、patch schema v1 の `outOfScope` 明示を自動検証。Vitest 81/81 通過。実ファイル永続性そのものは adapter / Rust 側の責務であり、ブラウザー実機の長期利用検証は未完                                                                                  | Portable mode の対象外操作ガードを Workspace mode 実装と一体検証。30k 一覧の count / page fetch 分離                       |
| **Dual Runtime (`Tauri` + `Single-HTML`)** | **B+** | Tauri IPC のメモリ成功扱い fallback を撤廃し、失敗を UI へ返す。`export_patch` は Desktop 実ワークスペース IPC を使用。Single-HTML `1012.6 KiB`・外部資産 0・Playwright 15/15（Vite + `file://`）通過。macOS 実機 Tauri dev-shell で PDF/PNG 原本保存→再起動→検索→Finder/外部エディター、本体 UI の検索・選択・詳細描画を確認。release `.app` と他ブラウザー実機は未完 | release `.app` スモーク。Safari / Firefox `file://` 実機確認。Chrome Workspace mode（Phase 3.2）。障害注入後の再検収       |
| **Rust Core (`webclip-core`)**             | **B+** | 23/23 + Clippy 0。catalog/state/index 整合、URL/バンドル永続化、link-only 昇格、原本バイナリ原子保存、外部 `_note.md` 採用時の `has_note`/索引更新、`index.db` 再構築、構造フィルタ前の自由語切り捨て撤廃、patch `outOfScope` を一時ディレクトリで自動検証。実 Tauri dev-shell 経由の保存・再起動・検索も確認。空き容量不足・強制終了・部分的書込の障害注入は未完      | 書込失敗 / 中断 / 破損 `index.db` / 復元の障害注入テストを追加。30k 実データで全件・形式別検索 ID とページング性能を再測定 |
| **UI Shell & DS v3.14.0+12色 (`src/ui/`)** | **B+** | 詳細表示を `getItem()` ベースへ統一し、絞り込み外取り込みでは選択維持 + 通知。永続化失敗を toast / dialog で表示。PatchDialog は patch 対象と対象外件数を明示。Portable mode の保存範囲を常時バナーで示し、ImportDialog にもセッション限定警告を表示。macOS 実機 dev-shell で一覧検索・行選択・詳細本文を確認。狭幅・実タッチ・読み上げ・フォーカス復帰は未検収        | 狭幅・タッチ・キーボード・スクリーンリーダー実機検収。低頻度操作のメニュー化と 44px タッチ領域を完了                       |
| **Raindrop Bidirectional Sync**            | **C**  | 仕様 v1.1 とローカル HTTP モック契約は維持。本番 Raindrop との実通信、OAuth、実データ競合検証は未実施。Phase 3.1 のデータ信頼性修正が安定するまで同期対象を広げない                                                                                                                                                                                                    | Phase 5 で実クライアント実装 + 個人 Test Token 実機 5 点スモーク。冪等性と重複防止を実データで確認                         |

- **凡例**：`A` 本番品質＋実測検証完了 / `A-` 設計・実測完備（最終承認または実機スモーク待ち） / `B+` 設計・主要実測検証済み（重要な実機 / 障害注入欠損あり） / `B` コア稼働＋自動検証済み / `C` 骨格・契約プロトタイプ稼働 / `D` 仕様のみ未実装

## 2026-12-17 検証エビデンス

- `pnpm check:all`：通過（`check:fast`・Vitest・Desktop build・Single-HTML build/purity・Rust core・Playwright を含む）
- `pnpm check:fast`：通過（Biome 103 files・`tsc --noEmit`・`check-architecture` 34 TS / 14 UI / 22 docs）
- `pnpm test`：Vitest **81/81** 通過（jsdom の `Not implemented: navigation to another Document` 警告は残るが失敗なし）
- `pnpm build` / `pnpm build:singlehtml` / `pnpm check:singlehtml`：通過。Single-HTML **1012.6 KiB・外部アセット 0**
- `cargo test --manifest-path src-tauri/crates/webclip-core/Cargo.toml`：**23/23** 通過。`cargo clippy --all-targets -- -D warnings`：通過
- `cargo test --manifest-path src-tauri/Cargo.toml raw_binary_stage_asset_ipc_round_trips_into_original_file`：**1/1** 通過
- `pnpm test:e2e`：**15/15** 通過（Vite + Single-HTML `file://`、外部通信 0、1440/1024/390 overflow 0）
- macOS 実機 Tauri dev-shell（隔離ワークスペース `/tmp/mm-webclip-acceptance.UnMbdE`）：verify / ui acceptance report がともに `ok:true`。PDF `original.pdf` 247 bytes / SHA-256 `c80ee012877733b42bef61e1757437dfd9483ae8d1c3b18b5f6fc86e7cb922ee`、PNG `original.png` 70 bytes / SHA-256 `6b7fa434f92a8b80aab02d9bf1a12e49ffcae424e4013a1c4f68b67e3d2bbcd0` が fixture と byte-for-byte 一致。再起動後の PDF body / note / quote-note / `type:pdf` / PNG body 検索はすべて期待 ID 1 件のみ。Finder reveal・外部エディター `_note.md` 経路を確認
- 残課題：30k 仮想スクロール p95 が一部計測で 16.8ms（目標 16.7ms）・release `.app` スモーク、Safari / Firefox / iOS、障害注入、空ワークスペース復元比較、30k count/page fetch 分離、Raindrop 本番、PDF/EPUB 高度ビューア、Workspace mode は未検証
