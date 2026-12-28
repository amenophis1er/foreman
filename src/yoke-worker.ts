/**
 * A worker that is Codex itself, run through yoke, in place of Claude Code
 * talking to OpenAI through Foreman's gateway. A trial (Slate FRM-1), on only
 * with FOREMAN_YOKE=1, and only for ordinary workers on a Codex connection.
 *
 * What comes out has the shape of the Agent SDK's messages: runWorker, the
 * activity window, the loop watcher, the event log and the dashboard all read
 * that shape, and none of them needs to know which program was behind it.
 *
 * yoke is loaded only when it is used. It is not on npm, so it is not a
 * dependency in package.json, and a Foreman without it runs as before.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WORK_DIR } from './policy.js';
import type { CodexCall, CodexDecision } from './codex-gate.js';

/** Whether this Foreman runs its Codex workers through yoke. */
export const yokeEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.FOREMAN_YOKE === '1';

// The part of yoke that is used, stated here so that Foreman still typechecks
// where yoke is not installed.
interface YokeUsage { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }
export type YokeEvent =
  | { type: 'session'; id: string }
  | { type: 'text' | 'reasoning' | 'log'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; id: string; text: string; isError: boolean }
  | {
    type: 'done'; status: 'success' | 'waiting_approval' | 'stopped' | 'limit' | 'error';
    error?: string; failure?: { kind: string }; usage?: YokeUsage;
  };
export interface YokeTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(input: Record<string, unknown>): string | { text: string; isError?: boolean };
}
export interface YokeRunOptions {
  prompt: string; cwd: string; model?: string; systemPrompt?: string; session?: string;
  tools: YokeTool[];
  gate(call: CodexCall, context: { signal: AbortSignal }): Promise<CodexDecision>;
  signal: AbortSignal; maxToolCalls: number;
  sandbox: { network: boolean; write: string[] };
}
export interface YokeRunner { run(options: YokeRunOptions): AsyncIterable<YokeEvent> }
export type YokeRunnerFactory = (
  id: 'codex', options: { app: { name: string; title: string }; env: Record<string, string | undefined> },
) => YokeRunner;

export interface Yoke {
  runner: YokeRunnerFactory;
  detect(options: { env: Record<string, string | undefined> }): Promise<{ id: string; version: string; testedVersion: string; versionIs: string; can: { gate: string } }[]>;
}

async function loadYoke(): Promise<Yoke> {
  const name: string = '@amenophis1er/yoke'; // not a literal in import(), so tsc does not look for it
  try {
    return await import(name) as Yoke;
  } catch (err) {
    throw new Error(`FOREMAN_YOKE=1 needs yoke, which could not be loaded (it needs Node 22 and is not on npm yet): ${String(err)}`);
  }
}

/**
 * Why Codex must not be started here, or null.
 *
 * A command that a `.rules` file allows is run by Codex outside its sandbox,
 * without asking: the gate is told of the command but not of that, so "nothing
 * leaves the sandbox" would be untrue. Codex reads them from its home, from the
 * system's folder, and from `.codex` in the project and the folders above it
 * that the user trusts. All of those are looked at, whether trusted or not. Any
 * rule counts, since one that names no decision allows, and so does a file that
 * cannot be read.
 */
export async function codexRulesProblem(codexHome: string, folder: string, system = '/etc/codex', userHome = os.homedir()): Promise<string | null> {
  const dirs = [codexHome, system];
  for (let at = path.resolve(folder); ; at = path.dirname(at)) {
    // ~/.codex is a Codex home, not a project's, unless the user's home is
    // itself a repository: then Codex reads it for every project in there.
    if (at !== userHome || await stat(path.join(at, '.git')).then(() => true, () => false)) dirs.push(path.join(at, '.codex'));
    if (at === path.dirname(at)) break;
  }
  for (const dir of dirs.map((d) => path.join(d, 'rules'))) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      return `the command rules in ${dir} could not be read`;
    }
    for (const name of names.filter((n) => n.endsWith('.rules'))) {
      const text = await readFile(path.join(dir, name), 'utf8').catch(() => null);
      if (text === null || text.split('\n').some((l) => l.trim() && !l.trim().startsWith('#'))) {
        return `${path.join(dir, name)} has command rules, and Codex runs what they allow outside its sandbox`;
      }
    }
  }
  return null;
}

/** Why workers cannot be run through yoke on this machine, or null. Asked before a run starts its first one. */
export async function yokeProblem(codexHome: string, folder: string, load = loadYoke): Promise<string | null> {
  const rules = await codexRulesProblem(codexHome, folder);
  if (rules) return rules;
  try {
    const codex = (await (await load()).detect({ env: { CODEX_HOME: codexHome } })).find((a) => a.id === 'codex');
    if (!codex) return 'Codex is not installed';
    // Not `versionIs`: an early build of the tested version is older, and good enough.
    return codex.can.gate === 'every-call' ? null
      : `Codex ${codex.version} does not ask about every call; yoke needs ${codex.testedVersion}`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export interface CodexWorkerOptions {
  prompt: string;
  folder: string;
  /** The Codex home whose sign-in pays. yoke and Foreman do not read it; Codex does. */
  codexHome: string;
  /** Variables of Foreman's own that the agent must not see. */
  withhold: readonly string[];
  model?: string;
  session?: string;
  charter: string;
  tools: YokeTool[];
  gate: YokeRunOptions['gate'];
  maxToolCalls: number;
  /** Folders outside the mission's that the human has granted. */
  allowedRoots: Iterable<string>;
  /** For tests. */
  load?: () => Promise<Pick<Yoke, 'runner'>>;
}

/** What only a Codex worker has to be told, after the charter every worker gets. */
const CODEX_NOTE = `
YOUR SANDBOX. Commands can write inside the working directory and use the
network. Two things fail, and asking to run outside the sandbox is refused:
writing in .git (do not commit; leave your changes uncommitted, Foreman commits
them) and writing outside the working directory.
The tool this charter calls mcp__foreman__report_progress is listed for you as
report_progress.
`;

/** Longest project instructions handed over; Codex's own limit for them is the same. */
const INSTRUCTIONS_MAX = 32 * 1024;

/**
 * The project's own instructions. Claude Code reads CLAUDE.md by itself; yoke
 * keeps Codex from loading a project's files, so they are handed over here.
 */
async function projectInstructions(folder: string): Promise<string> {
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const text = await readFile(path.join(folder, name), 'utf8').catch(() => '');
    if (text.trim()) return `\nPROJECT INSTRUCTIONS, from ${name}:\n\n${text.slice(0, INSTRUCTIONS_MAX)}\n`;
  }
  return '';
}

/** yoke counts cache reads and writes inside the input; Foreman counts them apart. */
export function sdkUsage(u: YokeUsage = {}): Record<string, number> {
  const read = u.cacheReadTokens ?? 0;
  const write = u.cacheWriteTokens ?? 0;
  return {
    input_tokens: Math.max(0, (u.inputTokens ?? 0) - read - write),
    output_tokens: u.outputTokens ?? 0,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
  };
}

/** A running worker: its messages, and the way to stop it — the two things runWorker uses of the SDK's Query. */
export interface WorkerQuery extends AsyncIterable<Record<string, unknown>> { interrupt(): Promise<void> }

export function codexWorker(o: CodexWorkerOptions): WorkerQuery {
  const stop = new AbortController();
  const own = new Set(o.tools.map((t) => t.name));

  async function* messages(): AsyncGenerator<Record<string, unknown>> {
    // Asked at every start: rules can be added while a run is going.
    const rules = await codexRulesProblem(o.codexHome, o.folder);
    if (rules) throw new Error(`Codex was not started: ${rules}. Another worker would meet the same: do not spawn one, tell the human.`);
    const { runner } = await (o.load ?? loadYoke)();
    const write: string[] = [];
    for (const root of o.allowedRoots) {
      if (await stat(root).then((s) => s.isDirectory(), () => false)) write.push(root);
    }
    const env: Record<string, string | undefined> = {
      ...Object.fromEntries(o.withhold.map((name) => [name, undefined])),
      CODEX_HOME: o.codexHome,
      // ~/.npm is outside the sandbox, and without a cache npm does not install.
      npm_config_cache: path.join(o.folder, WORK_DIR, 'npm-cache'),
    };
    const events = runner('codex', { app: { name: 'foreman', title: 'Foreman' }, env }).run({
      prompt: o.prompt, cwd: o.folder, model: o.model, session: o.session,
      systemPrompt: `${o.charter}${CODEX_NOTE}${await projectInstructions(o.folder)}`,
      tools: o.tools, gate: o.gate, signal: stop.signal, maxToolCalls: o.maxToolCalls,
      sandbox: { network: true, write },
    });

    let session: string | undefined;
    let said = '';
    const calls = new Set<string>();
    const assistant = (block: Record<string, unknown>) =>
      ({ type: 'assistant', session_id: session, message: { role: 'assistant', content: [block] } });
    for await (const e of events) {
      switch (e.type) {
        case 'session':
          session = e.id;
          yield { type: 'system', subtype: 'init', session_id: session, model: o.model ?? 'Codex\'s default' };
          break;
        case 'text':
          said = e.text;
          yield assistant({ type: 'text', text: e.text });
          break;
        case 'reasoning':
          yield assistant({ type: 'thinking', thinking: e.text });
          break;
        case 'tool_call':
          calls.add(e.id);
          yield assistant({ type: 'tool_use', id: e.id, name: own.has(e.name) ? `mcp__foreman__${e.name}` : e.name, input: e.input });
          break;
        case 'tool_result':
          yield {
            type: 'user', session_id: session,
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: e.id, content: e.text, is_error: e.isError }] },
          };
          break;
        case 'log':
          // yoke checks what Codex really opened, and says so only here.
          if (e.text.includes('sandbox is more open than the app asked')) throw new Error(`The worker was stopped: ${e.text}`);
          yield { type: 'system', subtype: 'agent_log', session_id: session, text: e.text };
          break;
        case 'done': {
          const ok = e.status === 'success';
          // `limit` is yoke's cap on calls, which a continuation gets past, or
          // the account's own limit, which it does not. The cap is met by the
          // call after the last one allowed, which is announced and refused.
          const capped = e.status === 'limit' && calls.size > o.maxToolCalls;
          const why = e.failure?.kind === 'sign_in' ? `CODEX NEEDS A SIGN-IN: ${e.error}`
            : e.status === 'limit' && !capped
              ? `CODEX ACCOUNT LIMIT: ${e.error}\nAnother Codex worker would meet the same limit: do not spawn one, tell the human.`
              : e.error;
          yield {
            type: 'result', session_id: session, is_error: !ok,
            subtype: ok ? 'success' : capped ? 'error_max_turns' : 'error_during_execution',
            result: ok ? said : [why ?? `The worker ended early (${e.status}).`, said].filter(Boolean).join('\n\n'),
            usage: sdkUsage(e.usage),
          };
          break;
        }
      }
    }
  }

  return { [Symbol.asyncIterator]: messages, interrupt: async () => { stop.abort(); } };
}
