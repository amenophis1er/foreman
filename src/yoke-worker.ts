/**
 * A worker that is Codex itself, run through yoke, in place of Claude Code
 * talking to OpenAI through Foreman's gateway. A trial (Slate FRM-1), on only
 * with FOREMAN_YOKE=1, for the workers, reviewers and retries whose connection
 * is Codex. The director runs the same way, but takes messages while it works:
 * see `codexDirector`. So do the planners and the mission titles: `codexDesk`.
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
import { z } from 'zod';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { signInCodex } from './codex-key.js';
import type { CodexCall, CodexDecision } from './codex-gate.js';
import type { MessageStream } from './message-stream.js';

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
  /** What the run has used so far: totals, after each answer of the model. */
  | { type: 'usage'; usage: YokeUsage }
  /** The model has this message of `send`, and has said or done something since. */
  | { type: 'message_seen'; id: string }
  | {
    type: 'done'; status: 'success' | 'waiting_approval' | 'stopped' | 'limit' | 'error';
    error?: string; limitedBy?: 'maxToolCalls' | 'agent'; failure?: { kind: string }; usage?: YokeUsage;
    /** Messages of `send` that were taken and not answered; `inSession`: the agent has it written down all the same. */
    unseen?: { id: string; inSession: boolean }[];
  };
type YokeToolResult = string | { text: string; isError?: boolean };
export interface YokeTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(input: Record<string, unknown>): YokeToolResult | Promise<YokeToolResult>;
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
/** `send` says something to the agent while it works: the message's id, or undefined when the run takes none any more. */
export interface YokeRun extends AsyncIterable<YokeEvent> { send?(text: string): string | undefined }
export interface YokeRunner { run(options: YokeRunOptions): YokeRun }
export type YokeRunnerFactory = (
  id: 'codex', options: { app: { name: string; title: string }; env: Record<string, string | undefined> },
) => YokeRunner;

export interface Yoke {
  runner: YokeRunnerFactory;
  detect(options: { env: Record<string, string | undefined> }): Promise<{ id: string; path: string; version: string; testedVersion: string; versionIs: string; can: { gate: string; readOnly?: boolean; mcpServers?: boolean; send?: boolean } }[]>;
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
 * Why workers cannot be run through yoke on this machine, or null. Asked
 * before a run starts its first one. With `key`, an OpenAI key, the home is
 * Foreman's own and is signed in with it.
 */
export async function yokeProblem(codexHome: string, key?: string, load = loadYoke): Promise<string | null> {
  try {
    if (key) await mkdir(codexHome, { recursive: true });
    const codex = (await (await load()).detect({ env: { CODEX_HOME: codexHome } })).find((a) => a.id === 'codex');
    if (!codex) return 'Codex is not installed';
    // Not `versionIs`: an early build of the tested version is older, and good enough.
    if (!codex.can.readOnly || !codex.can.mcpServers || !codex.can.send) return 'this yoke is too old: it needs read-only runs, MCP servers and messages during a run';
    if (codex.can.gate !== 'every-call') return `Codex ${codex.version} does not ask about every call; yoke needs ${codex.testedVersion}`;
    return key ? await signInCodex(codex.path, codexHome, key) : null;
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
  /** Not a worker of a mission but a planner or a title: what it is told instead, and the server its tools are shown under. */
  desk?: { server: string; note: string; instructions: boolean };
  /** The mission's director, for `codexDirector`: what it is told instead of a worker, and the run once it is there. */
  director?: { onRun(run: YokeRun): void };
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

/** The same for the director. */
const DIRECTOR_NOTE = `
YOUR SANDBOX. Your commands can write inside the working directory and use the
network. Two things fail, and asking to run outside the sandbox is refused:
writing in .git (do not commit, whatever is said above; leave the changes
uncommitted, Foreman commits them) and writing outside the working directory,
/tmp included. $TMPDIR is a folder inside it that you can use. Nobody can open
the sandbox while you run: if the mission needs something done outside it, ask
the human to do that themselves.
YOUR TOOLS. The tools this charter calls mcp__foreman__<name> are listed for you
as <name>: spawn_worker, wait_for_worker and so on. Workers are started with
spawn_worker only.
MESSAGES can reach you while you work, from the human overseer or from Foreman
itself, each marked as such. Act on one as soon as you have it, then go on with
the mission: a message is not a new task, and answering it does not end your turn.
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

/** Not one of the SDK's either: the `usage` of the run so far. The result has the last of them. */
export const USED = 'used';

/** Nor this: the message of `send` with this `id` has been read. */
const SEEN = 'seen';

/** A running worker: its messages, and the way to stop it — the two things runWorker uses of the SDK's Query. */
export interface WorkerQuery extends AsyncIterable<Record<string, unknown>> { interrupt(): Promise<void> }

export function codexWorker(o: CodexWorkerOptions): WorkerQuery {
  const stop = new AbortController();
  const own = new Set(o.tools.map((t) => t.name));
  const note = o.desk?.note ?? (o.director ? DIRECTOR_NOTE : o.readOnly ? READ_ONLY_NOTE : CODEX_NOTE);
  // Advice for the director, who reads a worker's report.
  const alone = Boolean(o.desk || o.director);
  const advice = (text: string) => alone ? '' : `\n${text}`;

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
      systemPrompt: `${o.charter}${note}${o.desk?.instructions === false ? '' : await projectInstructions(o.folder)}`,
      tools: o.tools, gate: o.gate, signal: stop.signal, maxToolCalls: o.maxToolCalls,
      ...(o.readOnly ? { readOnly: true } : { sandbox: { network: true, write, temp: false }, ...(o.browser && { mcpServers: { playwright: { command: o.browser.command, args: o.browser.args } } }) }),
    });

    o.director?.onRun(events);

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
          yield assistant({ type: 'tool_use', id: e.id, name: own.has(e.name) ? `mcp__${o.desk?.server ?? 'foreman'}__${e.name}` : e.name, input: e.input });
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
        case 'usage':
          yield { type: USED, session_id: session, usage: sdkUsage(e.usage) };
          break;
        case 'message_seen':
          yield { type: SEEN, session_id: session, id: e.id };
          break;
        case 'log':
          yield { type: 'system', subtype: 'agent_log', session_id: session, text: e.text };
          break;
        case 'done': {
          const ok = e.status === 'success';
          // Our cap on calls is one a continuation gets past; the account's own limit is not.
          const capped = e.status === 'limit' && e.limitedBy === 'maxToolCalls';
          const why = e.failure?.kind === 'sign_in' ? `CODEX NEEDS A SIGN-IN: ${e.error}`
            : e.failure?.kind === 'setup' ? `CODEX COULD NOT BE STARTED AS THIS NEEDS: ${e.error}${advice('Another Codex worker would meet the same: do not spawn one, tell the human.')}`
            : e.status === 'limit' && !capped
              ? `CODEX ACCOUNT LIMIT: ${e.error}${advice('Another Codex worker would meet the same limit: do not spawn one, tell the human.')}`
              : e.error;
          yield {
            type: 'result', session_id: session, is_error: !ok,
            subtype: ok ? 'success' : capped ? 'error_max_turns' : 'error_during_execution',
            // A director is handed the result alone; a chat has shown what was said.
            result: ok ? said : [why ?? `${alone ? 'Codex' : 'The worker'} ended early (${e.status}).`, alone ? '' : said].filter(Boolean).join('\n\n'),
            usage: sdkUsage(e.usage),
            ...(e.unseen && { unseen: e.unseen }),
            ...(e.status === 'limit' && !capped && { account_limit: true }),
          };
          break;
        }
      }
    }
  }

  return { [Symbol.asyncIterator]: messages, interrupt: async () => { stop.abort(); } };
}

/** Before a message that is given again: it is in the conversation, or it never got there. */
const AGAIN = '[Given again: you had not answered this when your last turn ended.]\n';

/**
 * The director as Codex. One conversation over as many runs as it takes: a run
 * starts on what is in `input`, what is pushed there while it works is sent
 * into it, and each ends in a `result`, as each turn of Claude Code's does.
 *
 * A message is not lost: one the run did not take waits for the next, and one
 * it took without the model answering is given again, once. After that the
 * human's own are still on the run's record, for a resume.
 */
export function codexDirector(o: Omit<CodexWorkerOptions, 'prompt' | 'director' | 'desk'>, input: MessageStream): WorkerQuery {
  let running: WorkerQuery | undefined;
  let stopped = false;

  async function* messages(): AsyncGenerator<Record<string, unknown>> {
    let session = o.session;
    // yoke counts each run from zero; whoever reads this counts the director.
    let before: Record<string, number> = {};
    const sofar = (usage: unknown) => Object.fromEntries(
      Object.entries(usage as Record<string, number>).map(([k, n]) => [k, n + (before[k] ?? 0)]));
    const repeated = new Set<string>();
    // A prompt whose run ended before the model said a word: the next one starts with it, or a mission could go on without its text.
    let unanswered = '';
    for (;;) {
      const next = await input.take();
      if (next === undefined || stopped) return;
      const prompt = unanswered + next;
      unanswered = `${prompt}\n\n`;
      const sent = new Map<string, string>();
      let run: YokeRun | undefined;
      const pass = () => input.offer((text) => {
        const id = run?.send?.(text);
        if (id !== undefined) sent.set(id, text);
        return id !== undefined;
      });
      const deaf = input.onPush(pass);
      running = codexWorker({ ...o, prompt, session, director: { onRun: (r) => { run = r; pass(); } } });
      try {
        for await (const m of running) {
          if (typeof m.session_id === 'string') session = m.session_id;
          if (m.type === 'assistant') unanswered = '';
          if (m.type === SEEN) {
            input.settle(sent.get(m.id as string) ?? '');
            continue;
          }
          if (m.type === USED) { yield { ...m, usage: sofar(m.usage) }; continue; }
          if (m.type !== 'result') { yield m; continue; }
          run = undefined;
          const { unseen, ...result } = m as { unseen?: { id: string }[]; usage?: unknown };
          const usage = sofar(result.usage);
          before = usage;
          // Before the result is given: whoever reads it looks at what is pending.
          const left = (unseen ?? []).map(({ id }) => sent.get(id)).filter((t) => t !== undefined) as string[];
          const back = left.filter((t) => !repeated.has(t));
          for (const t of left) input.settle(t);
          for (const t of back) repeated.add(AGAIN + t);
          input.putBack(back.map((t) => AGAIN + t));
          yield { ...result, usage };
        }
      } finally {
        deaf();
      }
    }
  }

  return {
    [Symbol.asyncIterator]: messages,
    interrupt: async () => { stopped = true; await running?.interrupt(); },
  };
}

/** Foreman's own tools, as written for Claude Code, given to Codex as plain functions. */
export function yokeTools(tools: SdkMcpToolDefinition<any>[]): YokeTool[] {
  return tools.map((t) => {
    const shape = z.object(t.inputSchema);
    return {
      name: t.name,
      description: t.description,
      inputSchema: z.toJSONSchema(shape) as Record<string, unknown>,
      run: async (input) => {
        const args = shape.safeParse(input);
        if (!args.success) return { text: z.prettifyError(args.error), isError: true };
        const { content, isError } = await t.handler(args.data, {});
        return { text: content.map((c) => c.type === 'text' ? c.text : `[${c.type}]`).join('\n'), isError };
      },
    };
  });
}

/** What only a project planner has to be told when it is Codex. */
export const PLANNER_NOTE = `
HOW YOU READ. You have a shell in place of Read, Grep and Glob: rg, cat, ls, git
log, git show. No file can be written anywhere and there is no network. That is
how you were started; nothing asks to leave it.
The tools this charter calls mcp__foreman__propose_mission and
mcp__foreman__ask_user are listed for you as propose_mission and ask_user.
`;

/** The same for the fleet planner. */
export const FLEET_NOTE = `
Your tools are the ones listed for the fleet, by the names used above. Every
other one, the shell included, is refused.
`;

export interface CodexDeskOptions extends Pick<CodexWorkerOptions, 'prompt' | 'folder' | 'codexHome' | 'withhold' | 'model' | 'session' | 'charter' | 'maxToolCalls' | 'load'> {
  tools?: SdkMcpToolDefinition<any>[];
  desk: NonNullable<CodexWorkerOptions['desk']>;
  /** Whether it may look at files: with the shell, held to reading by the sandbox. Without, every tool but its own is refused. */
  reads: boolean;
  signal?: AbortSignal;
}

/**
 * One turn of an agent that is not in a mission: a planner, or the naming of a
 * run. It changes nothing: the sandbox is read-only and the gate below is short.
 */
export async function* codexDesk({ tools = [], reads, signal, ...o }: CodexDeskOptions): AsyncGenerator<Record<string, unknown>> {
  const q = codexWorker({
    ...o, folder: await realpath(o.folder), readOnly: true, allowedRoots: [], tools: yokeTools(tools),
    gate: async ({ source, tool, input }) => {
      if (source === 'app') return { decision: 'allow' };
      if (reads && ['Bash', 'view_image', 'update_plan'].includes(tool) && input.outsideSandbox !== true) return { decision: 'allow' };
      return { decision: 'deny', reason: `Denied: ${tool} is not available here. ${reads ? 'You can read the project with the shell; work belongs in a mission.' : 'Use only the tools you were given, if any.'}` };
    },
  });
  const stop = () => { void q.interrupt(); };
  signal?.addEventListener('abort', stop);
  if (signal?.aborted) stop();
  try {
    for await (const m of q) if (m.type !== CALL_OPEN && m.type !== USED) yield m;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}
