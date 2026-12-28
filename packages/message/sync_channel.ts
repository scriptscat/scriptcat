import {
  createMouseEvent,
  eventDetail,
  eventMovementX,
  eventRelatedTarget,
  isCustomEvent,
  isMouseEvent,
  pageAddEventListener,
  pageDispatchCustomEvent,
  pageDispatchEvent,
  runInBlankEvent,
} from "./common";
import { pageRealm } from "@App/app/service/content/page_realm";

/** page 为网页所在的 MAIN 环境，host 为网页碰不到的 USER_SCRIPT 环境 */
type ChannelSide = "page" | "host";

type RequestHandler = (request: unknown) => unknown;

type Packet = [isReply: boolean, payload: unknown];

/**
 * 同一文档里 MAIN 与 USER_SCRIPT 环境之间的同步通道：一次事件派发内得到对方的答复。
 *
 * 只传递浏览器能跨环境复制的数据；节点不能复制，另以 sendNode 交换。事件名带有密钥，网页不可知
 */
export class SyncChannel {
  /** 事件名即密钥。用 # 而不是 private：private 只在编译时检查，网页若得到本对象仍能读出 */
  readonly #outbound: string;
  private readonly nodes = new Map<number, EventTarget>();
  private nodeId = 0;
  private reply: Packet | undefined = undefined;
  private handler: RequestHandler | undefined = undefined;

  constructor(key: string, side: ChannelSide) {
    this.#outbound = `${key}.${side}`;
    pageAddEventListener(`${key}.${side === "page" ? "host" : "page"}`, (event) => this.receive(event));
  }

  listen(handler: RequestHandler): void {
    this.handler = handler;
  }

  /** 发出请求并同步取得答复；对方不在或内容不能跨环境复制时抛错 */
  request(payload: unknown): unknown {
    this.reply = undefined;
    pageDispatchCustomEvent(this.#outbound, [false, payload]);
    // 处理期间双方可以互相再发请求，但总是后发先答，因此最后收到的就是本次的答复
    const reply = this.reply as Packet | undefined;
    this.reply = undefined;
    if (!reply) throw new pageRealm.Error("ScriptCat: the request could not be delivered");
    return reply[1];
  }

  /** 把节点交给对方，对方凭返回的编号以 takeNode 取得 */
  sendNode(node: EventTarget): number {
    const id = ++this.nodeId;
    pageDispatchEvent(createMouseEvent(this.#outbound, { movementX: id, relatedTarget: node }));
    return id;
  }

  takeNode(id: number): EventTarget | undefined {
    const node = this.nodes.get(id);
    this.nodes.delete(id);
    return node;
  }

  private receive(event: Event) {
    if (isMouseEvent(event)) {
      const node = eventRelatedTarget(event);
      if (node) this.nodes.set(eventMovementX(event), node);
      return;
    }
    if (!isCustomEvent(event)) return;
    // 内容不能复制时，Chromium 仍会送达事件，但 detail 为 null
    const packet = eventDetail(event) as Packet | null;
    if (!packet) return;
    if (packet[0]) {
      this.reply = packet;
      return;
    }
    const handler = this.handler;
    if (!handler) return;
    let answer: unknown;
    // 处理请求会执行脚本或操作 DOM，网页代码可能随之同步执行
    runInBlankEvent(() => {
      answer = handler(packet[1]);
    });
    pageDispatchCustomEvent(this.#outbound, [true, answer]);
  }
}
