"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { applyPipelineSnapshot } from "@/hooks/useFiles";
import type { MergeReadiness } from "@/lib/forge/mergeReadiness";
import type { Pipeline } from "@/lib/pipelines/types";

import { refusalOf, type AlbumInput, type Refusal, type RoundInput } from "./mergeReviewModel";

/*
 * The review screen's reads (docs/design/board-columns.md §6.2), all through
 * existing read APIs plus the merge-readiness read, once per open. An album
 * still indexing is read again after 5 s, at most three more times. The
 * Merge press sends the existing `retry-merge` with the operator's flag.
 */

export const ALBUM_RETRY_MS = 5_000;
export const ALBUM_RETRIES = 3;

export interface MergeReviewPorts {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** Waits through an injectable clock, so a test needs no real 5 s. */
  later: (run: () => void, ms: number) => () => void;
  requestId: () => string;
  applyPipeline: (pipeline: Pipeline) => void;
}

const defaultPorts = (): MergeReviewPorts => ({
  fetch: (...args) => fetch(...args),
  later: (run, ms) => { const id = setTimeout(run, ms); return () => clearTimeout(id); },
  requestId: () => `board-${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Math.random().toString(36).slice(2)}`,
  applyPipeline: (pipeline) => applyPipelineSnapshot(pipeline, true),
});

export interface MergeReviewData {
  pipeline: Pipeline | null;
  rounds: RoundInput[] | null;
  album: AlbumInput[] | null;
  indexing: boolean;
  mediaFailed: boolean;
  readiness: MergeReadiness | null;
  sending: boolean;
  requested: boolean;
  refusal: Refusal | null;
  merge: () => Promise<void>;
}

const unanswered = (): MergeReadiness => ({ pr: null, reviewedHead: null, headInChain: null, checks: [], mergeStateStatus: null, reviewPassed: true, reviews: [], readAt: "", error: "Delegatus did not answer" });

async function readReadiness(get: MergeReviewPorts["fetch"], pipelineId: string): Promise<MergeReadiness | null> {
  try {
    const response = await get(`/api/pipelines/${encodeURIComponent(pipelineId)}/merge-readiness`, { cache: "no-store" });
    return response.ok ? (await response.json()) as MergeReadiness : null;
  } catch { return null; }
}

export function useMergeReview(taskId: string, pipelineId: string, ports: MergeReviewPorts = defaultPorts()): MergeReviewData {
  const portsRef = useRef(ports);
  useEffect(() => { portsRef.current = ports; }, [ports]);
  const [pipeline, setPipeline] = useState<Pipeline | null>(null);
  const [rounds, setRounds] = useState<RoundInput[] | null>(null);
  const [album, setAlbum] = useState<AlbumInput[] | null>(null);
  const [indexing, setIndexing] = useState(false);
  const [mediaFailed, setMediaFailed] = useState(false);
  const [readiness, setReadiness] = useState<MergeReadiness | null>(null);
  const [sending, setSending] = useState(false);
  const [requested, setRequested] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const requestKey = useRef<string | null>(null);

  useEffect(() => {
    let live = true;
    let cancelTimer: (() => void) | null = null;
    const { fetch: get, later } = portsRef.current;
    const json = async <T,>(url: string): Promise<T | null> => {
      try {
        const response = await get(url, { cache: "no-store" });
        return response.ok ? (await response.json()) as T : null;
      } catch { return null; }
    };
    void json<{ pipeline?: Pipeline }>(`/api/pipelines/${encodeURIComponent(pipelineId)}`).then(body => { if (live) setPipeline(body?.pipeline ?? null); });
    void json<{ rounds?: RoundInput[] }>(`/api/tasks/${encodeURIComponent(taskId)}/prototypes`).then((body) => { if (live) { setRounds(body?.rounds ?? []); if (!body) setMediaFailed(true); } });
    void readReadiness(get, pipelineId).then((body) => { if (live) setReadiness(body ?? unanswered()); });
    const readAlbum = (left: number) => {
      void json<{ items?: AlbumInput[]; indexing?: boolean }>(`/api/tasks/${encodeURIComponent(taskId)}/album?limit=200`).then((body) => {
        if (!live) return;
        if (!body) { setMediaFailed(true); setAlbum(previous => previous ?? []); return; }
        setAlbum(body.items ?? []);
        const still = body?.indexing === true;
        setIndexing(still);
        if (still && left > 0) cancelTimer = later(() => readAlbum(left - 1), ALBUM_RETRY_MS);
      });
    };
    readAlbum(ALBUM_RETRIES);
    return () => { live = false; cancelTimer?.(); };
  }, [taskId, pipelineId]);

  const merge = useCallback(async () => {
    const { fetch: send, requestId, applyPipeline } = portsRef.current;
    /* One key per press: a retry of the same press may land twice and is told apart. */
    requestKey.current ??= requestId();
    setSending(true);
    setRefusal(null);
    try {
      const response = await send(`/api/pipelines/${encodeURIComponent(pipelineId)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "retry-merge", operatorRequest: true, clientRequestId: requestKey.current }),
      });
      const body = (await response.json().catch(() => null)) as { pipeline?: Pipeline; error?: string } | null;
      if (response.ok && body?.pipeline) {
        applyPipeline(body.pipeline);
        setRequested(true);
        requestKey.current = null;
      } else {
        let found = refusalOf(body?.error ?? `HTTP ${response.status}`);
        if ("refresh" in found) {
          const fresh = await send(`/api/pipelines/${encodeURIComponent(pipelineId)}`, { cache: "no-store" });
          if (fresh.ok) {
            const snapshot = await fresh.json() as { pipeline?: Pipeline };
            if (snapshot.pipeline) { setPipeline(snapshot.pipeline); applyPipeline(snapshot.pipeline); }
            else found = { key: "fork.review.refused.network" };
          } else found = { key: "fork.review.refused.network" };
        }
        setRefusal(found);
        requestKey.current = null;
        /* The server refused on facts the screen showed as fine: read them again, so its rows agree with the refusal. */
        if ("key" in found && found.key !== "fork.review.refused.network") { const fresh = await readReadiness(send, pipelineId); if (fresh) setReadiness(fresh); }
      }
    } catch {
      setRefusal({ key: "fork.review.refused.network" });
    } finally {
      setSending(false);
    }
  }, [pipelineId]);

  return { pipeline, rounds, album, indexing, mediaFailed, readiness, sending, requested, refusal, merge };
}
