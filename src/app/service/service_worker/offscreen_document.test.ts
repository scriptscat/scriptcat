import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupOffscreenDocument } from "./offscreen_document";

describe("setupOffscreenDocument", () => {
  let documentExists: boolean;
  let createDocument: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    documentExists = false;
    // 与 Chrome 一致：创建完成前查不到 document，已存在时再次创建会报错
    createDocument = vi.fn(async () => {
      await Promise.resolve();
      if (documentExists) throw new Error("Only a single offscreen document may be created.");
      documentExists = true;
    });
    vi.stubGlobal("chrome", {
      runtime: {
        getURL: (path: string) => `chrome-extension://test/${path}`,
        getContexts: async () => (documentExists ? [{}] : []),
        ContextType: { OFFSCREEN_DOCUMENT: "OFFSCREEN_DOCUMENT" },
      },
      offscreen: { createDocument, Reason: {} },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("并发调用只创建一次，且所有调用都成功", async () => {
    await Promise.all([setupOffscreenDocument(), setupOffscreenDocument(), setupOffscreenDocument()]);

    expect(createDocument).toHaveBeenCalledTimes(1);
  });

  it("document 已存在时不再创建", async () => {
    documentExists = true;

    await setupOffscreenDocument();

    expect(createDocument).not.toHaveBeenCalled();
  });

  it("创建失败时并发调用都得到原因，之后的调用会重新创建", async () => {
    createDocument.mockRejectedValueOnce(new Error("create failed"));

    const results = await Promise.allSettled([setupOffscreenDocument(), setupOffscreenDocument()]);
    expect(results.map((r) => r.status === "rejected" && r.reason.message)).toEqual(["create failed", "create failed"]);

    await setupOffscreenDocument();
    expect(documentExists).toBe(true);
    expect(createDocument).toHaveBeenCalledTimes(2);
  });

  it("创建成功后 document 被关闭，再次调用会重新创建", async () => {
    await setupOffscreenDocument();
    documentExists = false;

    await setupOffscreenDocument();

    expect(documentExists).toBe(true);
    expect(createDocument).toHaveBeenCalledTimes(2);
  });
});
