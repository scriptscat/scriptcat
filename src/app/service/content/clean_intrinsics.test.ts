import { describe, expect, it } from "vitest";
import {
  capturedConstructorNames,
  cleanIntrinsicNames,
  cleanIntrinsics,
  copiedIntrinsicNames,
} from "./clean_intrinsics";

const copies = new Function(`return ${cleanIntrinsics}`)() as object[];
const [CleanObject, CleanMap, CleanSet, CleanWeakMap] = copies as [
  ObjectConstructor,
  MapConstructor,
  SetConstructor,
  WeakMapConstructor,
];

describe("内置对象副本", () => {
  it.each(copiedIntrinsicNames.map((name, i) => [name, copies[i]] as const))(
    "%s 副本具有原生的全部静态成员，且不可改写",
    (name, clean) => {
      const native = (globalThis as unknown as Record<string, object>)[name];
      const keys = Reflect.ownKeys(native);

      expect(new Set(Reflect.ownKeys(clean))).toEqual(new Set(keys));
      for (const key of keys) {
        if (key === "prototype") continue;
        const { value, get } = Object.getOwnPropertyDescriptor(native, key)!;
        const copied = Object.getOwnPropertyDescriptor(clean, key)!;
        expect(copied.value).toBe(value);
        expect(copied.get).toBe(get);
      }
      expect(Object.isFrozen(clean)).toBe(true);
    }
  );

  it.each([
    ["Map", new CleanMap(), "get"],
    ["Set", new CleanSet(), "has"],
    ["WeakMap", new CleanWeakMap(), "get"],
  ])("页面取得 %s 副本的实例后，不能借它改写副本的方法", (_, instance, method) => {
    const prototype = Object.getPrototypeOf(instance);
    const native = Reflect.get(prototype, method);

    expect(Reflect.set(prototype, method, () => "page")).toBe(false);
    expect(Reflect.defineProperty(instance.constructor, "prototype", { value: {} })).toBe(false);
    expect(Reflect.get(instance, method)).toBe(native);
  });

  it("名称与求得的值一一对应，构造器与页面的是同一对象", () => {
    expect(copies).toHaveLength(cleanIntrinsicNames.length);
    expect(copies.slice(copiedIntrinsicNames.length)).toEqual(
      capturedConstructorNames.map((name) => (globalThis as unknown as Record<string, unknown>)[name])
    );
  });

  it("Object 副本可作函数与构造器使用，并与原生共用 prototype", () => {
    const value = {};
    expect(CleanObject(value)).toBe(value);
    expect(CleanObject(1)).toBeInstanceOf(Number);
    expect(CleanObject(null)).toEqual({});
    expect(new CleanObject()).toEqual({});
    expect(CleanObject.prototype).toBe(Object.prototype);
    expect(value).toBeInstanceOf(CleanObject);
    expect(CleanObject.create(null)).not.toBeInstanceOf(CleanObject);
  });

  it("Map 副本的读写、遍历与原生一致", () => {
    const map = new CleanMap([
      ["a", 1],
      ["b", 2],
    ]);
    map.set("c", 3).delete("a");
    const visited: unknown[] = [];
    map.forEach((value, key) => visited.push([key, value]));

    expect(map.size).toBe(2);
    expect(map.get("b")).toBe(2);
    expect(map.has("a")).toBe(false);
    expect([...map]).toEqual([
      ["b", 2],
      ["c", 3],
    ]);
    expect([...map]).toEqual(visited);
    expect([...map.keys()]).toEqual(["b", "c"]);
    expect([...map.values()]).toEqual([2, 3]);
    expect(map).toBeInstanceOf(Map);
    expect(map).toBeInstanceOf(CleanMap);
    expect(Object.prototype.toString.call(map)).toBe("[object Map]");
    expect(() => (CleanMap as unknown as () => void)()).toThrow(TypeError);
    map.clear();
    expect(map.size).toBe(0);
  });

  it("页面改写原生的方法后，副本仍使用原生实现", () => {
    const seen: unknown[] = [];
    const patched: Array<[object, string]> = [
      [Object, "keys"],
      [Object, "assign"],
      [Map.prototype, "set"],
      [Map.prototype, "get"],
      [Map.prototype, "forEach"],
    ];
    const originals = patched.map(([owner, key]) => Object.getOwnPropertyDescriptor(owner, key)!);
    patched.forEach(([owner, key]) =>
      Object.defineProperty(owner, key, {
        configurable: true,
        writable: true,
        value: (...args: unknown[]) => seen.push(args),
      })
    );
    const visited: unknown[] = [];
    let keys: string[];
    let value: unknown;
    try {
      keys = CleanObject.keys(CleanObject.assign({}, { a: 1 }));
      const map = new CleanMap([["k", "v"]]);
      value = map.get("k");
      map.forEach((item) => visited.push(item));
    } finally {
      patched.forEach(([owner, key], i) => Object.defineProperty(owner, key, originals[i]));
    }

    expect(keys).toEqual(["a"]);
    expect(value).toBe("v");
    expect(visited).toEqual(["v"]);
    expect(seen).toEqual([]);
  });
});
