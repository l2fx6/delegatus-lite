import { registerPalettePage } from "../palette/pages";
import { registerRailHeaderWidget } from "../slots/railHeader";
import { settingsContributions } from "../slots/settings";
import { BuildStationBadge } from "./BuildStationBadge";
import { BuildStationRow } from "./BuildStationRow";
import { buildStationPage } from "./palettePage";

/** One optional mount owns every contribution; its disposer removes all of them. */
export function registerBuildStation(): () => void {
  const dispose = [
    registerPalettePage(buildStationPage),
    registerRailHeaderWidget("buildstation", BuildStationBadge),
    settingsContributions.add({ id: "buildstation", Component: BuildStationRow }),
  ];
  return () => { for (const off of dispose) off(); };
}
