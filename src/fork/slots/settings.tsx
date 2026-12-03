"use client";

import type { ComponentType } from "react";
import { createRegistry, useRegistered } from "../registry";

export const settingsContributions = createRegistry<{ id: string; Component: ComponentType<{ variant: "menu" | "inline" }> }>((a, b) => a.id === b.id);

export function useSettingsContributions() {
  return useRegistered(settingsContributions);
}
