import { describe, it, expect, vi, afterEach } from "vitest";
import { leaveInstallLanding } from "./leave";

describe("leaveInstallLanding —— 脚本链接被改到落地页后，落地页自己离开", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("标签页里有可退的网页时退回原网页", () => {
    vi.spyOn(history, "length", "get").mockReturnValue(2);
    const back = vi.spyOn(history, "back").mockImplementation(() => {});
    const remove = vi.spyOn(chrome.tabs, "remove");
    leaveInstallLanding();
    expect(back).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
  });

  it("专为这个链接新开的标签页（没有可退的网页）直接关掉", async () => {
    vi.spyOn(history, "length", "get").mockReturnValue(1);
    const back = vi.spyOn(history, "back").mockImplementation(() => {});
    // chrome mock 没有 getCurrent，临时补上
    Object.defineProperty(chrome.tabs, "getCurrent", {
      configurable: true,
      value: vi.fn().mockResolvedValue({ id: 7 } as chrome.tabs.Tab),
    });
    const remove = vi.spyOn(chrome.tabs, "remove").mockResolvedValue(undefined);
    try {
      leaveInstallLanding();
      await vi.waitFor(() => expect(remove).toHaveBeenCalledWith(7));
      expect(back).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(chrome.tabs, "getCurrent");
    }
  });
});
