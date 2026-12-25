import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { EMPTY_SPONSORS, type SponsorData } from "@App/pkg/sponsors";
import { makeSponsor, makeSponsorData } from "@Tests/mocks/sponsors";
import type { ScriptMenu } from "@App/app/service/service_worker/types";

const mocks = vi.hoisted(() => ({
  getCurrentTab: vi.fn(async () => ({ id: 7, url: "https://example.com/page" })),
  getEnableScript: vi.fn(async () => true),
  getCheckUpdate: vi.fn(async () => ({ notice: "notice", version: "2.0.0", isRead: false })),
  getMenuExpandNum: vi.fn(async () => 8),
  getScriptListExpandNum: vi.fn(async () => 21),
  getPopupCompactLayout: vi.fn(async () => true),
  getSponsors: vi.fn(async (): Promise<SponsorData> => EMPTY_SPONSORS),
  getShowSponsor: vi.fn(async () => true),
  getProvider: vi.fn(async () => "greasyfork"),
  getPopupData: vi.fn(),
}));

vi.mock("@App/pkg/utils/utils", () => ({ getCurrentTab: mocks.getCurrentTab }));
vi.mock("@App/app/cache", () => ({ cacheInstance: { get: mocks.getProvider } }));
vi.mock("../store/global", () => ({
  systemConfig: {
    getEnableScript: mocks.getEnableScript,
    getCheckUpdate: mocks.getCheckUpdate,
    getMenuExpandNum: mocks.getMenuExpandNum,
    getScriptListExpandNum: mocks.getScriptListExpandNum,
    getPopupCompactLayout: mocks.getPopupCompactLayout,
    getSponsors: mocks.getSponsors,
    getShowSponsor: mocks.getShowSponsor,
  },
}));
vi.mock("../store/features/script", () => ({ popupClient: { getPopupData: mocks.getPopupData } }));

import { preloadPopupData } from "./preload";

function script(uuid: string, enable: boolean): ScriptMenu {
  return {
    uuid,
    name: uuid,
    storageName: uuid,
    enable,
    menus: [],
    runNum: 0,
    runNumByIframe: 0,
    updatetime: 0,
    hasUserConfig: false,
    isEffective: true,
    hasMatchOverride: false,
  };
}

describe("Popup 数据预加载", () => {
  it("应在 React 挂载前并行读取配置并查询当前标签页脚本", async () => {
    mocks.getPopupData.mockResolvedValue({
      pageStatus: "ok",
      scriptList: [script("disabled", false), script("enabled", true)],
      backScriptList: [],
    });

    preloadPopupData();
    await vi.waitFor(() => expect(mocks.getPopupData).toHaveBeenCalled());

    expect(mocks.getPopupData).toHaveBeenCalledWith({ tabId: 7, url: "https://example.com/page" });
    expect(mocks.getPopupCompactLayout).toHaveBeenCalledOnce();
    expect(mocks.getScriptListExpandNum).toHaveBeenCalledOnce();
  });

  it.each([
    ["展示一家", true, "Alpha"],
    ["用户隐藏后不展示", false, undefined],
  ])("弹窗页脚赞助商：%s", async (_, show, expected) => {
    mocks.getSponsors.mockResolvedValue(makeSponsorData({ large: [makeSponsor("Alpha")] }));
    mocks.getShowSponsor.mockResolvedValue(show);
    mocks.getPopupData.mockResolvedValue({ pageStatus: "ok", scriptList: [], backScriptList: [] });
    vi.resetModules();
    const { usePopupDataQuery } = await import("./preload.ts");
    const { result } = renderHook(() => usePopupDataQuery());
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.data?.sponsor?.id).toBe(expected);
  });
});
