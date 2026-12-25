import { useEffect, useState } from "react";
import { HelpCircle, Loader2 } from "lucide-react";
import { SettingCard } from "../../../components/SettingCard";
import { SettingRow } from "../../../components/SettingRow";
import { Input } from "@App/pages/components/ui/input";
import { Button } from "@App/pages/components/ui/button";
import { Checkbox } from "@App/pages/components/ui/checkbox";
import { systemConfig, message } from "@App/pages/store/global";
import { SystemClient } from "@App/app/service/service_worker/client";
import { useTranslation } from "react-i18next";
import { notify } from "@App/pages/components/ui/toast";

export function DevToolsSection({ register }: { register: (id: string) => (el: HTMLElement | null) => void }) {
  const { t } = useTranslation();
  const [url, setUrl] = useState("");
  const [reconnect, setReconnect] = useState(false);
  const [connecting, setConnecting] = useState(false);
  // 重试与否由发起连接时的参数决定，之后再切换自动连接只影响下次，不能据当前勾选状态说明
  const [failure, setFailure] = useState<{ retrying: boolean } | null>(null);

  useEffect(() => {
    void Promise.resolve(systemConfig.get("vscode_url")).then((v) => setUrl((v as string) ?? ""));
    void Promise.resolve(systemConfig.get("vscode_reconnect")).then((v) => setReconnect(Boolean(v)));
  }, []);

  const connect = async () => {
    systemConfig.set("vscode_url", url);
    systemConfig.set("vscode_reconnect", reconnect);
    setConnecting(true);
    setFailure(null);
    try {
      await new SystemClient(message).connectVSCode({ url, reconnect });
      notify.success(t("tools:connection_success"));
    } catch {
      // WebSocket 不暴露失败原因，回执里也只有内部描述，页面直接给出可操作的说明
      setFailure({ retrying: reconnect });
    } finally {
      setConnecting(false);
    }
  };

  const toggleReconnect = (checked: boolean) => {
    setReconnect(checked);
    systemConfig.set("vscode_reconnect", checked);
  };

  return (
    <SettingCard
      id="dev-tools"
      title={t("tools:development_tool")}
      titleAction={
        <a
          href="https://www.bilibili.com/video/BV16q4y157CP"
          target="_blank"
          rel="noreferrer"
          data-testid="vscode_help"
          aria-label={t("common:user_guide")}
          className="text-muted-foreground hover:text-foreground"
        >
          <HelpCircle className="size-4" />
        </a>
      }
      description={t("tools:vscode_url")}
      register={register}
    >
      <SettingRow label={t("tools:vscode_url")}>
        <Input
          data-testid="vscode_url_input"
          aria-label={t("tools:vscode_url")}
          className="w-[280px]"
          aria-invalid={failure !== null}
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            setFailure(null);
          }}
        />
      </SettingRow>
      {failure && (
        <p role="alert" className="text-xs break-all text-destructive">
          {t("tools:vscode_connect_failed", { url })}
          {failure.retrying && ` ${t("tools:vscode_connect_retrying")}`}
        </p>
      )}
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          data-testid="vscode_reconnect"
          aria-label={t("tools:auto_connect_vscode_service")}
          checked={reconnect}
          onCheckedChange={(c) => toggleReconnect(c === true)}
        />
        {t("tools:auto_connect_vscode_service")}
      </label>
      <div>
        <Button data-testid="vscode_connect" size="sm" disabled={connecting} onClick={connect}>
          {connecting && <Loader2 className="animate-spin" />}
          {connecting ? t("tools:vscode_connecting") : t("tools:connect")}
        </Button>
      </div>
    </SettingCard>
  );
}
