/**
 * Connection health — is this connection usable right now, as last observed.
 *
 * See docs/connections.md §4. Until now every question of the kind was asked
 * at the moment someone needed the answer: an endpoint's model list was a
 * 1.5 s probe raced against a modal opening, a stale Codex login surfaced as
 * a red planner error mid-chat, and nothing anywhere said a connection was
 * broken before a mission spent on it. This module asks in the background
 * and keeps the answer, so a list, a picker or a footer reads a cache.
 *
 * The probes are not new. Each is the check that already existed somewhere —
 * `dirHasCredentials` and `detectAuth` for Claude Code, `readCodexAuth` and
 * `isStale` for Codex, `resolveProvider`'s `problem` for a missing key,
 * `discoverModels` for an endpoint, `gatewayStatus().broken` for a crash-looping
 * gateway — relocated behind one verdict. Nothing here resolves a provider
 * differently from dispatch: a health check that disagreed with the run path
 * would be worse than none.
 *
 * Health is advisory. It never blocks a dispatch on its own (dispatch still
 * resolves and checks for itself), and it is never a reason to throw: every
 * probe is bounded, and a probe that fails says so in its verdict.
 */
import { createHash } from 'node:crypto';
import { claudeFormatProblem } from './claude-format.js';
import { codexHome, codexModels, isStale, readCodexAuth, refreshCodexAuth } from './codex.js';
import { listConnections } from './connections.js';
import { gatewayStatus } from './gateway.js';
import { discoverModels, type EndpointModel } from './models.js';
import { detectAuth, dirHasCredentials, readAccount } from './preflight.js';
import { normalizeOpenAiBaseUrl, providerProblem, resolveProvider, type ResolvedProvider } from './provider.js';
import { hasSecret } from './secrets.js';
import type { Connection, ConnectionHealth, ProviderRef } from './types.js';

/**
 * A background probe can afford longer than a page load could. Still bounded:
 * a probe that hangs would hold the loop's next tick behind it.
 */
const PROBE_TIMEOUT_MS = 4000;

/** How long a cached model list answers a picker before it must be re-asked. */
export const MODELS_FRESH_MS = 5 * 60_000;

/** A read inside this window does not queue another background probe. */
const REVALIDATE_AFTER_MS = 15_000;

type Verdict = Omit<ConnectionHealth, 'checkedAt'>;

/** What a probe that saw nothing wrong returns. */
const ok = (detail: string, models?: number): Verdict =>
  ({ state: 'ok', detail, ...(models === undefined ? {} : { models }) });

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

export interface CheckOptions {
  /**
   * An explicit Test, not the background loop. The one difference: a stale
   * Codex token is refreshed now, which spends its single-use refresh token
   * and rewrites Codex's own `auth.json`. The loop never does that — a token
   * rotated underneath a `codex` session the operator has open in a terminal
   * logs that session out — so in the loop a stale token is reported as
   * "refreshes on next use", which is exactly what resolution will do.
   */
  active?: boolean;
}

/**
 * Probes one connection now. Never throws: a probe that fails is a verdict.
 *
 * @param root Foreman's data root, where keys and owned config dirs live.
 */
export async function checkConnection(
  c: Connection, root: string, opts: CheckOptions = {},
): Promise<ConnectionHealth> {
  let verdict: Verdict;
  try {
    verdict = await probe(c, root, opts);
  } catch (err) {
    verdict = {
      state: 'unreachable',
      detail: `the check itself failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ...verdict, checkedAt: Date.now() };
}

async function probe(c: Connection, root: string, opts: CheckOptions): Promise<Verdict> {
  const ref = c.ref;
  switch (ref.kind) {
    case 'claude-code':
      return claudeVerdict(await resolveProvider(ref, root));
    case 'codex':
      return codexVerdict(ref, opts);
    case 'anthropic-api': {
      const resolved = await resolveProvider(ref, root);
      const problem = providerProblem(resolved);
      // No network probe: Anthropic's listing wants a different header than
      // discoverModels sends, and a key that is present but revoked shows up
      // on the first call, with Anthropic's own reason, which is clearer.
      if (problem) return { state: 'no-key', detail: problem };
      return ok(await hasSecret(root, ref.id) ? 'key stored' : `key from $${ref.apiKeyEnv}`);
    }
    case 'openai-compatible': {
      const resolved = await resolveProvider(ref, root);
      const problem = providerProblem(resolved);
      if (problem) return { state: 'no-key', detail: problem };
      const broken = brokenGateway('openai', resolved.upstreamUrl);
      if (broken) return { state: 'broken-gateway', detail: broken };
      const upstream = resolved.upstreamUrl ?? normalizeOpenAiBaseUrl(ref.baseUrl);
      const [models, format] = await Promise.all([
        probeEndpoint(ref, resolved, PROBE_TIMEOUT_MS, c.id),
        resolved.wire === 'anthropic-direct'
          ? claudeFormatProblem(upstream, resolved.apiKey, { timeoutMs: PROBE_TIMEOUT_MS, fresh: true }) : null,
      ]);
      // Where nothing answers at all, that is said below.
      if (format && (models || format.state !== 'unreachable')) return format;
      if (!models && (format || resolved.wire !== 'anthropic-direct')) {
        const host = hostOf(upstream);
        const keyed = Boolean(ref.apiKeyEnv || ref.needsKey);
        return {
          state: 'unreachable',
          // discoverModels cannot tell a refused key from a dead host — both
          // are "no listing" — so a keyed endpoint names both possibilities.
          detail: keyed ? `no model list from ${host} — unreachable, or it refused the key` : `cannot reach ${host}`,
        };
      }
      return ok(models?.length ? `${models.length} models` : 'reachable · no models listed', models?.length);
    }
  }
}

/**
 * Whether a Claude Code install has a login that will pay — the question
 * server.ts's `signedInProblem` asks before dispatch, asked of a row.
 *
 * A file in the config dir is proof for any row. Without one, two things can
 * still pay unless the row strips them (`ownLogin`): a credential in the
 * server's environment, which outranks every stored login, and — for the
 * unconfigured default only — the machine-wide macOS Keychain login, which
 * no visible file shows. An explicit dir never inherits that Keychain item:
 * on macOS, naming a config dir selects a different one.
 */
async function claudeVerdict(r: ResolvedProvider): Promise<Verdict> {
  const signedIn = ok(await accountLine(r.configDir));
  if (await dirHasCredentials(r.configDir)) return signedIn;
  if (!r.ownLogin) {
    const auth = await detectAuth();
    const fromEnv = auth.mode !== 'none' && (auth.mode !== 'subscription' || auth.source === 'CLAUDE_CODE_OAUTH_TOKEN');
    if (fromEnv) return ok(`$${auth.source} in the server environment pays`);
    if (auth.mode === 'subscription' && r.useDefaultConfig) return ok(await accountLine(auth.source));
  }
  return {
    state: 'stale-login',
    detail: 'not signed in — run `claude` in a terminal, then `/login`',
  };
}

async function accountLine(configDir: string): Promise<string> {
  const acct = await readAccount(configDir).catch(() => ({} as { email?: string }));
  return acct.email ? `signed in as ${acct.email} · subscription pays` : 'signed in · subscription pays';
}

async function codexVerdict(ref: Extract<ProviderRef, { kind: 'codex' }>, opts: CheckOptions): Promise<Verdict> {
  const home = codexHome(ref.codexHome);
  let auth = await readCodexAuth(home);
  if (!auth) return { state: 'stale-login', detail: `no Codex login at ${home}/auth.json — run \`codex login\`` };
  const models = (await codexModels(home).catch(() => [])).length || undefined;

  let detail: string;
  if (auth.OPENAI_API_KEY) {
    detail = 'API key';
  } else if (!isStale(auth)) {
    detail = 'signed in · ChatGPT plan';
  } else if (!auth.tokens?.refresh_token) {
    return { state: 'stale-login', detail: 'the login has expired and holds no refresh token — run `codex login`' };
  } else if (opts.active) {
    // Serialized per home in codex.ts, so this cannot race a dispatch.
    const fresh = await refreshCodexAuth(home, auth);
    if (!fresh) return { state: 'stale-login', detail: 'the login could not be refreshed — run `codex login`' };
    auth = fresh;
    detail = 'signed in · ChatGPT plan · token refreshed';
  } else {
    detail = 'signed in · ChatGPT plan · token refreshes on next use';
  }

  const broken = brokenGateway('codex', ref.upstreamUrl ?? 'https://chatgpt.com/backend-api');
  if (broken) return { state: 'broken-gateway', detail: broken };
  return ok(models ? `${detail} · ${models} models` : detail, models);
}

/** The reason a crash-looping gateway serving this upstream gave, if one is. */
function brokenGateway(mode: 'openai' | 'codex', upstream: string | undefined): string | null {
  if (!upstream) return null;
  const want = normalizeOpenAiBaseUrl(upstream);
  const g = gatewayStatus().find((x) => x.broken && x.mode === mode && normalizeOpenAiBaseUrl(x.upstream) === want);
  return g?.broken ?? null;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

// ---------------------------------------------------------------------------
// Model cache
// ---------------------------------------------------------------------------

/** One endpoint's listing, as last probed. `models: null` is "did not answer". */
export interface CachedModels {
  models: EndpointModel[] | null;
  checkedAt: number;
}

/**
 * Listings by endpoint identity — the upstream plus the provider id its key
 * is filed under, because two connections to one URL with different keys are
 * two accounts and may see different models. Keyed by endpoint rather than by
 * connection so a project still pointing at an inline ref (until stage 3
 * migrates it) reads the same entry a connection's health probe wrote.
 */
const modelsByEndpoint = new Map<string, CachedModels>();
/** Connection id → the endpoint key its last probe filled. */
const endpointOfConnection = new Map<string, string>();
const modelProbes = new Map<string, Promise<EndpointModel[] | null>>();
/** Which probe of an endpoint began last; only its answer is kept. */
const probeTurn = new Map<string, number>();

type EndpointRef = Extract<ProviderRef, { kind: 'openai-compatible' }>;

function endpointKey(ref: EndpointRef): string {
  return `${normalizeOpenAiBaseUrl(ref.baseUrl)}|${ref.id}`;
}

/** The models a connection's last probe listed, or null if it has never been probed. */
export function cachedModels(id: string): CachedModels | null {
  const key = endpointOfConnection.get(id);
  return key ? modelsByEndpoint.get(key) ?? null : null;
}

/**
 * Probes an endpoint's listing and files it. Concurrent probes of one endpoint
 * share a request, so a page load beside the loop's tick asks once.
 */
function probeEndpoint(
  ref: EndpointRef, resolved: ResolvedProvider, timeoutMs: number, connectionId?: string,
): Promise<EndpointModel[] | null> {
  const key = endpointKey(ref);
  if (connectionId) endpointOfConnection.set(connectionId, key);
  // Shared only between probes with the same key: one that began before the key
  // was changed answers for the old one.
  const flight = `${key}|${createHash('sha256').update(resolved.apiKey ?? '').digest('hex')}`;
  const pending = modelProbes.get(flight);
  if (pending) return pending;
  const turn = (probeTurn.get(key) ?? 0) + 1;
  probeTurn.set(key, turn);
  const task = discoverModels(resolved.upstreamUrl ?? ref.baseUrl, { apiKey: resolved.apiKey, timeoutMs })
    .catch(() => null)
    .then((models) => {
      if (probeTurn.get(key) === turn) modelsByEndpoint.set(key, { models, checkedAt: Date.now() });
      return models;
    })
    .finally(() => modelProbes.delete(flight));
  modelProbes.set(flight, task);
  return task;
}

/**
 * An endpoint's models for a picker: from the cache when it is fresh, with a
 * background re-probe so the next read is fresher still; a live probe only
 * when the cache has nothing or has gone stale. A cached "did not answer"
 * counts as an answer — re-asking a dead host on every page load is the
 * flapping this cache exists to end.
 *
 * @param resolved The ref already resolved by the caller, which needs it anyway.
 */
export async function endpointModels(
  ref: EndpointRef, resolved: ResolvedProvider, maxAgeMs = MODELS_FRESH_MS,
): Promise<EndpointModel[] | null> {
  const hit = modelsByEndpoint.get(endpointKey(ref));
  const age = hit ? Date.now() - hit.checkedAt : Infinity;
  if (hit && age < maxAgeMs) {
    if (age >= REVALIDATE_AFTER_MS) void probeEndpoint(ref, resolved, PROBE_TIMEOUT_MS);
    return hit.models;
  }
  // Someone is waiting on this one: discoverModels' own page-load bound.
  return probeEndpoint(ref, resolved, 1500);
}

// ---------------------------------------------------------------------------
// Health cache
// ---------------------------------------------------------------------------

interface HealthEntry {
  health: ConnectionHealth;
  /** The connection revision the probe ran against; an edit makes it moot. */
  revisionChecked: number;
  /** When the probe began, so a slow old probe cannot overwrite a newer one. */
  startedAt: number;
}

const healthCache = new Map<string, HealthEntry>();
const healthProbes = new Map<string, Promise<ConnectionHealth>>();

/**
 * A connection's last known health, or null when it has none — never probed,
 * or probed at a revision it no longer has. Pass the connection's current
 * revision wherever it is known: health checked before an edit says nothing
 * about the endpoint the edit pointed it at.
 */
export function cachedHealth(id: string, revision?: number): ConnectionHealth | null {
  const e = healthCache.get(id);
  if (!e) return null;
  if (revision !== undefined && e.revisionChecked !== revision) return null;
  return e.health;
}

/** Drops a connection's cached health, as when it is removed. */
export function forgetHealth(id: string): void {
  healthCache.delete(id);
  endpointOfConnection.delete(id);
}

/**
 * Probes a connection now, files the verdict, and returns it. Background
 * refreshes of one connection at one revision share a probe; an explicit Test
 * (`active`) always runs its own, because the person clicking it wants an
 * answer from now.
 */
export function refreshHealth(c: Connection, root: string, opts: CheckOptions = {}): Promise<ConnectionHealth> {
  const probeKey = `${c.id}@${c.revision}`;
  if (!opts.active) {
    const pending = healthProbes.get(probeKey);
    if (pending) return pending;
  }
  const startedAt = Date.now();
  const task = checkConnection(c, root, opts).then((health) => {
    const prev = healthCache.get(c.id);
    if (!prev || prev.startedAt <= startedAt) {
      healthCache.set(c.id, { health, revisionChecked: c.revision, startedAt });
    }
    return health;
  });
  if (!opts.active) {
    healthProbes.set(probeKey, task);
    void task.finally(() => healthProbes.delete(probeKey));
  }
  return task;
}

/**
 * Re-probes every connection — device rows discovered now, then added ones —
 * in parallel. Never throws, so a timer can call it bare. Entries for
 * connections that no longer exist are dropped: an uninstalled Codex should
 * not keep reporting its last good login.
 *
 * @param list Injectable for tests; the real list by default.
 */
export async function refreshAll(
  root: string,
  list: (root: string) => Promise<Connection[]> = listConnections,
): Promise<void> {
  try {
    const connections = await list(root);
    const ids = new Set(connections.map((c) => c.id));
    for (const id of [...healthCache.keys()]) if (!ids.has(id)) forgetHealth(id);
    await Promise.allSettled(connections.map((c) => refreshHealth(c, root)));
  } catch {
    // A list that cannot be read now may be readable on the next tick.
  }
}

let loop: NodeJS.Timeout | null = null;
let ticking = false;

/**
 * Starts the background refresh: once now, then every `intervalMs`. The timer
 * is unref'd, like the gateway reaper, so it never holds the process open.
 * A tick that would overlap a slow previous one is skipped rather than queued.
 */
export function startHealthLoop(root: string, intervalMs = 60_000): void {
  if (loop) return;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await refreshAll(root);
    } finally {
      ticking = false;
    }
  };
  void tick();
  loop = setInterval(() => void tick(), intervalMs);
  loop.unref();
}

/** Stops the background refresh. Called at shutdown beside stopGateways(). */
export function stopHealthLoop(): void {
  if (loop) {
    clearInterval(loop);
    loop = null;
  }
}

/** Test seam: forget everything cached. */
export function resetHealthCache(): void {
  healthCache.clear();
  healthProbes.clear();
  modelsByEndpoint.clear();
  endpointOfConnection.clear();
  modelProbes.clear();
}
