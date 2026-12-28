import { afterEach, describe, expect, it, vi } from "vitest";
import { dataDecode, dataEncode } from "./xhr_data";

describe("请求体的编码", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("Firefox 的 content.js 里 FormData.entries() 的结果不可迭代，仍能传递 FormData", async () => {
    vi.spyOn(FormData.prototype, "entries").mockReturnValue({} as any);
    const form = new FormData();
    form.append("name", "value");
    form.append("name", "second");

    const decoded = (await dataDecode(await dataEncode(form))) as FormData;

    expect(decoded.getAll("name")).toEqual(["value", "second"]);
  });

  // Firefox 的后台读不到网页的 blob 地址
  it.each([
    ["Blob", new Blob(["content"], { type: "text/plain" })],
    ["File", new File(["content"], "name.txt", { type: "text/plain", lastModified: 5 })],
  ])("Firefox 里 %s 直接随消息传递，不经 blob 地址", async (_, body) => {
    vi.stubGlobal("mozInnerScreenX", 0);
    const createObjectURL = vi.spyOn(URL, "createObjectURL");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const form = new FormData();
    form.append("file", body);

    const decoded = await dataDecode(await dataEncode(body));
    const decodedForm = (await dataDecode(await dataEncode(form))) as FormData;

    expect(decoded).toBe(body);
    expect((decodedForm.get("file") as File).size).toBe(body.size);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
