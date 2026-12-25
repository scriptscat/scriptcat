import { Native } from "./global";

// 把 valueChangeListener 抽出来做一个高效执行的Class
// 删除会较慢但执行会较快
export class ListenerManager<T extends (key: string, ...args: any[]) => void> {
  private counterId = 0;
  private readonly listeners = new Map<string, Map<number, T>>();

  public add(key: string, handler: T): number {
    const id = ++this.counterId;
    let listenrMap = this.listeners.get(key);
    if (!listenrMap) {
      this.listeners.set(key, (listenrMap = new Map()));
    }
    listenrMap.set(id, handler);
    return id;
  }

  public execute(...args: Parameters<T>): void {
    // 不用 for...of 与展开：页面可改写迭代器取得脚本的监听函数
    this.listeners.get(args[0])?.forEach((handler) => {
      if (handler) Native.apply(handler, undefined, args);
    });
  }

  public remove(id: number | string): boolean {
    const idNum = +id || 0;
    if (idNum > 0) {
      let removed = false;
      this.listeners.forEach((handlers, key) => {
        if (!handlers.delete(idNum)) return;
        removed = true;
        if (handlers.size === 0) this.listeners.delete(key);
      });
      return removed;
    }
    return false;
  }

  public clear(): void {
    this.listeners.forEach((handlers) => handlers.clear());
    this.listeners.clear();
  }
}
