import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFileTrack, unmountFileTrack } from "./file-tracker";

class TestHandle {
  getFile = vi.fn<() => Promise<File>>();
  async isSameEntry(other: TestHandle) {
    return this === other;
  }
}

class TestObserver {
  static current: TestObserver;
  observe = vi.fn(async () => {});
  disconnect = vi.fn();

  constructor(private callback: FileSystemEventCallback) {
    TestObserver.current = this;
  }

  emit(root: TestHandle, type = "modified") {
    return this.callback([{ root, type }], this);
  }
}

describe("local file tracker", () => {
  const handle = new TestHandle();
  const fileHandle = handle as unknown as FileSystemFileHandle;
  const update = vi.fn();
  const reportError = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("FileSystemFileHandle", TestHandle);
    vi.stubGlobal("FileSystemObserver", TestObserver);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    startFileTrack(fileHandle, {
      uuid: "fixture",
      fileName: "fixture.user.js",
      setCode: update,
      onFileError: reportError,
    });
  });

  afterEach(async () => {
    await unmountFileTrack(fileHandle);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reobserves an errored event when its file is readable and skips duplicate timestamps", async () => {
    handle.getFile.mockResolvedValue(new File(["edited"], "fixture.user.js", { lastModified: 1 }));
    const observer = TestObserver.current;
    await observer.emit(handle, "errored");
    await observer.emit(handle);
    expect(observer.observe).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledExactlyOnceWith("edited", false);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("disconnects and reports a removed or unreadable file", async () => {
    handle.getFile.mockRejectedValue(new Error("file removed"));
    const observer = TestObserver.current;
    await observer.emit(handle);
    expect(reportError).toHaveBeenCalledOnce();
    expect(observer.disconnect).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps observing after a file text read fails", async () => {
    const unreadable = new File(["old"], "fixture.user.js", { lastModified: 1 });
    vi.spyOn(unreadable, "text").mockRejectedValue(new Error("read failed"));
    const readable = new File(["next"], "fixture.user.js", { lastModified: 2 });
    handle.getFile.mockResolvedValueOnce(unreadable).mockResolvedValueOnce(readable);
    const observer = TestObserver.current;
    await observer.emit(handle);
    await observer.emit(handle);
    expect(observer.disconnect).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledExactlyOnceWith("next", false);
  });

  it("discards a file read already in flight when its observer is unmounted", async () => {
    let release!: (code: string) => void;
    let reading!: () => void;
    const readStarted = new Promise<void>((resolve) => (reading = resolve));
    const file = new File(["before"], "fixture.user.js", { lastModified: 1 });
    vi.spyOn(file, "text").mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
          reading();
        })
    );
    handle.getFile.mockResolvedValue(file);
    const observer = TestObserver.current;
    const delivery = observer.emit(handle);
    await readStarted;
    await expect(unmountFileTrack(fileHandle)).resolves.toBe(true);
    release("stale");
    await delivery;
    expect(observer.disconnect).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
  });
});
