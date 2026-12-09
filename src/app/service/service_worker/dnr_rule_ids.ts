/**
 * declarativeNetRequest 规则 ID 与 priority 的全仓登记表。
 *
 * 动态规则与会话规则的 ID 各自独立，但在匹配阶段共同参与裁决，因此两类 ID 都登记在此，
 * 新增规则前先在这里占位，避免再出现「两个功能撞同一个写死 ID」。当前占用：
 *
 * | 作用域   | ID              | 用途                                              |
 * | -------- | --------------- | ------------------------------------------------- |
 * | dynamic  | 1 - 2           | 旧版本的安装重定向用过，老安装里可能残留，勿复用  |
 * | session  | 1000 - 1099     | 脚本链接改到安装落地页（script_install_navigation.ts） |
 * | session  | 1100 - 1199     | 确认不是脚本的地址不再改到落地页（同上）          |
 * | dynamic  | 2001 - 2520     | 预留给 PR #1264，尚未落地                         |
 * | session  | 999             | GM_xhr 请求标记头清理（gm_api/mv3_utils.ts）      |
 * | session  | > 10000         | GM_xhr 单次请求头改写（gm_api/dnr_id_controller.ts） |
 *
 * 用户网络规则因此从 1_000_000 起分配，避开上面全部区段。
 */

export const USER_RULE_ID_MIN = 1_000_000;
export const USER_RULE_ID_MAX = 1_099_999;

/** 保留段容量即用户规则条数的结构性上界；真正的上界是浏览器动态规则配额，两者中前者更大。 */
export const MAX_USER_RULES = USER_RULE_ID_MAX - USER_RULE_ID_MIN + 1;

/** 脚本链接改到安装落地页的规则按识别条件下标依次占位。 */
export const INSTALL_REDIRECT_RULE_ID_MIN = 1000;
export const INSTALL_REDIRECT_RULE_ID_MAX = 1099;

/** 确认不是脚本的地址逐个放行，循环占用，只保留最近的这么多个。 */
export const INSTALL_ALLOW_RULE_ID_MIN = 1100;
export const INSTALL_ALLOW_RULE_ID_MAX = 1199;

/**
 * ScriptCat 自身注册的规则统一使用的优先级。
 *
 * DNR 先比 priority，只有 priority 相同才按 allow > block > upgradeScheme > redirect 的动作序裁决。
 * 用户规则的优先级由列表位次映射，上界是 MAX_USER_RULES，严格低于此值，因此在同一个裁决阶段里
 * 用户规则不可能抢在脚本链接改到落地页或 GM_xhr 头改写之前生效。
 */
export const INTERNAL_DNR_PRIORITY = 1_000_000;

export function isUserRuleId(id: number): boolean {
  return id >= USER_RULE_ID_MIN && id <= USER_RULE_ID_MAX;
}
