type HeaderModification = Pick<chrome.declarativeNetRequest.ModifyHeaderInfo, "header" | "operation" | "value">;

type Lease = {
  signatures: Map<string, string>;
  requestMethod: string;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  abort?: () => void;
};

let nextAppendSignatureId = 0;

const signatureFor = (modifications: readonly HeaderModification[]) => {
  if (modifications.length === 0) return new Map([["*", ""]]);
  const actions = new Map<string, Array<[HeaderModification["operation"], string | undefined]>>();
  for (const { header, operation, value } of modifications) {
    const name = header.toLowerCase();
    const entries = actions.get(name) || [];
    entries.push([operation, value]);
    actions.set(name, entries);
  }
  return new Map(
    [...actions].map(([name, entries]) => [
      name,
      `${JSON.stringify(entries)}${entries.some(([operation]) => operation === "append") ? `:${++nextAppendSignatureId}` : ""}`,
    ])
  );
};

const conflicts = (left: Lease, right: Lease) => {
  if (left.requestMethod !== right.requestMethod) return false;

  const leftHasNoRule = left.signatures.has("*");
  const rightHasNoRule = right.signatures.has("*");
  if (leftHasNoRule || rightHasNoRule) return !(leftHasNoRule && rightHasNoRule);

  for (const [header, signature] of left.signatures) {
    const other = right.signatures.get(header);
    if (other !== undefined && other !== signature) return true;
  }
  return false;
};

const abortError = () => Object.assign(new Error("GM XHR header modification was canceled"), { name: "AbortError" });

/** DNR 的 urlFilter 按子串匹配，因此只有请求方法不同才能安全缩小锁的范围。 */
export class DNRHeaderModifierGate {
  private readonly active = new Set<Lease>();
  private readonly waiting: Lease[] = [];
  private failure: unknown;

  acquire(
    modifications: readonly HeaderModification[],
    requestMethod: string,
    signal?: AbortSignal
  ): Promise<() => void> {
    const signatures = signatureFor(modifications);
    if (signatures.size === 0) return Promise.resolve(() => undefined);
    if (this.failure) return Promise.reject(this.failure);
    if (signal?.aborted) return Promise.reject(abortError());

    return new Promise((resolve, reject) => {
      const lease: Lease = { signatures, requestMethod, resolve, reject, signal };
      if (signal) {
        lease.abort = () => {
          const index = this.waiting.indexOf(lease);
          if (index < 0) return;
          this.waiting.splice(index, 1);
          signal.removeEventListener("abort", lease.abort!);
          reject(abortError());
          this.drain();
        };
        signal.addEventListener("abort", lease.abort, { once: true });
      }
      this.waiting.push(lease);
      this.drain();
    });
  }

  poison(error: unknown): void {
    if (this.failure) return;
    this.failure = error;
    for (const lease of this.waiting.splice(0)) {
      lease.signal?.removeEventListener("abort", lease.abort!);
      lease.reject(error);
    }
  }

  private drain(): void {
    for (let index = 0; index < this.waiting.length; ) {
      const lease = this.waiting[index];
      const conflictsWithActive = [...this.active].some((active) => conflicts(lease, active));
      const conflictsWithEarlierWaiter = this.waiting.slice(0, index).some((earlier) => conflicts(lease, earlier));
      if (this.failure || conflictsWithActive || conflictsWithEarlierWaiter) {
        if (this.failure) {
          this.waiting.splice(index, 1);
          lease.signal?.removeEventListener("abort", lease.abort!);
          lease.reject(this.failure);
        } else {
          index++;
        }
        continue;
      }

      this.waiting.splice(index, 1);
      lease.signal?.removeEventListener("abort", lease.abort!);
      this.active.add(lease);
      let released = false;
      lease.resolve(() => {
        if (released) return;
        released = true;
        this.active.delete(lease);
        this.drain();
      });
    }
  }
}
