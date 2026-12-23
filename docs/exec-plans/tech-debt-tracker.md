# Tech Debt Tracker

既知の技術的負債・意図的仮実装・将来の最適化タスクを記録する（解消したら項目を削除または完了履歴へ移動）。

| ID    | 領域                        | 内容                                                                                                                                                                                                                                                                                                              | 解消予定                 |
| ----- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| TD-07 | `src/state` / `BackendPort` | 30,000 件一覧は `limit/offset` を backend contract 上は持つが、UI は初回に全件要求する。Desktop では大きな JSON 転送と UI 80ms 目標超過の原因になるため、総件数 count と先頭ページ + 仮想スクロール連動の後続ページ取得へ分離する                                                                                 | Phase 3.1 残課題         |
| TD-08 | 障害注入 / 実機             | macOS 実機 Tauri dev-shell での raw binary IPC・原本保存・再起動・検索は 2026-12-17 に確認済み。ただし書込失敗・空き容量不足・強制終了・部分的書込・Safari/Firefox `file://` の実機検収は未完了。release `.app` スモークも Phase 7 までに必要                                                                     | Phase 3.1 検収           |
| TD-09 | Single-HTML Portable mode   | Portable mode では常時バナーと取り込み警告でセッション限定を明示する段階対応済み。Workspace mode 実装時に、新規取り込み・URL/本文編集・構造変更を capability に応じて有効化し、Portable 側は必要に応じて無効化またはより強い下書き管理へ統一する                                                                  | Phase 3.2                |
| TD-10 | `index.db` 再構築 UX        | 欠損 `index.db` の自動再構築は入ったが、起動時に同期実行される。30,000 件では Phase A/B・進捗表示・失敗再試行・UI 非阻害の検収が必要                                                                                                                                                                              | Phase 3.1 検収           |
| TD-11 | 30k 仮想スクロール性能      | 2026-12-16 E2E では DOM 25/26 行と滑らかさを維持したが、p95 が 16.8ms と目標 16.7ms を 0.1ms 上回る計測が残る。タイマー量子化の可能性はあるが、実機プロファイルで確認し最適化する                                                                                                                                 | Phase 3.1 検収 / Phase 6 |
| TD-12 | link-only 引用ファイル配置  | データスキーマはリンクのみ引用を `quotes/<id>/` に置くが、現行の書込経路は互換位置 `notes/<id>/` を使い続けている。1A の昇格救済は両方を読み byte 単位で保全するが、未昇格アイテムの canonical 配置移行は別スライスで行う                                                                                         | Phase 3.1 残課題         |
| TD-02 | `src/ui/`                   | Phase 3 までで v1.0 MVP（P0）の全 UI（5 タブインスペクター・ADR-09 競合バナー・URL/D&D 取り込み・5 カテゴリー設定・全 P0 ショートカット）を完了。P1 の PDF/EPUB 高度ビューア・狭幅 BottomSheet/ActionSheet・水平スワイプ差別化・Chromium FS Access（Workspace mode）は Phase 3.2、狭幅操作系は Phase 4 で実装予定 | Phase 3.2 / 4            |
| TD-04 | `src/styles/tokens.css`     | `mm_2.0_ui` v3.14.0 からエクスポートした正本トークン＋ADR-01 12 色拡張を手動同期中。`mm_2.0_ui` 側への 12 色拡張還元と再同期スクリプト化を検討                                                                                                                                                                    | Phase 6                  |
| TD-06 | クロスブラウザー / 実機     | Phase 0.5〜3 で Linux Headless Chromium（Vite＋`file://` 15/15 E2E）と Rust/Raindrop モック契約は検証済み。macOS 実機 Tauri dev-shell は Phase 3.1 で確認済み。Safari macOS/iOS・Firefox 実機 `file://` 挙動、release `.app` スモーク、個人 Test Token による Raindrop 本番 5 点スモークは Phase 4/5/7 で確認     | Phase 4–7                |

### 解消済み履歴

- ~~TD-05 (`webclip-core/index.rs`)~~：Phase 0.5 スパイク 1（30,000 件 / 647 MiB 実測）により Two-Tier 索引（`doc_meta_fts` + `doc_bigrams` + `doc_body_fts`）へ移行し解消（2026-12-15）。
- ~~TD-03 (`src-tauri/`)~~：Phase 1A で `src-tauri/src/commands.rs` Read-Only IPC 実装＋Linux/macOS `tauri-desktop-check` CI ジョブ追加・実コンパイル検証により解消（2026-12-15）。
- ~~TD-01 (`src/adapters/tauri/`)~~：Phase 2A で全書込 IPC（`toggle_fav`/`toggle_read`/`save_note`/`upsert_marker`/`delete_marker`/`replace_markers`/`get_original_html`）＋境界検証＋`webclip-clip://` 隔離プロトコル接続により解消（2026-12-15）。
