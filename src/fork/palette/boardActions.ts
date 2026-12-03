"use client";

import { useEffect, useRef } from "react";

/* What the open board offers the palette: its own + Task, + Agent and the
   orchestrator seat. Last writer wins and an unregister clears only its own
   entry, the idiom of focusHandoffBus. */
export interface ForkBoardActions {
  project: string;
  newPipeline?: () => void;
  newTask?: () => void;
  newAgent?: () => void;
  toggleSeat?: () => void;
}

let current: ForkBoardActions | null = null;

export function forkBoardActions(): ForkBoardActions | null {
  return current;
}

export function useForkBoardActions(actions: ForkBoardActions): void {
  const latest = useRef(actions);
  useEffect(() => {
    latest.current = actions;
  });
  const { project } = actions;
  const has = { newPipeline: Boolean(actions.newPipeline), newTask: Boolean(actions.newTask), newAgent: Boolean(actions.newAgent), toggleSeat: Boolean(actions.toggleSeat) };
  useEffect(() => {
    const entry: ForkBoardActions = {
      project,
      newPipeline: has.newPipeline ? () => latest.current.newPipeline?.() : undefined,
      newTask: has.newTask ? () => latest.current.newTask?.() : undefined,
      newAgent: has.newAgent ? () => latest.current.newAgent?.() : undefined,
      toggleSeat: has.toggleSeat ? () => latest.current.toggleSeat?.() : undefined,
    };
    current = entry;
    return () => {
      if (current === entry) current = null;
    };
  }, [project, has.newPipeline, has.newTask, has.newAgent, has.toggleSeat]);
}
