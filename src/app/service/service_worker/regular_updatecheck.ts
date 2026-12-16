import { type SystemConfig } from "@App/pkg/config/config";
import Logger from "@App/app/logger/logger";
import { type ScriptService } from "./script";
import { type SubscribeService } from "./subscribe";

// 如果距离下次检查还有超过30秒，则使用计算的时间；否则使用默认延迟
const MIN_REMAINING_TIME_MS = 30000;
// Service Worker 启动后的默认延迟时间，给予足够的初始化时间
const DEFAULT_FIRST_CHECK_DELAY_MS = 6000;
// 允许在预定时间前最多65秒内触发检查（考虑 alarm 触发时间的不精确性）
const ALARM_TRIGGER_WINDOW_MS = 65000;
// Service Worker 启动后允许执行 alarm 的延迟时间
const ALLOW_CHECK_DELAY_MS = 3000;

export let allowRegularUpdateCheck = 0; // 避免SW启动时alarm触发

export const initRegularUpdateCheck = async (systemConfig: SystemConfig) => {
  // regularScriptUpdateCheck
  const [result, updateCycleSecond] = await Promise.all([
    chrome.storage.local.get(["checkupdate_script_lasttime"]),
    systemConfig.getCheckScriptUpdateCycle(), // check_script_update_cycle
  ]);
  const now = Date.now();
  if (updateCycleSecond === 0) {
    // SW启动时，即使停用了更新功能也要设置一下变数值
    allowRegularUpdateCheck = now + ALLOW_CHECK_DELAY_MS; // 可以触发alarm的更新程序了
    // 设定更改的话，现时的Alarm需要清除。不判断是否SW启动了，总之就清除一下
    chrome.alarms.clear("checkScriptUpdate"); // 如没有可以清除的Alarm，Promise会返回false
    // 不需要检查更新。退出操作
    return;
  }
  let when = 0;
  const checkupdate_script_lasttime = (result.checkupdate_script_lasttime as number) || 0;
  // 有 checkupdate_script_lasttime 而且是单数值（上次的定时更新检查有完成）
  if (checkupdate_script_lasttime && (checkupdate_script_lasttime & 1) === 1) {
    const updateCycleMs = updateCycleSecond * 1000;
    const next = checkupdate_script_lasttime + updateCycleMs;
    if (next > now + MIN_REMAINING_TIME_MS) {
      when = next;
    }
  }
  when = when || now + DEFAULT_FIRST_CHECK_DELAY_MS; // 六秒后触发第一个alarm
  let targetPeriodInMinutes = Math.ceil(updateCycleSecond / 60); // 分钟
  targetPeriodInMinutes = Math.ceil(targetPeriodInMinutes / 5) * 5; // 5的倍数
  if (targetPeriodInMinutes < 15) targetPeriodInMinutes = 15; // 至少15分钟
  chrome.alarms.create(
    "checkScriptUpdate",
    {
      when,
      periodInMinutes: targetPeriodInMinutes,
    },
    () => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        console.error("chrome.runtime.lastError in chrome.alarms.create:", lastError);
        // Starting in Chrome 117, the number of active alarms is limited to 500. Once this limit is reached, chrome.alarms.create() will fail.
        console.error("Chrome alarm is unable to create. Please check whether limit is reached.");
      }
    }
  );
  allowRegularUpdateCheck = now + ALLOW_CHECK_DELAY_MS; // 可以触发alarm的更新程序了
};

// 监听更新周期配置变更，变更后立即重新设定alarm（否则要等到SW重启才会生效）
export const watchRegularUpdateCheck = (systemConfig: SystemConfig) => {
  return systemConfig.addListener("check_script_update_cycle", () => {
    initRegularUpdateCheck(systemConfig);
  });
};

const setCheckupdateScriptLasttime = async (t: number, logger: Logger) => {
  try {
    // 试一下储存。储存不了也没所谓
    await chrome.storage.local.set({ checkupdate_script_lasttime: t });
  } catch (e: any) {
    logger.warn("store script update check time failed", Logger.E(e));
  }
};

// 只会由系统Alarm事件呼叫
export const onRegularUpdateCheckAlarm = async (
  systemConfig: SystemConfig,
  script: ScriptService,
  subscribe?: SubscribeService
) => {
  const now = Date.now();
  if (!allowRegularUpdateCheck || now < allowRegularUpdateCheck) {
    script.logger.info("regular update check skipped", { reason: "sw_warmup" });
    return null; // 避免SW启动时alarm触发
  }
  const [result, updateCycleSecond] = await Promise.all([
    chrome.storage.local.get(["checkupdate_script_lasttime"]),
    systemConfig.getCheckScriptUpdateCycle(), // check_script_update_cycle
  ]);
  if (updateCycleSecond === 0) {
    // 按道理，不会跑到这个条件
    // Alarm应没有触发才对。无论为何，还是清一下alarm吧
    chrome.alarms.clear("checkScriptUpdate");
    script.logger.info("regular update check skipped", { reason: "disabled" });
    // 不需要检查更新。退出操作
    return null;
  }
  const checkupdate_script_lasttime = (result.checkupdate_script_lasttime as number) || 0;
  const targetWhen = checkupdate_script_lasttime + updateCycleSecond * 1000;
  if (targetWhen - ALARM_TRIGGER_WINDOW_MS > now) {
    script.logger.info("regular update check skipped", { reason: "not_due", nextCheckTime: targetWhen });
    return null; // 已检查过了（alarm触发了）
  }
  const storeTime = Math.floor(now / 2) * 2; // 双数
  await setCheckupdateScriptLasttime(storeTime, script.logger); // 双数值：alarm触发了，但不知道有没有真的检查好（例如中途浏览器关了）
  script.logger.info("regular update check triggered", { cycleSeconds: updateCycleSecond });
  const res = await script.checkScriptUpdate({ checkType: "system" });
  try {
    if (subscribe) {
      // 不论 checkScriptUpdate 成功与否，执行 checkSubscribeUpdate
      const checkDisableScript = await systemConfig.getUpdateDisableScript();
      await subscribe.checkSubscribeUpdate(updateCycleSecond, checkDisableScript);
    }
  } catch (e: any) {
    script.logger.error("check subscribe updates failed", Logger.E(e));
  }
  await setCheckupdateScriptLasttime(storeTime + 1, script.logger); // 单数值：alarm触发了，而且真的检查好
  return res;
};
