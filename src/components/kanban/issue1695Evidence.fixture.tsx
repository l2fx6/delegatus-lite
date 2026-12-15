/* Canonical board fixture: project settings cases render the production menu. */
import { createRoot } from "react-dom/client";
import { Clock } from "lucide-react";
import { BarMenuGroup, BarMenuSection, BarMoreMenu } from "@/components/ProjectBar";
import { TimeTrackingPanel } from "@/components/timeTracking/TimeTrackingPanel";
import { setLocale, useLocale } from "@/lib/i18n";

function ProjectSettingsFixture() {
  const { t } = useLocale();
  return <main className="min-h-dvh bg-canvas px-6 py-4 text-primary" data-evidence-case="time-tracking">
    <header className="flex items-center justify-between border-b border-border pb-3">
      <span>Game</span>
      <BarMoreMenu rows={() => <BarMenuGroup name="sections">
        <BarMenuSection id="time" title={t("fork.time.menu")} icon={<Clock className="h-4 w-4" />} page>
          <TimeTrackingPanel project="game" />
        </BarMenuSection>
      </BarMenuGroup>} />
    </header>
  </main>;
}

setLocale(new URLSearchParams(location.search).get("lang") === "uk" ? "uk" : "en");
createRoot(document.getElementById("root")!).render(<ProjectSettingsFixture />);
