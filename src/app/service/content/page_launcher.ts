import LoggerCore from "@App/app/logger/core";
import { uuidv4 } from "@App/pkg/utils/uuid";

const XHTML = "http://www.w3.org/1999/xhtml";

// 本环境的脚本常把 attachShadow 强制改为 open，网页便能从中读到带密钥的代码，因此用 content.js 加载时保存的原生方法
const { attachShadow } = Element.prototype;
const attachClosedShadow = (host: Element): ShadowRoot => Reflect.apply(attachShadow, host, [{ mode: "closed" }]);

// createElementNS 确保 XML 文档里也能执行（#211）
const createElement = <T extends HTMLElement>(doc: Document, name: string) => doc.createElementNS(XHTML, name) as T;

// 代码带有密钥。放进封闭的 shadow root，页面的 MutationObserver 才读不到
const runInDocument = (doc: Document, code: string) => {
  const host = createElement(doc, "div");
  const el = createElement<HTMLScriptElement>(doc, "script");
  el.setAttribute("type", "text/javascript");
  el.textContent = code;
  attachClosedShadow(host).appendChild(el);
  doc.documentElement.appendChild(host);
  host.remove();
};

/**
 * 用来取得干净环境的 iframe，尚未插入文档。
 *
 * 启动途中可能执行到网页的代码（如它放在 window 上的 Proxy），它若找到这个 iframe，就能改写 inject.js 将要使用的内置对象
 */
export const createCleanFrame = () => {
  const host = createElement(document, "div");
  const frame = createElement<HTMLIFrameElement>(document, "iframe");
  attachClosedShadow(host).appendChild(frame);
  return { host, frame };
};

/**
 * 取不到干净的 iframe 时，能否改用页面自己的内置对象。
 *
 * 沙盒文档的源是不透明的，它的 iframe 是跨源的；但也没有其他窗口能访问它，只要网页的脚本还没执行，内置对象就没有被改过。
 * file:// 不在此列。其他文档可能是 iframe 数量已达上限
 */
export const canUsePageRealm = (): boolean =>
  window.origin === "null" && location.protocol !== "file:" && document.readyState === "loading";

/** 在页面的 window 上临时开放 inject.js 的登记入口，见 PageMethods.openRegistrar */
export type ScriptRegistrar = { open(name: string): void; close(name: string): void };

// 在页面里求值：取得 window 上临时存放的对象并删除它，网页便没有机会看到
const takeFromWindow = (name: string) =>
  `(() => { const value = window["${name}"]; delete window["${name}"]; return value; })()`;

/** 有页面环境的脚本要执行时，由 content.js 启动 inject.js */
export interface PageStarter {
  start(): void;
  /** inject.js 报告就绪时调用；返回 false 表示并非由这里启动，报告来自网页 */
  confirmReady(registrar: ScriptRegistrar): boolean;
  /** 在页面环境执行脚本代码；脚本直接注册在页面环境的浏览器（Firefox）没有 */
  run?(code: string): void;
}

/**
 * 在页面环境启动 inject.js，并代为插入页面脚本的代码。
 *
 * 代码与密钥都经 content.js 送入，而不注册在页面环境：同源窗口能在注册脚本执行前改写页面的内置对象，直接注册的代码
 * 会把密钥交给它。inject.js 只使用干净 iframe 里的内置对象（见 createRealm）。全程同步，对方没有机会在中途介入
 */
export class PageLauncher implements PageStarter {
  private started = false;
  private launching = false;
  private registrar?: ScriptRegistrar;

  /**
   * @param runtimeCode inject.js 启动函数的代码
   * @param bridgeKey MAIN 环境的密钥
   */
  constructor(
    private readonly runtimeCode: string,
    private readonly bridgeKey: string
  ) {}

  start() {
    if (this.started || !this.runtimeCode) return;
    this.started = true;
    const failure = this.launch();
    if (failure) LoggerCore.logger().warn("page scripts are not started", { failure });
  }

  confirmReady(registrar: ScriptRegistrar): boolean {
    // 只在同步执行 inject.js 期间受理
    if (this.launching) this.registrar = registrar;
    return this.launching;
  }

  /** @returns 不能启动时的原因 */
  private launch(): string | undefined {
    const { host, frame } = createCleanFrame();
    // 使 iframe 停在初始空文档。V8 的 CallSite 不公开以其他安全令牌的对象为 this 的栈帧，而初始空文档的令牌与网页不同，
    // 沙盒由它的内置对象创建，脚本以沙盒为 this 的函数（on* 处理函数、window.init() 等）因此不会把沙盒带给网页。
    // 没有 srcdoc 时会立即换成令牌与网页相同的 about:blank；用 javascript: 地址则会触发网页的 CSP 上报
    frame.setAttribute("srcdoc", "");
    document.documentElement.appendChild(host);
    try {
      const clean = frame.contentDocument;
      if (clean) {
        const name = uuidv4();
        runInDocument(clean, `Reflect.defineProperty(parent, "${name}", { value: window, configurable: true });`);
        this.launchWith(takeFromWindow(name));
      } else {
        if (!canUsePageRealm()) return "iframe";
        this.launchWith("window");
      }
      return this.registrar ? undefined : "not-ready";
    } finally {
      host.remove();
    }
  }

  /** @param clean 在页面里求值得到干净环境的 window */
  private launchWith(clean: string) {
    this.launching = true;
    try {
      runInDocument(document, `(${this.runtimeCode})(${clean}, window, ${JSON.stringify(this.bridgeKey)});`);
    } finally {
      this.launching = false;
    }
  }

  run(code: string) {
    this.start();
    if (!this.registrar) return;
    const name = uuidv4();
    this.registrar.open(name);
    try {
      runInDocument(document, `(${code})(${takeFromWindow(name)});`);
    } finally {
      // 代码有语法错误时不会执行，入口还在
      this.registrar.close(name);
    }
  }
}
