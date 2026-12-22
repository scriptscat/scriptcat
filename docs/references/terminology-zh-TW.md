# zh-TW 術語與介面文案規範

本文件是 ScriptCat 繁體中文（`zh-TW`）介面與文件的用語依據。翻譯或修改繁體中文時，目標是讓台灣使用者自然理解，並維持台灣軟體產品介面常見的語氣。

盤點來源：`src/locales/zh-TW/*.json`、`docs/README_zh-TW.md`、`docs/architecture.md`

產品互動參考：[PR #1421 討論](https://github.com/scriptscat/scriptcat/pull/1421)。同步刪除設定以簡短標籤呈現，詳細行為由旁側說明交代。

## 使用原則

1. 避免只有繁體字形、但詞彙與語氣仍偏中國大陸介面的翻譯。
2. 優先使用台灣產品介面慣用詞，例如 `儲存`、`載入`、`設定`、`裝置`、`分頁`。
3. 不對詞彙做機械式全域取代；應先確認英文原意、功能和完整句子。
4. 技術名詞以專案既有術語與台灣開發者常用寫法為準；例如 `expression` 使用 `表達式`，`watch` 使用 `監聽`，不可改為 `運算式` 或 `監看`。
5. 本文件列出的 key 是目前用例，不限制日後在其他文案中套用相同原則。

## A. 現行介面用詞

下表記錄產品目前採用的寫法；新文案沿用相同寫法。

| 概念 | 現行寫法 | 說明 | 目前使用 key |
| --- | --- | --- | --- |
| create | `新建`（腳本）/ `新增`（項目） | 建立腳本的入口用 `新建`，在清單或設定中加入項目用 `新增`。 | `create_user_script`, `create_background_script`, `create_scheduled_script`, `create_script`, `create_success_note` |
| empty state | `尚無` / `暫無` | 兩者並存，沿用所在頁面的寫法。 | `no_data`, `no_logs` |
| general settings | `通用` | 設定分類名稱。 | `general` |
| list | `列表` / `清單` | 兩者並存，沿用所在頁面的寫法。 | `backup_list`, `editor.show_script_list`, `editor.hide_script_list` |
| connect | `連接` / `連線` | 兩者並存，同一功能內保持一致；VSCode、MCP 與模型測試使用 `連接`。 | `auto_connect_vscode_service`, `connect`, `connection_success`, `connection_failed`, `sync_system_connect_failed` |
| run / runtime | `執行`；背景功能與日誌欄位用 `運行` | 腳本執行一律用 `執行`；`背景運行`、`運行時` 為現行名稱。 | `run_at`, `runtime`, `enable_background.title`, `enable_background.prompt_title` |
| weekly | `每星期`（cron 說明）/ `每週`（選項） | | `cron_oncetype.week`, `every_week` |
| referral link | `返傭連結` | | `referral_link_description` |
| help | `幫助` | Help Center 為 `幫助中心`，help translate 為 `幫助翻譯`。 | `helpcenter`, `help_translate` |
| changelog | `更新日誌` | | `ext_update_notification_desc` |
| normal script / tab | `普通腳本` / `普通標籤` | 腳本分類與執行環境選項的現行名稱。 | `create_user_script`, `script_list.sidebar.normal_script`, `script_run_env.normal-tabs` |
| script count | `腳本個數` | | `badge_type_script_count` |
| Enter key | `回車` | | `input_tags_placeholder` |
| apply / other / batch / code / duplicate | `套用`、`其他`、`批次`、`程式碼`、`重複` | 為多數文案的寫法；少數文案仍為 `應用至`、`其它`、`批量`、`代碼`、`重覆`，新文案不沿用。 | `apply_to_run_status`, `setting_sync_content`, `batch_edit`, `script_code`, `error_metadata_line_duplicated` |

## B. 視語境修正

| 目前詞彙 | 建議判斷 | 目前受影響 key |
| --- | --- | --- |
| `目錄` / `資料夾` | 備份與編輯器的 directory 動作現行使用 `目錄`；其他介面可用 `資料夾`，沿用所在功能的寫法。 | `open_backup_dir`, `open_directory`, `script_operation_description`, `get_backup_dir_url_failed` |
| `恢復` / `還原` / `復原` | 編輯器的恢復預設值現行使用 `恢復`；其他情境依語意與所在功能的寫法選擇。 | `restore_default_values` |
| `拉取` | 從雲端取得備份或資料的現行寫法。 | `pulling_data_from_cloud`, `pull_failed` |
| `保存` / `儲存` | UI 的 save 動作用 `儲存`；保存期限、保存證據或一般敘述仍可使用 `保存`。 | `tools_backup_content` |
| `設備` / `裝置` | 使用者持有、同步或連線的 device 介面用 `裝置`；equipment 或設備管理等語境仍可使用 `設備`。 | `setting_sync_content` |
| `打開` / `開啟` | 按鈕、選單或操作指示優先用 `開啟`；一般敘述中的 `打開` 並非錯誤。 | `show_main_sidebar` |
| `聲明` / `宣告` | 程式 metadata declaration 使用 `宣告`；政策、立場或正式 statement 仍使用 `聲明`。 | `error_metadata_line_duplicated` |
| `控制面板` / `面板` / `控制台` | 依實際產品元件與英文原文決定。英文為 `panel` 時優先保留 `面板`；只有 console/dashboard 或既定元件名稱才用 `控制台` / `儀表板`。 | `scheduled_script_description_title`, `background_script_description` |
| `查看` | 台灣可用；選單、模式或系統動作可用 `檢視`，開啟工具則可直接寫 `開啟`。 | `script_list_enable_content`, `develop_mode_guide`, `allow_user_script_guide`, `build_success_message`, `ext_update_notification_desc` |
| `前臺` / `後臺` | foreground/background 用 `前景` / `背景`；frontend/backend 用 `前端` / `後端`；管理系統語境才可能用 `前台` / `後台`。 | `error_script_type_mismatch` |
| `使用者腳本` / `普通腳本` / `頁面腳本` | `使用者腳本` 是一般概念，`普通腳本` 是現行分類標籤，`頁面腳本` 是介面中的頁面執行概念。三者應依顯示位置保留，不因用詞相近而自動合併或互換。 | `script_list_content`, `create_user_script`, `script_list.sidebar.normal_script`, `script_list_enable_content` |
| `Tampermonkey 腳本` | 僅在說明相容性時使用；不要把所有 `使用者腳本` 泛稱或 `普通腳本` 分類改成 Tampermonkey 標籤。 | `docs/README_zh-TW.md`, `docs/architecture.md` |
| `本地` / `本機` | 兩者皆為台灣可用寫法，不應只因 `zh-TW` 在地化而互相取代。`本地` 適合表達 local source / local creation 等與遠端來源相對的概念；`本機` 適合強調目前裝置或與雲端相對的儲存、匯入位置。同一功能流程內應維持一致。 | `source_local_script`, `local`, `importpage.source_local`, `sync_delete_desc`, `tools_backup_content` |
| `腳本站` / `腳本網站` / `腳本中心` | README 將指向 `https://scriptcat.org/zh-TW/search` 的入口稱為 `腳本站`；介面另有 `腳本網站` 與用於尋找、安裝腳本的 `腳本中心`。依顯示位置沿用名稱，不自動互換。 | `script_gallery`, `script_list_title`, `script_list_content`, README |
| `查詢` / `搜尋` | 兩者皆可用；紀錄或資料條件查詢的欄位可保留 `查詢`，搜尋動作與正規表達式搜尋使用 `搜尋`。不因 `zh-CN` 對 `查詢` 的偏好而全域統一。 | `query`, `search_regex`, `search_scripts` |
| `同步刪除` / `腳本刪除同步` | 設定標籤為 `同步刪除`，通知標題為 `腳本刪除同步`；行為由說明文字呈現，不在標籤中擴寫。 | `sync_delete`, `notification.script_sync_delete`, `setting_sync_content`, `sync_delete_desc` |
| `腳本同步儲存空間` | 權限對話框標題的現行寫法。 | `script_operation_title`, `script_operation_description` |

## C. 固定保留的技術詞

| 英文概念 | 固定使用 | 不使用 | 目前使用 key | 理由 |
| --- | --- | --- | --- | --- |
| `expression` | `表達式` | `運算式` | `value_export_expression`, `cookie_export_expression`, `cron_invalid_expr`, `expression_format_error`, `search_regex` | `表達式` 是台灣程式開發語境常見用法，也與既有 `正規表達式` 術語一致。將不同 expression 文案改成 `運算式` 會造成同一概念在介面中不一致，且容易讓人誤解為只限數學或計算公式。 |
| `watch`（檔案變動功能） | `監聽` | `監看` | `watch_file_description`, `watch_file`, `stop_watch_file` | 在開發工具中，watch 表示持續監聽檔案變動並觸發更新，與 watcher、事件監聽等技術概念相連。`監聽` 能保持技術意義與現有文案一致；`監看` 雖可理解，但不作為本專案術語。 |

## 常用標準詞

新增或修改繁體中文文案時，以下寫法可在表列語境中直接沿用；表格中的限定說明同樣屬於規範的一部分。

本表只規定 `zh-TW` 輸出應使用的詞語，不是簡繁轉換表，也不表示右欄詞語在其他 locale 中有誤。右欄記錄的是不適合混入相同 `zh-TW` 介面語境的寫法，並保留其可能出現在繁中草稿中的字形，方便檢查現有文案；它不是其他 locale 正式詞形的逐項引用。例如瀏覽器 extension 在 `zh-TW` 中寫為 `擴充功能`，而 `zh-CN` 可規範地寫為 `扩展`，兩者並非逐字替換關係。

| 在 `zh-TW` 中優先使用 | 不要混入相同 `zh-TW` 介面語境的寫法 |
| --- | --- |
| `匯入` / `匯出` | `導入` / `導出` |
| `檔案` | `文件`（一般使用者檔案語境） |
| `資訊` | `信息` |
| `設定` | `配置` |
| `支援` | `支持` |
| `搜尋` | `搜索` |
| `載入` | `加載` |
| `程式碼` | `代碼` |
| `帳號` | `賬號` |
| `裝置`（使用者持有、同步或連線的 device） | `設備`（同一 device UI 語境；equipment 語境可保留） |
| `網路` | `網絡` |
| `伺服器` | `服務器` |
| `擴充功能` | `擴展` / `插件`（指瀏覽器 extension 時） |
| `滑鼠` | `鼠標` |
| `分頁` | `標籤頁`（指瀏覽器 tab 時；執行環境選項現行為 `標籤`） |
| `正規表達式` | `正則表達式` / `正規運算式` |
| `表達式` | `運算式`（指程式、排程或匯出 expression 時） |
| `監聽檔案` / `停止監聽` | `監看檔案` / `停止監看` |
