type HeaderModification = Pick<chrome.declarativeNetRequest.ModifyHeaderInfo, "header" | "operation" | "value">;

type Lease = { key: string; signature: string };
type Waiter = Lease & { grant: (release: () => void) => void };

/**
 * DNR 规则的匹配条件只有 URL / method / tab，没有请求级身份：规则生效期间，同一 URL 与 method 的其他后台请求
 * 也会命中它的请求头修改（#1870）。因此同一 key 下只允许请求头修改完全相同的请求并存，其余按到达顺序排队。
 * 只多改一个请求头也算不同，否则另一请求会被这条多出来的修改波及。
 */
export class DNRHeaderModifierGate {
  private readonly active = new Set<Lease>();
  private waiting: Waiter[] = [];

  acquire(key: string, modifications: readonly HeaderModification[]): Promise<() => void> {
    const signature = JSON.stringify(
      modifications.map(({ header, operation, value }) => [header.toLowerCase(), operation, value])
    );
    return new Promise((grant) => {
      this.waiting.push({ key, signature, grant });
      this.drain();
    });
  }

  private drain() {
    const conflicts = (a: Lease, b: Lease) => a.key === b.key && a.signature !== b.signature;
    const stillWaiting: Waiter[] = [];
    for (const waiter of this.waiting) {
      // 与更早的等待者冲突也要继续等，避免兼容当前持有者的后来者一直插队
      if ([...this.active, ...stillWaiting].some((other) => conflicts(waiter, other))) {
        stillWaiting.push(waiter);
        continue;
      }
      this.active.add(waiter);
      waiter.grant(() => {
        this.active.delete(waiter);
        this.drain();
      });
    }
    this.waiting = stillWaiting;
  }
}
