/**
 * A worker that is Codex itself, run through yoke, in place of Claude Code
 * talking to OpenAI through Foreman's gateway. A trial (Slate FRM-1), on only
 * with FOREMAN_YOKE=1, for the workers, reviewers and retries whose connection
 * is Codex.
 *
 * What comes out has the shape of the Agent SDK's messages: runWorker, the
 * activity window, the loop watcher, the event log and the dashboard all read
 * that shape, and none of them needs to know which program was behind it.
 *
 * yoke is loaded only when it is used. It is not on npm, so it is not a
 * dependency in package.json, and a Foreman without it runs as before.
 */
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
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
  /** Every 30 seconds for a call without a result: it is open, not that it advances. */
  | { type: 'tool_open'; id: string; seconds: number }
  | {
    type: 'done'; status: 'success' | 'waiting_approval' | 'stopped' | 'limit' | 'error';
    error?: string; limitedBy?: 'maxToolCalls' | 'agent'; failure?: { kind: string }; usage?: YokeUsage;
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
  /** One of the two: what the sandbox opens, or a run that changes nothing. */
  sandbox?: { network: boolean; write: string[]; temp: boolean };
  readOnly?: boolean;
  mcpServers?: Record<string, BrowserServer>;
}
export interface BrowserServer { command: string; args: string[] }
export interface YokeRunner { run(options: YokeRunOptions): AsyncIterable<YokeEvent> }
export type YokeRunnerFactory = (
  id: 'codex', options: { app: { name: string; title: string }; env: Record<string, string | undefined> },
) => YokeRunner;

export interface Yoke {
  runner: YokeRunnerFactory;
  detect(options: { env: Record<string, string | undefined> }): Promise<{ id: string; version: string; testedVersion: string; versionIs: string; can: { gate: string; readOnly?: boolean; mcpServers?: boolean } }[]>;
}

async function loadYoke(): Promise<Yoke> {
  const name: string = '@amenophis1er/yoke'; // not a literal in import(), so tsc does not look for it
  try {
    return await import(name) as Yoke;
  } catch (err) {
    throw new Error(`FOREMAN_YOKE=1 needs yoke, which could not be loaded (it needs Node 22 and is not on npm yet): ${String(err)}`);
  }
}

/** Why workers cannot be run through yoke on this machine, or null. Asked before a run starts its first one. */
export async function yokeProblem(codexHome: string, load = loadYoke): Promise<string | null> {
  try {
    const codex = (await (await load()).detect({ env: { CODEX_HOME: codexHome } })).find((a) => a.id === 'codex');
    if (!codex) return 'Codex is not installed';
    // Not `versionIs`: an early build of the tested version is older, and good enough.
    if (!codex.can.readOnly || !codex.can.mcpServers) return 'this yoke is too old: it needs read-only runs and MCP servers';
    return codex.can.gate === 'every-call' ? null
      : `Codex ${codex.version} does not ask about every call; yoke needs ${codex.testedVersion}`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export interface CodexWorkerOptions {
  prompt: string;
  /** The mission's folder, with no link in its path: Codex names its directories that way. */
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
  /** A reviewer: it reads and runs commands, and the sandbox lets nothing be written. */
  readOnly?: boolean;
  /** The browser. It runs outside the sandbox: the gate is all that holds it. Not for a reader. */
  browser?: BrowserServer;
  /** For tests. */
  load?: () => Promise<Pick<Yoke, 'runner'>>;
}

/** What only a Codex worker has to be told, after the charter every worker gets. */
const CODEX_NOTE = `
YOUR SANDBOX. Commands can write inside the working directory and use the
network. Two things fail, and asking to run outside the sandbox is refused:
writing in .git (do not commit; leave your changes uncommitted, Foreman commits
them) and writing outside the working directory, /tmp included. $TMPDIR is a
folder inside it that you can use.
The tool this charter calls mcp__foreman__report_progress is listed for you as
report_progress.
`;

/** The same for one that only reads. */
const READ_ONLY_NOTE = `
YOU ONLY READ. Look at the project with shell commands: rg, cat, git log, git
show, git diff. No file can be written anywhere, temp folders included, and
there is no network, so most test suites, builds and shell heredocs fail. That
is how you were started, not a fault in the work, and asking to run outside the
sandbox is refused. Do not try to fix anything: report it.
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

/**
 * Makes `inside` under `folder`, one level at a time, and refuses a level that
 * is a link: an earlier worker can have left one, and Foreman, which has no
 * sandbox, would create the rest wherever it leads.
 */
async function folderInside(folder: string, inside: string): Promise<string> {
  let at = await realpath(folder);
  for (const name of inside.split(path.sep)) {
    at = path.join(at, name);
    await mkdir(at).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'EEXIST') throw err; });
    if (await realpath(at).catch(() => null) !== at) throw new Error(`${at} is a link, so the worker was not started. Remove it first.`);
  }
  return at;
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

/**
 * Not one of the SDK's messages: a call is still open, for so many `seconds`.
 * runWorker counts it as a sign of life and keeps it out of the event log.
 */
export const CALL_OPEN = 'call_open';

/** A running worker: its messages, and the way to stop it — the two things runWorker uses of the SDK's Query. */
export interface WorkerQuery extends AsyncIterable<Record<string, unknown>> { interrupt(): Promise<void> }

export function codexWorker(o: CodexWorkerOptions): WorkerQuery {
  const stop = new AbortController();
  const own = new Set(o.tools.map((t) => t.name));

  async function* messages(): AsyncGenerator<Record<string, unknown>> {
    const { runner } = await (o.load ?? loadYoke)();
    const write: string[] = [];
    for (const root of o.allowedRoots) {
      if (await stat(root).then((s) => s.isDirectory(), () => false)) write.push(root);
    }
    const env: Record<string, string | undefined> = {
      ...Object.fromEntries(o.withhold.map((name) => [name, undefined])),
      CODEX_HOME: o.codexHome,
      ...(!o.readOnly && {
        // The machine's temp folders are closed to it, so it gets one in the mission's.
        TMPDIR: await folderInside(o.folder, path.join(WORK_DIR, 'tmp')),
        // ~/.npm is outside the sandbox, and without a cache npm does not install.
        npm_config_cache: path.join(o.folder, WORK_DIR, 'npm-cache'),
      }),
    };
    const events = runner('codex', { app: { name: 'foreman', title: 'Foreman' }, env }).run({
      prompt: o.prompt, cwd: o.folder, model: o.model, session: o.session,
      systemPrompt: `${o.charter}${o.readOnly ? READ_ONLY_NOTE : CODEX_NOTE}${await projectInstructions(o.folder)}`,
      tools: o.tools, gate: o.gate, signal: stop.signal, maxToolCalls: o.maxToolCalls,
      ...(o.readOnly ? { readOnly: true } : { sandbox: { network: true, write, temp: false }, ...(o.browser && { mcpServers: { playwright: { command: o.browser.command, args: o.browser.args } } }) }),
    });

    let session: string | undefined;
    let said = '';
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
          yield assistant({ type: 'tool_use', id: e.id, name: own.has(e.name) ? `mcp__foreman__${e.name}` : e.name, input: e.input });
          break;
        case 'tool_result':
          yield {
            type: 'user', session_id: session,
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: e.id, content: e.text, is_error: e.isError }] },
          };
          break;
        case 'tool_open':
          yield { type: CALL_OPEN, session_id: session, seconds: e.seconds };
          break;
        case 'log':
          yield { type: 'system', subtype: 'agent_log', session_id: session, text: e.text };
          break;
        case 'done': {
          const ok = e.status === 'success';
          // Our cap on calls is one a continuation gets past; the account's own limit is not.
          const capped = e.status === 'limit' && e.limitedBy === 'maxToolCalls';
          const why = e.failure?.kind === 'sign_in' ? `CODEX NEEDS A SIGN-IN: ${e.error}`
            : e.failure?.kind === 'setup' ? `CODEX COULD NOT BE STARTED AS THIS MISSION NEEDS: ${e.error}\nAnother Codex worker would meet the same: do not spawn one, tell the human.`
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
