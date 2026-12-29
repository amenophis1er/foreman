import type { CSSProperties } from 'react';
import type { ConnectionRow } from '../settings/ConnectionsPanel';

/** One row of `GET /models`. `id` is what the run API accepts; `label` carries the version ("Opus 5.6"); `model` is the exact model string, shown as the row's tooltip. */
export interface ModelInfo {
  id: string;
  label: string;
  model: string;
  /** Which provider serves it. Absent means Anthropic — the server default, and what FALLBACK_MODELS and the inherit row implicitly are. */
  providerId?: string;
  /** Display name for the group heading and the trigger's provider tag. Absent is treated as `'Anthropic'`. */
  providerLabel?: string;
  /** 0–4 relative cost, drawn as a four-bar mark. 0 or absent renders as "—". */
  cost?: 0 | 1 | 2 | 3 | 4;
  /** One line of guidance shown under the label — where it runs and what it costs. Never reconstructed client-side, so a row Foreman can't price never grows a dollar figure it doesn't have. */
  note?: string;
  /** Its track record on this machine, from Foreman's run ledger: "here: director 4/5 done (~$0.78, ~18 min) · workers 3/4 finished". */
  record?: string;
  /** What spending on it is: `priced`, `free`, or real-but-unquantified (`unpriced`). Informational only here — the note already says so; ModelSelect never invents cost language from it. */
  costBasis?: 'priced' | 'free' | 'unpriced';
}

/** Custom listbox picker for an agent role. `''` means "inherit your Claude Code default". */
export interface ModelSelectProps {
  value?: string;
  /**
   * The provider (connection) the current `value` was picked from. With it,
   * the selection is the (model, provider) pair — the same model id can be
   * offered by two connections. Without it the first row with that id is
   * shown, as before.
   */
  providerId?: string;
  /** `model` is the full row that was clicked (or the inherit row), so a caller can persist `providerId` alongside `id`. Extra arg — callers that only read `id` keep working unchanged. */
  onChange?: (id: string, model?: ModelInfo) => void;
  /** From `ModelSelect.useModels('/models')`. Omit to use `FALLBACK_MODELS` (fable/opus/sonnet/haiku). */
  models?: ModelInfo[] | null;
  /** Shows "Fetching models…" and disables the trigger. */
  loading?: boolean;
  /** Line shown at the top of the listbox — why the list is short or empty
   *  (an unreachable endpoint reads differently from one with nothing pulled). */
  note?: string;
  /** Name of the leading "Default" row, e.g. `Same as the workers`. */
  inheritLabel?: string;
  /** Where a model with no `providerId` runs, when that is not simply the first row offering it. */
  unnamedLabel?: string;
  /** Trigger text for an empty value when there is no Default row. */
  placeholder?: string;
  /** Borderless and small, for a footer such as the chat bar's. */
  quiet?: boolean;
  /** Tooltip on the trigger. */
  title?: string;
  /** What the "Default" row inherits from, when it is not a Claude Code
   *  install — e.g. `the provider's default model`. */
  inheritNote?: string;
  /**
   * From `GET /connections`. When given, a group whose `providerId` is a
   * connection id wears that connection's HealthDot on its heading, and the
   * trigger's provider tag carries the dot when the chosen connection is
   * unhealthy.
   */
  connections?: ConnectionRow[] | null;
  /** Include the leading "Default" (inherit) row. Default true. */
  allowDefault?: boolean;
  disabled?: boolean;
  align?: 'left' | 'right';
  /** Fill the parent's width: trigger and menu span the container edge to edge. For panels and forms. */
  block?: boolean;
  style?: CSSProperties;
}

export declare function ModelSelect(props: ModelSelectProps): JSX.Element;
export declare namespace ModelSelect {
  /** Load the list once from a URL (`{models: ModelInfo[]}`) or an async function. Pass a stable reference. */
  function useModels(source?: string | (() => Promise<ModelInfo[]>)): { models: ModelInfo[] | null; loading: boolean; error: string | null };
}
export declare const FALLBACK_MODELS: ModelInfo[];
/** The connection an id names, tolerating ids from before connections (`ollama-local`, `codex-local`, `pr-…`). An unknown id comes back as is. */
export declare function connectionIdOf(id: string | undefined, connections?: ConnectionRow[] | null): string | undefined;
/** The row a stored (model, connection) choice means; a bare model id is the first row offering it. */
export declare function findModel(models: ModelInfo[] | null | undefined, id: string | undefined, providerId?: string, connections?: ConnectionRow[] | null): ModelInfo | undefined;
