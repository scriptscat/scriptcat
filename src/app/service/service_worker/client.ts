import type { Script, ScriptRunResource, TClientPageLoadInfo } from "@App/app/repo/scripts";
import {
  RESOURCE_LIST_PAGE_SIZE,
  type ResourceChunk,
  type ResourceChunkRequest,
  type ResourceListPage,
} from "@App/app/repo/resource";
import { type Subscribe } from "@App/app/repo/subscribe";
import { type Logger } from "@App/app/repo/logger";
import { type Permission } from "@App/app/repo/permission";
import type {
  InstallSource,
  MenuClickEventInit,
  ScriptMenu,
  ScriptMenuItem,
  ScriptSearchResult,
  TBatchUpdateListAction,
  TCheckScriptUpdateResult,
  TOpenUpdatePageResult,
  TPopupPageStatus,
} from "./types";
import { Client, connect } from "@Packages/message/client";
import type { MessageSend } from "@Packages/message/types";
import type PermissionVerify from "./permission_verify";
import { type UserConfirm } from "./permission_verify";
import { type FileSystemType } from "@Packages/filesystem/factory";
import { type ResourceBackup } from "@App/pkg/backup/struct";
import { type ConfigBundle } from "@App/pkg/backup/config_bundle";
import { type VSCodeConnectParam } from "../offscreen/vscode-connect";
import { type ScriptInfo } from "@App/pkg/utils/scriptInstall";
import { type SubscribeCheckUpdateResult } from "./subscribe";
import type {
  AgentModelConfig,
  AgentTaskApiRequest,
  MCPApiRequest,
  SkillConfigField,
} from "@App/app/service/agent/core/types";
import type { SearchEngineConfig } from "@App/app/service/agent/core/tools/search_config";
import type {
  ScriptService,
  TCheckScriptUpdateOption,
  TCheckUpdateResult,
  TOpenBatchUpdatePageOption,
  TRestoreResult,
  TScriptInstallParam,
  TScriptInstallReturn,
} from "./script";
import type { TrashScript } from "@App/app/repo/trash_script";
import { encodeRValue, type TKeyValuePair } from "@App/pkg/utils/message_value";
import { type TSetValuesParams } from "./value";
import type { CloudBackupProgress, LocalBackupExport } from "./synchronize";
import type { ExternalAccessUIService } from "./external_access/service";
import type { AuthMode, ExternalAccessRejectionReason, WSEnvelope } from "./external_access/types";
import type {
  NetworkRuleMutationResult,
  NetworkRuleCreateInput,
  NetworkRuleDeleteInput,
  NetworkRuleEnabledInput,
  NetworkRuleMasterEnabledInput,
  NetworkRuleReorderInput,
  NetworkRuleServiceError,
  NetworkRuleSnapshot,
  NetworkRuleUpdateInput,
} from "./network_rule";

export type { NetworkRuleServiceError } from "./network_rule";

export class ServiceWorkerClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker");
  }

  preparationOffscreen(data: { verified: boolean }) {
    return this.do("preparationOffscreen", data);
  }
}

export function parseNetworkRuleError(error: unknown): NetworkRuleServiceError {
  const payload =
    typeof error === "string"
      ? (() => {
          try {
            return JSON.parse(error) as unknown;
          } catch {
            return undefined;
          }
        })()
      : error;
  if (payload && typeof payload === "object" && "code" in payload) {
    const code = payload.code;
    if (
      code === "invalid_input" ||
      code === "not_found" ||
      code === "revision_conflict" ||
      code === "storage_read_failed" ||
      code === "storage_write_failed" ||
      code === "unsupported_schema"
    ) {
      return payload as NetworkRuleServiceError;
    }
  }
  return { code: "storage_write_failed" };
}

/**
 * chrome.runtime.sendMessage 的响应通道在 service worker 处理耗时较长时可能被浏览器丢弃
 * （例如用户填写表单期间 service worker 进入空闲状态）。此时请求本身可能已在后台成功执行，
 * 只是响应没能送达，与服务端明确返回的失败无法用同一错误区分，因此单独抛出，交由调用方
 * 通过重新拉取 state 来判断该次操作究竟是否已生效。
 */
export class NetworkRuleAmbiguousResponseError extends Error {
  constructor() {
    super("network rule response lost in transit");
    this.name = "NetworkRuleAmbiguousResponseError";
  }
}

export class NetworkRuleClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/networkRule");
  }

  private async request<T>(action: string, data?: unknown): Promise<T> {
    let result: T | undefined;
    try {
      result = await this.do<T>(action, data);
    } catch (error) {
      throw parseNetworkRuleError(error);
    }
    if (result === undefined) {
      if (action === "getState") throw parseNetworkRuleError(undefined);
      throw new NetworkRuleAmbiguousResponseError();
    }
    return result;
  }

  getState(): Promise<NetworkRuleSnapshot> {
    return this.request<NetworkRuleSnapshot>("getState");
  }

  createRule(input: NetworkRuleCreateInput): Promise<NetworkRuleMutationResult> {
    return this.request<NetworkRuleMutationResult>("createRule", input);
  }

  updateRule(input: NetworkRuleUpdateInput): Promise<NetworkRuleMutationResult> {
    return this.request<NetworkRuleMutationResult>("updateRule", input);
  }

  deleteRules(input: NetworkRuleDeleteInput): Promise<NetworkRuleMutationResult> {
    return this.request<NetworkRuleMutationResult>("deleteRules", input);
  }

  setRulesEnabled(input: NetworkRuleEnabledInput): Promise<NetworkRuleMutationResult> {
    return this.request<NetworkRuleMutationResult>("setRulesEnabled", input);
  }

  setMasterEnabled(input: NetworkRuleMasterEnabledInput): Promise<NetworkRuleMutationResult> {
    return this.request<NetworkRuleMutationResult>("setMasterEnabled", input);
  }

  reorderRules(input: NetworkRuleReorderInput): Promise<NetworkRuleMutationResult> {
    return this.request<NetworkRuleMutationResult>("reorderRules", input);
  }

  retryApply(): Promise<NetworkRuleMutationResult> {
    return this.request<NetworkRuleMutationResult>("retryApply");
  }
}

export class ScriptClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/script");
  }

  // 脚本数据量大的时候，options页要读取全部的数据，可能会导致options页卡顿，直接调用serviceWorker的接口从内存中读取数据
  getAllScripts(): Promise<Script[]> {
    return this.doThrow("getAllScripts");
  }

  // 获取安装信息
  getInstallInfo(uuid: string) {
    return this.do<[boolean, ScriptInfo, { byWebRequest?: boolean }]>("getInstallInfo", uuid);
  }

  install(params: TScriptInstallParam): Promise<TScriptInstallReturn> {
    if (!params.upsertBy) params.upsertBy = "user";
    return this.doThrow("install", { ...params } satisfies TScriptInstallParam);
  }

  deletes(uuids: string[]) {
    return this.do("deletes", uuids);
  }

  restores(uuids: string[]) {
    return this.do<TRestoreResult>("restores", uuids);
  }

  purges(uuids: string[]) {
    return this.do<boolean>("purges", uuids);
  }

  getTrashScripts() {
    return this.do<TrashScript[]>("getTrashScripts");
  }

  enable(uuid: string, enable: boolean) {
    return this.do("enable", { uuid, enable });
  }

  enables(uuids: string[], enable: boolean) {
    return this.do("enables", { uuids, enable });
  }

  findInfo(uuid: string): Promise<Script | null | undefined> {
    return this.do<Script | null>("fetchInfo", uuid);
  }

  getFilterResult(req: { value: string }): Promise<ScriptSearchResult[] | undefined> {
    return this.do("getFilterResult", req);
  }

  getScriptRunResourceByUUID(uuid: string): Promise<ScriptRunResource> {
    return this.doThrow("getScriptRunResourceByUUID", uuid);
  }

  onlyRunOnUrl(uuid: string, matchPattern: string) {
    return this.do("onlyRunOnUrl", { uuid, matchPattern });
  }

  allowUrl(uuid: string, matchPattern: string, excludePattern: string) {
    return this.do("allowUrl", { uuid, matchPattern, excludePattern });
  }

  excludeFromMatch(uuid: string, host: string, url: string) {
    return this.do("excludeFromMatch", { uuid, host, url });
  }

  // 重置匹配项
  resetMatch(uuid: string, match: string[] | undefined) {
    return this.do("resetMatch", { uuid, match });
  }

  // 重置排除项
  resetExclude(uuid: string, exclude: string[] | undefined) {
    return this.do("resetExclude", { uuid, exclude });
  }

  requestCheckUpdate(uuid: string) {
    return this.do<TCheckUpdateResult>("requestCheckUpdate", uuid);
  }

  sortScript(data: { before: string[]; after: string[] }) {
    return this.do("sortScript", data);
  }

  pinToTop(uuids: string[]) {
    return this.do("pinToTop", uuids);
  }

  importByUrl(url: string): ReturnType<ScriptService["importByUrl"]> {
    return this.doThrow("importByUrl", url);
  }

  installByCode(uuid: string, code: string, upsertBy: InstallSource = "user") {
    return this.do("installByCode", { uuid, code, upsertBy });
  }

  setCheckUpdateUrl(uuid: string, checkUpdate: boolean, checkUpdateUrl?: string) {
    return this.do("setCheckUpdateUrl", { uuid, checkUpdate, checkUpdateUrl });
  }

  // value 为 undefined 表示撤销用户覆盖，生效值回落脚本自带 metadata
  updateMetadata(uuid: string, key: string, value: string[] | undefined) {
    return this.do("updateMetadata", { uuid, key, value });
  }
  async getBatchUpdateRecordLite(i: number) {
    return this.do<any>("getBatchUpdateRecordLite", i);
  }

  async fetchCheckUpdateStatus() {
    return this.do<void>("fetchCheckUpdateStatus");
  }

  async sendUpdatePageOpened() {
    return this.do<void>("sendUpdatePageOpened");
  }

  async batchUpdateListAction(action: TBatchUpdateListAction): Promise<any> {
    return this.do<any>("batchUpdateListAction", action);
  }

  async openUpdatePageByUUID(uuid: string) {
    return this.do<TOpenUpdatePageResult>("openUpdatePageByUUID", uuid);
  }

  async openBatchUpdatePage(opts: TOpenBatchUpdatePageOption) {
    return this.do<boolean>("openBatchUpdatePage", opts);
  }

  async checkScriptUpdate(opts: TCheckScriptUpdateOption) {
    return this.do<TCheckScriptUpdateResult>("checkScriptUpdate", opts);
  }
}

export class ResourceClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/resource");
  }

  getScriptResources(script: Script, offset = 0, limit = RESOURCE_LIST_PAGE_SIZE): Promise<ResourceListPage> {
    return this.doThrow("getScriptResources", { script, offset, limit });
  }

  getResourceChunk(params: ResourceChunkRequest): Promise<ResourceChunk> {
    return this.doThrow("getResourceChunk", params);
  }

  deleteResource(url: string) {
    return this.do("deleteResource", url);
  }
}

export class ValueClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/value");
  }

  getScriptValue(script: Script): Promise<{ [key: string]: any }> {
    return this.doThrow("getScriptValue", script);
  }

  setScriptValue({ uuid, key, value, ts }: { uuid: string; key: string; value: any; ts?: number }) {
    const keyValuePairs = [[key, encodeRValue(value)]] as TKeyValuePair[];
    return this.do("setScriptValues", { uuid, keyValuePairs, ts } as TSetValuesParams);
  }

  setScriptValues(params: TSetValuesParams) {
    return this.do("setScriptValues", params);
  }
}

export class RuntimeClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/runtime");
  }

  runScript(uuid: string) {
    return this.do("runScript", uuid);
  }

  stopScript(uuid: string) {
    return this.do("stopScript", uuid);
  }

  pageLoad(): Promise<TClientPageLoadInfo> {
    return this.doThrow("pageLoad");
  }

  /** bfcache 还原上报：只告知本页仍在运行，不请求脚本 */
  pageShow() {
    return this.do("pageShow");
  }

  scriptLoad(flag: string, uuid: string) {
    return this.do("scriptLoad", { flag, uuid });
  }
}

export type GetPopupDataReq = {
  tabId: number;
  url: string;
};

export type GetPopupDataRes = {
  // 当前页状态：非 ok 时 scriptList 为空，由 Popup 说明原因
  pageStatus: TPopupPageStatus;
  scriptList: ScriptMenu[];
  backScriptList: ScriptMenu[];
};

export type MenuClickParams = {
  uuid: string;
  menus: ScriptMenuItem[];
  inputValue?: any;
  /** 触发菜单的 DOM 事件快照；省略时（如右键菜单触发）脚本侧补一个普通 click */
  event?: MenuClickEventInit;
};

export class PopupClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/popup");
  }

  getPopupData(data: GetPopupDataReq): Promise<GetPopupDataRes> {
    return this.doThrow("getPopupData", data);
  }

  menuClick(uuid: string, menus: ScriptMenuItem[], inputValue?: any, event?: MenuClickEventInit) {
    return this.do("menuClick", {
      uuid,
      menus,
      inputValue,
      event,
    } as MenuClickParams);
  }
}

export class PermissionClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/runtime/permission");
  }

  confirm(uuid: string, userConfirm: UserConfirm): Promise<void> {
    return this.do("confirm", { uuid, userConfirm });
  }

  getPermissionInfo(uuid: string): ReturnType<PermissionVerify["getInfo"]> {
    return this.doThrow("getInfo", uuid);
  }

  deletePermission(uuid: string, permission: string, permissionValue: string) {
    return this.do("deletePermission", { uuid, permission, permissionValue });
  }

  getScriptPermissions(uuid: string): ReturnType<PermissionVerify["getScriptPermissions"]> {
    return this.doThrow("getScriptPermissions", uuid);
  }

  addPermission(permission: Permission) {
    return this.do("addPermission", permission);
  }

  updatePermission(permission: Permission) {
    return this.do("updatePermission", permission);
  }

  resetPermission(uuid: string) {
    return this.do("resetPermission", uuid);
  }
}

export class SynchronizeClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/synchronize");
  }

  export(uuids?: string[]): Promise<LocalBackupExport> {
    return this.doThrow("export", uuids);
  }

  /** 手动备份到云端。signal 取消后立即以 AbortError 结束；关闭页面不会取消后台的备份 */
  async backupToCloud(
    type: FileSystemType,
    params: any,
    { onProgress, signal }: { onProgress?: (progress: CloudBackupProgress) => void; signal?: AbortSignal } = {}
  ): Promise<void> {
    signal?.throwIfAborted();
    const con = await connect(this.msgSender, `${this.prefix}backupToCloud`, { type, params });
    let cancel: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        con.onMessage((msg) => {
          if (msg.action === "progress") onProgress?.(msg.data as CloudBackupProgress);
          else if (msg.code === 0) resolve();
          else if (msg.code !== undefined) reject(new Error(msg.message));
        });
        con.onDisconnect(() => reject(new Error("backup connection lost")));
        cancel = () => {
          reject(signal!.reason);
          con.sendMessage({ action: "cancel" });
        };
        if (signal?.aborted) cancel();
        else signal?.addEventListener("abort", cancel);
      });
    } finally {
      if (cancel) signal?.removeEventListener("abort", cancel);
      con.disconnect(true);
    }
  }

  importResources(
    uuid: string | undefined,
    requires: ResourceBackup[],
    resources: ResourceBackup[],
    requiresCss: ResourceBackup[]
  ): Promise<string[] | undefined> {
    return this.do("importResources", { uuid, requires, resources, requiresCss });
  }

  restoreConfigBundle(bundle: ConfigBundle): Promise<void> {
    return this.do("restoreConfigBundle", bundle);
  }

  // 手动触发一次云同步（设置页「立即同步」）
  cloudSyncOnce(): Promise<void> {
    return this.do("cloudSyncOnce");
  }
}

export class SubscribeClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/subscribe");
  }

  // 订阅数量通常不多，但与 getAllScripts 一致，直接从 serviceWorker 内存读取
  getAllSubscribe(): Promise<Subscribe[]> {
    return this.doThrow("getAllSubscribe");
  }

  install(subscribe: Subscribe) {
    return this.do("install", { subscribe });
  }

  delete(url: string) {
    return this.do("delete", { url });
  }

  checkUpdate(url: string) {
    return this.do<SubscribeCheckUpdateResult>("checkUpdate", { url });
  }

  enable(url: string, enable: boolean) {
    return this.do("enable", { url, enable });
  }
}

export class LogClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/log");
  }

  getLogs(start: number, end: number): Promise<Logger[]> {
    return this.doThrow("getLogs", { start, end });
  }

  deleteLogs(ids: number[]): Promise<void> {
    return this.do("deleteLogs", ids);
  }

  clearLogs(): Promise<void> {
    return this.do("clearLogs");
  }
}

export class InstallCompleteClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/installComplete");
  }

  /** 返回安装完成页地址；用户关闭了该页面时为 undefined */
  prepare(uuid: string): Promise<string | undefined> {
    return this.do("prepare", uuid);
  }
}

export class SystemClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/system");
  }

  connectVSCode(params: VSCodeConnectParam): Promise<void> {
    return this.do("connectVSCode", params);
  }

  migrateToChromeStorage(): Promise<void> {
    return this.do("migrateToChromeStorage");
  }
}

export class AgentClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/agent");
  }

  installSkill(params: {
    skillMd: string;
    scripts?: Array<{ name: string; code: string }>;
    references?: Array<{ name: string; content: string }>;
  }): Promise<unknown> {
    return this.do("installSkill", params);
  }

  removeSkill(name: string): Promise<unknown> {
    return this.do("removeSkill", name);
  }

  refreshSkill(name: string): Promise<boolean> {
    return this.doThrow("refreshSkill", name);
  }

  setSkillEnabled(name: string, enabled: boolean): Promise<boolean> {
    return this.doThrow("setSkillEnabled", { name, enabled });
  }

  prepareSkillInstall(zipBase64: string): Promise<string> {
    return this.doThrow("prepareSkillInstall", zipBase64);
  }

  prepareSkillFromUrl(url: string): Promise<string> {
    return this.doThrow("prepareSkillFromUrl", url);
  }

  getSkillInstallData(uuid: string): Promise<{
    skillMd: string;
    metadata: {
      name: string;
      description: string;
      version?: string;
      config?: Record<string, SkillConfigField>;
    };
    prompt: string;
    scripts: Array<{ name: string; code: string }>;
    references: Array<{ name: string; content: string }>;
    isUpdate: boolean;
    installUrl?: string;
  }> {
    return this.doThrow("getSkillInstallData", uuid);
  }

  completeSkillInstall(uuid: string): Promise<unknown> {
    return this.doThrow("completeSkillInstall", uuid);
  }

  cancelSkillInstall(uuid: string): Promise<void> {
    return this.do("cancelSkillInstall", uuid);
  }

  checkForUpdates(): Promise<
    Array<{ name: string; currentVersion: string; remoteVersion: string; installUrl: string }>
  > {
    return this.doThrow("checkForUpdates");
  }

  updateSkill(name: string): Promise<unknown> {
    return this.doThrow("updateSkill", name);
  }

  getSkillConfigValues(name: string): Promise<Record<string, unknown>> {
    return this.doThrow("getSkillConfigValues", name);
  }

  saveSkillConfig(params: { name: string; values: Record<string, unknown> }): Promise<void> {
    return this.doThrow("saveSkillConfig", params);
  }

  // Model CRUD
  listModels(): Promise<AgentModelConfig[]> {
    return this.doThrow("listModels");
  }

  getModel(id: string) {
    return this.do<AgentModelConfig | undefined>("getModel", id);
  }

  saveModel(model: AgentModelConfig) {
    return this.do("saveModel", model);
  }

  removeModel(id: string) {
    return this.do("removeModel", id);
  }

  // 默认模型（未设置时返回空字符串，不能用 doThrow，否则全新安装无默认模型时会抛错）
  getDefaultModelId(): Promise<string> {
    return this.do("getDefaultModelId").then((id) => id || "");
  }

  setDefaultModelId(id: string) {
    return this.do("setDefaultModelId", id);
  }

  // 摘要模型（未设置时返回空字符串，不能用 doThrow）
  getSummaryModelId(): Promise<string> {
    return this.do("getSummaryModelId").then((id) => id || "");
  }

  setSummaryModelId(id: string) {
    return this.do("setSummaryModelId", id);
  }

  optimizePrompt(params: { requestId: string; prompt: string; modelId?: string }): Promise<string> {
    return this.doThrow("optimizePrompt", params);
  }

  cancelPromptOptimization(requestId: string): Promise<void> {
    return this.do("cancelPromptOptimization", requestId).then(() => undefined);
  }

  // 搜索配置
  getSearchConfig(): Promise<SearchEngineConfig> {
    return this.doThrow("getSearchConfig");
  }

  saveSearchConfig(config: SearchEngineConfig) {
    return this.do("saveSearchConfig", config);
  }

  agentTask(request: AgentTaskApiRequest): Promise<unknown> {
    return this.doThrow("agentTask", request);
  }

  // MCP API
  mcpApi(request: MCPApiRequest): Promise<unknown> {
    return this.doThrow("mcpApi", request);
  }
}

// Page-facing client for the external-access bridge (ScriptCat as an MCP *server* exposed
// to external AI clients) — unrelated to AgentClient.mcpApi above, which is the opposite
// direction (ScriptCat's own agent acting as an MCP *client* of external servers).
export class ExternalAccessClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/externalAccess");
  }

  getBridgeStatus(): ReturnType<ExternalAccessUIService["getStatus"]> {
    return this.doThrow("status");
  }

  // Enrollment (接入): dial the daemon with the one-time code the user read from `sctl connect`.
  enroll(code: string, name: string): ReturnType<ExternalAccessUIService["enroll"]> {
    return this.doThrow("enroll", { code, name });
  }

  rename(name: string): ReturnType<ExternalAccessUIService["rename"]> {
    return this.doThrow("rename", name);
  }

  getOperation(operationId: string): ReturnType<ExternalAccessUIService["getOperation"]> {
    return this.doThrow("operation", operationId);
  }

  decideOperation(param: {
    operationId: string;
    approved: boolean;
    enable?: boolean;
    rememberSession?: boolean;
  }): ReturnType<ExternalAccessUIService["decideOperation"]> {
    return this.doThrow("operationDecision", param);
  }

  // Re-opens a still-pending op's confirm page (误关重开入口). The "待确认" reopen row calls this
  // after the user closed the confirm tab without deciding.
  reopenOperation(operationId: string): ReturnType<ExternalAccessUIService["reopenOperation"]> {
    return this.doThrow("operationReopen", operationId);
  }

  // Still-pending ops for the "待确认" reopen list.
  getPendingOperations(): ReturnType<ExternalAccessUIService["getPendingOperations"]> {
    return this.doThrow("pendingOperations");
  }

  // "停止外部接入" kill switch: discard key K + drop 本会话允许 grants + stop + disable.
  stopExternalAccess() {
    return this.do("stopExternalAccess");
  }
}

// offscreen → SW relay for the MCP WS transport. The offscreen ExternalAccessConnect owns the socket and the
// auth handshake; once a connection is live it forwards decoded business envelopes (and the newly
// paired long-term key) up to ExternalAccessController here. Deliberately fire-and-forget: a blocking write
// approval may keep a bridge.request pending for minutes, so the relay never awaits the dispatch.
export class ExternalAccessConnectRelayClient extends Client {
  constructor(msgSender: MessageSend) {
    super(msgSender, "serviceWorker/externalAccessConnect");
  }

  envelope(envelope: WSEnvelope): Promise<void> {
    return this.do("envelope", envelope);
  }

  established(key?: string): Promise<void> {
    return this.do("established", { key });
  }

  disconnected(reason: ExternalAccessRejectionReason | undefined, mode: AuthMode): Promise<void> {
    return this.do("disconnected", { reason, mode });
  }
}
