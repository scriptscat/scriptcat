import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@Packages/message/types";
import type { ScriptRunResource } from "@App/app/repo/scripts";
import GMApi from "./gm_api";

describe("CAT_fileStorage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const upload = async (data: Blob) => {
    const sendMessage = vi.fn(async (_: { data: { params: [string, { data: unknown }] } }) => ({
      code: 0,
      data: { action: "onload", data: true },
    }));
    const script = { uuid: "storage", value: {} } as ScriptRunResource;
    const api = new GMApi("test", { sendMessage } as unknown as Message, script);
    await new Promise<void>((resolve) => void api.CAT_fileStorage("upload", { path: "a.txt", data, onload: resolve }));
    return sendMessage.mock.calls[0][0].data.params[1].data;
  };

  // Firefox 的后台读不到网页的 blob 地址
  it("Firefox 里上传的 Blob 直接随消息传递", async () => {
    vi.stubGlobal("mozInnerScreenX", 0);
    const data = new Blob(["content"]);
    expect(await upload(data)).toBe(data);
  });

  it("其他浏览器的消息只能携带 JSON，上传时传递 blob 地址", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:https://a.test/1");
    expect(await upload(new Blob(["content"]))).toBe("blob:https://a.test/1");
  });

  it.each<[string, string | Blob]>([
    ["blob 地址", "blob:https://a.test/1"],
    ["Blob 本身（Firefox）", new Blob(["content"])],
  ])("后台返回%s时，下载都得到 Blob", async (_, returned) => {
    const blob = new Blob(["content"]);
    const sendMessage = vi.fn(async ({ data: { api } }: { data: { api: string } }) => ({
      code: 0,
      data: api === "CAT_fetchBlob" ? blob : { action: "onload", data: returned },
    }));
    const script = { uuid: "storage", value: {} } as ScriptRunResource;
    const api = new GMApi("test", { sendMessage } as unknown as Message, script);
    const received = await new Promise(
      (resolve) => void api.CAT_fileStorage("download", { file: {}, onload: resolve })
    );
    expect(received).toBe(returned instanceof Blob ? returned : blob);
  });
});
