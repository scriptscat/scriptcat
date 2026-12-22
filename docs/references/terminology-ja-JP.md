# 日本語（ja-JP）用語・UI 文言ガイドライン

本書は、ScriptCat の日本語（`ja-JP`）UI およびドキュメントで使用する用語と UI 文言の基準です。日本語の文言を翻訳または修正する際は、日本語として自然で、製品 UI として一貫した表現を使用します。

用例の参照元：`src/locales/ja-JP/*.json`、`docs/README_ja.md`、`docs/architecture.md`

## 外来語表記の基準

個別に本書または製品用語として指定していない外来語は、最新の JIS に沿う表記を既定とします。現時点で参照する基準は `JIS Z 8301:2019` であり、同規格の外来語表記は主として内閣告示第二号「外来語の表記」（平成3年6月28日）によります。

- 語末の `-er`、`-or`、`-ar` などに対応する長音は、原則として長音符号 `ー` を付けます。例：`サーバー`、`ユーザー`、`エディター`。
- 本書で固定している製品名、API 名、第三者サービス名、コード上の識別子は、一般的な外来語表記への機械的置換対象にしません。
- 既存の `ja-JP` 文言がこの原則と異なる場合でも、本書の追加だけを理由に直ちに変更しません。意味、UI の表示箇所、既存の利用実績を確認する後日の監査対象とします。

参照：

- [`JIS Z 8301:2019`（日本規格協会）](https://webdesk.jsa.or.jp/books/W11M0090/index/?bunsyo_id=JIS+Z+8301%3A2019)
- [文化庁「外来語の表記」（平成3年内閣告示第二号）](https://www.bunka.go.jp/kokugo_nihongo/sisaku/joho/joho/kijun/naikaku/gairai/index.html)

## 基本方針

1. 日本語 UI として自然で、簡潔に操作内容が伝わる文言を使用します。
2. 製品内ですでに確立しているスクリプト種別、機能名、技術用語を維持します。
3. 単語だけを見て一括置換せず、機能、原文の意味、周辺の UI 文言を確認します。
4. placeholder、HTML/React タグ、i18next の補間形式、`@grant`、`@match`、`@exclude` などの識別子は変更しません。
5. 個別指定のない外来語を新たに導入する場合は、上記の外来語表記基準に従います。
6. 本書に記載した key は現在の用例であり、同じ機能・同じ意味の新規文言には同じ用語原則を適用します。
7. 現行翻訳に複数の表現がある場合は、監査が完了するまで新しい統一ルールを推測して導入しません。
8. UI ラベルは短く明確にし、動作の詳細や注意事項は説明文またはツールチップで補います。

## A. 製品・機能の標準用語

| 概念 | 使用する表記 | 現行用例 key | 備考 |
| --- | --- | --- | --- |
| user script | `ユーザースクリプト` | `create_user_script`, `script_list_content` | 一般名として使用します。 |
| normal userscript type | `ユーザースクリプト` / 現行カテゴリ名 `通常スクリプト` | `create_user_script`, `script_list.sidebar.normal_script` | バックグラウンドスクリプトやスケジュールスクリプトと統合しないでください。 |
| Tampermonkey compatibility | `Tampermonkey 互換ユーザースクリプト` / `Tampermonkey のスクリプト` | `docs/README_ja.md`, `docs/architecture.md` | 互換性を説明する場合に使用し、一般名やカテゴリ名を一律に置き換えないでください。 |
| page script | `ページスクリプト` | `script_list_enable_content` | ページ上で動作する概念を示す UI 表記です。現行の `通常スクリプト` カテゴリ名とは表示箇所を確認して使い分けます。 |
| background script | `バックグラウンドスクリプト` | `create_background_script`, `background_script`, `enable_background.description` | 実行方式を示す製品用語です。 |
| scheduled script | `スケジュールスクリプト` | `create_scheduled_script`, `scheduled_script`, `scheduled_script_description_title` | 定時実行のスクリプト種別です。 |
| ScriptCat extension | `ScriptCat拡張機能` | `welcome_title`, `ext_update_notification` | locale ファイルの現行表記を基準とします。 |
| script center | `スクリプトセンター` | `script_list_title`, `script_list_content` | README にも使用例があります。 |
| sync deletion | `同期削除` / `スクリプト同期削除` | `sync_delete`, `notification.script_sync_delete` | 設定ラベルと通知タイトルの現行表記です。動作の詳細は説明文で補います。 |

## B. UI 操作・状態の標準表現

| 概念 | 使用する表記 | 現行用例 key | 備考 |
| --- | --- | --- | --- |
| create | `新しい...を作成` / `作成` | `create_script`, `create_background_script`, `create_success_note` | ボタンでは短く、説明文では目的語を補います。 |
| save / save as | `保存` / `名前を付けて保存` | `save`, `save_as`, `save_success` | 現行 UI と揃えます。 |
| import / export | `インポート` / `エクスポート` | `import`, `export`, `import_file`, `export_file` | 現行の外来語表記を維持します。 |
| install | `インストール` | `script`, `success`, `failed` | 現行 UI と揃えます。 |
| run / runtime | `実行` / `ランタイム` | `run`, `running`, `runtime`, `run_at` | `runtime` は `ランタイム` を維持します。 |
| enable / disable | `有効` / `無効`、操作文では `有効にする` / `無効にする` | `enable`, `disable`, `enabled_label`, `enable_background.title`, `in_use`, `sync_system_closed` | 状態表示には `有効` / `無効` を優先します。 |
| settings | `設定` | `settings`, `script_setting`, `editor_config` | 現行 UI と揃えます。 |
| permission | `権限` / `許可` | `permission`, `permission_management`, `duration_once` | 権限の種類は `権限`、許可する操作は `許可` を使用します。 |
| connection | `接続` | `connect`, `connection_success`, `sync_system_connect_failed` | 状態を表す `closed` は機能の意味に応じて訳します。 |
| synchronization | `同期` | `script_sync`, `sync_status`, `setting_sync_title` | 名詞ラベルでは `スクリプト同期` のように対象を添えます。 |
| restore | `復元` | `restore`, `restore_default_values` | 現行 UI と揃えます。 |
| load / reload | `読み込み` / `再読み込み` | `loading`, `loading_title`, `click_to_reload` | 現行 UI と揃えます。 |
| tabs | `タブ` | `close_current_tab`, `script_run_env.all`, `script_run_env.normal-tabs` | 現行の外来語表記を維持します。 |
| interface display | `表示` / `非表示` | `badge_type_none`, `editor.show_script_list`, `editor.hide_script_list` | 表示状態および表示操作に使用します。 |
| action / operation | `アクション` / `操作` | `action`, `script_list_action_title` | 列名と操作欄の見出しは `アクション`、説明文では `操作` を使用します。 |
| silent update | `静かに更新する` | `silent_update_non_critical_changes` | 設定項目の現行表記です。更新結果の表示では `サイレント` も使用されています。 |
| issue report | `バグ/問題フィードバック` | `report_issue` | 現行表記です。 |

## C. 文脈を確認する用語

| 概念 | 現行表記 | 判断基準 | 現行用例 key |
| --- | --- | --- | --- |
| local / cloud | `ローカル` / `クラウド` | 端末上の保存先、作成元、インポート元は `ローカル`、同期先は `クラウド` を使用します。 | `local`, `source_local_script`, `importpage.source_local`, `tools_backup_content` |
| directory / path | `ディレクトリ` / `パス` | ファイルシステムを扱う開発機能では、現行の `ディレクトリ` を維持します。一般向け機能へ拡大する場合は別途確認します。 | `open_directory`, `open_backup_dir`, `script_operation_description`, `watch_file_description` |
| panel / console | `パネル` / `コンソール` | `panel` は `パネル`、開発者ツールの console は `コンソール` とし、相互に置換しません。 | `background_script_description`, `build_success_message` |
| check / confirm | `チェック` / `確認` | 更新確認の UI には両表現が現存します。新しい文言では周辺 UI に合わせ、統一はレビュー後に行います。 | `check_update`, `updatepage.main_header`, `updatepage.status_checking_updates` |
| source | `ソース` / `インストール元` | 外部リソースや出所一般は `ソース`、導入元を明示する欄では `インストール元` を使用しています。 | `source`, `importpage.col_source` |
| query / filter | `クエリ` / `検索` / `絞り込み` | ログ画面の query ボタンは `クエリ`、一般の検索操作は `検索`、結果を条件で狭める説明は `絞り込み` を使用します。 | `query`, `enter_filter_conditions`, `filtered_logs` |
| match / exclude | `マッチ` / `除外`、ラベルでは `ウェブサイトマッチ（@match）` / `ウェブサイト除外（@exclude）` | エディターの現行表記です。`@match` / `@exclude` は識別子として保持します。 | `add_match`, `add_exclude`, `website_match`, `website_exclude`, `match` |
| storage access / operation | `ストレージにアクセス` / `ストレージ` | 許可ダイアログは一般のファイルストレージへのアクセス確認であり、同期機能に限定しません。タイトルでは対象への `アクセス` を明確にし、説明文で具体的操作を補います。 | `script_operation_title`, `script_storage`, `storage_api` |

## D. 固定して扱う技術用語

| 英語概念 | 現行表記 | 現行用例 key | 理由 |
| --- | --- | --- | --- |
| regular expression | `正規表現` | `search_regex` | 日本語の開発用語として定着しており、別表記へ変更しません。 |
| cron expression | `cron 式` | `cron_invalid_expr`, `error_cron_invalid` | cron の入力エラーでは現行の短い表記を維持します。 |
| expression（入力・エラー文言） | `式` | `value_export_expression`, `cookie_export_expression`, `expression_format_error` | 入力欄と形式エラーでは現行の `式` を維持します。`schedule_cron_label` の `スケジュールタスク` は式そのものではなく、その表示欄のラベルです。 |
| watch file changes | `監視` | `watch_file_description`, `watch_file`, `stop_watch_file` | ファイル変更の watch 機能は `監視` として統一されています。 |
| metadata declaration | `宣言` | `error_metadata_line_duplicated` | metadata 行の declaration を示す技術用語です。 |
| storage | `ストレージ` | `script_storage`, `storage_api`, `script_operation_title` | API・保存領域の機能名として使用します。 |
| background execution | `バックグラウンド実行` | `enable_background.title`, `enable_background.description` | バックグラウンドスクリプトと関連する機能名として維持します。 |
| ESLint / VSCode / API names | 原文の固有名を維持 | `enable_eslint`, `eslint_rules`, `vscode_url`, `storage_api` | 製品名・API 名は翻訳せず、必要に応じて周辺文言のみ調整します。 |

## E. 後日レビュー対象

以下は現行翻訳を否定するものではありません。既存ファイル内に複数の表記または意味確認が必要な箇所があるため、後日の日本語レビューで確認します。本書の作成だけを理由に変更しません。

| 対象 | 現行の状況 | 現行用例 key |
| --- | --- | --- |
| subscription | `サブスクライブ` と `サブスクリプション` が使用されています。機能名としてどちらを採用するか確認が必要です。 | `subscribe`, `subscribe_url`, `source_subscribe_link`, `notification.subscribe_update` |
| documentation link locale | locale 文言内のドキュメントリンクに `/en/` または locale を含まない URL があります。利用可能な日本語ページを確認してから変更します。 | `develop_mode_guide`, `allow_user_script_guide`, `script_list_action_content` |
| 外来語の語末長音 | 外来語表記の既定では長音符号を付けますが、現行文言に `エディタ`、`エディタ設定` など既存表記があります。製品内での統一範囲を確認してから変更します。 | `editor_config`, `editor_type_definition`, `editor_config_description`, `editor_type_definition_description`, `editor_config_reset`, `editor_config_saved`, `editor_config_format_error`, `editor_type_definition_reset`, `editor_type_definition_saved` |
