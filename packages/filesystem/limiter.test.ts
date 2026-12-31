import { afterEach, describe, expect, it, vi } from "vitest";
import { FileSystemError } from "./error";
import type FileSystem from "./filesystem";
import type { FileInfo, FileReader, FileWriter } from "./filesystem";
import LimiterFileSystem, { RateLimiter } from "./limiter";

function createFs(): FileSystem {
  return {
    verify: vi.fn(async () => {}),
    open: vi.fn(async () => {
      const reader: FileReader = {
        read: vi.fn(async () => "content"),
      };
      return reader;
    }),
    openDir: vi.fn(async () => createFs()),
    create: vi.fn(async () => {
      const writer: FileWriter = {
        write: vi.fn(async () => {}),
      };
      return writer;
    }),
    createDir: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    list: vi.fn(async () => []),
    getDirUrl: vi.fn(async () => "url"),
  };
}

const file: FileInfo = {
  name: "test.user.js",
  path: "/test.user.js",
  size: 1,
  digest: "digest",
  createtime: 1,
  updatetime: 1,
};

describe("LimiterFileSystem", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("should retry list on 429", async () => {
    vi.useFakeTimers();
    const fs = createFs();
    vi.mocked(fs.list).mockRejectedValueOnce(new Error("429 Too Many Requests")).mockResolvedValueOnce([]);
    const limiter = new LimiterFileSystem(fs);

    const promise = limiter.list();
    await vi.runOnlyPendingTimersAsync();

    await expect(promise).resolves.toEqual([]);
    expect(fs.list).toHaveBeenCalledTimes(2);
  });

  it("应当根据 typed rateLimit 错误重试 list", async () => {
    vi.useFakeTimers();
    const fs = createFs();
    vi.mocked(fs.list)
      .mockRejectedValueOnce(
        new FileSystemError({
          provider: "dropbox",
          message: "Quota exhausted",
          status: 429,
          rateLimit: true,
          retryable: true,
        })
      )
      .mockResolvedValueOnce([]);
    const limiter = new LimiterFileSystem(fs);

    const promise = limiter.list();
    await vi.runOnlyPendingTimersAsync();

    await expect(promise).resolves.toEqual([]);
    expect(fs.list).toHaveBeenCalledTimes(2);
  });

  it("应当根据 typed retryable 5xx 错误重试 list", async () => {
    vi.useFakeTimers();
    const fs = createFs();
    vi.mocked(fs.list)
      .mockRejectedValueOnce(
        new FileSystemError({
          provider: "googledrive",
          message: "Service unavailable",
          status: 503,
          retryable: true,
        })
      )
      .mockResolvedValueOnce([]);
    const limiter = new LimiterFileSystem(fs);

    const promise = limiter.list();
    await vi.runOnlyPendingTimersAsync();

    await expect(promise).resolves.toEqual([]);
    expect(fs.list).toHaveBeenCalledTimes(2);
  });

  it("遇到 typed conflict 错误时不能重试 list", async () => {
    const fs = createFs();
    const conflictError = new FileSystemError({
      provider: "onedrive",
      message: "Conflict",
      status: 409,
      conflict: true,
    });
    vi.mocked(fs.list).mockRejectedValueOnce(conflictError);
    const limiter = new LimiterFileSystem(fs);

    await expect(limiter.list()).rejects.toBe(conflictError);
    expect(fs.list).toHaveBeenCalledTimes(1);
  });

  it("should retry verify on 429", async () => {
    vi.useFakeTimers();
    const fs = createFs();
    vi.mocked(fs.verify).mockRejectedValueOnce(new Error("429 Too Many Requests")).mockResolvedValueOnce(undefined);
    const limiter = new LimiterFileSystem(fs);

    const promise = limiter.verify();
    await vi.runOnlyPendingTimersAsync();

    await expect(promise).resolves.toBeUndefined();
    expect(fs.verify).toHaveBeenCalledTimes(2);
  });

  it("should retry open on 429", async () => {
    vi.useFakeTimers();
    const fs = createFs();
    const reader: FileReader = { read: vi.fn(async () => "content") };
    vi.mocked(fs.open).mockRejectedValueOnce(new Error("429 Too Many Requests")).mockResolvedValueOnce(reader);
    const limiter = new LimiterFileSystem(fs);

    const promise = limiter.open(file);
    await vi.runOnlyPendingTimersAsync();

    await expect(promise).resolves.toBeDefined();
    expect(fs.open).toHaveBeenCalledTimes(2);
  });

  it("should retry openDir on 429", async () => {
    vi.useFakeTimers();
    const fs = createFs();
    const inner = createFs();
    vi.mocked(fs.openDir).mockRejectedValueOnce(new Error("429 Too Many Requests")).mockResolvedValueOnce(inner);
    const limiter = new LimiterFileSystem(fs);

    const promise = limiter.openDir("/dir");
    await vi.runOnlyPendingTimersAsync();

    await expect(promise).resolves.toBeDefined();
    expect(fs.openDir).toHaveBeenCalledTimes(2);
  });

  it("should retry getDirUrl on 429", async () => {
    vi.useFakeTimers();
    const fs = createFs();
    vi.mocked(fs.getDirUrl).mockRejectedValueOnce(new Error("429 Too Many Requests")).mockResolvedValueOnce("url");
    const limiter = new LimiterFileSystem(fs);

    const promise = limiter.getDirUrl();
    await vi.runOnlyPendingTimersAsync();

    await expect(promise).resolves.toBe("url");
    expect(fs.getDirUrl).toHaveBeenCalledTimes(2);
  });

  it("should not retry create on 429", async () => {
    const fs = createFs();
    vi.mocked(fs.create).mockRejectedValueOnce(new Error("429 Too Many Requests"));
    const limiter = new LimiterFileSystem(fs);

    await expect(limiter.create(file.path)).rejects.toThrow("429 Too Many Requests");
    expect(fs.create).toHaveBeenCalledTimes(1);
  });

  it("should pass FileCreateOptions through create", async () => {
    const fs = createFs();
    const limiter = new LimiterFileSystem(fs);
    await limiter.create(file.path, { modifiedDate: 123 });
    expect(fs.create).toHaveBeenCalledWith(file.path, { modifiedDate: 123 });
  });

  it("should pass FileCreateOptions through createDir", async () => {
    const fs = createFs();
    const limiter = new LimiterFileSystem(fs);
    await limiter.createDir("/dir", { modifiedDate: 456 });
    expect(fs.createDir).toHaveBeenCalledWith("/dir", { modifiedDate: 456 });
  });

  it("should not retry delete on 429", async () => {
    const fs = createFs();
    vi.mocked(fs.delete).mockRejectedValueOnce(new Error("429 Too Many Requests"));
    const limiter = new LimiterFileSystem(fs);

    await expect(limiter.delete("/test.user.js")).rejects.toThrow("429 Too Many Requests");
    expect(fs.delete).toHaveBeenCalledTimes(1);
  });

  it("should not retry createDir on 429", async () => {
    const fs = createFs();
    vi.mocked(fs.createDir).mockRejectedValueOnce(new Error("429 Too Many Requests"));
    const limiter = new LimiterFileSystem(fs);

    await expect(limiter.createDir("/dir")).rejects.toThrow("429 Too Many Requests");
    expect(fs.createDir).toHaveBeenCalledTimes(1);
  });

  it("should not retry writer.write on 429", async () => {
    const fs = createFs();
    const write = vi.fn(async () => {});
    vi.mocked(fs.create).mockResolvedValueOnce({
      write,
    });
    write.mockRejectedValueOnce(new Error("429 Too Many Requests"));
    const limiter = new LimiterFileSystem(fs);
    const writer = await limiter.create(file.path);

    await expect(writer.write("content")).rejects.toThrow("429 Too Many Requests");
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("writer.write 遇到 typed retryable 错误时仍不能重试", async () => {
    const fs = createFs();
    const write = vi.fn(async () => {});
    const retryableError = new FileSystemError({
      provider: "googledrive",
      message: "Service unavailable",
      status: 503,
      retryable: true,
    });
    vi.mocked(fs.create).mockResolvedValueOnce({
      write,
    });
    write.mockRejectedValueOnce(retryableError);
    const limiter = new LimiterFileSystem(fs);
    const writer = await limiter.create(file.path);

    await expect(writer.write("content")).rejects.toBe(retryableError);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("should retry reader.read on 429", async () => {
    vi.useFakeTimers();
    const fs = createFs();
    const read = vi.fn(async () => "content");
    vi.mocked(fs.open).mockResolvedValueOnce({
      read,
    });
    read.mockRejectedValueOnce(new Error("429 Too Many Requests"));
    read.mockResolvedValueOnce("content");
    const limiter = new LimiterFileSystem(fs);
    const reader = await limiter.open(file);

    const promise = reader.read("string");
    await vi.runOnlyPendingTimersAsync();

    await expect(promise).resolves.toBe("content");
    expect(read).toHaveBeenCalledTimes(2);
  });

  describe("指定重试策略", () => {
    const unavailable = () =>
      new FileSystemError({ provider: "webdav", message: "Internal Server Error", status: 500, retryable: true });

    it("达到指定的重试次数后立即报错，并逐次通知进度", async () => {
      vi.useFakeTimers();
      const fs = createFs();
      vi.mocked(fs.verify).mockImplementation(async () => {
        throw unavailable();
      });
      const onRetry = vi.fn();
      const promise = new LimiterFileSystem(fs, new RateLimiter(5, { maxRetries: 3, onRetry })).verify();
      const rejected = expect(promise).rejects.toMatchObject({ status: 500 });
      await vi.advanceTimersByTimeAsync(2000 + 4000 + 8000);
      await rejected;

      expect(fs.verify).toHaveBeenCalledTimes(4);
      expect(onRetry.mock.calls.map(([info]) => info)).toEqual(
        [1, 2, 3].map((attempt) => ({ attempt, maxRetries: 3, status: 500, message: "Internal Server Error" }))
      );
    });

    it("未指定时仍最多重试 10 次", async () => {
      vi.useFakeTimers();
      const fs = createFs();
      vi.mocked(fs.verify).mockImplementation(async () => {
        throw unavailable();
      });
      const rejected = expect(new LimiterFileSystem(fs).verify()).rejects.toMatchObject({ status: 500 });
      await vi.advanceTimersByTimeAsync(400_000);
      await rejected;
      expect(fs.verify).toHaveBeenCalledTimes(11);
    });

    it("等待重试期间取消时立即结束，不再发起请求", async () => {
      vi.useFakeTimers();
      const fs = createFs();
      vi.mocked(fs.verify).mockImplementation(async () => {
        throw unavailable();
      });
      const controller = new AbortController();
      const limiter = new LimiterFileSystem(fs, new RateLimiter(5, { maxRetries: 3, signal: controller.signal }));
      const rejected = expect(limiter.verify()).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      await rejected;

      await vi.advanceTimersByTimeAsync(60_000);
      expect(fs.verify).toHaveBeenCalledTimes(1);
      await expect(limiter.create("/a.zip")).rejects.toMatchObject({ name: "AbortError" });
      expect(fs.create).not.toHaveBeenCalled();
    });
  });
});
