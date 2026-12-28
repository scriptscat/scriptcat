// 尝试写入 external，失败则忽略
const safeSetExternal = <T extends object>(external: any, key: string, value: T) => {
  try {
    external[key] = value;
  } catch {
    // 无法注入到 external，忽略
  }
};

// 当 TM 与 SC 同时存在时的兼容处理：TM 未安装脚本时回退查询 SC
const patchTampermonkeyIsInstalled = (external: any, scriptExpose: App.ExternalScriptCat) => {
  const exposedTM = external.Tampermonkey;
  const isInstalledTM = exposedTM?.isInstalled;
  const isInstalledSC = scriptExpose.isInstalled;

  // 满足这些字段时，认为是较完整的 TM 对象
  if (isInstalledTM && exposedTM?.getVersion && exposedTM.openOptions) {
    try {
      exposedTM.isInstalled = (
        name: string,
        namespace: string,
        callback: (res: App.IsInstalledResponse | undefined) => unknown
      ) => {
        isInstalledTM(name, namespace, (res: App.IsInstalledResponse | undefined) => {
          if (res?.installed) callback(res);
          else isInstalledSC(name, namespace, callback);
        });
      };
    } catch {
      // 忽略错误
    }
    return true;
  }

  return false;
};

/** 把 content.js 提供的接口写到页面的 window.external 上，供白名单网站使用 */
export const exposeExternal = (scriptExpose: App.ExternalScriptCat) => {
  // 确保 external 存在
  const external: External = (window.external || (window.external = {} as External)) as External;
  safeSetExternal(external, "Scriptcat", scriptExpose);
  // 如果页面已有 Tampermonkey，则做兼容补丁；否则将 Tampermonkey 也指向 Scriptcat 接口
  if (patchTampermonkeyIsInstalled(external, scriptExpose)) return;
  // 安装完成页的接口只属于 Scriptcat
  const tampermonkey = Object.create(null);
  tampermonkey.isInstalled = scriptExpose.isInstalled;
  safeSetExternal(external, "Tampermonkey", tampermonkey);
};
