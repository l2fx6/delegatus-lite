"use client";

import { CornerDownLeft } from "lucide-react";
import { ProjectSettingRow } from "@/components/ProjectSettingRow";
import { useLocale } from "@/lib/i18n";
import { modSymbol } from "../keys/match";
import { setEnterInsertsNewline, useEnterInsertsNewline } from "./enterNewline";

export const FORK_SETTINGS_ROW_COUNT = 1;

export function EnterNewlineRow({ variant }: { variant: "menu" | "inline" }) {
  const { t } = useLocale();
  const on = useEnterInsertsNewline();
  return (
    <ProjectSettingRow
      label={t("fork.enterNewline.label")}
      hint={t(on ? "fork.enterNewline.hintOn" : "fork.enterNewline.hintOff", { mod: modSymbol() })}
      enabled={on}
      disabled={false}
      failed={false}
      variant={variant}
      icon={variant === "menu" ? CornerDownLeft : undefined}
      rowProps={{ "data-fork-enter-newline": on ? "on" : "off" }}
      switchProps={{ "data-fork-enter-newline-switch": "", onClick: () => setEnterInsertsNewline(!on) }}
    />
  );
}
