# Tech Debt Tracker

既知の技術的負債・意図的仮実装・将来の最適化タスクを記録する（解消したら項目を削除または完了履歴へ移動）。

| ID    | 領域                    | 内容                                                                                                                                                                                                                                      | 解消予定   |
| ----- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| TD-01 | `src/adapters/tauri/`   | Phase 1A で Read-Only 7 コマンド＋型付き `bindings.ts`＋境界検証を実装済み。Phase 2A で書込 IPC（`toggleFav`/`toggleRead`/`saveNote`/マーカー編集）を接続し、必要に応じ `tauri-specta` RC ピン導入                                        | Phase 2A   |
| TD-02 | `src/ui/`               | Phase 1B で統合ワークスペースシェル・左ナビ・30k 仮想リスト／カード・3MEMO・コマンドパレット・レスポンシブ実装済み。隔離 HTML/MD/Split・12 色マーカー＆引用内メモ・CodeMirror 6・5 タブインスペクター・PDF/EPUB は Phase 2A〜4 で段階実装 | Phase 2A–4 |
| TD-04 | `src/styles/tokens.css` | `mm_2.0_ui` v3.14.0 からエクスポートした正本トークン＋ADR-01 12 色拡張を手動同期中。`mm_2.0_ui` 側への 12 色拡張還元と再同期スクリプト化を検討                                                                                            | Phase 6    |
| TD-06 | クロスブラウザー / 実機 | Phase 0.5 で Chromium `file://` と Raindrop モック契約は検証済み。Safari macOS/iOS・Firefox 実機 `file://` 挙動と個人 Test Token による Raindrop 本番 5 点スモークは Phase 4/5 実機確認が必要                                             | Phase 4–5  |

### 解消済み履歴

- ~~TD-05 (`webclip-core/index.rs`)~~：Phase 0.5 スパイク 1（30,000 件 / 647 MiB 実測）により Two-Tier 索引（`doc_meta_fts` + `doc_bigrams` + `doc_body_fts`）へ移行し解消（2026-12-15）。
- ~~TD-03 (`src-tauri/`)~~：Phase 1A で `src-tauri/src/commands.rs` Read-Only IPC 実装＋Linux/macOS `tauri-desktop-check` CI ジョブ追加・実コンパイル検証により解消（2026-12-15）。
