export default class Scripting {
  // 默认注入成功、无返回值；需要注入失败或挂起的测试自行 spyOn 覆写。
  executeScript<Args extends unknown[], Result>(
    _injection: chrome.scripting.ScriptInjection<Args, Result>
  ): Promise<chrome.scripting.InjectionResult<Awaited<Result>>[]> {
    return Promise.resolve([]);
  }
}
