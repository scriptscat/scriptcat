import { describe, expect, it, vi, afterEach } from "vitest";
import { initTestEnv } from "@Tests/utils";
import { isNotFoundError, isRateLimitError } from "../error";
import BaiduFileSystem from "./baidu";

initTestEnv();

describe("BaiduFileSystem", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("request should omit credentials without using global DNR rules", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ errno: 0 }),
    });
    vi.stubGlobal("fetch", fetchMock);

    // 监视 updateDynamicRules，确保不再依赖全局 DNR 规则
    const updateDynamicRulesMock = vi.fn();
    vi.stubGlobal("chrome", {
      declarativeNetRequest: {
        updateDynamicRules: updateDynamicRulesMock,
      },
    });

    const fs = new BaiduFileSystem("/apps", "token");

    await expect(fs.request("https://pan.baidu.com/rest/2.0/xpan/file?method=list")).resolves.toEqual({
      errno: 0,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://pan.baidu.com/rest/2.0/xpan/file?method=list",
      expect.objectContaining({
        credentials: "omit",
      })
    );
    expect(updateDynamicRulesMock).not.toHaveBeenCalled();
  });

  it("request 遇到 HTTP 429 时应抛出 typed rate-limit 错误", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      statusText: "Too Many Requests",
      json: async () => ({ errno: 0, errmsg: "rate limited" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const fs = new BaiduFileSystem("/apps", "token");

    await expect(fs.request("https://pan.baidu.com/rest/2.0/xpan/file?method=list")).rejects.toSatisfy(
      isRateLimitError
    );
  });

  it("request 遇到 HTTP 5xx 时应抛出 typed retryable 错误", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      statusText: "Service Unavailable",
      json: async () => ({ errno: 0, errmsg: "service unavailable" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const fs = new BaiduFileSystem("/apps", "token");

    await expect(fs.request("https://pan.baidu.com/rest/2.0/xpan/file?method=list")).rejects.toMatchObject({
      provider: "baidu",
      status: 503,
      retryable: true,
    });
  });

  it("request 遇到 HTTP 501 时不应标记为可重试", async () => {
    // 501 Not Implemented 是永久失败，重试只会空转退避
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 501,
      statusText: "Not Implemented",
      json: async () => ({ errno: 0, errmsg: "not implemented" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const fs = new BaiduFileSystem("/apps", "token");

    await expect(fs.request("https://pan.baidu.com/rest/2.0/xpan/file?method=list")).rejects.toMatchObject({
      provider: "baidu",
      status: 501,
      retryable: false,
    });
  });

  it("request 遇到 2xx 非 JSON 响应时应拒绝而不能当作成功", async () => {
    // 代理/网关可能返回 200 + HTML 错误页；若被当成功，list() 会把云端判空并触发全量覆盖
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => {
        throw new SyntaxError("Unexpected token '<'");
      },
    });
    vi.stubGlobal("fetch", fetchMock);
    const fs = new BaiduFileSystem("/apps", "token");

    await expect(fs.request("https://pan.baidu.com/rest/2.0/xpan/file?method=list")).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("create should normalize double slashes in paths", async () => {
    const fs = new BaiduFileSystem("/apps//ScriptCat", "token");

    const writer = await fs.create("dir//file.user.js");

    expect((writer as any).path).toBe("/apps/ScriptCat/dir/file.user.js");
  });

  it("delete should normalize double slashes in filelist payload", async () => {
    const fs = new BaiduFileSystem("/apps//ScriptCat", "token");
    const request = vi.spyOn(fs, "request").mockResolvedValue({ errno: 0 });

    await fs.delete("dir//file.user.js");

    const [, config] = request.mock.calls[0];
    expect((config as RequestInit).body).toBe(
      `async=0&filelist=${encodeURIComponent(JSON.stringify(["/apps/ScriptCat/dir/file.user.js"]))}`
    );
  });

  it("创建目录遇到明确已存在 errno 时才标记为冲突", async () => {
    const fs = new BaiduFileSystem("/apps", "token");
    vi.spyOn(fs, "request").mockResolvedValue({ errno: 31061, errmsg: "file already exists" });

    await expect(fs.createDir("ScriptCat")).rejects.toMatchObject({
      provider: "baidu",
      code: "31061",
      conflict: true,
    });
  });

  it("创建目录遇到普通 errno 时不能误标记为冲突", async () => {
    const fs = new BaiduFileSystem("/apps", "token");
    vi.spyOn(fs, "request").mockResolvedValue({ errno: 2, errmsg: "access denied" });

    await expect(fs.createDir("ScriptCat")).rejects.toMatchObject({
      provider: "baidu",
      code: "2",
      conflict: false,
    });
  });

  it("写入预创建失败时保留普通 errno 的非冲突语义", async () => {
    const fs = new BaiduFileSystem("/apps", "token");
    vi.spyOn(fs, "request").mockResolvedValue({ errno: 2, errmsg: "access denied" });
    const writer = await fs.create("dir/file.user.js");

    await expect(writer.write("code")).rejects.toMatchObject({
      provider: "baidu",
      code: "2",
      conflict: false,
    });
  });

  it("写入时预创建请求应走 https，避免 access_token 明文传输", async () => {
    const fs = new BaiduFileSystem("/apps", "token");
    const request = vi.spyOn(fs, "request").mockResolvedValue({ errno: 2, errmsg: "access denied" });
    const writer = await fs.create("dir/file.user.js");

    await expect(writer.write("code")).rejects.toMatchObject({ provider: "baidu" });
    expect(request.mock.calls[0][0]).toMatch(/^https:\/\/pan\.baidu\.com\/rest\/2\.0\/xpan\/file\?method=precreate&/);
  });

  it("读取文件元数据缺失时应抛出 typed not found 错误", async () => {
    const fs = new BaiduFileSystem("/apps", "token");
    vi.spyOn(fs, "request").mockResolvedValue({ errno: -9, errmsg: "file not found" });
    const reader = await fs.open({
      fsid: 123,
      name: "missing.user.js",
      path: "/apps",
      size: 0,
      digest: "",
      createtime: 0,
      updatetime: 0,
    });

    await expect(reader.read("string")).rejects.toSatisfy(isNotFoundError);
  });

  describe("下载文件内容时 dlink 返回 HTTP 错误", () => {
    const readWithDlinkResponse = async (response: Response) => {
      const fs = new BaiduFileSystem("/apps", "token");
      vi.spyOn(fs, "request").mockResolvedValue({ errno: 0, list: [{ dlink: "https://d.pcs.baidu.com/file?x=1" }] });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      const reader = await fs.open({
        name: "file.user.js",
        path: "/apps",
        size: 0,
        digest: "",
        createtime: 0,
        updatetime: 0,
        fsid: 1,
      });
      return reader.read("string");
    };

    it.each([
      [429, { rateLimit: true, retryable: true }],
      [500, { rateLimit: false, retryable: true }],
      [403, { rateLimit: false, retryable: false }],
      [404, { notFound: true, retryable: false }],
    ])("HTTP %i 应抛出 typed 错误，不能把错误页当成文件内容", async (status, expected) => {
      await expect(readWithDlinkResponse(new Response("<html>error</html>", { status }))).rejects.toMatchObject({
        provider: "baidu",
        status,
        ...expected,
      });
    });

    it("2xx 时返回文件内容", async () => {
      await expect(readWithDlinkResponse(new Response("content", { status: 200 }))).resolves.toBe("content");
    });
  });
});
