# Tech Debt Tracker

既知の技術的負債・意図的仮実装・将来の最適化タスクを記録する（解消したら項目を削除または完了履歴へ移動）。

| ID    | 領域                    | 内容                                                                                                                                                                                                                                                                     | 解消予定  |
| ----- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| TD-02 | `src/ui/`               | Phase 3 までで v1.0 MVP（P0）の全 UI（5 タブインスペクター・ADR-09 競合バナー・URL/D&D 取り込み・5 カテゴリー設定・全 P0 ショートカット）を完了。P1 の PDF/EPUB 高度ビューア・狭幅 BottomSheet/ActionSheet・水平スワイプ差別化・Chromium FS Access は Phase 4 で実装予定 | Phase 4   |
| TD-04 | `src/styles/tokens.css` | `mm_2.0_ui` v3.14.0 からエクスポートした正本トークン＋ADR-01 12 色拡張を手動同期中。`mm_2.0_ui` 側への 12 色拡張還元と再同期スクリプト化を検討                                                                                                                           | Phase 6   |
| TD-06 | クロスブラウザー / 実機 | Phase 0.5〜3 で Linux Headless Chromium（Vite＋`file://` 15/15 E2E）と Rust/Raindrop モック契約は検証済み。macOS 実機 Tauri・Safari macOS/iOS・Firefox 実機 `file://` 挙動と個人 Test Token による Raindrop 本番 5 点スモークは Phase 4/5/7 で実機確認が必要             | Phase 4–7 |

### 解消済み履歴

- ~~TD-05 (`webclip-core/index.rs`)~~：Phase 0.5 スパイク 1（30,000 件 / 647 MiB 実測）により Two-Tier 索引（`doc_meta_fts` + `doc_bigrams` + `doc_body_fts`）へ移行し解消（2026-12-15）。
- ~~TD-03 (`src-tauri/`)~~：Phase 1A で `src-tauri/src/commands.rs` Read-Only IPC 実装＋Linux/macOS `tauri-desktop-check` CI ジョブ追加・実コンパイル検証により解消（2026-12-15）。
- ~~TD-01 (`src/adapters/tauri/`)~~：Phase 2A で全書込 IPC（`toggle_fav`/`toggle_read`/`save_note`/`upsert_marker`/`delete_marker`/`replace_markers`/`get_original_html`）＋境界検証＋`webclip-clip://` 隔離プロトコル接続により解消（2026-12-15）。
