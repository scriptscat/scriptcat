const { apply } = Reflect;

type Callback = (...args: any[]) => void;

/**
 * 各环境共用的事件分发器。
 *
 * 也用于页面环境，因此不经 listener.call 调用监听函数，也不以数组保存它们：页面改写 Function.prototype.call 或在
 * Array.prototype 上设下标访问器，就能取得监听函数与消息
 */
export default class EventEmitter {
  private readonly events = new Map<string, Map<number, { fn: Callback; once: boolean }>>();
  private counter = 0;

  on(event: string, fn: Callback): this {
    return this.add(event, fn, false);
  }

  addListener(event: string, fn: Callback): this {
    return this.add(event, fn, false);
  }

  once(event: string, fn: Callback): this {
    return this.add(event, fn, true);
  }

  off(event: string, fn: Callback): this {
    const listeners = this.events.get(event);
    listeners?.forEach((listener, id) => {
      if (listener.fn === fn) this.remove(event, listeners, id);
    });
    return this;
  }

  removeAllListeners(event?: string): this {
    if (event === undefined) this.events.clear();
    else this.events.delete(event);
    return this;
  }

  listenerCount(event: string): number {
    return this.events.get(event)?.size ?? 0;
  }

  emit(event: string, ...args: any[]): boolean {
    const listeners = this.events.get(event);
    if (!listeners) return false;
    // 分发过程中新增的监听从下一次事件开始生效
    const last = this.counter;
    listeners.forEach(({ fn, once }, id) => {
      if (id > last) return;
      if (once) this.remove(event, listeners, id);
      apply(fn, this, args);
    });
    return true;
  }

  private add(event: string, fn: Callback, once: boolean): this {
    let listeners = this.events.get(event);
    if (!listeners) this.events.set(event, (listeners = new Map()));
    listeners.set(++this.counter, { fn, once });
    return this;
  }

  private remove(event: string, listeners: Map<number, unknown>, id: number) {
    listeners.delete(id);
    if (!listeners.size && this.events.get(event) === listeners) this.events.delete(event);
  }
}
