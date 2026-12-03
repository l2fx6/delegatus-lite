import { translate, type MessageKey, type TFunction } from "@/lib/i18n/core";

import { createRegistry } from "../registry";
import type { PaletteItem } from "./items";

/**
 * A page of the palette that a fork module brings: its own rows, notices and
 * way of moving, opened by an action row of the full list. The palette knows
 * pages only through this contract; a module registers its page when it loads
 * (src/fork/registry.ts), so a page that is not registered is not there.
 *
 * A page keeps its state in a store (`subscribe`/`getSnapshot`) that lives
 * from `enter` to the function `enter` returns, and `render` turns that state
 * into what the dialog draws. Its rows run as `{ type: "page", page, payload }`.
 */
export interface PageNotice {
  key: string;
  role: "alert" | "status";
  text: string;
}

export interface PageView {
  items: PaletteItem[];
  notices: PageNotice[];
  /** Chips after the page's own, such as the open project's name. */
  chips: string[];
  placeholder: string;
  legend: string;
  /** Changes when the page moves, so the active row starts over. */
  scope: string;
}

export interface PageContext {
  t: TFunction;
  nowMs: number;
}

/** `run`: close the palette, then `execute`; `open`: the page moved on its own; `none`: the row only informs. */
export type ChooseResult = "run" | "open" | "none";

export interface PalettePage<S = unknown> {
  id: string;
  title(t: TFunction): string;
  /** Words besides the title that find the action row, in both languages. */
  keywords: readonly MessageKey[];
  /** The action row shows only while this holds. */
  available(): boolean;
  /** Notify when the entry or an open page becomes available/unavailable. */
  subscribeAvailability?(listener: () => void): () => void;
  enter(): () => void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): S;
  render(state: S, context: PageContext): PageView;
  /** Backspace on an empty query: true when the page moved up itself. */
  back(): boolean;
  choose(payload: unknown): ChooseResult;
  execute(payload: unknown): void;
}

export const palettePages = createRegistry<PalettePage>((a, b) => a.id === b.id);

export function registerPalettePage<S>(page: PalettePage<S>): () => void {
  return palettePages.add(page as unknown as PalettePage);
}

export const pageMode = (id: string): `page:${string}` => `page:${id}`;

export function pageIdOf(mode: string): string | null {
  return mode.startsWith("page:") ? mode.slice("page:".length) : null;
}

export function findPalettePage(id: string): PalettePage | undefined {
  return palettePages.list().find((page) => page.id === id);
}

const forLocale = (locale: "en" | "uk"): TFunction => ((key, params) => translate(locale, key, params)) as TFunction;

/** The action row of the full list that opens a page. */
export interface PageEntry {
  id: string;
  label: string;
  haystacks: string[];
}

/** The action rows of the full list, one per page that is available. */
export function pageEntries(pages: readonly PalettePage[], t: TFunction): PageEntry[] {
  const en = forLocale("en");
  const uk = forLocale("uk");
  return pages.filter((page) => page.available()).map((page) => ({
    id: page.id,
    label: page.title(t),
    haystacks: [page.title(en), page.title(uk), ...page.keywords.flatMap((key) => [translate("en", key), translate("uk", key)])],
  }));
}
