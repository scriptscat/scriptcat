import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { initTestLanguage } from "@Tests/initTestLanguage";
import type { Script } from "@App/app/repo/scripts";
import type { ScriptBackupData, SubscribeBackupData } from "@App/pkg/backup/struct";
import type { ConfigBundle } from "@App/pkg/backup/config_bundle";

// useImport 通过 cache→fetch→zip→parse→prepare 装配数据,再逐项调用 store clients 导入。
// 这里把这些副作用全部打桩,验证「装配/默认勾选/状态机/导入编排」逻辑。
const h = vi.hoisted(() => ({
  backup: {
    script: [] as ScriptBackupData[],
    subscribe: [] as SubscribeBackupData[],
    config: undefined as ConfigBundle | undefined,
  },
  cacheGet: vi.fn(),
  fetch: vi.fn(),
  loadAsyncJSZip: vi.fn(() => Promise.resolve("ZIP")),
  parseBackupZipFile: vi.fn(),
  prepareScriptByCode: vi.fn(),
  prepareSubscribeByCode: vi.fn(),
  install: vi.fn((_params: { script: { uuid: string; sort?: number; checkUpdate?: boolean }; code: string }) =>
    Promise.resolve({ update: false, updatetime: 0 })
  ),
  importResources: vi.fn((..._args: unknown[]) => Promise.resolve()),
  setScriptValues: vi.fn((_params: { uuid: string; isReplace: boolean }) => Promise.resolve()),
  subscribeInstall: vi.fn((_subscribe: { url: string }) => Promise.resolve("url")),
  restoreConfigBundle: vi.fn((_bundle: ConfigBundle) => Promise.resolve()),
  getAllScripts: vi.fn(() => Promise.resolve([{ uuid: "l1" }, { uuid: "l2" }])),
  deletes: vi.fn((_uuids: string[]) => Promise.resolve()),
  trashEnabled: vi.fn(() => Promise.resolve(true)),
  notifyError: vi.fn(),
}));

function mkScript(p: Partial<Script>): Script {
  return {
    uuid: "u",
    name: "脚本",
    namespace: "",
    metadata: { version: ["1.0.0"] },
    type: 1,
    status: 1,
    sort: 0,
    runStatus: "complete",
    createtime: 0,
    checktime: 0,
    ...p,
  } as Script;
}

vi.mock("@App/app/cache", () => ({ cacheInstance: { get: h.cacheGet } }));
vi.mock("@App/app/cache_key", () => ({ CACHE_KEY_IMPORT_FILE: "importFile:" }));
vi.mock("@App/pkg/utils/jszip-x", () => ({ loadAsyncJSZip: h.loadAsyncJSZip }));
vi.mock("@App/pkg/backup/utils", () => ({ parseBackupZipFile: h.parseBackupZipFile }));
vi.mock("@App/pkg/utils/script", () => ({
  prepareScriptByCode: h.prepareScriptByCode,
  prepareSubscribeByCode: h.prepareSubscribeByCode,
}));
vi.mock("@App/app/repo/scripts", () => ({
  SCRIPT_STATUS_ENABLE: 1,
  SCRIPT_STATUS_DISABLE: 2,
  ScriptDAO: class {
    enableCache() {}
  },
}));
vi.mock("@App/pages/store/features/script", () => ({
  scriptClient: { install: h.install, getAllScripts: h.getAllScripts, deletes: h.deletes },
  synchronizeClient: { importResources: h.importResources, restoreConfigBundle: h.restoreConfigBundle },
  valueClient: { setScriptValues: h.setScriptValues },
  subscribeClient: { install: h.subscribeInstall },
}));

vi.mock("@App/pages/store/global", () => ({ systemConfig: { getTrashEnabled: h.trashEnabled } }));
vi.mock("@App/pages/components/ui/toast", () => ({ notify: { error: h.notifyError } }));

import { useImport } from "./hooks";

function mkBackupScript(p: {
  name: string;
  uuid: string;
  fileUrl?: string;
  values?: Record<string, unknown>;
  resources?: unknown[];
}): ScriptBackupData {
  return {
    code: `// ${p.name}`,
    storage: { data: p.values ?? {}, ts: 0 },
    requires: [],
    requiresCss: [],
    resources: (p.resources as never) ?? [],
    options: {
      options: {} as never,
      settings: { enabled: true, position: 0 },
      meta: { name: p.name, uuid: p.uuid, sc_uuid: p.uuid, modified: 0, file_url: p.fileUrl ?? "" },
    },
  };
}

function mkBackupSubscribe(url: string, name: string): SubscribeBackupData {
  return {
    source: `// ${name}`,
    options: { settings: { enabled: true }, scripts: {}, meta: { name, url, modified: 0 } },
  };
}

beforeAll(() => initTestLanguage("zh-CN"));

beforeEach(() => {
  vi.clearAllMocks();
  h.backup = { script: [], subscribe: [], config: undefined };
  h.cacheGet.mockResolvedValue({ filename: "backup.zip", url: "blob:abc" });
  h.fetch.mockResolvedValue({ blob: () => Promise.resolve("BLOB") });
  global.fetch = h.fetch as unknown as typeof fetch;
  h.parseBackupZipFile.mockImplementation(() => Promise.resolve(h.backup));
  // prepareScriptByCode:正常返回以 sc_uuid 为 uuid 的脚本;code 含 BAD 时抛错
  h.prepareScriptByCode.mockImplementation((code: string, _origin: string, uuid?: string) => {
    if (code.includes("BAD")) return Promise.reject(new Error("parse error"));
    return Promise.resolve({ script: mkScript({ uuid: uuid || "gen", name: code.replace("// ", ""), status: 1 }) });
  });
  h.prepareSubscribeByCode.mockImplementation((_code: string, url: string) =>
    Promise.resolve({ subscribe: { url, name: "订阅" } })
  );
  window.history.replaceState(null, "", "/import.html?uuid=abc");
});

async function renderLoaded(scripts: ScriptBackupData[], subscribe: SubscribeBackupData[] = [], config?: ConfigBundle) {
  h.backup = { script: scripts, subscribe, config };
  const r = renderHook(() => useImport());
  await waitFor(() => expect(r.result.current.phase).not.toBe("loading"));
  return r;
}

const configBundle: ConfigBundle = {
  version: 1,
  systemConfig: { menu_expand_num: 5 },
  agent: { models: [], mcp: [], tasks: [], defaultModelId: "", summaryModelId: "" },
};

describe("useImport 装配与默认勾选", () => {
  it("从 uuid 读取备份并渲染脚本与订阅,默认全选可导入项", async () => {
    const { result } = await renderLoaded(
      [mkBackupScript({ name: "脚本A", uuid: "a" }), mkBackupScript({ name: "脚本B", uuid: "b" })],
      [mkBackupSubscribe("https://x/s.sub.js", "订阅1")]
    );
    expect(result.current.phase).toBe("ready");
    expect(result.current.scripts).toHaveLength(2);
    expect(result.current.subscribes).toHaveLength(1);
    expect(result.current.selectedScripts).toEqual(new Set(["a", "b"]));
    expect(result.current.selectedSubscribes).toEqual(new Set(["https://x/s.sub.js"]));
    expect(result.current.filename).toBe("backup.zip");
  });

  it("uuid 无对应缓存时进入加载失败(invalid)", async () => {
    h.cacheGet.mockResolvedValue(undefined);
    const { result } = await renderLoaded([mkBackupScript({ name: "x", uuid: "a" })]);
    expect(result.current.phase).toBe("invalid");
  });

  it("解析失败的脚本标记 error 且不计入默认勾选", async () => {
    const { result } = await renderLoaded([
      mkBackupScript({ name: "好", uuid: "ok" }),
      { ...mkBackupScript({ name: "坏", uuid: "bad" }), code: "// BAD" },
    ]);
    const bad = result.current.scripts.find((s) => s.op === "error");
    expect(bad).toBeTruthy();
    expect(result.current.selectedScripts.has("ok")).toBe(true);
    expect(result.current.selectedScripts.size).toBe(1);
  });

  it("备份不含任何项时进入空备份(empty)", async () => {
    const { result } = await renderLoaded([], []);
    expect(result.current.phase).toBe("empty");
  });

  it("备份仅包含设置时仍进入可导入状态并暴露板块", async () => {
    const { result } = await renderLoaded([], [], configBundle);
    expect(result.current.phase).toBe("ready");
    expect(result.current.hasConfig).toBe(true);
    expect(result.current.configSections.map((s) => s.id)).toEqual(["appearance"]);
  });

  it("备份包含设置时默认不勾选任何板块", async () => {
    const { result } = await renderLoaded([], [], configBundle);
    expect(result.current.selectedSections.size).toBe(0);
  });

  it("fetch/解析异常进入加载失败(error)并带错误信息", async () => {
    h.parseBackupZipFile.mockRejectedValue(new Error("failed to parse zip"));
    const { result } = await renderLoaded([mkBackupScript({ name: "x", uuid: "a" })]);
    expect(result.current.phase).toBe("error");
    expect(result.current.errorMessage).toContain("failed to parse zip");
  });
});

describe("useImport 导入编排", () => {
  it("全选板块后可单独恢复设置(以过滤后的 bundle 调用 restoreConfigBundle)", async () => {
    const { result } = await renderLoaded([], [], configBundle);
    act(() => result.current.onToggleAllSections());
    expect(result.current.selectedSections.has("appearance")).toBe(true);
    await act(async () => {
      await result.current.onImport();
    });
    expect(h.restoreConfigBundle).toHaveBeenCalledWith(
      expect.objectContaining({ systemConfig: { menu_expand_num: 5 } })
    );
    expect(result.current.phase).toBe("done");
  });

  it("未勾选任何板块时导入不调用 restoreConfigBundle", async () => {
    const { result } = await renderLoaded([mkBackupScript({ name: "A", uuid: "a" })], [], configBundle);
    await act(async () => {
      await result.current.onImport();
    });
    expect(h.restoreConfigBundle).not.toHaveBeenCalled();
  });

  it("点击导入对已勾选脚本调用 install / importResources / setScriptValues 并进入完成", async () => {
    const { result } = await renderLoaded([
      mkBackupScript({ name: "带数据", uuid: "a", values: { k: 1 }, resources: [{ meta: {} }] }),
    ]);
    await act(async () => {
      await result.current.onImport();
    });
    expect(h.install).toHaveBeenCalledTimes(1);
    expect(h.install.mock.calls[0][0]).toMatchObject({ code: "// 带数据", overwriteSelfMetadata: true });
    expect(h.importResources).toHaveBeenCalledTimes(1);
    expect(h.setScriptValues).toHaveBeenCalledTimes(1);
    expect(h.setScriptValues.mock.calls[0][0]).toMatchObject({ uuid: "a", isReplace: false });
    expect(result.current.phase).toBe("done");
    expect(result.current.summary.scripts).toBe(1);
    expect(result.current.summary.values).toBe(1);
  });

  it("导入已存在脚本时覆盖支持的 TM override 配置并忽略 connects/blockers", async () => {
    const backup = mkBackupScript({ name: "更新脚本", uuid: "a" });
    backup.options!.options = {
      override: {
        use_excludes: ["https://example.com/private/*"],
        use_blockers: ["https://example.com/blocked/*"],
        use_connects: ["api.example.com"],
        merge_excludes: true,
        merge_connects: true,
      },
    } as never;
    h.prepareScriptByCode.mockResolvedValueOnce({
      script: mkScript({ uuid: "a", metadata: { version: ["2.0.0"] } }),
      oldScript: mkScript({
        uuid: "a",
        metadata: { version: ["1.0.0"] },
        selfMetadata: { exclude: ["https://local.example/*"], connect: ["local.example"] },
      }),
    });

    const { result } = await renderLoaded([backup]);
    await act(async () => {
      await result.current.onImport();
    });

    expect(h.install.mock.calls[0][0]).toMatchObject({
      overwriteSelfMetadata: true,
      script: {
        selfMetadata: {
          exclude: ["https://example.com/private/*"],
        },
      },
    });
  });

  it("未勾选的脚本在导入时被跳过,不调用 install", async () => {
    const { result } = await renderLoaded([
      mkBackupScript({ name: "A", uuid: "a" }),
      mkBackupScript({ name: "B", uuid: "b" }),
    ]);
    act(() => result.current.onToggleScript("b")); // 取消勾选 b
    await act(async () => {
      await result.current.onImport();
    });
    expect(h.install).toHaveBeenCalledTimes(1);
    expect(h.install.mock.calls[0][0].script.uuid).toBe("a");
  });

  it("已勾选的订阅在导入时调用 subscribeClient.install", async () => {
    const { result } = await renderLoaded([], [mkBackupSubscribe("https://x/s.sub.js", "订阅1")]);
    await act(async () => {
      await result.current.onImport();
    });
    expect(h.subscribeInstall).toHaveBeenCalledTimes(1);
    expect(h.subscribeInstall.mock.calls[0][0]).toMatchObject({ url: "https://x/s.sub.js" });
  });

  it("导入时保留备份中的脚本排序位置(sort = options.settings.position)", async () => {
    const s = mkBackupScript({ name: "排序脚本", uuid: "p" });
    s.options!.settings.position = 7;
    const { result } = await renderLoaded([s]);
    await act(async () => {
      await result.current.onImport();
    });
    expect(h.install.mock.calls[0][0].script.sort).toBe(7);
  });

  it("导入时应用备份中的检查更新开关(checkUpdate = options.settings.checkUpdate)", async () => {
    const off = mkBackupScript({ name: "关更新", uuid: "off" });
    off.options!.settings.checkUpdate = false;
    const on = mkBackupScript({ name: "开更新", uuid: "on" });
    on.options!.settings.checkUpdate = true;
    const plain = mkBackupScript({ name: "默认", uuid: "plain" }); // 未带 checkUpdate → 不设置
    const { result } = await renderLoaded([off, on, plain]);
    await act(async () => {
      await result.current.onImport();
    });
    const call = (uuid: string) => h.install.mock.calls.find((c) => c[0].script.uuid === uuid)![0];
    expect(call("off").script.checkUpdate).toBe(false);
    expect(call("on").script.checkUpdate).toBe(true);
    expect(call("plain").script.checkUpdate).toBeUndefined();
  });

  it("无 values/资源的脚本导入时只调用 install,不调用 importResources/setScriptValues", async () => {
    const { result } = await renderLoaded([mkBackupScript({ name: "纯脚本", uuid: "a" })]);
    await act(async () => {
      await result.current.onImport();
    });
    expect(h.install).toHaveBeenCalledTimes(1);
    expect(h.importResources).not.toHaveBeenCalled();
    expect(h.setScriptValues).not.toHaveBeenCalled();
  });
});

describe("导入结果如实反映", () => {
  const failOnce = (uuid: string) =>
    h.install.mockImplementation((params) =>
      params.script.uuid === uuid
        ? Promise.reject(new Error("write failed"))
        : Promise.resolve({ update: false, updatetime: 0 })
    );
  afterEach(() => h.install.mockImplementation(() => Promise.resolve({ update: false, updatetime: 0 })));

  it("部分脚本写入失败时，统计只算成功项，并给出失败名称与原因", async () => {
    failOnce("b");
    const { result } = await renderLoaded([
      mkBackupScript({ name: "A", uuid: "a", values: { x: 1 } }),
      mkBackupScript({ name: "B", uuid: "b", values: { x: 1, y: 2 } }),
    ]);
    await act(async () => void (await result.current.onImport()));

    expect(result.current.phase).toBe("done");
    expect(result.current.summary).toEqual({ scripts: 1, subscribes: 0, values: 1 });
    expect(result.current.importStatus.b).toBe("failed");
    expect(result.current.failures).toEqual([{ id: "b", name: "B", reason: "write failed" }]);
  });

  it("重试只重新导入失败项，成功后统计补齐且不再有失败项", async () => {
    failOnce("b");
    const { result } = await renderLoaded([
      mkBackupScript({ name: "A", uuid: "a" }),
      mkBackupScript({ name: "B", uuid: "b" }),
    ]);
    await act(async () => void (await result.current.onToggleOverwrite()));
    await act(async () => void (await result.current.onImport()));
    h.install.mockClear();
    h.deletes.mockClear();
    h.install.mockImplementation(() => Promise.resolve({ update: false, updatetime: 0 }));

    await act(async () => void (await result.current.onRetryFailed()));

    expect(h.install.mock.calls.map(([params]) => params.script.uuid)).toEqual(["b"]);
    // 重试若再清空一次本地脚本，会把刚导入成功的一起删掉
    expect(h.deletes).not.toHaveBeenCalled();
    expect(result.current.summary.scripts).toBe(2);
    expect(result.current.failures).toEqual([]);
  });

  it("设置还原失败时计入失败项，可单独重试", async () => {
    h.restoreConfigBundle.mockRejectedValueOnce(new Error("bad config"));
    const { result } = await renderLoaded([], [], configBundle);
    act(() => result.current.onToggleAllSections());
    await act(async () => void (await result.current.onImport()));
    expect(result.current.failures).toEqual([{ id: "settings", name: "", reason: "bad config" }]);

    await act(async () => void (await result.current.onRetryFailed()));
    expect(h.restoreConfigBundle).toHaveBeenCalledTimes(2);
    expect(result.current.failures).toEqual([]);
  });
});

describe("导入前清空本地脚本", () => {
  it("勾选后给出将移除的数量与能否从回收站恢复，完成后报告实际移除数量", async () => {
    const { result } = await renderLoaded([mkBackupScript({ name: "A", uuid: "a" })]);
    await act(async () => void (await result.current.onToggleOverwrite()));
    expect(result.current.localScripts).toEqual({ count: 2, replaced: 0, recoverable: true });

    await act(async () => void (await result.current.onImport()));
    expect(h.deletes).toHaveBeenCalledWith(["l1", "l2"]);
    expect(result.current.removedLocal).toEqual({ count: 2, replaced: 0, recoverable: true });
  });

  // 导入同 uuid 的脚本会删掉回收站里的那一条，本地版本找不回来
  it("备份中也有的脚本单独计为被覆盖，并随勾选变化", async () => {
    const { result } = await renderLoaded([
      mkBackupScript({ name: "A", uuid: "l1" }),
      mkBackupScript({ name: "B", uuid: "b" }),
    ]);
    await act(async () => void (await result.current.onToggleOverwrite()));
    expect(result.current.localScripts).toEqual({ count: 2, replaced: 1, recoverable: true });

    act(() => result.current.onToggleScript("l1"));
    expect(result.current.localScripts).toEqual({ count: 2, replaced: 0, recoverable: true });
  });

  it("完成后只把实际写入成功的脚本计为被覆盖，重试成功后补上", async () => {
    h.install.mockRejectedValueOnce(new Error("write failed"));
    const { result } = await renderLoaded([mkBackupScript({ name: "A", uuid: "l1" })]);
    await act(async () => void (await result.current.onToggleOverwrite()));
    await act(async () => void (await result.current.onImport()));
    expect(result.current.removedLocal).toEqual({ count: 2, replaced: 0, recoverable: true });

    await act(async () => void (await result.current.onRetryFailed()));
    expect(result.current.removedLocal).toEqual({ count: 2, replaced: 1, recoverable: true });
  });

  it("清空失败时回到可导入状态并提示，不继续导入", async () => {
    h.deletes.mockRejectedValueOnce(new Error("locked"));
    const { result } = await renderLoaded([mkBackupScript({ name: "A", uuid: "a" })]);
    await act(async () => void (await result.current.onToggleOverwrite()));
    await act(async () => void (await result.current.onImport()));

    expect(result.current.phase).toBe("ready");
    expect(h.install).not.toHaveBeenCalled();
    expect(h.notifyError).toHaveBeenCalledWith(expect.stringContaining("locked"));
  });
});
