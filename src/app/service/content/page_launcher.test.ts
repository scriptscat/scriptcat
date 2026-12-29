import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageLauncher } from "./page_launcher";

// 一个标签页内的 iframe 数量有上限，网页用尽后新建的 iframe 没有 contentDocument；沙盒文档的 iframe 跨源，同样取不到
describe("得不到干净的 iframe 时启动 inject.js", () => {
  const bridgeKey = "page-launcher-test-key";
  let inserted: string[];

  beforeEach(() => {
    vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockReturnValue(null);
    vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
    // jsdom 不执行 shadow root 里的脚本，因此检查交给页面的代码
    inserted = [];
    const { appendChild } = Node.prototype;
    vi.spyOn(Node.prototype, "appendChild").mockImplementation(function <T extends Node>(this: Node, node: T): T {
      if (node instanceof HTMLScriptElement) inserted.push(node.textContent!);
      return appendChild.call(this, node) as T;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("普通网页的内置对象可能已被改写，不启动，密钥与脚本都不交给页面", () => {
    new PageLauncher("runtime", bridgeKey).run("script");

    expect(inserted).toEqual([]);
  });

  it("仍在载入的沙盒文档没有其他窗口能访问，改用页面自己的内置对象启动", () => {
    vi.stubGlobal("origin", "null");

    new PageLauncher("runtime", bridgeKey).run("script");

    expect(inserted).toEqual([`(runtime)(window, window, "${bridgeKey}");`]);
  });
});
