import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, type Mock } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { initTestLanguage } from "@Tests/initTestLanguage";
import type { ScriptInfo } from "@App/pkg/utils/scriptInstall";
import type { Script } from "@App/app/repo/scripts";
import { SCRIPT_STATUS_ENABLE } from "@App/app/repo/scripts";

vi.mock("@App/pages/store/features/script", () => ({
  scriptClient: {
    getInstallInfo: vi.fn(),
    install: vi.fn(),
    stopLocalWatch: vi.fn(async () => {}),
    setCheckUpdateUrl: vi.fn(),
  },
  subscribeClient: { install: vi.fn() },
  agentClient: {
    getSkillInstallData: vi.fn(),
    completeSkillInstall: vi.fn(),
    cancelSkillInstall: vi.fn(),
    prepareSkillFromUrl: vi.fn(),
  },
  externalAccessClient: { decideOperation: vi.fn() },
  installCompleteClient: { prepare: vi.fn() },
}));
vi.mock("@App/pkg/utils/scriptInstall", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  getTempCode: vi.fn(),
}));
vi.mock("@App/pkg/utils/script", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  prepareScriptByCode: vi.fn(),
  prepareSubscribeByCode: vi.fn(),
  fetchScriptBody: vi.fn(),
  parseMetadata: vi.fn(),
}));
vi.mock("@App/pkg/utils/filehandle-db", () => ({
  loadHandle: vi.fn(),
  saveHandle: vi.fn(async () => {}),
}));
vi.mock("@App/pkg/utils/file-tracker", () => ({
  startFileTrack: vi.fn(),
  unmountFileTrack: vi.fn(async () => true),
}));
vi.mock("@App/pages/store/global", () => ({ subscribeMessage: vi.fn() }));
vi.mock("@App/app/repo/tempStorage", () => ({
  TempStorageDAO: class {
    update() {
      return Promise.resolve();
    }
    save() {
      return Promise.resolve();
    }
  },
  TempStorageItemType: { tempCode: "tempCode" },
}));
// 安装页的成功/失败反馈必须长在页面里(按钮状态机 / 成功条 / 错误条)，不再走会自动消失的飘窗。
vi.mock("@App/pages/components/ui/toast", () => ({
  notify: {
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    loading: vi.fn(),
    promise: vi.fn(),
    dismiss: vi.fn(),
  },
}));

import {
  scriptClient,
  subscribeClient,
  agentClient,
  externalAccessClient,
  installCompleteClient,
} from "@App/pages/store/features/script";
import { getTempCode } from "@App/pkg/utils/scriptInstall";
import { prepareScriptByCode, prepareSubscribeByCode, fetchScriptBody, parseMetadata } from "@App/pkg/utils/script";
import { loadHandle } from "@App/pkg/utils/filehandle-db";
import { startFileTrack, unmountFileTrack } from "@App/pkg/utils/file-tracker";
import { subscribeMessage } from "@App/pages/store/global";
import type { TLocalWatchInvalidated } from "@App/app/service/queue";
import { notify } from "@App/pages/components/ui/toast";
import { assembleInstallView, useInstallData } from "./useInstallData";

const makeScriptInfo = (metadata: Record<string, string[]>, url = "https://example.com/x.user.js"): ScriptInfo => ({
  url,
  code: "",
  uuid: "u1",
  userSubscribe: false,
  metadata,
  source: "user",
});

const makeAction = (metadata: Record<string, string[]>): Script =>
  ({ name: "示例脚本", metadata, status: SCRIPT_STATUS_ENABLE }) as unknown as Script;

/**
 * 渲染并等到加载完成，之后改走虚拟时间。安装成功后会延时离开页面，用真实计时器时，
 * 没等到离开就结束的用例会把关闭动作漏给后面的用例，机器越慢越容易撞上；统一由文件级 afterEach 收尾。
 */
const renderReady = async (status: "ready" | "skill" = "ready") => {
  const { result } = renderHook(() => useInstallData());
  await waitFor(() => expect(result.current.state.status).toBe(status));
  vi.spyOn(window, "close").mockImplementation(() => {});
  vi.spyOn(window.history, "back").mockImplementation(() => {});
  vi.useFakeTimers();
  return result;
};

/** 把 hook 推到「?uuid= 全新安装、脚本已就绪」的起点，供安装动作相关用例共用 */
const setupReady = async () => {
  window.history.replaceState({}, "", "/install.html?uuid=u1");
  const metadata = { name: ["示例脚本"], version: ["1.0.0"], match: ["https://e.com/*"] };
  const info: ScriptInfo = {
    url: "https://e.com/x.user.js",
    code: "",
    uuid: "u1",
    userSubscribe: false,
    metadata,
    source: "user",
  };
  (scriptClient.getInstallInfo as Mock).mockResolvedValue([false, info, {}]);
  (getTempCode as Mock).mockResolvedValue("// code");
  (prepareScriptByCode as Mock).mockResolvedValue({ script: { ...makeAction(metadata), uuid: "s-uuid" } });
  (scriptClient.install as Mock).mockResolvedValue(undefined);
  return renderReady();
};

beforeAll(() => initTestLanguage("zh-CN"));

beforeEach(() => {
  vi.mocked(subscribeMessage).mockReturnValue(() => {});
});

afterEach(async () => {
  if (vi.isFakeTimers()) {
    // 走完剩余的离开流程再还原，而不是丢弃计时器：模块内的「正在离开」标记要等它执行完才会复位
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
  }
  vi.restoreAllMocks();
  vi.clearAllMocks();
  window.history.replaceState({}, "", "/install.html");
});

describe("assembleInstallView 组装安装视图", () => {
  it("应透出 inTrash 标记；缺省为 false", () => {
    const metadata = { name: ["示例脚本"], version: ["2.3.1"] };
    const base = {
      isUpdate: true,
      scriptInfo: makeScriptInfo(metadata),
      action: makeAction(metadata),
      code: "// code",
      oldVersion: "1.0.0",
    };
    expect(assembleInstallView({ ...base, inTrash: true }).inTrash).toBe(true);
    expect(assembleInstallView(base).inTrash).toBe(false);
  });

  it("组装时派生不生效标记，行号取自待安装代码", () => {
    const metadata = { name: ["示例脚本"], version: ["2.3.1"], sandbox: ["JavaScript"], grant: ["GM_audio"] };
    const code = `// ==UserScript==
// @name 示例脚本
// @sandbox JavaScript
// @grant GM_audio
// ==/UserScript==`;
    const view = assembleInstallView({
      isUpdate: false,
      scriptInfo: makeScriptInfo(metadata),
      action: makeAction(metadata),
      code,
      oldVersion: null,
    });
    expect(view.compat.grants).toEqual(new Map([["GM_audio", 4]]));
    expect(view.compat.tags).toEqual([{ tag: "sandbox", line: 3 }]);
    expect(view.compat.scriptcatOnlyTags).toEqual([]);
  });

  it("全新安装组装名称、来源、版本与权限", () => {
    const metadata = {
      name: ["示例脚本"],
      version: ["2.3.1"],
      author: ["scriptcat"],
      match: ["https://example.com/*"],
      connect: ["*"],
    };
    const view = assembleInstallView({
      isUpdate: false,
      scriptInfo: makeScriptInfo(metadata),
      action: makeAction(metadata),
      code: "// code",
      oldVersion: null,
    });
    expect(view.isSubscribe).toBe(false);
    expect(view.name).toBe("示例脚本");
    expect(view.author).toBe("scriptcat");
    expect(view.source).toContain("example.com");
    expect(view.version).toEqual({ kind: "install", version: "2.3.1" });
    expect(view.permissions.find((p) => p.kind === "connect")?.risk).toBe("danger");
  });

  it("更新态组装 旧→新 版本", () => {
    const metadata = { name: ["示例脚本"], version: ["2.3.1"] };
    const view = assembleInstallView({
      isUpdate: true,
      scriptInfo: makeScriptInfo(metadata),
      action: makeAction(metadata),
      code: "// code",
      oldVersion: "2.1.0",
    });
    expect(view.version).toEqual({ kind: "update", oldVersion: "2.1.0", newVersion: "2.3.1", changed: true });
  });

  it("更新态把旧代码透传到 oldCode 供 diff 使用", () => {
    const metadata = { name: ["示例脚本"], version: ["2.3.1"] };
    const view = assembleInstallView({
      isUpdate: true,
      scriptInfo: makeScriptInfo(metadata),
      action: makeAction(metadata),
      code: "// new code",
      oldVersion: "2.1.0",
      oldCode: "// old code",
    });
    expect(view.oldCode).toBe("// old code");
  });

  it("全新安装无旧代码时 oldCode 为 undefined", () => {
    const metadata = { name: ["示例脚本"], version: ["2.3.1"] };
    const view = assembleInstallView({
      isUpdate: false,
      scriptInfo: makeScriptInfo(metadata),
      action: makeAction(metadata),
      code: "// new code",
      oldVersion: null,
    });
    expect(view.oldCode).toBeUndefined();
  });

  it("更新态且旧代码不同时填充 diffStat 增删统计", () => {
    const metadata = { name: ["示例脚本"], version: ["2.3.1"] };
    const view = assembleInstallView({
      isUpdate: true,
      scriptInfo: makeScriptInfo(metadata),
      action: makeAction(metadata),
      code: "a\nX\nc",
      oldVersion: "2.1.0",
      oldCode: "a\nb\nc",
    });
    expect(view.diffStat).toEqual({ added: 1, removed: 1 });
  });

  it("全新安装(无旧代码)时 diffStat 为 undefined", () => {
    const metadata = { name: ["示例脚本"], version: ["2.3.1"] };
    const view = assembleInstallView({
      isUpdate: false,
      scriptInfo: makeScriptInfo(metadata),
      action: makeAction(metadata),
      code: "a\nb\nc",
      oldVersion: null,
    });
    expect(view.diffStat).toBeUndefined();
  });

  it("定时脚本组装 cron 信息条与下次运行", () => {
    const metadata = { name: ["定时脚本"], version: ["1.0.0"], crontab: ["0 8 * * *"] };
    const view = assembleInstallView({
      isUpdate: false,
      scriptInfo: makeScriptInfo(metadata),
      action: makeAction(metadata),
      code: "// code",
      oldVersion: null,
    });
    expect(view.schedule).toEqual({ kind: "cron", expression: "0 8 * * *" });
    expect(typeof view.scheduleNextRun).toBe("string");
    expect(view.scheduleNextRun!.length).toBeGreaterThan(0);
  });
});

describe("useInstallData 数据流编排", () => {
  it("无 uuid 参数时进入 invalid 状态", () => {
    window.history.replaceState({}, "", "/install.html");
    const { result } = renderHook(() => useInstallData());
    expect(result.current.state.status).toBe("invalid");
  });

  it("uuid 全新安装时读取信息并进入 ready 状态", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u1");
    const metadata = { name: ["示例脚本"], version: ["1.0.0"], match: ["https://e.com/*"] };
    const info: ScriptInfo = {
      url: "https://e.com/x.user.js",
      code: "",
      uuid: "u1",
      userSubscribe: false,
      metadata,
      source: "user",
    };
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([false, info, {}]);
    (getTempCode as Mock).mockResolvedValue("// code");
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "示例脚本", metadata, status: SCRIPT_STATUS_ENABLE } as unknown as Script,
    });

    const { result } = renderHook(() => useInstallData());
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
    const state = result.current.state;
    if (state.status !== "ready") throw new Error("not ready");
    expect(state.view.name).toBe("示例脚本");
    expect(state.view.isUpdate).toBe(false);
    expect(result.current.enabled).toBe(true);
  });

  it("uuid 更新时从 oldScriptCode 取旧代码到 view.oldCode", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u1");
    const metadata = { name: ["示例脚本"], version: ["2.0.0"], match: ["https://e.com/*"] };
    const oldMetadata = { name: ["示例脚本"], version: ["1.0.0"] };
    const info: ScriptInfo = {
      url: "https://e.com/x.user.js",
      code: "",
      uuid: "u1",
      userSubscribe: false,
      metadata,
      source: "user",
    };
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([true, info, {}]);
    (getTempCode as Mock).mockResolvedValue("// new code");
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "示例脚本", metadata, status: SCRIPT_STATUS_ENABLE } as unknown as Script,
      oldScript: { metadata: oldMetadata } as unknown as Script,
      oldScriptCode: "// old code",
    });

    const { result } = renderHook(() => useInstallData());
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
    const state = result.current.state;
    if (state.status !== "ready") throw new Error("not ready");
    expect(state.view.isUpdate).toBe(true);
    expect(state.view.oldCode).toBe("// old code");
  });

  it("uuid 更新时以已安装脚本的 metadata 为基线派生权限差异", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u1");
    const metadata = { name: ["示例脚本"], version: ["2.0.0"], connect: ["api.e.com", "cdn.e.com"] };
    const oldMetadata = { name: ["示例脚本"], version: ["1.0.0"], connect: ["api.e.com"] };
    const info: ScriptInfo = {
      url: "https://e.com/x.user.js",
      code: "",
      uuid: "u1",
      userSubscribe: false,
      metadata,
      source: "user",
    };
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([true, info, {}]);
    (getTempCode as Mock).mockResolvedValue("// new code");
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "示例脚本", metadata, status: SCRIPT_STATUS_ENABLE } as unknown as Script,
      oldScript: { metadata: oldMetadata } as unknown as Script,
      oldScriptCode: "// old code",
    });

    const { result } = renderHook(() => useInstallData());
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
    const state = result.current.state;
    if (state.status !== "ready") throw new Error("not ready");
    const connect = state.view.permissions.find((r) => r.kind === "connect")!;
    expect(connect.diff).toEqual({ added: ["cdn.e.com"], removed: [], updated: [] });
  });

  it("全新安装时权限行不携带差异", async () => {
    const result = await setupReady();
    const state = result.current.state;
    if (state.status !== "ready") throw new Error("not ready");
    expect(state.view.isUpdate).toBe(false);
    expect(state.view.permissions.every((r) => r.diff === undefined)).toBe(true);
  });

  describe("安装成功后离开安装页:独立新标签应关闭,网页链接接管的原标签应返回上一页", () => {
    it("独立新标签 history.length 为 1 时应使用 window.close() 关闭", async () => {
      const result = await setupReady();
      const closeSpy = vi.spyOn(window, "close").mockImplementation(() => {});
      const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
      const removeSpy = vi.spyOn(chrome.tabs, "remove").mockResolvedValue();
      vi.spyOn(window.history, "length", "get").mockReturnValue(1);

      await act(async () => {
        await result.current.install();
        // leaveInstallPage 延后到 install() 里的关闭定时器再叠一帧 rAF 才真正执行
        await vi.advanceTimersByTimeAsync(800);
      });

      expect(closeSpy).toHaveBeenCalledOnce();
      expect(removeSpy).not.toHaveBeenCalled();
      expect(backSpy).not.toHaveBeenCalled();
    });

    it("history.length > 1 时应返回上一页而非关闭用户标签", async () => {
      const result = await setupReady();
      const closeSpy = vi.spyOn(window, "close").mockImplementation(() => {});
      const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
      vi.spyOn(window.history, "length", "get").mockReturnValue(2);

      await act(async () => {
        await result.current.install();
        await vi.advanceTimersByTimeAsync(800);
      });

      expect(backSpy).toHaveBeenCalledOnce();
      expect(closeSpy).not.toHaveBeenCalled();
    });

    it("history.length 为 1 时应关闭无处可退的标签", async () => {
      const result = await setupReady();
      const closeSpy = vi.spyOn(window, "close").mockImplementation(() => {});
      const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
      vi.spyOn(window.history, "length", "get").mockReturnValue(1);

      await act(async () => {
        await result.current.install();
        await vi.advanceTimersByTimeAsync(800);
      });

      expect(closeSpy).toHaveBeenCalledOnce();
      expect(backSpy).not.toHaveBeenCalled();
    });
  });

  describe("安装新脚本成功后换成文档站的安装完成页", () => {
    const COMPLETE_PAGE = "https://docs.scriptcat.org/install-complete/";
    // 文档站构建产物经 HTML 压缩后属性不带引号；安装完成页带这个 meta，找不到页面的 404 页没有
    const COMPLETE_PAGE_HTML =
      "<html><head><meta data-rh=true name=scriptcat-install-complete content=1 /></head></html>";
    const NOT_FOUND_HTML = "<html><head><title>找不到页面 | ScriptCat</title></head></html>";

    /** 安装后走完离开定时器，返回各种离开方式的调用情况 */
    const installAndLeave = async (result: Awaited<ReturnType<typeof setupReady>>, opts = {}) => {
      const replaceSpy = vi.spyOn(window.location, "replace").mockImplementation(() => {});
      const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
      vi.spyOn(window.history, "length", "get").mockReturnValue(2);
      await act(async () => {
        await result.current.install(opts);
        await vi.advanceTimersByTimeAsync(800);
      });
      return { replaceSpy, backSpy };
    };

    it("扩展返回了安装完成页且页面可访问时，在当前标签页替换为该页，不再返回上一页", async () => {
      const result = await setupReady();
      (installCompleteClient.prepare as Mock).mockResolvedValueOnce(COMPLETE_PAGE);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(COMPLETE_PAGE_HTML));

      const { replaceSpy, backSpy } = await installAndLeave(result);

      expect(installCompleteClient.prepare).toHaveBeenCalledWith("s-uuid");
      expect(fetchSpy).toHaveBeenCalledWith(COMPLETE_PAGE, expect.objectContaining({ cache: "no-store" }));
      expect(replaceSpy).toHaveBeenCalledWith(COMPLETE_PAGE);
      expect(backSpy).not.toHaveBeenCalled();
    });

    it.each([
      ["网络不通", () => Promise.reject(new TypeError("Failed to fetch"))],
      ["页面返回错误状态", () => Promise.resolve(new Response(COMPLETE_PAGE_HTML, { status: 502 }))],
      // 文档站对不存在的地址直接以 200 返回「找不到页面」，只看状态码会把用户带到 404 页
      ["文档站还没有安装完成页（200 的找不到页面）", () => Promise.resolve(new Response(NOT_FOUND_HTML))],
    ])("%s时照常返回上一页，不把用户带到报错页", async (_name, respond) => {
      const result = await setupReady();
      (installCompleteClient.prepare as Mock).mockResolvedValueOnce(COMPLETE_PAGE);
      vi.spyOn(globalThis, "fetch").mockImplementation(respond);

      const { replaceSpy, backSpy } = await installAndLeave(result);

      expect(replaceSpy).not.toHaveBeenCalled();
      expect(backSpy).toHaveBeenCalledOnce();
    });

    it("向扩展查询安装完成页失败时照常返回上一页", async () => {
      const result = await setupReady();
      (installCompleteClient.prepare as Mock).mockRejectedValueOnce(new Error("sw unavailable"));
      vi.spyOn(console, "error").mockImplementation(() => {});

      const { replaceSpy, backSpy } = await installAndLeave(result);

      expect(replaceSpy).not.toHaveBeenCalled();
      expect(backSpy).toHaveBeenCalledOnce();
    });

    it("用户关闭了安装完成页时直接返回上一页，不访问文档站", async () => {
      const result = await setupReady();
      (installCompleteClient.prepare as Mock).mockResolvedValueOnce(undefined);
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      const { replaceSpy, backSpy } = await installAndLeave(result);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(replaceSpy).not.toHaveBeenCalled();
      expect(backSpy).toHaveBeenCalledOnce();
    });

    it("选择安装后不关闭页面时不打开安装完成页", async () => {
      const result = await setupReady();

      const { replaceSpy } = await installAndLeave(result, { closeAfterInstall: false });

      expect(installCompleteClient.prepare).not.toHaveBeenCalled();
      expect(replaceSpy).not.toHaveBeenCalled();
    });

    it("更新已有脚本时不打开安装完成页", async () => {
      window.history.replaceState({}, "", "/install.html?uuid=u1");
      const metadata = { name: ["示例脚本"], version: ["2.0.0"], match: ["https://e.com/*"] };
      (scriptClient.getInstallInfo as Mock).mockResolvedValue([
        true,
        { url: "https://e.com/x.user.js", code: "", uuid: "u1", userSubscribe: false, metadata, source: "user" },
        {},
      ]);
      (getTempCode as Mock).mockResolvedValue("// new code");
      (prepareScriptByCode as Mock).mockResolvedValue({
        script: { ...makeAction(metadata), uuid: "s-uuid" },
        oldScript: { metadata: { ...metadata, version: ["1.0.0"] } } as unknown as Script,
        oldScriptCode: "// old code",
      });
      (scriptClient.install as Mock).mockResolvedValue(undefined);
      const result = await renderReady();

      const { replaceSpy, backSpy } = await installAndLeave(result);

      expect(installCompleteClient.prepare).not.toHaveBeenCalled();
      expect(replaceSpy).not.toHaveBeenCalled();
      expect(backSpy).toHaveBeenCalledOnce();
    });
  });

  it("?skill= 时读取技能数据进入 skill 状态", async () => {
    window.history.replaceState({}, "", "/install.html?skill=sk1");
    const skill = {
      skillMd: "# skill",
      metadata: { name: "技能X", description: "desc" },
      prompt: "提示词",
      scripts: [],
      references: [],
      isUpdate: false,
    };
    (agentClient.getSkillInstallData as Mock).mockResolvedValue(skill);

    const { result } = renderHook(() => useInstallData());
    await waitFor(() => expect(result.current.state.status).toBe("skill"));
    const state = result.current.state;
    if (state.status !== "skill") throw new Error("not skill");
    expect(state.skill.metadata.name).toBe("技能X");
  });

  it("?url= 指向 .cat.md 时走 Skill 安装流程而非脚本解析", async () => {
    window.history.replaceState({}, "", "/install.html?url=https://e.com/foo.cat.md");
    const skill = {
      skillMd: "# skill",
      metadata: { name: "URL技能", description: "desc" },
      prompt: "提示词",
      scripts: [],
      references: [],
      isUpdate: false,
    };
    (agentClient.prepareSkillFromUrl as Mock).mockResolvedValue("sk-from-url");
    (agentClient.getSkillInstallData as Mock).mockResolvedValue(skill);

    const { result } = renderHook(() => useInstallData());
    await waitFor(() => expect(result.current.state.status).toBe("skill"));
    const state = result.current.state;
    if (state.status !== "skill") throw new Error("not skill");
    expect(state.skill.metadata.name).toBe("URL技能");
    expect(agentClient.prepareSkillFromUrl as Mock).toHaveBeenCalledWith("https://e.com/foo.cat.md");
    expect(agentClient.getSkillInstallData as Mock).toHaveBeenCalledWith("sk-from-url");
    // 不应当走脚本下载/解析路径
    expect(fetchScriptBody as Mock).not.toHaveBeenCalled();
  });

  it("?url= 指向带查询串的 .cat.md 时仍走 Skill 流程(正则匹配 ? 边界)", async () => {
    window.history.replaceState({}, "", "/install.html?url=https://e.com/foo.cat.md?v=2");
    const skill = {
      skillMd: "# skill",
      metadata: { name: "查询串技能", description: "desc" },
      prompt: "提示词",
      scripts: [],
      references: [],
      isUpdate: false,
    };
    (agentClient.prepareSkillFromUrl as Mock).mockResolvedValue("sk-q");
    (agentClient.getSkillInstallData as Mock).mockResolvedValue(skill);

    const { result } = renderHook(() => useInstallData());
    await waitFor(() => expect(result.current.state.status).toBe("skill"));
    expect(agentClient.prepareSkillFromUrl as Mock).toHaveBeenCalledWith("https://e.com/foo.cat.md?v=2");
    // 解析得到的 uuid 应写入 skillUuidRef,供后续 installSkill/cancelSkill 复用
    const state = result.current.state;
    if (state.status !== "skill") throw new Error("not skill");
    expect(state.skill.metadata.name).toBe("查询串技能");
  });

  it("getInstallInfo 无数据时落到「代码已过期」而不是笼统的加载失败", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u1");
    (scriptClient.getInstallInfo as Mock).mockResolvedValue(undefined);

    const { result } = renderHook(() => useInstallData());
    // 这条入口的失败几乎只有一个原因:暂存条目被定时清理回收,重试同一段取数不可能成功
    await waitFor(() => expect(result.current.state.status).toBe("expired"));
  });

  it("暂存代码已被清理时同样落到「代码已过期」", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u1");
    const metadata = { name: ["示例脚本"], version: ["1.0.0"] };
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([
      true,
      { url: "https://e.com/x.user.js", code: "", uuid: "u1", userSubscribe: false, metadata, source: "user" },
      {},
    ]);
    (getTempCode as Mock).mockResolvedValue(undefined);

    const { result } = renderHook(() => useInstallData());
    await waitFor(() => expect(result.current.state.status).toBe("expired"));
  });

  it("加载失败后调用 retry 重新加载并进入 ready", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u1");
    const metadata = { name: ["示例脚本"], version: ["1.0.0"], match: ["https://e.com/*"] };
    const info: ScriptInfo = {
      url: "https://e.com/x.user.js",
      code: "",
      uuid: "u1",
      userSubscribe: false,
      metadata,
      source: "user",
    };
    // 用开关而非调用计数控制成败:retry 前的任意次加载都返回空(→error),retry 后才放行成功。
    // 这样对 effect 在负载下因 t 引用变化导致的重跑次数不敏感(否则计数法会脆)。
    let allowSuccess = false;
    (scriptClient.getInstallInfo as Mock).mockImplementation(async () =>
      allowSuccess ? [false, info, {}] : undefined
    );
    (getTempCode as Mock).mockResolvedValue("// code");
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "示例脚本", metadata, status: SCRIPT_STATUS_ENABLE } as unknown as Script,
    });

    const { result } = renderHook(() => useInstallData());
    await waitFor(() => expect(result.current.state.status).toBe("expired"));

    allowSuccess = true;
    await act(async () => result.current.retry());
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
  });

  it("?url= 时按原样的完整地址（不解码、不在 & 处截断，#1235）下载并解析后进入 ready 状态", async () => {
    const scriptUrl = "https://e.com/100%25%E8%A7%A3.user.js?version=1.0&token=sci_a.b";
    window.history.replaceState({}, "", `/install.html?url=${scriptUrl}`);
    const metadata = { name: ["URL脚本"], version: ["1.0.0"], match: ["https://e.com/*"] };
    (fetchScriptBody as Mock).mockResolvedValue("// url code");
    (parseMetadata as Mock).mockReturnValue(metadata);
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "URL脚本", metadata, status: SCRIPT_STATUS_ENABLE } as unknown as Script,
    });

    const { result } = renderHook(() => useInstallData());
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
    const state = result.current.state;
    if (state.status !== "ready") throw new Error("not ready");
    expect(state.view.name).toBe("URL脚本");
    expect((fetchScriptBody as Mock).mock.calls.map(([url]) => url)).toEqual([scriptUrl]);
    expect(result.current.localFile).toBe(false);
  });

  // #1785：DNR 把网页上的 .user.js 链接重定向到 ?url= 入口，上游改名后按名称找不到旧脚本，
  // 只有网页来源的身份匹配(按下载地址 + 拉 meta 校验)能认出它，否则会被当成新脚本重复安装。
  it("?url= 入口启用网页来源身份匹配，上游改名的脚本显示为更新", async () => {
    window.history.replaceState({}, "", "/install.html?url=https://e.com/x.user.js");
    const metadata = { name: ["新名"], version: ["2.0.0"] };
    (fetchScriptBody as Mock).mockResolvedValue("// url code");
    (parseMetadata as Mock).mockReturnValue(metadata);
    const oldScript = { uuid: "old-uuid", name: "旧名", metadata: { name: ["旧名"], version: ["1.0.0"] } };
    (prepareScriptByCode as Mock).mockImplementation(
      async (_code: string, _url: string, _uuid?: string, _override?: boolean, _dao?: unknown, options?: object) =>
        options && "byWebRequest" in options && options.byWebRequest
          ? { script: { ...makeAction(metadata), uuid: "old-uuid" }, oldScript, oldScriptCode: "// old" }
          : { script: { ...makeAction(metadata), uuid: "new-uuid" } }
    );

    const { result } = renderHook(() => useInstallData());
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
    const state = result.current.state;
    if (state.status !== "ready") throw new Error("not ready");
    expect(state.view.isUpdate).toBe(true);
    expect(state.view.version).toEqual({ kind: "update", oldVersion: "1.0.0", newVersion: "2.0.0", changed: true });
  });

  it("?url= 下载过程中在 loading 状态展示已接收字节与百分比", async () => {
    window.history.replaceState({}, "", "/install.html?url=https://e.com/x.user.js");
    const metadata = { name: ["URL脚本"], version: ["1.0.0"] };
    (fetchScriptBody as Mock).mockImplementation(
      async (
        _url: string,
        _signal: unknown,
        onProgress?: (p: { receivedLength: number; totalLength?: number }) => void
      ) => {
        onProgress?.({ receivedLength: 512, totalLength: 1024 });
        return "// code";
      }
    );
    (parseMetadata as Mock).mockReturnValue(metadata);
    // 让准备阶段挂起,使视图停留在带进度的 loading 态以便断言
    (prepareScriptByCode as Mock).mockReturnValue(new Promise(() => {}));

    const { result } = renderHook(() => useInstallData());
    await waitFor(() => {
      const s = result.current.state;
      expect(s.status).toBe("loading");
      if (s.status !== "loading") throw new Error("not loading");
      expect(s.percent).toBe(50);
      expect(s.bytesText).toContain("512.00 B");
      expect(s.bytesText).toContain("1.00 KB");
    });
  });

  it("?url= 已接收字节超过 totalLength 时回退为仅显示已接收(不显示错误百分比)", async () => {
    window.history.replaceState({}, "", "/install.html?url=https://e.com/x.user.js");
    const metadata = { name: ["URL脚本"], version: ["1.0.0"] };
    (fetchScriptBody as Mock).mockImplementation(
      async (
        _url: string,
        _signal: unknown,
        onProgress?: (p: { receivedLength: number; totalLength?: number }) => void
      ) => {
        // 解压后字节(3000)超过压缩后的 Content-Length(1000),总量不可信
        onProgress?.({ receivedLength: 3000, totalLength: 1000 });
        return "// code";
      }
    );
    (parseMetadata as Mock).mockReturnValue(metadata);
    (prepareScriptByCode as Mock).mockReturnValue(new Promise(() => {}));

    const { result } = renderHook(() => useInstallData());
    await waitFor(() => {
      const s = result.current.state;
      expect(s.status).toBe("loading");
      if (s.status !== "loading") throw new Error("not loading");
      expect(s.bytesText).toContain("2.93 KB");
    });
    const s = result.current.state;
    if (s.status !== "loading") throw new Error("not loading");
    expect(s.percent).toBeUndefined();
    expect(s.bytesText).not.toContain("1000.00 B");
  });

  it("?file= 时读取本地文件并进入 ready,localFile 为 true", async () => {
    window.history.replaceState({}, "", "/install.html?file=fid1");
    const metadata = { name: ["本地脚本"], version: ["1.0.0"] };
    (loadHandle as Mock).mockResolvedValue({
      name: "x.user.js",
      getFile: async () => ({ text: async () => "// file code", name: "x.user.js" }),
    });
    (parseMetadata as Mock).mockReturnValue(metadata);
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "本地脚本", metadata, status: SCRIPT_STATUS_ENABLE } as unknown as Script,
    });

    const { result } = renderHook(() => useInstallData());
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
    expect(result.current.localFile).toBe(true);
  });

  it("本地文件切换监听:开启调用 startFileTrack,关闭解除监听", async () => {
    window.history.replaceState({}, "", "/install.html?file=fid1");
    const metadata = { name: ["本地脚本"], version: ["1.0.0"] };
    (loadHandle as Mock).mockResolvedValue({
      name: "x.user.js",
      getFile: async () => ({ text: async () => "// file code", name: "x.user.js" }),
    });
    (parseMetadata as Mock).mockReturnValue(metadata);
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "本地脚本", metadata, status: SCRIPT_STATUS_ENABLE, uuid: "u9" } as unknown as Script,
    });
    vi.mocked(scriptClient.install).mockResolvedValue({ update: true, updatetime: undefined });

    const result = await renderReady();

    await act(async () => result.current.toggleWatch());
    expect(result.current.watching).toBe(true);
    expect(startFileTrack as Mock).toHaveBeenCalledTimes(1);

    await act(async () => result.current.toggleWatch());
    expect(result.current.watching).toBe(false);
    expect(unmountFileTrack).toHaveBeenCalled();
  });

  it("stops on a replacement, ignores a pending preparation, and rearms from disk", async () => {
    window.history.replaceState({}, "", "/install.html?file=fid1");
    const metadata = { name: ["watched script"], version: ["1.0.0"] };
    const script = { ...makeAction(metadata), uuid: "installed-uuid" };
    let localCode = "initial code";
    vi.mocked(loadHandle).mockResolvedValue({
      name: "watch.user.js",
      getFile: async () => new File([localCode], "watch.user.js"),
    } as FileSystemFileHandle);
    vi.mocked(parseMetadata).mockReturnValue(metadata);
    vi.mocked(prepareScriptByCode).mockResolvedValue({ script });
    vi.mocked(scriptClient.install).mockResolvedValue({ update: true, updatetime: undefined });

    const result = await renderReady();
    await act(async () => result.current.toggleWatch());
    expect(result.current.watching).toBe(true);
    const first = vi.mocked(scriptClient.install).mock.calls[0][0];
    const firstWatchId = first.watch?.id;
    expect(first.script.uuid).toBe(script.uuid);
    const event = vi.mocked(subscribeMessage).mock.calls[0][1] as (data: TLocalWatchInvalidated) => void;
    await act(async () => event({ uuid: "different", id: firstWatchId! }));
    await act(async () => event({ uuid: script.uuid, id: "different" }));
    expect(result.current.watching).toBe(true);

    let finishPreparation!: (prepared: { script: Script }) => void;
    const pending = new Promise<{ script: Script }>((resolve) => (finishPreparation = resolve));
    vi.mocked(prepareScriptByCode).mockReturnValueOnce(pending);
    await act(async () => vi.mocked(startFileTrack).mock.calls[0][1].setCode("already queued"));
    await act(async () => event({ uuid: script.uuid, id: firstWatchId! }));
    await act(async () => finishPreparation({ script }));
    expect(result.current.watching).toBe(false);
    expect(result.current.watchStopReason).toBe("replaced");
    expect(unmountFileTrack).toHaveBeenCalledTimes(1);
    expect(scriptClient.install).toHaveBeenCalledTimes(1);

    const updated = { ...script, metadata: { ...metadata, version: ["2.0.0"], connect: ["api.example.test"] } };
    vi.mocked(prepareScriptByCode).mockResolvedValueOnce({ script: updated });
    localCode = "on disk after replacement";
    await act(async () => result.current.toggleWatch());
    expect(result.current.watching).toBe(true);
    expect(result.current.watchStopReason).toBeUndefined();
    const second = vi.mocked(scriptClient.install).mock.calls[1][0];
    expect(second.watch?.id).not.toBe(firstWatchId);
    expect(second).toEqual({ script: updated, code: localCode, watch: { id: second.watch?.id, start: true } });
    expect(result.current.state).toMatchObject({
      status: "ready",
      view: { code: localCode, version: { version: "2.0.0" } },
    });
    const state = result.current.state;
    if (state.status !== "ready") throw new Error("Expected the rewatched script preview");
    expect(state.view.permissions).toContainEqual(
      expect.objectContaining({ kind: "connect", values: ["api.example.test"] })
    );
    const removal = vi.mocked(subscribeMessage).mock.calls[1][1] as (data: TLocalWatchInvalidated) => void;
    await act(async () => removal({ uuid: script.uuid, id: second.watch!.id, reason: "removed" }));
    expect(result.current.watching).toBe(false);
    expect(result.current.watchStopReason).toBe("removed");
  });

  it("本地文件变更解析失败时,重试不应把无效代码与旧脚本动作配对", async () => {
    window.history.replaceState({}, "", "/install.html?file=fid1");
    const metadata = { name: ["本地脚本"], version: ["1.0.0"] };
    (loadHandle as Mock).mockResolvedValue({
      name: "x.user.js",
      getFile: async () => ({ text: async () => "// old code", name: "x.user.js" }),
    });
    (parseMetadata as Mock).mockReturnValue(metadata);
    const oldScript = { ...makeAction(metadata), uuid: "u9" };
    (prepareScriptByCode as Mock).mockResolvedValue({ script: oldScript });
    vi.mocked(scriptClient.install).mockResolvedValue({ update: true, updatetime: undefined });

    const result = await renderReady();
    await act(async () => result.current.toggleWatch());

    const { setCode } = vi.mocked(startFileTrack).mock.calls[0][1];
    (prepareScriptByCode as Mock).mockRejectedValueOnce(new Error("脚本语法错误"));
    await act(async () => setCode("// invalid code"));
    expect(result.current.outcome).toMatchObject({ phase: "failed", message: "脚本语法错误" });

    await act(async () => result.current.retryInstall());
    expect(scriptClient.install).toHaveBeenLastCalledWith({ script: oldScript, code: "// old code" });
  });

  it("开启监听时预装失败则不进入监听也不追踪文件", async () => {
    window.history.replaceState({}, "", "/install.html?file=fid1");
    const metadata = { name: ["本地脚本"], version: ["1.0.0"] };
    (loadHandle as Mock).mockResolvedValue({
      name: "x.user.js",
      getFile: async () => ({ text: async () => "// file code", name: "x.user.js" }),
    });
    (parseMetadata as Mock).mockReturnValue(metadata);
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "本地脚本", metadata, status: SCRIPT_STATUS_ENABLE, uuid: "u9" } as unknown as Script,
    });
    vi.mocked(scriptClient.install).mockRejectedValueOnce(new Error("装不上"));

    const result = await renderReady();

    await act(async () => result.current.toggleWatch());
    expect(result.current.watching).toBe(false);
    expect(startFileTrack as Mock).not.toHaveBeenCalled();
  });
});

describe("安装反馈:主按钮就地状态机 + 常驻成功条/错误条", () => {
  it("装完就关的默认路径不再弹飘窗提示", async () => {
    const result = await setupReady();
    await act(async () => {
      await result.current.install({ closeAfterInstall: false });
    });
    expect(notify.success).not.toHaveBeenCalled();
  });

  it("默认路径依次经过 安装中 → 已安装 两个阶段", async () => {
    const result = await setupReady();
    let finishInstall!: () => void;
    (scriptClient.install as Mock).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishInstall = resolve;
        })
    );

    expect(result.current.outcome.phase).toBe("idle");
    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.install();
    });
    expect(result.current.outcome.phase).toBe("installing");

    await act(async () => {
      finishInstall();
      await pending;
    });
    expect(result.current.outcome.phase).toBe("installed");
  });

  it("默认路径把「✓ 已安装」留够 700ms 才离开安装页", async () => {
    const result = await setupReady();
    const closeSpy = vi.spyOn(window, "close").mockImplementation(() => {});

    await act(async () => {
      await result.current.install();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(690);
    });
    expect(closeSpy).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(110);
    });
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it("默认路径标记 closing,供页面淡出并隐藏常驻成功条", async () => {
    const result = await setupReady();
    vi.spyOn(window, "close").mockImplementation(() => {});
    await act(async () => {
      await result.current.install();
    });
    const outcome = result.current.outcome;
    if (outcome.phase !== "installed") throw new Error("not installed");
    expect(outcome.result.closing).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
  });

  it("「不关闭窗口」路径给出常驻成功条内容,且不排关闭定时器", async () => {
    const result = await setupReady();
    const closeSpy = vi.spyOn(window, "close").mockImplementation(() => {});

    await act(async () => {
      await result.current.install({ closeAfterInstall: false });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    expect(closeSpy).not.toHaveBeenCalled();
    const outcome = result.current.outcome;
    if (outcome.phase !== "installed") throw new Error("not installed");
    expect(outcome.result).toMatchObject({
      name: "示例脚本",
      version: "1.0.0",
      kind: "install",
      enabled: true,
      editorUuid: "s-uuid",
      closing: false,
    });
  });

  it("订阅安装成功后成功条标为订阅,且不给出编辑器入口", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u-sub");
    const metadata = { name: ["示例订阅"], version: ["1.2.0"], usersubscribe: [""] };
    const info: ScriptInfo = {
      url: "https://e.com/x.user.sub.js",
      code: "",
      uuid: "u-sub",
      userSubscribe: true,
      metadata,
      source: "user",
    };
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([false, info, {}]);
    (getTempCode as Mock).mockResolvedValue("// code");
    (prepareSubscribeByCode as Mock).mockResolvedValue({ subscribe: { name: "示例订阅", metadata, status: 1 } });
    (subscribeClient.install as Mock).mockResolvedValue(undefined);

    const result = await renderReady();

    await act(async () => {
      await result.current.install({ closeAfterInstall: false });
    });
    const outcome = result.current.outcome;
    if (outcome.phase !== "installed") throw new Error("not installed");
    expect(outcome.result.kind).toBe("subscribe");
    expect(outcome.result.editorUuid).toBeUndefined();
    expect(notify.success).not.toHaveBeenCalled();
  });

  it("安装失败进入 failed 并带上原因,重试后可恢复成功", async () => {
    const result = await setupReady();
    (scriptClient.install as Mock).mockRejectedValueOnce(new Error("装不上"));

    await act(async () => {
      await result.current.install({ closeAfterInstall: false });
    });
    const failed = result.current.outcome;
    if (failed.phase !== "failed") throw new Error("not failed");
    expect(failed.message).toContain("装不上");
    expect(notify.error).not.toHaveBeenCalled();

    (scriptClient.install as Mock).mockResolvedValue(undefined);
    await act(async () => {
      result.current.retryInstall();
    });
    expect(result.current.outcome.phase).toBe("installed");
  });

  it("重试重放上一次的安装选项,不退化成默认的装完就关", async () => {
    const result = await setupReady();
    const closeSpy = vi.spyOn(window, "close").mockImplementation(() => {});
    (scriptClient.install as Mock).mockRejectedValueOnce(new Error("装不上"));

    await act(async () => {
      await result.current.install({ closeAfterInstall: false, noMoreUpdates: true });
    });
    (scriptClient.install as Mock).mockResolvedValue(undefined);

    await act(async () => {
      result.current.retryInstall();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.outcome.phase).toBe("installed");
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it("监听本地文件预装失败时也走错误条而非飘窗", async () => {
    window.history.replaceState({}, "", "/install.html?file=fid1");
    const metadata = { name: ["本地脚本"], version: ["1.0.0"] };
    (loadHandle as Mock).mockResolvedValue({
      name: "x.user.js",
      getFile: async () => ({ text: async () => "// file code", name: "x.user.js" }),
    });
    (parseMetadata as Mock).mockReturnValue(metadata);
    (prepareScriptByCode as Mock).mockResolvedValue({ script: { ...makeAction(metadata), uuid: "u9" } });
    vi.mocked(scriptClient.install).mockRejectedValueOnce(new Error("装不上"));

    const result = await renderReady();

    await act(async () => result.current.toggleWatch());
    const outcome = result.current.outcome;
    if (outcome.phase !== "failed") throw new Error("not failed");
    expect(outcome.message).toContain("装不上");
    expect(notify.error).not.toHaveBeenCalled();
  });

  it("技能安装成功后同样走按钮状态机与延时关闭", async () => {
    window.history.replaceState({}, "", "/install.html?skill=sk1");
    (agentClient.getSkillInstallData as Mock).mockResolvedValue({
      skillMd: "# skill",
      metadata: { name: "技能X", description: "desc", version: "0.3.0" },
      prompt: "提示词",
      scripts: [],
      references: [],
      isUpdate: false,
    });
    (agentClient.completeSkillInstall as Mock).mockResolvedValue(undefined);
    const closeSpy = vi.spyOn(window, "close").mockImplementation(() => {});

    const result = await renderReady("skill");

    await act(async () => {
      await result.current.installSkill();
    });
    const outcome = result.current.outcome;
    if (outcome.phase !== "installed") throw new Error("not installed");
    expect(outcome.result).toMatchObject({ name: "技能X", version: "0.3.0", closing: true });
    expect(notify.success).not.toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(closeSpy).toHaveBeenCalledOnce();
  });
});

describe("MCP 来源的安装请求", () => {
  beforeAll(async () => {
    await initTestLanguage();
  });
  function mcpScriptInfo(overrides: Partial<ScriptInfo> = {}): ScriptInfo {
    return {
      url: "",
      code: "",
      uuid: "u-mcp",
      userSubscribe: false,
      metadata: { name: ["MCP 脚本"], version: ["1.0.0"] },
      source: "external_access",
      externalAccess: { operationId: "op-1", contentHash: "abc123" },
      ...overrides,
    };
  }

  it("view.externalAccess 携带内容哈希，供页面渲染横幅（不含客户端名）", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u-mcp");
    const info = mcpScriptInfo();
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([false, info, {}]);
    (getTempCode as Mock).mockResolvedValue("// code");
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "MCP 脚本", metadata: info.metadata, status: 2 } as unknown as Script,
    });

    const result = await renderReady();
    const state = result.current.state;
    if (state.status !== "ready") throw new Error("not ready");
    expect(state.view.externalAccess).toEqual({ operationId: "op-1", contentHash: "abc123" });
  });

  it("install() 对 MCP 来源调用 externalAccessClient.decideOperation(approved:true)，从不调用 scriptClient.install", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u-mcp");
    const info = mcpScriptInfo();
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([false, info, {}]);
    (getTempCode as Mock).mockResolvedValue("// code");
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "MCP 脚本", metadata: info.metadata, status: 2 } as unknown as Script,
    });
    (externalAccessClient.decideOperation as Mock).mockResolvedValue({ operationId: "op-1", status: "approved" });

    const result = await renderReady();

    await act(async () => result.current.install({ closeAfterInstall: false }));
    expect(externalAccessClient.decideOperation).toHaveBeenCalledWith({
      operationId: "op-1",
      approved: true,
      enable: false,
      rememberSession: false,
    });
    expect(scriptClient.install as Mock).not.toHaveBeenCalled();
  });

  it("install() 对 MCP 来源在用户显式启用后传 enable:true", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u-mcp");
    const info = mcpScriptInfo();
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([false, info, {}]);
    (getTempCode as Mock).mockResolvedValue("// code");
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "MCP 脚本", metadata: info.metadata, status: 2 } as unknown as Script,
    });
    (externalAccessClient.decideOperation as Mock).mockResolvedValue({ operationId: "op-1", status: "approved" });

    const result = await renderReady();

    act(() => result.current.setEnabled(true));
    await act(async () => result.current.install({ closeAfterInstall: false }));
    expect(externalAccessClient.decideOperation).toHaveBeenCalledWith({
      operationId: "op-1",
      approved: true,
      enable: true,
      rememberSession: false,
    });
  });

  it("install({ rememberSession: true }) 传递「本会话允许」标志", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u-mcp");
    const info = mcpScriptInfo();
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([false, info, {}]);
    (getTempCode as Mock).mockResolvedValue("// code");
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "MCP 脚本", metadata: info.metadata, status: 2 } as unknown as Script,
    });
    (externalAccessClient.decideOperation as Mock).mockResolvedValue({ operationId: "op-1", status: "approved" });

    const result = await renderReady();

    await act(async () => result.current.install({ closeAfterInstall: false, rememberSession: true }));
    expect(externalAccessClient.decideOperation).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: "op-1", approved: true, rememberSession: true })
    );
  });

  it("拒绝外部接入同样置忙态,连点只发一次决定", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u-mcp");
    const info = mcpScriptInfo();
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([false, info, {}]);
    (getTempCode as Mock).mockResolvedValue("// code");
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "MCP 脚本", metadata: info.metadata, status: 2 } as unknown as Script,
    });
    vi.spyOn(window, "close").mockImplementation(() => {});
    (externalAccessClient.decideOperation as Mock).mockImplementation(() => new Promise<void>(() => {}));

    const result = await renderReady();

    await act(async () => {
      void result.current.rejectExternalAccess();
    });
    expect(result.current.outcome.phase).toBe("installing");

    await act(async () => {
      void result.current.rejectExternalAccess();
    });
    expect(externalAccessClient.decideOperation as Mock).toHaveBeenCalledTimes(1);
  });

  it("rejectExternalAccess() 调用 externalAccessClient.decideOperation(approved:false)", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u-mcp");
    const info = mcpScriptInfo();
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([false, info, {}]);
    (getTempCode as Mock).mockResolvedValue("// code");
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "MCP 脚本", metadata: info.metadata, status: 2 } as unknown as Script,
    });
    (externalAccessClient.decideOperation as Mock).mockResolvedValue({ operationId: "op-1", status: "rejected" });

    const result = await renderReady();

    await act(async () => result.current.rejectExternalAccess());
    expect(externalAccessClient.decideOperation).toHaveBeenCalledWith({ operationId: "op-1", approved: false });
  });

  it("外部接入批准后保留常驻成功条,不自动关闭页面(用户可能是被动被唤起)", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u-mcp");
    const info = mcpScriptInfo();
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([false, info, {}]);
    (getTempCode as Mock).mockResolvedValue("// code");
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "MCP 脚本", metadata: info.metadata, status: 2 } as unknown as Script,
    });
    (externalAccessClient.decideOperation as Mock).mockResolvedValue({ operationId: "op-1", status: "approved" });
    const closeSpy = vi.spyOn(window, "close").mockImplementation(() => {});

    const result = await renderReady();

    await act(async () => result.current.install());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    const outcome = result.current.outcome;
    if (outcome.phase !== "installed") throw new Error("not installed");
    expect(outcome.result.closing).toBe(false);
    expect(outcome.result.name).toBe("MCP 脚本");
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it("外部接入批准失败后,重试不应再次提交已经结束的操作", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u-mcp");
    const info = mcpScriptInfo();
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([false, info, {}]);
    (getTempCode as Mock).mockResolvedValue("// code");
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "MCP 脚本", metadata: info.metadata, status: 2 } as unknown as Script,
    });
    (externalAccessClient.decideOperation as Mock).mockRejectedValue(new Error("操作已过期"));

    const result = await renderReady();
    await act(async () => result.current.install({ closeAfterInstall: false }));
    expect(result.current.outcome).toMatchObject({ phase: "failed", message: "操作已过期" });

    await act(async () => result.current.retryInstall());
    expect(externalAccessClient.decideOperation).toHaveBeenCalledOnce();
  });

  it("非 MCP 来源的安装不受影响：install() 仍调用 scriptClient.install，不调用 externalAccessClient", async () => {
    window.history.replaceState({}, "", "/install.html?uuid=u1");
    const metadata = { name: ["普通脚本"], version: ["1.0.0"] };
    const info: ScriptInfo = {
      url: "https://e.com/x.user.js",
      code: "",
      uuid: "u1",
      userSubscribe: false,
      metadata,
      source: "user",
    };
    (scriptClient.getInstallInfo as Mock).mockResolvedValue([false, info, {}]);
    (getTempCode as Mock).mockResolvedValue("// code");
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "普通脚本", metadata, status: SCRIPT_STATUS_ENABLE, uuid: "u1" } as unknown as Script,
    });
    (scriptClient.install as Mock).mockResolvedValue(undefined);

    const result = await renderReady();

    await act(async () => result.current.install({ closeAfterInstall: false }));
    expect(scriptClient.install).toHaveBeenCalled();
    expect(externalAccessClient.decideOperation).not.toHaveBeenCalled();
  });
});

describe("useInstallData 提交中的忙态与防重入", () => {
  it.each([false, true])("开启监听期间挡住重复点击并处理安装被取代 (%s)", async (superseded) => {
    window.history.replaceState({}, "", "/install.html?file=fid1");
    const metadata = { name: ["本地脚本"], version: ["1.0.0"] };
    (loadHandle as Mock).mockResolvedValue({
      name: "x.user.js",
      getFile: async () => ({ text: async () => "// file code", name: "x.user.js" }),
    });
    (parseMetadata as Mock).mockReturnValue(metadata);
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { name: "本地脚本", metadata, status: SCRIPT_STATUS_ENABLE, uuid: "u9" } as unknown as Script,
    });
    let finishInstall!: () => void;
    vi.mocked(scriptClient.install).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishInstall = () =>
            resolve({ update: true, updatetime: undefined, ...(superseded && { installSuperseded: true }) });
        })
    );

    const result = await renderReady();

    await act(async () => {
      void result.current.toggleWatch();
    });
    expect(result.current.outcome.phase).toBe("installing");

    // 忙态期间再点：不能再发一次安装
    await act(async () => {
      void result.current.toggleWatch();
    });
    expect(scriptClient.install).toHaveBeenCalledTimes(1);

    await act(async () => finishInstall());
    expect(result.current.watching).toBe(!superseded);
    expect(result.current.watchStopReason).toBe(superseded ? "replaced" : undefined);
    expect(startFileTrack).toHaveBeenCalledTimes(superseded ? 0 : 1);
  });

  it("安装在飞行中时再次调用 install 不会重复提交", async () => {
    const result = await setupReady();
    let finishInstall!: () => void;
    (scriptClient.install as Mock).mockImplementation(
      () => new Promise<void>((resolve) => (finishInstall = resolve as () => void))
    );

    await act(async () => {
      void result.current.install({ closeAfterInstall: false });
    });
    await act(async () => {
      void result.current.install({ closeAfterInstall: false });
    });

    expect(scriptClient.install as Mock).toHaveBeenCalledTimes(1);
    await act(async () => finishInstall());
    expect(result.current.outcome.phase).toBe("installed");
  });
});

describe("关闭且不再检查更新", () => {
  afterEach(() => vi.restoreAllMocks());

  /** 从网页链接打开一个已安装脚本的更新页：页面自己的编号与已安装脚本的 uuid 不同 */
  const setupUpdateFromLink = async () => {
    window.history.replaceState({}, "", "/install.html?url=https://e.com/x.user.js");
    const metadata = { name: ["示例脚本"], version: ["2.0.0"] };
    (fetchScriptBody as Mock).mockResolvedValue("// code");
    (parseMetadata as Mock).mockReturnValue(metadata);
    (prepareScriptByCode as Mock).mockResolvedValue({
      script: { ...makeAction(metadata), uuid: "installed-uuid" },
      oldScript: { ...makeAction({ name: ["示例脚本"], version: ["1.0.0"] }), uuid: "installed-uuid" },
      oldScriptCode: "// old",
    });
    const closeSpy = vi.spyOn(window, "close").mockImplementation(() => {});
    vi.spyOn(window.history, "length", "get").mockReturnValue(1);
    const { result } = renderHook(() => useInstallData());
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
    return { result, closeSpy };
  };

  it("对已安装的那份脚本停止检查更新，保存完成后才离开页面", async () => {
    let saved: () => void = () => {};
    (scriptClient.setCheckUpdateUrl as Mock).mockReset().mockReturnValue(new Promise<void>((r) => (saved = r)));
    const { result, closeSpy } = await setupUpdateFromLink();

    await act(async () => void result.current.close({ noMoreUpdates: true }));
    expect(scriptClient.setCheckUpdateUrl).toHaveBeenCalledExactlyOnceWith("installed-uuid", false);
    await new Promise((r) => requestAnimationFrame(r));
    expect(closeSpy).not.toHaveBeenCalled();

    await act(async () => saved());
    await waitFor(() => expect(closeSpy).toHaveBeenCalledOnce());
  });

  it("保存失败时留在页面说明原因，重试成功后离开", async () => {
    (scriptClient.setCheckUpdateUrl as Mock)
      .mockReset()
      .mockRejectedValueOnce(new Error("存储不可用"))
      .mockResolvedValue(undefined);
    const { result, closeSpy } = await setupUpdateFromLink();

    await act(async () => void result.current.close({ noMoreUpdates: true }));
    await new Promise((r) => requestAnimationFrame(r));
    expect(closeSpy).not.toHaveBeenCalled();
    expect(result.current.closeError).toContain("存储不可用");
    // 失败的不是安装：安装按钮不能因此变成「重试安装」
    expect(result.current.outcome.phase).toBe("idle");

    await act(async () => void result.current.close({ noMoreUpdates: true }));
    await waitFor(() => expect(closeSpy).toHaveBeenCalledOnce());
  });

  it("普通关闭不改动检查更新设置", async () => {
    (scriptClient.setCheckUpdateUrl as Mock).mockReset();
    const { result, closeSpy } = await setupUpdateFromLink();

    await act(async () => result.current.close());
    await waitFor(() => expect(closeSpy).toHaveBeenCalledOnce());
    expect(scriptClient.setCheckUpdateUrl).not.toHaveBeenCalled();
  });
});
