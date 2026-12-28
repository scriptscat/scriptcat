import { ExtVersion } from "@App/app/const";
import type { GMInfoEnv } from "../types";
import type { TScriptInfo } from "@App/app/repo/scripts";
import { customClone } from "../global";

// 获取脚本信息和管理器信息。其中的对象与数组须为副本：脚本可以改写 GM_info，不能影响运行时的数据与其他脚本
export function evaluateGMInfo(envInfo: GMInfoEnv, script: TScriptInfo) {
  const options = {
    description: script.metadata.description?.[0] || null,
    matches: customClone(script.metadata.match || []),
    includes: customClone(script.metadata.include || []),
    "run-at": script.metadata["run-at"]?.[0] || "document-idle",
    "run-in": customClone(script.metadata["run-in"] || []),
    icon: script.metadata.icon?.[0] || null,
    icon64: script.metadata.icon64?.[0] || null,
    header: script.metadataStr,
    grant: customClone(script.metadata.grant || []),
    connects: customClone(script.metadata.connect || []),
  };
  return {
    downloadMode: "native",
    isIncognito: envInfo.isIncognito,
    // relaxedCsp
    sandboxMode: envInfo.sandboxMode,
    scriptWillUpdate: !!script.checkUpdate,
    scriptHandler: "ScriptCat",
    userAgentData: customClone(envInfo.userAgentData),
    userLanguage: envInfo.userLanguage,
    // "" => null
    scriptUpdateURL: script.downloadUrl || null,
    scriptMetaStr: script.metadataStr,
    userConfig: customClone(script.userConfig),
    userConfigStr: script.userConfigStr,
    version: ExtVersion,
    script: {
      // TODO: 更多完整的信息(为了兼容Tampermonkey,后续待定)
      name: script.name,
      namespace: script.namespace,
      version: script.metadata.version?.[0] || "0.0",
      author: script.author,
      lastModified: script.updatetime,
      downloadURL: script.downloadUrl || null,
      updateURL: script.checkUpdateUrl || null,
      ...options,
    },
  };
}
