# 開発計画書（Master Development Plan v1.1 — リスク先行スパイク＋段階 MVP 構成）

- **更新日**：2026-12-15（仕様 `Approved v1.0` 凍結・Phase 1A / 1B / 2A / 2B 完了）
- **対象要件**：[01-retrospective-requirements.md](../../product-specs/01-retrospective-requirements.md)（Approved v1.0） / [02-additional-requirements.md](../../product-specs/02-additional-requirements.md)（Approved v1.0）
- **MVP 段階化（ADR-10）**：
  - **v1.0（P0）**：Phase 0.5 〜 Phase 3（ローカル閲覧・整理・12 色マーカー＆引用内メモ・独立メモ・30k 検索・バンドル・ゴミ箱・Single-HTML ポータブル閲覧／差分書き出し）
  - **v1.1（P1）**：Phase 4 〜 Phase 5（PDF/EPUB 高度ビューア・Raindrop 双方向同期［Test Token］・Single-HTML FS Access・自動既読オプション）
  - **v1.2（P2）**：Phase 6 〜 Phase 7（Raindrop OAuth 2.0・Desktop→Single-HTML 一括書き出し・署名／一般リリース）

---

## 全体ロードマップ（Phase 0 → 0.5 → 1A/1B → 2A/2B → 3 → 4 → 5 → 6–7）

| Phase         | マイルストーン                                                                | 主な成果物                                                                                                                                                                                                                                                                                                                                                                                                       | リリース区分            | Exit Gate（完了条件）                                                                                                                                       |
| ------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 0**   | **基盤・仕様 v0.9・ハーネス・骨格（完了）**                                   | 遡行＋追加要件 v0.9、ADR-01〜10、スキーマ v1.1、検索 Conformance Fixture、ハーネス（`AGENTS.md`/Hooks/Rules/Skills/CI）、DS トークン、最小 3 ペイン骨格＋`webclip-core`                                                                                                                                                                                                                                          | 基盤                    | `pnpm check:all`（Lint/型/構造/Vitest/TS+Rust 検索 Conformance/Dual Build/Single-HTML 純度/Playwright `file://`）全通過                                     |
| **Phase 0.5** | **技術スパイク 4 本 ＆ v1.0 承認凍結（完了）**                                | ① **30k ベンチ→Two-Tier 索引採用** ② **Single-HTML `file://` CSP/XSS ＆ Blob Worker 実測通過** ③ **コンパニオン MD 100% 往復＋CodeMirror 6 選定** ④ **Raindrop v1 モック契約全通過**（詳細：[08-phase05-spike-report.md](../../design-docs/08-phase05-spike-report.md)）                                                                                                                                         | ゲート（v1.0 凍結完了） | オーナー承認により要件書を `Approved (v1.0)` へ凍結完了（2026-12-15）                                                                                       |
| **Phase 1A**  | **データ契約・30k 検索エンジン・Rust Read-Only IPC（完了）**                  | `state.db` v1.1 DDL＋`schema_migrations`＋`VACUUM INTO` 自動退避、正規化 `bundle_children`、Rust クエリエンジン＆`LibraryWorkspace`、30,000 件一時ワークスペース生成器（`gen_30k_workspace`：初期 50 行 `0.90ms`・検索 `4.27ms`）、TS/Rust 共通 Conformance（自由語＋演算子＋ソート）100% 一致、Read-Only Tauri IPC コマンド＆型付き `bindings.ts`＋境界検証＋CI ジョブ追加                                      | **v1.0 (P0)**           | 一時ディレクトリ 30k fixture 検証・TS/Rust 検索 100% 一致・`src-tauri` 実コンパイル＆`pnpm check:all` 全通過                                                |
| **Phase 1B**  | **統合ワークスペースシェル ＆ 仮想リスト・検索・フィルタ UI（完了）**         | 36px ヘッダー、28px 左ナビ（基本 4＋開閉コレクション階層＋0.5px ガイド＋システム `unsorted`＋タグ＋12 色＋ゴミ箱）、`@tanstack/react-virtual` 30k 仮想リスト／カード切替、IME 保護＆解除可能検索チップ、3MEMO モノトーンフィルタ、ペインリサイズ＆永続化、コマンドパレット（`⌘K`/`?`）、キーボード＆Reduced Motion、`SkeletonRow`/Error 状態                                                                     | **v1.0 (P0)**           | 30k 仮想リスト DOM 上限実測（`initial=19 / max=26`・`p50=16.7ms / p95=16.7ms`）、1440/1024/390・Dark/Light E2E（Vite＋Single-HTML `file://`）全通過         |
| **Phase 2A**  | **HTML/MD/Split 隔離表示 ＆ 12 色マーカー／引用内メモ／独立メモ MVP（完了）** | Desktop `webclip-clip://` 隔離 CSP ＆ `canonicalize` 脱出拒否、Single-HTML DOMPurify＋外部資産除去＋`sandbox=""`、HTML/MD/Split（Split 時右インスペクター自動収納）、画像 50–200% ズーム・動画リンク、12 色 `<mark>`＆選択ポップオーバー＆引用内メモ UI（ADR-01/02）、Rust 原子保存（`_quotation.md`/`_note.md`＋書込 IPC）、CodeMirror 6 ライブ編集＋Obsidian 4 コールアウト、20 段 `Z` Undo                    | **v1.0 (P0)**           | XSS 遮断 E2E（Vite＋`file://` 双方で script 不発＆外部通信 0）、TS＋Rust コンパニオン MD 往復・CM6 コールアウト・`Z` Undo 全通過（Single-HTML `904.0 KiB`） |
| **Phase 2B**  | **バンドル正規化・ゴミ箱・一括操作・Single-HTML 差分パッチ再統合（完了）**    | `bundle_children` 展開・純粋 `44px` 子行＆同一親内 D&D／上下並替・連続シートノンブル＋`doc-pagebreak`・下部フローティングピル、複数選択＆上部 2 段 `.vw-bulk-header`、論理ソフト削除（`trashed_at`・`#` キー）＆原生 `<dialog role="alertdialog" closedby="closerequest">` 完全削除（Undo 消去＋Raindrop 警告）、TS/Rust FNV-1a 一致 `.webclip-patch.json` 書出＆非破壊マージ（競合時 `.conflict-<ts>.md` 退避） | **v1.0 (P0)**           | Rust 一時ディレクトリ統合テスト 13/13・Vitest 46/46・Playwright E2E 13/13（Vite＋`file://` Single-HTML `949.4 KiB`・外部通信 0）・`src-tauri` Clippy 0 警告 |
| **Phase 3**   | **5 タブインスペクター完成・外部エディター競合保護・取り込み**                | 情報タブ（統一タグ UI・インライン URL 編集・Finder 表示）、共通再帰アウトラインツリー、リンク＆バックリンク、`エディターで開く`＋ファイル監視外部変更＆競合退避（ADR-09 `.conflict-<ts>.md`）、手動 URL／D&D 取り込み（ADR-07 重複 URL・失敗処理）、設定モーダル＆`VACUUM INTO` バックアップ                                                                                                                     | **v1.0 (P0) 完了**      | **v1.0 MVP 受け入れ完了**（全 P0 要件トレース 100%、`pnpm check:all`＋一時ディレクトリ手動受け入れ手順通過）                                                |
| **Phase 4**   | **PDF / EPUB 高度ビューア・モバイルスワイプ・FS Access**                      | PDF 連続スクロール（インライン Worker 対応・ズーム・Preview 型 1 列サムネイル・矩形マーカー・SR テキスト代替）、EPUB 章表示・3 階層目次・CFI マーカー、下部フローティングピル（コンテンツカラムホバー＋2.5s フェード＋双方向同期）、狭幅 BottomSheet/ActionSheet/水平スワイプ差別化、Chromium Single-HTML FS Access（ADR-05）、自動既読オプション（ADR-06）                                                      | **v1.1 (P1)**           | 48p PDF スクロール同期・Single-HTML `file://` PDF 表示・390px タッチスワイプ E2E 全通過                                                                     |
| **Phase 5**   | **Raindrop.io 双方向同期（Test Token）・`inbox/` 自動監視**                   | Raindrop REST v1 双方向同期（Test Token + OS Keychain・12 色・bookmark/highlight `note` 10,000 字ガード・通常削除＆完全削除・定期全 ID 照合・永続 `sync_outbox`・120 req/min 制御）、同期センター画面（要確認比較・送受信・索引再構築・履歴）、`inbox/` 監視自動取り込み                                                                                                                                         | **v1.1 (P1) 完了**      | Raindrop モックサーバー E2E（12 色・note・3-way 競合・429 リトライ・完全削除・トークン非漏洩）全通過                                                        |
| **Phase 6**   | **v1.2 拡張・30,000 件総合最適化・A11y 監査**                                 | Raindrop OAuth 2.0（ADR-04 P2）、Desktop→Single-HTML 一括書き出し（ADR-10 P2）、30,000 件総合プロファイリング＆全 SLA 計測レポート、WCAG 2.1 AA 監査、`mm_2.0_ui` 全 19 画面視覚回帰検収                                                                                                                                                                                                                         | **v1.2 (P2)**           | 30,000 件全 SLA 合格レポート、全 19 画面 Dark/Light 視覚検収通過                                                                                            |
| **Phase 7**   | **パッケージング・署名・実機リリース**                                        | macOS `.dmg` 署名／Notarization CI、Single-HTML リリース成果物添付、バックアップ／復元ユーザーガイド、macOS 実機＋モバイルブラウザー実機検収                                                                                                                                                                                                                                                                     | **Release**             | GitHub Release v1.0 / v1.1 / v1.2 公開、クリーン環境起動確認                                                                                                |

---

## `tauri-specta` 採用規程とフォールバック方針

- `tauri-specta` v2 は現時点（2026-12）で RC 系列（`2.0.0-rc.30` / `specta 2.0.0-rc.29` / Tauri `>= 2.13` 要件）である。
- **厳密ピン**：導入時（Phase 1A）は `Cargo.toml` で `=2.0.0-rc.xx`（および `tauri-specta-pin`）を厳密バージョン固定し、生成物 `src/adapters/tauri/bindings.ts` は Git 管理して PR レビュー対象とする。
- **フォールバック**：Tauri 更新で `tauri-specta` が破損した場合は、直ちに手書き型付き `invoke` ラッパー＋境界スキーマ検証（`BackendPort` 契約）へ切り戻せる構造を維持する（`src/adapters/tauri/` 内に完全隔離）。

---

## テスト安全性規約（厳守）

- すべての自動テスト（Vitest / `cargo test` / Playwright / 30,000 件ベンチ）は **必ず OS 一時ディレクトリ（`tempfile::tempdir()` 等）上で生成した独立 fixture ルート** を使用する。
- 実ユーザーの `~/Webclip` を自動テストから読み書きすることを固く禁止する。実データに対する最終確認は隔離コピー上の手動受け入れチェックリストとして別手順化する。

---

## 各フェーズのバイブコーディング標準サイクル

1. **細粒度 Slice 切り出し**：1 PR あたり 1〜3 個の細粒度 `REQ-*` ID と受け入れ条件を明示。
2. **Red（失敗テスト先書き）**：Vitest / Rust / 共通 Conformance Fixture で失敗テストを追加。
3. **Green（最小実装）**：`BackendPort`・DS トークン・`check-architecture.mjs` を守って実装。
4. **Dual-Target Verify**：`pnpm check:all`（Desktop build + Single-HTML `file://` E2E + Rust core）通過エビデンスを添付。
5. **Doc-Garden**：マイルストーン完了時に `/doc-garden` で `QUALITY_SCORE.md`・`tech-debt-tracker.md` を更新。
