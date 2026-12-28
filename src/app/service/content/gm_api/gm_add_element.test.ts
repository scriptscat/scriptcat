import { describe, expect, it } from "vitest";
import type { Message } from "@Packages/message/types";
import type { ScriptRunResource } from "@App/app/repo/scripts";
import GMApi from "./gm_api";

const createApi = () => new GMApi("test", {} as Message, { uuid: "append-element", value: {} } as ScriptRunResource);

describe("GM_addElement 与 GM_addStyle", () => {
  it("GM_addStyle 返回已插入页面的样式元素", () => {
    const style = createApi().GM_addStyle("body { color: red; }");
    expect(style?.tagName).toBe("STYLE");
    expect(style?.textContent).toBe("body { color: red; }");
    expect(style?.isConnected).toBe(true);
  });

  it("指定父节点时插入其中，未指定时插入文档", () => {
    const api = createApi();
    const parent = document.createElement("section");

    const child = api.GM_addElement(parent, "span", { id: "child", "data-n": 1 });
    expect(child?.parentNode).toBe(parent);
    expect(child?.id).toBe("child");
    expect(child?.getAttribute("data-n")).toBe("1");

    const root = api.GM_addElement("div", { id: "root", textContent: "text" });
    expect(root?.isConnected).toBe(true);
    expect(root?.id).toBe("root");
    expect(root?.textContent).toBe("text");
    expect(root?.hasAttribute("textContent")).toBe(false);
  });

  it("不是字符串或数字的内容写成元素的属性", () => {
    const onclick = () => {};
    const button = createApi().GM_addElement("button", { onclick, disabled: true } as any) as HTMLButtonElement;
    expect(button.onclick).toBe(onclick);
    expect(button.disabled).toBe(true);
    expect(button.hasAttribute("onclick")).toBe(false);
  });
});
