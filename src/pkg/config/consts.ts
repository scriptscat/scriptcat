// 设备相关的配置项，存储在 chrome.storage.local 而非 sync
// 这些配置不应跨设备同步（如云同步认证、VSCode 连接、UI 布局等）
export const STORAGE_LOCAL_KEYS: Set<string> = new Set([
  "cloud_sync", // 云同步配置（token 存在本地，不应跨设备同步）
  "backup", // 备份配置（含设备相关 filesystem params）
  "cat_file_storage", // CAT 文件存储配置
  "vscode_url", // VSCode 连接地址（设备相关）
  "vscode_reconnect", // VSCode 自动重连
  "language", // 语言偏好（可能因设备不同）
  "check_update", // 扩展更新通知及已读状态（各设备已读状态独立）
  "sponsors", // 从服务端拉取的赞助商数据，各设备各自拉取
  "enable_script", // 全局脚本开关（设备独立）
  "enable_script_incognito", // 隐身模式开关（浏览器级别）
  "external_access_enabled", // 外部接入开关（设备相关，绝不跨设备同步）
  "external_access_url", // 外部接入 sctl 地址（设备相关）
  "external_access_write_policy", // 外部接入 · 写操作策略（设备相关）
  "external_access_source_read_policy", // 外部接入 · 源码读取策略（设备相关）
  "external_access_pairing", // 外部接入长期共享密钥 K（绝不跨设备同步）
  "keep_ext_background_alive", // Chrome service worker 和 offscreen 保活开关
  // 新建脚本模板：用户手写的代码，三份合计很容易超过 chrome.storage.sync 单项 8KB 配额，
  // 而 ChromeStorage.set 不检查 lastError，超额会静默丢失
  "script_templates",
]);
