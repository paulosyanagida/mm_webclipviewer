# Tech Debt Tracker

既知の技術的負債・意図的仮実装・将来の最適化タスクを記録する（解消したら項目を削除または完了履歴へ移動）。

| ID    | 領域                    | 内容                                                                                                                                                                                                 | 解消予定   |
| ----- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| TD-01 | `src/adapters/tauri/`   | Tauri IPC アダプターは Phase 0 では骨格のみ。Phase 1A で `tauri-specta` RC バージョン厳密ピン止め＋生成 `bindings.ts` 検証（破綻時は手書き DTO へ切替）を導入                                        | Phase 1A   |
| TD-02 | `src/ui/`               | Phase 0 の UI は Neutral Workspace DS v3.14.0 (+ ADR-01/02) 最小 3 ペイン垂直スライス。全 19 画面・仮想スクロール・5 タブインスペクター・6 形式ビューアは Phase 1B〜4 で段階実装                     | Phase 1B–4 |
| TD-03 | `src-tauri/`            | `src-tauri/src/` の Tauri シェルは Phase 0 では設定＋最小コマンド骨格（Linux CI で WebKitGTK なしでも `webclip-core` が完走するよう分離）。macOS/Linux フル Tauri ビルドジョブは Phase 1A で CI 追加 | Phase 1A   |
| TD-04 | `src/styles/tokens.css` | `mm_2.0_ui` v3.14.0 からエクスポートした正本トークン＋ADR-01 12 色拡張を手動同期中。`mm_2.0_ui` 側への 12 色拡張還元と再同期スクリプト化を検討                                                       | Phase 6    |
| TD-06 | クロスブラウザー / 実機 | Phase 0.5 で Chromium `file://` と Raindrop モック契約は検証済み。Safari macOS/iOS・Firefox 実機 `file://` 挙動と個人 Test Token による Raindrop 本番 5 点スモークは Phase 4/5 実機確認が必要        | Phase 4–5  |

### 解消済み履歴

- ~~TD-05 (`webclip-core/index.rs`)~~：Phase 0.5 スパイク 1（30,000 件 / 647 MiB 実測）により Two-Tier 索引（`doc_meta_fts` + `doc_bigrams` + `doc_body_fts`）へ移行し解消（2026-12-15）。
