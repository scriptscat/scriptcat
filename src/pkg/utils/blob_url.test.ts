import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchBlobUrl } from "./blob_url";
import { dataDecode } from "./xhr/xhr_data";

const otherSite = "https://other-site.test/account?padding=0123456789";

describe("后台读取消息中的 blob URL", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("读取 blob: 地址的内容", async () => {
    const blob = new Blob(["content"]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ blob: async () => blob }));

    await expect(fetchBlobUrl("blob:https://a.test/1")).resolves.toBe(blob);
  });

  it.each([
    ["网址", otherSite],
    ["扩展自身的文件", "chrome-extension://id/src/options.html"],
    ["非字符串", ["blob:https://a.test/1"]],
  ])("拒绝%s，不发出请求", async (_, url) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    await expect(fetchBlobUrl(url as unknown as string)).rejects.toThrow("Invalid blob URL");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["Blob", { type: "Blob", m: [otherSite] }],
    ["File", { type: "File", m: [otherSite, "name", 0] }],
    ["FormData", { type: "FormData", m: [{ key: "file", type: "file", val: otherSite }] }],
  ])("GM_xmlhttpRequest 的 %s 内容指向其他网址时，不以扩展的权限请求它", async (_, data) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    await expect(dataDecode(data)).rejects.toThrow("Invalid blob URL");
    expect(fetch).not.toHaveBeenCalled();
  });
});
