import { useTranslation } from "react-i18next";
import { TriangleAlert } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@App/pages/components/ui/alert-dialog";
import { ConfirmNameList } from "@App/pages/components/ConfirmNameList";

export interface PurgeConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  count: number;
  /** 逐个列出将被删除的脚本；清空整个回收站时不传 */
  names?: string[];
  onConfirm: () => void;
}

/** 回收站的彻底删除确认（清空全部 / 批量选中项，桌面与移动端共用） */
export function PurgeConfirmDialog({ open, onOpenChange, title, count, names, onConfirm }: PurgeConfirmDialogProps) {
  const { t } = useTranslation();
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{t("script:trash_purge_confirm_body", { count })}</AlertDialogDescription>
        </AlertDialogHeader>
        {names && <ConfirmNameList names={names} />}
        <div className="flex items-center gap-2 px-3 py-2.5 rounded-sm bg-destructive/10">
          <TriangleAlert className="w-3.5 h-3.5 shrink-0 text-destructive" />
          <span className="text-xs font-medium text-destructive">{t("script:trash_purge_confirm_warn")}</span>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("editor:cancel")}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>
            {t("script:trash_purge")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
