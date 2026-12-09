import type { Script } from "@App/app/repo/scripts";
import {
  AgentClient,
  InstallCompleteClient,
  LogClient,
  ExternalAccessClient,
  PermissionClient,
  PopupClient,
  ResourceClient,
  RuntimeClient,
  NetworkRuleClient,
  ScriptClient,
  SubscribeClient,
  SynchronizeClient,
  ValueClient,
} from "@App/app/service/service_worker/client";
import { message } from "../global";
import type { TBatchUpdateListAction, TBatchUpdateResult } from "@App/app/service/service_worker/types";
import type { TOpenBatchUpdatePageOption, TCheckScriptUpdateOption } from "@App/app/service/service_worker/script";

export const scriptClient = new ScriptClient(message);
export const subscribeClient = new SubscribeClient(message);
export const runtimeClient = new RuntimeClient(message);
export const popupClient = new PopupClient(message);
export const permissionClient = new PermissionClient(message);
export const valueClient = new ValueClient(message);
export const resourceClient = new ResourceClient(message);
export const synchronizeClient = new SynchronizeClient(message);
export const agentClient = new AgentClient(message);
export const logClient = new LogClient(message);
export const externalAccessClient = new ExternalAccessClient(message);
export const networkRuleClient = new NetworkRuleClient(message);
export const installCompleteClient = new InstallCompleteClient(message);

export const fetchScriptList = async () => {
  return await scriptClient.getAllScripts();
};

export const fetchScript = async (uuid: string) => {
  return await scriptClient.findInfo(uuid);
};

export const requestEnableScript = async (param: { uuid: string; enable: boolean }) => {
  return await scriptClient.enable(param.uuid, param.enable);
};

export const requestRunScript = async (uuid: string) => {
  return await runtimeClient.runScript(uuid);
};

export const requestStopScript = async (uuid: string) => {
  return await runtimeClient.stopScript(uuid);
};

export const requestDeleteScripts = async (uuids: string[]) => {
  return await scriptClient.deletes(uuids);
};

export const requestRestoreScripts = async (uuids: string[]) => {
  return await scriptClient.restores(uuids);
};

export const requestPurgeScripts = async (uuids: string[]) => {
  return await scriptClient.purges(uuids);
};

export const requestTrashScripts = async () => {
  return await scriptClient.getTrashScripts();
};

export const requestFilterResult = async (req: { value: string }) => {
  return await scriptClient.getFilterResult(req);
};

// 只有 UPDATE 动作会回报执行结果；IGNORE 动作无返回值
export const requestBatchUpdateListAction = async (
  action: TBatchUpdateListAction
): Promise<TBatchUpdateResult | undefined> => {
  return await scriptClient.batchUpdateListAction(action);
};

export const requestOpenUpdatePageByUUID = async (uuid: string) => {
  return await scriptClient.openUpdatePageByUUID(uuid);
};

export const requestOpenBatchUpdatePage = async (domain: string) => {
  return await scriptClient.openBatchUpdatePage({
    q: domain ? `site=${domain}` : "",
    dontCheckNow: false,
  } as TOpenBatchUpdatePageOption);
};

export const requestCheckScriptUpdate = async (opts: TCheckScriptUpdateOption) => {
  return await scriptClient.checkScriptUpdate(opts);
};

export type ScriptLoading = Script & {
  enableLoading?: boolean;
  actionLoading?: boolean;
  favorite?: {
    match: string;
    website?: string;
    icon?: string;
  }[];
  code?: string; // 用于搜索的脚本代码
};

export const sortScript = async (data: { before: string[]; after: string[] }) => {
  return await scriptClient.sortScript(data);
};

export const pinToTop = async (uuids: string[]) => {
  return await scriptClient.pinToTop(uuids);
};
