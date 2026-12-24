import { useTranslation } from "react-i18next";
import { RefreshCw } from "lucide-react";
import { Popconfirm } from "@App/pages/components/ui/popconfirm";
import { useSystemConfig } from "@App/pages/options/hooks/useSystemConfig";
import SelectionBar, { SelectionBarButton } from "./SelectionBar";
import { useBatchCheckProgress } from "./checkUpdate";

export interface BatchActionsBarProps {
  selectedCount: number;
  hiddenCount: number;
  onDeselectHidden: () => void;
  allSelected: boolean;
  onToggleSelectAll: () => void;
  onBatchEnable: () => void;
  onBatchDisable: () => void;
  onBatchExport: () => void;
  onBatchDelete: () => void;
  onBatchPinTop: () => void;
  onBatchCheckUpdate: () => void;
  onClose: () => void;
}

export default function BatchActionsBar({
  selectedCount,
  hiddenCount,
  onDeselectHidden,
  allSelected,
  onToggleSelectAll,
  onBatchEnable,
  onBatchDisable,
  onBatchExport,
  onBatchDelete,
  onBatchPinTop,
  onBatchCheckUpdate,
  onClose,
}: BatchActionsBarProps) {
  const { t } = useTranslation();
  const [trashEnabled] = useSystemConfig("trash_enabled");

  return (
    <SelectionBar
      selectedCount={selectedCount}
      hiddenCount={hiddenCount}
      onDeselectHidden={onDeselectHidden}
      allSelected={allSelected}
      onToggleSelectAll={onToggleSelectAll}
      onClose={onClose}
    >
      <SelectionBarButton color="primary" onClick={onBatchEnable}>
        {t("enable")}
      </SelectionBarButton>
      <SelectionBarButton color="muted" onClick={onBatchDisable}>
        {t("disable")}
      </SelectionBarButton>
      <SelectionBarButton color="muted" onClick={onBatchExport}>
        {t("export")}
      </SelectionBarButton>
      {/* 回收站开启时删除可由撤销 toast 和回收站找回，不再二次确认；关闭或配置尚未读到时按不可撤销处理，先确认 */}
      {trashEnabled === true ? (
        <SelectionBarButton color="destructive" onClick={onBatchDelete}>
          {t("delete")}
        </SelectionBarButton>
      ) : (
        <Popconfirm
          description={t("script:confirm_delete_scripts_content", { count: selectedCount })}
          destructive
          confirmText={t("delete")}
          cancelText={t("editor:cancel")}
          onConfirm={onBatchDelete}
        >
          <SelectionBarButton color="destructive">{t("delete")}</SelectionBarButton>
        </Popconfirm>
      )}
      <SelectionBarButton color="muted" onClick={onBatchPinTop}>
        {t("pin_to_top")}
      </SelectionBarButton>
      <BatchCheckUpdateButton onClick={onBatchCheckUpdate} />
    </SelectionBar>
  );
}

// 单独订阅批量检查进度：进度每变一次只重绘这个按钮。检查期间禁用，防止重复发起
function BatchCheckUpdateButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation();
  const progress = useBatchCheckProgress();
  return (
    <SelectionBarButton color="muted" className="disabled:pointer-events-none" disabled={!!progress} onClick={onClick}>
      {progress ? (
        <span className="inline-flex items-center gap-1.5">
          <RefreshCw className="size-3.5 animate-spin" />
          {t("script:update_check.batch_button", progress)}
        </span>
      ) : (
        t("check_update")
      )}
    </SelectionBarButton>
  );
}
