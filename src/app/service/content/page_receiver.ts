import LoggerCore from "@App/app/logger/core";
import { dispatchNotice, pageAddEventListener } from "@Packages/message/common";
import { uuidv4 } from "@App/pkg/utils/uuid";
import { sourceOf } from "./native_methods";
import { canUsePageRealm, createCleanFrame, type PageStarter, type ScriptRegistrar } from "./page_launcher";
import { deliveryEvents, SCRIPT_COURIER } from "./utils";

/** Firefox 专有：绕过 Xray，取得页面里的对象本身 */
const unwrap = <T extends object>(value: T): T => (value as { wrappedJSObject?: T }).wrappedJSObject ?? value;

/** 不是函数时为 undefined；Proxy 与绑定过的函数得到的是原生函数的写法 */
const functionSource = (value: unknown): string | undefined => {
  try {
    return sourceOf(value as () => void);
  } catch {
    return undefined;
  }
};

type StartRuntime = (clean: Window, page: Window, bridgeKey: string) => void;
type Courier = (bridgeKey: string, register: unknown) => void;

/**
 * Firefox 里启动 inject.js 并登记页面脚本，作用同 PageLauncher。
 *
 * 该浏览器的 USER_SCRIPT 环境插入的 <script> 受页面 CSP 限制，inject.js 与脚本只能直接注册在页面环境，再经事件交给
 * 本环境。同源窗口能监听到这些事件，或冒充它们发出事件，因此双方都不信任对方：
 *
 * - 注册代码交出的函数里没有密钥：inject.js 的启动函数靠参数得到，脚本函数由 SCRIPT_COURIER 看管，对方出示密钥才登记
 * - 这里只调用源码与预期完全相同的函数。启动函数没有自由变量，SCRIPT_COURIER 只比较密钥，由谁创建都不会泄露它
 */
export class PageReceiver implements PageStarter {
  private started = false;
  private launching = false;
  private launched = false;
  private registrar?: ScriptRegistrar;
  /** 收到过的函数。网页能使注册代码再次交出同一个函数 */
  private readonly received = new WeakSet<object>();
  /** 先于 inject.js 到达的脚本 */
  private readonly couriers: Courier[] = [];

  /**
   * @param runtimeCode inject.js 启动函数的代码
   * @param bridgeKey MAIN 环境的密钥
   * @param notice 公开事件的名称，见 BridgeKeys
   */
  constructor(
    private readonly runtimeCode: string,
    private readonly bridgeKey: string,
    private readonly notice: string
  ) {}

  start() {
    if (this.started || !this.runtimeCode) return;
    this.started = true;
    const { deliver, open } = deliveryEvents(this.notice);
    pageAddEventListener(deliver, (event) => this.receive(unwrap(event as CustomEvent).detail));
    // 通知先于此处执行的注册代码
    dispatchNotice(open);
  }

  confirmReady(registrar: ScriptRegistrar): boolean {
    // 只在同步执行 inject.js 期间受理
    if (this.launching) this.registrar = registrar;
    return this.launching;
  }

  private receive(fn: unknown) {
    const source = functionSource(fn);
    if (source === undefined || this.received.has(fn as object)) return;
    this.received.add(fn as object);
    if (source === this.runtimeCode) {
      this.launch(fn as StartRuntime);
    } else if (source === SCRIPT_COURIER) {
      if (this.registrar && !this.launching) this.register(fn as Courier);
      else if (!this.launched || this.launching) this.couriers.push(fn as Courier);
    }
  }

  private launch(startRuntime: StartRuntime) {
    if (this.launched) return;
    this.launched = true;
    const { host, frame } = createCleanFrame();
    document.documentElement.appendChild(host);
    try {
      // contentDocument 在跨源时为 null，不会抛错
      const clean = frame.contentDocument ? frame.contentWindow : canUsePageRealm() && window;
      if (!clean) {
        this.warn("iframe");
        return;
      }
      this.launching = true;
      startRuntime(unwrap(clean), unwrap(window), this.bridgeKey);
    } finally {
      this.launching = false;
      host.remove();
    }
    if (!this.registrar) {
      this.warn("not-ready");
      return;
    }
    for (const courier of this.couriers.splice(0)) this.register(courier);
  }

  private register(courier: Courier) {
    const page = unwrap(window);
    const name = uuidv4();
    this.registrar!.open(name);
    const register = page[name as keyof Window];
    this.registrar!.close(name);
    courier(this.bridgeKey, register);
  }

  private warn(failure: string) {
    LoggerCore.logger().warn("page scripts are not started", { failure });
  }
}
