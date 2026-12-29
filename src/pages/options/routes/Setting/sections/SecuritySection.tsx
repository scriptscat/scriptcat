import { useMemo, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { SettingCard } from "../../../components/SettingCard";
import { Textarea } from "@App/pages/components/ui/textarea";
import { useSystemConfig } from "../../../hooks/useSystemConfig";
import { blackListSelfCheck, findIneffectiveBlacklistLines } from "@App/pkg/utils/match";
import { useTranslation } from "react-i18next";
import { cn } from "@App/pkg/utils/cn";

const HINT_ID = "blacklist-feedback";

/** 首个格式错误的行（按原文行号），全部合法时返回 null */
function findInvalidLine(text: string): { index: number; line: string } | null {
  const lines = text.split("\n").map((s) => s.trim());
  const result = blackListSelfCheck(lines.filter(Boolean));
  return result.ok || result.line === undefined ? null : { index: lines.indexOf(result.line), line: result.line };
}

export function SecuritySection({ register }: { register: (id: string) => (el: HTMLElement | null) => void }) {
  const { t } = useTranslation();
  const [blacklist, setBlacklist] = useSystemConfig("blacklist");
  const [draft, setDraft] = useState("");
  // 检查的是失焦时的内容：输到一半的行不该报错；已经报出问题后改为随输入更新，改对即消失
  const [checked, setChecked] = useState("");
  const [saved, setSaved] = useState(false);

  // blacklist 异步加载或被外部订阅更新时，渲染期间比较上一个值再同步到本地草稿
  const [prevBlacklist, setPrevBlacklist] = useState(blacklist);
  if (blacklist !== prevBlacklist) {
    setPrevBlacklist(blacklist);
    if (blacklist !== undefined) {
      setDraft(blacklist as string);
      setChecked(blacklist as string);
    }
  }

  const invalid = useMemo(() => findInvalidLine(checked), [checked]);
  const ineffective = useMemo(() => findIneffectiveBlacklistLines(checked.split("\n")), [checked]);
  const hasIssue = invalid !== null || ineffective.length > 0;

  const change = (next: string) => {
    setDraft(next);
    setSaved(false);
    if (hasIssue) setChecked(next);
  };

  const save = (next: string) => {
    setChecked(next);
    if (findInvalidLine(next) || next === (blacklist ?? "")) return;
    setBlacklist(next);
    setSaved(true);
  };

  const applySuggestion = (index: number, suggestion: string) => {
    const next = draft
      .split("\n")
      .map((line, i) => (i === index ? suggestion : line))
      .join("\n");
    setDraft(next);
    save(next);
  };

  return (
    <SettingCard
      id="security"
      title={t("settings:security")}
      description={t("settings:blacklist_pages_desc")}
      register={register}
    >
      <div className="text-[13px] font-medium text-foreground">{t("settings:blacklist_pages")}</div>
      <Textarea
        data-testid="blacklist_textarea"
        aria-label={t("settings:blacklist_pages")}
        aria-invalid={invalid !== null}
        aria-describedby={HINT_ID}
        placeholder={t("settings:blacklist_placeholder") ?? ""}
        className={cn(
          "min-h-[120px] font-mono text-xs",
          invalid ? "border-destructive" : ineffective.length > 0 && "border-warning"
        )}
        value={draft}
        onChange={(e) => change(e.target.value)}
        onBlur={() => save(draft)}
      />
      <div id={HINT_ID} className="flex max-h-40 flex-col gap-1.5 overflow-y-auto text-xs scrollbar-custom">
        {invalid && (
          <p role="alert" className="break-all text-destructive">
            {t("settings:blacklist_line_invalid", { line: invalid.index + 1, content: invalid.line })}
          </p>
        )}
        {ineffective.map(({ index, suggestion }) => (
          <div key={index} className="flex flex-wrap items-center gap-x-1.5 text-foreground">
            <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span>{t("settings:blacklist_line_ineffective", { line: index + 1 })}</span>
            {suggestion && (
              <button
                type="button"
                className="break-all text-left font-medium text-primary hover:underline"
                onClick={() => applySuggestion(index, suggestion)}
              >
                {t("settings:blacklist_line_fix", { pattern: suggestion })}
              </button>
            )}
          </div>
        ))}
        {saved && !invalid && (
          <p role="status" className="text-muted-foreground">
            {t("common:save_success")}
          </p>
        )}
      </div>
    </SettingCard>
  );
}
