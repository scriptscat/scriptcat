import type { TFunction } from "i18next";
import { notify } from "@App/pages/components/ui/toast";
import { requestRestoreScripts } from "@App/pages/store/features/script";

/** 脚本移入回收站后的结果提示，附带撤销入口；仅在确认回收站已开启时使用 */
export function notifyMovedToTrash(t: TFunction, uuids: string[], description?: string) {
  const undo = async () => {
    try {
      const ret = await requestRestoreScripts(uuids);
      if (ret?.restored.length) {
        // 还原会广播 installScript，脚本列表的订阅会自动刷新，无需手动 reload
        notify.success(t("script:trash_undo_success"));
      } else {
        notify.error(t("script:trash_undo_failed"));
      }
    } catch {
      notify.error(t("script:trash_undo_failed"));
    }
  };
  notify.success(
    uuids.length === 1 ? t("script:trash_moved_single") : t("script:trash_moved_batch", { count: uuids.length }),
    {
      description,
      action: { label: t("script:trash_undo"), onClick: () => void undo() },
    }
  );
}
