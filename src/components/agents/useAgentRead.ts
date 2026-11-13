"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { AgentAnswer } from "./agentsClient";

/**
 * One read of something the agent page shows (the shelf, the memory). It reads
 * when the agent changes and again only when asked: after a write, a conflict
 * or Retry. There is no timer. A re-read keeps what is drawn until the answer
 * lands, and a re-read that fails leaves the last good answer on screen.
 */
export type ReadState<T> =
  | { status: "loading" }
  | { status: "failed"; ownerOnly: boolean }
  | { status: "ready"; value: T };

export interface AgentRead<T> {
  state: ReadState<T>;
  /** Read again; resolves once the answer is in, with what was read, or null when the read failed or a newer one took its place. */
  reload: () => Promise<T | null>;
  /** Put an answer the caller already holds in place of the last read, without a request. */
  set: (update: (previous: T) => T) => void;
  retry: () => void;
}

export function useAgentRead<T, B>(agentId: string, call: () => Promise<AgentAnswer<B>>, pick: (body: B) => T, onGone?: () => void): AgentRead<T> {
  const [state, setState] = useState<ReadState<T>>({ status: "loading" });
  const latest = useRef({ call, pick, onGone });
  useEffect(() => { latest.current = { call, pick, onGone }; });
  /* Only the newest read of the newest agent may land. */
  const sequence = useRef(0);

  const run = useCallback(async (): Promise<T | null> => {
    const mine = ++sequence.current;
    const answer = await latest.current.call();
    if (mine !== sequence.current) return null;
    if (answer.ok) { const value = latest.current.pick(answer.body); setState({ status: "ready", value }); return value; }
    if (answer.status === 404 && answer.code === "agent_not_found") { latest.current.onGone?.(); return null; }
    const ownerOnly = answer.status === 401 || (answer.status === 403 && !answer.code.startsWith("agent_knowledge_"));
    setState((previous) => (previous.status === "ready" && !ownerOnly ? previous : { status: "failed", ownerOnly }));
    return null;
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one read when the agent changes
    setState({ status: "loading" });
    void run();
    return () => { sequence.current += 1; };
  }, [agentId, run]);

  const set = useCallback((update: (previous: T) => T) => {
    setState((previous) => (previous.status === "ready" ? { status: "ready", value: update(previous.value) } : previous));
  }, []);
  const retry = useCallback(() => { setState({ status: "loading" }); void run(); }, [run]);
  return { state, reload: run, set, retry };
}
