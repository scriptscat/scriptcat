import { describe, expect, it, vi } from "vitest";
import type { Message } from "@Packages/message/types";
import type { ScriptRunResource } from "@App/app/repo/scripts";
import GMApi from "./gm_api";

/** 由用例决定标签页何时建好；0 与 false 表示没有可操作的标签页 */
const createApi = () => {
  let opened!: (tabId: number | false) => void;
  const closeRequests: unknown[] = [];
  const sendMessage = vi.fn(async ({ data }: { data: { api: string; params: unknown[] } }) => {
    if (data.api === "GM_openInTab") return { code: 0, data: await new Promise((resolve) => (opened = resolve)) };
    if (data.api === "GM_closeInTab") closeRequests.push(...data.params);
    return { code: 0, data: true };
  });
  const api = new GMApi("test", { sendMessage } as unknown as Message, { uuid: "tab", value: {} } as ScriptRunResource);
  return { api, closeRequests, opened: (tabId: number | false) => opened(tabId) };
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("GM_openInTab 返回的 close()", () => {
  it("标签页建好之前调用时，建好后关闭，且只关闭一次", async () => {
    const { api, closeRequests, opened } = createApi();
    const tab = api.GM_openInTab("https://example.com/")!;

    tab.close();
    tab.close();
    expect(closeRequests).toEqual([]);

    opened(7);
    await vi.waitFor(() => expect(closeRequests).toEqual([7]));

    const onclose = vi.fn();
    tab.onclose = onclose;
    api.emitEvent("GM_openInTab", "7", { event: "onclose" });
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(tab.closed).toBe(true);
  });

  it("没有调用时，标签页建好后保持打开；之后调用则立即关闭", async () => {
    const { api, closeRequests, opened } = createApi();
    const tab = api.GM_openInTab("https://example.com/")!;
    opened(7);
    await flush();
    expect(closeRequests).toEqual([]);

    tab.close();
    expect(closeRequests).toEqual([7]);
  });

  it("没能打开标签页时，先前的调用不发出关闭请求", async () => {
    const { api, closeRequests, opened } = createApi();
    const tab = api.GM_openInTab("https://example.com/")!;
    tab.close();
    opened(false);
    await vi.waitFor(() => expect(tab.closed).toBe(true));
    expect(closeRequests).toEqual([]);
  });
});
