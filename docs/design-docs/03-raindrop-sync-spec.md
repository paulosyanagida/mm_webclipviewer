# 03. Raindrop.io 双方向同期仕様（v1.1 — ADR-01〜04 / ADR-08 反映）

関連要件：`REQ-MGMT-01`、`REQ-SYNC-01`〜`REQ-SYNC-04`、ADR-01/02/03/04/08

---

## 1. API 契約 ＆ レート制御

- Base URL: `https://api.raindrop.io/rest/v1/`（JSON、ISO 8601 UTC）
- レート制限：**120 req/min**（クライアント側トークンバケットで 100 req/min 上限、HTTP `429` 時は `X-RateLimit-Reset` または指数バックオフ＋ジッター再試行、`5xx` は最大 5 回再試行後に `sync_outbox.next_retry_at` へ退避）
- 主要エンドポイント：
  - `GET /user`（アカウント確認）
  - `GET /collections` / `GET /collections/childrens` / `POST|PUT|DELETE /collection`
  - `GET /raindrops/0?sort=-lastUpdate&perpage=50&page=N`（全非 Trash 差分）
  - `GET /raindrops/-99?sort=-lastUpdate&perpage=50&page=N`（Trash 差分）
  - `POST /raindrop` / `PUT /raindrop/{id}` / `PUT /raindrops/{collectionId}`
  - `DELETE /raindrop/{id}`（通常削除→Trash `-99` 移動；すでに `-99` にある項目または `DELETE /raindrops/-99`＋`ids` で**完全削除**）
  - ハイライト更新／削除：`PUT /raindrop/{id}` の `highlights` 配列（削除時は `{ "_id": "...", "text": "" }` を送信）

---

## 2. 認証方式と優先度（ADR-04）

| フェーズ       | 方式                           | 保管先                                                                 | 備考                                                                                                                                                         |
| -------------- | ------------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **v1.1（P1）** | **Test Token（Bearer Token）** | OS Keychain（`keyring` クレート、service `mm_webclipviewer.raindrop`） | `client_secret` 不要・有効期限切れなし・個人利用に最確実                                                                                                     |
| **v1.2（P2）** | **OAuth 2.0**                  | OS Keychain（access + refresh token）                                  | Raindrop 登録済み固定リダイレクト（例：カスタムスキームまたは固定ローカルポート＋トークン交換中継設計）、有効期限リフレッシュ、HTTP 401 時の再認証 UX を実装 |

- トークンは `state.db`・設定 JSON・ログ・クラッシュレポートへ一切出力しない。

---

## 3. 同期対象フィールド・12 色・note 双方向規約（ADR-01 / ADR-02 / ADR-08）

| フィールド                                               | 方向                          | 変換・競合・制約                                                                                                                                                                                                         |
| -------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `title`                                                  | 双方向                        | 3-way マージ（Raindrop 上限 1,000 文字）                                                                                                                                                                                 |
| `url` (`link`)                                           | 双方向                        | `file://` ローカル専用項目は同期対象外                                                                                                                                                                                   |
| `collection`                                             | 双方向                        | 階層親子対応。システム固定 `unsorted` ↔ Raindrop Unsorted (`_id = -1`) を 1:1 対応                                                                                                                                       |
| `tags`                                                   | 双方向                        | 集合比較。双方変更時は競合カード表示                                                                                                                                                                                     |
| `fav` (`important`)                                      | 双方向                        | Boolean                                                                                                                                                                                                                  |
| **`_note.md` ↔ ブックマーク `note`**                     | **双方向（ADR-02）**          | 先頭 H1 `# <title>_note` を除いた本文を同期。Raindrop 上限 **10,000 文字** を超える場合は切り詰めず送信を保留し、`sync_conflicts(kind='note_truncated')` として要確認通知                                                |
| **`markers` / `_quotation.md` ↔ `highlights`**           | **双方向（ADR-01 / ADR-02）** | **12 色（`yellow, orange, red, pink, purple, indigo, blue, cyan, teal, green, brown, gray`）を 1:1 非破壊対応**。**ハイライト内 `note` ↔ 引用内メモ UI（`markers.note`）** も双方向同期。削除は `{ _id, text: "" }` 送信 |
| `unread`, `item_links`, `bundle_children`, `clips/` 実体 | ローカル専有                  | Raindrop へ送信しない                                                                                                                                                                                                    |

---

## 4. 削除・完全削除 ＆ 定期全 ID 照合（ADR-03）

| 操作元                  | 操作                  | 同期挙動                                                                                                                                                                                                                                             |
| ----------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ローカル → Raindrop** | 削除（ゴミ箱移動）    | `sync_outbox(op='trash')` → `DELETE /raindrop/{id}`（Raindrop Trash `-99` へ移動）                                                                                                                                                                   |
| **ローカル → Raindrop** | ゴミ箱から復元        | `sync_outbox(op='restore')` → `PUT /raindrop/{id}` で元 `collection.$id` へ復帰                                                                                                                                                                      |
| **ローカル → Raindrop** | **完全削除（Purge）** | `trash-confirm` `alertdialog` で「ローカルファイル・引用・メモおよび Raindrop 側からも完全削除されます」と明示確認後、ローカル消去＋`sync_outbox(op='purge')` → Raindrop Trash `-99` から完全削除                                                    |
| **Raindrop → ローカル** | Trash `-99` 移動      | ローカルの `trashed_at` / `trashed_by='Raindrop 同期'` を立てて論理ゴミ箱移動（**実ファイル・引用・メモは保持**）                                                                                                                                    |
| **Raindrop → ローカル** | **完全削除（消失）**  | `-99` 差分だけでは検出漏れするため、**定期（例：1 日 1 回または手動フル同期時）に全 `raindrop_id` の存在照合**を実施。消失を検知した項目はローカル実体を自動消去せず、`sync_conflicts(kind='remote_deleted')` として同期センター「要確認」へ提示する |

---

## 5. 永続 `sync_outbox` と 1 サイクル実行手順

1. ローカルでの変更はトランザクション内で `state.db` 本体と同時に `sync_outbox` へ記録する（オフライン・クラッシュ耐性）。
2. **Pull**：コレクション同期 → `last_sync_cursor` 以降の `/raindrops/0` ＆ `/raindrops/-99` 差分取得 → `sync_base_json` との 3-way マージ（競合は `sync_conflicts` へ隔離、上書きしない）。
3. **Push**：`sync_outbox` の期限到来エントリを順序処理（429/5xx 時は `attempts` 加算＋`next_retry_at` 更新で次回再試行）。成功項目は `sync_base_json` を更新し outbox から削除。
4. **Reconcile（定期）**：全 `raindrop_id` 一覧との突合でリモート完全削除を検出し `remote_deleted` を登録。
5. **Index & History**：変更アイテムのみ `index.db` 差分更新、`sync_history` へ記録。
