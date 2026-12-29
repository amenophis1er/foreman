/**
 * What Foreman knows of the installed Codex, all of it asked of Codex itself
 * through yoke: whether it is there, signed in, and which models it offers.
 *
 * Foreman never opens the file Codex keeps its login in, nor renews that
 * login. A renewal token works once, so two programs renewing the same one
 * sign each other out, which is what used to happen.
 */
import os from 'node:os';
import path from 'node:path';
import { mkdir, stat } from 'node:fs/promises';
import { CODEX_REROUTING, signInCodex } from './codex-key.js';
import { loadYoke, type Yoke } from './yoke-worker.js';

/** The Codex CLI's home: `CODEX_HOME`, then `~/.codex`. */
export function codexHome(override?: string): string {
  const raw = (override ?? process.env.CODEX_HOME ?? '').trim();
  return raw ? raw : path.join(os.homedir(), '.codex');
}

/** Whether Codex has been set up in this home. Only that its files are there; none is opened. */
export async function codexHomeUsed(home: string): Promise<boolean> {
  const found = await Promise.all(['auth.json', 'config.toml'].map((name) => stat(path.join(home, name)).then(() => true, () => false)));
  return found.includes(true);
}

export interface CodexStatus {
  /** `no-codex`: missing, or one that cannot be used. `stale-login`: there, and not signed in. */
  state: 'ok' | 'no-codex' | 'stale-login';
  /** Why not, with what to do. Never a secret. */
  detail?: string;
  /** What the sign-in offers, in Codex's own order. */
  models: string[];
}

export interface CodexStatusOptions {
  /** An OpenAI key: the home is Foreman's own, and is signed in with it. */
  key?: string;
  /** The oldest answer that will do. Asking takes about two seconds. */
  maxAgeMs?: number;
  load?: () => Promise<Yoke>;
}

type Found = CodexStatus & { path?: string };

/** An answer that is good stays so for a while; a bad one is soon asked again, as someone may be fixing it. */
const GOOD_MS = 10 * 60_000;
const BAD_MS = 30_000;
const TIMEOUT_MS = 20_000;
const MODELS_MS = 8_000;

interface Asked { at: number; found: Promise<Found>; good?: boolean; last?: Found }
const asked = new Map<string, Asked>();

/** The answer of at most this age, asked for when there is none. */
function entryFor(home: string, { key, maxAgeMs, load = loadYoke }: CodexStatusOptions): Asked {
  const id = `${key ? 'key' : 'login'} ${home}`;
  const had = asked.get(id);
  // One still being asked is shared, unless the caller wants an answer from now.
  if (had && maxAgeMs !== 0 && Date.now() - had.at <= (maxAgeMs ?? (had.good === false ? BAD_MS : GOOD_MS))) return had;
  const fresh: Asked = { at: Date.now(), found: ask(home, Boolean(key), load), last: had?.last };
  void fresh.found.then((f) => {
    fresh.last = f;
    fresh.good = f.state === 'ok' && (Boolean(key) || f.models.length > 0);
  });
  asked.set(id, fresh);
  return fresh;
}

/** Whether the Codex of this home can be used. Never throws. */
export async function codexStatus(home: string, options: CodexStatusOptions = {}): Promise<CodexStatus> {
  const { path: executable, ...status } = await entryFor(home, options).found;
  if (!options.key || status.state !== 'ok' || !executable) return status;
  // Each time: it costs nothing when done already, and removing the key undoes it.
  const refused = await signInCodex(executable, home, options.key);
  return refused ? { state: 'stale-login', detail: refused, models: [] } : status;
}

/**
 * The same for a page or a start-up that must not wait: the last answer, while
 * a new one is asked for behind it. Without one it waits, but not for long.
 */
export async function codexStatusSoon(home: string, options: Omit<CodexStatusOptions, 'key'> & { waitMs?: number } = {}): Promise<CodexStatus> {
  const { found, last } = entryFor(home, options);
  if (last && options.waitMs === undefined) return last;
  return within(options.waitMs ?? 3000, found, last ?? { state: 'no-codex', detail: 'Codex has not answered yet', models: [] });
}

async function ask(home: string, keyed: boolean, load: () => Promise<Yoke>): Promise<Found> {
  try {
    return await within(TIMEOUT_MS + MODELS_MS, look(home, keyed, load), { state: 'no-codex', detail: 'Codex did not answer', models: [] });
  } catch (err) {
    return { state: 'no-codex', detail: err instanceof Error ? err.message : String(err), models: [] };
  }
}

/** What `asked` gives, or `otherwise` when it takes longer than `ms`. */
async function within<T>(ms: number, asked: Promise<T>, otherwise: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(otherwise), ms); });
  return Promise.race([asked, late]).finally(() => clearTimeout(timer));
}

async function look(home: string, keyed: boolean, load: () => Promise<Yoke>): Promise<Found> {
  const no = (detail: string): Found => ({ state: 'no-codex', detail, models: [] });
  const yoke = await load();
  if (keyed) await mkdir(home, { recursive: true });
  const env = { ...CODEX_REROUTING, CODEX_HOME: home };
  const codex = (await yoke.detect({ env })).find((a) => a.id === 'codex');
  if (!codex) return no('Codex is not installed — install it, then run `codex login`');
  // Not `versionIs`: an early build of the tested version is older, and good enough.
  if (!codex.can.readOnly || !codex.can.mcpServers || !codex.can.send) return no('this yoke is too old: it needs read-only runs, MCP servers and messages during a run');
  if (codex.can.gate !== 'every-call') return no(`Codex ${codex.version} does not ask about every call — update it to ${codex.testedVersion} or later`);
  if (keyed) return { state: 'ok', models: [], path: codex.path };
  if (!codex.signedIn) {
    const which = home === path.join(os.homedir(), '.codex') ? '' : `CODEX_HOME=${home} `;
    return { state: 'stale-login', detail: `Codex is not signed in — run \`${which}codex login\``, models: [] };
  }
  // A list that is slow or fails is no reason not to run on it: it is left empty, and asked for again soon.
  const listed = yoke.runner('codex', { app: { name: 'foreman', title: 'Foreman' }, env }).models().catch(() => []);
  const models = await within(MODELS_MS, listed, []);
  return { state: 'ok', models: models.map((m) => m.id), path: codex.path };
}

/** Test seam: forget what was asked. */
export function resetCodexStatus(): void {
  asked.clear();
}
