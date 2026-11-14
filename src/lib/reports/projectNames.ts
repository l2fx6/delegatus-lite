import { projectAliasSnapshot } from "@/lib/projects/aliases";

/** Names from the board's last scan and the project aliases. A cold scan
    takes tens of seconds, so none is started or awaited: until one has
    finished, the Reports page names projects by their readable keys.
    (Upstream keeps this in the activity report, which lite does not ship.) */
export async function catalogProjectNames(): Promise<ReadonlyMap<string, string>> {
  const names = new Map<string, string>();
  try {
    const { lastScannedProjectCatalog } = await import("@/lib/scanner/scanCache");
    for (const entry of lastScannedProjectCatalog() ?? []) {
      if (entry.displayName?.trim()) names.set(entry.project, entry.displayName.trim());
    }
  } catch {
    /* No scan state yet. */
  }
  try {
    for (const [project, name] of Object.entries(projectAliasSnapshot().displayNames)) if (name.trim()) names.set(project, name.trim());
  } catch {
    /* No alias file. */
  }
  return names;
}
