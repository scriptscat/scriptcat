import { describe, expect, it, type Mock, vi } from "vitest";
import ExecScript from "../exec_script";
import type { ScriptLoadInfo } from "@App/app/service/service_worker/types";
import type { GMInfoEnv, ScriptFunc } from "../types";
import { compileScript, compileScriptCode } from "../utils";
import type { Message } from "@Packages/message/types";
import { encodeRValue } from "@App/pkg/utils/message_value";
import { uuidv4 } from "@App/pkg/utils/uuid";
import { getStorageName } from "@App/pkg/utils/utils";
import type { ScriptRunResource } from "@App/app/repo/scripts";
import GMApi from "./gm_api";
const nilFn: ScriptFunc = () => {};

const scriptRes = {
  id: 0,
  name: "test",
  metadata: {
    grant: ["none"],
    version: ["1.0.0"],
  },
  code: "console.log('test')",
  sourceCode: "sourceCode",
  value: {},
} as unknown as ScriptLoadInfo;

const envInfo: GMInfoEnv = {
  sandboxMode: "raw",
  userAgentData: {
    brands: [],
    mobile: false,
    platform: "",
  },
  isIncognito: false,
  userLanguage: "en-US",
};

const makeResource = (url: string, content: string, type: "require" | "require-css" | "resource") => ({
  url,
  content,
  base64: "",
  hash: { md5: "", sha1: "", sha256: "", sha384: "", sha512: "" },
  type,
  link: {},
  contentType: "text/plain",
  createtime: Date.now(),
});

describe("GM Resource API", () => {
  it("只从 resourceByType.resource 读取资源，并保留旧 payload fallback", async () => {
    const name = "shared-name";
    const script = {
      ...scriptRes,
      uuid: "gm-resource-category-test",
      value: {},
      resource: { [name]: makeResource("https://example.com/lib.js", "require content", "require") },
      resourceByType: {
        require: { [name]: makeResource("https://example.com/lib.js", "require content", "require") },
        "require-css": {},
        resource: { [name]: makeResource("https://example.com/data.txt", "declared resource", "resource") },
      },
    } as unknown as ScriptRunResource;
    const api = new GMApi("test", {} as Message, {} as Message, script);

    expect(api.GM_getResourceText(name)).toBe("declared resource");
    expect(api.GM_getResourceURL(name)).toContain("ZGVjbGFyZWQgcmVzb3VyY2U=");
    expect(await api["GM.getResourceText"](name)).toBe("declared resource");
    expect(await api["GM.getResourceUrl"](name)).toContain("ZGVjbGFyZWQgcmVzb3VyY2U=");

    const legacyScript = {
      ...script,
      resourceByType: undefined,
      resource: { [name]: makeResource("https://example.com/data.txt", "legacy resource", "resource") },
    } as unknown as ScriptRunResource;
    const legacyApi = new GMApi("test", {} as Message, {} as Message, legacyScript);

    expect(legacyApi.GM_getResourceText(name)).toBe("legacy resource");
  });
});

describe.concurrent("@grant GM", () => {
  it.concurrent("GM_", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = [
      "GM_getValue",
      "GM_getTab",
      "GM_getTabs",
      "GM_saveTab",
      "GM_cookie",
      "GM_addElement",
      "GM_openInTab",
      "GM_log",
      "GM_notification",
    ];
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    script.code = `return {
      GM_getValue: this.GM_getValue,
      GM_getTab: this.GM_getTab,
      GM_getTabs: this.GM_getTabs,
      GM_saveTab: this.GM_saveTab,
      GM_cookie: this.GM_cookie,
      ["GM_cookie.list"]: this.GM_cookie.list,
      ["GM_addElement"]: this.GM_addElement,
      ["GM.addElement"]: this.GM.addElement,
      ["GM_openInTab"]: this.GM_openInTab,
      ["GM.openInTab"]: this.GM.openInTab,
      ["GM_log"]: this.GM_log,
      ["GM.log"]: this.GM.log,
      ["GM_notification"]: this.GM_notification,
      ["GM.notification"]: this.GM.notification,
      ["GM_xmlhttpRequest"]: this.GM_xmlhttpRequest || function nil(){},
      ["GM.xmlhttpRequest"]: this.GM.xmlhttpRequest || function nil(){},
    }`;
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    // getValue
    expect(ret.GM_getValue?.name).toEqual("bound GM_getValue");
    // getTab / getTabs / saveTab
    expect(ret.GM_getTab?.name).toEqual("bound GM_getTab");
    expect(ret.GM_getTabs?.name).toEqual("bound GM_getTabs");
    expect(ret.GM_saveTab?.name).toEqual("bound GM_saveTab");
    // cookie
    expect(ret.GM_cookie?.name).toEqual("bound GM_cookie");
    expect(ret["GM_cookie.list"]?.name).toEqual("bound GM_cookie.list");
    // GM_与GM.应该都在
    expect(ret["GM_addElement"]?.name).toEqual("bound GM_addElement");
    expect(ret["GM.addElement"]?.name).toEqual("bound GM.addElement");
    expect(ret["GM_openInTab"]?.name).toEqual("bound GM_openInTab");
    expect(ret["GM.openInTab"]?.name).toEqual("bound GM.openInTab");
    expect(ret["GM_log"]?.name).toEqual("bound GM_log");
    expect(ret["GM.log"]?.name).toEqual("bound GM.log");
    expect(ret["GM_notification"]?.name).toEqual("bound GM_notification");
    expect(ret["GM.notification"]?.name).toEqual("bound GM.notification");
    // 没有grant应返回 nil
    expect(ret["GM_xmlhttpRequest"]?.name).toEqual("nil");
    expect(ret["GM.xmlhttpRequest"]?.name).toEqual("nil");
  });

  it.concurrent("GM.*", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = [
      "GM.getValue",
      "GM.getTab",
      "GM.getTabs",
      "GM.saveTab",
      "GM.cookie",
      "GM.addElement",
      "GM.openInTab",
      "GM.log",
      "GM.notification",
    ];
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    script.code = `return {
      ["GM.getValue"]: GM.getValue,
      ["GM.getTab"]: GM.getTab,
      ["GM.getTabs"]: GM.getTabs,
      ["GM.saveTab"]: GM.saveTab,
      ["GM.cookie"]: this.GM.cookie,
      ["GM_addElement"]: this.GM_addElement,
      ["GM.addElement"]: this.GM.addElement,
      ["GM_openInTab"]: this.GM_openInTab,
      ["GM.openInTab"]: this.GM.openInTab,
      ["GM_log"]: this.GM_log,
      ["GM.log"]: this.GM.log,
      ["GM_notification"]: this.GM_notification,
      ["GM.notification"]: this.GM.notification,
      ["GM_xmlhttpRequest"]: this.GM_xmlhttpRequest || function nil(){},
      ["GM.xmlhttpRequest"]: this.GM.xmlhttpRequest || function nil(){},
    }`;
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    // getValue
    expect(ret["GM.getValue"]?.name).toEqual("bound GM.getValue");
    // getTab / getTabs / saveTab
    expect(ret["GM.getTab"]?.name).toEqual("bound GM.getTab");
    expect(ret["GM.getTabs"]?.name).toEqual("bound GM.getTabs");
    expect(ret["GM.saveTab"]?.name).toEqual("bound GM.saveTab");
    // cookie
    expect(ret["GM.cookie"]?.name).toEqual("bound GM.cookie");
    expect(ret["GM.cookie"]?.list?.name).toEqual("bound GM.cookie.list");
    // GM_与GM.应该都在
    expect(ret["GM_addElement"]?.name).toEqual("bound GM_addElement");
    expect(ret["GM.addElement"]?.name).toEqual("bound GM.addElement");
    expect(ret["GM_openInTab"]?.name).toEqual("bound GM_openInTab");
    expect(ret["GM.openInTab"]?.name).toEqual("bound GM.openInTab");
    expect(ret["GM_log"]?.name).toEqual("bound GM_log");
    expect(ret["GM.log"]?.name).toEqual("bound GM.log");
    expect(ret["GM_notification"]?.name).toEqual("bound GM_notification");
    expect(ret["GM.notification"]?.name).toEqual("bound GM.notification");
    // 没有grant应返回 nil
    expect(ret["GM_xmlhttpRequest"]?.name).toEqual("nil");
    expect(ret["GM.xmlhttpRequest"]?.name).toEqual("nil");
  });
});

describe.concurrent("window.*", () => {
  it.concurrent("window.close", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["window.close"];
    script.code = `return window.close;`;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    expect(ret).toEqual(expect.any(Function));
  });
});

describe.concurrent("GM Api", () => {
  // 异步 GM.* 取值会先发出 internalApiWaitForFreshValueState，等 valueUpdate 回推最新
  // updatetime 后才读取本地缓存；这里模拟 service_worker 的该次回推
  const respondFreshValueState = (
    mockSendMessage: Mock<(...args: any[]) => any>,
    exec: ExecScript,
    script: ScriptLoadInfo
  ) => {
    const idx = mockSendMessage.mock.calls.findIndex((entry) => {
      return entry?.[0]?.data?.api === "internalApiWaitForFreshValueState";
    });
    expect(idx).toBeGreaterThanOrEqual(0);
    const actualCall = mockSendMessage.mock.calls[idx][0];
    const [id] = actualCall.data.params;
    expect(id).toBeTypeOf("string");
    expect(id.length).greaterThan(0);
    exec.valueUpdate({
      id,
      entries: [],
      uuid: script.uuid,
      storageName: getStorageName(script),
      sender: { runFlag: exec.sandboxContext!.runFlag, tabId: -2 },
      valueUpdated: false,
      updatetime: Date.now(),
    });
  };
  it.concurrent("GM_getValue", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.value = { test: "ok" };
    script.metadata.grant = ["GM_getValue"];
    script.code = `return GM_getValue("test");`;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    expect(ret).toEqual("ok");
  });
  it.concurrent("GM.getValue 应等待最新值同步后返回", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.value = { test: "ok" };
    script.metadata.grant = ["GM.getValue"];
    script.code = `return GM.getValue("test").then(v=>v+"!");`;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();
    respondFreshValueState(mockSendMessage, exec, script);
    const ret = await retPromise;
    expect(ret).toEqual("ok!");
  });

  it.concurrent("GM.getValue 遇到更新的 updatetime 时应等待对应 valueUpdate 才读取", async () => {
    const script = Object.assign({ uuid: uuidv4() }, scriptRes) as ScriptLoadInfo;
    script.value = { k: "old" };
    script.metadata.grant = ["GM.getValue"];
    script.code = `return GM.getValue("k").then(v1=>GM.getValue("k").then(v2=>[v1, v2]));`;
    const t0 = Date.now();
    const t1 = t0 + 1000;
    const internalCalls: any[] = [];
    const mockSendMessage = vi.fn().mockImplementation((msg: any) => {
      if (msg?.data?.api === "internalApiWaitForFreshValueState") {
        internalCalls.push(msg);
        // 第一次返回当前 updatetime t0；第二次返回更新的 t1，模拟其他环境已写入新值
        return Promise.resolve({ code: 0, data: internalCalls.length === 1 ? t0 : t1 });
      }
      return Promise.resolve({ code: 0 });
    });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();
    // 第一次读取：以 id 对应的 valueUpdate 回推 t0
    expect(internalCalls.length).toBe(1);
    exec.valueUpdate({
      id: internalCalls[0].data.params[0],
      entries: [],
      uuid: script.uuid,
      storageName: getStorageName(script),
      sender: { runFlag: exec.sandboxContext!.runFlag, tabId: -2 },
      valueUpdated: false,
      updatetime: t0,
    });
    await vi.waitFor(() => expect(internalCalls.length).toBe(2));
    // 第二次读取：service_worker 返回 t1 > t0，在 valueUpdate 到达前不得完成
    let settled = false;
    retPromise.then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    // t1 的 valueUpdate 到达后放行，且读取到同步后的新值
    exec.valueUpdate({
      id: "",
      entries: [["k", encodeRValue("new"), encodeRValue("old")]],
      uuid: script.uuid,
      storageName: getStorageName(script),
      sender: { runFlag: "user", tabId: -2 },
      valueUpdated: true,
      updatetime: t1,
    });
    const ret = await retPromise;
    expect(ret).toEqual(["old", "new"]);
  });

  it.concurrent("GM.getValue 在 message 无效时直接返回本地缓存", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.value = { test: "ok" };
    script.metadata.grant = ["GM.getValue"];
    script.code = `return GM.getValue("test").then(v=>v+"!");`;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    expect(ret).toEqual("ok!");
  });

  it("收到较旧的 valueUpdate 时不应回滚本地缓存", () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.value = { key: "initial" };
    script.metadata.grant = ["GM.getValue"];
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });

    exec.valueUpdate({
      id: "",
      entries: [["key", encodeRValue("new"), encodeRValue("initial")]],
      uuid: script.uuid,
      storageName: getStorageName(script),
      sender: { runFlag: "other-run-flag", tabId: 7 },
      valueUpdated: true,
      updatetime: 200,
    });
    exec.valueUpdate({
      id: "",
      entries: [["key", encodeRValue("old"), encodeRValue("new")]],
      uuid: script.uuid,
      storageName: getStorageName(script),
      sender: { runFlag: "other-run-flag", tabId: 7 },
      valueUpdated: true,
      updatetime: 100,
    });

    expect(script.value.key).toBe("new");
  });

  it("较新的 valueUpdate 即使缺少初始 id 也应放行读取", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.value = { key: "old" };
    script.metadata.grant = ["GM.getValue"];
    script.code = `return GM.getValue("key");`;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0, data: 200 });
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: { sendMessage: mockSendMessage } as unknown as Message,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();
    await vi.waitFor(() => expect(mockSendMessage).toHaveBeenCalled());

    exec.valueUpdate({
      id: "",
      entries: [["key", encodeRValue("new"), encodeRValue("old")]],
      uuid: script.uuid,
      storageName: getStorageName(script),
      sender: { runFlag: "other-run-flag", tabId: 7 },
      valueUpdated: true,
      updatetime: 200,
    });

    const ret = await Promise.race([retPromise, new Promise((resolve) => setTimeout(() => resolve("timeout"), 50))]);
    expect(ret).toBe("new");
  });

  it("context invalidated 时不应让异步读取永久等待", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.value = { key: "old" };
    script.metadata.grant = ["GM.getValue"];
    script.code = `return GM.getValue("key");`;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0, data: 200 });
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: { sendMessage: mockSendMessage } as unknown as Message,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec().then(() => "settled");
    await vi.waitFor(() => expect(mockSendMessage).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    exec.sandboxContext!.setInvalidContext();

    const ret = await Promise.race([retPromise, new Promise((resolve) => setTimeout(() => resolve("timeout"), 50))]);
    expect(ret).toBe("settled");
  });

  it.concurrent("GM_listValues", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.value = { test1: "23", test2: "45", test3: "67" };
    script.metadata.grant = ["GM_listValues"];
    script.code = `return GM_listValues().join("-");`;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    expect(ret).toEqual("test1-test2-test3");
  });

  it.concurrent("GM_listValues No Sort", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.value = {};
    script.value.test5 = "30";
    script.value.test2 = "70";
    script.value.test3 = "75";
    script.value.test1 = "40";
    script.metadata.grant = ["GM_listValues"];
    script.code = `return GM_listValues().join("-");`;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    expect(ret).toEqual("test5-test2-test3-test1"); // TM也没有sort
  });

  it.concurrent("GM.listValues 应等待最新值同步后返回", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.value = { test1: "23", test2: "45", test3: "67" };
    script.metadata.grant = ["GM.listValues"];
    script.code = `return GM.listValues().then(v=>v.join("-"));`;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();
    respondFreshValueState(mockSendMessage, exec, script);
    const ret = await retPromise;
    expect(ret).toEqual("test1-test2-test3");
  });

  it.concurrent("GM.listValues No Sort", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.value = {};
    script.value.test5 = "30";
    script.value.test2 = "70";
    script.value.test3 = "75";
    script.value.test1 = "40";
    script.metadata.grant = ["GM.listValues"];
    script.code = `return GM.listValues().then(v=>v.join("-"));`;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();
    respondFreshValueState(mockSendMessage, exec, script);
    const ret = await retPromise;
    expect(ret).toEqual("test5-test2-test3-test1"); // TM也没有sort
  });

  it.concurrent("GM_getValues", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.value = { test1: "23", test2: 45, test3: "67" };
    script.metadata.grant = ["GM_getValues"];
    script.code = `return GM_getValues(["test2", "test3", "test1"]);`;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    expect(ret.test1).toEqual("23");
    expect(ret.test2).toEqual(45);
    expect(ret.test3).toEqual("67");
    // object default
    script.code = `return GM_getValues({test4: "default",test2:123});`;
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret2 = await exec.exec();
    expect(ret2.test1).toBeUndefined();
    expect(ret2.test2).toEqual(45);
    expect(ret2.test4).toEqual("default");
  });

  it.concurrent("GM.getValues 应等待最新值同步后返回", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.value = { test1: "23", test2: 45, test3: "67" };
    script.metadata.grant = ["GM.getValues"];
    script.code = `return GM.getValues(["test2", "test3", "test1"]).then(v=>v);`;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();
    respondFreshValueState(mockSendMessage, exec, script);
    const ret = await retPromise;
    expect(ret.test1).toEqual("23");
    expect(ret.test2).toEqual(45);
    expect(ret.test3).toEqual("67");
  });
});

describe.concurrent("early-script", () => {
  it.concurrent("没有 @run-at document-start 会报错", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata = {};
    script.metadata["early-start"] = [""];
    script.metadata["grant"] = ["CAT_scriptLoaded"];
    script.code = `return CAT_scriptLoaded().then(()=>123);`;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    // 抛出错误
    await expect(exec.exec()).rejects.toThrowError();
  });
  it.concurrent("成功", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata = {};
    script.metadata["early-start"] = [""];
    script.metadata["run-at"] = ["document-start"];
    script.metadata["grant"] = ["CAT_scriptLoaded"];
    script.code = `return CAT_scriptLoaded().then(()=>123);`;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = exec.exec();
    // 触发envInfo
    exec.updateEarlyScriptGMInfo(envInfo);
    expect(await ret).toEqual(123);
  });
});

describe.concurrent("GM_menu", () => {
  it.concurrent("注册菜单", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_registerMenuCommand"];
    script.code = `return new Promise(resolve=>{
      GM_registerMenuCommand("test", ()=>resolve(123));
    })`;
    const mockSendMessage = vi.fn().mockResolvedValueOnce({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();

    // 验证 sendMessage 是否被调用
    expect(mockSendMessage).toHaveBeenCalled();
    expect(mockSendMessage).toHaveBeenCalledTimes(1);

    // 获取实际调用的参数
    const actualCall = mockSendMessage.mock.calls[0][0];
    const actualMenuKey = actualCall.data.params[0];

    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_registerMenuCommand",
          params: [
            actualMenuKey,
            "test",
            {
              autoClose: true,
              mIndividualKey: 0,
              mSeparator: false,
              nested: true,
            },
          ],
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );
    // 模拟点击菜单
    exec.emitEvent("menuClick", actualMenuKey, "");
    expect(await retPromise).toEqual(123);
  });

  it.concurrent("菜单回调应收到 MouseEvent（TM 4.14+），输入型菜单仍收到输入值 (#1443)", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_registerMenuCommand"];
    script.code = `return new Promise(resolve=>{
      GM_registerMenuCommand("plain", (arg)=>resolve({
        isEvent: arg instanceof MouseEvent,
        type: arg && arg.type,
        ctrlKey: arg && arg.ctrlKey,
      }));
    })`;
    const mockSendMessage = vi.fn().mockResolvedValueOnce({ code: 0 });
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: { sendMessage: mockSendMessage } as unknown as Message,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();
    const menuKey = mockSendMessage.mock.calls[0][0].data.params[0];

    exec.emitEvent("menuClick", menuKey, { event: { type: "click", ctrlKey: true, button: 0 } });

    expect(await retPromise).toEqual({ isEvent: true, type: "click", ctrlKey: true });
  });

  it.concurrent("键盘 accessKey 触发的菜单回调应收到 KeyboardEvent (#1443)", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_registerMenuCommand"];
    script.code = `return new Promise(resolve=>{
      GM_registerMenuCommand("plain", (arg)=>resolve({ isKeyboard: arg instanceof KeyboardEvent, key: arg.key }), "k");
    })`;
    const mockSendMessage = vi.fn().mockResolvedValueOnce({ code: 0 });
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: { sendMessage: mockSendMessage } as unknown as Message,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();
    const menuKey = mockSendMessage.mock.calls[0][0].data.params[0];

    exec.emitEvent("menuClick", menuKey, { event: { type: "keypress", key: "k" } });

    expect(await retPromise).toEqual({ isKeyboard: true, key: "k" });
  });

  it.concurrent("输入型菜单回调收到 inputValue 而不是事件", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["CAT_registerMenuInput"];
    script.code = `return new Promise(resolve=>{
      CAT_registerMenuInput("in", (v)=>resolve(v), { inputType: "text" });
    })`;
    const mockSendMessage = vi.fn().mockResolvedValueOnce({ code: 0 });
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: { sendMessage: mockSendMessage } as unknown as Message,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();
    const menuKey = mockSendMessage.mock.calls[0][0].data.params[0];

    exec.emitEvent("menuClick", menuKey, { inputValue: "hello", event: { type: "click" } });

    expect(await retPromise).toBe("hello");
  });

  it.concurrent("输入型菜单未带 inputValue 且附带键盘事件时，回调仍收到 undefined 而不是事件", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["CAT_registerMenuInput"];
    script.code = `return new Promise(resolve=>{
      CAT_registerMenuInput("in", (v)=>resolve({ isEvent: v instanceof Event, value: v }), {
        inputType: "text",
        accessKey: "k",
      });
    })`;
    const mockSendMessage = vi.fn().mockResolvedValueOnce({ code: 0 });
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: { sendMessage: mockSendMessage } as unknown as Message,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();
    const menuKey = mockSendMessage.mock.calls[0][0].data.params[0];

    exec.emitEvent("menuClick", menuKey, { inputValue: undefined, event: { type: "keypress", key: "k" } });

    expect(await retPromise).toEqual({ isEvent: false, value: undefined });
  });

  it.concurrent("无事件快照（如浏览器右键菜单触发）时，普通菜单回调收到兜底 click MouseEvent", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_registerMenuCommand"];
    script.code = `return new Promise(resolve=>{
      const results = [];
      GM_registerMenuCommand("plain", (arg)=>{
        results.push({ isMouse: arg instanceof MouseEvent, type: arg && arg.type });
        if (results.length === 2) resolve(results);
      });
    })`;
    const mockSendMessage = vi.fn().mockResolvedValueOnce({ code: 0 });
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: { sendMessage: mockSendMessage } as unknown as Message,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();
    const menuKey = mockSendMessage.mock.calls[0][0].data.params[0];

    exec.emitEvent("menuClick", menuKey, { inputValue: undefined, event: undefined });
    exec.emitEvent("menuClick", menuKey, undefined);

    expect(await retPromise).toEqual([
      { isMouse: true, type: "click" },
      { isMouse: true, type: "click" },
    ]);
  });

  it.concurrent("取消注册菜单", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_registerMenuCommand", "GM_unregisterMenuCommand"];
    script.code = `
    let key = GM_registerMenuCommand("test", ()=>key="test");
    GM_unregisterMenuCommand(key);
    return key;
  `;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "content",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = exec.exec();
    // 验证 sendMessage 是否被调用
    expect(mockSendMessage).toHaveBeenCalled();
    expect(mockSendMessage).toHaveBeenCalledTimes(2);

    expect(await ret).toEqual(1);
  });

  it.concurrent("同id菜单，执行最后一个", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_registerMenuCommand"];
    script.code = `return new Promise(resolve=>{
      GM_registerMenuCommand("duplicate-menu-id", ()=>resolve(123),{id: "abc"});
      GM_registerMenuCommand("duplicate-menu-id", ()=>resolve(456),{id: "abc"});
    })`;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();

    // 验证 sendMessage 是否被调用
    expect(mockSendMessage).toHaveBeenCalled();
    expect(mockSendMessage).toHaveBeenCalledTimes(2);

    // 获取实际调用的参数
    const actualCall = mockSendMessage.mock.calls[0][0];
    const actualMenuKey = actualCall.data.params[0];

    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_registerMenuCommand",
          params: [
            actualMenuKey,
            "duplicate-menu-id",
            {
              autoClose: true,
              id: undefined,
              individual: undefined,
              mIndividualKey: 0,
              mSeparator: false,
              nested: true,
            },
          ],
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );
    // 模拟点击菜单
    exec.emitEvent("menuClick", actualMenuKey, "");
    expect(await retPromise).toEqual(456);
  });

  it.concurrent("id生成逻辑", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_registerMenuCommand"];
    script.code = `
    // 自定义id
    let obj1 = { id: "abc" };
    let id1 = GM_registerMenuCommand("test1", ()=>"test1",obj1);
    let id2 = GM_registerMenuCommand("test2", ()=>"test2",obj1);
    // 顺序生成的id
    let id3 = GM_registerMenuCommand("test3", ()=>"test3");
    let id4 = GM_registerMenuCommand("test4", ()=>"test4");
    // 不能覆盖顺序
    let id5 = GM_registerMenuCommand("test5", ()=>"test5",{id: "3"});
    let id6 = GM_registerMenuCommand("test6", ()=>"test6",{id: 3});
    let id7 = GM_registerMenuCommand("test7", ()=>"test7");
    // 同名菜单-不同的id
    let id8 = GM_registerMenuCommand("test7", ()=>"test7");
    return { id1, id2, id3, id4, id5, id6, id7, id8 };
    `;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "content",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    expect(ret).toEqual({ id1: "abc", id2: "abc", id3: 1, id4: 2, id5: "3", id6: 3, id7: 3, id8: 4 });
  });
});

describe.concurrent("GM_value", () => {
  it.concurrent("GM_setValue", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_getValue", "GM_setValue"];
    script.code = `
    GM_setValue("a", 123);
    let ret1 = GM_getValue("a", 456);
    // 设置再删除
    GM_setValue("a", undefined);
    let ret2 = GM_getValue("a", 456);
    // 设置错误的对象
    GM_setValue("proxy-key", new Proxy({}, {}));
    let ret3 = GM_getValue("proxy-key");
    GM_setValue("window",window);
    let ret4 = GM_getValue("window");
    return {ret1, ret2, ret3, ret4};
    `;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();

    expect(mockSendMessage).toHaveBeenCalled();
    expect(mockSendMessage).toHaveBeenCalledTimes(4);

    // 第一次调用：设置值为 123
    expect(mockSendMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_setValue",
          params: [expect.any(String), "a", 123],
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );

    // 第二次调用：删除值（设置为 undefined）
    expect(mockSendMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_setValue",
          params: [expect.any(String), "a"],
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );

    // 第三次调用：设置值为 Proxy 对象（应失败）
    expect(mockSendMessage).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_setValue",
          params: [expect.any(String), "proxy-key", {}], // Proxy 会被转换为空对象
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );

    // 第四次调用：设置值为 window 对象（应失败）
    expect(mockSendMessage).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_setValue",
          params: [expect.any(String), "window"], // window 会被转换为空对象
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );

    expect(ret).toEqual({
      ret1: 123,
      ret2: 456,
      ret3: {},
      ret4: undefined,
    });
  });

  it.concurrent("value引用问题 #1141", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.value = {};
    script.metadata.grant = ["GM_getValue", "GM_setValue", "GM_getValues"];
    script.code = `
const value1 = {
    arr: [1],
    obj: {
        a: "1"
    },
    str: "123",
}
GM_setValue("abc", value1);

const allValues1 = GM_getValues();

allValues1.abc.arr.push(8);
allValues1.n1 = 5;
allValues1.n2 = {c: 8};
delete allValues1.abc.obj.a;
allValues1.abc.str = "0";

const value2 = GM_getValue("abc");

value2.arr.push(2);
value2.obj.b = 2;
value2.str = "456";

value1.arr.push(3);
value1.obj.b = 3;
value1.str = "789";

const value3 = GM_getValue("abc");

const values1 = GM_getValues(["abc", "n3"]);

const values2 = GM_getValues({"abc":{}, "n4":{}, "n5":"hi"});

values2.abc.arr.push(2);
values2.abc.obj.b = 2;
values2.abc.str = "456";

const allValues2 = GM_getValues();


const value4 = GM_getValue("abc");
const value5 = GM_getValue("abc");
value5.arr[0] = 9;
GM_setValue("abc", value5);

const value6 = GM_getValue("abc");
    
return { value1, value2, value3, values1,values2, allValues1, allValues2, value4, value5, value6 };
    `;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "content",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();

    expect(mockSendMessage).toHaveBeenCalled();
    expect(mockSendMessage).toHaveBeenCalledTimes(2);

    expect(ret).toEqual({
      value1: {
        arr: [1, 3],
        obj: {
          a: "1",
          b: 3,
        },
        str: "789",
      },
      value2: {
        arr: [1, 2],
        obj: {
          a: "1",
          b: 2,
        },
        str: "456",
      },
      value3: {
        arr: [1],
        obj: {
          a: "1",
        },
        str: "123",
      },
      values1: {
        abc: {
          arr: [1],
          obj: {
            a: "1",
          },
          str: "123",
        },
      },
      values2: {
        abc: {
          arr: [1, 2],
          obj: {
            a: "1",
            b: 2,
          },
          str: "456",
        },
        n4: {},
        n5: "hi",
      },
      allValues1: {
        abc: {
          arr: [1, 8],
          obj: {},
          str: "0",
        },
        n1: 5,
        n2: { c: 8 },
      },
      allValues2: {
        abc: {
          arr: [1],
          obj: {
            a: "1",
          },
          str: "123",
        },
      },
      value4: {
        arr: [1],
        obj: {
          a: "1",
        },
        str: "123",
      },
      value5: {
        arr: [9],
        obj: {
          a: "1",
        },
        str: "123",
      },
      value6: {
        arr: [9],
        obj: {
          a: "1",
        },
        str: "123",
      },
    });
  });

  it.concurrent("GM_setValues", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_getValues", "GM_setValues"];
    script.code = `
    GM_setValues({"a":123,"b":456,"c":"789"});
    let ret1 = GM_getValues(["a","b","c"]);
    // 设置再删除
    GM_setValues({"a": undefined, "c": undefined});
    let ret2 = GM_getValues(["a","b","c"]);
    // 设置错误的对象
    GM_setValues({"proxy-key": new Proxy({}, {})});
    let ret3 = GM_getValues(["proxy-key"]);
    GM_setValues({"window": window});
    let ret4 = GM_getValues(["window"]);
    return {ret1, ret2, ret3, ret4};
    `;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();

    expect(mockSendMessage).toHaveBeenCalled();
    expect(mockSendMessage).toHaveBeenCalledTimes(4);

    const keyValuePairs1 = [
      ["a", encodeRValue(123)],
      ["b", encodeRValue(456)],
      ["c", encodeRValue("789")],
    ];

    // 第一次调用：设置值为 123
    expect(mockSendMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_setValues",
          params: [
            // event id
            expect.stringMatching(/^.+::\d+$/),
            // the object payload
            keyValuePairs1,
          ],
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );

    const keyValuePairs2 = [
      ["a", encodeRValue(undefined)],
      ["c", encodeRValue(undefined)],
    ];

    // 第二次调用：删除值（设置为 undefined）
    expect(mockSendMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_setValues",
          params: [
            // event id
            expect.stringMatching(/^.+::\d+$/),
            // the object payload
            keyValuePairs2,
          ],
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );

    // 第三次调用：设置值为 Proxy 对象（应失败）
    expect(mockSendMessage).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_setValues",
          params: [
            // event id
            expect.stringMatching(/^.+::\d+$/),
            // the object payload
            [["proxy-key", encodeRValue({})]],
          ],
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );

    // 第四次调用：设置值为 window 对象（应失败）
    expect(mockSendMessage).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_setValues",
          params: [
            // event id
            expect.stringMatching(/^.+::\d+$/),
            // the object payload
            [
              [
                "window",
                encodeRValue(undefined), // window 会被转换为 undefined
              ],
            ],
          ],
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );

    expect(ret).toEqual({
      ret1: { a: 123, b: 456, c: "789" },
      ret2: { b: 456 },
      ret3: { "proxy-key": {} },
      ret4: { window: undefined },
    });
  });

  it.concurrent("GM_deleteValue", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_getValues", "GM_setValues", "GM_deleteValue"];
    script.code = `
    GM_setValues({"a":123,"b":456,"c":"789"});
    let ret1 = GM_getValues(["a","b","c"]);
    // 设置再删除
    GM_deleteValue("b");
    let ret2 = GM_getValues(["a","b","c"]);
    return {ret1, ret2};
    `;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();

    expect(mockSendMessage).toHaveBeenCalled();
    expect(mockSendMessage).toHaveBeenCalledTimes(2);

    const keyValuePairs1 = [
      ["a", encodeRValue(123)],
      ["b", encodeRValue(456)],
      ["c", encodeRValue("789")],
    ];
    // 第一次调用：设置值为 123
    expect(mockSendMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_setValues",
          params: [
            // event id
            expect.stringMatching(/^.+::\d+$/),
            // the object payload
            keyValuePairs1,
          ],
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );

    // 第二次调用：删除值（设置为 undefined）
    expect(mockSendMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_setValue",
          params: [
            // event id
            expect.stringMatching(/^.+::\d+$/),
            // the string payload
            "b",
          ],
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );

    expect(ret).toEqual({ ret1: { a: 123, b: 456, c: "789" }, ret2: { a: 123, c: "789" } });
  });

  it.concurrent("GM_deleteValues", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_getValues", "GM_setValues", "GM_deleteValues"];
    script.code = `
    GM_setValues({"a":123,"b":456,"c":"789"});
    let ret1 = GM_getValues(["a","b","c"]);
    // 设置再删除
    GM_deleteValues(["a","c"]);
    let ret2 = GM_getValues(["a","b","c"]);
    return {ret1, ret2};
    `;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();

    expect(mockSendMessage).toHaveBeenCalled();
    expect(mockSendMessage).toHaveBeenCalledTimes(2);

    const keyValuePairs1 = [
      ["a", encodeRValue(123)],
      ["b", encodeRValue(456)],
      ["c", encodeRValue("789")],
    ];

    // 第一次调用：设置值为 123
    expect(mockSendMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_setValues",
          params: [
            // event id
            expect.stringMatching(/^.+::\d+$/),
            // the object payload
            keyValuePairs1,
          ],
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );

    const keyValuePairs2 = [
      ["a", encodeRValue(undefined)],
      ["c", encodeRValue(undefined)],
    ];

    // 第二次调用：删除值（设置为 undefined）
    expect(mockSendMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        action: "scripting/runtime/gmApi",
        data: {
          api: "GM_setValues",
          params: [
            // event id
            expect.stringMatching(/^.+::\d+$/),
            // the string payload
            keyValuePairs2,
          ],
          runFlag: expect.any(String),
          uuid: undefined,
        },
      })
    );

    expect(ret).toEqual({ ret1: { a: 123, b: 456, c: "789" }, ret2: { b: 456 } });
  });

  it.concurrent("GM_addValueChangeListener - remote: false", async () => {
    const script = Object.assign({ uuid: uuidv4() }, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_getValue", "GM_setValue", "GM_addValueChangeListener"];
    script.metadata.storageName = ["testStorage"];
    script.code = `
    return new Promise(resolve=>{
      GM_addValueChangeListener("param1", (name, oldValue, newValue, remote)=>{
        resolve({name, oldValue, newValue, remote});
      });
      GM_setValue("param1", 123);
    });
   `;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    // 模拟值变化
    exec.valueUpdate({
      id: "id-1",
      entries: [["param1", encodeRValue(123), encodeRValue(undefined)]],
      uuid: script.uuid,
      storageName: script.uuid,
      sender: { runFlag: exec.sandboxContext!.runFlag, tabId: -2 },
      valueUpdated: true,
      updatetime: Date.now(),
    });
    const ret = await retPromise;
    expect(ret).toEqual({ name: "param1", oldValue: undefined, newValue: 123, remote: false });
  });

  it.concurrent("GM_addValueChangeListener - remote: true", async () => {
    const script = Object.assign({ uuid: uuidv4() }, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_getValue", "GM_setValue", "GM_addValueChangeListener"];
    script.metadata.storageName = ["testStorage"];
    script.code = `
    return new Promise(resolve=>{
      GM_addValueChangeListener("param2", (name, oldValue, newValue, remote)=>{
        resolve({name, oldValue, newValue, remote});
      });
      GM_setValue("param2", 456);
    });
   `;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    // remote = true
    const retPromise = exec.exec();
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    // 模拟值变化
    exec.valueUpdate({
      id: "id-2",
      entries: [["param2", encodeRValue(456), encodeRValue(undefined)]],
      uuid: script.uuid,
      storageName: "testStorage",
      sender: { runFlag: "user", tabId: -2 },
      valueUpdated: true,
      updatetime: Date.now(),
    });
    const ret2 = await retPromise;
    expect(ret2).toEqual({ name: "param2", oldValue: undefined, newValue: 456, remote: true });
  });
  it.concurrent("异步GM.setValue，等待回调", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM.getValue", "GM.setValue"];
    script.code = `await GM.setValue("a", 123); return await GM.getValue("a");`;
    const mockSendMessage = vi.fn().mockResolvedValue({ code: 0 });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const retPromise = exec.exec();

    await Promise.resolve(); // 等待一轮微任务，让GM.setValue执行

    expect(mockSendMessage).toHaveBeenCalled();
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    // 获取调用参数
    const actualCall = mockSendMessage.mock.calls[0][0];
    const id = actualCall.data.params[0];

    expect(id).toBeTypeOf("string");
    expect(id.length).greaterThan(0);
    // 触发valueUpdate
    exec.valueUpdate({
      id: id,
      entries: [["a", encodeRValue(123), encodeRValue(undefined)]],
      uuid: script.uuid,
      storageName: script.uuid,
      sender: { runFlag: exec.sandboxContext!.runFlag, tabId: -2 },
      valueUpdated: true,
      updatetime: Date.now(),
    });

    const ret = await retPromise;
    expect(ret).toEqual(123);
  });
});

describe("@grant GM_download", () => {
  it("空 url 应触发 onerror 而不是发起下载（GM_download）", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_download"];
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    script.code = `return new Promise((resolve) => {
      let onloadCalled = false;
      GM_download({
        url: "",
        name: "empty-url-test.bin",
        onload: () => { onloadCalled = true; },
        onerror: (e) => resolve({ onloadCalled, error: e && e.error }),
      });
      setTimeout(() => resolve({ onloadCalled, error: "TIMEOUT" }), 100);
    })`;
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    expect(ret.onloadCalled).toEqual(false);
    expect(ret.error).toEqual("unknown");
  });

  it("空 url 应 reject（GM.download）", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM.download"];
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    script.code = `return GM.download({ url: "", name: "empty-url-test.bin" }).then(
      () => ({ resolved: true }),
      () => ({ resolved: false })
    )`;
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    expect(ret.resolved).toEqual(false);
  });
});

describe("@grant CAT.agent.conversation", () => {
  it("CAT.agent.conversation 应该在沙盒中可访问", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["CAT.agent.conversation", "GM_log"];
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    script.code = `return {
      CAT: typeof CAT,
      create: typeof CAT.agent.conversation.create,
      get: typeof CAT.agent.conversation.get,
    }`;
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    expect(ret.CAT).toEqual("object");
    expect(ret.create).toEqual("function");
    expect(ret.get).toEqual("function");
  });
});

describe("@grant CAT.agent.dom", () => {
  it("CAT.agent.dom 所有方法应该在沙盒中可访问", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["CAT.agent.dom"];
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    script.code = `return {
      CAT: typeof CAT,
      agent: typeof CAT.agent,
      dom: typeof CAT.agent.dom,
      listTabs: typeof CAT.agent.dom.listTabs,
      navigate: typeof CAT.agent.dom.navigate,
      readPage: typeof CAT.agent.dom.readPage,
      screenshot: typeof CAT.agent.dom.screenshot,
      click: typeof CAT.agent.dom.click,
      fill: typeof CAT.agent.dom.fill,
      scroll: typeof CAT.agent.dom.scroll,
      waitFor: typeof CAT.agent.dom.waitFor,
    }`;
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    expect(ret.CAT).toEqual("object");
    expect(ret.agent).toEqual("object");
    expect(ret.dom).toEqual("object");
    expect(ret.listTabs).toEqual("function");
    expect(ret.navigate).toEqual("function");
    expect(ret.readPage).toEqual("function");
    expect(ret.screenshot).toEqual("function");
    expect(ret.click).toEqual("function");
    expect(ret.fill).toEqual("function");
    expect(ret.scroll).toEqual("function");
    expect(ret.waitFor).toEqual("function");
  });

  it("CAT.agent.dom.readPage 应通过 sendMessage 发送正确参数", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.uuid = "test-uuid";
    script.metadata.grant = ["CAT.agent.dom"];
    const mockSendMessage = vi.fn().mockResolvedValue({ data: { title: "Test", url: "https://example.com" } });
    const mockMessage = {
      sendMessage: mockSendMessage,
    } as unknown as Message;
    const exec = new ExecScript(script, {
      envPrefix: "offscreen",
      message: mockMessage,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    script.code = `return CAT.agent.dom.readPage({ tabId: 1, mode: "summary", maxLength: 2000 });`;
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    expect(ret).toEqual({ title: "Test", url: "https://example.com" });
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "offscreen/runtime/gmApi",
        data: expect.objectContaining({
          api: "CAT_agentDom",
          params: [
            expect.objectContaining({
              action: "readPage",
              options: { tabId: 1, mode: "summary", maxLength: 2000 },
              scriptUuid: "test-uuid",
            }),
          ],
        }),
      })
    );
  });

  it("未 grant CAT.agent.dom 时方法不可用", async () => {
    const script = Object.assign({}, scriptRes) as ScriptLoadInfo;
    script.metadata.grant = ["GM_log"];
    const exec = new ExecScript(script, {
      envPrefix: "scripting",
      message: undefined as any,
      contentMsg: undefined as any,
      code: nilFn,
      envInfo,
    });
    script.code = `return { hasCat: typeof CAT !== "undefined" && CAT?.agent?.dom?.readPage !== undefined }`;
    exec.scriptFunc = compileScript(compileScriptCode(script));
    const ret = await exec.exec();
    expect(ret.hasCat).toEqual(false);
  });
});

describe("GM_cookie 参数类型校验", () => {
  it("应允许合法的 sameSite 字符串或省略，并原样发送", async () => {
    const mockSendMessage = vi.fn().mockResolvedValue({ data: undefined });
    const api = new GMApi(
      "test",
      { sendMessage: mockSendMessage } as unknown as Message,
      {} as Message,
      {
        ...scriptRes,
        uuid: "gm-cookie-samesite-valid",
      } as unknown as ScriptRunResource
    );

    await api["GM.cookie.set"]({
      url: "https://example.com/",
      name: "demo",
      value: "1",
      secure: true,
      sameSite: "no_restriction",
    });

    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          api: "GM_cookie",
          params: [
            "set",
            expect.objectContaining({
              url: "https://example.com/",
              name: "demo",
              value: "1",
              secure: true,
              sameSite: "no_restriction",
            }),
          ],
        }),
      })
    );

    mockSendMessage.mockClear();
    await api["GM.cookie.set"]({
      url: "https://example.com/",
      name: "demo-omitted",
      value: "1",
    });
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    expect(mockSendMessage.mock.calls[0][0].data.params[1]).not.toHaveProperty("sameSite");
  });

  it.each([123, true, {}, () => "lax"])("当 sameSite 为非字符串 (%o) 时应在 content 侧拦截", async (badSameSite) => {
    const mockSendMessage = vi.fn().mockResolvedValue({ data: undefined });
    const api = new GMApi(
      "test",
      { sendMessage: mockSendMessage } as unknown as Message,
      {} as Message,
      {
        ...scriptRes,
        uuid: "gm-cookie-samesite-invalid",
      } as unknown as ScriptRunResource
    );

    await expect(
      api["GM.cookie.set"]({
        url: "https://example.com/",
        name: "demo",
        value: "1",
        sameSite: badSameSite as unknown as GMTypes.Cookie["sameSite"],
      })
    ).rejects.toThrow("Invalid Argument Type");
    expect(mockSendMessage).not.toHaveBeenCalled();
  });
});
