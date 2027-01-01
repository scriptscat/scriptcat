import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EventEmitter from "eventemitter3";
import { MessageQueue } from "@Packages/message/message_queue";
import { MockMessage } from "@Packages/message/mock_message";
import { Server, type IGetSender } from "@Packages/message/server";
import type { ExtMessageSender } from "@Packages/message/types";
import { SystemConfig } from "@App/pkg/config/config";
import chromeMock from "@Packages/chrome-extension-mock";
import { initTestEnv } from "@Tests/utils";
import type { GMApiRequest } from "../types";
import PermissionVerify from "../permission_verify";
import type { ValueService } from "../value";
import GMApi, { MockGMExternalDependencies } from "./gm_api";

initTestEnv();

const sender: IGetSender = {
  getSender: () => ({}) as chrome.runtime.MessageSender,
  getType: () => 0,
  isType: () => false,
  getExtMessageSender: () => ({ tabId: 1 }) as ExtMessageSender,
  getConnect: () => undefined,
};

const createGMApi = (dependencies = new MockGMExternalDependencies()) => {
  const message = new MockMessage(new EventEmitter<string, any>());
  const messageQueue = new MessageQueue();
  const server = new Server("serviceWorker", message);
  return new GMApi(
    new SystemConfig(messageQueue),
    new PermissionVerify(server.group("permissionVerify"), messageQueue),
    server.group("runtime"),
    message,
    messageQueue,
    {} as ValueService,
    dependencies
  );
};

const request = (details: GMTypes.NotificationDetails, notificationId?: string) =>
  ({
    params: [details, notificationId],
    script: { uuid: "uuid", name: "test", metadata: {} },
  }) as unknown as GMApiRequest<[GMTypes.NotificationDetails, string | undefined]>;

describe("GM_notification 的 progress", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("创建通知时把进度交给浏览器", async () => {
    const create = vi.spyOn(chrome.notifications, "create").mockResolvedValue("n1" as never);

    await createGMApi().GM_notification(request({ title: "t", text: "x", progress: 40.6 }), sender);

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: "progress", progress: 40 }));
  });

  it("进度为 0 时仍是进度通知", async () => {
    const create = vi.spyOn(chrome.notifications, "create").mockResolvedValue("n1" as never);

    await createGMApi().GM_notification(request({ title: "t", text: "x", progress: 0 }), sender);

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: "progress", progress: 0 }));
  });

  it("用同一 tag 更新通知时带上新进度", async () => {
    const update = vi.spyOn(chrome.notifications, "update").mockResolvedValue(true as never);

    await createGMApi().GM_notification(request({ title: "t", text: "x", progress: 70 }, "n1"), sender);

    expect(update).toHaveBeenCalledWith("n1", expect.objectContaining({ type: "progress", progress: 70 }));
  });

  // Chrome 收到 NaN 会拒绝整条通知
  it.each([["abc"], [null]])("进度不是数字（%s）时仍弹出通知，不带 progress", async (progress) => {
    const create = vi.spyOn(chrome.notifications, "create").mockResolvedValue("n1" as never);

    await createGMApi().GM_notification(
      request({ title: "t", text: "x", progress: progress as unknown as number }),
      sender
    );

    const options = create.mock.calls[0][0] as unknown as chrome.notifications.NotificationOptions;
    expect(options.type).toBe("progress");
    expect(options.progress).toBeUndefined();
  });

  it("没有进度时是普通通知，不带 progress", async () => {
    const create = vi.spyOn(chrome.notifications, "create").mockResolvedValue("n1" as never);

    await createGMApi().GM_notification(request({ title: "t", text: "x" }), sender);

    const options = create.mock.calls[0][0] as unknown as chrome.notifications.NotificationOptions;
    expect(options.type).toBe("basic");
    expect(options.progress).toBeUndefined();
  });
});

describe("GM_notification 的 timeout", () => {
  const dependencies = new MockGMExternalDependencies();
  const emit = vi.fn();
  dependencies.emitEventToTab = emit;
  const closeEvent = expect.objectContaining({
    event: "GM_notification",
    eventId: "n1",
    data: { event: "close", params: { byUser: false } },
  });

  const startWorker = () => {
    const gmApi = createGMApi(dependencies);
    gmApi.handlerNotification();
    return gmApi;
  };
  const stopWorker = () => {
    vi.clearAllTimers();
    chromeMock.alarms.mockWorkerStopped();
  };
  const notifyWith = (gmApi: GMApi, timeout: number) =>
    gmApi.GM_notification(request({ title: "t", text: "x", timeout }), sender);

  beforeEach(() => {
    vi.useFakeTimers();
    chromeMock.alarms.reset();
    emit.mockReset();
    vi.spyOn(chrome.notifications, "create").mockResolvedValue("n1" as never);
    vi.spyOn(chrome.notifications, "clear").mockResolvedValue(true as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("等待期间 Service Worker 被终止时，到期后仍关闭通知并告知脚本", async () => {
    await notifyWith(startWorker(), 40_000);
    stopWorker();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(emit).not.toHaveBeenCalled();

    startWorker();
    chromeMock.alarms.mockFireDue();
    await vi.advanceTimersByTimeAsync(0);

    expect(chrome.notifications.clear).toHaveBeenCalledWith("n1");
    expect(emit).toHaveBeenCalledExactlyOnceWith({ tabId: 1 }, closeEvent);
  });

  it("Service Worker 存活时准时关闭，alarm 不会再通知一次", async () => {
    await notifyWith(startWorker(), 40_000);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(emit).not.toHaveBeenCalled();
    // 两者同时到期
    vi.advanceTimersByTime(1);
    chromeMock.alarms.mockFireDue();
    await vi.advanceTimersByTimeAsync(0);

    expect(emit).toHaveBeenCalledExactlyOnceWith({ tabId: 1 }, closeEvent);
    expect(await chrome.alarms.getAll()).toEqual([]);
  });

  it.each([
    [29_999, 0],
    [30_000, 1],
  ])("timeout 为 %i ms 时设置 %i 个 alarm，且都会关闭", async (timeout, alarms) => {
    await notifyWith(startWorker(), timeout);
    expect(await chrome.alarms.getAll()).toHaveLength(alarms);

    await vi.advanceTimersByTimeAsync(timeout);
    expect(emit).toHaveBeenCalledExactlyOnceWith({ tabId: 1 }, closeEvent);
  });

  it("通知提前关闭时移除 alarm，不为它唤醒后台", async () => {
    await notifyWith(startWorker(), 40_000);
    chromeMock.notifications.onClosedHandler!("n1", true);
    await vi.advanceTimersByTimeAsync(0);

    expect(await chrome.alarms.getAll()).toEqual([]);
  });

  it("alarm 创建失败时仍显示通知，并由计时器关闭", async () => {
    vi.spyOn(chrome.alarms, "create").mockRejectedValueOnce(new Error("too many alarms"));

    await expect(notifyWith(startWorker(), 40_000)).resolves.toBe("n1");
    await vi.advanceTimersByTimeAsync(40_000);

    expect(emit).toHaveBeenCalledExactlyOnceWith({ tabId: 1 }, closeEvent);
  });
});
