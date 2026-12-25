import { SlidersHorizontal, Palette, ArrowLeftRight, RefreshCw, Cpu, Shield, Code, Info } from "lucide-react";
import type { TFunction } from "i18next";
import type { SettingsCategory } from "../../layout/SettingsLayout";

export function getSettingCategories(t: TFunction): SettingsCategory[] {
  return [
    { id: "general", icon: SlidersHorizontal, label: t("settings:general") },
    { id: "interface", icon: Palette, label: t("settings:interface_settings") },
    { id: "sync", icon: ArrowLeftRight, label: t("settings:script_sync") },
    { id: "update", icon: RefreshCw, label: t("update") },
    { id: "runtime", icon: Cpu, label: t("logs:runtime") },
    { id: "security", icon: Shield, label: t("settings:security") },
    { id: "developer", icon: Code, label: t("settings:development_tools") },
    { id: "about", icon: Info, label: t("settings:about") },
  ];
}
