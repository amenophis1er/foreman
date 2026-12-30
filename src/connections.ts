/**
 * Connections — a provider with a name, an id, and a revision.
 *
 * See docs/connections.md. A {@link ProviderRef} says who serves, who pays and
 * where requests go; it says nothing about *which one this is*. Until now a
 * provider was an anonymous blob inside one project, so the same OpenRouter
 * key was rebuilt per project, a role pointed at a magic id that existed only
 * while detected, and nothing could notice that a run's provider had changed
 * underneath it. A connection is that missing identity, and nothing more:
 * everything below `resolveProvider()` — wires, owned config dirs,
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
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { defaultInstance, discoverInstances } from './instance.js';
import { ANTHROPIC_ALIASES, isClaudeModel } from './anthropic-models.js';
import { codexHome, codexHomeUsed } from './codex.js';
import { discoverOllama, ollamaHost, ollamaProvider } from './ollama.js';
import { dirHasCredentials } from './preflight.js';
import { normalizeOpenAiBaseUrl, providerOf } from './provider.js';
import type { ClaudeInstanceRef, Connection, ConnectionPin, ProviderRef } from './types.js';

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
      if (str('upstreamUrl')) return 'a Codex connection cannot name a server of its own';
      return {
        kind: 'codex', id: str('id') ?? newProviderId(),
        codexHome: str('codexHome'), model: str('model'),
      };
    case 'openai-compatible': {
      const baseUrl = str('baseUrl');
      if (!baseUrl) return 'openai-compatible needs baseUrl';
      // Reject a URL an agent would choke on before it reaches a run,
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
  /** Codex home, when Codex has been set up in it — signed in or not. */
  codexHome: string | null;
  /** Host of a local Ollama that answered, or null. */
  ollamaHost: string | null;
}

/**
 * Gathers {@link DeviceFacts} from this machine. Every probe runs at once and
 * none can throw: a missing install is an absent row, not an error.
 *
 * Memoized for a few seconds, because the fleet poll, dispatch and the
 * planner route each ask for the connection list and the Ollama probe is a
 * network call: with the daemon down, every caller would otherwise block on
 * its own 1.5 s timeout, several times per poll. Within the window they share
 * one answer; staleness is bounded well under the health loop's own interval,
 * so nothing reads an older fact than health would show.
 */
export function machineFacts(): Promise<DeviceFacts> {
  const now = Date.now();
  if (factsMemo && now - factsMemo.at < FACTS_MEMO_MS) return factsMemo.facts;
  const facts = gatherFacts().catch((err) => {
    // gatherFacts cannot normally reject, but a memoized rejection would make
    // one surprise permanent for the window; only answers are kept.
    factsMemo = null;
    throw err;
  });
  factsMemo = { facts, at: now };
  return facts;
}

const FACTS_MEMO_MS = 5_000;
let factsMemo: { facts: Promise<DeviceFacts>; at: number } | null = null;

async function gatherFacts(): Promise<DeviceFacts> {
  const home = codexHome();
  const [instances, codexUsed, ollama] = await Promise.all([
    discoverInstances(dirHasCredentials).catch(() => []),
    codexHomeUsed(home),
    // Its own timeout bounds this; Ollama down is the slowest answer here.
    discoverOllama().catch(() => null),
  ]);
  return {
    claudeDirs: instances.map((i) => i.configDir),
    claudeDefault: claudeDefault(),
    codexHome: codexUsed ? home : null,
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
 * The connection a Claude model has to name in a project whose own provider is
 * `own`: none where that is Claude, which an unnamed model runs on, and this
 * machine's Claude Code where it is not. Left unnamed there, "opus" would mean
 * Opus on that project's Ollama.
 */
export function claudeModelsConnection(own: ProviderRef | null): string | undefined {
  return !own || own.kind === 'claude-code' || own.kind === 'anthropic-api' ? undefined : `claude:${claudeDefault().dir}`;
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
 *  - `codex`: the home (its login is the credential) and upstream.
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

// ---------------------------------------------------------------------------
// Pinning — docs/connections.md §5, rule 1
// ---------------------------------------------------------------------------

/**
 * A dispatch or resume refused because a role's connection is not the one it
 * was pointed at. The message is one sentence, safe to show, and says what to
 * do; nothing is ever re-routed in its place.
 */
export class ConnectionRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectionRefusedError';
  }
}

/**
 * Who a refusal is about. `crew` is a preset's name — a reviewer pinned to a
 * connection of its own.
 */
export type ConnectionRole = 'director' | 'workers' | 'planner' | 'fleet planner' | 'project' | { crew: string };

function subject(role: ConnectionRole): string {
  if (typeof role === 'object') return `the ${role.crew} reviewer was`;
  switch (role) {
    case 'workers': return 'workers were';
    case 'project': return 'this project was';
    default: return `the ${role} was`;
  }
}

/** The name a device id would have as a row, for a sentence about one that is gone. */
function deviceName(id: string): string | undefined {
  if (id === OLLAMA_LOCAL_ID) return 'Ollama';
  if (id.startsWith('codex:')) return 'Codex';
  if (id.startsWith('claude:')) return 'Claude Code';
  return undefined;
}

/**
 * Why a device row is absent, in the words health uses — or undefined when
 * the id is not a device id. A device row is a fact about the machine, so its
 * absence has a cause someone can fix; "no longer exists" would be wrong.
 */
function deviceGone(id: string): string | undefined {
  if (id === OLLAMA_LOCAL_ID) return `Ollama is not running at ${ollamaHost().replace(/^https?:\/\//i, '')}`;
  if (id.startsWith('codex:')) return `there is no Codex login in ${tildify(id.slice('codex:'.length))} — run \`codex login\``;
  if (id.startsWith('claude:')) return `no Claude Code install was found at ${tildify(id.slice('claude:'.length))}`;
  return undefined;
}

function missing(role: ConnectionRole, id: string, name?: string): ConnectionRefusedError {
  const shown = name ?? deviceName(id);
  const label = shown ? `${shown} (${id})` : id;
  const gone = deviceGone(id);
  return new ConnectionRefusedError(gone
    ? `${subject(role)} pointed at ${label}, which is not on this machine right now: ${gone}`
    : `${subject(role)} pointed at ${label}, which no longer exists`);
}

/** What a run records per role: enough to notice the connection changed. */
export function pinOf(c: Connection): ConnectionPin {
  return { id: c.id, revision: c.revision, name: c.name };
}

/**
 * The connection a run pinned, as it stands now — what a resume runs on.
 *
 * Present and at the revision the run recorded, or a refusal: a connection
 * that was removed, edited since dispatch, or (a device row) is no longer on
 * the machine. Never the run's own provider in its place — that is the silent
 * re-route of tokens and bills rule 1 exists to end.
 */
export function connectionForRole(
  role: ConnectionRole,
  pin: ConnectionPin,
  connections: Connection[],
): { ref: ProviderRef; connection: Connection } {
  const connection = connections.find((c) => c.id === pin.id);
  if (!connection) throw missing(role, pin.id, pin.name);
  if (connection.revision !== pin.revision) {
    throw new ConnectionRefusedError(
      `${subject(role)} pointed at ${pin.name ?? connection.name} (${pin.id}), which was edited since this run started `
      + `(revision ${pin.revision}, now ${connection.revision}) — start a new mission or point the role back`,
    );
  }
  return { ref: connection.ref, connection };
}

/** The run's own provider, and the connection it came from when it came from one. */
export interface OwnProvider {
  ref: ProviderRef;
  pin?: ConnectionPin;
}

/**
 * A project's default provider at dispatch: {@link connectionOf}, with its
 * null turned into the sentence that refuses the dispatch.
 */
export function projectConnection(
  project: { connectionId?: string; provider?: ProviderRef; claudeInstance?: ClaudeInstanceRef },
  connections: Connection[],
): OwnProvider {
  if (!project.connectionId) return { ref: providerOf(project) };
  const c = findConnection(project.connectionId, connections);
  if (!c) throw missing('project', legacyRoleId(project.connectionId));
  return { ref: c.ref, pin: pinOf(c) };
}

/**
 * Which connection a role is pointed at, at the moment a choice is made — a
 * dispatch, or a resume that picked a new model for the role.
 *
 *  - an explicit connection id must resolve;
 *  - a legacy provider id equal to the run's own provider's id is the run's
 *    own provider, as it always was;
 *  - any other legacy id (`ollama-local`, `codex-local`, a `pr-` carried into
 *    an added connection) must resolve too;
 *  - nothing at all is the run's own provider.
 *
 * The result's `pin` is absent only when the role runs on a provider that is
 * not a connection — a project's legacy inline blob — which the run already
 * freezes whole in `meta.provider`.
 */
export function chooseConnection(
  role: ConnectionRole,
  choice: { connectionId?: string; providerId?: string },
  own: OwnProvider,
  connections: Connection[],
): OwnProvider {
  if (choice.connectionId) {
    const c = findConnection(choice.connectionId, connections);
    if (!c) throw missing(role, legacyRoleId(choice.connectionId));
    return { ref: c.ref, pin: pinOf(c) };
  }
  const id = choice.providerId;
  if (!id) return own;
  if ('id' in own.ref && own.ref.id === id) return own;
  const c = findConnection(id, connections);
  if (!c) throw missing(role, legacyRoleId(id));
  return { ref: c.ref, pin: pinOf(c) };
}

/** The pinned connections a run holds, by the role each one serves. */
export interface RunPins {
  /** Set on every run dispatched under pinning; absent on older records. */
  pinsConnections?: boolean;
  directorConnection?: ConnectionPin;
  workerConnection?: ConnectionPin;
  crew?: Array<{ name: string; connection?: ConnectionPin }>;
}

/** A pinned run's record, as far as {@link settleRoles} reads and writes it. */
export interface PinnedRun extends RunPins {
  provider?: ProviderRef;
  claudeInstance?: ClaudeInstanceRef;
  ownConnection?: ConnectionPin;
  directorProviderId?: string;
  workerProviderId?: string;
  crew?: Array<{ id: string; name: string; providerId?: string; connection?: ConnectionPin }>;
}

/** What each role of a pinned run runs on, after {@link settleRoles}. */
export interface SettledRoles {
  director: ProviderRef;
  worker: ProviderRef;
  /** Per crew preset id, for the presets that name a provider of their own. */
  crew: Map<string, ProviderRef>;
}

/**
 * Every role of a run dispatched under pinning, settled against the list as
 * it stands now. A role without a pin yet — a new dispatch, or a role a resume
 * re-chose — is pinned here (the record is mutated; the caller persists it).
 * Every pin, old or new, is then checked, and the role runs on the live
 * connection's ref. A role with no pin after choosing runs on the run's own
 * frozen provider, which is then not a connection at all (a legacy blob).
 *
 * @throws ConnectionRefusedError with the sentence for the first role that
 *   does not resolve; nothing is ever substituted.
 */
export function settleRoles(meta: PinnedRun, connections: Connection[]): SettledRoles {
  const own: OwnProvider = { ref: providerOf(meta), ...(meta.ownConnection ? { pin: meta.ownConnection } : {}) };
  const settle = (role: ConnectionRole, pin: ConnectionPin | undefined, providerId: string | undefined) => {
    const chosen = pin ? { ref: own.ref, pin } : chooseConnection(role, { providerId }, own, connections);
    if (!chosen.pin) return { ref: own.ref };
    return { ref: connectionForRole(role, chosen.pin, connections).ref, pin: chosen.pin };
  };
  const director = settle('director', meta.directorConnection, meta.directorProviderId);
  const worker = settle('workers', meta.workerConnection, meta.workerProviderId);
  if (director.pin) meta.directorConnection = director.pin;
  if (worker.pin) meta.workerConnection = worker.pin;
  const crew = new Map<string, ProviderRef>();
  for (const preset of meta.crew ?? []) {
    if (!preset.providerId && !preset.connection) continue;
    const settled = settle({ crew: preset.name }, preset.connection, preset.providerId);
    if (settled.pin) preset.connection = settled.pin;
    crew.set(preset.id, settled.ref);
  }
  return { director: director.ref, worker: worker.ref, crew };
}

/**
 * Why a resume must be refused, or null. Only runs dispatched under pinning
 * are checked — a run recorded before it resumes exactly as it always did —
 * and a role the resume is re-choosing (a new model picked for it) is skipped,
 * because its old pin is about to be replaced rather than honoured.
 */
export function resumeRefusal(
  meta: RunPins,
  connections: Connection[],
  rechosen: { director?: boolean; worker?: boolean } = {},
): string | null {
  if (!meta.pinsConnections) return null;
  try {
    if (meta.directorConnection && !rechosen.director) connectionForRole('director', meta.directorConnection, connections);
    if (meta.workerConnection && !rechosen.worker) connectionForRole('workers', meta.workerConnection, connections);
    for (const preset of meta.crew ?? []) {
      if (preset.connection) connectionForRole({ crew: preset.name }, preset.connection, connections);
    }
  } catch (err) {
    if (err instanceof ConnectionRefusedError) return err.message;
    throw err;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Settings — role choices, read without rewriting what is stored
// ---------------------------------------------------------------------------

const str = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v.trim() : undefined;

/**
 * Which Settings level names a role's provider: the project overlay when it
 * says anything about it — by the legacy `*ProviderId` key or the new
 * `*ConnectionId` one — else the global. With only legacy keys stored this is
 * exactly the `p.xProviderId ?? g.xProviderId` it replaces.
 */
export function roleLevel(role: 'director' | 'worker', p: Record<string, unknown>, g: Record<string, unknown>): Record<string, unknown> {
  return p[`${role}ConnectionId`] != null || p[`${role}ProviderId`] != null ? p : g;
}

/**
 * The project planner's level: the overlay when it chose a planner model (or,
 * now, a planner connection), else the global — the rule the planner always
 * had, which keeps its provider with the model it was picked with.
 */
export function plannerLevel(p: Record<string, unknown>, g: Record<string, unknown>): Record<string, unknown> {
  return 'plannerModel' in p || 'plannerConnectionId' in p ? p : g;
}

/**
 * A role's choice as one Settings level states it. The new key wins over the
 * legacy one beside it; a legacy id is passed on untouched, and mapped onto a
 * connection (legacyRoleId, via findConnection) where it is resolved — stored
 * settings are never rewritten.
 */
export function roleChoiceOf<R extends 'director' | 'worker' | 'planner' | 'fleetPlanner'>(
  role: R, level: Record<string, unknown>,
): { [K in `${R}ConnectionId` | `${R}ProviderId`]?: string } {
  const connectionId = str(level[`${role}ConnectionId`]);
  return (connectionId
    ? { [`${role}ConnectionId`]: connectionId }
    : { [`${role}ProviderId`]: str(level[`${role}ProviderId`]) }) as { [K in `${R}ConnectionId` | `${R}ProviderId`]?: string };
}

/**
 * The fleet planner's choice from global Settings: its own keys when it has a
 * model of its own, else the project planner's — the rule the three call
 * sites used to spell out inline.
 */
export function fleetPlannerChoice(g: Record<string, unknown>): { connectionId?: string; providerId?: string } {
  const own = g.fleetPlannerModel;
  const connectionId = str(own ? g.fleetPlannerConnectionId : g.plannerConnectionId);
  if (connectionId) return { connectionId };
  return { providerId: str(own ? g.fleetPlannerProviderId : g.plannerProviderId) };
}

/**
 * The live runs whose pins name this connection — the reason a DELETE is
 * refused rather than honoured (docs/connections.md §9, step 5). Only a run
 * that is still running holds anything: an interrupted run may never resume,
 * and blocking a delete on its behalf forever would make removal impossible;
 * if it does resume after the delete, the resume refuses with the sentence
 * that names what is gone, which is the designed outcome.
 */
export function runsHolding(
  connectionId: string,
  runs: Array<{
    id: string; status: string; pinsConnections?: boolean;
    directorConnection?: ConnectionPin; workerConnection?: ConnectionPin; ownConnection?: ConnectionPin;
    crew?: Array<{ connection?: ConnectionPin }>;
  }>,
): string[] {
  return runs
    .filter((r) => r.status === 'running' && r.pinsConnections)
    .filter((r) => [r.directorConnection, r.workerConnection, r.ownConnection, ...(r.crew ?? []).map((c) => c.connection)]
      .some((pin) => pin?.id === connectionId))
    .map((r) => r.id);
}

/**
 * Why this model cannot run on this wire: an id from Foreman's own Anthropic
 * catalogue — an alias like `fable`, or the claude-* id behind it — chosen
 * for a role on another server. The SDK resolves the alias to a
 * claude-* id and the upstream has never heard of it, so the mission dies on
 * the endpoint's own 400 two turns in ("The 'claude-fable-5-1' model is not
 * supported when using Codex with a ChatGPT account"). Asked at dispatch
 * instead, with a sentence that says what to pick.
 *
 * On a server that takes Claude's format only the aliases are refused. An
 * exact id is passed through: an OpenAI-compatible endpoint may serve anything, including
 * models with claude in the name, and guessing otherwise would refuse a
 * working configuration.
 */
export function foreignModelProblem(
  role: ConnectionRole, model: string | undefined, wire: string, servedBy: string,
): string | null {
  if (!model || wire === 'anthropic-native') return null;
  if (wire === 'codex' ? !isClaudeModel(model) : !ANTHROPIC_ALIASES.has(model)) return null;
  return `${subject(role)} given '${model}', an Anthropic model, but the role runs on ${servedBy}, `
    + 'which cannot serve it — pick one of its models in Settings → Models or the composer';
}
