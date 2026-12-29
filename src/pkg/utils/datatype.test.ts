import { afterEach, describe, expect, it, vi } from "vitest";
import { uint8ToBase64 } from "./datatype";

// 项目 lib 为 ES2022；在此局部声明，避免 lib 引用把 ES2024 类型带进业务代码。
type ResizableArrayBuffer = ArrayBuffer & { resize(newByteLength: number): void };
const ResizableArrayBuffer = ArrayBuffer as unknown as new (
  byteLength: number,
  options: { maxByteLength: number }
) => ResizableArrayBuffer;

describe.sequential("uint8ToBase64 browser fallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([0, 1, 2, 3, 3071, 3072, 3073, 6143, 6144, 6145, 49153, 65535, 131072])(
    "preserves all %i bytes on a limited worker stack",
    (length) => {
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
    }
  );

  it("rejects out-of-bounds views", () => {
    const buffer = new ResizableArrayBuffer(1, { maxByteLength: 2 });
    const bytes = new Uint8Array(buffer, 0, 1);
    buffer.resize(0);

    Object.defineProperty(bytes, "toBase64", { value: undefined });
    vi.stubGlobal("Buffer", undefined);

    expect(() => uint8ToBase64(bytes)).toThrow(TypeError);
  });

  it("preserves Uint8Array subclass data across chunks", () => {
    class Bytes extends Uint8Array {
      constructor(buffer: ArrayBuffer) {
        super(buffer);
      }
    }

    const bytes = new Bytes(new ArrayBuffer(24577));
    for (let i = 0; i < bytes.length; i++) bytes[i] = i + (i >> 8);
    const expected = Buffer.from(bytes).toString("base64");

    Object.defineProperty(bytes, "toBase64", { value: undefined });
    vi.stubGlobal("Buffer", undefined);

    expect(uint8ToBase64(bytes)).toBe(expected);
  });
});
