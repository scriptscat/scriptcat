import { Blob as NativeBlob } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createResponseStream } from "./response_stream";

const bytes = (...values: number[]) => new Uint8Array(values);

describe.each([
  ["普通环境", undefined],
  ["Firefox 的 content.js", (value: object) => value],
])("交给脚本的响应流：%s", (_, cloneInto) => {
  const create = () => {
    vi.stubGlobal("cloneInto", cloneInto);
    vi.stubGlobal("Blob", NativeBlob); // jsdom 的 Blob 没有 stream()
    const { stream, send } = createResponseStream();
    return { reader: stream.getReader(), send };
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("按次序读到写入的内容，等待中的读取也会得到", async () => {
    const { reader, send } = create();
    const first = reader.read();
    send("enqueue", bytes(1, 2));
    send("enqueue", bytes(3));
    send("close");

    expect((await first).value).toEqual(bytes(1, 2));
    expect((await reader.read()).value).toEqual(bytes(3));
    expect((await reader.read()).done).toBe(true);
  });

  it("出错时读取失败，得到原来的错误", async () => {
    const { reader, send } = create();
    const reading = reader.read();
    const error = new Error("network");
    send("error", error);

    await expect(reading).rejects.toBe(error);
  });

  it("脚本取消读取后，继续写入不报错", async () => {
    const { reader, send } = create();
    await reader.cancel();
    send("enqueue", bytes(1));
    send("close");
    send("error", new Error("late"));

    expect((await reader.read()).done).toBe(true);
  });
});
