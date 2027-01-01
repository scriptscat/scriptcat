import { initTestEnv } from "@Tests/utils";
import { ResourceService } from "./resource";
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Group } from "@Packages/message/server";
import type { IMessageQueue } from "@Packages/message/message_queue";
import { parseUrlSRI } from "./utils";
import type { TDeleteScript } from "../queue";
import type { Script } from "@App/app/repo/scripts";
import { SCRIPT_RUN_STATUS_COMPLETE, SCRIPT_STATUS_ENABLE, SCRIPT_TYPE_NORMAL } from "@App/app/repo/scripts";
import { RESOURCE_CHUNK_BYTES, RESOURCE_LIST_PAGE_SIZE, type Resource } from "@App/app/repo/resource";

initTestEnv();

// mock fetch
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const originalFileReader = globalThis.FileReader;

// 创建文本 blob 和二进制 blob 的辅助函数
function textBlob(content: string, contentType = "text/plain") {
  return new Blob([content], { type: contentType });
}

function binaryBlob(bytes: number[]) {
  return new Blob([new Uint8Array(bytes)], { type: "application/octet-stream" });
}

function mockResponse(blob: Blob, status = 200, contentType?: string) {
  return {
    status,
    blob: () => Promise.resolve(blob),
    headers: new Headers(contentType ? { "content-type": contentType } : {}),
  } as unknown as Response;
}

function normalScript(uuid: string, metadata: Script["metadata"]): Script {
  return {
    uuid,
    name: uuid,
    namespace: "test",
    metadata,
    type: SCRIPT_TYPE_NORMAL,
    status: SCRIPT_STATUS_ENABLE,
    sort: 0,
    runStatus: SCRIPT_RUN_STATUS_COMPLETE,
    createtime: Date.now(),
    checktime: 0,
  } as Script;
}

function resourceModel(url: string, content: string, updatetime = Date.now()): Resource {
  return {
    url,
    content,
    contentType: "text/plain",
    hash: {
      md5: "mock-md5",
      sha1: "",
      sha256: "",
      sha384: "",
      sha512: "",
    },
    base64: btoa(content),
    link: { "old-script": true },
    type: "resource",
    createtime: updatetime,
    updatetime,
  };
}

describe("ResourceService - createResourceByUrlFetch", () => {
  let service: ResourceService;

  beforeEach(() => {
    vi.clearAllMocks();
    const mockGroup = {} as Group;
    const mockMQ = {} as IMessageQueue;
    service = new ResourceService(mockGroup, mockMQ);
    // calculateHash 不影响核心逻辑，直接 mock
    vi.spyOn(service, "calculateHash").mockResolvedValue({
      md5: "mock-md5",
      sha1: "",
      sha256: "",
      sha384: "",
      sha512: "",
    });
  });

  it("加载文本资源(require)时应设置 content", async () => {
    const jsCode = "console.log('hello');";
    mockFetch.mockResolvedValue(mockResponse(textBlob(jsCode), 200, "application/javascript; charset=utf-8"));

    const res = await service.createResourceByUrlFetch(parseUrlSRI("https://example.com/lib.js"), "require");

    expect(res.url).toBe("https://example.com/lib.js");
    expect(res.content).toBeTruthy();
    expect(res.contentType).toBe("application/javascript");
    expect(res.base64).toBeTruthy();
    expect(res.type).toBe("require");
    expect(res.updatetime).toEqual(expect.any(Number));
  });

  it("加载文本资源(resource)时应通过 blob.text() 设置 content", async () => {
    const text = "plain text content";
    mockFetch.mockResolvedValue(mockResponse(textBlob(text), 200, "text/plain"));

    const res = await service.createResourceByUrlFetch(parseUrlSRI("https://example.com/data.txt"), "resource");

    expect(res.content).toBe(text);
    expect(res.type).toBe("resource");
  });

  it("加载二进制资源时 content 应为空", async () => {
    // 包含 null 字节的二进制数据，isText 会返回 false
    const bytes = [0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00];
    mockFetch.mockResolvedValue(mockResponse(binaryBlob(bytes), 200, "image/png"));

    const res = await service.createResourceByUrlFetch(parseUrlSRI("https://example.com/img.png"), "resource");

    expect(res.content).toBe("");
    expect(res.base64).toBeTruthy();
    expect(res.contentType).toBe("image/png");
  });

  it("响应非200时应抛出异常", async () => {
    mockFetch.mockResolvedValue(mockResponse(textBlob(""), 404));

    await expect(service.createResourceByUrlFetch(parseUrlSRI("https://example.com/404"), "require")).rejects.toThrow(
      "resource response status not 200: 404"
    );
  });

  it("没有 content-type 时应默认为 application/octet-stream", async () => {
    mockFetch.mockResolvedValue(mockResponse(textBlob("data"), 200));

    const res = await service.createResourceByUrlFetch(parseUrlSRI("https://example.com/noct"), "resource");

    expect(res.contentType).toBe("application/octet-stream");
  });

  it("已下载成功的远程资源在24小时内不应重复 fetch", async () => {
    const url = "https://example.com/cache-ttl.js";
    const script = normalScript("resource-cache-ttl-test", { require: [url] });

    mockFetch.mockResolvedValue(mockResponse(textBlob("console.log('cache');"), 200, "application/javascript"));

    await service.updateResourceByTypes(script, ["require"]);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    mockFetch.mockClear();
    await service.updateResourceByTypes(script, ["require"]);

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("多个脚本复用同一 URL 时, TTL 命中也应登记当前脚本的 link", async () => {
    const url = "https://example.com/shared-lib.js";
    const scriptA = normalScript("shared-script-a", { require: [url] });
    const scriptB = normalScript("shared-script-b", { require: [url] });

    mockFetch.mockResolvedValue(mockResponse(textBlob("console.log('shared');"), 200, "application/javascript"));

    // A 安装：实际下载并登记 link
    await service.updateResourceByTypes(scriptA, ["require"]);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // B 安装：24 小时内 TTL 命中，不应重新 fetch
    mockFetch.mockClear();
    await service.updateResourceByTypes(scriptB, ["require"]);
    expect(mockFetch).not.toHaveBeenCalled();

    // 但 B 仍应被登记到该资源的 link，否则删除 A 时会误删仍被 B 使用的资源
    const stored = await service.resourceDAO.get(url);
    expect(stored?.link).toMatchObject({
      "shared-script-a": true,
      "shared-script-b": true,
    });
  });

  it("已过期的远程资源应重新 fetch 并更新内容", async () => {
    const url = "https://example.com/expired.css";
    const script = normalScript("resource-expired-test", { resource: [`expired ${url}`] });
    const oldResource = resourceModel(url, "old", Date.now() - 86_400_000 - 1000);
    vi.spyOn(service, "getResourceModel").mockResolvedValue(oldResource);
    const updateResource = vi.spyOn(service, "updateResource").mockResolvedValue({
      ...oldResource,
      content: "new",
      updatetime: Date.now(),
    });

    await service.updateResourceByTypes(script, ["resource"]);

    expect(updateResource).toHaveBeenCalledWith(script.uuid, expect.objectContaining({ url }), "resource", oldResource);
  });

  it("file 协议资源即使未过期也应尝试更新", async () => {
    const url = "file:///tmp/scriptcat-resource.txt";
    const script = normalScript("resource-file-test", { resource: [`localFile ${url}`] });
    const oldResource = resourceModel(url, "old");
    vi.spyOn(service, "getResourceModel").mockResolvedValue(oldResource);
    const updateResource = vi.spyOn(service, "updateResource").mockResolvedValue({
      ...oldResource,
      content: "new",
      updatetime: Date.now(),
    });

    await service.updateResourceByTypes(script, ["resource"]);

    expect(updateResource).toHaveBeenCalledWith(script.uuid, expect.objectContaining({ url }), "resource", oldResource);
  });

  describe("重新读取 file 协议资源", () => {
    const url = "file:///tmp/scriptcat-lib.js";
    const stored = (sha512: string): Resource => {
      const resource = resourceModel(url, "old", 1000);
      return { ...resource, base64: "", link: { user: true }, hash: { ...resource.hash, sha512 } };
    };
    const fetched = (content: string, sha512: string): Resource => {
      const resource = resourceModel(url, content, 2000);
      return { ...resource, link: {}, hash: { ...resource.hash, sha512 } };
    };

    const withHash = (hash: object) => ({ ...stored("a"), hash: { ...stored("a").hash, ...hash } }) as Resource;

    const withIntegrity = (resource: Resource): Resource => {
      const { md5, sha1, sha256, sha384, sha512 } = resource.hash;
      return { ...resource, hash: { ...resource.hash, integrity: { md5, sha1, sha256, sha384, sha512 } } };
    };

    const update = (uuid: string, oldResource: Resource) =>
      service.updateResource(uuid, parseUrlSRI(url), "require", oldResource);

    it("内容没变时不写回存储，返回的记录与存储一致", async () => {
      await service.resourceDAO.save(stored("a"));
      vi.spyOn(service, "createResourceByUrlFetch").mockResolvedValue(fetched("old", "a"));
      const save = vi.spyOn(service.resourceDAO, "save");

      const res = await update("user", stored("a"));

      expect(res).toEqual(await service.resourceDAO.get(url));
      expect(res).toMatchObject({ content: "old", updatetime: 1000 });
      expect(save).not.toHaveBeenCalled();
    });

    it.each([
      ["内容改变", "user", stored("a"), fetched("new", "b")],
      ["脚本尚未登记引用", "other", stored("a"), fetched("old", "a")],
      ["旧记录的校验值不完整", "user", withHash({ md5: "" }), fetched("old", "a")],
      ["旧记录的 SRI 校验值不完整", "user", withHash({ integrity: {} }), withIntegrity(fetched("old", "a"))],
      ["旧记录仍带有 base64 副本", "user", { ...stored("a"), base64: btoa("old") }, fetched("old", "a")],
    ])("%s时写入存储", async (_label, uuid, oldResource, resource) => {
      await service.resourceDAO.save(oldResource);
      vi.spyOn(service, "createResourceByUrlFetch").mockResolvedValue(resource);
      const save = vi.spyOn(service.resourceDAO, "save");

      await update(uuid, oldResource);

      expect(save).toHaveBeenCalledOnce();
    });

    // 读取文件期间其它操作可能改动同一条记录。返回值会用于列出大小，随后按存储中的记录分块下载，两者必须一致
    it.each([
      ["改成等长的其它内容", () => service.resourceDAO.save({ ...stored("b"), content: "xyz" })],
      ["删除", () => service.resourceDAO.delete(url)],
      ["移除本脚本的引用", () => service.resourceDAO.save({ ...stored("a"), link: { another: true } })],
    ])("读取期间记录被%s时，存储与返回的内容一致", async (_label, change) => {
      await service.resourceDAO.save(stored("a"));
      vi.spyOn(service, "createResourceByUrlFetch").mockImplementation(async () => {
        await change();
        return fetched("old", "a");
      });

      const res = await update("user", stored("a"));

      const saved = await service.resourceDAO.get(url);
      expect(res).toMatchObject({ content: "old", hash: { sha512: "a" } });
      expect(saved).toMatchObject({ content: "old", hash: { sha512: "a" }, link: { user: true } });
    });

    it("读取期间其它脚本登记的引用不会丢失", async () => {
      await service.resourceDAO.save(stored("a"));
      vi.spyOn(service, "createResourceByUrlFetch").mockImplementation(async () => {
        await service.resourceDAO.save({ ...stored("a"), link: { user: true, another: true } });
        return fetched("old", "a");
      });

      const res = await update("user", stored("a"));

      expect(res?.link).toEqual({ user: true, another: true });
      expect((await service.resourceDAO.get(url))?.link).toEqual({ user: true, another: true });
    });

    it("去除 base64 副本失败时仍返回读取到的资源", async () => {
      await service.resourceDAO.save(stored("a"));
      vi.spyOn(service, "createResourceByUrlFetch").mockResolvedValue(fetched("old", "a"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.stubGlobal(
        "FileReader",
        class {
          result = null;
          onloadend?: () => void;
          readAsDataURL() {
            queueMicrotask(() => this.onloadend?.());
          }
        }
      );

      try {
        expect(await update("user", stored("a"))).toMatchObject({ content: "old", hash: { sha512: "a" } });
        expect(warn).toHaveBeenCalledOnce();
      } finally {
        vi.stubGlobal("FileReader", originalFileReader);
        warn.mockRestore();
      }
    });
  });

  it("已有旧资源时下载失败应返回旧资源", async () => {
    const url = "https://example.com/fallback.css";
    const oldResource = resourceModel(url, "old-content");
    vi.spyOn(service, "createResourceByUrlFetch").mockRejectedValue(new Error("network failed"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const loggerError = vi.spyOn(service.logger, "error").mockImplementation(() => {});

    try {
      const res = await service.updateResource("resource-fallback-test", parseUrlSRI(url), "resource", oldResource);

      expect(res).toBe(oldResource);
    } finally {
      loggerError.mockRestore();
      consoleError.mockRestore();
    }
  });
});

describe("ResourceService - getResource", () => {
  let service: ResourceService;

  beforeEach(() => {
    vi.clearAllMocks();
    const mockGroup = {} as Group;
    const mockMQ = {} as IMessageQueue;
    service = new ResourceService(mockGroup, mockMQ);
  });

  it("缓存命中且未过期时应返回旧资源并不触发更新", async () => {
    const url = "https://example.com/cached.js";
    const oldResource = resourceModel(url, "cached");
    vi.spyOn(service, "getResourceModel").mockResolvedValue(oldResource);
    const updateResource = vi.spyOn(service, "updateResource");
    const resourceDAOUpdate = vi.spyOn(service.resourceDAO, "update").mockResolvedValue({
      ...oldResource,
      link: { ...oldResource.link, "new-script": true },
    });

    const res = await service.getResource("old-script", url, "require");

    expect(res).toBe(oldResource);
    expect(updateResource).not.toHaveBeenCalled();
    expect(resourceDAOUpdate).not.toHaveBeenCalled();
  });

  it("缓存命中且未过期时应补登记当前 uuid 的 link", async () => {
    const url = "https://example.com/shared.js";
    await service.resourceDAO.save(resourceModel(url, "shared"));

    const res = await service.getResource("new-script", url, "require");

    const link = { "old-script": true, "new-script": true };
    expect(res).toMatchObject({ content: "shared", link });
    expect((await service.resourceDAO.get(url))?.link).toEqual(link);
  });

  it("缓存中为空资源记录时应返回 undefined 且不重复更新", async () => {
    const url = "https://example.com/failed.js";
    const oldResource = {
      ...resourceModel(url, ""),
      contentType: "",
    };
    vi.spyOn(service, "getResourceModel").mockResolvedValue(oldResource);
    const updateResource = vi.spyOn(service, "updateResource");

    const res = await service.getResource("new-script", url, "require");

    expect(res).toBeUndefined();
    expect(updateResource).not.toHaveBeenCalled();
  });

  it("forceUpdate 为 true 时应复用 updateResource 更新资源", async () => {
    const url = "https://example.com/force.js";
    const oldResource = resourceModel(url, "old");
    const updatedResource = {
      ...oldResource,
      content: "new",
      link: { ...oldResource.link, "new-script": true },
    };
    vi.spyOn(service, "getResourceModel").mockResolvedValue(oldResource);
    const updateResource = vi.spyOn(service, "updateResource").mockResolvedValue(updatedResource);

    const res = await service.getResource("new-script", url, "require", true);

    expect(updateResource).toHaveBeenCalledWith("new-script", expect.objectContaining({ url }), "require", oldResource);
    expect(res).toBe(updatedResource);
  });

  it("缓存缺失且非 forceUpdate 时应返回 undefined", async () => {
    const url = "https://example.com/missing.js";
    vi.spyOn(service, "getResourceModel").mockResolvedValue(undefined);
    const updateResource = vi.spyOn(service, "updateResource");

    const res = await service.getResource("new-script", url, "require");

    expect(res).toBeUndefined();
    expect(updateResource).not.toHaveBeenCalled();
  });

  it("缓存已过期时应复用 updateResource 更新资源", async () => {
    const url = "https://example.com/expired.js";
    const oldResource = resourceModel(url, "old", Date.now() - 86_400_000 - 1000);
    const updatedResource = {
      ...oldResource,
      content: "new",
      updatetime: Date.now(),
    };
    vi.spyOn(service, "getResourceModel").mockResolvedValue(oldResource);
    const updateResource = vi.spyOn(service, "updateResource").mockResolvedValue(updatedResource);

    const res = await service.getResource("new-script", url, "require");

    expect(updateResource).toHaveBeenCalledWith("new-script", expect.objectContaining({ url }), "require", oldResource);
    expect(res).toBe(updatedResource);
  });

  it("file 协议资源即使未过期也应复用 updateResource 更新资源", async () => {
    const url = "file:///tmp/require.js";
    const oldResource = resourceModel(url, "old");
    const updatedResource = {
      ...oldResource,
      content: "new",
      updatetime: Date.now(),
    };
    vi.spyOn(service, "getResourceModel").mockResolvedValue(oldResource);
    const updateResource = vi.spyOn(service, "updateResource").mockResolvedValue(updatedResource);

    const res = await service.getResource("new-script", url, "require");

    expect(updateResource).toHaveBeenCalledWith("new-script", expect.objectContaining({ url }), "require", oldResource);
    expect(res).toBe(updatedResource);
  });

  it("forceUpdate 拉取失败且无有效旧资源时应返回 undefined 而非空占位", async () => {
    const url = "file:///tmp/missing-force.js";
    const emptyResource: Resource = {
      ...resourceModel(url, ""),
      contentType: "",
      base64: "",
    };
    vi.spyOn(service, "getResourceModel").mockResolvedValue(undefined);
    vi.spyOn(service, "updateResource").mockResolvedValue(emptyResource);

    const res = await service.getResource("new-script", url, "require", true);

    expect(res).toBeUndefined();
  });
});

describe("ResourceService - getResourceByTypes", () => {
  let service: ResourceService;

  beforeEach(() => {
    vi.clearAllMocks();
    const mockGroup = {} as Group;
    const mockMQ = {} as IMessageQueue;
    service = new ResourceService(mockGroup, mockMQ);
  });

  it("命名 @resource 的 file:/// path 应按 path 判断并立即更新", async () => {
    // @resource 两段式写法 "key file:///..."，mdValue 本身不以 file:/// 开头，
    // 必须按解析出的 path 判断，才能对本地文件走「每次读取都更新」而非命中缓存。
    const url = "file:///tmp/local.txt";
    const oldResource = resourceModel(url, "old");
    const freshResource = resourceModel(url, "local");
    vi.spyOn(service, "getResourceModel").mockResolvedValue(oldResource);
    const updateSpy = vi.spyOn(service, "updateResource").mockResolvedValue(freshResource);

    const [res] = await service.getResourceByTypes(normalScript("script-1", { resource: [`data ${url}`] }), [
      "resource",
    ]);

    expect(updateSpy).toHaveBeenCalledWith("script-1", expect.objectContaining({ url }), "resource", oldResource);
    expect(res.data).toBe(freshResource);
  });

  it.each(["data", "data https://example.com/data.txt extra", " data https://example.com/data.txt"])(
    "非法 @resource 声明 %j 不应产生资源或下载",
    async (metadataValue) => {
      const updateSpy = vi.spyOn(service, "updateResource");

      const [res] = await service.getResourceByTypes(normalScript("script-invalid", { resource: [metadataValue] }), [
        "resource",
      ]);

      expect(res).toEqual({});
      expect(updateSpy).not.toHaveBeenCalled();
    }
  );

  it("按资源类别保留相同 key 的独立来源", async () => {
    const sharedKey = "https://example.com/shared";
    const requireResource = resourceModel(sharedKey, "library content");
    const cssResource = resourceModel(sharedKey, "body { color: red; }");
    const namedResource = resourceModel("https://example.com/data.txt", "resource content");
    vi.spyOn(service, "getResourceByTypes").mockResolvedValue([
      { [sharedKey]: requireResource },
      { [sharedKey]: cssResource },
      { [sharedKey]: namedResource },
    ]);

    const resourceByType = await service.getScriptResourceValueByType(
      normalScript("script-collision", {
        require: [sharedKey],
        "require-css": [sharedKey],
        resource: [`${sharedKey} https://example.com/data.txt`],
      })
    );

    expect(resourceByType.require[sharedKey]).toBe(requireResource);
    expect(resourceByType["require-css"][sharedKey]).toBe(cssResource);
    expect(resourceByType.resource[sharedKey]).toBe(namedResource);
  });

  it("file:/// 资源拉取失败时不返回空占位记录，但仍在 DAO 中记录占位 (#1902)", async () => {
    const url = "file:///D:/dev/m3u8_detector.user.js";
    vi.spyOn(service, "createResourceByUrlFetch").mockRejectedValue(
      new Error("resource fetch failed: Failed to fetch")
    );
    const loggerError = vi.spyOn(service.logger, "error").mockImplementation(() => {});

    try {
      const script = normalScript("script-file-fail", { require: [url] });
      // 首次拉取失败（无旧缓存）
      const [first] = await service.getResourceByTypes(script, ["require"]);
      expect(first).toEqual({});
      const stored = await service.resourceDAO.get(url);
      expect(stored?.contentType).toBe("");

      // 再次拉取失败（DAO 已有空占位缓存，file:/// 仍会重试）
      const [second] = await service.getResourceByTypes(script, ["require"]);
      expect(second).toEqual({});
    } finally {
      loggerError.mockRestore();
    }
  });

  it("首次未缓存的远程资源拉取失败时也不应返回空占位记录", async () => {
    const url = "https://example.com/unreachable-first-try.js";
    vi.spyOn(service, "createResourceByUrlFetch").mockRejectedValue(
      new Error("resource fetch failed: Failed to fetch")
    );
    const loggerError = vi.spyOn(service.logger, "error").mockImplementation(() => {});

    try {
      const [res] = await service.getResourceByTypes(normalScript("script-remote-fail", { require: [url] }), [
        "require",
      ]);

      expect(res).toEqual({});
      const stored = await service.resourceDAO.get(url);
      expect(stored?.contentType).toBe("");
    } finally {
      loggerError.mockRestore();
    }
  });
});

// 生产环境的 base64 是 blobToBase64 产出的 data URI，resourceModel 的 btoa(content) 不是这种形式
function dataUriResource(): Resource {
  return {
    ...resourceModel("https://example.com/logo.png", ""),
    contentType: "image/png",
    base64: "data:image/png;base64,iVBORw0KGgr/AQ==",
  };
}

describe("ResourceService - 新下载的资源也校验 SRI", () => {
  const CODE = "lib()";
  let service: ResourceService;
  let url: string;
  let integrity: string;
  let n = 0;

  beforeEach(async () => {
    vi.clearAllMocks();
    service = new ResourceService({} as Group, {} as IMessageQueue);
    url = `https://example.com/sri-${n++}.js`;
    mockFetch.mockImplementation(async () => mockResponse(textBlob(CODE), 200, "text/javascript"));
    integrity = (await service.calculateHash(textBlob(CODE))).sha256;
  });

  const load = async (hash: string) => {
    const key = `${url}#sha256=${hash}`;
    const [res] = await service.getResourceByTypes(normalScript("sri", { require: [key] }), ["require"]);
    return res[key].content;
  };

  it("没有记录而即时下载时，校验不通过的内容第一次就不会交给脚本", async () => {
    const first = await load("0".repeat(64));
    expect(first).toContain("SRI error");
    expect(await load("0".repeat(64))).toBe(first);
  });

  it("校验通过时返回下载的内容", async () => {
    expect(await load(integrity)).toBe(CODE);
  });

  it("强制更新后返回的内容也经过校验", async () => {
    const res = await service.getResource("sri", `${url}#sha256=${"0".repeat(64)}`, "require", true);
    expect(res?.content).toContain("SRI error");
  });

  it("保存的是原内容，不影响以正确 hash 引用同一 URL 的脚本", async () => {
    await load("0".repeat(64));
    expect((await service.resourceDAO.get(url))?.content).toBe(CODE);
    expect(await load(integrity)).toBe(CODE);
  });
});

describe("ResourceService - resource list and chunks", () => {
  let service: ResourceService;
  const listScript = (resources: Record<string, string>) =>
    normalScript("old-script", { resource: Object.entries(resources).map(([name, url]) => `${name} ${url}`) });

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ResourceService({} as Group, {} as IMessageQueue);
  });

  it("returns paged resource metadata without transferring content or base64", async () => {
    const resource = { ...resourceModel("https://example.com/data.txt", "text"), content: "你好", base64: "" };
    await service.resourceDAO.save(resource);

    const page = await service.getScriptResourcePage(listScript({ alias: resource.url }), 0, 1);

    expect(page).toEqual({
      items: [
        {
          key: "alias",
          url: resource.url,
          type: resource.type,
          contentType: resource.contentType,
          byteSize: new TextEncoder().encode(resource.content).byteLength,
        },
      ],
      offset: 0,
      limit: 1,
      total: 1,
      nextOffset: undefined,
    });
    expect(page.items[0]).not.toHaveProperty("content");
    expect(page.items[0]).not.toHaveProperty("base64");
  });

  it("returns a bounded UTF-8 byte range as raw base64", async () => {
    const resource = { ...resourceModel("https://example.com/data.txt", "text"), content: "你好abc", base64: "" };
    vi.spyOn(service.resourceDAO, "get").mockResolvedValue(resource);

    const chunk = await service.getResourceChunk({
      uuid: "old-script",
      url: resource.url,
      offset: 1,
      length: 4,
    });

    expect(chunk).toMatchObject({ url: resource.url, offset: 1, length: 4, total: 9 });
    expect([...Uint8Array.from(atob(chunk.base64), (char) => char.charCodeAt(0))]).toEqual([0xbd, 0xa0, 0xe5, 0xa5]);
  });

  it("measures data-URI byteSize without decoding the full resource", async () => {
    const logo = dataUriResource();
    await service.resourceDAO.save(logo);
    const decode = vi.spyOn(globalThis, "atob");

    try {
      const page = await service.getScriptResourcePage(listScript({ logo: logo.url }), 0, 1);

      expect(page.items[0]).toMatchObject({ key: "logo", contentType: "image/png", byteSize: 10 });
      expect(decode).not.toHaveBeenCalled();
    } finally {
      decode.mockRestore();
    }
  });

  it("slices a data-URI base64 resource by decoded byte offsets", async () => {
    const resource = dataUriResource();
    vi.spyOn(service.resourceDAO, "get").mockResolvedValue(resource);

    const chunk = await service.getResourceChunk({ uuid: "old-script", url: resource.url, offset: 2, length: 4 });

    expect(chunk).toMatchObject({ offset: 2, length: 4, total: 10, base64: "TkcNCg==" });
  });

  it("decodes only the base64 range needed for a partial chunk", async () => {
    const sourceBytes = Uint8Array.from({ length: 25 }, (_, index) => index);
    const sourceBinary = String.fromCharCode(...sourceBytes);
    const encoded = btoa(sourceBinary);
    const resource = { ...dataUriResource(), base64: `data:image/png;base64,${encoded}` };
    vi.spyOn(service.resourceDAO, "get").mockResolvedValue(resource);
    const decode = vi.spyOn(globalThis, "atob");

    try {
      const chunk = await service.getResourceChunk({ uuid: "old-script", url: resource.url, offset: 22, length: 3 });

      expect(chunk).toMatchObject({
        offset: 22,
        length: 3,
        total: sourceBytes.length,
        base64: btoa(sourceBinary.slice(22, 25)),
      });
      expect(decode).toHaveBeenCalledWith(encoded.slice(28, 36));
      expect(decode).not.toHaveBeenCalledWith(encoded);
    } finally {
      decode.mockRestore();
    }
  });

  it("keeps advancing nextOffset until the last page", async () => {
    const first = { ...resourceModel("https://example.com/a.txt", "a"), base64: "" };
    const second = { ...resourceModel("https://example.com/b.txt", "b"), base64: "" };
    await Promise.all([first, second].map((resource) => service.resourceDAO.save(resource)));
    const script = listScript({ a: first.url, b: second.url });

    const page0 = await service.getScriptResourcePage(script, 0, 1);
    const page1 = await service.getScriptResourcePage(script, page0.nextOffset!, 1);

    expect(page0).toMatchObject({ offset: 0, total: 2, nextOffset: 1 });
    expect(page0.items.map((item) => item.url)).toEqual([first.url]);
    expect(page1).toMatchObject({ offset: 1, total: 2, nextOffset: undefined });
    expect(page1.items.map((item) => item.url)).toEqual([second.url]);
  });

  // 完整性校验失败时执行的是一段警告代码，不能拿它当作资源的大小，否则预览与下载会因大小不符而报错（#1920）
  it("完整性校验失败的资源，列表大小与分块下载的大小一致", async () => {
    const url = "https://example.com/sri.js";
    await service.resourceDAO.save({ ...resourceModel(url, "abc"), base64: "" });
    const script = normalScript("old-script", { require: [`${url}#md5=0123456789abcdef0123456789abcdef`] });

    const [{ require }, page] = await Promise.all([
      service.getScriptResourceValueByType(script),
      service.getScriptResourcePage(script),
    ]);
    const chunk = await service.getResourceChunk({ uuid: "old-script", url, offset: 0, length: 100 });

    expect(Object.values(require)[0].content).toContain("SRI error");
    expect(page.items.map(({ byteSize }) => byteSize)).toEqual([3]);
    expect(chunk).toMatchObject({ total: 3, base64: btoa("abc") });
  });

  it("类型取自当前脚本的声明，不受共用同一 URL 的其他脚本影响", async () => {
    const url = "https://example.com/shared-type.js";
    await service.resourceDAO.save({ ...resourceModel(url, "a"), type: "resource" });

    const page = await service.getScriptResourcePage(normalScript("old-script", { require: [url] }));

    expect(page.items.map(({ type }) => type)).toEqual(["require"]);
  });

  it("每页只读取本页的资源，读取完成的先后不影响顺序", async () => {
    const urls = Array.from({ length: 5 }, (_, i) => `https://example.com/order-${i}.js`);
    await Promise.all(urls.map((url) => service.resourceDAO.save({ ...resourceModel(url, url), type: "require" })));
    const read = service.resourceDAO.get.bind(service.resourceDAO);
    let calls = 0;
    const get = vi.spyOn(service.resourceDAO, "get").mockImplementation(async (url) => {
      // 越晚发起的读取越早完成
      await new Promise((resolve) => setTimeout(resolve, 20 - 3 * calls++));
      return read(url);
    });
    const script = normalScript("old-script", { require: urls });

    const first = await service.getScriptResourcePage(script, 0, 3);
    expect(first.items.map(({ url }) => url)).toEqual(urls.slice(0, 3));
    expect(get).toHaveBeenCalledTimes(3);
    const second = await service.getScriptResourcePage(script, first.nextOffset, 3);
    expect(second.items.map(({ url }) => url)).toEqual(urls.slice(3));
    expect(get).toHaveBeenCalledTimes(5);

    calls = 0;
    const [required] = await service.getResourceByTypes(script, ["require"]);
    expect(Object.keys(required)).toEqual(urls);
  });

  it("下载失败的资源不列出，也不影响之后的分页", async () => {
    const [failed, ok] = ["https://example.com/list-failed.js", "https://example.com/list-ok.js"];
    await service.resourceDAO.save({ ...resourceModel(failed, ""), contentType: "", base64: "" });
    await service.resourceDAO.save(resourceModel(ok, "ok"));
    const script = normalScript("old-script", { require: [failed, ok] });

    const first = await service.getScriptResourcePage(script, 0, 1);
    expect(first).toMatchObject({ items: [], nextOffset: 1 });
    expect((await service.getScriptResourcePage(script, first.nextOffset, 1)).items.map(({ url }) => url)).toEqual([
      ok,
    ]);
  });

  it("accepts the exact page-size limit and rejects a larger one", async () => {
    const script = normalScript("script-limit", {});

    await expect(service.getScriptResourcePage(script, 0, RESOURCE_LIST_PAGE_SIZE)).resolves.toMatchObject({
      limit: RESOURCE_LIST_PAGE_SIZE,
    });
    await expect(service.getScriptResourcePage(script, 0, RESOURCE_LIST_PAGE_SIZE + 1)).rejects.toThrow(
      /resource list limit must be between/
    );
  });

  it("accepts the exact chunk-size limit and rejects a larger one", async () => {
    const resource = { ...resourceModel("https://example.com/data.txt", "data"), base64: "" };
    vi.spyOn(service.resourceDAO, "get").mockResolvedValue(resource);
    const request = { uuid: "old-script", url: resource.url, offset: 0 };

    await expect(service.getResourceChunk({ ...request, length: RESOURCE_CHUNK_BYTES })).resolves.toMatchObject({
      length: 4,
      total: 4,
    });
    await expect(service.getResourceChunk({ ...request, length: RESOURCE_CHUNK_BYTES + 1 })).rejects.toThrow(
      /resource chunk length must be between/
    );
  });

  it("does not expose chunks to a script that does not own the resource", async () => {
    const resource = resourceModel("https://example.com/private.txt", "private");
    vi.spyOn(service.resourceDAO, "get").mockResolvedValue(resource);

    await expect(
      service.getResourceChunk({ uuid: "other-script", url: resource.url, offset: 0, length: 1 })
    ).rejects.toThrow("resource not found");
  });
});

describe("ResourceService - updateResourceByTypes", () => {
  let service: ResourceService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ResourceService({} as Group, {} as IMessageQueue);
  });

  it.each([" https://example.com/payload", "data", "data https://example.com/data.txt extra"])(
    "非法 @resource 声明 %j 不应触发安装下载",
    async (metadataValue) => {
      const updateSpy = vi.spyOn(service, "updateResource");

      await service.updateResourceByTypes(normalScript("invalid-install-resource", { resource: [metadataValue] }), [
        "resource",
      ]);

      expect(updateSpy).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    }
  );
});

describe("ResourceService - importResource", () => {
  let service: ResourceService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ResourceService({} as Group, {} as IMessageQueue);
    vi.spyOn(service, "calculateHash").mockResolvedValue({
      md5: "mock-md5",
      sha1: "",
      sha256: "",
      sha384: "",
      sha512: "",
    });
  });

  it("二进制资源(仅 base64,无 source)也能导入", async () => {
    await service.importResource(
      "u1",
      {
        meta: { name: "img", url: "https://x/img.png", ts: 0, mimetype: "image/png" },
        base64: "data:image/png;base64,aGVsbG8=",
      },
      "resource"
    );
    const saved = await service.resourceDAO.get("https://x/img.png");
    expect(saved).toBeTruthy();
    expect(saved!.contentType).toBe("image/png");
    expect(saved!.link.u1).toBe(true);
  });

  it("文本资源仍按 source 导入", async () => {
    await service.importResource(
      "u2",
      {
        meta: { name: "js", url: "https://x/a.js", ts: 0, mimetype: "application/javascript" },
        source: "console.log(1)",
        base64: "data:application/javascript;base64,Y29uc29sZS5sb2coMSk=",
      },
      "require"
    );
    const saved = await service.resourceDAO.get("https://x/a.js");
    expect(saved!.content).toBe("console.log(1)");
  });

  it("导入时用备份内容替换下载失败留下的空记录，并保留已有的脚本关联 (#1150)", async () => {
    const url = "https://x/failed.js";
    // 下载失败占位记录：contentType 为空
    await service.resourceDAO.save({
      url,
      content: "",
      contentType: "",
      hash: { md5: "", sha1: "", sha256: "", sha384: "", sha512: "" },
      base64: "",
      link: { other: true },
      type: "require",
      createtime: 1,
      updatetime: 1,
    });
    await service.importResource(
      "u3",
      {
        meta: { name: "failed.js", url, ts: 0, mimetype: "application/javascript" },
        source: "console.log(3)",
        base64: "data:application/javascript;base64,Y29uc29sZS5sb2coMyk=",
      },
      "require"
    );
    const saved = await service.resourceDAO.get(url);
    expect(saved!.contentType).toBe("application/javascript");
    expect(saved!.content).toBe("console.log(3)");
    expect(saved!.link).toEqual({ other: true, u3: true });
  });

  it("导入不覆盖已成功下载的资源内容", async () => {
    const url = "https://x/ok.js";
    await service.resourceDAO.save({
      ...resourceModel(url, "console.log('cached')"),
      link: {},
      type: "require",
      createtime: 1,
    });
    await service.importResource(
      "u4",
      {
        meta: { name: "ok.js", url, ts: 0, mimetype: "application/javascript" },
        source: "console.log('backup')",
        base64: "",
      },
      "require"
    );
    const saved = await service.resourceDAO.get(url);
    expect(saved!.content).toBe("console.log('cached')");
    expect(saved!.link.u4).toBe(true);
  });

  describe("与同一 URL 的更新交错", () => {
    const url = "https://x/shared.txt";
    const hash = (md5: string) => ({ md5, sha1: "", sha256: "", sha384: "", sha512: "" });
    const backup = { meta: { name: "shared", url, ts: 1, mimetype: "text/plain" }, source: "backup", base64: "" };
    // UTF-8 旧记录的 base64 是多余的；Latin-1 的 café 无法由 content 还原，base64 会一直保留
    const utf8 = { content: "v1", base64: "data:text/plain;base64,djE=" };
    const latin1 = { content: "café", base64: "data:text/plain;base64,Y2Fm6Q==" };
    const old = { ...resourceModel(url, "v1", 20), link: { a: true }, hash: hash("v1"), createtime: 10 };
    const latest = { content: "v2", base64: "", contentType: "text/css", hash: hash("v2") };

    const updateToV2 = async (onFetch = async () => {}) => {
      vi.spyOn(service, "createResourceByUrlFetch").mockImplementation(async () => {
        await onFetch();
        return {
          ...old,
          ...latest,
          base64: "data:text/css;base64,djI=",
          link: {},
          createtime: 200,
          updatetime: 200,
        };
      });
      const u = parseUrlSRI(url);
      await service.updateResource("a", u, "resource", await service.getResourceModel(u));
    };

    beforeEach(async () => {
      await service.resourceDAO.delete(url);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      ["@resource 的 UTF-8 文本", "resource", utf8, 300, 300],
      ["@require 的 UTF-8 文本", "require", utf8, 300, 300],
      ["非 UTF-8 文本", "resource", latin1, 300, 300],
      ["本机时钟早于最新记录的更新时间", "resource", utf8, 190, 200],
    ] as const)("导入读到旧记录后更新才完成，保留更新后的内容：%s", async (_name, type, stored, now, updatetime) => {
      await service.resourceDAO.save({ ...old, ...stored, type });
      const get = service.resourceDAO.get.bind(service.resourceDAO);
      vi.spyOn(service.resourceDAO, "get").mockImplementationOnce(async (key) => {
        const stale = await get(key);
        await updateToV2();
        return stale;
      });
      vi.spyOn(Date, "now").mockReturnValue(now);

      await service.importResource("b", backup, "resource");

      expect(await service.resourceDAO.get(url)).toEqual({
        ...old,
        ...latest,
        type,
        link: { a: true, b: true },
        createtime: 10,
        updatetime,
      });
    });

    it("更新下载期间完成导入，以更新的内容和时间为准，保留两个引用", async () => {
      await service.resourceDAO.save({ ...old, ...utf8 });

      await updateToV2(async () => {
        await service.importResource("b", backup, "resource");
      });

      expect(await service.resourceDAO.get(url)).toMatchObject({
        ...latest,
        link: { a: true, b: true },
        createtime: 10,
        updatetime: 200,
      });
    });

    it("导入处理备份内容期间首次下载完成，保留下载的内容", async () => {
      vi.mocked(service.calculateHash).mockImplementationOnce(async () => {
        await updateToV2();
        return hash("backup");
      });

      await service.importResource("b", backup, "resource");

      expect(await service.resourceDAO.get(url)).toMatchObject({ ...latest, link: { a: true, b: true } });
    });

    it("导入读到有效记录后记录被删除，改用备份内容新建", async () => {
      await service.resourceDAO.save({ ...old, ...utf8 });
      const get = service.resourceDAO.get.bind(service.resourceDAO);
      vi.spyOn(service.resourceDAO, "get").mockImplementationOnce(async (key) => {
        const stale = await get(key);
        await service.deleteResource(key);
        return stale;
      });

      await service.importResource("b", backup, "resource");

      expect(await service.resourceDAO.get(url)).toMatchObject({ content: "backup", link: { b: true } });
    });
  });
});

describe("ResourceService - base64 存储", () => {
  const url = "https://example.com/shared";
  let service: ResourceService;

  beforeEach(async () => {
    vi.clearAllMocks();
    service = new ResourceService({} as Group, {} as IMessageQueue);
    await service.resourceDAO.delete(url);
  });

  const download = async (type: "require" | "require-css" | "resource", blob: Blob, contentType: string) => {
    mockFetch.mockResolvedValue(mockResponse(blob, 200, contentType));
    const u = parseUrlSRI(url);
    await service.updateResource("script", u, type, await service.getResourceModel(u));
    return (await service.resourceDAO.get(url))!;
  };

  /** 下载、预览和 GM_getResourceURL 最终拿到的字节 */
  const readBytes = async () => {
    const chunk = await service.getResourceChunk({ uuid: "script", url, offset: 0, length: RESOURCE_CHUNK_BYTES });
    return [...atob(chunk.base64)].map((char) => char.charCodeAt(0));
  };

  it.each(["require", "require-css", "resource"] as const)(
    "@%s 的 UTF-8 文本只保存 content，仍能还原出原始字节",
    async (type) => {
      const text = "/* 你好 😀 */";
      const saved = await download(type, textBlob(text), "text/plain; charset=utf-8");

      expect(saved.content).toBe(text);
      expect(saved.base64).toBe("");
      expect(await readBytes()).toEqual([...new TextEncoder().encode(text)]);
    }
  );

  it("@resource 带 BOM 的文本还原不出原始字节，保留 base64", async () => {
    const bytes = [0xef, 0xbb, 0xbf, 0x68, 0x69];
    const saved = await download("resource", binaryBlob(bytes), "text/plain");

    expect(saved.content).toBe("hi");
    expect(await readBytes()).toEqual(bytes);
  });

  it.each(["require", "resource"] as const)("@%s 指向二进制内容时保留 base64", async (type) => {
    const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d];
    const saved = await download(type, binaryBlob(bytes), "image/png");

    expect(saved.content).toBe("");
    expect(await readBytes()).toEqual(bytes);
  });

  it("@require 不是 UTF-8 时 content 还原不出原始字节，保留 base64", async () => {
    // GBK 编码的 "// 你好"
    const gbk = [0x2f, 0x2f, 0x20, 0xc4, 0xe3, 0xba, 0xc3];
    const saved = await download("require", binaryBlob(gbk), "text/javascript; charset=gbk");

    expect(saved.content).toBe("// 你好");
    expect(await readBytes()).toEqual(gbk);
  });

  // 资源按 URL 共用，保存的内容不能取决于哪种声明先下载（#1920）
  it.each([
    ["require", "resource"],
    ["resource", "require"],
  ] as const)("同一 URL 先后以 @%s、@%s 使用，保存结果相同", async (first, second) => {
    await download(first, textBlob("v1"), "text/plain");
    const saved = await download(second, textBlob("v2"), "text/plain");

    expect(saved).toMatchObject({ content: "v2", base64: "" });
    expect(await readBytes()).toEqual([...new TextEncoder().encode("v2")]);
  });

  it.each(["require", "resource"] as const)("从备份导入 @%s 时不保存重复的 base64", async (type) => {
    const target = `https://example.com/backup-${type}`;
    await service.importResource(
      "script",
      {
        meta: { name: "a", url: target, ts: 0, mimetype: "text/plain" },
        source: "hello",
        base64: "data:text/plain;base64,aGVsbG8=",
      },
      type
    );

    expect(await service.resourceDAO.get(target)).toMatchObject({ content: "hello", base64: "" });
  });
});

describe("ResourceService - 多个脚本共用资源", () => {
  const seed = (service: ResourceService, url: string, link: Resource["link"]) =>
    service.resourceDAO.save({ ...resourceModel(url, url), link });
  const linkOf = async (service: ResourceService, url: string) => (await service.resourceDAO.get(url))?.link;

  it("同时登记引用时不会互相覆盖", async () => {
    const service = new ResourceService({} as Group, {} as IMessageQueue);
    const url = "https://shared.example.com/concurrent.js";
    await seed(service, url, { a: true });

    await Promise.all([service.getResource("b", url, "require"), service.getResource("c", url, "require")]);

    expect(await linkOf(service, url)).toEqual({ a: true, b: true, c: true });
  });

  it("重新下载期间其它脚本登记的引用会保留", async () => {
    const service = new ResourceService({} as Group, {} as IMessageQueue);
    const url = "https://shared.example.com/refetch.js";
    await seed(service, url, { a: true });
    const fetched = resourceModel(url, "new content");
    vi.spyOn(service, "createResourceByUrlFetch").mockImplementation(async () => {
      await service.getResource("b", url, "require");
      return { ...fetched, link: {} };
    });

    await service.getResource("a", url, "require", true);

    expect((await service.resourceDAO.get(url))?.content).toBe("new content");
    expect(await linkOf(service, url)).toEqual({ a: true, b: true });
  });

  it("登记引用期间删除资源，删除后不会被重新写回", async () => {
    const service = new ResourceService({} as Group, {} as IMessageQueue);
    const url = "https://shared.example.com/delete.js";
    await seed(service, url, { a: true });
    const update = service.resourceDAO.update.bind(service.resourceDAO);
    let deleting!: Promise<void>;
    vi.spyOn(service.resourceDAO, "update").mockImplementation(async (key, value) => {
      const set = chrome.storage.local.set.bind(chrome.storage.local) as (...args: any[]) => any;
      vi.spyOn(chrome.storage.local, "set").mockImplementationOnce(((items: unknown, callback: () => void) => {
        // 已读出旧记录、尚未写回时用户点了删除
        deleting = service.deleteResource(url);
        setTimeout(() => set(items, callback), 10);
      }) as any);
      return update(key, value);
    });

    await service.getResource("b", url, "require");
    await deleting;

    expect(await service.resourceDAO.get(url)).toBeUndefined();
  });

  it("批量删除脚本只扫描一次资源，仍被引用的资源保留", async () => {
    let onDelete!: (data: TDeleteScript[]) => Promise<void>;
    const mq = {
      subscribe: (topic: string, handler: typeof onDelete) => {
        if (topic === "deleteScripts") onDelete = handler;
      },
    } as unknown as IMessageQueue;
    const service = new ResourceService({ on: vi.fn() } as unknown as Group, mq);
    service.init();
    const [shared, orphan] = ["https://shared.example.com/keep.js", "https://shared.example.com/drop.js"];
    await seed(service, shared, { x: true, y: true, z: true });
    await seed(service, orphan, { x: true, y: true });
    const find = vi.spyOn(service.resourceDAO, "find");

    await onDelete([{ uuid: "x" }, { uuid: "y" }] as TDeleteScript[]);

    expect(find).toHaveBeenCalledTimes(1);
    expect(await linkOf(service, shared)).toEqual({ z: true });
    expect(await service.resourceDAO.get(orphan)).toBeUndefined();
  });
});
