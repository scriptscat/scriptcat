import { describe, it, expect, vi, beforeEach } from "vitest";
import { SynchronizeService } from "./synchronize";
import { initTestEnv } from "@Tests/utils";
import type FileSystem from "@Packages/filesystem/filesystem";
import type { FileInfo } from "@Packages/filesystem/filesystem";
import { FileSystemError } from "@Packages/filesystem/error";
import type { CloudSyncConfig, SystemConfig } from "@App/pkg/config/config";
import { SCRIPT_STATUS_DISABLE, type ScriptDAO } from "@App/app/repo/scripts";
import { stackAsyncTask } from "@App/pkg/utils/async_queue";
import { md5OfText } from "@App/pkg/utils/crypto";
import FileSystemFactory from "@Packages/filesystem/factory";
import type { RetryOptions } from "@Packages/filesystem/limiter";
import { MockMessage } from "@Packages/message/mock_message";
import { Server } from "@Packages/message/server";
import EventEmitter from "eventemitter3";
import { SynchronizeClient } from "./client";
import { AgentModelRepo } from "@App/app/repo/agent_model";
import ChromeStorage from "@App/pkg/config/chrome_storage";
import { createMockOPFS } from "@App/app/repo/test-helpers";
import { cacheInstance } from "@App/app/cache";
import { ResourceService } from "./resource";
import { createJSZip } from "@App/pkg/utils/jszip-x";
import ZipFileSystem from "@Packages/filesystem/zip/zip";
import { parseBackupZipFile } from "@App/pkg/backup/utils";
import { SCRIPT_STATUS_ENABLE, SCRIPT_TYPE_NORMAL, type Script } from "@App/app/repo/scripts";

initTestEnv();

beforeEach(() => createMockOPFS());

const syncConfig: CloudSyncConfig = {
  enable: true,
  syncDelete: true,
  syncStatus: true,
  filesystem: "webdav",
  params: {},
};

const createFs = (overrides: Partial<FileSystem> = {}): FileSystem =>
  ({
    verify: vi.fn().mockResolvedValue(undefined),
    list: vi.fn().mockResolvedValue([]),
    open: vi.fn(),
    openDir: vi.fn(),
    create: vi.fn().mockResolvedValue({
      write: vi.fn().mockResolvedValue(undefined),
    }),
    createDir: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    getDirUrl: vi.fn().mockResolvedValue(""),
    ...overrides,
  }) as unknown as FileSystem;

// 本轮结束后云端 scriptcat-sync.json 的 status：有写入取最后一次写入，未写入（状态未变）则仍是云端原文件
const finalCloudStatus = (writeMock: ReturnType<typeof vi.fn>, cloudJson: string) =>
  (JSON.parse((writeMock.mock.calls.at(-1)?.[0] as string | undefined) ?? cloudJson).status?.scripts ?? {}) as Record<
    string,
    unknown
  >;

// 等待若干轮微任务，确保所有已就绪的 await 都被推进
// （syncOnceInternal 开头有 pending_sync_ops 存储读取，轮数须覆盖它引入的额外 await）
const flushMicrotasks = async (rounds = 30) => {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
};

describe("SynchronizeService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    chrome.storage.local.clear();
    chrome.storage.sync?.clear?.();
  });

  it("下载 API 失败时仍返回手动下载所需的信息", async () => {
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    vi.spyOn(service, "backup").mockResolvedValue(undefined);
    const createObjectURLSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:scriptcat-backup");
    const downloadSpy = vi.spyOn(chrome.downloads, "download").mockRejectedValue(new Error("API unavailable"));
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const result = await service.requestExport();
      await flushMicrotasks();

      expect(result).toEqual({
        url: "blob:scriptcat-backup",
        filename: expect.stringMatching(/^scriptcat-backup-.*\.zip$/),
      });
      expect(downloadSpy).toHaveBeenCalled();
    } finally {
      createObjectURLSpy.mockRestore();
      downloadSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  it("手动云端备份与本地导出一样包含设置", async () => {
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { scriptCodeDAO: {} } as any
    );
    const backupSpy = vi.spyOn(service, "backup").mockResolvedValue(undefined);
    const cloudFs = createFs({
      openDir: vi
        .fn()
        .mockResolvedValue(
          createFs({ create: vi.fn().mockResolvedValue({ write: vi.fn().mockResolvedValue(undefined) }) })
        ),
    });
    const factorySpy = vi.spyOn(FileSystemFactory, "create").mockResolvedValue(cloudFs);

    try {
      await service.backupToCloud({ type: "webdav", params: {} });
      expect(backupSpy).toHaveBeenCalledWith(expect.anything(), undefined, true);
    } finally {
      factorySpy.mockRestore();
    }
  });

  describe("手动云端备份的进度与取消", () => {
    const setup = (cloudFs: FileSystem) => {
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { scriptCodeDAO: {} } as any
      );
      vi.spyOn(service, "backup").mockResolvedValue(undefined);
      let retry!: RetryOptions;
      let ready!: () => void;
      const created = new Promise<void>((resolve) => (ready = resolve));
      const factorySpy = vi.spyOn(FileSystemFactory, "create").mockImplementation(async (_type, _params, opts) => {
        retry = opts!;
        ready();
        return cloudFs;
      });
      const message = new MockMessage(new EventEmitter<string, any>());
      new Server("serviceWorker", message)
        .group("synchronize")
        .on("backupToCloud", service.backupToCloud.bind(service) as any);
      return { client: new SynchronizeClient(message), created, factorySpy, getRetry: () => retry };
    };

    it("最多重试 3 次，并把重试与上传进度回传给页面", async () => {
      const dir = createFs();
      let finishOpen!: (fs: FileSystem) => void;
      const cloudFs = createFs({ openDir: vi.fn(() => new Promise<FileSystem>((r) => (finishOpen = r))) });
      const { client, created, factorySpy, getRetry } = setup(cloudFs);
      try {
        const onProgress = vi.fn();
        const backup = client.backupToCloud("webdav", { url: "https://dav" }, { onProgress });
        await created;
        expect(getRetry().maxRetries).toBe(3);
        getRetry().onRetry!({ attempt: 1, maxRetries: 3, status: 500, message: "err" });
        await vi.waitFor(() => expect(cloudFs.openDir).toHaveBeenCalled());
        finishOpen(dir);
        await backup;

        expect(onProgress.mock.calls.map(([p]) => p)).toEqual([
          { stage: "retrying", attempt: 1, maxRetries: 3, status: 500, message: "err" },
          { stage: "uploading" },
        ]);
      } finally {
        factorySpy.mockRestore();
      }
    });

    it("取消后页面立即得到取消结果，后台不再上传", async () => {
      const dir = createFs();
      let finishOpen!: (fs: FileSystem) => void;
      const cloudFs = createFs({ openDir: vi.fn(() => new Promise<FileSystem>((r) => (finishOpen = r))) });
      const { client, factorySpy, getRetry } = setup(cloudFs);
      try {
        const controller = new AbortController();
        const backup = client.backupToCloud("webdav", {}, { signal: controller.signal });
        await vi.waitFor(() => expect(cloudFs.openDir).toHaveBeenCalled());
        controller.abort();
        await expect(backup).rejects.toMatchObject({ name: "AbortError" });
        expect(getRetry().signal!.aborted).toBe(true);

        finishOpen(dir);
        await flushMicrotasks();
        expect(dir.create).not.toHaveBeenCalled();
      } finally {
        factorySpy.mockRestore();
      }
    });

    it("备份失败时把原因回传给页面", async () => {
      const { client, factorySpy } = setup(createFs({ openDir: vi.fn().mockRejectedValue(new Error("quota")) }));
      try {
        await expect(client.backupToCloud("webdav", {})).rejects.toThrow("quota");
      } finally {
        factorySpy.mockRestore();
      }
    });
  });

  it("设置备份往返默认模型与摘要模型选择", async () => {
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { scriptCodeDAO: {} } as any
    );
    const modelRepo = new AgentModelRepo();
    await modelRepo.setDefaultModelId("default-model");
    await modelRepo.setSummaryModelId("summary-model");

    const bundle = await service.getConfigBundle();
    expect(bundle.agent.defaultModelId).toBe("default-model");
    expect(bundle.agent.summaryModelId).toBe("summary-model");

    await modelRepo.setDefaultModelId("");
    await modelRepo.setSummaryModelId("");
    await service.restoreConfigBundle(bundle);
    expect(await modelRepo.getDefaultModelId()).toBe("default-model");
    expect(await modelRepo.getSummaryModelId()).toBe("summary-model");
  });

  it("getConfigBundle 产出扁平 systemConfig 且不含本机相关键", async () => {
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { scriptCodeDAO: {} } as any
    );
    // 往 system sync storage 写入 1 个可备份键 + 1 个本机键（language 属 STORAGE_LOCAL_KEYS）
    const sync = new ChromeStorage("system", true);
    await sync.set("menu_expand_num", 8);
    await sync.set("language", "zh-CN");

    const bundle = await service.getConfigBundle();
    expect(bundle.systemConfig).toMatchObject({ menu_expand_num: 8 });
    expect(bundle.systemConfig.language).toBeUndefined();
    expect((bundle.systemConfig as any).sync).toBeUndefined();
  });

  it("restoreConfigBundle 把 systemConfig 键写回 sync storage", async () => {
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { scriptCodeDAO: {} } as any
    );
    await service.restoreConfigBundle({
      version: 1,
      systemConfig: { menu_expand_num: 12 },
      agent: { models: [], mcp: [], tasks: [], defaultModelId: "", summaryModelId: "" },
    });
    const sync = new ChromeStorage("system", true);
    expect(await sync.get("menu_expand_num")).toBe(12);
  });

  it("脚本含读取失败的 file:/// @require 时备份不应崩溃，跳过失败资源并保留脚本与有效资源 (#1902)", async () => {
    const failedUrl = "file:///D:/dev/m3u8_detector.user.js";
    const okUrl = "https://example.com/helper.js";
    const script = {
      uuid: "script-with-file-require",
      name: "file-require-script",
      namespace: "test",
      type: SCRIPT_TYPE_NORMAL,
      status: SCRIPT_STATUS_ENABLE,
      sort: 0,
      createtime: 1000,
      updatetime: 2000,
      metadata: {
        match: ["https://example.com/*"],
        require: [failedUrl, okUrl],
      },
    } as unknown as Script;

    const resourceService = new ResourceService({} as any, {} as any);
    await resourceService.resourceDAO.save({
      url: okUrl,
      content: "window.ok = 1;",
      contentType: "application/javascript",
      base64: "data:application/javascript;base64,d2luZG93Lm9rID0gMTs=",
      hash: { md5: "m", sha1: "", sha256: "", sha384: "", sha512: "" },
      link: { [script.uuid]: true },
      type: "require",
      createtime: 1000,
      updatetime: 2000,
    });
    vi.spyOn(resourceService, "createResourceByUrlFetch").mockRejectedValue(
      new Error("resource fetch failed: Failed to fetch")
    );
    const loggerError = vi.spyOn(resourceService.logger, "error").mockImplementation(() => {});

    const scriptCodeDAO = {
      get: vi.fn().mockResolvedValue({
        uuid: script.uuid,
        code: "// ==UserScript==\n// @name file-require-script\n// @match https://example.com/*\n// ==/UserScript==\n",
      }),
    };
    const scriptDAO = {
      all: vi.fn().mockResolvedValue([script]),
      scriptCodeDAO,
    };
    const valueService = {
      getScriptValueDetails: vi.fn().mockResolvedValue([{}, undefined]),
    };

    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      valueService as any,
      resourceService,
      {} as any,
      {} as any,
      scriptDAO as any
    );

    try {
      const zipFile = createJSZip();
      const fs = new ZipFileSystem(zipFile);
      await service.backup(fs);

      const parsed = await parseBackupZipFile(zipFile);
      expect(parsed.script).toHaveLength(1);
      expect(parsed.script[0].options?.meta.name).toBe("file-require-script");
      expect(parsed.script[0].requires).toHaveLength(1);
      expect(parsed.script[0].requires[0].meta.url).toBe(okUrl);
      expect(parsed.script[0].requires[0].source).toBe("window.ok = 1;");
    } finally {
      loggerError.mockRestore();
    }
  });

  it("resourceToBackdata 过滤空占位资源并保留有效文本和 0 字节资源", () => {
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { scriptCodeDAO: {} } as any
    );
    const result = service.resourceToBackdata({
      emptyPlaceholder: {
        url: "file:///D:/missing.js",
        content: "",
        contentType: "",
        base64: "",
        hash: { md5: "", sha1: "", sha256: "", sha384: "", sha512: "" },
        link: {},
        type: "require",
        createtime: 1,
        updatetime: 1,
      },
      emptyContent: {
        url: "https://example.com/broken.js",
        content: "",
        contentType: "application/javascript",
        base64: "",
        hash: { md5: "", sha1: "", sha256: "", sha384: "", sha512: "" },
        link: {},
        type: "require",
        createtime: 1,
        updatetime: 1,
      },
      zeroByteValid: {
        url: "https://example.com/empty.txt",
        content: "",
        contentType: "text/plain",
        base64: "data:text/plain;base64,",
        hash: { md5: "d41d8cd98f00b204e9800998ecf8427e", sha1: "", sha256: "", sha384: "", sha512: "" },
        link: {},
        type: "resource",
        createtime: 1,
        updatetime: 1,
      },
    });

    expect(result).toEqual([
      {
        meta: {
          name: "empty.txt",
          url: "https://example.com/empty.txt",
          ts: 1,
          mimetype: "text/plain",
        },
        source: undefined,
        base64: "data:text/plain;base64,",
      },
    ]);
  });

  it("serializes concurrent syncOnce calls", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const order: string[] = [];
    // gate 放在第一轮的最后一步（updateFileDigest 内部的 fs.list）
    // 这样如果未来锁粒度被改小，第二轮提前进入也会被这个测试捕获
    const fs1List = vi
      .fn()
      .mockImplementationOnce(async () => {
        order.push("first:list");
        return [];
      })
      .mockImplementationOnce(async () => {
        order.push("first:digest");
        await firstGate;
        order.push("first:end");
        return [];
      });
    const fs1 = createFs({ list: fs1List });
    const fs2 = createFs({
      list: vi.fn().mockImplementation(async () => {
        order.push("second:list");
        return [];
      }),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );

    const first = service.syncOnce(syncConfig, fs1);
    const second = service.syncOnce(syncConfig, fs2);
    await flushMicrotasks();

    // 第一轮已经跑到末尾的 updateFileDigest，第二轮一步都没开始
    expect(order).toEqual(["first:list", "first:digest"]);
    expect((fs2.list as any).mock.calls.length).toBe(0);

    releaseFirst();
    await Promise.all([first, second]);

    // 第一轮整体结束（first:end）后第二轮才能开始（second:list）
    expect(order.slice(0, 4)).toEqual(["first:list", "first:digest", "first:end", "second:list"]);
  });

  it("does not delete orphan cloud script without meta", async () => {
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        {
          name: "orphan.user.js",
          path: "orphan.user.js",
          size: 1,
          digest: "d1",
          createtime: 1,
          updatetime: 1,
        },
      ]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );

    await service.syncOnce(syncConfig, fs);

    expect(fs.delete).not.toHaveBeenCalled();
  });

  it("preserves cloudStatus for skipped orphan uuid when writing scriptcat-sync.json", async () => {
    const orphanStatus = { enable: false, sort: 7, updatetime: 100 };
    const cloudJson = JSON.stringify({ version: "1.0.0", status: { scripts: { orphan: orphanStatus } } });
    const writeMock = vi.fn().mockResolvedValue(undefined);
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        {
          name: "orphan.user.js",
          path: "orphan.user.js",
          size: 1,
          digest: "d1",
          createtime: 1,
          updatetime: 1,
        },
        {
          name: "scriptcat-sync.json",
          path: "scriptcat-sync.json",
          size: 1,
          digest: "d2",
          createtime: 1,
          updatetime: 1,
        },
      ]),
      open: vi.fn().mockResolvedValue({
        read: vi.fn().mockResolvedValue(cloudJson),
      }),
      create: vi.fn().mockResolvedValue({ write: writeMock }),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );

    await service.syncOnce(syncConfig, fs);

    expect(finalCloudStatus(writeMock, cloudJson).orphan).toEqual(orphanStatus);
  });

  it("兼容缺少 status.scripts 的旧版 scriptcat-sync.json", async () => {
    const cloudJson = JSON.stringify({ version: "1.0.0" });
    const writeMock = vi.fn().mockResolvedValue(undefined);
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        {
          name: "scriptcat-sync.json",
          path: "scriptcat-sync.json",
          size: 1,
          digest: "sync-digest",
          createtime: 1,
          updatetime: 1,
        },
      ]),
      open: vi.fn().mockResolvedValue({
        read: vi.fn().mockResolvedValue(cloudJson),
      }),
      create: vi.fn().mockResolvedValue({ write: writeMock }),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );

    await service.syncOnce(syncConfig, fs);

    expect(finalCloudStatus(writeMock, cloudJson)).toEqual({});
  });

  it("scriptcat-sync.json 损坏时不阻塞脚本同步且不覆盖状态文件", async () => {
    const createMock = vi.fn().mockResolvedValue({
      write: vi.fn().mockResolvedValue(undefined),
    });
    const fs = createFs({
      list: vi
        .fn()
        .mockResolvedValueOnce([
          {
            name: "scriptcat-sync.json",
            path: "scriptcat-sync.json",
            size: 1,
            digest: "sync-digest",
            createtime: 1,
            updatetime: 1,
          },
        ])
        .mockResolvedValueOnce([
          {
            name: "ok.user.js",
            path: "ok.user.js",
            size: 1,
            digest: "cloud-ok-user",
            createtime: 1,
            updatetime: 1,
          },
          {
            name: "ok.meta.json",
            path: "ok.meta.json",
            size: 1,
            digest: "cloud-ok-meta",
            createtime: 1,
            updatetime: 1,
          },
        ]),
      open: vi.fn().mockResolvedValue({
        read: vi.fn().mockResolvedValue("{"),
      }),
      create: createMock,
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([
          {
            uuid: "ok",
            name: "ok",
            updatetime: 1,
            createtime: 1,
            status: 1,
            sort: 0,
            metadata: {},
          },
        ]),
      } as any
    );
    vi.spyOn(service, "pushScript").mockResolvedValue({
      "ok.user.js": "pushed-ok-user",
      "ok.meta.json": "pushed-ok-meta",
    });

    await service.syncOnce(syncConfig, fs);

    expect(service.pushScript).toHaveBeenCalledTimes(1);
    expect(createMock).not.toHaveBeenCalled();
    await expect((service as any).storage.get("file_digest")).resolves.toEqual({
      "ok.user.js": "cloud-ok-user",
      "ok.meta.json": "cloud-ok-meta",
    });
  });

  it("写回 scriptcat-sync.json 前重新读取远端状态，避免覆盖其他设备更新", async () => {
    const initialStatus = { enable: false, sort: 7, updatetime: 200 };
    const latestStatus = { enable: true, sort: 9, updatetime: 300 };
    // 另一个脚本的本地启用状态较新，本轮必须写回，才会走到写回前的重新读取与合并
    const otherCloudStatus = { enable: false, sort: 0, updatetime: 50 };
    const latestJson = JSON.stringify({
      version: "1.0.0",
      status: { scripts: { "status-uuid": latestStatus, other: otherCloudStatus } },
    });
    const writeMock = vi.fn().mockResolvedValue(undefined);
    const syncFile = {
      name: "scriptcat-sync.json",
      path: "scriptcat-sync.json",
      size: 1,
      digest: "sync-digest",
      createtime: 1,
      updatetime: 1,
    };
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        {
          name: "status-uuid.user.js",
          path: "status-uuid.user.js",
          size: 1,
          digest: "script-digest",
          createtime: 1,
          updatetime: 1,
        },
        {
          name: "status-uuid.meta.json",
          path: "status-uuid.meta.json",
          size: 1,
          digest: "meta-digest",
          createtime: 1,
          updatetime: 1,
        },
        {
          name: "other.user.js",
          path: "other.user.js",
          size: 1,
          digest: "other-digest",
          createtime: 1,
          updatetime: 1000,
        },
        {
          name: "other.meta.json",
          path: "other.meta.json",
          size: 1,
          digest: "other-meta",
          createtime: 1,
          updatetime: 1000,
        },
        syncFile,
      ]),
      open: vi
        .fn()
        .mockResolvedValueOnce({
          read: vi.fn().mockResolvedValue(
            JSON.stringify({
              version: "1.0.0",
              status: { scripts: { "status-uuid": initialStatus, other: otherCloudStatus } },
            })
          ),
        })
        .mockResolvedValueOnce({
          read: vi.fn().mockResolvedValue(latestJson),
        }),
      create: vi.fn().mockResolvedValue({ write: writeMock }),
    });
    const scriptDAO = {
      scriptCodeDAO: {},
      all: vi.fn().mockResolvedValue([
        {
          uuid: "status-uuid",
          name: "status",
          updatetime: 100,
          createtime: 1,
          status: 1,
          sort: 1,
          metadata: {},
        },
        { uuid: "other", name: "other", updatetime: 500, createtime: 1, status: 1, sort: 0, metadata: {} },
      ]),
      update: vi.fn().mockResolvedValue(undefined),
    };
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {
        enableScript: vi.fn().mockResolvedValue(undefined),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      scriptDAO as any
    );
    await (service as any).storage.set("file_digest", {
      "status-uuid.user.js": "script-digest",
      "other.user.js": "other-digest",
      "other.meta.json": "other-meta",
    });

    await service.syncOnce(syncConfig, fs);

    expect(fs.open).toHaveBeenCalledTimes(2);
    const written = JSON.parse(writeMock.mock.calls[0][0] as string);
    expect(written.status.scripts["status-uuid"]).toEqual(latestStatus);
    expect(written.status.scripts.other).toEqual({ enable: true, sort: 0, updatetime: 500 });
  });

  it("写回 scriptcat-sync.json 时本地较新的状态仍覆盖远端旧状态", async () => {
    const initialStatus = { enable: false, sort: 7, updatetime: 100 };
    const latestStatus = { enable: false, sort: 8, updatetime: 150 };
    const localStatus = { enable: true, sort: 1, updatetime: 200 };
    const writeMock = vi.fn().mockResolvedValue(undefined);
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        {
          name: "status-uuid.user.js",
          path: "status-uuid.user.js",
          size: 1,
          digest: "script-digest",
          createtime: 1,
          // 云端文件与本地同版本（digest 一致、更新时间不早于本地），仅同步状态差异，不触发文件推送
          updatetime: 200,
        },
        {
          name: "status-uuid.meta.json",
          path: "status-uuid.meta.json",
          size: 1,
          digest: "meta-digest",
          createtime: 1,
          updatetime: 1,
        },
        {
          name: "scriptcat-sync.json",
          path: "scriptcat-sync.json",
          size: 1,
          digest: "sync-digest",
          createtime: 1,
          updatetime: 1,
        },
      ]),
      open: vi
        .fn()
        .mockResolvedValueOnce({
          read: vi.fn().mockResolvedValue(
            JSON.stringify({
              version: "1.0.0",
              status: { scripts: { "status-uuid": initialStatus } },
            })
          ),
        })
        .mockResolvedValueOnce({
          read: vi.fn().mockResolvedValue(
            JSON.stringify({
              version: "1.0.0",
              status: { scripts: { "status-uuid": latestStatus } },
            })
          ),
        }),
      create: vi.fn().mockResolvedValue({ write: writeMock }),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {
        enableScript: vi.fn().mockResolvedValue(undefined),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([
          {
            uuid: "status-uuid",
            name: "status",
            updatetime: localStatus.updatetime,
            createtime: 1,
            status: 1,
            sort: localStatus.sort,
            metadata: {},
          },
        ]),
        update: vi.fn().mockResolvedValue(undefined),
      } as any
    );
    await (service as any).storage.set("file_digest", {
      "status-uuid.user.js": "script-digest",
    });

    await service.syncOnce(syncConfig, fs);

    expect(fs.open).toHaveBeenCalledTimes(2);
    const written = JSON.parse(writeMock.mock.calls[0][0] as string);
    expect(written.status.scripts["status-uuid"]).toEqual(localStatus);
  });

  it("状态与云端一致时不重写 scriptcat-sync.json（#1882）", async () => {
    // 坚果云等按流量计费的后端上，每轮无变化也整份上传状态文件是纯浪费；
    // 字段顺序不同、云端由其他版本写入（version 不参与读取）都不算变化
    const cloudJson = JSON.stringify({
      version: "0.0.1-other-device",
      status: {
        scripts: {
          "status-uuid": { updatetime: 200, sort: 3, enable: true },
          "remote-only": { enable: false, sort: 9, updatetime: 50 },
        },
      },
    });
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        { name: "status-uuid.user.js", path: "", size: 1, digest: "script-digest", createtime: 1, updatetime: 200 },
        { name: "status-uuid.meta.json", path: "", size: 1, digest: "meta-digest", createtime: 1, updatetime: 200 },
        { name: "scriptcat-sync.json", path: "", size: 1, digest: "sync-digest", createtime: 1, updatetime: 1 },
      ]),
      open: vi.fn().mockResolvedValue({ read: vi.fn().mockResolvedValue(cloudJson) }),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      { enableScript: vi.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi
          .fn()
          .mockResolvedValue([
            { uuid: "status-uuid", name: "s", updatetime: 200, createtime: 1, status: 1, sort: 3, metadata: {} },
          ]),
        update: vi.fn(),
      } as any
    );
    await (service as any).storage.set("file_digest", {
      "status-uuid.user.js": "script-digest",
      "status-uuid.meta.json": "meta-digest",
    });

    await service.syncOnce(syncConfig, fs);

    expect(fs.create).not.toHaveBeenCalled();
  });

  it("排序待同步状态应独立覆盖旧排序且保留远端较新的启用状态", async () => {
    const cloudStatus = { enable: false, sort: 8, updatetime: 300, sortUpdatetime: 100 };
    const writeMock = vi.fn().mockResolvedValue(undefined);
    const syncFile = {
      name: "scriptcat-sync.json",
      path: "scriptcat-sync.json",
      size: 1,
      digest: "sync-digest",
      createtime: 1,
      updatetime: 1,
    };
    const fs = createFs({
      list: vi.fn().mockResolvedValue([syncFile]),
      open: vi.fn().mockResolvedValue({
        read: vi.fn().mockResolvedValue(JSON.stringify({ version: "1.0.0", status: { scripts: { u1: cloudStatus } } })),
      }),
      create: vi.fn().mockResolvedValue({ write: writeMock }),
    });
    const scriptDAO = {
      scriptCodeDAO: {},
      all: vi
        .fn()
        .mockResolvedValue([
          { uuid: "u1", name: "t", updatetime: 200, createtime: 1, status: 1, sort: 1, metadata: {} },
        ]),
      get: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue(undefined),
    };
    const recordingService = new SynchronizeService(
      {} as any,
      {} as any,
      { enableScript: vi.fn().mockResolvedValue(undefined) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      scriptDAO as any
    );
    const now = vi.spyOn(Date, "now").mockReturnValue(200);
    try {
      await recordingService.scriptsSorted([{ uuid: "u1", sort: 1, sortUpdatetime: 200 }]);
    } finally {
      now.mockRestore();
    }

    // 用新实例模拟 MV3 Service Worker 被回收后重新启动。
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      { enableScript: vi.fn().mockResolvedValue(undefined) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      scriptDAO as any
    );
    vi.spyOn(service, "pushScript").mockResolvedValue({});

    await service.syncOnce(syncConfig, fs);

    const written = JSON.parse(writeMock.mock.calls[0][0] as string);
    expect(written.status.scripts.u1).toEqual({
      enable: false,
      sort: 1,
      updatetime: 300,
      sortUpdatetime: 200,
    });
    await expect((service as any).storage.get("pending_sort_status")).resolves.toEqual({});
  });

  it("脚本删除后不应永久保留无主的排序待同步状态", async () => {
    const writeMock = vi.fn().mockResolvedValue(undefined);
    const syncFile = {
      name: "scriptcat-sync.json",
      path: "scriptcat-sync.json",
      size: 1,
      digest: "sync-digest",
      createtime: 1,
      updatetime: 1,
    };
    const fs = createFs({
      list: vi.fn().mockResolvedValue([syncFile]),
      open: vi.fn().mockResolvedValue({
        read: vi.fn().mockResolvedValue(JSON.stringify({ version: "1.0.0", status: { scripts: {} } })),
      }),
      create: vi.fn().mockResolvedValue({ write: writeMock }),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );

    await service.scriptsSorted([{ uuid: "deleted", sort: 0, sortUpdatetime: 200 }]);
    await service.syncOnce(syncConfig, fs);

    await expect((service as any).storage.get("pending_sort_status")).resolves.toEqual({});
  });

  it("失败脚本的同钟不同排序不得误清除排序待同步状态", async () => {
    const writeMock = vi.fn().mockResolvedValue(undefined);
    const syncFile = {
      name: "scriptcat-sync.json",
      path: "scriptcat-sync.json",
      size: 1,
      digest: "sync-digest",
      createtime: 1,
      updatetime: 1,
    };
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        {
          name: "u1.meta.json",
          path: "u1.meta.json",
          size: 1,
          digest: "meta-digest",
          createtime: 1,
          updatetime: 1,
        },
        syncFile,
      ]),
      open: vi.fn().mockImplementation(async (file: FileInfo) => ({
        read: vi.fn().mockResolvedValue(
          file.name === "u1.meta.json"
            ? JSON.stringify({ uuid: "u1" })
            : JSON.stringify({
                version: "1.0.0",
                status: { scripts: { u1: { enable: true, sort: 8, updatetime: 300, sortUpdatetime: 200 } } },
              })
        ),
      })),
      create: vi.fn().mockResolvedValue({ write: writeMock }),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi
          .fn()
          .mockResolvedValue([
            { uuid: "u1", name: "t", updatetime: 300, createtime: 1, status: 1, sort: 1, metadata: {} },
          ]),
      } as any
    );
    vi.spyOn(service, "pushScript").mockRejectedValue(new Error("push failed"));
    const now = vi.spyOn(Date, "now").mockReturnValue(200);

    try {
      await service.scriptsSorted([{ uuid: "u1", sort: 1, sortUpdatetime: 200 }]);
      await service.syncOnce(syncConfig, fs);
    } finally {
      now.mockRestore();
    }

    await expect((service as any).storage.get("pending_sort_status")).resolves.toEqual({
      u1: { sort: 1, sortUpdatetime: 200 },
    });
  });

  it("写回 scriptcat-sync.json 时远端已删除的 uuid 不应被复活", async () => {
    const initialStatus = { enable: true, sort: 1, updatetime: 100 };
    // 另一个脚本的本地启用状态较新，本轮必须写回，才会走到写回前的重新读取与合并
    const otherCloudStatus = { enable: false, sort: 0, updatetime: 50 };
    const latestJson = JSON.stringify({
      version: "1.0.0",
      status: { scripts: { "kept-uuid": initialStatus, other: otherCloudStatus } },
    });
    const writeMock = vi.fn().mockResolvedValue(undefined);
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        {
          name: "kept-uuid.user.js",
          path: "kept-uuid.user.js",
          size: 1,
          digest: "d",
          createtime: 1,
          updatetime: 1,
        },
        {
          name: "kept-uuid.meta.json",
          path: "kept-uuid.meta.json",
          size: 1,
          digest: "d",
          createtime: 1,
          updatetime: 1,
        },
        {
          name: "other.user.js",
          path: "other.user.js",
          size: 1,
          digest: "other-digest",
          createtime: 1,
          updatetime: 1000,
        },
        {
          name: "other.meta.json",
          path: "other.meta.json",
          size: 1,
          digest: "other-meta",
          createtime: 1,
          updatetime: 1000,
        },
        {
          name: "scriptcat-sync.json",
          path: "scriptcat-sync.json",
          size: 1,
          digest: "sync-d",
          createtime: 1,
          updatetime: 1,
        },
      ]),
      open: vi
        .fn()
        // initial read: both uuids present
        .mockResolvedValueOnce({
          read: vi.fn().mockResolvedValue(
            JSON.stringify({
              version: "1.0.0",
              status: {
                scripts: {
                  "kept-uuid": initialStatus,
                  "deleted-uuid": initialStatus,
                  other: otherCloudStatus,
                },
              },
            })
          ),
        })
        // latest re-read: deleted-uuid removed by another device
        .mockResolvedValueOnce({
          read: vi.fn().mockResolvedValue(latestJson),
        }),
      create: vi.fn().mockResolvedValue({ write: writeMock }),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      { enableScript: vi.fn().mockResolvedValue(undefined) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([
          {
            uuid: "kept-uuid",
            name: "kept",
            updatetime: 100,
            createtime: 1,
            status: 1,
            sort: 1,
            metadata: {},
          },
          { uuid: "other", name: "other", updatetime: 500, createtime: 1, status: 1, sort: 0, metadata: {} },
        ]),
        update: vi.fn().mockResolvedValue(undefined),
      } as any
    );
    // digest 与云端一致的稳态：本测试只考察 status 写回合并，不涉及方向判定
    await (service as any).storage.set("file_digest", {
      "kept-uuid.user.js": "d",
      "kept-uuid.meta.json": "d",
      "other.user.js": "other-digest",
      "other.meta.json": "other-meta",
    });

    await service.syncOnce(syncConfig, fs);

    const written = JSON.parse(writeMock.mock.calls[0][0] as string).status.scripts;
    expect(written).not.toHaveProperty("deleted-uuid");
    expect(written).toHaveProperty("kept-uuid");
  });

  it("syncStatus 单个脚本排序更新失败时不阻塞整轮同步", async () => {
    // 本地启用状态较新（必须写回），排序以云端为准（sortUpdatetime 更新），本地排序落库失败
    const cloudStatus = { enable: true, sort: 9, updatetime: 50, sortUpdatetime: 300 };
    const writeMock = vi.fn().mockResolvedValue(undefined);
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        {
          name: "status-uuid.user.js",
          path: "status-uuid.user.js",
          size: 1,
          digest: "script-digest",
          createtime: 1,
          // 云端文件与本地同版本（digest 一致、更新时间不早于本地），仅同步状态差异，不触发文件推送
          updatetime: 200,
        },
        {
          name: "status-uuid.meta.json",
          path: "status-uuid.meta.json",
          size: 1,
          digest: "meta-digest",
          createtime: 1,
          updatetime: 1,
        },
        {
          name: "scriptcat-sync.json",
          path: "scriptcat-sync.json",
          size: 1,
          digest: "sync-digest",
          createtime: 1,
          updatetime: 1,
        },
      ]),
      open: vi.fn().mockResolvedValue({
        read: vi.fn().mockResolvedValue(
          JSON.stringify({
            version: "1.0.0",
            status: { scripts: { "status-uuid": cloudStatus } },
          })
        ),
      }),
      create: vi.fn().mockResolvedValue({ write: writeMock }),
    });
    const scriptDAO = {
      scriptCodeDAO: {},
      all: vi.fn().mockResolvedValue([
        {
          uuid: "status-uuid",
          name: "status",
          updatetime: 100,
          createtime: 1,
          status: SCRIPT_STATUS_DISABLE,
          sort: 1,
          metadata: {},
        },
      ]),
      update: vi.fn().mockRejectedValue(new Error("sort update failed")),
    };
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {
        enableScript: vi.fn().mockResolvedValue(undefined),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      scriptDAO as any
    );
    await (service as any).storage.set("file_digest", {
      "status-uuid.user.js": "script-digest",
      "status-uuid.meta.json": "meta-digest",
      "scriptcat-sync.json": "sync-digest",
    });

    await service.syncOnce(syncConfig, fs);

    expect(scriptDAO.update).toHaveBeenCalledWith("status-uuid", { sort: cloudStatus.sort });
    expect(writeMock).toHaveBeenCalledTimes(1);
    const written = JSON.parse(writeMock.mock.calls[0][0] as string);
    expect(written.status.scripts["status-uuid"]).toEqual({
      enable: false,
      sort: cloudStatus.sort,
      updatetime: 100,
      sortUpdatetime: cloudStatus.sortUpdatetime,
    });
    await expect((service as any).storage.get("file_digest")).resolves.toMatchObject({
      "status-uuid.user.js": "script-digest",
      "status-uuid.meta.json": "meta-digest",
      "scriptcat-sync.json": "sync-digest",
    });
  });

  it("脚本文件同步失败时仍可回写其它脚本的 syncStatus 并保留失败脚本云端状态", async () => {
    const failedCloudStatus = { enable: false, sort: 3, updatetime: 300 };
    const okCloudStatus = { enable: false, sort: 1, updatetime: 100 };
    const okLocalStatus = { enable: true, sort: 9, updatetime: 200 };
    const writeMock = vi.fn().mockResolvedValue(undefined);
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        {
          name: "failed.user.js",
          path: "failed.user.js",
          size: 1,
          digest: "failed-new-digest",
          createtime: 1,
          updatetime: 300,
        },
        {
          name: "failed.meta.json",
          path: "failed.meta.json",
          size: 1,
          digest: "failed-meta-digest",
          createtime: 1,
          updatetime: 300,
        },
        {
          name: "ok.user.js",
          path: "ok.user.js",
          size: 1,
          digest: "ok-digest",
          createtime: 1,
          // 云端文件与本地同版本（digest 一致、更新时间不早于本地），仅同步状态差异，不触发文件推送
          updatetime: 200,
        },
        {
          name: "ok.meta.json",
          path: "ok.meta.json",
          size: 1,
          digest: "ok-meta-digest",
          createtime: 1,
          updatetime: 1,
        },
        {
          name: "scriptcat-sync.json",
          path: "scriptcat-sync.json",
          size: 1,
          digest: "sync-digest",
          createtime: 1,
          updatetime: 1,
        },
      ]),
      open: vi.fn().mockImplementation((file) => {
        if (file.name === "scriptcat-sync.json") {
          return Promise.resolve({
            read: vi.fn().mockResolvedValue(
              JSON.stringify({
                version: "1.0.0",
                status: {
                  scripts: {
                    failed: failedCloudStatus,
                    ok: okCloudStatus,
                  },
                },
              })
            ),
          });
        }
        return Promise.reject(new Error("read failed"));
      }),
      create: vi.fn().mockResolvedValue({ write: writeMock }),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([
          {
            uuid: "failed",
            name: "failed",
            updatetime: 1,
            createtime: 1,
            status: 1,
            sort: 1,
            metadata: {},
          },
          {
            uuid: "ok",
            name: "ok",
            updatetime: okLocalStatus.updatetime,
            createtime: 1,
            status: 1,
            sort: okLocalStatus.sort,
            metadata: {},
          },
        ]),
        update: vi.fn().mockResolvedValue(undefined),
      } as any
    );
    await (service as any).storage.set("file_digest", {
      "failed.user.js": "failed-old-digest",
      "failed.meta.json": "failed-meta-digest",
      "ok.user.js": "ok-digest",
      "ok.meta.json": "ok-meta-digest",
    });

    await service.syncOnce(syncConfig, fs);

    expect(writeMock).toHaveBeenCalledTimes(1);
    const written = JSON.parse(writeMock.mock.calls[0][0] as string);
    expect(written.status.scripts.failed).toEqual(failedCloudStatus);
    expect(written.status.scripts.ok).toEqual(okLocalStatus);
  });

  it("waits for installScript during pullScript", async () => {
    let releaseInstall!: () => void;
    const installGate = new Promise<void>((resolve) => {
      releaseInstall = resolve;
    });
    const installScript = vi.fn().mockImplementation(() => installGate);
    const fs = createFs({
      open: vi.fn().mockImplementation(async (file) => ({
        read: vi.fn().mockResolvedValue(
          file.name.endsWith(".user.js")
            ? `// ==UserScript==
// @name Pull Test
// @namespace sync-test
// @match https://example.com/*
// ==/UserScript==
console.log("ok");`
            : JSON.stringify({ uuid: "pull-uuid" })
        ),
      })),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {
        installScript,
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
      } as any
    );

    let settled = false;
    const pullPromise = service
      .pullScript(
        fs,
        {
          script: {
            name: "pull-uuid.user.js",
            path: "pull-uuid.user.js",
            size: 1,
            digest: "d1",
            createtime: 1,
            updatetime: 1,
          },
          meta: {
            name: "pull-uuid.meta.json",
            path: "pull-uuid.meta.json",
            size: 1,
            digest: "d2",
            createtime: 1,
            updatetime: 1,
          },
        },
        undefined
      )
      .then(() => {
        settled = true;
      });

    await Promise.resolve();
    expect(settled).toBe(false);

    releaseInstall();
    await pullPromise;

    expect(installScript).toHaveBeenCalledTimes(1);
    expect(settled).toBe(true);
  });

  it("pull 安装时本地 updatetime 应采用云端文件时间，避免下一轮误判本地较新而补偿 push", async () => {
    // prepareScriptByCode 会把 updatetime 置为 Date.now()（必然大于云端文件 mtime）。
    // 若不用云端时间覆盖，下一轮 syncOnce 会把刚拉下来的内容当"本地编辑过"再推回云端；
    // 在 etag 型 provider（WebDAV/OneDrive）上相同内容重写也会换 etag，
    // 两台设备会陷入 pull→push→etag 变化→对端 pull→push 的永久振荡。
    const installScript = vi.fn().mockResolvedValue(undefined);
    const fs = createFs({
      open: vi.fn().mockImplementation(async (file) => ({
        read: vi.fn().mockResolvedValue(
          file.name.endsWith(".user.js")
            ? `// ==UserScript==
// @name Pull Time Test
// @namespace sync-test
// @match https://example.com/*
// ==/UserScript==
console.log("ok");`
            : JSON.stringify({ uuid: "pull-time-uuid" })
        ),
      })),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {
        installScript,
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
      } as any
    );

    await service.pullScript(
      fs,
      {
        script: {
          name: "pull-time-uuid.user.js",
          path: "pull-time-uuid.user.js",
          size: 1,
          digest: "d1",
          createtime: 1,
          updatetime: 12345,
        },
        meta: {
          name: "pull-time-uuid.meta.json",
          path: "pull-time-uuid.meta.json",
          size: 1,
          digest: "d2",
          createtime: 1,
          updatetime: 1,
        },
      },
      undefined
    );

    expect(installScript).toHaveBeenCalledTimes(1);
    expect(installScript).toHaveBeenCalledWith(expect.objectContaining({ updatetime: 12345 }));
  });

  it("waits for deleteScript before updating file digest", async () => {
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    const order: string[] = [];
    const deleteScript = vi.fn().mockImplementation(async () => {
      order.push("delete:start");
      await deleteGate;
      order.push("delete:end");
    });
    // fs.list 第二次调用对应 updateFileDigest，这是 syncOnce 的最后一步
    const fsList = vi
      .fn()
      .mockImplementationOnce(async () => [
        {
          name: "del-uuid.meta.json",
          path: "del-uuid.meta.json",
          size: 1,
          digest: "d1",
          createtime: 1,
          updatetime: 1,
        },
      ])
      .mockImplementationOnce(async () => {
        order.push("digest:list");
        return [];
      });
    const fs = createFs({
      list: fsList,
      open: vi.fn().mockResolvedValue({
        read: vi.fn().mockResolvedValue(JSON.stringify({ uuid: "del-uuid", isDeleted: true })),
      }),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      { deleteScript } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([
          {
            uuid: "del-uuid",
            name: "del",
            updatetime: 1,
            createtime: 1,
            status: 1,
            sort: 0,
            metadata: {},
          },
        ]),
      } as any
    );

    const promise = service.syncOnce(syncConfig, fs);
    await flushMicrotasks();

    // delete 已经开始但没结束，updateFileDigest 还没被调用
    expect(order).toEqual(["delete:start"]);

    releaseDelete();
    await promise;

    // delete 必须在 updateFileDigest 之前完成
    expect(order).toEqual(["delete:start", "delete:end", "digest:list"]);
  });

  it("同一轮同步多个远端删除标记只发送一条删除通知", async () => {
    const fs = createFs({
      list: vi
        .fn()
        .mockResolvedValueOnce([
          {
            name: "first.meta.json",
            path: "first.meta.json",
            size: 1,
            digest: "d1",
            createtime: 1,
            updatetime: 1,
          },
          {
            name: "second.meta.json",
            path: "second.meta.json",
            size: 1,
            digest: "d2",
            createtime: 1,
            updatetime: 1,
          },
        ])
        .mockResolvedValueOnce([]),
      open: vi.fn().mockImplementation(async (file) => ({
        read: vi.fn().mockResolvedValue(JSON.stringify({ uuid: file.name.replace(".meta.json", ""), isDeleted: true })),
      })),
    });
    const deleteScript = vi.fn().mockResolvedValue(undefined);
    const notificationSpy = vi.spyOn(chrome.notifications, "create");
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      { deleteScript } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([
          {
            uuid: "first",
            name: "first",
            updatetime: 1,
            createtime: 1,
            status: 1,
            sort: 0,
            metadata: {},
          },
          {
            uuid: "second",
            name: "second",
            updatetime: 1,
            createtime: 1,
            status: 1,
            sort: 1,
            metadata: {},
          },
        ]),
      } as any
    );

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    expect(deleteScript).toHaveBeenCalledTimes(2);
    expect(notificationSpy).toHaveBeenCalledTimes(1);
  });

  it("waits for pushScript before updating file digest", async () => {
    let releasePush!: () => void;
    const pushGate = new Promise<void>((resolve) => {
      releasePush = resolve;
    });
    const order: string[] = [];
    // pushScript 内部第一步是 fs.create(uuid.user.js)，gate 在这里就能拦住整个 push
    const fsCreate = vi.fn().mockImplementation(async (filename: string) => {
      if (filename === "push-uuid.user.js") {
        order.push("push:start");
        await pushGate;
        order.push("push:end");
      }
      return { write: vi.fn().mockResolvedValue(undefined) };
    });
    const fsList = vi
      .fn()
      .mockImplementationOnce(async () => [])
      .mockImplementationOnce(async () => {
        order.push("digest:list");
        return [];
      });
    const fs = createFs({
      list: fsList,
      create: fsCreate,
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {
          get: vi.fn().mockResolvedValue({ code: "// code" }),
        },
        all: vi.fn().mockResolvedValue([
          {
            uuid: "push-uuid",
            name: "push",
            updatetime: 1,
            createtime: 1,
            status: 1,
            sort: 0,
            metadata: {},
          },
        ]),
      } as any
    );

    const promise = service.syncOnce(syncConfig, fs);
    await flushMicrotasks();

    // push 已经开始但没结束，updateFileDigest 还没被调用
    expect(order).toEqual(["push:start"]);

    releasePush();
    await promise;

    // push 必须在 updateFileDigest 之前完成
    expect(order).toContain("push:end");
    expect(order).toContain("digest:list");
    expect(order.indexOf("push:end")).toBeLessThan(order.indexOf("digest:list"));
  });

  it("keeps pushed script digest when cloud list is stale after upload", async () => {
    const scriptCode = "// code";
    const script = {
      uuid: "push-uuid",
      name: "push",
      origin: "origin",
      downloadUrl: "download-url",
      checkUpdateUrl: "check-update-url",
      updatetime: 1,
      createtime: 1,
      status: 1,
      sort: 0,
      metadata: {},
    };
    const fs = createFs({
      list: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {
          get: vi.fn().mockResolvedValue({ code: scriptCode }),
        },
        all: vi.fn().mockResolvedValue([script]),
      } as any
    );

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    const metaJson = JSON.stringify({
      uuid: script.uuid,
      origin: script.origin,
      downloadUrl: script.downloadUrl,
      checkUpdateUrl: script.checkUpdateUrl,
    });
    await expect((service as any).storage.get("file_digest")).resolves.toEqual({
      "push-uuid.user.js": md5OfText(scriptCode),
      "push-uuid.meta.json": md5OfText(metaJson),
    });
  });

  it("updateFileDigest 全量对账时应清理云端已删除文件的 sync_content_md5，避免只增不删", async () => {
    const fs = createFs({
      list: vi
        .fn()
        .mockResolvedValue([
          { name: "keep.user.js", path: "keep.user.js", size: 1, digest: "d-keep", createtime: 1, updatetime: 1 },
        ]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { scriptCodeDAO: { get: vi.fn() }, all: vi.fn().mockResolvedValue([]) } as any
    );
    await (service as any).storage.set("sync_content_md5", {
      "keep.user.js": "md5-keep",
      // 云端已删除（不在 list 快照中），其 sync_content_md5 条目应被清理
      "gone.user.js": "md5-gone",
    });

    await service.updateFileDigest(fs as any);

    await expect((service as any).storage.get("sync_content_md5")).resolves.toEqual({
      "keep.user.js": "md5-keep",
    });
  });

  it("updateFileDigestForUuids 删除本次目标文件时仅清理目标 sync_content_md5，不误删无关条目", async () => {
    // 队列路径未对账整份云端列表，只能按本次目标 uuid 清理，不能全量盖章误删他端窗口内的记录
    const fs = createFs({
      list: vi.fn().mockResolvedValue([]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { scriptCodeDAO: { get: vi.fn() }, all: vi.fn() } as any
    );
    await (service as any).storage.set("sync_content_md5", {
      "del-uuid.user.js": "md5-user",
      "del-uuid.meta.json": "md5-meta",
      // 非本次目标且不在 list：不应被队列路径清理
      "other.user.js": "md5-other",
    });

    await service.updateFileDigestForUuids(fs as any, ["del-uuid"]);

    await expect((service as any).storage.get("sync_content_md5")).resolves.toEqual({
      "other.user.js": "md5-other",
    });
  });

  it("push 始终只传文件修改时间", async () => {
    const script = {
      uuid: "push-uuid",
      name: "push",
      origin: "origin",
      downloadUrl: "download-url",
      checkUpdateUrl: "check-update-url",
      updatetime: 10,
      createtime: 1,
      status: 1,
      sort: 0,
      metadata: {},
    };
    const fs = createFs({
      list: vi
        .fn()
        .mockResolvedValueOnce([
          {
            name: "push-uuid.user.js",
            path: "push-uuid.user.js",
            size: 1,
            digest: "cloud-user-new",
            createtime: 1,
            updatetime: 1,
          },
        ])
        .mockResolvedValueOnce([]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {
          get: vi.fn().mockResolvedValue({ code: "// code" }),
        },
        all: vi.fn().mockResolvedValue([script]),
      } as any
    );
    await (service as any).storage.set("file_digest", {
      "push-uuid.user.js": "old-user-digest",
    });

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    expect(fs.create).toHaveBeenCalledWith("push-uuid.user.js", { modifiedDate: 10 });
  });

  it("部分 push 失败时只推进成功文件 digest 并保留失败文件旧 digest", async () => {
    const fs = createFs({
      list: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            name: "ok.user.js",
            path: "ok.user.js",
            size: 1,
            digest: "cloud-ok-new",
            createtime: 1,
            updatetime: 1,
          },
          {
            name: "bad.user.js",
            path: "bad.user.js",
            size: 1,
            digest: "cloud-bad-new",
            createtime: 1,
            updatetime: 1,
          },
          {
            name: "bad.meta.json",
            path: "bad.meta.json",
            size: 1,
            digest: "cloud-bad-meta-new",
            createtime: 1,
            updatetime: 1,
          },
        ]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([
          {
            uuid: "ok",
            name: "ok",
            updatetime: 1,
            createtime: 1,
            status: 1,
            sort: 0,
            metadata: {},
          },
          {
            uuid: "bad",
            name: "bad",
            updatetime: 1,
            createtime: 1,
            status: 1,
            sort: 1,
            metadata: {},
          },
        ]),
      } as any
    );
    vi.spyOn(service, "pushScript").mockImplementation(async (_fs, script: any) => {
      if (script.uuid === "bad") {
        throw new Error("push failed");
      }
      return {
        "ok.user.js": "ok-user-new",
        "ok.meta.json": "ok-meta-new",
      };
    });
    await (service as any).storage.set("file_digest", {
      "bad.user.js": "bad-user-old",
      "bad.meta.json": "bad-meta-old",
    });

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    await expect((service as any).storage.get("file_digest")).resolves.toEqual({
      "ok.user.js": "cloud-ok-new",
      "bad.user.js": "bad-user-old",
      "bad.meta.json": "bad-meta-old",
      "ok.meta.json": "ok-meta-new",
    });
  });

  it("单文件同步遇到 typed conflict 时应在日志中标记 conflict 分类", async () => {
    const fs = createFs({
      list: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            name: "ok.user.js",
            path: "ok.user.js",
            size: 1,
            digest: "cloud-ok-new",
            createtime: 1,
            updatetime: 1,
          },
          {
            name: "bad.user.js",
            path: "bad.user.js",
            size: 1,
            digest: "cloud-bad-new",
            createtime: 1,
            updatetime: 1,
          },
        ]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([
          {
            uuid: "ok",
            name: "ok",
            updatetime: 1,
            createtime: 1,
            status: 1,
            sort: 0,
            metadata: {},
          },
          {
            uuid: "bad",
            name: "bad",
            updatetime: 1,
            createtime: 1,
            status: 1,
            sort: 1,
            metadata: {},
          },
        ]),
      } as any
    );
    const warnSpy = vi.spyOn(service.logger, "warn");
    vi.spyOn(service, "pushScript").mockImplementation(async (_fs, script: any) => {
      if (script.uuid === "bad") {
        throw new FileSystemError({
          provider: "dropbox",
          message: "Path conflict",
          status: 409,
          conflict: true,
        });
      }
      return { "ok.user.js": "ok-user-new" };
    });
    await (service as any).storage.set("file_digest", {
      "bad.user.js": "bad-user-old",
    });

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    expect(warnSpy).toHaveBeenCalledWith(
      "sync task failed",
      expect.objectContaining({ error: "Path conflict" }),
      expect.objectContaining({
        errorKind: "conflict",
        files: ["bad.user.js", "bad.meta.json"],
      })
    );
    await expect((service as any).storage.get("file_digest")).resolves.toMatchObject({
      "ok.user.js": "cloud-ok-new",
      "bad.user.js": "bad-user-old",
    });
  });

  it.each([
    {
      title: "typed transient",
      error: new FileSystemError({
        provider: "webdav",
        message: "Service unavailable",
        status: 503,
        retryable: true,
      }),
      expectedKind: "transient",
      expectedMessage: "Service unavailable",
    },
    {
      title: "typed stale snapshot",
      error: new FileSystemError({
        provider: "onedrive",
        message: "File moved",
        status: 404,
        notFound: true,
      }),
      expectedKind: "stale_snapshot",
      expectedMessage: "File moved",
    },
  ])(
    "单文件同步遇到 $title 错误时应在日志中标记 $expectedKind 分类",
    async ({ error, expectedKind, expectedMessage }) => {
      const fs = createFs({
        list: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              name: "bad.user.js",
              path: "bad.user.js",
              size: 1,
              digest: "cloud-bad-new",
              createtime: 1,
              updatetime: 1,
            },
          ]),
      });
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {
          scriptCodeDAO: {},
          all: vi.fn().mockResolvedValue([
            {
              uuid: "bad",
              name: "bad",
              updatetime: 1,
              createtime: 1,
              status: 1,
              sort: 0,
              metadata: {},
            },
          ]),
        } as any
      );
      const warnSpy = vi.spyOn(service.logger, "warn");
      vi.spyOn(service, "pushScript").mockRejectedValue(error);
      await (service as any).storage.set("file_digest", {
        "bad.user.js": "bad-user-old",
      });

      await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

      expect(warnSpy).toHaveBeenCalledWith(
        "sync task failed",
        expect.objectContaining({ error: expectedMessage }),
        expect.objectContaining({
          errorKind: expectedKind,
          files: ["bad.user.js", "bad.meta.json"],
        })
      );
      await expect((service as any).storage.get("file_digest")).resolves.toMatchObject({
        "bad.user.js": "bad-user-old",
      });
    }
  );

  it("scriptcat-sync.json 写回失败时仍推进已成功脚本 digest", async () => {
    const fs = createFs({
      list: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            name: "ok.user.js",
            path: "ok.user.js",
            size: 1,
            digest: "cloud-ok-user",
            createtime: 1,
            updatetime: 1,
          },
          {
            name: "ok.meta.json",
            path: "ok.meta.json",
            size: 1,
            digest: "cloud-ok-meta",
            createtime: 1,
            updatetime: 1,
          },
        ]),
      create: vi.fn().mockResolvedValue({
        write: vi.fn().mockRejectedValue(new Error("status write failed")),
      }),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([
          {
            uuid: "ok",
            name: "ok",
            updatetime: 1,
            createtime: 1,
            status: 1,
            sort: 0,
            metadata: {},
          },
        ]),
      } as any
    );
    vi.spyOn(service, "pushScript").mockResolvedValue({
      "ok.user.js": "pushed-ok-user",
      "ok.meta.json": "pushed-ok-meta",
    });

    await service.syncOnce(syncConfig, fs);

    await expect((service as any).storage.get("file_digest")).resolves.toEqual({
      "ok.user.js": "cloud-ok-user",
      "ok.meta.json": "cloud-ok-meta",
    });
  });

  it("pullScript 失败时不推进对应云端 digest", async () => {
    const fs = createFs({
      list: vi
        .fn()
        .mockResolvedValueOnce([
          {
            name: "pull-uuid.user.js",
            path: "pull-uuid.user.js",
            size: 1,
            digest: "cloud-user-new",
            createtime: 1,
            updatetime: 10,
          },
          {
            name: "pull-uuid.meta.json",
            path: "pull-uuid.meta.json",
            size: 1,
            digest: "cloud-meta-new",
            createtime: 1,
            updatetime: 10,
          },
        ])
        .mockResolvedValueOnce([
          {
            name: "pull-uuid.user.js",
            path: "pull-uuid.user.js",
            size: 1,
            digest: "cloud-user-new",
            createtime: 1,
            updatetime: 10,
          },
          {
            name: "pull-uuid.meta.json",
            path: "pull-uuid.meta.json",
            size: 1,
            digest: "cloud-meta-new",
            createtime: 1,
            updatetime: 10,
          },
        ]),
      open: vi.fn().mockResolvedValue({
        read: vi.fn().mockRejectedValue(new Error("read failed")),
      }),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {
        installScript: vi.fn().mockResolvedValue(undefined),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );
    await (service as any).storage.set("file_digest", {
      "pull-uuid.user.js": "user-old",
      "pull-uuid.meta.json": "meta-old",
    });

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    await expect((service as any).storage.get("file_digest")).resolves.toEqual({
      "pull-uuid.user.js": "user-old",
      "pull-uuid.meta.json": "meta-old",
    });
  });

  it("批量删除单条云端删除失败时继续处理后续脚本并保留失败 digest", async () => {
    const deleteCalls: string[] = [];
    const fs = createFs({
      delete: vi.fn().mockImplementation(async (path: string) => {
        deleteCalls.push(path);
        if (path === "fail.user.js") {
          throw new Error("delete failed");
        }
      }),
      list: vi.fn().mockResolvedValue([
        {
          name: "fail.user.js",
          path: "fail.user.js",
          size: 1,
          digest: "fail-user-new",
          createtime: 1,
          updatetime: 1,
        },
        {
          name: "fail.meta.json",
          path: "fail.meta.json",
          size: 1,
          digest: "fail-meta-new",
          createtime: 1,
          updatetime: 1,
        },
      ]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getCloudSync: vi.fn().mockResolvedValue({ ...syncConfig, enable: true, syncDelete: false }),
      } as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );
    vi.spyOn(service as any, "buildFileSystem").mockResolvedValue(fs);
    const warnSpy = vi.spyOn(service.logger, "warn");
    await (service as any).storage.set("file_digest", {
      "fail.user.js": "fail-user-old",
      "fail.meta.json": "fail-meta-old",
    });

    await service.scriptsDelete([{ uuid: "fail", deleteBy: "user" } as any, { uuid: "ok", deleteBy: "user" } as any]);
    await stackAsyncTask("cloud_sync_queue", async () => "barrier");

    expect(deleteCalls).toEqual(["fail.user.js", "ok.user.js", "ok.meta.json"]);
    expect(warnSpy).toHaveBeenCalledWith(
      "delete cloud script item failed",
      expect.objectContaining({ error: "delete failed" }),
      expect.objectContaining({ uuid: "fail", errorKind: "fatal" })
    );
    await expect((service as any).storage.get("file_digest")).resolves.toEqual({
      "fail.user.js": "fail-user-old",
      "fail.meta.json": "fail-meta-old",
    });
  });

  it.each([
    {
      title: "transient",
      error: new FileSystemError({
        provider: "webdav",
        message: "Service unavailable",
        status: 503,
        retryable: true,
      }),
      expectedKind: "transient",
      expectedMessage: "Service unavailable",
    },
    {
      title: "conflict",
      error: new FileSystemError({
        provider: "dropbox",
        message: "Path conflict",
        status: 409,
        conflict: true,
      }),
      expectedKind: "conflict",
      expectedMessage: "Path conflict",
    },
  ])(
    "批量删除遇到 typed $title 失败时只阻塞对应脚本并标记 $expectedKind",
    async ({ error, expectedKind, expectedMessage }) => {
      const deleteCalls: string[] = [];
      const fs = createFs({
        delete: vi.fn().mockImplementation(async (path: string) => {
          deleteCalls.push(path);
          if (path === "fail.user.js") {
            throw error;
          }
        }),
        list: vi.fn().mockResolvedValue([
          {
            name: "fail.user.js",
            path: "fail.user.js",
            size: 1,
            digest: "fail-user-new",
            createtime: 1,
            updatetime: 1,
          },
          {
            name: "fail.meta.json",
            path: "fail.meta.json",
            size: 1,
            digest: "fail-meta-new",
            createtime: 1,
            updatetime: 1,
          },
        ]),
      });
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {
          getCloudSync: vi.fn().mockResolvedValue({ ...syncConfig, enable: true, syncDelete: false }),
        } as any,
        {
          scriptCodeDAO: {},
          all: vi.fn().mockResolvedValue([]),
        } as any
      );
      vi.spyOn(service as any, "buildFileSystem").mockResolvedValue(fs);
      const warnSpy = vi.spyOn(service.logger, "warn");
      await (service as any).storage.set("file_digest", {
        "fail.user.js": "fail-user-old",
        "fail.meta.json": "fail-meta-old",
      });

      await service.scriptsDelete([{ uuid: "fail", deleteBy: "user" } as any, { uuid: "ok", deleteBy: "user" } as any]);
      await stackAsyncTask("cloud_sync_queue", async () => "barrier");

      expect(deleteCalls).toEqual(["fail.user.js", "ok.user.js", "ok.meta.json"]);
      expect(warnSpy).toHaveBeenCalledWith(
        "delete cloud script item failed",
        expect.objectContaining({ error: expectedMessage }),
        expect.objectContaining({ uuid: "fail", errorKind: expectedKind })
      );
      await expect((service as any).storage.get("file_digest")).resolves.toEqual({
        "fail.user.js": "fail-user-old",
        "fail.meta.json": "fail-meta-old",
      });
    }
  );

  it("deleteCloudScript 始终执行普通删除", async () => {
    const fs = createFs();
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );
    await (service as any).storage.set("file_digest", {
      "delete-uuid.user.js": "old-user-digest",
      "delete-uuid.meta.json": "old-meta-digest",
    });

    await service.deleteCloudScript(fs, "delete-uuid", false);

    expect((fs.delete as any).mock.calls[0]).toEqual(["delete-uuid.user.js"]);
    expect((fs.delete as any).mock.calls[1]).toEqual(["delete-uuid.meta.json"]);
  });

  it("passes script modifiedDate when pushing script and meta files", async () => {
    const writeMock = vi.fn().mockResolvedValue(undefined);
    const createMock = vi.fn().mockResolvedValue({ write: writeMock });
    const fs = createFs({
      create: createMock,
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {
          get: vi.fn().mockResolvedValue({ code: "// code" }),
        },
        all: vi.fn().mockResolvedValue([]),
      } as any
    );
    const script = {
      uuid: "push-uuid",
      name: "push",
      origin: "origin",
      downloadUrl: "download-url",
      checkUpdateUrl: "check-update-url",
      updatetime: 1234,
      createtime: 1000,
      status: 1,
      sort: 0,
      metadata: {},
    };

    await service.pushScript(fs, script as any);

    expect(createMock.mock.calls[0]).toEqual(["push-uuid.user.js", { modifiedDate: 1234 }]);
    expect(createMock.mock.calls[1]).toEqual(["push-uuid.meta.json", { modifiedDate: 1234 }]);
  });

  it("uses Date.now as modifiedDate when writing scriptcat-sync.json", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(9876);
    const createMock = vi.fn().mockResolvedValue({
      write: vi.fn().mockResolvedValue(undefined),
    });
    const fs = createFs({
      create: createMock,
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );

    try {
      await service.syncOnce(syncConfig, fs);

      expect(createMock).toHaveBeenCalledWith("scriptcat-sync.json", {
        modifiedDate: 9876,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("uses Date.now as modifiedDate when writing delete tombstone meta", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(6789);
    const createMock = vi.fn().mockResolvedValue({
      write: vi.fn().mockResolvedValue(undefined),
    });
    const fs = createFs({
      create: createMock,
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );

    try {
      await service.deleteCloudScript(fs, "delete-uuid", true);

      expect(createMock).toHaveBeenCalledWith("delete-uuid.meta.json", {
        modifiedDate: 6789,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves cloud-native digest and does not overwrite with pushed md5", async () => {
    // 各后端 digest 格式不一致（webdav/onedrive 是 etag、dropbox 是 content_hash 等），
    // 上传后再次 list 已经能拿到原生 digest 时，必须保留它，不能被本地 md5 覆盖，
    // 否则下次同步比对会因格式不一致而把未变动的脚本判定为已变动并触发不必要的拉取/推送
    const scriptCode = "// code";
    const script = {
      uuid: "push-uuid",
      name: "push",
      origin: "origin",
      downloadUrl: "download-url",
      checkUpdateUrl: "check-update-url",
      updatetime: 1,
      createtime: 1,
      status: 1,
      sort: 0,
      metadata: {},
    };
    const cloudListAfterPush = [
      { name: "push-uuid.user.js", digest: "etag-user-js", updatetime: 1 },
      { name: "push-uuid.meta.json", digest: "etag-meta-json", updatetime: 1 },
    ];
    const fs = createFs({
      list: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(cloudListAfterPush),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {
          get: vi.fn().mockResolvedValue({ code: scriptCode }),
        },
        all: vi.fn().mockResolvedValue([script]),
      } as any
    );

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    await expect((service as any).storage.get("file_digest")).resolves.toEqual({
      "push-uuid.user.js": "etag-user-js",
      "push-uuid.meta.json": "etag-meta-json",
    });
  });

  it("scriptInstall enters cloud_sync queue and updates digest after push", async () => {
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const order: string[] = [];

    // 第一个占用队列的 syncOnce，gate 在 updateFileDigest 阶段
    const syncFs = createFs({
      list: vi
        .fn()
        .mockImplementationOnce(async () => {
          order.push("sync:list");
          return [];
        })
        .mockImplementationOnce(async () => {
          order.push("sync:digest");
          await syncGate;
          return [];
        }),
    });

    const installFs = createFs();
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getCloudSync: vi.fn().mockResolvedValue({ ...syncConfig, enable: true }),
      } as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );

    vi.spyOn(service as any, "buildFileSystem").mockResolvedValue(installFs);
    vi.spyOn(service, "pushScript").mockImplementation(async () => {
      order.push("install:push");
      return {};
    });
    const realUpdateDigest = service.updateFileDigest.bind(service);
    vi.spyOn(service, "updateFileDigest").mockImplementation(async (fs) => {
      await realUpdateDigest(fs);
    });
    vi.spyOn(service, "updateFileDigestForUuids").mockImplementation(async () => {
      order.push("install:digest");
    });

    const syncPromise = service.syncOnce(syncConfig, syncFs);
    await flushMicrotasks();
    expect(order).toEqual(["sync:list", "sync:digest"]);

    await service.scriptInstall({
      script: { uuid: "u1", name: "t" } as any,
      upsertBy: "user",
    } as any);
    await flushMicrotasks();

    // syncOnce 还没释放，install 的 pushScript 不能跑
    expect(order).toEqual(["sync:list", "sync:digest"]);

    releaseSync();
    await syncPromise;

    // 在同一队列上排一个 barrier，barrier 完成意味着 install 任务也已完成
    await stackAsyncTask("cloud_sync_queue", async () => "barrier");

    expect(order).toEqual(["sync:list", "sync:digest", "install:push", "install:digest"]);
  });

  it("scriptInstall 触发 push transient 失败时不污染 file_digest", async () => {
    const fs = createFs();
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getCloudSync: vi.fn().mockResolvedValue({ ...syncConfig, enable: true }),
      } as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );
    const transientError = new FileSystemError({
      provider: "webdav",
      message: "Service unavailable",
      status: 503,
      retryable: true,
    });
    vi.spyOn(service as any, "buildFileSystem").mockResolvedValue(fs);
    vi.spyOn(service, "pushScript").mockRejectedValue(transientError);
    const updateSpy = vi.spyOn(service, "updateFileDigest");
    const errorSpy = vi.spyOn(service.logger, "error").mockImplementation(() => undefined as any);
    await (service as any).storage.set("file_digest", {
      "install-uuid.user.js": "old-user-digest",
      "install-uuid.meta.json": "old-meta-digest",
    });

    await service.scriptInstall({
      script: { uuid: "install-uuid", name: "install" } as any,
      upsertBy: "user",
    } as any);
    await stackAsyncTask("cloud_sync_queue", async () => "barrier");

    expect(updateSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      "push script on install error",
      expect.objectContaining({ error: "Service unavailable" }),
      expect.objectContaining({ errorKind: "transient" })
    );
    await expect((service as any).storage.get("file_digest")).resolves.toEqual({
      "install-uuid.user.js": "old-user-digest",
      "install-uuid.meta.json": "old-meta-digest",
    });
  });

  it("scriptInstall 不应把他端已更新但本机未 pull 的文件标成已同步（避免漏 pull）", async () => {
    const installFs = createFs({
      list: vi.fn().mockResolvedValue([
        {
          name: "install-uuid.user.js",
          path: "install-uuid.user.js",
          size: 1,
          digest: "install-user-etag",
          createtime: 1,
          updatetime: 1,
        },
        {
          name: "install-uuid.meta.json",
          path: "install-uuid.meta.json",
          size: 1,
          digest: "install-meta-etag",
          createtime: 1,
          updatetime: 1,
        },
        // 他端已把 other-uuid 更新到 d2/m2，本机尚未 pull
        {
          name: "other-uuid.user.js",
          path: "other-uuid.user.js",
          size: 1,
          digest: "other-user-d2",
          createtime: 1,
          updatetime: 2,
        },
        {
          name: "other-uuid.meta.json",
          path: "other-uuid.meta.json",
          size: 1,
          digest: "other-meta-m2",
          createtime: 1,
          updatetime: 2,
        },
      ]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getCloudSync: vi.fn().mockResolvedValue({ ...syncConfig, enable: true }),
      } as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );
    vi.spyOn(service as any, "buildFileSystem").mockResolvedValue(installFs);
    vi.spyOn(service, "pushScript").mockResolvedValue({
      "install-uuid.user.js": "install-user-md5",
      "install-uuid.meta.json": "install-meta-md5",
    });
    // 本机上次同步 other-uuid 记录的是旧 d1/m1
    await (service as any).storage.set("file_digest", {
      "other-uuid.user.js": "other-user-d1",
      "other-uuid.meta.json": "other-meta-m1",
    });

    await service.scriptInstall({
      script: { uuid: "install-uuid", name: "install" } as any,
      upsertBy: "user",
    } as any);
    await stackAsyncTask("cloud_sync_queue", async () => "barrier");

    const digest = (await (service as any).storage.get("file_digest")) as Record<string, string>;
    // 本次推送的文件应记录云端原生 digest
    expect(digest["install-uuid.user.js"]).toBe("install-user-etag");
    expect(digest["install-uuid.meta.json"]).toBe("install-meta-etag");
    // 他端未 pull 的更新不能被标成已同步，否则下轮 syncOnce 会早退漏 pull
    expect(digest["other-uuid.user.js"]).toBe("other-user-d1");
    expect(digest["other-uuid.meta.json"]).toBe("other-meta-m1");
  });

  it("scriptsDelete enters cloud_sync queue and updates digest after deleting", async () => {
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const order: string[] = [];

    const syncFs = createFs({
      list: vi
        .fn()
        .mockImplementationOnce(async () => {
          order.push("sync:list");
          return [];
        })
        .mockImplementationOnce(async () => {
          order.push("sync:digest");
          await syncGate;
          return [];
        }),
    });

    const deleteFs = createFs();
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getCloudSync: vi.fn().mockResolvedValue({ ...syncConfig, enable: true }),
      } as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );

    vi.spyOn(service as any, "buildFileSystem").mockResolvedValue(deleteFs);
    vi.spyOn(service, "deleteCloudScript").mockImplementation(async (_fs: any, uuid: string) => {
      order.push(`delete:${uuid}`);
    });
    const realUpdateDigest = service.updateFileDigest.bind(service);
    vi.spyOn(service, "updateFileDigest").mockImplementation(async (fs) => {
      await realUpdateDigest(fs);
    });
    vi.spyOn(service, "updateFileDigestForUuids").mockImplementation(async () => {
      order.push("delete:digest");
    });

    const syncPromise = service.syncOnce(syncConfig, syncFs);
    await flushMicrotasks();
    expect(order).toEqual(["sync:list", "sync:digest"]);

    await service.scriptsDelete([
      { uuid: "from-user", deleteBy: "user" } as any,
      { uuid: "from-sync", deleteBy: "sync" } as any,
    ]);
    await flushMicrotasks();

    // syncOnce 还没释放，delete 任务一步都不能跑
    expect(order).toEqual(["sync:list", "sync:digest"]);

    releaseSync();
    await syncPromise;
    await stackAsyncTask("cloud_sync_queue", async () => "barrier");

    // deleteBy === "sync" 的不应触发云端删除；并且 digest 必须在删除全部完成后才更新
    expect(order).toEqual(["sync:list", "sync:digest", "delete:from-user", "delete:digest"]);
  });

  it("scriptsDelete skips enqueue when all entries are deleteBy=sync", async () => {
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getCloudSync: vi.fn().mockResolvedValue({ ...syncConfig, enable: true }),
      } as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );

    const buildSpy = vi.spyOn(service as any, "buildFileSystem");
    const getCloudSyncSpy = (service as any).systemConfig.getCloudSync as ReturnType<typeof vi.fn>;

    await service.scriptsDelete([{ uuid: "a", deleteBy: "sync" } as any, { uuid: "b", deleteBy: "sync" } as any]);
    await flushMicrotasks();

    // 全部来源是 sync（来自 syncOnce 内部的 deleteScript 回灌），应直接 return
    // 不应去读取云同步配置，也不应建立任何文件系统连接
    expect(getCloudSyncSpy).not.toHaveBeenCalled();
    expect(buildSpy).not.toHaveBeenCalled();
  });

  describe("云同步配置变更调度", () => {
    const alarmGet = vi.fn((_name: string | undefined, callback: (alarm?: chrome.alarms.Alarm) => void) => callback());
    const alarmCreate = vi.fn(
      (_name: string | undefined, _info: chrome.alarms.AlarmCreateInfo, callback?: () => void) => callback?.()
    );
    const alarmClear = vi.fn((_name: string | undefined, callback?: (wasCleared: boolean) => void) => callback?.(true));

    const createService = () => {
      const setCloudSync = vi.fn();
      const systemConfig = Object.assign(Object.create(null) as SystemConfig, { setCloudSync });
      const scriptDAO = Object.assign(Object.create(null) as ScriptDAO, {
        scriptCodeDAO: Object.create(null) as ScriptDAO["scriptCodeDAO"],
        all: vi.fn().mockResolvedValue([]),
      });
      const service = new SynchronizeService(null!, null!, null!, null!, null!, null!, systemConfig, scriptDAO);
      const fs = createFs();
      const buildFileSystem = vi.spyOn(service, "buildFileSystem").mockResolvedValue(fs);
      const syncOnce = vi.spyOn(service, "syncOnce").mockResolvedValue(undefined);
      return { service, setCloudSync, fs, buildFileSystem, syncOnce };
    };

    beforeEach(() => {
      chrome.alarms = Object.assign(Object.create(null) as typeof chrome.alarms, {
        get: alarmGet,
        create: alarmCreate,
        clear: alarmClear,
      });
    });

    // MV3 的 SW 空闲即被回收，每次冷启动都会重跑 init 并用当前配置回调一次 watch。
    // 若在这里同步，同步频率就退化成 SW 冷启动频率（#1670：实测每分钟一轮全量同步）。
    it("启动时配置已启用只确保定时闹钟，不立即同步", async () => {
      const { service, buildFileSystem, syncOnce } = createService();

      service.cloudSyncConfigChange(syncConfig, undefined);
      await flushMicrotasks();

      expect(buildFileSystem).not.toHaveBeenCalled();
      expect(syncOnce).not.toHaveBeenCalled();
      expect(alarmGet).toHaveBeenCalledWith("cloudSync", expect.any(Function));
      expect(alarmCreate).toHaveBeenCalledWith("cloudSync", { periodInMinutes: 30 }, expect.any(Function));
    });

    it("启动时已有旧周期的云同步闹钟会更新为 30 分钟", async () => {
      alarmGet.mockImplementationOnce((_name, callback) =>
        callback({ name: "cloudSync", periodInMinutes: 60 } as chrome.alarms.Alarm)
      );
      const { service } = createService();

      service.cloudSyncConfigChange(syncConfig, undefined);
      await flushMicrotasks();

      expect(alarmCreate).toHaveBeenCalledWith("cloudSync", { periodInMinutes: 30 }, expect.any(Function));
    });

    it("从关闭到启用会同步一次并确保定时闹钟存在", async () => {
      const { service, buildFileSystem, syncOnce } = createService();
      const disabled = { ...syncConfig, enable: false };

      service.cloudSyncConfigChange(syncConfig, disabled);
      await flushMicrotasks();

      expect(buildFileSystem).toHaveBeenCalledTimes(1);
      expect(syncOnce).toHaveBeenCalledTimes(1);
      expect(alarmGet).toHaveBeenCalledTimes(1);
    });

    it("从启用到关闭只清除定时闹钟", async () => {
      const { service, buildFileSystem, syncOnce } = createService();

      service.cloudSyncConfigChange({ ...syncConfig, enable: false }, syncConfig);
      await flushMicrotasks();

      expect(alarmClear).toHaveBeenCalledWith("cloudSync");
      expect(buildFileSystem).not.toHaveBeenCalled();
      expect(syncOnce).not.toHaveBeenCalled();
    });

    it("启用时只修改同步策略不会立即执行全量同步", async () => {
      const { service, buildFileSystem, syncOnce } = createService();

      service.cloudSyncConfigChange({ ...syncConfig, syncDelete: !syncConfig.syncDelete }, syncConfig);
      await flushMicrotasks();

      expect(buildFileSystem).not.toHaveBeenCalled();
      expect(syncOnce).not.toHaveBeenCalled();
      expect(alarmGet).not.toHaveBeenCalled();
      expect(alarmClear).not.toHaveBeenCalled();
    });

    it("等价配置的重复写入不会触发任何动作", async () => {
      const { service, buildFileSystem, syncOnce } = createService();
      const previous = {
        ...syncConfig,
        params: { webdav: { username: "cat", url: "https://dav.example.com" } },
      };
      const equivalent = {
        ...syncConfig,
        params: { webdav: { url: "https://dav.example.com", username: "cat" } },
      };

      service.cloudSyncConfigChange(equivalent, previous);
      await flushMicrotasks();

      expect(buildFileSystem).not.toHaveBeenCalled();
      expect(syncOnce).not.toHaveBeenCalled();
      expect(alarmGet).not.toHaveBeenCalled();
      expect(alarmClear).not.toHaveBeenCalled();
    });

    it("外部写入未提供旧值的启用连接变更也会被防御性暂停且不触发同步", async () => {
      const { service, setCloudSync, buildFileSystem, syncOnce } = createService();
      const previous = {
        ...syncConfig,
        params: { webdav: { url: "https://old.example.com" } },
      };
      const changed = {
        ...syncConfig,
        params: { webdav: { url: "https://new.example.com" } },
      };

      service.cloudSyncConfigChange(previous, undefined);
      await flushMicrotasks();
      buildFileSystem.mockClear();
      syncOnce.mockClear();
      alarmGet.mockClear();
      alarmCreate.mockClear();

      service.cloudSyncConfigChange(changed, undefined);
      await flushMicrotasks();

      expect(setCloudSync).toHaveBeenCalledWith({ ...changed, enable: false });
      expect(alarmClear).toHaveBeenCalledWith("cloudSync");
      expect(buildFileSystem).not.toHaveBeenCalled();
      expect(syncOnce).not.toHaveBeenCalled();
    });
  });

  it("cloudSyncConfigChange swallows buildFileSystem error", async () => {
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );

    const buildErr = new Error("build fs failed");
    vi.spyOn(service as any, "buildFileSystem").mockRejectedValue(buildErr);
    vi.spyOn(service.logger, "error").mockImplementation(() => undefined as any);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);

    try {
      // 冷启动（无 previous）只建闹钟不同步，须由「关→开」这条仍会立即同步的路径触发 buildFileSystem
      service.cloudSyncConfigChange({ ...syncConfig, enable: true }, { ...syncConfig, enable: false });
      await flushMicrotasks();

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("scriptInstall 对已同步过的脚本执行普通覆盖写入", async () => {
    const createCalls: Array<{ name: string; opts: any }> = [];
    const fs = createFs({
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockImplementation(async (name: string, opts: any) => {
        createCalls.push({ name, opts });
        return { write: vi.fn().mockResolvedValue(undefined) };
      }),
    } as unknown as Partial<FileSystem>);
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getCloudSync: vi.fn().mockResolvedValue({ ...syncConfig, enable: true }),
      } as any,
      {
        scriptCodeDAO: {
          get: vi.fn().mockResolvedValue({ code: "// code" }),
        },
        all: vi.fn().mockResolvedValue([]),
      } as any
    );
    vi.spyOn(service as any, "buildFileSystem").mockResolvedValue(fs);
    await service.scriptInstall({
      script: { uuid: "u1", name: "t", origin: "", downloadUrl: "", checkUpdateUrl: "" } as any,
      upsertBy: "user",
    } as any);
    // 在同一队列排一个 barrier，barrier 完成意味着 install 任务已完成
    await stackAsyncTask("cloud_sync_queue", async () => "barrier");

    const userJs = createCalls.find((c) => c.name === "u1.user.js");
    const metaJson = createCalls.find((c) => c.name === "u1.meta.json");
    expect(userJs?.opts).toEqual({ modifiedDate: expect.any(Number) });
    expect(metaJson?.opts).toEqual({ modifiedDate: expect.any(Number) });
  });

  it("本地编辑后即便云端 digest 未变也应推送而非因 digest 相等被跳过", async () => {
    // 云端 digest 只反映云端侧变化，检测不到本地编辑。若脚本本地更新时间已比云端新，
    // 即便 digest 相等也必须上传，否则本地改动永远上不了云（#1）。
    const fs = createFs({
      list: vi
        .fn()
        .mockResolvedValueOnce([
          { name: "u1.user.js", path: "u1.user.js", size: 1, digest: "cu1", createtime: 1, updatetime: 5000 },
          { name: "u1.meta.json", path: "u1.meta.json", size: 1, digest: "cm1", createtime: 1, updatetime: 5000 },
        ])
        .mockResolvedValueOnce([]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// v2" }) },
        all: vi
          .fn()
          .mockResolvedValue([
            { uuid: "u1", name: "t", updatetime: 20_000, createtime: 1, status: 1, sort: 0, metadata: {} },
          ]),
      } as any
    );
    await (service as any).storage.set("file_digest", { "u1.user.js": "cu1", "u1.meta.json": "cm1" });
    await (service as any).storage.set("sync_content_md5", { "u1.user.js": md5OfText("// v1") });
    const pushSpy = vi.spyOn(service, "pushScript").mockResolvedValue({});

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    expect(pushSpy).toHaveBeenCalledWith(fs, expect.objectContaining({ uuid: "u1" }));
  });

  it("pushScript 在 .meta.json 写入失败时带出已成功写入的 .user.js", async () => {
    // 分两次写 .user.js / .meta.json，前者成功后者失败时要让调用方知道 .user.js 已写成功，
    // 才能只保留失败文件的旧 digest、推进成功文件的 digest。
    const fs = createFs({
      create: vi.fn().mockImplementation(async (name: string) => ({
        write: vi.fn().mockImplementation(async () => {
          if (name === "u1.meta.json") throw new Error("meta write failed");
        }),
      })),
    } as unknown as Partial<FileSystem>);
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// code" }) },
      } as any
    );
    const script = {
      uuid: "u1",
      name: "t",
      origin: "",
      downloadUrl: "",
      checkUpdateUrl: "",
      updatetime: 5,
      createtime: 1,
      status: 1,
      sort: 0,
      metadata: {},
    };

    await expect(service.pushScript(fs, script as any)).rejects.toMatchObject({
      writtenFiles: ["u1.user.js"],
    });
  });

  it("新脚本 .meta.json 失败：应推进已成功的 .user.js digest，并在下一轮补传 .meta.json", async () => {
    let failMeta = true;
    let seq = 0;
    const cloud = new Map<string, { digest: string; content: string; updatetime: number }>();
    const cloudFs = createFs({
      list: vi.fn(async () =>
        Array.from(cloud, ([name, f]) => ({
          name,
          path: name,
          size: 1,
          digest: f.digest,
          createtime: 1,
          updatetime: f.updatetime,
        }))
      ),
      create: vi.fn(async (name: string, opts: any) => ({
        write: vi.fn(async (content: string) => {
          const existing = cloud.get(name);
          if (failMeta && name === "u1.meta.json") {
            throw new FileSystemError({ provider: "webdav", message: "meta fail", status: 500, retryable: true });
          }
          cloud.set(name, {
            digest: `d${++seq}`,
            content,
            updatetime: opts?.modifiedDate ?? existing?.updatetime ?? 0,
          });
        }),
      })),
    } as unknown as Partial<FileSystem>);
    const daoScript = {
      uuid: "u1",
      name: "t",
      origin: "",
      downloadUrl: "",
      checkUpdateUrl: "",
      updatetime: 5,
      createtime: 1,
      status: 1,
      sort: 0,
      metadata: {},
    };
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// code" }) },
        all: vi.fn().mockResolvedValue([daoScript]),
        get: vi.fn().mockResolvedValue(daoScript),
      } as any
    );

    // 第一轮：.user.js 成功、.meta.json 失败
    await service.syncOnce({ ...syncConfig, syncStatus: false }, cloudFs);
    expect(cloud.has("u1.user.js")).toBe(true);
    expect(cloud.has("u1.meta.json")).toBe(false);
    const dig1 = (await (service as any).storage.get("file_digest")) as Record<string, string>;
    expect(dig1["u1.user.js"]).toBeDefined(); // 推进已成功文件的 digest
    expect(dig1["u1.meta.json"]).toBeUndefined(); // 失败文件不记录

    // 第二轮：meta 故障恢复，应补传 .meta.json（不因 .user.js digest 相等被当作无变动跳过）
    failMeta = false;
    await service.syncOnce({ ...syncConfig, syncStatus: false }, cloudFs);
    expect(cloud.has("u1.meta.json")).toBe(true);
  });

  // 模拟共享状态的云端存储：list/open/create/delete 操作同一份文件表；
  // 删除不存在的文件抛 typed notFound（模拟 Google Drive 等不幂等的 provider）；
  // failures 中的文件名在写入/删除时抛瞬时错误
  const createCloudStore = (initial: [string, { digest: string; content: string; updatetime: number }][] = []) => {
    const files = new Map(initial);
    const failures = new Set<string>();
    let seq = 0;
    const transientError = (message: string) =>
      new FileSystemError({ provider: "webdav", message, status: 503, retryable: true });
    const notFoundError = (name: string) =>
      new FileSystemError({ provider: "webdav", message: `${name} not found`, status: 404, notFound: true });
    const fs = createFs({
      list: vi.fn(async () =>
        Array.from(files, ([name, f]) => ({
          name,
          path: name,
          size: 1,
          digest: f.digest,
          createtime: 1,
          updatetime: f.updatetime,
        }))
      ),
      open: vi.fn(async (info: { name: string }) => ({
        read: vi.fn(async () => {
          const f = files.get(info.name);
          if (!f) throw notFoundError(info.name);
          return f.content;
        }),
      })),
      create: vi.fn(async (name: string, opts: { modifiedDate?: number }) => ({
        write: vi.fn(async (content: string) => {
          if (failures.has(name)) throw transientError(`write ${name} failed`);
          files.set(name, { digest: `d${++seq}`, content, updatetime: opts?.modifiedDate ?? 0 });
        }),
      })),
      delete: vi.fn(async (name: string) => {
        if (failures.has(name)) throw transientError(`delete ${name} failed`);
        if (!files.has(name)) throw notFoundError(name);
        files.delete(name);
      }),
    } as unknown as Partial<FileSystem>);
    return { fs, files, failures };
  };

  it("生产形态安装消息（不带 updatetime）下 .meta.json 写失败：下一轮同步必须补传", async () => {
    // publishInstallScript 不携带时间字段，pushScript 用 Date.now() 作云端 mtime。
    // .user.js 成功、.meta.json 失败后，下一轮「digest 相等 + 本地时间不比云端新」会跳过整个 uuid，
    // 补传不能依赖时间比较，必须由持久化的 pending 重放兜底。
    const store = createCloudStore([
      ["u1.user.js", { digest: "cu1", content: "// v0", updatetime: 5000 }],
      ["u1.meta.json", { digest: "cm1", content: "{}", updatetime: 5000 }],
    ]);
    const daoScript = {
      uuid: "u1",
      name: "t",
      origin: "",
      downloadUrl: "",
      checkUpdateUrl: "",
      updatetime: 10_000,
      createtime: 1,
      status: 1,
      sort: 0,
      metadata: {},
    };
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getCloudSync: vi.fn().mockResolvedValue({ ...syncConfig, syncStatus: false, enable: true }),
      } as any,
      {
        scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// v1" }) },
        all: vi.fn().mockResolvedValue([daoScript]),
        get: vi.fn().mockResolvedValue(daoScript),
      } as any
    );
    vi.spyOn(service as any, "buildFileSystem").mockResolvedValue(store.fs);
    await (service as any).storage.set("file_digest", { "u1.user.js": "cu1", "u1.meta.json": "cm1" });

    // 第一轮：编辑发布生产形态消息（无 updatetime/createtime），.user.js 成功、.meta.json 失败
    store.failures.add("u1.meta.json");
    await service.scriptInstall({
      script: { uuid: "u1", type: 1, status: 1, name: "t", namespace: "ns" },
      update: true,
      upsertBy: "user",
    } as any);
    await stackAsyncTask("cloud_sync_queue", async () => "barrier");

    expect(store.files.get("u1.user.js")!.content).toBe("// v1");
    expect(store.files.get("u1.meta.json")!.digest).toBe("cm1");

    // 第二轮：provider 恢复。本地 updatetime（10s）早于云端写入时间（Date.now()），
    // 「本地更新」的补偿推送不会触发，.meta.json 仍必须被补传
    store.failures.clear();
    await service.syncOnce({ ...syncConfig, syncStatus: false }, store.fs);

    expect(JSON.parse(store.files.get("u1.meta.json")!.content).uuid).toBe("u1");
  });

  it("云端仅 .meta.json 变化（源码未变）：必须采用云端 meta 而非盖章跳过", async () => {
    const newMeta = JSON.stringify({
      uuid: "u1",
      origin: "https://example.com/o.user.js",
      downloadUrl: "https://example.com/new.user.js",
      checkUpdateUrl: "https://example.com/new.meta.js",
    });
    const store = createCloudStore([
      ["u1.user.js", { digest: "cu1", content: "// v1", updatetime: 5000 }],
      ["u1.meta.json", { digest: "cm2", content: newMeta, updatetime: 6000 }],
    ]);
    const update = vi.fn().mockResolvedValue(true);
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// v1" }) },
        all: vi.fn().mockResolvedValue([
          {
            uuid: "u1",
            name: "t",
            origin: "",
            downloadUrl: "",
            checkUpdateUrl: "",
            updatetime: 4000,
            createtime: 1,
            status: 1,
            sort: 0,
            metadata: {},
          },
        ]),
        update,
      } as any
    );
    // .user.js digest 未变、本地时间不比云端新，旧逻辑会直接跳过并在收尾盖章 meta digest
    await (service as any).storage.set("file_digest", { "u1.user.js": "cu1", "u1.meta.json": "cm1" });

    await service.syncOnce({ ...syncConfig, syncStatus: false }, store.fs);

    expect(update).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({
        downloadUrl: "https://example.com/new.user.js",
        checkUpdateUrl: "https://example.com/new.meta.js",
      })
    );
    // 采用成功后推进内容基线，云端 meta 不再被视为未处理
    await expect((service as any).storage.get("sync_content_md5")).resolves.toMatchObject({
      "u1.meta.json": md5OfText(newMeta),
    });
  });

  it("syncDelete=true 删除部分失败（tombstone 未写入）：SW 重启后下一轮自动补写", async () => {
    const store = createCloudStore([
      ["s1.user.js", { digest: "cu1", content: "// v1", updatetime: 5000 }],
      ["s1.meta.json", { digest: "cm1", content: JSON.stringify({ uuid: "s1" }), updatetime: 5000 }],
    ]);
    const makeService = () => {
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {
          getCloudSync: vi.fn().mockResolvedValue({ ...syncConfig, enable: true, syncDelete: true }),
        } as any,
        {
          scriptCodeDAO: {},
          all: vi.fn().mockResolvedValue([]),
          get: vi.fn().mockResolvedValue(undefined),
        } as any
      );
      vi.spyOn(service as any, "buildFileSystem").mockResolvedValue(store.fs);
      return service;
    };

    // 第一轮：删除 .user.js 成功，写 tombstone 失败
    store.failures.add("s1.meta.json");
    await makeService().scriptsDelete([{ uuid: "s1", deleteBy: "user" } as any]);
    await stackAsyncTask("cloud_sync_queue", async () => "barrier");
    expect(store.files.has("s1.user.js")).toBe(false);
    expect(JSON.parse(store.files.get("s1.meta.json")!.content).isDeleted).toBeUndefined();

    // SW 重启（新实例、共享 storage），provider 恢复：必须补写 tombstone 并清除 pending
    store.failures.clear();
    const service2 = makeService();
    await service2.syncOnce({ ...syncConfig, syncStatus: false, syncDelete: true }, store.fs);

    expect(JSON.parse(store.files.get("s1.meta.json")!.content).isDeleted).toBe(true);
    await expect((service2 as any).storage.get("pending_sync_ops")).resolves.toEqual({});
  });

  it("syncDelete=false 删除部分失败（.meta.json 残留）：下一轮自动清理", async () => {
    const store = createCloudStore([
      ["s1.user.js", { digest: "cu1", content: "// v1", updatetime: 5000 }],
      ["s1.meta.json", { digest: "cm1", content: JSON.stringify({ uuid: "s1" }), updatetime: 5000 }],
    ]);
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getCloudSync: vi.fn().mockResolvedValue({ ...syncConfig, enable: true, syncDelete: false }),
      } as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
        get: vi.fn().mockResolvedValue(undefined),
      } as any
    );
    vi.spyOn(service as any, "buildFileSystem").mockResolvedValue(store.fs);

    // 第一轮：删除 .user.js 成功，删除 .meta.json 失败
    store.failures.add("s1.meta.json");
    await service.scriptsDelete([{ uuid: "s1", deleteBy: "user" } as any]);
    await stackAsyncTask("cloud_sync_queue", async () => "barrier");
    expect(store.files.has("s1.user.js")).toBe(false);
    expect(store.files.has("s1.meta.json")).toBe(true);

    // 第二轮：provider 恢复，残留 .meta.json 必须被清理
    store.failures.clear();
    await service.syncOnce({ ...syncConfig, syncStatus: false, syncDelete: false }, store.fs);

    expect(store.files.size).toBe(0);
  });

  it("删除云端全部失败后：下一轮必须重试删除，而不是把脚本拉回本地", async () => {
    const code = `// ==UserScript==
// @name resurrect
// @namespace ns
// @version 1.0.0
// ==/UserScript==
console.log(1);`;
    const store = createCloudStore([
      ["s1.user.js", { digest: "cu1", content: code, updatetime: 5000 }],
      ["s1.meta.json", { digest: "cm1", content: JSON.stringify({ uuid: "s1" }), updatetime: 5000 }],
    ]);
    const installScript = vi.fn().mockResolvedValue({});
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      { installScript } as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getCloudSync: vi.fn().mockResolvedValue({ ...syncConfig, enable: true, syncDelete: true }),
      } as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
        get: vi.fn().mockResolvedValue(undefined),
      } as any
    );
    vi.spyOn(service as any, "buildFileSystem").mockResolvedValue(store.fs);

    // 第一轮：第一步删除 .user.js 就失败，云端原样保留，本地脚本已删
    store.failures.add("s1.user.js");
    await service.scriptsDelete([{ uuid: "s1", deleteBy: "user" } as any]);
    await stackAsyncTask("cloud_sync_queue", async () => "barrier");
    expect(store.files.has("s1.user.js")).toBe(true);

    // 第二轮：没有持久化删除意图时，「本地无脚本 + 云端有脚本」会被误判为新脚本拉回本地
    store.failures.clear();
    await service.syncOnce({ ...syncConfig, syncStatus: false, syncDelete: true }, store.fs);

    expect(installScript).not.toHaveBeenCalled();
    expect(store.files.has("s1.user.js")).toBe(false);
    expect(JSON.parse(store.files.get("s1.meta.json")!.content).isDeleted).toBe(true);
  });

  it("deleteCloudScript 对云端已不存在的文件幂等成功", async () => {
    const store = createCloudStore();
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { scriptCodeDAO: {} } as any
    );

    await expect(service.deleteCloudScript(store.fs, "gone", false)).resolves.toBeUndefined();
  });

  it("云端孤儿 .meta.json 对账：tombstone 保留，非 tombstone 残留清理", async () => {
    // 他端分片删除残留的普通 .meta.json 若不清理，其他设备会按「无效 meta」重新上传脚本；
    // tombstone 则是删除标记，必须长期保留
    const store = createCloudStore([
      ["t1.meta.json", { digest: "tm1", content: JSON.stringify({ uuid: "t1", isDeleted: true }), updatetime: 5000 }],
      ["t2.meta.json", { digest: "nm1", content: JSON.stringify({ uuid: "t2" }), updatetime: 5000 }],
    ]);
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: {},
        all: vi.fn().mockResolvedValue([]),
      } as any
    );

    await service.syncOnce({ ...syncConfig, syncStatus: false }, store.fs);

    expect(store.files.has("t1.meta.json")).toBe(true);
    expect(store.files.has("t2.meta.json")).toBe(false);
  });

  it("本地编辑经 syncOnce 真实上云，且推进 digest 后下一轮不再重复推送", async () => {
    // 端到端验证 #1：脚本已同步（云端 digest 与本地记录一致），随后本地编辑（updatetime 变新、
    // 但云端文件未变故 digest 仍相等）。syncOnce 必须真正把新内容覆盖上云；
    // 且推进 digest/更新时间后，下一轮应回到稳态不再重复推送。
    let seq = 0;
    const cloud = new Map<string, { digest: string; content: string; updatetime: number }>([
      ["u1.user.js", { digest: "cu1", content: "// v1", updatetime: 5000 }],
      ["u1.meta.json", { digest: "cm1", content: "{}", updatetime: 5000 }],
    ]);
    const writes: string[] = [];
    const cloudFs = createFs({
      list: vi.fn(async () =>
        Array.from(cloud, ([name, f]) => ({
          name,
          path: name,
          size: 1,
          digest: f.digest,
          createtime: 1,
          updatetime: f.updatetime,
        }))
      ),
      create: vi.fn(async (name: string, opts: any) => ({
        write: vi.fn(async (content: string) => {
          const existing = cloud.get(name);
          cloud.set(name, {
            digest: `d${++seq}`,
            content,
            updatetime: opts?.modifiedDate ?? existing?.updatetime ?? 0,
          });
          writes.push(name);
        }),
      })),
    } as unknown as Partial<FileSystem>);
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// v2" }) },
        all: vi.fn().mockResolvedValue([
          {
            uuid: "u1",
            name: "t",
            origin: "",
            downloadUrl: "",
            checkUpdateUrl: "",
            updatetime: 20_000,
            createtime: 1,
            status: 1,
            sort: 0,
            metadata: {},
          },
        ]),
      } as any
    );
    await (service as any).storage.set("file_digest", { "u1.user.js": "cu1", "u1.meta.json": "cm1" });
    await (service as any).storage.set("sync_content_md5", { "u1.user.js": md5OfText("// v1") });

    // 本地编辑（内容 // v1 → // v2，updatetime 20 > 云端 5，digest 仍相等）→ 应真正把 // v2 覆盖上云
    await service.syncOnce({ ...syncConfig, syncStatus: false }, cloudFs);
    expect(cloud.get("u1.user.js")!.content).toBe("// v2");

    // 下一轮：digest 与更新时间已推进，稳态不再重复推送
    writes.length = 0;
    await service.syncOnce({ ...syncConfig, syncStatus: false }, cloudFs);
    expect(writes).toEqual([]);
  });

  it("云端未变且本地更新时间与云端同秒时不触发补偿 push（整秒对齐）", async () => {
    // 本地 updatetime 是客户端毫秒时钟，云端 mtime 是服务端时钟（WebDAV 等仅整秒精度）：
    // 同一秒内的毫秒余数不构成"本地更新"的证据，否则每次编辑上云后都会多一轮冗余覆盖 push
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        { name: "u1.user.js", path: "u1.user.js", size: 1, digest: "cu1", createtime: 1, updatetime: 5000 },
        { name: "u1.meta.json", path: "u1.meta.json", size: 1, digest: "cm1", createtime: 1, updatetime: 5000 },
      ]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// code" }) },
        all: vi
          .fn()
          .mockResolvedValue([
            { uuid: "u1", name: "t", updatetime: 5497, createtime: 1, status: 1, sort: 0, metadata: {} },
          ]),
      } as any
    );
    await (service as any).storage.set("file_digest", { "u1.user.js": "cu1", "u1.meta.json": "cm1" });
    const pushSpy = vi.spyOn(service, "pushScript").mockResolvedValue({});
    const pullSpy = vi.spyOn(service, "pullScript").mockResolvedValue(undefined);

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    expect(pushSpy).not.toHaveBeenCalled();
    expect(pullSpy).not.toHaveBeenCalled();
  });

  describe("云端未变但本地更新时间更晚时按内容判定是否补偿 push（#1863）", () => {
    // 坚果云等后端对内容相同的 PUT 返回成功但不更新 mtime/etag：若仅凭"本地时间更晚"就补偿 push，
    // 云端 mtime 永远追不上本地 updatetime，每轮同步都会重推同一批脚本且不报任何错误
    const metaJsonOf = (downloadUrl: string) =>
      JSON.stringify({ uuid: "u1", origin: "", downloadUrl, checkUpdateUrl: "" });

    const setup = (opts: { localCode: string; localDownloadUrl?: string; cloudCode: string; cloudMeta: string }) => {
      let serverNow = 100_000;
      const cloud = new Map<string, { digest: string; content: string; updatetime: number }>([
        ["u1.user.js", { digest: "e-code", content: opts.cloudCode, updatetime: 5000 }],
        ["u1.meta.json", { digest: "e-meta", content: opts.cloudMeta, updatetime: 5000 }],
      ]);
      const writes: string[] = [];
      const reads: string[] = [];
      const fs = createFs({
        list: vi.fn(async () =>
          Array.from(cloud, ([name, f]) => ({
            name,
            path: name,
            size: 1,
            digest: f.digest,
            createtime: 1,
            updatetime: f.updatetime,
          }))
        ),
        open: vi.fn(async (file: FileInfo) => ({
          read: vi.fn(async () => {
            reads.push(file.name);
            return cloud.get(file.name)!.content;
          }),
        })),
        create: vi.fn(async (name: string) => ({
          write: vi.fn(async (content: string) => {
            writes.push(name);
            const existing = cloud.get(name);
            if (existing && existing.content === content) {
              return;
            }
            cloud.set(name, { digest: `e-${md5OfText(content)}`, content, updatetime: serverNow });
          }),
        })),
      } as unknown as Partial<FileSystem>);
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {
          scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: opts.localCode }) },
          all: vi.fn().mockResolvedValue([
            {
              uuid: "u1",
              name: "t",
              origin: "",
              downloadUrl: opts.localDownloadUrl ?? "",
              checkUpdateUrl: "",
              updatetime: 50_000,
              createtime: 1,
              status: 1,
              sort: 0,
              metadata: {},
            },
          ]),
        } as any
      );
      const runRound = async () => {
        writes.length = 0;
        reads.length = 0;
        serverNow += 1_800_000;
        await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);
        return { writes: [...writes], reads: [...reads] };
      };
      return { service, cloud, runRound };
    };

    it("本地内容与基线一致时不推送也不读取云端", async () => {
      const { service, runRound } = setup({ localCode: "// same", cloudCode: "// same", cloudMeta: metaJsonOf("") });
      await (service as any).storage.set("file_digest", { "u1.user.js": "e-code", "u1.meta.json": "e-meta" });
      await (service as any).storage.set("sync_content_md5", {
        "u1.user.js": md5OfText("// same"),
        "u1.meta.json": md5OfText(metaJsonOf("")),
      });

      for (let i = 0; i < 3; i++) {
        expect(await runRound()).toEqual({ writes: [], reads: [] });
      }
    });

    it("无基线且云端内容与本地一致时不推送，记录基线后后续轮次不再读取云端", async () => {
      const { service, runRound } = setup({ localCode: "// same", cloudCode: "// same", cloudMeta: metaJsonOf("") });
      await (service as any).storage.set("file_digest", { "u1.user.js": "e-code", "u1.meta.json": "e-meta" });

      const first = await runRound();
      expect(first.writes).toEqual([]);
      expect(first.reads.sort()).toEqual(["u1.meta.json", "u1.user.js"]);
      expect(await runRound()).toEqual({ writes: [], reads: [] });
    });

    it("本地代码相对基线已改时补偿 push，之后收敛", async () => {
      const { service, cloud, runRound } = setup({
        localCode: "// v2",
        cloudCode: "// v1",
        cloudMeta: metaJsonOf(""),
      });
      await (service as any).storage.set("file_digest", { "u1.user.js": "e-code", "u1.meta.json": "e-meta" });
      await (service as any).storage.set("sync_content_md5", {
        "u1.user.js": md5OfText("// v1"),
        "u1.meta.json": md5OfText(metaJsonOf("")),
      });

      const first = await runRound();
      expect(first.writes).toContain("u1.user.js");
      expect(cloud.get("u1.user.js")!.content).toBe("// v2");
      expect((await runRound()).writes).toEqual([]);
    });

    it("代码未变但本地 meta 字段相对基线已改时仍补偿 push", async () => {
      const { service, cloud, runRound } = setup({
        localCode: "// same",
        localDownloadUrl: "https://example.com/new.user.js",
        cloudCode: "// same",
        cloudMeta: metaJsonOf(""),
      });
      await (service as any).storage.set("file_digest", { "u1.user.js": "e-code", "u1.meta.json": "e-meta" });
      await (service as any).storage.set("sync_content_md5", {
        "u1.user.js": md5OfText("// same"),
        "u1.meta.json": md5OfText(metaJsonOf("")),
      });

      const first = await runRound();
      expect(first.writes).toContain("u1.meta.json");
      expect(cloud.get("u1.meta.json")!.content).toBe(metaJsonOf("https://example.com/new.user.js"));
      expect((await runRound()).writes).toEqual([]);
    });

    it("云端 meta 自上次同步已变时不以旧基线判定未变，按云端内容比对后补偿 push", async () => {
      // .user.js digest 相等不代表 .meta.json 未变：他端只改了云端 meta 时，本地 meta 仍等于旧基线，
      // 若据此判定"未变"，收尾盖章会把他端的 meta 改动静默标成已同步
      const { service, cloud, runRound } = setup({
        localCode: "// same",
        cloudCode: "// same",
        cloudMeta: metaJsonOf("https://example.com/other.user.js"),
      });
      await (service as any).storage.set("file_digest", { "u1.user.js": "e-code", "u1.meta.json": "e-meta-old" });
      await (service as any).storage.set("sync_content_md5", {
        "u1.user.js": md5OfText("// same"),
        "u1.meta.json": md5OfText(metaJsonOf("")),
      });

      expect((await runRound()).writes).toContain("u1.meta.json");
      expect(cloud.get("u1.meta.json")!.content).toBe(metaJsonOf(""));
      expect((await runRound()).writes).toEqual([]);
    });

    it("无基线且云端 meta 与本地不同时补偿 push", async () => {
      const { service, cloud, runRound } = setup({
        localCode: "// same",
        localDownloadUrl: "https://example.com/new.user.js",
        cloudCode: "// same",
        cloudMeta: metaJsonOf(""),
      });
      await (service as any).storage.set("file_digest", { "u1.user.js": "e-code", "u1.meta.json": "e-meta" });

      expect((await runRound()).writes).toContain("u1.meta.json");
      expect(cloud.get("u1.meta.json")!.content).toBe(metaJsonOf("https://example.com/new.user.js"));
      expect((await runRound()).writes).toEqual([]);
    });
  });

  describe("无变化的轮次减少下载", () => {
    // 坚果云免费版按月限制下载流量，空闲轮次的列目录与状态文件下载都按脚本数线性增长
    const metaJson = JSON.stringify({ uuid: "u1", origin: "", downloadUrl: "", checkUpdateUrl: "" });
    const statusJson = (scripts: Record<string, unknown>) => JSON.stringify({ version: "1", status: { scripts } });
    const u1Status = { enable: true, sort: 0, updatetime: 1000 };

    const setup = (opts: { statusDigest?: (content: string) => string } = {}) => {
      const statusDigest = opts.statusDigest ?? ((content: string) => `e-${md5OfText(content)}`);
      const cloud = new Map<string, { digest: string; content: string }>([
        ["u1.user.js", { digest: "e-code", content: "// same" }],
        ["u1.meta.json", { digest: "e-meta", content: metaJson }],
      ]);
      const putStatus = (content: string) =>
        cloud.set("scriptcat-sync.json", { digest: statusDigest(content), content });
      putStatus(statusJson({ u1: u1Status }));
      const counter = { lists: 0, statusReads: 0, statusWrites: 0 };
      // 本轮开头列目录之后才执行的回调，模拟轮次中途他端写入
      let afterFirstList: (() => void) | undefined;
      const fs = createFs({
        list: vi.fn(async () => {
          counter.lists++;
          const snapshot = Array.from(cloud, ([name, f]) => ({
            name,
            path: name,
            size: 1,
            digest: f.digest,
            createtime: 1,
            updatetime: 5000,
          }));
          afterFirstList?.();
          afterFirstList = undefined;
          return snapshot;
        }),
        open: vi.fn(async (file: FileInfo) => ({
          read: vi.fn(async () => {
            if (file.name === "scriptcat-sync.json") counter.statusReads++;
            return cloud.get(file.name)!.content;
          }),
        })),
        create: vi.fn(async (name: string) => ({
          write: vi.fn(async (content: string) => {
            if (name === "scriptcat-sync.json") {
              counter.statusWrites++;
              putStatus(content);
              return;
            }
            cloud.set(name, { digest: `e-${md5OfText(content)}`, content });
          }),
        })),
      } as unknown as Partial<FileSystem>);
      const local = { uuid: "u1", name: "t", updatetime: 1000, createtime: 1, status: 1, sort: 0, metadata: {} };
      const scriptService = { enableScript: vi.fn().mockResolvedValue(undefined) };
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        scriptService as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {
          scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// same" }) },
          all: vi.fn(async () => [{ ...local }]),
          update: vi.fn().mockResolvedValue(undefined),
        } as any
      );
      const runRound = async () => {
        counter.lists = 0;
        counter.statusReads = 0;
        counter.statusWrites = 0;
        await service.syncOnce(syncConfig, fs);
        return { ...counter };
      };
      const cloudStatus = () => JSON.parse(cloud.get("scriptcat-sync.json")!.content).status.scripts;
      return {
        service,
        cloud,
        local,
        scriptService,
        putStatus,
        cloudStatus,
        runRound,
        setAfterFirstList: (fn: () => void) => (afterFirstList = fn),
        init: () =>
          service.storage.set("file_digest", {
            "u1.user.js": "e-code",
            "u1.meta.json": "e-meta",
          }),
      };
    };

    it("没有写云端的轮次只列一次目录，且不把列目录之后他端的改动记成已同步", async () => {
      const { service, cloud, init, runRound, setAfterFirstList } = setup();
      await init();
      setAfterFirstList(() => cloud.set("u1.user.js", { digest: "e-other-device", content: "// other" }));

      expect((await runRound()).lists).toBe(1);
      const digest = (await service.storage.get("file_digest")) as Record<string, string>;
      expect(digest["u1.user.js"]).toBe("e-code");
    });

    it("状态文件 digest 未变时用本地缓存，不再下载", async () => {
      const { init, runRound } = setup();
      await init();

      expect(await runRound()).toEqual({ lists: 1, statusReads: 1, statusWrites: 0 });
      expect(await runRound()).toEqual({ lists: 1, statusReads: 0, statusWrites: 0 });
    });

    it("状态文件 digest 变了（他端写入）时重新下载并采用", async () => {
      const { init, runRound, putStatus, scriptService } = setup();
      await init();
      await runRound();
      putStatus(statusJson({ u1: { enable: false, sort: 0, updatetime: 2000 } }));

      expect((await runRound()).statusReads).toBe(1);
      expect(scriptService.enableScript).toHaveBeenCalledWith({ uuid: "u1", enable: false });
    });

    it("云端不提供 digest 时不信任缓存，每轮都下载", async () => {
      const { init, runRound } = setup({ statusDigest: () => "" });
      await init();

      expect((await runRound()).statusReads).toBe(1);
      expect((await runRound()).statusReads).toBe(1);
    });

    it("缓存命中但本地状态有变化时，写回前仍读取云端最新状态合并", async () => {
      // digest 只按大小+秒级 mtime 生成的服务端（如 nginx）上，他端写入可能不改 digest：
      // 写回前的重新读取保证不会用旧缓存覆盖他端状态
      const { init, runRound, putStatus, local, cloudStatus } = setup({ statusDigest: () => "weak" });
      await init();
      await runRound();
      const otherDevice = { enable: false, sort: 5, updatetime: 4000 };
      putStatus(statusJson({ u1: u1Status, u2: otherDevice }));
      local.status = SCRIPT_STATUS_DISABLE;
      local.updatetime = 3000;

      const round = await runRound();
      expect(round.statusReads).toBe(1);
      expect(round.statusWrites).toBe(1);
      expect(cloudStatus()).toEqual({
        u1: { enable: false, sort: 0, updatetime: 3000 },
        u2: otherDevice,
      });
    });

    it("本机写入状态文件后，即使 digest 未变下一轮也重新下载", async () => {
      const { init, runRound, local } = setup({ statusDigest: () => "weak" });
      await init();
      await runRound();
      local.status = SCRIPT_STATUS_DISABLE;
      local.updatetime = 3000;
      expect((await runRound()).statusWrites).toBe(1);

      expect((await runRound()).statusReads).toBe(1);
      expect((await runRound()).statusReads).toBe(0);
    });
  });

  it("云端已变而本地内容未变时，即使本地时间戳更大也应 pull 而非 push（同秒竞态 L4）", async () => {
    // 本地 updatetime 是客户端毫秒时钟，云端 mtime 是服务端整秒时钟，两者不可比：
    // 对端更新落在同一秒时，毫秒余数会让本地"看起来更新"而误走 push。
    // 方向判定应基于内容基线：云端 digest 已变、本地内容自上次同步未变 → pull。
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        { name: "u1.user.js", path: "u1.user.js", size: 1, digest: "cu2", createtime: 1, updatetime: 5000 },
        { name: "u1.meta.json", path: "u1.meta.json", size: 1, digest: "cm2", createtime: 1, updatetime: 5000 },
      ]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// code" }) },
        all: vi
          .fn()
          .mockResolvedValue([
            { uuid: "u1", name: "t", updatetime: 5497, createtime: 1, status: 1, sort: 0, metadata: {} },
          ]),
      } as any
    );
    await (service as any).storage.set("file_digest", { "u1.user.js": "cu1", "u1.meta.json": "cm1" });
    await (service as any).storage.set("sync_content_md5", { "u1.user.js": md5OfText("// code") });
    const pushSpy = vi.spyOn(service, "pushScript").mockResolvedValue({});
    const pullSpy = vi.spyOn(service, "pullScript").mockResolvedValue(undefined);

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    expect(pullSpy).toHaveBeenCalledWith(fs, expect.anything(), undefined, expect.objectContaining({ uuid: "u1" }));
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it("本地与云端都已修改时不自动覆盖任何一端：保留旧 digest 并通知一次", async () => {
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        { name: "u1.user.js", path: "u1.user.js", size: 1, digest: "cu2", createtime: 1, updatetime: 5000 },
        { name: "u1.meta.json", path: "u1.meta.json", size: 1, digest: "cm2", createtime: 1, updatetime: 5000 },
      ]),
      open: vi.fn().mockImplementation(async () => ({
        read: vi.fn().mockResolvedValue("// cloud edit"),
      })),
    });
    const notificationSpy = vi.spyOn(chrome.notifications, "create");
    const cacheSpy = vi.spyOn(cacheInstance, "set");
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// local edit" }) },
        all: vi
          .fn()
          .mockResolvedValue([
            { uuid: "u1", name: "t", updatetime: 5497, createtime: 1, status: 1, sort: 0, metadata: {} },
          ]),
      } as any
    );
    await (service as any).storage.set("file_digest", { "u1.user.js": "cu1", "u1.meta.json": "cm1" });
    await (service as any).storage.set("sync_content_md5", { "u1.user.js": md5OfText("// base") });
    const pushSpy = vi.spyOn(service, "pushScript").mockResolvedValue({});
    const pullSpy = vi.spyOn(service, "pullScript").mockResolvedValue(undefined);

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    expect(pushSpy).not.toHaveBeenCalled();
    expect(pullSpy).not.toHaveBeenCalled();
    expect(notificationSpy).toHaveBeenCalledTimes(1);
    expect(cacheSpy).toHaveBeenCalledWith(expect.stringMatching(/^notification:.*:options$/), {
      url: chrome.runtime.getURL("/src/options.html#/settings?section=sync"),
    });
    // 冲突文件保留旧 digest，下一轮仍能识别云端变化
    await expect((service as any).storage.get("file_digest")).resolves.toMatchObject({
      "u1.user.js": "cu1",
      "u1.meta.json": "cm1",
    });
  });

  it("Service Worker 重启后同一批冲突仍只通知一次", async () => {
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        { name: "u1.user.js", path: "u1.user.js", size: 1, digest: "cu2", createtime: 1, updatetime: 5000 },
        { name: "u1.meta.json", path: "u1.meta.json", size: 1, digest: "cm2", createtime: 1, updatetime: 5000 },
      ]),
      open: vi.fn().mockImplementation(async () => ({
        read: vi.fn().mockResolvedValue("// cloud edit"),
      })),
    });
    const notificationSpy = vi.spyOn(chrome.notifications, "create");
    const scriptDAO = {
      scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// local edit" }) },
      all: vi
        .fn()
        .mockResolvedValue([
          { uuid: "u1", name: "t", updatetime: 5497, createtime: 1, status: 1, sort: 0, metadata: {} },
        ]),
    } as any;
    const makeService = () =>
      new SynchronizeService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, scriptDAO);
    const firstService = makeService();
    await (firstService as any).storage.set("file_digest", { "u1.user.js": "cu1", "u1.meta.json": "cm1" });
    await (firstService as any).storage.set("sync_content_md5", { "u1.user.js": md5OfText("// base") });

    await firstService.syncOnce({ ...syncConfig, syncStatus: false }, fs);
    const restartedService = makeService();
    await restartedService.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    expect(notificationSpy).toHaveBeenCalledTimes(1);
  });

  it("云端已变但内容与本地一致时直接收敛基线，不 push 不 pull 不通知", async () => {
    // 两台设备做了同样的编辑（或本机记账失败后云端内容实为本机所写）：
    // 内容一致只是基线过期，采用云端 digest 收敛即可，不算冲突
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        { name: "u1.user.js", path: "u1.user.js", size: 1, digest: "cu2", createtime: 1, updatetime: 5000 },
        { name: "u1.meta.json", path: "u1.meta.json", size: 1, digest: "cm2", createtime: 1, updatetime: 5000 },
      ]),
      open: vi.fn().mockImplementation(async () => ({
        read: vi.fn().mockResolvedValue("// same edit"),
      })),
    });
    const notificationSpy = vi.spyOn(chrome.notifications, "create");
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// same edit" }) },
        all: vi
          .fn()
          .mockResolvedValue([
            { uuid: "u1", name: "t", updatetime: 5497, createtime: 1, status: 1, sort: 0, metadata: {} },
          ]),
      } as any
    );
    await (service as any).storage.set("file_digest", { "u1.user.js": "cu1", "u1.meta.json": "cm1" });
    await (service as any).storage.set("sync_content_md5", { "u1.user.js": md5OfText("// base") });
    const pushSpy = vi.spyOn(service, "pushScript").mockResolvedValue({});
    const pullSpy = vi.spyOn(service, "pullScript").mockResolvedValue(undefined);

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    expect(pushSpy).not.toHaveBeenCalled();
    expect(pullSpy).not.toHaveBeenCalled();
    expect(notificationSpy).not.toHaveBeenCalled();
    // digest 与内容基线一并推进，下一轮回到稳态
    await expect((service as any).storage.get("file_digest")).resolves.toMatchObject({
      "u1.user.js": "cu2",
      "u1.meta.json": "cm2",
    });
    await expect((service as any).storage.get("sync_content_md5")).resolves.toMatchObject({
      "u1.user.js": md5OfText("// same edit"),
    });
  });

  it("无本地内容基线时退回时间比较决定方向（升级兼容）", async () => {
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        { name: "u1.user.js", path: "u1.user.js", size: 1, digest: "cu2", createtime: 1, updatetime: 5000 },
        { name: "u1.meta.json", path: "u1.meta.json", size: 1, digest: "cm2", createtime: 1, updatetime: 5000 },
      ]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// code" }) },
        all: vi
          .fn()
          .mockResolvedValue([
            { uuid: "u1", name: "t", updatetime: 20_000, createtime: 1, status: 1, sort: 0, metadata: {} },
          ]),
      } as any
    );
    await (service as any).storage.set("file_digest", { "u1.user.js": "cu1", "u1.meta.json": "cm1" });
    const pushSpy = vi.spyOn(service, "pushScript").mockResolvedValue({});
    const pullSpy = vi.spyOn(service, "pullScript").mockResolvedValue(undefined);

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    expect(pushSpy).toHaveBeenCalledWith(fs, expect.objectContaining({ uuid: "u1" }));
    expect(pullSpy).not.toHaveBeenCalled();
  });

  it("无基线回退的时间比较也按整秒对齐：同秒不判本地更新，应 pull", async () => {
    // 回退规则仍是跨时钟域比较，同秒内毫秒余数会把"对端刚更新"误判成"本地更新"（L4），
    // 截断到整秒后同秒判 pull，让较新的云端内容能同步下来
    const fs = createFs({
      list: vi.fn().mockResolvedValue([
        { name: "u1.user.js", path: "u1.user.js", size: 1, digest: "cu2", createtime: 1, updatetime: 5000 },
        { name: "u1.meta.json", path: "u1.meta.json", size: 1, digest: "cm2", createtime: 1, updatetime: 5000 },
      ]),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// code" }) },
        all: vi
          .fn()
          .mockResolvedValue([
            { uuid: "u1", name: "t", updatetime: 5497, createtime: 1, status: 1, sort: 0, metadata: {} },
          ]),
      } as any
    );
    await (service as any).storage.set("file_digest", { "u1.user.js": "cu1", "u1.meta.json": "cm1" });
    const pushSpy = vi.spyOn(service, "pushScript").mockResolvedValue({});
    const pullSpy = vi.spyOn(service, "pullScript").mockResolvedValue(undefined);

    await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

    expect(pullSpy).toHaveBeenCalledWith(fs, expect.anything(), undefined, expect.objectContaining({ uuid: "u1" }));
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it("pull 成功后记录内容基线，供下轮云端再变时判定本地是否也改过", async () => {
    const installScript = vi.fn().mockResolvedValue(undefined);
    const pulledCode = `// ==UserScript==
// @name Baseline Test
// @namespace sync-test
// @match https://example.com/*
// ==/UserScript==
console.log("ok");`;
    const pulledMeta = JSON.stringify({ uuid: "baseline-uuid" });
    const fs = createFs({
      open: vi.fn().mockImplementation(async (file) => ({
        read: vi.fn().mockResolvedValue(file.name.endsWith(".user.js") ? pulledCode : pulledMeta),
      })),
    });
    const service = new SynchronizeService(
      {} as any,
      {} as any,
      { installScript } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { scriptCodeDAO: {} } as any
    );

    await service.pullScript(
      fs,
      {
        script: {
          name: "baseline-uuid.user.js",
          path: "baseline-uuid.user.js",
          size: 1,
          digest: "d1",
          createtime: 1,
          updatetime: 12345,
        },
        meta: {
          name: "baseline-uuid.meta.json",
          path: "baseline-uuid.meta.json",
          size: 1,
          digest: "d2",
          createtime: 1,
          updatetime: 1,
        },
      },
      undefined
    );

    await expect((service as any).storage.get("sync_content_md5")).resolves.toMatchObject({
      "baseline-uuid.user.js": md5OfText(pulledCode),
      "baseline-uuid.meta.json": md5OfText(pulledMeta),
    });
  });

  describe("覆盖可见性", () => {
    const makeService = (scriptCodeDAO: any) =>
      new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { scriptCodeDAO } as any
      );

    it("云端已变但本地无内容基线时，方向判定标记为 unverified（可能覆盖未知改动）", async () => {
      const service = makeService({ get: vi.fn().mockResolvedValue(undefined) });
      const cloudFile = { name: "u1.user.js", updatetime: 100_000 } as any;
      const script = { uuid: "u1", name: "u1", updatetime: 200_000, createtime: 1 } as any;

      const direction = await (service as any).decideDirectionOnRemoteChange(createFs(), cloudFile, script, {});

      expect(direction).toEqual({ action: "push", unverified: true });
    });

    it("有内容基线且本地未改时，pull 不标记 unverified", async () => {
      const code = "// code";
      const service = makeService({ get: vi.fn().mockResolvedValue({ code }) });
      const cloudFile = { name: "u1.user.js", updatetime: 100_000 } as any;
      const script = { uuid: "u1", name: "u1", updatetime: 200_000, createtime: 1 } as any;

      const direction = await (service as any).decideDirectionOnRemoteChange(createFs(), cloudFile, script, {
        "u1.user.js": md5OfText(code),
      });

      expect(direction).toEqual({ action: "pull" });
    });

    it("同一轮多个覆盖不再发送桌面通知（覆盖降级为信息级，只记录日志与计数）", async () => {
      const fs = createFs({
        list: vi
          .fn()
          .mockResolvedValueOnce([
            { name: "u1.user.js", path: "u1.user.js", size: 1, digest: "c1", createtime: 1, updatetime: 100_000 },
            { name: "u1.meta.json", path: "u1.meta.json", size: 1, digest: "m1", createtime: 1, updatetime: 100_000 },
            { name: "u2.user.js", path: "u2.user.js", size: 1, digest: "c2", createtime: 1, updatetime: 100_000 },
            { name: "u2.meta.json", path: "u2.meta.json", size: 1, digest: "m2", createtime: 1, updatetime: 100_000 },
          ])
          .mockResolvedValueOnce([]),
      });
      const notificationSpy = vi.spyOn(chrome.notifications, "create");
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {
          scriptCodeDAO: { get: vi.fn().mockResolvedValue(undefined) },
          all: vi.fn().mockResolvedValue([
            { uuid: "u1", name: "u1", updatetime: 200_000, createtime: 1, status: 1, sort: 0, metadata: {} },
            { uuid: "u2", name: "u2", updatetime: 200_000, createtime: 1, status: 1, sort: 1, metadata: {} },
          ]),
        } as any
      );
      vi.spyOn(service, "pushScript").mockResolvedValue({});

      await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

      expect(notificationSpy).not.toHaveBeenCalled();
      const state = await (service as any).storage.get("cloud_sync_state");
      expect(state.counts).toMatchObject({ overwrite: 2 });
    });

    it("兜底覆盖写入失败时不计数，下一轮真正覆盖成功才计数（覆盖不再触发通知）", async () => {
      // 覆盖计数必须以"写入已发生"为前提：失败轮不能谎报覆盖；
      // 覆盖已降级为信息级，任意轮次都不再弹桌面通知
      const fs = createFs({
        list: vi.fn().mockResolvedValue([
          { name: "u1.user.js", path: "u1.user.js", size: 1, digest: "c1", createtime: 1, updatetime: 100_000 },
          { name: "u1.meta.json", path: "u1.meta.json", size: 1, digest: "m1", createtime: 1, updatetime: 100_000 },
        ]),
      });
      const notificationSpy = vi.spyOn(chrome.notifications, "create");
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {
          scriptCodeDAO: { get: vi.fn().mockResolvedValue(undefined) },
          all: vi
            .fn()
            .mockResolvedValue([
              { uuid: "u1", name: "u1", updatetime: 200_000, createtime: 1, status: 1, sort: 0, metadata: {} },
            ]),
        } as any
      );
      vi.spyOn(service, "pushScript").mockRejectedValueOnce(new Error("cloud write failed")).mockResolvedValue({});

      await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

      expect(notificationSpy).not.toHaveBeenCalled();
      let state = await (service as any).storage.get("cloud_sync_state");
      expect(state.counts).toMatchObject({ overwrite: 0, failed: 1 });

      await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

      expect(notificationSpy).not.toHaveBeenCalled();
      state = await (service as any).storage.get("cloud_sync_state");
      expect(state.counts).toMatchObject({ overwrite: 1, failed: 0 });
    });

    it("同步完成后写入 cloud_sync_state（覆盖计数与 lastSyncAt）", async () => {
      const fs = createFs({
        list: vi
          .fn()
          .mockResolvedValueOnce([
            { name: "u1.user.js", path: "u1.user.js", size: 1, digest: "cloudD", createtime: 1, updatetime: 100_000 },
            {
              name: "u1.meta.json",
              path: "u1.meta.json",
              size: 1,
              digest: "cloudM",
              createtime: 1,
              updatetime: 100_000,
            },
          ])
          .mockResolvedValueOnce([]),
      });
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {
          scriptCodeDAO: { get: vi.fn().mockResolvedValue(undefined) },
          all: vi
            .fn()
            .mockResolvedValue([
              { uuid: "u1", name: "u1", updatetime: 200_000, createtime: 1, status: 1, sort: 0, metadata: {} },
            ]),
        } as any
      );
      vi.spyOn(service, "pushScript").mockResolvedValue({});

      await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

      const state = await (service as any).storage.get("cloud_sync_state");
      expect(state).toMatchObject({ syncing: false, counts: expect.objectContaining({ overwrite: 1 }) });
      expect(state.lastSyncAt).toBeGreaterThan(0);
    });

    it("单文件同步失败计入 counts.failed", async () => {
      const fs = createFs({ list: vi.fn().mockResolvedValue([]) });
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {
          scriptCodeDAO: {},
          all: vi
            .fn()
            .mockResolvedValue([
              { uuid: "u1", name: "u1", updatetime: 200_000, createtime: 1, status: 1, sort: 0, metadata: {} },
            ]),
        } as any
      );
      vi.spyOn(service, "pushScript").mockRejectedValue(new Error("push failed"));

      await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

      const state = await (service as any).storage.get("cloud_sync_state");
      expect(state.counts).toMatchObject({ failed: 1, conflict: 0, overwrite: 0 });
      expect(state.error).toBeUndefined();
    });

    it("真冲突计入 counts.conflict 且不重复计入 failed", async () => {
      const fs = createFs({
        list: vi.fn().mockResolvedValue([
          { name: "u1.user.js", path: "u1.user.js", size: 1, digest: "cu2", createtime: 1, updatetime: 5000 },
          { name: "u1.meta.json", path: "u1.meta.json", size: 1, digest: "cm2", createtime: 1, updatetime: 5000 },
        ]),
        open: vi.fn().mockImplementation(async () => ({
          read: vi.fn().mockResolvedValue("// cloud edit"),
        })),
      });
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {
          scriptCodeDAO: { get: vi.fn().mockResolvedValue({ code: "// local edit" }) },
          all: vi
            .fn()
            .mockResolvedValue([
              { uuid: "u1", name: "t", updatetime: 5497, createtime: 1, status: 1, sort: 0, metadata: {} },
            ]),
        } as any
      );
      await (service as any).storage.set("file_digest", { "u1.user.js": "cu1", "u1.meta.json": "cm1" });
      await (service as any).storage.set("sync_content_md5", { "u1.user.js": md5OfText("// base") });

      await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

      const state = await (service as any).storage.get("cloud_sync_state");
      expect(state.counts).toMatchObject({ conflict: 1, failed: 0 });
    });

    it("syncOnce 内部失败时写入 error 状态且结束 syncing", async () => {
      const fs = createFs({ list: vi.fn().mockRejectedValue(new Error("list boom")) });
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { scriptCodeDAO: {}, all: vi.fn().mockResolvedValue([]) } as any
      );

      await service.syncOnce({ ...syncConfig, syncStatus: false }, fs);

      const state = await (service as any).storage.get("cloud_sync_state");
      expect(state).toMatchObject({ syncing: false, error: expect.stringContaining("list boom") });
    });
  });

  describe("手动同步 cloudSyncOnce", () => {
    const cfg = (enable: boolean): CloudSyncConfig => ({
      enable,
      syncDelete: false,
      syncStatus: true,
      filesystem: "webdav",
      params: {},
    });

    it("云同步未启用时不触发同步", async () => {
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { getCloudSync: vi.fn().mockResolvedValue(cfg(false)) } as any,
        {} as any
      );
      const syncSpy = vi.spyOn(service, "syncOnce").mockResolvedValue(undefined);

      await service.cloudSyncOnce();

      expect(syncSpy).not.toHaveBeenCalled();
    });

    it("云同步启用时构建文件系统并同步一次", async () => {
      const config = cfg(true);
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { getCloudSync: vi.fn().mockResolvedValue(config) } as any,
        {} as any
      );
      const fsMock = createFs();
      vi.spyOn(service, "buildFileSystem").mockResolvedValue(fsMock);
      const syncSpy = vi.spyOn(service, "syncOnce").mockResolvedValue(undefined);

      await service.cloudSyncOnce();

      expect(syncSpy).toHaveBeenCalledWith(config, fsMock);
    });

    it("构建文件系统失败时写入 error 状态并抛出，供状态条与用户可见", async () => {
      const service = new SynchronizeService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { getCloudSync: vi.fn().mockResolvedValue(cfg(true)) } as any,
        {} as any
      );
      vi.spyOn(service, "buildFileSystem").mockRejectedValue(new Error("WebDAV verify failed"));
      const syncSpy = vi.spyOn(service, "syncOnce").mockResolvedValue(undefined);

      await expect(service.cloudSyncOnce()).rejects.toThrow("WebDAV verify failed");

      expect(syncSpy).not.toHaveBeenCalled();
      const state = await (service as any).storage.get("cloud_sync_state");
      expect(state).toMatchObject({ syncing: false, error: expect.stringContaining("WebDAV verify failed") });
    });
  });
});
