# Neutral Workspace Design System v3.14.0 — Token & Contract Reference

参照正本：`paulosyanagida/mm_2.0_ui` v3.14.0（`src/foundations/colors.ts`, `src/foundations/primitives.ts`, `src/foundations/library.ts`, `src/foundations/workspace.ts`, `scripts/viewer-preview.ts`）。
実装トークン CSS は [`src/styles/tokens.css`](../../src/styles/tokens.css) に収録する。

## 1. コアカラー（純無彩色 `C=0` × Material 3 Surface Container）

| トークン                 | CSS 変数                   | Dark      | Light     | 用途                                                                                     |
| ------------------------ | -------------------------- | --------- | --------- | ---------------------------------------------------------------------------------------- |
| `surface/sunken`         | `--surface-sunken`         | `#0B0B0B` | `#CECECE` | 凹み面・画像／動画ステージ背景                                                           |
| `surface/base`           | `--surface-base`           | `#161616` | `#F8F8F8` | 主作業面・一覧・本文キャンバス・引用/メモ編集面                                          |
| `surface/raised`         | `--surface-raised`         | `#222222` | `#EBEBEB` | 36px 共通ヘッダー・左ナビ・右インスペクター・引用/メモ固定ヘッダー帯                     |
| `surface/field`          | `--surface-field`          | `#2B2B2B` | `#E1E1E1` | 検索入力欄・セグメント地・カード地                                                       |
| `surface/chrome`         | `--surface-chrome`         | `#353535` | `#D7D7D7` | ニュートラルボタン地                                                                     |
| `surface/elevated`       | `--surface-elevated`       | `#222222` | `#FFFFFF` | メニュー・ポップオーバー・モーダル・ページ送りピル（+ `border/control` + `Elevation/4`） |
| `surface/floating`       | `--surface-floating`       | `#484848` | `#FFFFFF` | Toast・Tooltip                                                                           |
| `state/selected`         | `--state-selected`         | `#3A3A3A` | `#D1D1D1` | raised 面上の純無彩色トーナル選択（枠線なし）                                            |
| `state/selected-on-base` | `--state-selected-on-base` | `#353535` | `#D7D7D7` | base 面上の選択                                                                          |
| `accent`                 | `--accent`                 | `blue/70` | `blue/50` | Primary CTA・フォーカス枠・リンク・チェック（フィルターチェックには不使用）              |

## 2. 役割寸法・余白・タイポグラフィ（密度軸なし）

- **余白スケール**：4pt 固定（`0, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64`）
- **役割寸法**：`--size-row-nav: 28px`、`--size-row: 32px`、`--size-control: 32px`、`--size-control-small: 24px`、`--size-control-large: 40px`
- **フォント**：UI `Noto Sans` + `Noto Sans JP`、読書明朝 `Noto Serif JP`、等幅 `Menlo`（Webfont 同梱なし・OS フォント使用）
- **読書面**：`--typescale-reading-body-size: 16px`（設定で `16/17/18px` 切替）、行高 `1.75`（`28px` 基準）、理想行長 `40ch`

## 3. 横断規約（DS-6〜DS-12）

- **DS-6**：件数は裸の等幅数字（`tabular-nums`）。右サイドバーの `引用`・`リンク`・`バックリンク` は `0` 件も表示し `なし` 文言を出さない。
- **DS-7**：リンクのみ「解除」、その他は「削除」、ゴミ箱最終消去のみ「完全削除」。
- **DS-8**：タグ追加ボタンは `24×24px` 円形破線 `＋` のみ。
- **DS-9**：クローム・空パネル・モーダルに長文説明を常設しない。
- **DS-10**：フィルター・一括選択チェックボックスはモノトーン `Checkbox/Tone=Neutral`。
- **DS-11**：インスペクタータブ帯高さ `36px`。
- **DS-12**：選択行・ホバー行内のチップ・バッジは `--chip-adaptive` / `--chip-adaptive-strong` の相対透過面を使用。
- **状態優先順位**：`Active/Selected > Hover > Default`。
