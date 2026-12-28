import { readFileSync } from "fs";
import { resolve } from "path";
import { CONTEXT_PROVIDED_GRANTS, SUPPORTED_GRANTS } from "../src/pkg/utils/script_compat";
import { expect, installScript, test } from "./page-site";

/**
 * 网页改写全部内置对象，并在 Object.prototype 上为 inject.js 读写的每个属性名设访问器，随后脚本逐个调用 GM API。
 * inject.js 一次都不应碰到它们，结果也应与不改写时相同
 */

/** 逐项调用 GM API；键列出该项覆盖的函数，值是脚本里执行的代码，返回值须每次相同 */
const calls: [covers: string[], code: string][] = [
  [
    [
      "GM_setValue",
      "GM_setValues",
      "GM_getValue",
      "GM_getValues",
      "GM_listValues",
      "GM_deleteValue",
      "GM_deleteValues",
    ],
    `GM_setValue("a", { x: [1] }); GM_setValues({ b: [1], c: "s", d: 1 });
     GM_deleteValue("c"); GM_deleteValues(["d"]);
     return [GM_getValue("a"), GM_getValues(["a", "b"]), GM_getValues({ none: { y: 1 } }), GM_listValues().sort()];`,
  ],
  [
    [
      "GM.setValue",
      "GM.setValues",
      "GM.getValue",
      "GM.getValues",
      "GM.listValues",
      "GM.deleteValue",
      "GM.deleteValues",
    ],
    `await GM.setValue("e", { x: 1 }); await GM.setValues({ f: 1, g: 2 });
     await GM.deleteValue("f"); await GM.deleteValues(["g"]);
     return [await GM.getValue("e"), await GM.getValues(["e", "f"]), (await GM.listValues()).includes("g")];`,
  ],
  [
    ["GM_addValueChangeListener", "GM_removeValueChangeListener"],
    `return new Promise((ok) => {
       const id = GM_addValueChangeListener("l", (...args) => { GM_removeValueChangeListener(id); ok(args.slice(0, 4)); });
       GM_setValue("l", { x: 1 });
     });`,
  ],
  [
    ["GM.addValueChangeListener", "GM.removeValueChangeListener"],
    `return new Promise(async (ok) => {
       const id = await GM.addValueChangeListener("m", async (...args) => {
         await GM.removeValueChangeListener(id); ok(args.slice(0, 4));
       });
       GM_setValue("m", 1);
     });`,
  ],
  [
    ["GM_getResourceText", "GM_getResourceURL"],
    `return [GM_getResourceText("res"), GM_getResourceURL("res"), GM_getResourceURL("res", true).slice(0, 5)];`,
  ],
  [
    ["GM.getResourceText", "GM.getResourceURL", "GM.getResourceUrl"],
    `return [await GM.getResourceText("res"), await GM.getResourceURL("res"), await GM.getResourceUrl("res")];`,
  ],
  [
    ["GM_addStyle", "GM_addElement"],
    `const parent = GM_addElement("div", { id: "parent" });
     let clicked = 0;
     const child = GM_addElement(parent, "button", { textContent: "t", onclick: () => clicked++ });
     child.click();
     return [GM_addStyle("b{}").tagName, child.parentNode === parent, child.textContent, clicked];`,
  ],
  [
    ["GM.addStyle", "GM.addElement"],
    `return [(await GM.addStyle("b{}")).tagName, (await GM.addElement("i", { id: "async" })).id];`,
  ],
  [["GM_log", "GM.log"], `GM_log("text", "warn", { x: 1 }); await GM.log("text");`],
  [
    ["GM_registerMenuCommand", "GM_unregisterMenuCommand"],
    `const id = GM_registerMenuCommand("menu", () => {}, { accessKey: "m" }); GM_unregisterMenuCommand(id);`,
  ],
  [
    ["GM.registerMenuCommand", "GM.unregisterMenuCommand"],
    `await GM.unregisterMenuCommand(await GM.registerMenuCommand("menu", () => {}));`,
  ],
  [
    ["CAT_registerMenuInput", "CAT_unregisterMenuInput"],
    `CAT_unregisterMenuInput(CAT_registerMenuInput("input", () => {}, { inputType: "text" }));`,
  ],
  [
    ["GM_saveTab", "GM_getTab", "GM_getTabs"],
    `const tab = await new Promise((ok) => GM_getTab((value) => ok(value)));
     tab.x = { y: 1 }; GM_saveTab(tab);
     return [await new Promise((ok) => GM_getTab((value) => ok(value))),
       Object.values(await new Promise((ok) => GM_getTabs((value) => ok(value))))];`,
  ],
  [
    ["GM.saveTab", "GM.getTab", "GM.getTabs"],
    `await GM.saveTab({ z: 1 }); return [await GM.getTab(), Object.values(await GM.getTabs())];`,
  ],
  [
    ["GM_xmlhttpRequest"],
    `const events = [];
     const request = (details) => new Promise((ok) => GM_xmlhttpRequest({
       url: "/data", onloadstart: () => events.push("loadstart"), onprogress: () => {}, onreadystatechange: () => {},
       onload: ok, onerror: ok, onabort: ok, ontimeout: ok, ...details,
     }));
     const text = await request({});
     const json = await request({ method: "POST", data: "{}", headers: { A: "1" }, url: "/data.json", responseType: "json", context: { c: 1 } });
     const form = new FormData(); form.append("a", new Blob(["z"]), "name");
     const blob = await request({ method: "POST", data: form, responseType: "blob" });
     const xml = await request({ url: "/xml" });
     const params = await request({ method: "POST", data: new URLSearchParams("a=1"), responseType: "arraybuffer" });
     return [text.responseText, text.status, json.response, json.context, await blob.response.text(),
       xml.responseXML.documentElement.tagName, params.response.byteLength, events.length];`,
  ],
  [
    ["GM_xmlhttpRequest"],
    `const outcome = (details, stop) => new Promise((ok) => {
       const control = GM_xmlhttpRequest({
         onload: () => ok("load"), onerror: (e) => ok(["error", typeof e.error]), onabort: () => ok("abort"),
         ontimeout: () => ok("timeout"), ...details,
       });
       stop?.(control);
     });
     return [await outcome({ url: "http://127.0.0.1:1/" }), await outcome({ url: "/data?hold" }, (c) => setTimeout(c.abort, 300)),
       await outcome({ url: "/data?hold", timeout: 200 })];`,
  ],
  [
    ["GM.xmlHttpRequest"],
    `GM.xmlHttpRequest({ url: "/data?hold" }).abort();
     return [(await GM.xmlHttpRequest({ url: "/data", responseType: "arraybuffer" })).response.byteLength,
       await GM.xmlHttpRequest({ url: "http://127.0.0.1:1/" }).catch(() => "rejected")];`,
  ],
  [
    ["GM_xmlhttpRequest"],
    `const reader = await new Promise((ok) => GM_xmlhttpRequest({
       url: "/data", responseType: "stream", onloadstart: (r) => ok(r.response.getReader()),
     }));
     return (await reader.read()).value.length;`,
  ],
  [
    ["GM_cookie", "GM.cookie"],
    `const url = "http://denied.test/";
     return [await new Promise((ok) => GM_cookie("list", { url }, (_, error) => ok(typeof error))),
       await new Promise((ok) => GM_cookie.list({ url }, (_, error) => ok(typeof error))),
       await GM.cookie.list({ url }).catch(() => "rejected"), await GM.cookie("list", { url }).catch(() => "rejected")];`,
  ],
  [
    ["GM_setClipboard", "GM.setClipboard"],
    `await new Promise((ok) => GM_setClipboard("text", "text", ok)); await GM.setClipboard("text");`,
  ],
  [
    ["GM_notification", "GM_updateNotification", "GM_closeNotification"],
    `const id = await new Promise((ok) => GM_notification({ text: "t", title: "t", oncreate: ok, ondone() {} }));
     GM_updateNotification(id, { text: "u" }); GM_closeNotification(id);
     return typeof id;`,
  ],
  [
    ["GM.notification", "GM.updateNotification", "GM.closeNotification"],
    `const id = await new Promise((ok) => void GM.notification({ text: "t", title: "t", oncreate: ok }));
     await GM.updateNotification(id, { text: "u" }); await GM.closeNotification(id);`,
  ],
  [
    ["GM_openInTab", "GM_closeInTab"],
    `const tab = GM_openInTab("/blank", { active: false });
     return new Promise((ok) => { tab.onclose = () => ok(tab.closed); tab.close(); });`,
  ],
  [["GM.openInTab", "GM.closeInTab"], `const tab = await GM.openInTab("/blank", { active: false }); tab.close();`],
  [
    ["CAT_createBlobUrl", "CAT_fetchBlob", "CAT_fetchDocument"],
    `const text = await (await CAT_fetchBlob(await CAT_createBlobUrl(new Blob(["blob"])))).text();
     const url = await CAT_createBlobUrl(new Blob(["<a/>"], { type: "text/xml" }));
     return [text, (await CAT_fetchDocument(url)).documentElement.tagName];`,
  ],
  [["window.focus"], `window.focus();`],
];

/** 不在此调用的函数；它们与上面的函数走同一条转发路径 */
const notCalled: [reason: string, names: string[]][] = [
  ["会离开或关闭被测页面", ["window.close", "CAT_userConfig"]],
  ["会写入下载目录", ["GM_download", "GM.download"]],
  ["需要用户先配置外部存储", ["CAT_fileStorage"]],
  ["只用于后台脚本", ["CAT_scriptLoaded"]],
];
const isAgentApi = (name: string) => name.startsWith("CAT.agent."); // 需要用户先配置模型

// 流到达时，浏览器兑现脚本等待中的 read()，会读取结果对象的 then；结果对象由浏览器创建，管理器无法避免
const isStreamRead = (hit: string) => /GM_xmlhttpRequest: read of missing \.then @/.test(hit);

const covered = new Set(calls.flatMap(([names]) => names));
const grants = [...SUPPORTED_GRANTS].filter((name) => !CONTEXT_PROVIDED_GRANTS.has(name));

const scriptBody = `
const page = unsafeWindow;
const results = {};
const describe = (value) => JSON.stringify(value) ?? String(value);
const steps = [${calls.map(([names, code]) => `[${JSON.stringify(names.join())}, async () => { ${code} }]`).join(",\n")}];
for (const [index, [name, run]] of steps.entries()) {
  page.tripwireStep = index + " " + name;
  const timeout = new Promise((ok) => setTimeout(ok, 8000, "timeout"));
  const value = await Promise.race([run().catch((e) => "threw " + e), timeout]);
  results[page.tripwireStep] = describe(value).replaceAll(location.origin, "");
}
report(JSON.stringify(results));`;

/** 在页面里执行：记录由 inject.js 直接触发的调用与属性读写；脚本与网页自己触发的不算 */
const setTripwires = (propertyNames: string[]) => {
  const page = window as any;
  const { apply, construct, ownKeys, getOwnPropertyDescriptor, defineProperty } = Reflect;
  const { indexOf, slice } = String.prototype;
  const NativeError = Error;
  const NativeProxy = Proxy;
  const hits: Record<string, true> = Object.create(null);
  page.tripwireHits = hits;
  page.tripwireStep = "startup";
  Error.stackTraceLimit = 12;

  let recording = false;
  const record = (what: string) => {
    if (recording) return;
    recording = true;
    const stack = new NativeError().stack!;
    // 逐行跳过本函数与浏览器内部的栈帧，看触发者是谁
    for (let start = apply(indexOf, stack, ["\n"]) + 1; start > 0; ) {
      const end = apply(indexOf, stack, ["\n", start]);
      const line = apply(slice, stack, end < 0 ? [start] : [start, end]);
      start = end + 1;
      const isOwn = apply(indexOf, line, ["tripwire-page.js"]) >= 0;
      const isNative = apply(indexOf, line, ["<anonymous>)"]) >= 0 || apply(indexOf, line, [":"]) < 0;
      if (isOwn || isNative) continue;
      const at = apply(indexOf, line, ["scriptcat-inject.js"]);
      if (at >= 0) hits[`${page.tripwireStep}: ${what} @ ${apply(slice, line, [at])}`] = true;
      break;
    }
    recording = false;
  };

  const wrap = (fn: any, name: string) =>
    new NativeProxy(fn, {
      __proto__: null,
      apply(target: any, self: unknown, args: unknown[]) {
        record(name);
        return apply(target, self, args);
      },
      construct(target: any, args: unknown[], newTarget: any) {
        record(`new ${name}`);
        return construct(target, args, newTarget);
      },
    } as any);

  const wrapMembers = (owner: object, label: string) => {
    for (const key of ownKeys(owner)) {
      if (key === "constructor" || key === "prototype" || key === "stackTraceLimit") continue;
      const descriptor: any = getOwnPropertyDescriptor(owner, key);
      if (!descriptor.configurable) continue;
      const name = `${label}.${String(key)}`;
      const { value, get } = descriptor;
      if (typeof value === "function") descriptor.value = wrap(value, name);
      else if (get) {
        descriptor.get = function () {
          record(name);
          return apply(get, this, []);
        };
      } else continue;
      descriptor.__proto__ = null;
      defineProperty(owner, key, descriptor);
    }
  };

  const iterators = [[].values(), new Map().values(), new Set().values()].map((it) => Object.getPrototypeOf(it));
  const classes = ["Array", "String", "Number", "Function", "Promise", "Map", "Set", "WeakMap", "RegExp", "Date", "URL"]
    .concat(["Uint8Array", "ArrayBuffer", "Blob", "Response", "ReadableStream", "FormData", "URLSearchParams"])
    .concat(["TextDecoder", "TextEncoder", "XMLHttpRequest", "DOMParser", "FinalizationRegistry", "AbortController"])
    .concat(["EventTarget", "Event", "CustomEvent", "MouseEvent", "KeyboardEvent", "Node", "Element", "Document"])
    .concat(["DocumentFragment", "Crypto", "Performance"]);
  const functions = ["btoa", "atob", "fetch", "encodeURIComponent", "decodeURIComponent", "structuredClone"].concat([
    "setTimeout",
    "clearTimeout",
    "queueMicrotask",
    "addEventListener",
    "removeEventListener",
    "dispatchEvent",
  ]);
  iterators.forEach((iterator) => wrapMembers(iterator, "Iterator"));
  for (const name of ["Object", "Reflect", "JSON", "Math", "console"]) wrapMembers(page[name], name);
  for (const name of classes) {
    wrapMembers(page[name].prototype, `${name}.prototype`);
    wrapMembers(page[name], name);
  }
  for (const name of [...classes, ...functions]) {
    defineProperty(page, name, { value: wrap(page[name], name), writable: true, configurable: true });
  }
  const trapMissing = (owner: object, name: string) => {
    if (name in owner) return;
    defineProperty(owner, name, {
      __proto__: null,
      configurable: true,
      get() {
        record(`read of missing .${name}`);
        return undefined;
      },
      set(this: object, value: unknown) {
        record(`write to missing .${name}`);
        defineProperty(this, name, {
          __proto__: null,
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        } as any);
      },
    } as any);
  };
  for (const name of propertyNames) trapMissing(Object.prototype, name);
  for (let i = 0; i < 4; i++) trapMissing(Array.prototype, `${i}`);
};

// 描述符与 Proxy 处理器的字段：设了访问器，浏览器自己的 defineProperty 等就无法使用
const descriptorFields = ["value", "get", "set", "writable", "enumerable", "configurable"];
const implicitNames = [
  "then",
  "toJSON",
  "bubbles",
  "cancelable",
  "composed",
  "detail",
  "view",
  "relatedTarget",
  "once",
];
const isTrappable = (name: string) => !descriptorFields.includes(name) && !(name in Reflect) && name !== "__proto__";

test.describe("网页改写内置对象后，inject.js 不使用网页的版本", () => {
  test("支持的 GM API 都有对应的调用，或写明了不调用的原因", () => {
    const explained = new Set(notCalled.flatMap(([, names]) => names));
    expect(grants.filter((name) => !covered.has(name) && !explained.has(name) && !isAgentApi(name))).toEqual([]);
  });

  test("逐个调用 GM API 时没有碰到网页的版本，结果与未改写时相同", async ({ context, extensionId, site }) => {
    test.setTimeout(120_000);
    const code = readFileSync(resolve("dist/ext/src/inject.js"), "utf8");
    // 代码里出现过的全部名称，加上浏览器自己会从选项等对象上读取的
    const names = [...new Set([...code.match(/[A-Za-z_$][\w$]*/g)!, ...implicitNames])].filter(isTrappable);

    site.pages.set("/res", "resource");
    site.pages.set("/data", "text");
    site.pages.set("/data.json", `{"x":1}`);
    site.pages.set("/xml", "<root/>");
    const tripwires = `(${setTripwires.toString()})(${JSON.stringify(names)});\n//# sourceURL=tripwire-page.js`;
    site.pages.set("/armed", `<script>${tripwires}</script>`);

    const results: Record<string, string> = {};
    let hits: string[] = [];
    for (const path of ["/plain", "/armed"]) {
      await installScript(context, extensionId, {
        path,
        grants: ["unsafeWindow", ...covered],
        headers: [`@resource res ${site.origin}/res`, "@connect 127.0.0.1", "@run-at document-end"],
        body: scriptBody,
      });
      const page = await context.newPage();
      await page.goto(`${site.origin}${path}`);
      const html = page.locator("html");
      await expect(html).toHaveAttribute("data-result", /./, { timeout: 50_000 });
      results[path] = JSON.parse((await html.getAttribute("data-result"))!);
      if (path === "/armed") {
        hits = await page.evaluate(() => Object.keys((window as any).tripwireHits));
        // 确认记录有效：同名文件里的普通写法会被记下
        const probe = "[...[1].slice()];\n//# sourceURL=scriptcat-inject.js";
        const recorded = await page.evaluate((probe) => {
          (0, eval)(probe);
          return Object.keys((window as any).tripwireHits).join();
        }, probe);
        expect(recorded).toContain("Array.prototype.slice");
        expect(recorded).toContain("Iterator.next");
      }
      await page.close();
    }

    expect(Object.entries(results["/plain"]).filter(([, value]) => /timeout"$|^"threw/.test(value))).toEqual([]);
    expect(results["/armed"]).toEqual(results["/plain"]);
    expect(hits.filter((hit) => !isStreamRead(hit))).toEqual([]);
  });
});
