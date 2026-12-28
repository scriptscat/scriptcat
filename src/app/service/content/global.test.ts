import { afterEach, describe, expect, it, vi } from "vitest";
import { customClone, resolvedPromise } from "./global";

describe("customClone", () => {
  const prototypes = [Array.prototype, Object.prototype] as unknown as Record<string, unknown>[];
  // 旧版 Prototype.js 会这样定义
  const pageToJSON = vi.fn(() => "page");

  afterEach(() => prototypes.forEach((prototype) => delete prototype.toJSON));

  it("页面在数组与对象原型上定义 toJSON 时，仍得到原本的结构，且不执行、不改动页面的定义", () => {
    pageToJSON.mockClear();
    prototypes.forEach((prototype) => (prototype.toJSON = pageToJSON));

    const cloned = customClone({
      list: [1, { nested: [2] }, undefined],
      proxy: new Proxy([3], {}),
      date: new Date(0),
      skipped: () => {},
      empty: null,
    });

    prototypes.forEach((prototype) => {
      expect(prototype.toJSON).toBe(pageToJSON);
      delete prototype.toJSON;
    });
    expect(cloned).toEqual({
      list: [1, { nested: [2] }, null],
      proxy: [3],
      date: "1970-01-01T00:00:00.000Z",
      empty: null,
    });
    expect(pageToJSON).not.toHaveBeenCalled();
  });

  it("只有函数的原型上有页面的 toJSON 时，也不把脚本的函数交给它", () => {
    const fn = () => {};
    const prototype = Object.getPrototypeOf(fn);
    const received: unknown[] = [];
    prototype.toJSON = function () {
      received.push(this);
      return "page";
    };
    try {
      expect(customClone({ fn, list: [fn], made: { toJSON: () => fn } })).toEqual({ list: [null] });
    } finally {
      delete prototype.toJSON;
    }
    expect(received).toEqual([]);
  });

  // 这些原型的上一级可以更换，任何网页都能在中间插入一层
  it.each([
    ["数组", []],
    ["普通函数", () => {}],
    ["async 函数", async () => {}],
    ["生成器函数", function* () {}],
    ["async 生成器函数", async function* () {}],
  ])("%s的原型被换了上一级时，也不把脚本的内容交给页面的 toJSON", (_, literal) => {
    const prototype = Object.getPrototypeOf(literal);
    const parent = Object.getPrototypeOf(prototype);
    const received: unknown[] = [];
    const toJSON = function (this: unknown) {
      received.push(this);
      return "page";
    };
    const fn = () => {};
    const results: unknown[] = [];
    try {
      for (const inserted of [
        Object.create(parent, { toJSON: { value: toJSON } }),
        // 只在读取时才给出 toJSON
        new Proxy(parent, { has: () => false, get: (target, key) => (key === "toJSON" ? toJSON : target[key]) }),
      ]) {
        Object.setPrototypeOf(prototype, inserted);
        results.push(customClone({ literal, list: [1, fn] }));
        Object.setPrototypeOf(prototype, parent);
      }
    } finally {
      Object.setPrototypeOf(prototype, parent);
    }

    const expected = { list: [1, null], ...(Array.isArray(literal) && { literal: [] }) };
    expect(results).toEqual([expected, expected]);
    expect(received).toEqual([]);
  });

  it("无法克隆时得到 undefined，页面的 toJSON 不变", () => {
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    prototypes[0].toJSON = pageToJSON;

    expect(customClone(cyclic)).toBeUndefined();
    expect(prototypes[0].toJSON).toBe(pageToJSON);
  });
});

describe("resolvedPromise", () => {
  it("兑现对象或函数时，不触发挂在 Object.prototype 上的 then 访问器", async () => {
    const hits: unknown[] = [];
    Object.defineProperty(Object.prototype, "then", {
      configurable: true,
      get() {
        hits.push(this);
        return undefined;
      },
    });
    const obj = { a: 1 };
    const fn = () => "ok";
    try {
      expect(await resolvedPromise(() => obj)).toBe(obj);
      expect(await resolvedPromise(() => fn)).toBe(fn);
    } finally {
      Reflect.deleteProperty(Object.prototype, "then");
    }
    expect(hits).toEqual([]);
  });
});
