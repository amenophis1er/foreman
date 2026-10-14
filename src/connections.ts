/**
 * Connections — a provider with a name, an id, and a revision.
 *
 * See docs/connections.md. A {@link ProviderRef} says who serves, who pays and
 * where requests go; it says nothing about *which one this is*. Until now a
 * provider was an anonymous blob inside one project, so the same OpenRouter
 * key was rebuilt per project, a role pointed at a magic id that existed only
 * while detected, and nothing could notice that a run's provider had changed
 * underneath it. A connection is that missing identity, and nothing more:
 * everything below `resolveProvider()` — wires, gateways, owned config dirs,
 * `providerEnv` — is untouched by this module, on purpose. It decides which
 * ref to resolve, never how.
 *
 * Two families share one list:
 *
 *  - **device** rows are discovered on every call and never stored. A Claude
 *    Code install, a `codex login`, a running Ollama are facts about the
 *    machine; storing them would let the record and the machine disagree.
 *  - **added** rows are records in `<root>/connections.json`. Never a key:
 *    keys stay in secrets.ts, keyed by the ref's id, mode 0600.
 */
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { defaultInstance, discoverInstances } from './instance.js';
import { codexHome } from './codex.js';
import { discoverOllama, ollamaHost, ollamaProvider } from './ollama.js';
import { dirHasCredentials } from './preflight.js';
import { normalizeOpenAiBaseUrl, providerOf } from './provider.js';
import type { ClaudeInstanceRef, Connection, ProviderRef } from './types.js';

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Parses a provider from a request body.
 *
 * The union is the product's safety property — "subscription login" and
 * "custom base URL" must not be expressible together — so it is validated
 * here, at the boundary, rather than trusted from a client. Anything
 * unrecognised is rejected outright: silently coercing a malformed provider to
 * `claude-code` would run a mission on a credential nobody chose.
 *
 * Returns `null` for "not supplied" and a string for "supplied but wrong".
 */
export function parseProvider(v: unknown): ProviderRef | null | string {
  if (v === undefined) return null;
  if (v === null) return null; // an explicit clear; the caller distinguishes
  if (typeof v !== 'object') return 'provider must be an object';
  const p = v as Record<string, unknown>;
  const str = (k: string): string | undefined => {
    const raw = p[k];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  };

  switch (p.kind) {
    case 'claude-code':
      return {
        kind: 'claude-code',
        ...(str('configDir') ? { configDir: str('configDir')! } : {}),
        ...(str('executable') ? { executable: str('executable')! } : {}),
        ...(p.ownLogin === true ? { ownLogin: true } : {}),
      };
    case 'anthropic-api': {
      const apiKeyEnv = str('apiKeyEnv');
      if (!apiKeyEnv) return 'anthropic-api needs apiKeyEnv';
      return { kind: 'anthropic-api', id: str('id') ?? newProviderId(), apiKeyEnv, model: str('model') };
    }
    case 'codex':
      return {
        kind: 'codex', id: str('id') ?? newProviderId(),
        codexHome: str('codexHome'), upstreamUrl: str('upstreamUrl'), model: str('model'),
      };
    case 'openai-compatible': {
      const baseUrl = str('baseUrl');
      if (!baseUrl) return 'openai-compatible needs baseUrl';
      // Reject a URL the gateway would choke on before it reaches a run,
      // rather than after the agent's first call fails.
      try {
        new URL(normalizeOpenAiBaseUrl(baseUrl));
      } catch {
        return `not a usable base URL: ${baseUrl}`;
      }
      return {
        kind: 'openai-compatible', id: str('id') ?? newProviderId(),
        baseUrl: normalizeOpenAiBaseUrl(baseUrl),
        apiKeyEnv: str('apiKeyEnv'), label: str('label'), model: str('model'),
        ...(p.needsKey === true ? { needsKey: true } : {}),
      };
    }
    default:
      return `unknown provider kind: ${String(p.kind)}`;
  }
}

/** Names a provider's Foreman-owned config dir; stable for its lifetime. */
function newProviderId(): string {
  return `pr-${crypto.randomBytes(4).toString('hex')}`;
}

function newConnectionId(): string {
  return `cn-${crypto.randomBytes(4).toString('hex')}`;
}

/** Rejected input to the store; the message is safe to show a client. */
export class InvalidConnectionError extends Error {}

// ---------------------------------------------------------------------------
// Store — added connections only
// ---------------------------------------------------------------------------

function connectionsFile(root: string): string {
  return path.join(root, 'connections.json');
}

/**
 * Writes per data root, one at a time. The store is a set of functions over a
 * root rather than a RunStore method so that resolution code can read it
 * without holding the server's store; the chain is what RunStore's
 * `projectsChain` is for projects.json.
 */
const chains = new Map<string, Promise<unknown>>();

function isStoredConnection(v: unknown): v is Connection {
  if (!v || typeof v !== 'object') return false;
  const c = v as Record<string, unknown>;
  return typeof c.id === 'string' && typeof c.name === 'string'
    && typeof c.revision === 'number'
    && !!c.ref && typeof c.ref === 'object' && typeof (c.ref as { kind?: unknown }).kind === 'string';
}

/**
 * Every added connection, oldest first. A missing or unparseable file is an
 * empty list, and a malformed row is skipped rather than failing the rest:
 * a project pointing at a row that cannot be read then fails to resolve,
 * which refuses a dispatch — far better than one bad byte hiding every
 * connection the operator has.
 */
export async function listAdded(root: string): Promise<Connection[]> {
  const raw = await readFile(connectionsFile(root), 'utf8').catch(() => null);
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(isStoredConnection).map((c) => ({ ...c, family: 'added' as const }));
}

export async function getAdded(root: string, id: string): Promise<Connection | null> {
  return (await listAdded(root)).find((c) => c.id === id) ?? null;
}

/** Atomically rewrites connections.json through `mutate`; returns its result. */
function mutateAdded<T>(
  root: string,
  mutate: (all: Connection[]) => { all: Connection[]; result: T },
): Promise<T> {
  const task = (chains.get(root) ?? Promise.resolve()).then(async () => {
    const { all, result } = mutate(await listAdded(root));
    await mkdir(root, { recursive: true });
    const tmp = path.join(root, `.connections.${crypto.randomBytes(4).toString('hex')}.tmp`);
    await writeFile(tmp, JSON.stringify(all, null, 2));
    await rename(tmp, connectionsFile(root));
    return result;
  });
  chains.set(root, task.catch(() => {}));
  return task;
}

function cleanName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim()) throw new InvalidConnectionError('a connection needs a name');
  return name.trim();
}

/**
 * Validates a ref for an added connection, keeping the provider id it must
 * carry. The provider id names the owned config dir and the stored key, so it
 * is the connection's for life: a new connection takes its own `cn-` id (one
 * name for the row, its key and its directory), and a ref that arrives with an
 * id — a `pr-` blob being migrated off a project — keeps it, so the key
 * already stored under it is still found.
 */
function validRef(ref: unknown, providerId: string): ProviderRef {
  const input = ref && typeof ref === 'object'
    ? { id: providerId, ...(ref as Record<string, unknown>) }
    : ref;
  const parsed = parseProvider(input);
  if (parsed === null) throw new InvalidConnectionError('a connection needs a provider');
  if (typeof parsed === 'string') throw new InvalidConnectionError(parsed);
  // Without the absent fields parseProvider spells out as undefined, so what
  // a call returns is exactly what a later read of the file will.
  return JSON.parse(JSON.stringify(parsed)) as ProviderRef;
}

export async function createAdded(
  root: string,
  input: { name: string; ref: unknown },
): Promise<Connection> {
  const id = newConnectionId();
  const connection: Connection = {
    id,
    name: cleanName(input.name),
    ref: validRef(input.ref, id),
    revision: 1,
    family: 'added',
    createdAt: Date.now(),
  };
  return mutateAdded(root, (all) => ({ all: [...all, connection], result: connection }));
}

/**
 * Edits an added connection. Returns null when there is no such connection.
 *
 * The revision moves only when the ref does. Runs pin it so a resume after an
 * edit fails instead of continuing somewhere else (docs/connections.md §5); a
 * rename changes nothing a run depends on, and refusing a resume over one
 * would teach people to ignore the refusal.
 */
export async function updateAdded(
  root: string,
  id: string,
  patch: { name?: string; ref?: unknown },
): Promise<Connection | null> {
  const name = patch.name === undefined ? undefined : cleanName(patch.name);
  return mutateAdded(root, (all) => {
    const i = all.findIndex((c) => c.id === id);
    if (i === -1) return { all, result: null };
    const prev = all[i];
    // The provider id is the connection's for life — see validRef — so it is
    // carried over whatever the patch says, even across a change of kind.
    const ref = patch.ref === undefined
      ? prev.ref
      : validRef({ ...(patch.ref as object), id: providerIdOf(prev) }, providerIdOf(prev));
    const changed = JSON.stringify(ref) !== JSON.stringify(prev.ref);
    const next: Connection = {
      ...prev,
      ...(name ? { name } : {}),
      ref,
      revision: changed ? prev.revision + 1 : prev.revision,
    };
    const updated = [...all];
    updated[i] = next;
    return { all: updated, result: next };
  });
}

/** Removes an added connection. Returns whether it existed. */
export function removeAdded(root: string, id: string): Promise<boolean> {
  return mutateAdded(root, (all) => {
    const rest = all.filter((c) => c.id !== id);
    return { all: rest, result: rest.length !== all.length };
  });
}

/**
 * The id a connection's key and owned config dir are filed under: the ref's
 * provider id where it has one — a migrated `pr-` ref keeps filing under
 * `pr-`, a new connection under its own `cn-` — else the connection's.
 */
export function providerIdOf(c: Connection): string {
  return 'id' in c.ref ? c.ref.id : c.id;
}

// ---------------------------------------------------------------------------
// Device discovery
// ---------------------------------------------------------------------------

/** The local Ollama's device id — what the old `ollama-local` meant. */
export const OLLAMA_LOCAL_ID = 'ollama:local';

/** What the machine has, gathered by {@link machineFacts}; assembled purely. */
export interface DeviceFacts {
  /** Every Claude Code config dir found, absolute. */
  claudeDirs: string[];
  /**
   * The dir an unconfigured project runs on today, and whether anything
   * configured it. An unconfigured default is not the same as naming
   * `~/.claude` explicitly — see {@link claudeIdentity}.
   */
  claudeDefault: { dir: string; configured: boolean };
  /** Codex home, when it holds an `auth.json` — stale or not. */
  codexHome: string | null;
  /** Host of a local Ollama that answered, or null. */
  ollamaHost: string | null;
}

/**
 * Gathers {@link DeviceFacts} from this machine. Every probe runs at once and
 * none can throw: a missing install is an absent row, not an error.
 */
export async function machineFacts(): Promise<DeviceFacts> {
  const home = codexHome();
  const [instances, codexAuth, ollama] = await Promise.all([
    discoverInstances(dirHasCredentials).catch(() => []),
    stat(path.join(home, 'auth.json')).then(() => true, () => false),
    // Its own timeout bounds this; Ollama down is the slowest answer here.
    discoverOllama().catch(() => null),
  ]);
  return {
    claudeDirs: instances.map((i) => i.configDir),
    claudeDefault: claudeDefault(),
    codexHome: codexAuth ? home : null,
    ollamaHost: ollama ? ollamaHost() : null,
  };
}

/**
 * Device rows from gathered facts. Pure, so the shape of the list — ids,
 * refs, order — is testable without the machine it describes.
 *
 * The server's default Claude Code comes first and is always present: it is
 * what a project with nothing configured runs on today, whether or not a
 * login is visible on disk (a macOS Keychain login is not), and the
 * zero-config promise is that it stays a row rather than an implication.
 * Whether it is signed in is health, which is a different question.
 */
export function assembleDevices(facts: DeviceFacts): Connection[] {
  const rows: Connection[] = [];
  const def = facts.claudeDefault;
  rows.push(device(
    `claude:${def.dir}`,
    'Claude Code',
    // Unconfigured stays a bare ref: resolution then leaves CLAUDE_CONFIG_DIR
    // unset, and on macOS setting it even to ~/.claude can select a different
    // Keychain login. The row must resolve exactly as the old default did.
    def.configured ? { kind: 'claude-code', configDir: def.dir } : { kind: 'claude-code' },
  ));
  for (const dir of [...new Set(facts.claudeDirs)].sort()) {
    if (dir === def.dir) continue;
    rows.push(device(`claude:${dir}`, `Claude Code · ${tildify(dir)}`, { kind: 'claude-code', configDir: dir }));
  }
  if (facts.codexHome) {
    // `codex-local` stays the provider id so the owned config dir an existing
    // Codex run used is the one this row resolves to.
    rows.push(device(`codex:${facts.codexHome}`, 'Codex', {
      kind: 'codex', id: 'codex-local', codexHome: facts.codexHome,
    }));
  }
  if (facts.ollamaHost) {
    rows.push(device(OLLAMA_LOCAL_ID, 'Ollama', ollamaProvider(undefined, facts.ollamaHost)));
  }
  return rows;
}

/**
 * The one list: this machine's device rows, then added connections oldest
 * first — the order every screen shows them in.
 */
export async function listConnections(
  root: string,
  gather: () => Promise<DeviceFacts> = machineFacts,
): Promise<Connection[]> {
  const [devices, added] = await Promise.all([deviceConnections(gather), listAdded(root)]);
  return [...devices, ...added];
}

/**
 * This machine's device connections, discovered now. Never cached and never
 * persisted — health and its cache are a separate layer — so a row cannot
 * outlive the install it describes.
 *
 * @param gather Injectable for tests; the real machine by default.
 */
export async function deviceConnections(
  gather: () => Promise<DeviceFacts> = machineFacts,
): Promise<Connection[]> {
  return assembleDevices(await gather());
}

function device(id: string, name: string, ref: ProviderRef): Connection {
  return { id, name, ref, revision: 0, family: 'device' };
}

function tildify(dir: string): string {
  const home = os.homedir();
  return dir === home || dir.startsWith(home + path.sep) ? `~${dir.slice(home.length)}` : dir;
}

/** Expands a leading `~` so config can be written the way people type it. */
function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? expandHome(trimmed) : undefined;
}

/** Mirrors resolveProvider's claude-code default chain, which must not drift from it. */
function claudeDefault(): { dir: string; configured: boolean } {
  const configured = defaultInstance().configDir ?? clean(process.env.CLAUDE_CONFIG_DIR);
  return configured
    ? { dir: configured, configured: true }
    : { dir: path.join(os.homedir(), '.claude'), configured: false };
}

// ---------------------------------------------------------------------------
// Migration shims — pure, no I/O
// ---------------------------------------------------------------------------

/** The Codex device id `codex-local` meant: the server's own Codex home. */
export function defaultCodexId(): string {
  return `codex:${codexHome()}`;
}

/**
 * Maps a role's stored provider id onto a connection id.
 *
 * The two magic ids become the device rows they always meant. Everything else
 * passes through: connection ids already are one, and a `pr-` id is resolved
 * by {@link findConnection} against the added connection that kept it.
 */
export function legacyRoleId(id: string): string {
  if (id === 'ollama-local') return OLLAMA_LOCAL_ID;
  if (id === 'codex-local') return defaultCodexId();
  return id;
}

/**
 * The connection an id names, tolerating the ids written before connections
 * existed: the two magic role ids, and a `pr-` provider id that migration
 * carried into an added connection's ref.
 */
export function findConnection(id: string, connections: Connection[]): Connection | undefined {
  if (!id) return undefined;
  const wanted = legacyRoleId(id);
  return connections.find((c) => c.id === wanted)
    ?? connections.find((c) => c.family === 'added' && 'id' in c.ref && c.ref.id === id);
}

/**
 * What makes two refs the same connection: everything that changes which
 * credential is used or where requests go, and nothing else.
 *
 * Matching is a migration step that re-points stored records, so a false
 * match is a silent change of who pays. Each kind therefore compares more than
 * its headline field where a second field can change the bill:
 *
 *  - `claude-code`: the config dir *as resolution will apply it*, plus
 *    `ownLogin` (which strips an inherited key, so a different party pays)
 *    and the executable. An unconfigured default and an explicit `~/.claude`
 *    are different — resolution leaves the first unset, and on macOS that
 *    selects a different Keychain login.
 *  - `codex`: the home (its `auth.json` is the credential) and upstream.
 *  - `openai-compatible`: the normalized base URL, plus the credential when
 *    the endpoint takes one — two OpenRouter connections with different keys
 *    are two accounts, and merging them would bill the wrong one.
 *  - `anthropic-api`: the key's env var and the provider id its stored key
 *    is filed under.
 *
 * A pinned `model` is deliberately not identity: in the connection model the
 * model is chosen per role, beside the connection, not inside it.
 */
function identity(ref: ProviderRef): string {
  switch (ref.kind) {
    case 'claude-code':
      return JSON.stringify([
        ref.kind, claudeIdentity(ref.configDir), ref.ownLogin === true,
        clean(ref.executable) ?? defaultInstance().executable ?? null,
      ]);
    case 'codex':
      return JSON.stringify([
        ref.kind, codexHome(ref.codexHome), ref.upstreamUrl ?? 'https://chatgpt.com/backend-api',
      ]);
    case 'openai-compatible': {
      const keyless = !ref.apiKeyEnv && !ref.needsKey;
      return JSON.stringify([
        ref.kind, normalizeOpenAiBaseUrl(ref.baseUrl),
        keyless ? null : [ref.id, ref.apiKeyEnv ?? null],
      ]);
    }
    case 'anthropic-api':
      return JSON.stringify([ref.kind, ref.id, ref.apiKeyEnv]);
  }
}

/**
 * A claude-code config dir as resolveProvider will apply it. A configured
 * server default and an explicit pin of the same dir resolve identically; an
 * unconfigured default does not equal anything explicit.
 */
function claudeIdentity(configDir: string | undefined): string | null {
  const explicit = clean(configDir);
  if (explicit) return explicit;
  const def = claudeDefault();
  return def.configured ? def.dir : null;
}

/**
 * The existing connection an inline ref is, or null when none is — the case
 * where migration creates an added connection from the ref. Device rows win
 * over added ones: a machine fact is the better home for a ref that matches
 * both.
 */
export function connectionIdForRef(
  ref: ProviderRef,
  devices: Connection[],
  added: Connection[],
): string | null {
  const want = identity(ref);
  return [...devices, ...added].find((c) => identity(c.ref) === want)?.id ?? null;
}

/**
 * The provider a stored record runs on — {@link providerOf}, one layer up.
 *
 * A record that names no connection is read exactly as before. One that names
 * a connection gets that connection's ref, and when the id no longer resolves
 * the answer is null, not the legacy blob and not the server default: either
 * would quietly re-route a mission to a party nobody chose for it, which is
 * the fallback docs/connections.md §5 exists to remove. The caller refuses
 * with a reason.
 */
export function connectionOf(
  record: { connectionId?: string; provider?: ProviderRef; claudeInstance?: ClaudeInstanceRef },
  connections: Connection[],
): ProviderRef | null {
  if (!record.connectionId) return providerOf(record);
  return findConnection(record.connectionId, connections)?.ref ?? null;
}
