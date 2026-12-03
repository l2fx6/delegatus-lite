import type { HotStateCheckpoint } from "./hotStateAuthority";

export async function checkpointHotStateRollbackMirrorsForDemotion(): Promise<HotStateCheckpoint["revisions"]> {
  /* Stores moved by #1870 record their mirror in `state_imports`, not in the
     checkpoint record older adapters parse. */
  const { checkpointLegacyCollectionMirrorsForDemotion } = await import("@/lib/state/legacyCollections");
  await checkpointLegacyCollectionMirrorsForDemotion();
  /* The flow, pipeline and workflow stores are gone; the record keeps the
     shape older adapters parse, with no mirror revision for any of them. */
  return { flows: 0, pipelines: 0, pipelinesArchive: 0, workflows: 0 };
}
