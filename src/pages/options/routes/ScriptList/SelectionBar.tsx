import { useState } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@App/pkg/utils/cn";
import { Checkbox } from "@App/pages/components/ui/checkbox";

export interface SelectionBarProps {
  selectedCount: number;
  /** 选中项里被搜索/筛选隐藏的数量，大于 0 时提示并提供取消入口 */
  hiddenCount: number;
  onDeselectHidden: () => void;
  /** 当前可见项是否已全部选中；栏只在有选中项时展开，故未全选即半选 */
  allSelected: boolean;
  onToggleSelectAll: () => void;
  onClose: () => void;
  /** 栏中间的操作按钮，用 SelectionBarButton 渲染 */
  children: React.ReactNode;
}

/**
 * 多选态操作栏外壳：撑开时把同一 h-11 窗口内位于其下方的筛选行顶出可视区，
 * 因此调用方须把本组件与筛选行一起放进 `h-11 overflow-hidden` 的容器。
 */
export default function SelectionBar({
  selectedCount,
  hiddenCount,
  onDeselectHidden,
  allSelected,
  onToggleSelectAll,
  onClose,
  children,
}: SelectionBarProps) {
  const { t } = useTranslation();
  const isOpen = selectedCount > 0;
  const [mounted, setMounted] = useState(false);

  // 打开时立即标记为已挂载以触发展开动画。渲染期对比上一个值再 setState（React 会丢弃本次输出并立即重渲，
  // 不会提交到 DOM/产生级联渲染），等价于原先 useEffect 里的同步 setMounted(true)，但符合 react-hooks 规则。
  if (isOpen && !mounted) {
    setMounted(true);
  }

  return (
    <div
      className={cn(
        "flex items-center overflow-hidden gap-3 px-6 shrink-0 bg-primary/[0.08]",
        // 收起态不能带边框：本组件与筛选行同处一个 h-11 overflow-hidden 容器，
        // 这 1px 会把筛选行整体下推 1px，使筛选行自己的底部分隔线被容器裁掉。
        mounted && "border-b border-primary/20",
        !mounted ? "h-0" : isOpen ? "h-11 animate-expand-bar" : "h-11 animate-collapse-bar",
        mounted ? "visible" : "collapse"
      )}
      onAnimationEnd={() => {
        if (!isOpen) setMounted(false);
      }}
    >
      <Checkbox
        aria-label={t("script:select_all")}
        checked={allSelected ? true : "indeterminate"}
        onCheckedChange={onToggleSelectAll}
      />

      <span className="shrink-0 text-[13px] font-medium text-primary">
        {t("batch_selected", { count: selectedCount })}
      </span>
      {hiddenCount > 0 && (
        <>
          <span className="min-w-0 truncate text-[13px] text-foreground">
            {t("script:selection_hidden", { count: hiddenCount })}
          </span>
          <button
            type="button"
            onClick={onDeselectHidden}
            className="shrink-0 text-[13px] font-medium text-primary hover:underline"
          >
            {t("script:selection_deselect_hidden")}
          </button>
        </>
      )}

      <div className="flex-1" />

      {children}

      <button
        type="button"
        onClick={onClose}
        aria-label={t("close")}
        className="flex items-center justify-center w-7 h-7 rounded-md text-muted-foreground hover:bg-accent/50 transition-colors"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

interface SelectionBarButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  color: "primary" | "muted" | "destructive";
}

// 透传 props + ref：使其可直接作为 Popconfirm（Radix asChild）的 trigger，无需外包 div
export const SelectionBarButton = ({
  color,
  children,
  className,
  ref,
  ...rest
}: SelectionBarButtonProps & { ref?: React.Ref<HTMLButtonElement> }) => (
  <button
    ref={ref}
    type="button"
    className={cn(
      // 实底 + 正常文字色：选择栏本身带底色，镂空灰边灰字的按钮在上面读起来像禁用态(#1839)
      "inline-flex h-7 items-center justify-center gap-1.5 rounded-md border bg-background px-3 text-xs font-medium shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px",
      color === "primary" && "border-primary/60 text-primary hover:bg-primary-light",
      color === "destructive" && "border-destructive/50 text-destructive hover:bg-destructive/10",
      color === "muted" && "border-border text-foreground hover:bg-accent",
      className
    )}
    {...rest}
  >
    {children}
  </button>
);
