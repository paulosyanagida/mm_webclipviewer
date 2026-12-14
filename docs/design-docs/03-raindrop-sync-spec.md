# 03. Raindrop.io 双方向同期仕様

関連要件：`REQ-MGMT-01`、`REQ-SYNC-01`〜`REQ-SYNC-04`

## 1. 対象 API 契約（Raindrop.io REST API v1）

- Base URL: `https://api.raindrop.io/rest/v1/`
- 形式: JSON、タイムスタンプは ISO 8601 UTC
- レート制限: **120 req/min / 認証ユーザー**（クライアント側トークンバケットで 100 req/min へ安全マージン設定、HTTP `429` 時は `X-RateLimit-Reset` または指数バックオフで待機）
- 主要エンドポイント：
  - `GET /user`（接続ユーザー確認）
  - `GET /collections` / `GET /collections/childrens`（親子コレクション取得）
  - `POST|PUT|DELETE /collection`（コレクション同期）
  - `GET /raindrops/0?sort=-lastUpdate&perpage=50&page=N`（全件差分取得）
  - `GET /raindrops/-99?sort=-lastUpdate&perpage=50&page=N`（Trash コレクション差分確認）
  - `POST /raindrop` / `PUT /raindrop/{id}` / `PUT /raindrops/{collectionId}`（送信・バッチ更新）
  - `DELETE /raindrop/{id}`（リモートゴミ箱移動）

## 2. 認証方式とトークン保管

1. **OAuth 2.0**（標準）：外部ブラウザーで認可 → `http://127.0.0.1:<ephemeral_port>/callback` でコード受信 → トークン交換。
2. **Test Token**（上級者・開発用）：Raindrop 設定画面発行の Bearer Token を直接登録。
3. **保管場所**：
   - Tauri 2 Desktop：OS Keychain（`keyring` クレート、サービス名 `mm_webclipviewer.raindrop`）。`state.db` や設定 JSON には接続状態・メールアドレス・最終同期時刻のみ保存。
   - Single-HTML：オプション機能としてセッション内手動トークン入力時のみ実行可能（Raindrop API は CORS 対応）。デフォルトはオフライン動作。

## 3. 同期フィールド所有権とカラー対応

| フィールド                              | 方向         | 備考                                                                   |
| --------------------------------------- | ------------ | ---------------------------------------------------------------------- |
| `title`                                 | 双方向       | 3-way マージ                                                           |
| `url` (`link`)                          | 双方向       | `file://` ローカル専用項目は同期対象外                                 |
| `collection`                            | 双方向       | 親子ツリー（`parent.$id`）を対応付け                                   |
| `tags`                                  | 双方向       | 集合ベース比較。双方変更時は競合カード表示                             |
| `fav` (`important`)                     | 双方向       | Boolean                                                                |
| `highlights`                            | 双方向       | 色変換：`yellow↔amber`, `green↔teal`, `purple/red↔violet`, `blue↔blue` |
| `unread`, `_note.md`, `links`, `bundle` | ローカル専有 | Raindrop へ送信しない                                                  |

## 4. 差分同期アルゴリズム（1 サイクル）

1. **Pull（Raindrop → ローカル）**：
   - コレクション一覧（親＋子）を取得し `collections` テーブルを同期。
   - `last_sync_cursor` より新しい `lastUpdate` を持つ raindrops をページング取得（`perpage=50`）。
   - `raindrop_id` がローカル未存在 → `inbound` キューへ追加しアイテム登録（設定が自動取り込みなら本文取得＋MD 変換）。
   - 既存アイテム → `sync_base_json` と比較し 3-way マージ：
     - リモートのみ変更 → ローカルへ自動適用。
     - ローカルのみ変更 → Push キューへ積む。
     - 双方が同一フィールドを異値へ変更 → `sync_conflicts(kind='field_conflict')` へ記録し上書きしない。
   - Trash コレクション（`-99`）に入った項目 → ローカルに実体がある場合、`sync_conflicts(kind='remote_deleted')` へ記録（**自動削除しない**）。
2. **Push（ローカル → Raindrop）**：
   - ローカル変更キュー（コレクション移動・タグ・お気に入り・タイトル・URL・ハイライト）を送信し、成功後に `sync_base_json` を更新。
3. **索引更新 & 履歴記録**：
   - 変更があったアイテムのみ `index.db` を差分更新し、`sync_history` に結果を記録。
4. **競合解決 UI 反映**：
   - ユーザーが同期センターで「ローカルを採用」または「Raindrop を採用」を選択すると、勝者値を双方へ反映して `sync_base_json` を更新し、要確認件数を減算する（Undo 対象）。
