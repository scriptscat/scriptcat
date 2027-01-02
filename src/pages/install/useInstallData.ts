import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Script } from "@App/app/repo/scripts";
import { SCRIPT_STATUS_ENABLE, SCRIPT_STATUS_DISABLE } from "@App/app/repo/scripts";
import type { Subscribe } from "@App/app/repo/subscribe";
import type { SCMetadata } from "@App/app/repo/metadata";
import type { ScriptInfo } from "@App/pkg/utils/scriptInstall";
import { getTempCode } from "@App/pkg/utils/scriptInstall";
import { prepareScriptByCode, prepareSubscribeByCode, fetchScriptBody, parseMetadata } from "@App/pkg/utils/script";
import { uuidv4 } from "@App/pkg/utils/uuid";
import { nextTimeDisplay } from "@App/pkg/utils/cron";
import { prettyUrl } from "@App/pkg/utils/url-utils";
import { formatBytes } from "@App/pkg/utils/utils";
import { i18nName, i18nDescription } from "@App/locales/locales";
import {
  scriptClient,
  subscribeClient,
  agentClient,
  externalAccessClient,
  installCompleteClient,
} from "@App/pages/store/features/script";
import type { TLocalWatchInvalidated } from "@App/app/service/queue";
import { subscribeMessage } from "@App/pages/store/global";
import type { SkillConfigField } from "@App/app/service/agent/core/types";
import { loadHandle } from "@App/pkg/utils/filehandle-db";
import { startFileTrack, unmountFileTrack, type FTInfo } from "@App/pkg/utils/file-tracker";
import { TempStorageDAO } from "@App/app/repo/tempStorage";
import { EnableAgent } from "@App/app/const";
import { derivePermissions, derivePermissionDiff, type PermissionRow } from "./permissions";
import {
  deriveVersion,
  deriveAntifeatures,
  deriveScheduleInfo,
  deriveDiffStat,
  type VersionDisplay,
  type AntifeatureType,
  type ScheduleInfo,
  type DiffStat,
} from "./model";
import { deriveCompatMarks, type CompatMarks } from "./compat";

export interface InstallView {
  isUpdate: boolean;
  /** 该脚本正躺在回收站里：安装即还原其身份，value/权限不会丢失 */
  inTrash: boolean;
  isSubscribe: boolean;
  name: string;
  iconUrl?: string;
  author?: string;
  source: string;
  description?: string;
  version: VersionDisplay;
  permissions: PermissionRow[];
  antifeatures: AntifeatureType[];
  schedule: ScheduleInfo;
  scheduleNextRun?: string;
  code: string;
  /** 更新态时的旧版本代码,用于代码卡内联 diff;全新安装为 undefined */
  oldCode?: string;
  /** 更新态代码增删行统计,用于代码卡头 +N −M 徽章;无旧代码/无变化为 undefined */
  diffStat?: DiffStat;
  /** 订阅安装时声明的脚本 URL 列表(@scriptURL) */
  subscribeScripts: string[];
  /** 由 MCP 客户端请求安装时附加;非 MCP 来源为 undefined */
  externalAccess?: ScriptInfo["externalAccess"];
  /** 写了但脚本猫不会执行的指令与 GM 能力,就近标在权限行上 */
  compat: CompatMarks;
}

/**
 * 纯函数:由「已准备好的脚本/订阅 + 旧版本」组装安装页展示视图。
 * oldVersion 为 null 表示全新安装,字符串表示更新。
 */
export function assembleInstallView(args: {
  isUpdate: boolean;
  inTrash?: boolean;
  scriptInfo: ScriptInfo;
  action: Script | Subscribe;
  code: string;
  oldVersion: string | null;
  oldCode?: string;
  /** 已安装脚本的元数据,作为权限差异的基线;全新安装与订阅为 undefined */
  oldMetadata?: SCMetadata;
}): InstallView {
  const { isUpdate, inTrash, scriptInfo, action, code, oldVersion, oldCode, oldMetadata } = args;
  const metadata = scriptInfo.metadata;
  const schedule = deriveScheduleInfo(metadata);
  return {
    isUpdate,
    inTrash: inTrash === true,
    isSubscribe: scriptInfo.userSubscribe,
    name: i18nName(action),
    iconUrl: metadata.icon?.[0],
    author: metadata.author?.[0],
    source: prettyUrl(scriptInfo.url),
    description: i18nDescription(action),
    version: deriveVersion(metadata.version?.[0], oldVersion),
    permissions: oldMetadata ? derivePermissionDiff(oldMetadata, metadata) : derivePermissions(metadata),
    antifeatures: deriveAntifeatures(metadata),
    schedule,
    scheduleNextRun: schedule?.kind === "cron" ? nextTimeDisplay(schedule.expression) : undefined,
    code,
    oldCode,
    diffStat: oldCode !== undefined && oldCode !== code ? deriveDiffStat(oldCode, code) : undefined,
    subscribeScripts: scriptInfo.userSubscribe ? metadata.scripturl || [] : [],
    externalAccess: scriptInfo.externalAccess,
    compat: deriveCompatMarks(metadata, code),
  };
}

export interface SkillInstallData {
  skillMd: string;
  metadata: { name: string; description: string; version?: string; config?: Record<string, SkillConfigField> };
  prompt: string;
  scripts: Array<{ name: string; code: string }>;
  references: Array<{ name: string; content: string }>;
  isUpdate: boolean;
  installUrl?: string;
}

export type InstallState =
  | { status: "loading"; source?: string; bytesText?: string; percent?: number; mode?: "install" | "update" }
  | { status: "invalid" }
  // 待安装代码已被暂存清理回收：与一般加载失败区分开，重试同一段取数不可能成功
  | { status: "expired" }
  | { status: "error"; message: string }
  | { status: "ready"; view: InstallView }
  | { status: "skill"; skill: SkillInstallData };

/** 一次安装动作的结果，供主按钮的「✓ 已安装」与页面顶部的常驻成功条读取 */
export interface InstallResult {
  name: string;
  version?: string;
  /** 订阅与技能没有启用开关，此时为 undefined，成功条不展示启用状态 */
  enabled?: boolean;
  /** 可在编辑器中打开的脚本 uuid；订阅、技能，以及安装实际在服务端完成的外部接入都不提供 */
  editorUuid?: string;
  kind: "install" | "update" | "subscribe";
  /** 本次安装后页面会淡出并自动关闭：此时不展示常驻成功条，只把按钮的 ✓ 亮完 */
  closing: boolean;
}

/**
 * 安装动作的就地反馈。确认用户「刚刚做的」同步动作要长在按钮和页面里，
 * 而不是从屏幕角落飞出一张会自己消失的飘窗（#1669）。
 */
export type InstallOutcome =
  | { phase: "idle" }
  | { phase: "installing" }
  | { phase: "installed"; result: InstallResult }
  | { phase: "failed"; message: string };

export interface InstallOptions {
  closeAfterInstall?: boolean;
  noMoreUpdates?: boolean;
  rememberSession?: boolean;
}

const versionOf = (old: { metadata: { version?: string[] } } | undefined): string | null =>
  old ? (old.metadata.version?.[0] ?? "N/A") : null;

const buildScriptInfo = (uuid: string, code: string, url: string, metadata: SCMetadata): ScriptInfo => ({
  url,
  code,
  uuid,
  userSubscribe: metadata.usersubscribe !== undefined,
  metadata,
  source: "user",
});

// 安装成功后停留的时长：先让主按钮的「✓ 已安装」被真正看见、整页淡出走完，再离开。
// 旧值 300ms 短于一次视觉确认所需，用户只会看到一道残影（#1669）。
const LEAVE_DELAY_MS = 700;

// 安装页可能是 ScriptCat 新建的独立标签，也可能由 declarativeNetRequest 接管用户原标签。
// 前者由 chrome.tabs.create 创建且没有可返回的安装历史，后者才可能有上一页；
// 因此只需用 history.length 区分返回与关闭，不要让入口标记承担第二种语义。
// install()/close() 等可能在短时间内被重复触发(如用户连续点击、close 与 install 的
// setTimeout 前后脚打到)，leaveInstallPageRunning 防止 back()/close() 被并发调用多次；
// 推到 requestAnimationFrame 里执行，让触发它的那次交互(如按钮点击态)先完成一帧渲染。
let leaveInstallPageRunning = false;
const leaveInstallPage = () => {
  if (leaveInstallPageRunning) return;
  leaveInstallPageRunning = true;
  requestAnimationFrame(() => {
    leaveInstallPageRunning = false;
    if (window.history.length > 1) {
      window.history.back();
    } else {
      window.close();
    }
  });
};

// 安装完成页在文档站上，换过去之前先确认它真的可用：网络不通时只会停在浏览器的报错页；
// 而文档站对不存在的地址会以 200 返回「找不到页面」，状态码分辨不出来，所以要求页面带上这个标记。
const COMPLETE_PAGE_PROBE_TIMEOUT_MS = 2000;
const COMPLETE_PAGE_MARKER = "scriptcat-install-complete";
const resolveInstallCompletePage = async (uuid: string): Promise<string | undefined> => {
  const url = await installCompleteClient.prepare(uuid);
  if (!url) return undefined;
  try {
    const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(COMPLETE_PAGE_PROBE_TIMEOUT_MS) });
    return res.ok && (await res.text()).includes(COMPLETE_PAGE_MARKER) ? url : undefined;
  } catch {
    // 探测失败即视为不可访问，交给调用方走原来的离开方式
    return undefined;
  }
};

const leaveToInstallCompletePage = (uuid: string) => {
  // 查询与停留计时同时开始；失败处理必须立即挂上，不能等停留结束，否则查询失败会先被当成未处理的 rejection
  const completePage = resolveInstallCompletePage(uuid).catch((e) => {
    console.error("prepare install complete page failed", e);
    return undefined;
  });
  const stay = new Promise((resolve) => setTimeout(resolve, LEAVE_DELAY_MS));
  void Promise.all([completePage, stay]).then(([url]) => (url ? window.location.replace(url) : leaveInstallPage()));
};

let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
const startKeepAlive = (uuid: string) => {
  const tick = () => {
    new TempStorageDAO().update(uuid, { savedAt: Date.now() }).catch(() => {});
  };
  tick();
  clearInterval(keepAliveTimer);
  keepAliveTimer = setInterval(tick, 30_000);
};

export interface UseInstallData {
  state: InstallState;
  /** 安装动作自身的反馈阶段(加载态由 state 承载) */
  outcome: InstallOutcome;
  enabled: boolean;
  setEnabled: (v: boolean) => void;
  localFile: boolean;
  watching: boolean;
  /** 正在监听的本地文件名(仅本地文件场景有值) */
  watchFileName?: string;
  /** 最后一次因文件变更自动重装的本地化时间(未发生过则为 undefined) */
  lastSync?: string;
  watchSuperseded: boolean;
  watchStopReason?: "removed" | "replaced";
  toggleWatch: () => void | Promise<void>;
  install: (opts?: InstallOptions) => Promise<void>;
  close: (opts?: { noMoreUpdates?: boolean }) => Promise<void>;
  /** 「关闭且不再检查更新」未能保存的原因；此时页面不离开 */
  closeError?: string;
  rejectExternalAccess: () => Promise<void>;
  installSkill: () => Promise<void>;
  cancelSkill: () => void;
  retry: () => void;
  /** 待安装代码已过期时的出口：请服务端重新检查该脚本的更新并重新备料 */
  recheck: () => void;
  /** 失败后重放刚才那次安装动作(供内联错误条的重试按钮) */
  retryInstall: () => void;
}

interface LocalWatch {
  id: string;
  uuid: string;
  unsubscribe?: () => void;
  tracker?: FTInfo;
}

export function useInstallData(): UseInstallData {
  const { t } = useTranslation(["install", "common"]);
  const [state, setState] = useState<InstallState>({ status: "loading" });
  const [outcome, setOutcome] = useState<InstallOutcome>({ phase: "idle" });
  const [closeError, setCloseError] = useState<string>();
  const [enabled, setEnabledState] = useState(false);
  const [localFile, setLocalFile] = useState(false);
  const [watching, setWatching] = useState(false);
  const [watchStopReason, setWatchStopReason] = useState<UseInstallData["watchStopReason"]>();
  const watchRef = useRef<LocalWatch | null>(null);
  const [watchFileName, setWatchFileName] = useState<string>();
  const [lastSync, setLastSync] = useState<string>();
  const [reloadKey, setReloadKey] = useState(0);
  const actionRef = useRef<Script | Subscribe | null>(null);
  const infoRef = useRef<ScriptInfo | null>(null);
  const oldMetadataRef = useRef<SCMetadata | undefined>(undefined);
  const handleRef = useRef<FileSystemFileHandle | null>(null);
  const skillUuidRef = useRef<string | null>(null);
  const skillDataRef = useRef<SkillInstallData | null>(null);
  const isUpdateRef = useRef(false);
  const lastInstallOptsRef = useRef<InstallOptions>({});
  // 安装/决定这类会真正落地的提交是否在飞行中；ref 而非 state，重入判定要在同一个事件里立即生效
  const submittingRef = useRef(false);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const uuid = params.get("uuid");
    // agent 关闭时(正式版)不识别 skill 安装入口
    const skill = EnableAgent ? params.get("skill") : null;
    const fid = params.get("file");
    // url= 之后整段都是未编码的脚本地址，可能自带查询参数：用 params.get 会被解码，并在 & 处截断
    const urlIdx = location.search.indexOf("url=");
    const rawUrl = !uuid && urlIdx !== -1 ? location.search.slice(urlIdx + 4) : null;
    let cancelled = false;

    const failed = (e: unknown) => {
      if (!cancelled) setState({ status: "error", message: (e as Error)?.message || String(e) });
    };

    // 由「已下载/读取好的 ScriptInfo」准备脚本并组装视图
    const loadFromInfo = async (info: ScriptInfo, isKnownUpdate: boolean, paramOptions: Record<string, unknown>) => {
      const code = info.code;
      let action: Script | Subscribe;
      let oldVersion: string | null;
      let oldCode: string | undefined;
      let oldMetadata: SCMetadata | undefined;
      let inTrash = false;
      if (info.userSubscribe) {
        const p = await prepareSubscribeByCode(code, info.url);
        action = p.subscribe;
        oldVersion = versionOf(p.oldSubscribe);
        oldCode = p.oldSubscribe?.code;
      } else {
        const p = await prepareScriptByCode(
          code,
          info.url,
          isKnownUpdate ? info.uuid : undefined,
          false,
          undefined,
          paramOptions
        );
        action = p.script;
        oldVersion = versionOf(p.oldScript);
        oldCode = p.oldScriptCode;
        oldMetadata = p.oldScript?.metadata;
        inTrash = p.oldInTrash === true;
      }
      if (cancelled) return;
      actionRef.current = action;
      infoRef.current = info;
      oldMetadataRef.current = oldMetadata;
      isUpdateRef.current = oldVersion !== null;
      setEnabledState(action.status === SCRIPT_STATUS_ENABLE);
      setState({
        status: "ready",
        view: assembleInstallView({
          isUpdate: oldVersion !== null,
          inTrash,
          scriptInfo: info,
          action,
          code,
          oldVersion,
          oldCode,
          oldMetadata,
        }),
      });
    };

    const enterSkillState = (data: SkillInstallData) => {
      skillDataRef.current = data;
      setState({ status: "skill", skill: data });
    };

    void (async () => {
      try {
        if (skill) {
          skillUuidRef.current = skill;
          const data = await agentClient.getSkillInstallData(skill);
          if (cancelled) return;
          enterSkillState(data);
        } else if (uuid) {
          startKeepAlive(uuid);
          const cached = await scriptClient.getInstallInfo(uuid);
          const info = cached?.[1];
          // 暂存条目/代码已被定时清理回收，是这条入口最常见的失败，单独落到过期终态
          if (!info) {
            if (!cancelled) setState({ status: "expired" });
            return;
          }
          // 是安装还是更新此刻才确知；在此之前不猜，免得顶栏 chip 先闪一次错的上下文
          if (!cancelled) {
            setState((s) => (s.status === "loading" ? { ...s, mode: cached?.[0] ? "update" : "install" } : s));
          }
          const code = await getTempCode(uuid);
          if (code === undefined) {
            if (!cancelled) setState({ status: "expired" });
            return;
          }
          info.code = code;
          await loadFromInfo(info, !!cached?.[0], cached?.[2] || {});
        } else if (rawUrl) {
          // .cat.md URL → Skill 安装流程(DNR 把 *.cat.md 重定向到安装页),不走脚本解析;仅 agent 启用时
          if (EnableAgent && /\.cat\.md(\?|#|$)/i.test(rawUrl)) {
            const uuid = await agentClient.prepareSkillFromUrl(rawUrl);
            if (cancelled) return;
            skillUuidRef.current = uuid;
            const data = await agentClient.getSkillInstallData(uuid);
            if (cancelled) return;
            enterSkillState(data);
            return;
          }
          let parsed: URL;
          try {
            parsed = new URL(rawUrl);
          } catch {
            setState({ status: "invalid" });
            return;
          }
          const source = prettyUrl(parsed.href);
          if (!cancelled) setState({ status: "loading", source });
          const code = await fetchScriptBody(parsed.href, undefined, ({ receivedLength, totalLength }) => {
            if (cancelled) return;
            // 仅当总大小可信(已接收未超过总量)时才显示百分比,否则退回仅显示已接收字节
            const reliableTotal = totalLength && receivedLength <= totalLength ? totalLength : undefined;
            const percent = reliableTotal ? Math.floor((receivedLength / reliableTotal) * 100) : undefined;
            const bytesText = reliableTotal
              ? t("install:downloading_status_percent", {
                  bytes: formatBytes(receivedLength),
                  total: formatBytes(reliableTotal),
                  percent,
                })
              : t("install:downloading_status_text", { bytes: formatBytes(receivedLength) });
            setState((s) => (s.status === "loading" ? { status: "loading", source, bytesText, percent } : s));
          });
          const metadata = parseMetadata(code);
          if (!metadata) throw new Error(t("install:script_info_load_failed"));
          // ?url= 只由 DNR 拦截网页上的脚本链接产生，属于网页来源：需要按下载地址认出上游已改名的旧脚本，
          // 否则会被当成新脚本重复安装(#1785)。该标记只参与身份匹配；安装页离开方式统一由
          // history.length 决定，不要为此重新添加 query 标记。
          await loadFromInfo(buildScriptInfo(uuidv4(), code, parsed.href, metadata), false, { byWebRequest: true });
        } else if (fid) {
          const handle = await loadHandle(fid);
          if (!handle) throw new Error(t("install:script_info_load_failed"));
          const file = await handle.getFile();
          const code = await file.text();
          const metadata = parseMetadata(code);
          if (!metadata) throw new Error(t("install:script_info_load_failed"));
          handleRef.current = handle;
          if (!cancelled) setLocalFile(true);
          await loadFromInfo(buildScriptInfo(uuidv4(), code, `file:///*from-local*/${file.name}`, metadata), false, {});
        } else {
          setState({ status: "invalid" });
        }
      } catch (e) {
        failed(e);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [t, reloadKey]);

  const disposeWatch = useCallback(() => {
    const watch = watchRef.current;
    watchRef.current = null;
    watch?.unsubscribe?.();
    if (watch) {
      void scriptClient.stopLocalWatch(watch.uuid, watch.id).catch((error) => console.warn(error));
    }
    if (watch?.tracker && handleRef.current) void unmountFileTrack(handleRef.current, watch.tracker);
  }, []);

  const stopWatch = useCallback(
    (reason?: UseInstallData["watchStopReason"]) => {
      disposeWatch();
      setWatching(false);
      if (reason) {
        setWatchStopReason(reason);
        setOutcome({ phase: "idle" });
      }
    },
    [disposeWatch]
  );

  useEffect(() => {
    const onPageHide = () => stopWatch();
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      disposeWatch();
    };
  }, [disposeWatch, stopWatch]);

  const setEnabled = useCallback((v: boolean) => {
    setEnabledState(v);
    const action = actionRef.current;
    if (action) action.status = v ? SCRIPT_STATUS_ENABLE : SCRIPT_STATUS_DISABLE;
  }, []);

  const install = useCallback(async (opts: InstallOptions = {}) => {
    const { closeAfterInstall = true, noMoreUpdates = false, rememberSession = false } = opts;
    const action = actionRef.current;
    const info = infoRef.current;
    if (!action || !info) return;
    // UI 的 disabled 只是第一道防线：下拉菜单项在 phase 翻转前已经展开时仍能被选中
    if (submittingRef.current) return;
    submittingRef.current = true;
    lastInstallOptsRef.current = opts;
    setOutcome({ phase: "installing" });
    const name = i18nName(action);
    const version = info.metadata.version?.[0];
    const kind: InstallResult["kind"] = info.userSubscribe ? "subscribe" : isUpdateRef.current ? "update" : "install";
    try {
      if (info.externalAccess) {
        // 外部接入请求的安装：页面只上报决定，实际安装由 ExternalAccessApprovalService.decide 在服务端完成
        // （重新校验暂存代码哈希，防止请求与批准之间代码被篡改）——绝不在页面侧直接调用
        // scriptClient.install()。rememberSession = 用户点了「本会话允许」（设计 §3 第三档）。
        await externalAccessClient.decideOperation({
          operationId: info.externalAccess.operationId,
          approved: true,
          enable: action.status === SCRIPT_STATUS_ENABLE,
          rememberSession,
        });
        // 这类安装由 MCP 客户端发起、用户往往是被动被唤起的，必须留下一条读得完的成功条，
        // 不能像用户主动点安装那样装完就关。安装在服务端完成，页面拿不到最终脚本 uuid。
        setOutcome({
          phase: "installed",
          result: { name, version, enabled: action.status === SCRIPT_STATUS_ENABLE, kind, closing: false },
        });
        return;
      }
      if (info.userSubscribe) {
        await subscribeClient.install(action as Subscribe);
        setOutcome({ phase: "installed", result: { name, version, kind, closing: closeAfterInstall } });
      } else {
        const script = action as Script;
        if (noMoreUpdates) script.checkUpdate = false;
        if (script.ignoreVersion) script.ignoreVersion = "";
        await scriptClient.install({ script, code: info.code });
        setOutcome({
          phase: "installed",
          result: {
            name,
            version,
            enabled: script.status === SCRIPT_STATUS_ENABLE,
            editorUuid: script.uuid,
            kind,
            closing: closeAfterInstall,
          },
        });
        if (closeAfterInstall && kind === "install") {
          leaveToInstallCompletePage(script.uuid);
          return;
        }
      }
      if (closeAfterInstall) setTimeout(() => leaveInstallPage(), LEAVE_DELAY_MS);
    } catch (e) {
      setOutcome({ phase: "failed", message: (e as Error)?.message || String(e) });
    } finally {
      submittingRef.current = false;
    }
  }, []);

  // MCP 请求专属的拒绝动作：关闭窗口本身不算决定（待批操作会保持挂起直至过期），只有点击这个显式拒绝才算真正的拒绝。
  const rejectExternalAccess = useCallback(async () => {
    const info = infoRef.current;
    if (!info?.externalAccess) return;
    if (submittingRef.current) return;
    submittingRef.current = true;
    // 决定同样是一次跨进程往返，不置忙态的话按钮全程可点，连点会发出两次决定
    setOutcome({ phase: "installing" });
    try {
      await externalAccessClient.decideOperation({ operationId: info.externalAccess.operationId, approved: false });
    } finally {
      window.close();
    }
  }, []);

  const close = useCallback(async (opts?: { noMoreUpdates?: boolean }) => {
    const action = actionRef.current;
    if (opts?.noMoreUpdates && action && !infoRef.current?.userSubscribe) {
      setCloseError(undefined);
      try {
        // 必须用已安装脚本的 uuid：从网页链接打开时 info.uuid 只是本页的临时编号，写它不会命中任何脚本
        await scriptClient.setCheckUpdateUrl((action as Script).uuid, false);
      } catch (e) {
        setCloseError((e as Error)?.message || String(e));
        return;
      }
    }
    leaveInstallPage();
  }, []);

  const syncWatchedCode = useCallback((script: Script, code: string) => {
    const info = infoRef.current;
    if (!info) return;
    const updatedInfo = { ...info, code, metadata: script.metadata };
    infoRef.current = updatedInfo;
    actionRef.current = script;
    setLastSync(new Date().toLocaleTimeString());
    setOutcome({ phase: "idle" });
    const oldMetadata = oldMetadataRef.current;
    setState((s) => {
      if (s.status !== "ready") return s;
      return {
        status: "ready",
        view: assembleInstallView({
          isUpdate: s.view.isUpdate,
          scriptInfo: updatedInfo,
          action: script,
          code,
          oldVersion: s.view.version.kind === "update" ? s.view.version.oldVersion : null,
          oldCode: s.view.oldCode,
          oldMetadata,
        }),
      };
    });
  }, []);

  const onWatchedCodeChanged = useCallback(
    async (watch: LocalWatch, newCode: string) => {
      const info = infoRef.current;
      if (!info || watchRef.current !== watch) return;
      try {
        const { script } = await prepareScriptByCode(newCode, info.url, watch.uuid, false);
        if (watchRef.current !== watch) return;
        const result = await scriptClient.install({ script, code: newCode, watch: { id: watch.id, start: false } });
        if (watchRef.current !== watch) return;
        if (result.watchSuperseded) {
          stopWatch(result.watchStopReason ?? "replaced");
          return;
        }
        if (!result.installSuperseded) syncWatchedCode(script, newCode);
      } catch (e) {
        if (watchRef.current === watch) setOutcome({ phase: "failed", message: (e as Error)?.message || String(e) });
      }
    },
    [stopWatch, syncWatchedCode]
  );

  const toggleWatch = useCallback(async () => {
    if (submittingRef.current) return;
    if (watchRef.current) {
      stopWatch();
      return;
    }
    const handle = handleRef.current;
    const info = infoRef.current;
    const action = actionRef.current as Script | null;
    if (!handle || !info || !action || info.userSubscribe) return;
    submittingRef.current = true;
    setOutcome({ phase: "installing" });
    const watch: LocalWatch = {
      id: uuidv4(),
      uuid: action.uuid,
    };
    watchRef.current = watch;
    try {
      // 用户主动重新开启时应从磁盘读取，不能安装停止监听前留下的预览代码。
      const code = await (await handle.getFile()).text();
      const prepared =
        code === info.code ? action : (await prepareScriptByCode(code, info.url, watch.uuid, false)).script;
      const script = { ...prepared, status: action.status };
      if (watchRef.current !== watch) return;
      watch.unsubscribe = subscribeMessage<TLocalWatchInvalidated>("localWatchInvalidated", ({ uuid, id, reason }) => {
        if (watchRef.current === watch && uuid === watch.uuid && id === watch.id) {
          stopWatch(reason ?? "replaced");
        }
      });
      const result = await scriptClient.install({ script, code, watch: { id: watch.id, start: true } });
      if (watchRef.current !== watch) return;
      if (result.installSuperseded) {
        stopWatch("replaced");
        return;
      }
      watch.tracker = {
        uuid: watch.uuid,
        fileName: handle.name,
        setCode: (nextCode) => void onWatchedCodeChanged(watch, nextCode),
        onFileError: () => {
          if (watchRef.current === watch) stopWatch();
        },
      };
      startFileTrack(handle, watch.tracker);
      syncWatchedCode(script, code);
      setWatchFileName(handle.name);
      setWatchStopReason(undefined);
      setWatching(true);
    } catch (e) {
      if (watchRef.current === watch) {
        stopWatch();
        setOutcome({ phase: "failed", message: (e as Error)?.message || String(e) });
      }
    } finally {
      submittingRef.current = false;
    }
  }, [onWatchedCodeChanged, stopWatch, syncWatchedCode]);

  const installSkill = useCallback(async () => {
    const uuid = skillUuidRef.current;
    if (!uuid) return;
    setOutcome({ phase: "installing" });
    try {
      await agentClient.completeSkillInstall(uuid);
      const skill = skillDataRef.current;
      setOutcome({
        phase: "installed",
        result: {
          name: skill?.metadata.name ?? "",
          version: skill?.metadata.version,
          kind: skill?.isUpdate ? "update" : "install",
          closing: true,
        },
      });
      setTimeout(() => leaveInstallPage(), LEAVE_DELAY_MS);
    } catch (e) {
      setOutcome({ phase: "failed", message: (e as Error)?.message || String(e) });
    }
  }, []);

  const cancelSkill = useCallback(() => {
    const uuid = skillUuidRef.current;
    if (uuid) void agentClient.cancelSkillInstall(uuid);
    leaveInstallPage();
  }, []);

  // 重新触发加载(供加载失败后的重试按钮)
  const retry = useCallback(() => {
    setState({ status: "loading" });
    setReloadKey((k) => k + 1);
  }, []);

  /**
   * 代码过期后的出口：让服务端重新检查这个脚本的更新并重新备料，
   * 原地重试同一段取数只会再失败一次。
   */
  const recheck = useCallback(() => {
    const uuid = new URLSearchParams(location.search).get("uuid");
    if (uuid) void scriptClient.requestCheckUpdate(uuid);
    leaveInstallPage();
  }, []);

  // 重试要重放「刚才失败的那次动作」本身：沿用同一组安装选项，否则用户点重试会得到
  // 与他原本意图不同的结果(例如把「不关闭窗口」「不再检查更新」丢掉)。
  const retryInstall = useCallback(() => {
    if (infoRef.current?.externalAccess) return;
    if (skillUuidRef.current) {
      void installSkill();
      return;
    }
    void install(lastInstallOptsRef.current);
  }, [install, installSkill]);

  return {
    state,
    outcome,
    enabled,
    setEnabled,
    localFile,
    watching,
    watchFileName,
    lastSync,
    watchSuperseded: watchStopReason !== undefined,
    watchStopReason,
    toggleWatch,
    install,
    close,
    closeError,
    rejectExternalAccess,
    installSkill,
    cancelSkill,
    retry,
    recheck,
    retryInstall,
  };
}
