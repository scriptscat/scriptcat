type ListenerEvent<C, A extends unknown[]> = {
  addListener(callback: C, ...args: A): void;
  removeListener(callback: C): void;
};

/**
 * 只在有人使用期间注册的一组浏览器事件监听。
 *
 * Chrome 会为注册过的事件唤醒 Service Worker，并逐个派发事件。webRequest 的 filter 又不能按 tabId 只取后台请求
 * （Chrome 以 -1 表示「不限标签页」），常驻注册会使任意网页的每个 xhr/fetch 都唤醒并占用后台。
 */
export class OnDemandListeners {
  private readonly listeners: { add: () => void; remove: () => void }[] = [];

  private users = 0;

  private registered = false;

  private timer: ReturnType<typeof setTimeout> | undefined;

  /** @param lingerMs 无人使用后保留多久。连续的请求因此不必每次都重新注册 */
  constructor(private readonly lingerMs: number) {}

  add<C, A extends unknown[]>(event: ListenerEvent<C, A>, callback: C, ...args: A) {
    this.listeners.push({
      add: () => event.addListener(callback, ...args),
      remove: () => event.removeListener(callback),
    });
  }

  /** 使用期间保持注册；返回释放函数，可重复调用。任何一个注册失败时抛出，且不留下已注册的部分 */
  acquire(): () => void {
    this.register();
    clearTimeout(this.timer);
    this.users += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.users -= 1;
      if (this.users === 0) this.timer = setTimeout(() => this.unregister(), this.lingerMs);
    };
  }

  /**
   * 清除上一个 Service Worker 留下的注册：它若在使用期间被终止，浏览器仍会为这些事件唤醒后台。
   * 浏览器按事件与参数辨认，须以相同的参数重新注册后再移除
   */
  clearLeftover() {
    if (this.users > 0) return;
    this.register();
    this.unregister();
  }

  private register() {
    if (this.registered) return;
    try {
      for (const { add } of this.listeners) add();
    } catch (e) {
      this.unregister();
      throw e;
    }
    this.registered = true;
  }

  private unregister() {
    this.registered = false;
    for (const { remove } of this.listeners) remove();
  }
}
