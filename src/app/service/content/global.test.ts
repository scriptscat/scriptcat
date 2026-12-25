import { afterEach, describe, expect, it } from "vitest";
import { customClone, optionsView } from "./global";

describe("customClone", () => {
  const prototypes = [Array.prototype, Object.prototype] as unknown as Record<string, unknown>[];
  // 旧版 Prototype.js 会这样定义
  const pageToJSON = () => "page";

  afterEach(() => prototypes.forEach((prototype) => delete prototype.toJSON));

  it("页面在数组与对象原型上定义 toJSON 时，仍得到原本的结构，且不改动页面的定义", () => {
    prototypes.forEach((prototype) => (prototype.toJSON = pageToJSON));

    const cloned = customClone({ list: [1, { nested: [2] }], proxy: new Proxy([3], {}) });

    prototypes.forEach((prototype) => {
      expect(prototype.toJSON).toBe(pageToJSON);
      delete prototype.toJSON;
    });
    expect(cloned).toEqual({ list: [1, { nested: [2] }], proxy: [3] });
  });

  it("保留日期与脚本自定义的 toJSON", () => {
    class Point {
      toJSON() {
        return { x: 1 };
      }
    }

    expect(customClone({ date: new Date(0), point: new Point() })).toEqual({
      date: "1970-01-01T00:00:00.000Z",
      point: { x: 1 },
    });
  });

  it("无法克隆时得到 undefined，页面的 toJSON 仍被还原", () => {
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    prototypes[0].toJSON = pageToJSON;

    expect(customClone(cyclic)).toBeUndefined();
    expect(prototypes[0].toJSON).toBe(pageToJSON);
  });
});

describe("optionsView", () => {
  it("页面在 Object.prototype 上定义的同名属性不会成为选项", () => {
    const page = Object.prototype as unknown as Record<string, unknown>;
    page.onloadend = () => "page";
    try {
      const options: Record<string, unknown> = { url: "https://example.com/", timeout: undefined };
      expect(optionsView(options).url).toBe("https://example.com/");
      expect(optionsView(options).onloadend).toBeUndefined();
    } finally {
      delete page.onloadend;
    }
  });

  it("保留脚本自己的继承关系，并反映之后的修改", () => {
    class Request {
      url = "https://example.com/";
      get method() {
        return this.url ? "POST" : "GET";
      }
    }
    const request: Request & { onload?: () => string } = new Request();
    const view = optionsView(request);
    request.onload = () => "added later";

    expect(view.method).toBe("POST");
    expect(view.onload?.()).toBe("added later");
    expect(optionsView(Object.assign(Object.create(null), { url: "a" })).url).toBe("a");
  });
});
