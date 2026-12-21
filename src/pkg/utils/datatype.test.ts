import { afterEach, describe, expect, it, vi } from "vitest";
import { uint8ToBase64 } from "./datatype";

describe.sequential("uint8ToBase64 browser fallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([0, 1, 2, 3, 8191, 8192, 8193, 24575, 24576, 24577, 49151, 49152, 49153, 65535, 131072])("preserves all %i bytes on a limited worker stack", (length) => {
    const bytes = Uint8Array.from({ length: length + 2 }, (_, i) => i + (i >> 8)).subarray(1, length + 1);
    const expected = Buffer.from(bytes).toString("base64");
    Object.defineProperty(bytes, "toBase64", { value: undefined });
    vi.stubGlobal("Buffer", undefined);

    // 115 浏览器 36.0.1 的扩展 Service Worker 能展开 49152 个参数，展开 65535 个时会溢出。
    const fromCharCode = String.fromCharCode;
    vi.spyOn(String, "fromCharCode").mockImplementation((...codes) => {
      if (codes.length > 49152) throw new RangeError("Maximum call stack size exceeded");
      return fromCharCode(...codes);
    });

    expect(uint8ToBase64(bytes)).toBe(expected);
  });
});
