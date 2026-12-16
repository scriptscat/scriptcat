const timerMap: { [key: string | number]: NodeJS.Timeout | number | undefined } = {};
export const timeoutExecution = (key: string, fn: () => void, delayMs: number) => {
  if (timerMap[key]) {
    clearTimeout(timerMap[key]);
    timerMap[key] = 0;
  }
  timerMap[key] = setTimeout(fn, delayMs);
};
