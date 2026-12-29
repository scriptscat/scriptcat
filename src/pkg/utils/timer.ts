const timerMap = new Map<string, ReturnType<typeof setTimeout>>();
export const timeoutExecution = (key: string, fn: () => void, delayMs: number) => {
  clearTimeout(timerMap.get(key));
  timerMap.set(
    key,
    setTimeout(() => {
      timerMap.delete(key);
      fn();
    }, delayMs)
  );
};
