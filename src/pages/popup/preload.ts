import type { ScriptMenu, TPopupPageStatus } from "@App/app/service/service_worker/types";
import type { GetPopupDataRes } from "@App/app/service/service_worker/client";
import { ExtVersion } from "@App/app/const";
import { cacheInstance } from "@App/app/cache";
import { getCurrentTab } from "@App/pkg/utils/utils";
import { createPreloadableQuery } from "@App/pages/preloadable-query";
import { popupClient } from "../store/features/script";
import { systemConfig } from "../store/global";
import { activeSponsorTiers, type Sponsor, type SponsorData } from "@App/pkg/sponsors";

export type ScriptProvider = "scriptcat" | "greasyfork" | "openuserjs";

export type PopupInitialData = {
  tabId: number;
  url: string;
  title: string;
  isEnableScript: boolean;
  checkUpdate: { notice: string; version: string; isRead: boolean };
  menuExpandNum: number;
  scriptListExpandNum: number;
  popupCompactLayout: boolean;
  defaultScriptProvider: ScriptProvider;
  pageStatus: TPopupPageStatus;
  scriptList: ScriptMenu[];
  backScriptList: ScriptMenu[];
  sponsor?: Sponsor;
};

/** 排序：启用优先 → 菜单数量多者优先 → 执行次数多者优先 → 更新时间新者优先 */
export const scriptListSorter = (a: ScriptMenu, b: ScriptMenu) =>
  (b.enable ? 1 : 0) - (a.enable ? 1 : 0) ||
  b.menus.length - a.menus.length ||
  b.runNum - a.runNum ||
  b.updatetime - a.updatetime;

/** 每次打开弹窗随机取一家大席位。 */
function pickSponsor(data: SponsorData): Sponsor | undefined {
  const sponsors = activeSponsorTiers(data, "popup", Date.now())[0]?.sponsors ?? [];
  return sponsors[Math.floor(Math.random() * sponsors.length)];
}

const popupDataQuery = createPreloadableQuery<"popup", PopupInitialData>({
  key: (key) => key,
  load: async (_key, signal) => {
    const [
      tab,
      isEnableScript,
      checkUpdate,
      menuExpandNum,
      scriptListExpandNum,
      popupCompactLayout,
      provider,
      sponsors,
      showSponsor,
    ] = await Promise.all([
      getCurrentTab(),
      systemConfig.getEnableScript(),
      systemConfig.getCheckUpdate(),
      systemConfig.getMenuExpandNum(),
      systemConfig.getScriptListExpandNum(),
      systemConfig.getPopupCompactLayout(),
      cacheInstance.get<ScriptProvider>("default_script_provider"),
      systemConfig.getSponsors(),
      systemConfig.getShowSponsor(),
    ]);

    if (signal.aborted) throw new DOMException("Popup preload aborted", "AbortError");

    const tabId = tab?.id ?? -1;
    const url = tab?.url ?? "";
    const title = tab?.title ?? "";
    // 取不到标签页（例如开发者工具窗口）时，同样按「脚本猫触及不到」处理
    const popupData: GetPopupDataRes =
      tabId >= 0 && url
        ? await popupClient.getPopupData({ tabId, url })
        : { pageStatus: "restricted", scriptList: [], backScriptList: [] };

    if (signal.aborted) throw new DOMException("Popup preload aborted", "AbortError");

    return {
      tabId,
      url,
      title,
      isEnableScript,
      checkUpdate: checkUpdate ?? { notice: "", version: ExtVersion, isRead: false },
      menuExpandNum,
      scriptListExpandNum,
      popupCompactLayout,
      defaultScriptProvider: provider ?? "scriptcat",
      pageStatus: popupData.pageStatus,
      scriptList: popupData.scriptList.sort(scriptListSorter),
      backScriptList: popupData.backScriptList,
      sponsor: showSponsor ? pickSponsor(sponsors) : undefined,
    };
  },
});

export function preloadPopupData() {
  popupDataQuery.preload("popup").catch(() => {});
}

export function usePopupDataQuery() {
  return popupDataQuery.useQuery("popup");
}
