import type { CSSProperties } from 'react';

/** The provider union a connection wraps. Mirrors `ProviderRef` in src/types.ts. */
export type ProviderRef =
  | { kind: 'claude-code'; configDir?: string; executable?: string; ownLogin?: boolean }
  | { kind: 'anthropic-api'; id?: string; apiKeyEnv: string; model?: string }
  | { kind: 'codex'; id?: string; codexHome?: string; upstreamUrl?: string; model?: string }
  | {
      kind: 'openai-compatible'; id?: string; baseUrl: string;
      apiKeyEnv?: string; label?: string; model?: string;
      /** The endpoint requires a credential — a keyless local daemon is the other case. */
      needsKey?: boolean;
    };

/** Last observed usability. Mirrors `ConnectionHealth` in src/types.ts. */
export interface ConnectionHealth {
  state: 'ok' | 'stale-login' | 'unreachable' | 'no-key' | 'broken-gateway' | 'unsupported';
  /** One line, safe to show: "run `codex login`", "cannot reach 127.0.0.1:11434". */
  detail: string;
  models?: number;
  checkedAt: number;
}

/** One row of `GET /connections`. */
export interface ConnectionRow {
  /** Deterministic for device rows (`claude:<dir>`, `codex:<home>`, `ollama:local`), `cn-<hex>` for added ones. Contains `/` — encode it in a URL. */
  id: string;
  name: string;
  ref: ProviderRef;
  revision: number;
  /** `device`: found on this machine, never editable. `added`: a record the operator made. */
  family: 'device' | 'added';
  createdAt?: number;
  /** `null` until the background probe has answered. */
  health: ConnectionHealth | null;
  /** Present on kinds that take a stored key. `last4` only for keys long enough that four characters reveal nothing. */
  keyHint: { hasKey: boolean; last4?: string } | null;
}

/** What every action answers: the value, or the server's sentence for why not. */
export type ConnectionResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Settings → Connections (global scope): device rows, then added ones, each
 * with name, where it lives, health and key hint; Test on every row, Edit and
 * Remove on added ones; "Add connection" opens an inline preset grid and
 * editor. Presentational — wire it to `useConnections()` from state.ts.
 */
export interface ConnectionsPanelProps {
  /** `null` until the first load answers. */
  connections: ConnectionRow[] | null;
  loading?: boolean;
  /** Why the list could not be read. */
  error?: string;
  /** With its key, so that no connection is ever made without the one typed for it. */
  onCreate?: (name: string, ref: ProviderRef, key?: string) => Promise<ConnectionResult<ConnectionRow>>;
  /** A new key goes along with the address it is for: apart, the old one could reach the new server. */
  onUpdate?: (id: string, patch: { name?: string; ref?: ProviderRef; key?: string }) => Promise<ConnectionResult<ConnectionRow>>;
  onRemove?: (id: string) => Promise<ConnectionResult<null>>;
  /** Probe now (`POST /connections/:id/test`); the returned health is shown under the row. */
  onTest?: (id: string) => Promise<ConnectionResult<ConnectionHealth>>;
  onClearKey?: (id: string) => Promise<ConnectionResult<null>>;
  style?: CSSProperties;
}

export declare function ConnectionsPanel(props: ConnectionsPanelProps): JSX.Element;

/** The "Add connection" grid: hosted endpoints prefill base URL, key variable and needsKey; LM Studio is keyless; Anthropic API key is the anthropic-api kind; Custom endpoint is blank. */
export declare const CONNECTION_PRESETS: {
  id: string; name: string; kind: 'openai-compatible' | 'anthropic-api';
  baseUrl: string; apiKeyEnv: string; needsKey: boolean;
}[];
