"use client";

import type { ComponentType } from "react";

import { createRegistry, useRegistered } from "../registry";

interface Widget {
  id: string;
  Component: ComponentType;
}

const widgets = createRegistry<Widget>((a, b) => a.id === b.id);

/** Puts a small indicator in the rail's header, between the product's name and the control that hides the rail. */
export function registerRailHeaderWidget(id: string, Component: ComponentType): () => void {
  return widgets.add({ id, Component });
}

/** Where the registered indicators show; nothing while none is registered. */
export function RailHeaderWidgets() {
  const list = useRegistered(widgets);
  return <>{list.map(({ id, Component }) => <Component key={id} />)}</>;
}
