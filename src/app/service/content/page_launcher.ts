import LoggerCore from "@App/app/logger/core";
import { uuidv4 } from "@App/pkg/utils/uuid";
import { SCRIPT_REGISTRAR } from "../service_worker/runtime.consts";

const XHTML = "http://www.w3.org/1999/xhtml";

/**
 * 在干净的 iframe 里执行：把页面被改动过的内置对象临时换成干净的，并定义 finish() 还原。
 *
 * 持有本窗口引用的同源窗口（父页面、打开者等）能在 inject.js 之前改动这里的内置对象，inject.js 启动时保存的“原生实现”
 * 便成了对方的函数。只在 inject.js 求值期间替换：其他扩展也会在此时改写内置对象，不能破坏。
 * 以源码文本维护的原因同 cleanIntrinsics
 */
const preparePage = `((page, anchorKey, registrar) => {
  "use strict";
  const { apply, ownKeys, defineProperty, deleteProperty, getOwnPropertyDescriptor, getPrototypeOf, setPrototypeOf } = Reflect;
  const toText = Function.prototype.toString;
  const undo = [];
  const visited = new Map();
  const locked = [];
  const extras = [];
  const same = (a, b) => typeof a !== typeof b ? false
    : typeof a === "function" ? apply(toText, a, []) === apply(toText, b, [])
    : typeof a === "object" || Object.is(a, b);
  const replace = (target, key, next, previous) => {
    const done = next ? defineProperty(target, key, next) : deleteProperty(target, key);
    if (done) undo.push(() => previous ? defineProperty(target, key, previous) : deleteProperty(target, key));
    return done;
  };
  const restoreKey = (clean, dirty, key, path) => {
    const next = getOwnPropertyDescriptor(clean, key);
    const previous = getOwnPropertyDescriptor(dirty, key);
    if (previous && ["value", "get", "set"].every((field) => same(next[field], previous[field]))) return;
    if (!replace(dirty, key, next, previous)) locked.push(path + String(key));
  };
  const removeExtras = (clean, dirty, path) => {
    for (const key of ownKeys(dirty)) {
      if (getOwnPropertyDescriptor(clean, key)) continue;
      const previous = getOwnPropertyDescriptor(dirty, key);
      if (replace(dirty, key, undefined, previous) || "value" in previous) continue;
      if (typeof key === "symbol") locked.push(path + String(key));
      else extras.push(key);
    }
  };
  const visit = (clean, dirty, path) => {
    if (clean === dirty || visited.has(clean)) return;
    visited.set(clean, dirty);
    for (const key of ownKeys(clean)) restoreKey(clean, dirty, key, path);
    removeExtras(clean, dirty, path);
  };

  // 由页面环境的字面量取得其真正的原型，不受全局变量被替换影响
  const anchors = getOwnPropertyDescriptor(page, anchorKey)?.value;
  deleteProperty(page, anchorKey);
  if (!anchors) locked.push("window");
  else [[], {}, () => {}, /a/, (async () => {})()].forEach((clean, i) => {
    visit(getPrototypeOf(clean), getPrototypeOf(anchors[i]), "literal" + i + ".");
  });
  // 命名空间对象可能被换成 Proxy，既认不出来，每次读到的内容又可以不同：逐项只读一次，核对后放进新对象供启动时使用
  for (const name of ["Reflect", "JSON", "Math"]) {
    const next = getOwnPropertyDescriptor(window, name);
    const previous = getOwnPropertyDescriptor(page, name);
    const namespace = {};
    for (const key of ownKeys(next.value)) {
      const clean = getOwnPropertyDescriptor(next.value, key);
      let dirty;
      try {
        dirty = getOwnPropertyDescriptor(previous.value, key);
      } catch {}
      defineProperty(namespace, key, dirty && same(clean.value, dirty.value) ? dirty : clean);
    }
    const attributes = previous && "value" in previous ? previous : next;
    if (!replace(page, name, { ...attributes, value: namespace }, previous)) locked.push(name);
  }
  for (const name of [
    "Object", "Function", "Array", "String", "Number", "Symbol", "Promise", "Proxy", "Map", "Set", "WeakMap", "RegExp",
    "Error", "TypeError", "Date", "Uint8Array", "EventTarget", "Event", "UIEvent", "MouseEvent", "CustomEvent", "Node",
    "Element", "Document", "DocumentFragment", "Performance", "Crypto", "URL",
  ]) {
    restoreKey(window, page, name, "");
    visit(window[name], page[name], name + ".");
    if (window[name].prototype) visit(window[name].prototype, page[name].prototype, name + ".prototype.");
  }
  // 沙盒的内置对象取自 globalThis
  const global = getOwnPropertyDescriptor(page, "globalThis");
  if (global?.value !== page) {
    const next = { ...getOwnPropertyDescriptor(window, "globalThis"), value: page };
    if (!replace(page, "globalThis", next, global)) locked.push("globalThis");
  }
  for (const [clean, dirty] of [...visited]) {
    const next = visited.get(getPrototypeOf(clean));
    const previous = getPrototypeOf(dirty);
    if (!next || next === previous) continue;
    if (setPrototypeOf(dirty, next)) undo.push(() => setPrototypeOf(dirty, previous));
    else locked.push("prototype");
  }
  for (const name of ["performance", "crypto"]) restoreKey(window, page, name, "");
  if (getOwnPropertyDescriptor(page, registrar) && !deleteProperty(page, registrar)) locked.push(registrar);

  const report = (state) => document.documentElement.setAttribute("data-state", state);
  report(JSON.stringify([locked, extras]));
  window.finish = () => {
    while (undo.length) undo.pop()();
    // 入口由 inject.js 定义且不可改写，才能把密钥与脚本交给它
    const entry = getOwnPropertyDescriptor(page, registrar);
    report(entry && !entry.writable && !entry.configurable ? "ready" : "failed");
  };
})`;

// createElementNS 确保 XML 文档里也能执行（#211）
const createElement = <T extends HTMLElement>(doc: Document, name: string) => doc.createElementNS(XHTML, name) as T;

// 代码带有密钥。放进封闭的 shadow root，页面的 MutationObserver 才读不到
const runInDocument = (doc: Document, code: string) => {
  const host = createElement(doc, "div");
  const el = createElement<HTMLScriptElement>(doc, "script");
  el.setAttribute("type", "text/javascript");
  el.textContent = code;
  host.attachShadow({ mode: "closed" }).appendChild(el);
  doc.documentElement.appendChild(host);
  host.remove();
};

/**
 * 从 content.js 所在的 USER_SCRIPT 环境启动页面环境的运行时与脚本。该环境页面碰不到，其 CSP 又放行内联脚本，
 * 因此密钥与脚本不会先落到被改动过的页面环境里。
 *
 * 启动要新建 iframe，开销大，因此等到有页面脚本时才进行。晚于 document_start 执行的脚本另有注册提前触发
 * （见 getStartRegistration），否则页面可能已锁死内置对象而无法启动
 */
export class PageLauncher {
  private started = false;
  private ready = false;

  /** @param runtimeCode inject.js 的代码；Firefox 单独注册 inject.js，此处为空 */
  constructor(private readonly runtimeCode: string) {}

  start() {
    if (this.started || !this.runtimeCode) return;
    this.started = true;
    const failure = this.launch(this.runtimeCode);
    if (failure) LoggerCore.logger().warn("page scripts are not started: built-ins are locked", { failure });
  }

  /** @returns 不能启动时的原因 */
  private launch(runtimeCode: string): string | undefined {
    const host = createElement(document, "div");
    const frame = createElement<HTMLIFrameElement>(document, "iframe");
    host.attachShadow({ mode: "closed" }).appendChild(frame);
    document.documentElement.appendChild(host);
    const clean = frame.contentDocument;
    try {
      // 沙盒文档的源是不透明的，没有其他窗口能访问它，iframe 也取不到
      if (!clean) {
        runInDocument(document, runtimeCode);
        this.ready = true;
        return undefined;
      }
      const state = () => clean.documentElement.getAttribute("data-state");
      const anchorKey = uuidv4();
      runInDocument(document, `window["${anchorKey}"] = [[], {}, () => {}, /a/, (async () => {})()];`);
      runInDocument(clean, `${preparePage}(parent, "${anchorKey}", "${SCRIPT_REGISTRAR}");`);
      const [locked, extras]: string[][] = JSON.parse(state() ?? `[["unknown"], []]`);
      // 其他扩展常在原型上留下撤不掉的访问器。名称不在运行时代码里的，运行时不会触及
      const blocking = [...locked, ...extras.filter((name) => runtimeCode.includes(name))].slice(0, 5).join();
      if (!blocking) runInDocument(document, runtimeCode);
      runInDocument(clean, "finish();");
      this.ready = !blocking && state() === "ready";
      return this.ready ? undefined : blocking || `${state()}`;
    } finally {
      host.remove();
    }
  }

  /** @param code 为空时只启动运行时 */
  run(code: string) {
    this.start();
    if (code && this.ready) runInDocument(document, code);
  }
}
