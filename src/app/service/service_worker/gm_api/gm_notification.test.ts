import { afterEach, describe, expect, it, vi } from "vitest";
import EventEmitter from "eventemitter3";
import { MessageQueue } from "@Packages/message/message_queue";
import { MockMessage } from "@Packages/message/mock_message";
import { Server, type IGetSender } from "@Packages/message/server";
import type { ExtMessageSender } from "@Packages/message/types";
import { SystemConfig } from "@App/pkg/config/config";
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

const createGMApi = () => {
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
    new MockGMExternalDependencies()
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
