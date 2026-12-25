// 启动时保存：onReady 的回调会发出消息，不能交给页面可改写的 then
const { apply } = Reflect;
const { then } = Promise.prototype;

export class ReadyWrap {
  public isReady: boolean = false;
  private resolve: ((value: void | PromiseLike<void>) => void) | null = null;
  private promise: Promise<void> | null = new Promise<void>((resolve) => {
    this.resolve = resolve;
  });
  onReady(fn: () => any) {
    this.isReady ? fn() : apply(then, this.promise!, [fn]);
  }
  setReady() {
    this.resolve?.();
    this.isReady = true;
    this.resolve = null;
    this.promise = null;
  }
}
