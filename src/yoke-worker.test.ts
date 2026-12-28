/**
 * A Codex worker through yoke, with yoke itself scripted: what it is started
 * with, the messages it becomes, and which workers are run this way at all.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { codexWorker, sdkUsage, yokeProblem, type CodexWorkerOptions, type YokeEvent, type YokeRunOptions } from './yoke-worker.js';
import { MissionRun, normalizeUsage } from './orchestrator.js';
import { REVIEWER_TOOL_POLICY } from './crew.js';
import type { RunMeta } from './types.js';

const folder = async () => realpath(await mkdtemp(path.join(os.tmpdir(), 'foreman-yoke-')));

async function start(script: (o: YokeRunOptions) => AsyncIterable<YokeEvent>, more: Partial<CodexWorkerOptions> = {}) {
  const seen: { env?: Record<string, string | undefined>; options?: YokeRunOptions } = {};
  const q = codexWorker({
    prompt: 'do it', folder: more.folder ?? await folder(), codexHome: '/codex', withhold: ['PORT'], charter: 'CHARTER',
    tools: [{ name: 'report_progress', description: '', inputSchema: {}, run: () => 'ok' }],
    gate: async () => ({ decision: 'allow' }), maxToolCalls: 100, allowedRoots: [],
    load: async () => ({ runner: (_id, { env }) => ({ run: (o) => { seen.env = env; seen.options = o; return script(o); } }) }),
    ...more,
  });
  return { q, seen };
}
async function all(q: AsyncIterable<Record<string, unknown>>) {
  const out: any[] = [];
  for await (const m of q) out.push(m);
  return out;
}
const events = (...list: YokeEvent[]) => async function* () { yield* list; };

test('events become the messages the rest of Foreman reads', async () => {
  const { q } = await start(events(
    { type: 'session', id: 's1' }, { type: 'text', text: 'starting' },
    { type: 'tool_call', id: 'a', name: 'report_progress', input: { status: 'x' } },
    { type: 'tool_call', id: 'b', name: 'Bash', input: { command: 'ls' } },
    { type: 'tool_result', id: 'b', text: 'out', isError: false }, { type: 'text', text: 'the report' },
    { type: 'done', status: 'success', usage: { inputTokens: 100, cacheReadTokens: 70, outputTokens: 5 } },
  ));
  const m = await all(q);
  assert.deepEqual(m.map((x) => x.type), ['system', 'assistant', 'assistant', 'assistant', 'user', 'assistant', 'result']);
  assert.ok(m.every((x) => x.session_id === 's1'));
  assert.equal(m[2].message.content[0].name, 'mcp__foreman__report_progress');
  assert.equal(m[3].message.content[0].name, 'Bash');
  assert.equal(m[4].message.content[0].content, 'out');
  const last = m.at(-1);
  assert.equal(last.result, 'the report');
  assert.equal(last.is_error, false);
  assert.equal('total_cost_usd' in last, false, 'Codex gives no dollars, and none are made up');
  assert.deepEqual(normalizeUsage(last.usage), { inputTokens: 30, outputTokens: 5, cacheReadTokens: 70, cacheWriteTokens: 0 });
});

test('usage is never negative, and absent usage is zero', () => {
  assert.equal(sdkUsage({ inputTokens: 1, cacheReadTokens: 5 }).input_tokens, 0);
  assert.equal(sdkUsage().output_tokens, 0);
});

test('it is started inside the sandbox agreed on, with the project\'s instructions', async () => {
  const dir = await folder();
  const granted = await folder();
  await writeFile(path.join(dir, 'CLAUDE.md'), 'Use tabs.');
  const { q, seen } = await start(events({ type: 'done', status: 'success' }), { folder: dir, session: 's0', allowedRoots: [granted, '/no/such/folder'] });
  await all(q);
  assert.deepEqual(seen.options?.sandbox, { network: true, write: [granted], temp: false });
  assert.equal(seen.options?.session, 's0');
  assert.match(seen.options?.systemPrompt ?? '', /^CHARTER[\s\S]*do not commit[\s\S]*from CLAUDE\.md:\n\nUse tabs\./);
  assert.deepEqual(seen.env, { PORT: undefined, CODEX_HOME: '/codex', TMPDIR: `${dir}/.foreman/work/tmp`, npm_config_cache: `${dir}/.foreman/work/npm-cache` });
  assert.ok('PORT' in seen.env!);
  assert.ok((await stat(seen.env!.TMPDIR!)).isDirectory());
});

test('a work folder that is a link is not followed out of the mission', async () => {
  for (const at of ['.foreman', '.foreman/work', '.foreman/work/tmp']) {
    const dir = await folder();
    const outside = await folder();
    await mkdir(path.dirname(path.join(dir, at)), { recursive: true });
    await symlink(outside, path.join(dir, at));
    const { q, seen } = await start(events({ type: 'done', status: 'success' }), { folder: dir });
    await assert.rejects(all(q), /is a link/);
    assert.deepEqual(await readdir(outside), [], `nothing made through ${at}`);
    assert.equal(seen.options, undefined);
  }
});

test('the ways it can end badly are told apart', async () => {
  const end = async (e: YokeEvent) => (await all((await start(events({ type: 'text', text: 'half' }, e))).q)).at(-1);
  const signIn = await end({ type: 'done', status: 'error', error: 'run `codex login`', failure: { kind: 'sign_in' } });
  assert.match(signIn.result, /CODEX NEEDS A SIGN-IN: run `codex login`/);
  const account = await end({ type: 'done', status: 'limit', limitedBy: 'agent', error: 'You\'ve hit your usage limit.' });
  assert.equal(account.subtype, 'error_during_execution', 'the account\'s limit is not one to continue past');
  assert.match(account.result, /CODEX ACCOUNT LIMIT: You've hit/);
  const setup = await end({ type: 'done', status: 'error', error: 'more open', failure: { kind: 'setup' } });
  assert.match(setup.result, /COULD NOT BE STARTED[^\n]*more open\n.*do not spawn one/);
  const cap = await end({ type: 'done', status: 'limit', limitedBy: 'maxToolCalls', error: 'cap' });
  assert.equal(cap.subtype, 'error_max_turns');
  const stopped = await end({ type: 'done', status: 'stopped' });
  assert.equal(stopped.is_error, true);
  assert.match(stopped.result, /stopped[\s\S]*half/);
});

test('interrupt aborts the run', async () => {
  const { q } = await start(async function* (o) {
    yield { type: 'session', id: 's' };
    await new Promise<void>((r) => { if (o.signal.aborted) r(); else o.signal.addEventListener('abort', () => r()); });
    yield { type: 'done', status: 'stopped' };
  });
  setTimeout(() => void q.interrupt(), 5);
  assert.equal((await all(q)).at(-1).is_error, true);
});

test('a machine that cannot run it says why before a worker is started', async () => {
  assert.match(await yokeProblem('/codex', undefined, async () => { throw new Error('no yoke'); }) ?? '', /no yoke/);
  const having = (...found: { id: string; path: string; version: string; testedVersion: string; versionIs: string; can: { gate: string; readOnly?: boolean; mcpServers?: boolean; send?: boolean } }[]) =>
    yokeProblem('/codex', undefined, async () => ({ runner: () => { throw new Error('not run'); }, detect: async () => found }));
  assert.match(await having() ?? '', /not installed/);
  const old = { id: 'codex', path: '/none', version: '0.1', testedVersion: '0.2', versionIs: 'older', can: { gate: 'partial', readOnly: true, mcpServers: true, send: true } };
  assert.match(await having(old) ?? '', /every call/);
  assert.equal(await having({ ...old, version: '0.2-alpha.1', can: { ...old.can, gate: 'every-call' } }), null);
  assert.match(await having({ ...old, can: { gate: 'every-call' } }) ?? '', /too old/);
});

type Scripted = {
  runWorker(id: string, prompt: string, resume?: string): Promise<{ report: string; isError: boolean }>;
  launchWorker(id: string, prompt: string): { promise: Promise<{ report: string; isError: boolean }>; sessionId?: string; engine?: string; toolCalls?: number };
  messageWorkerTool(a: { worker_id: string; message: string }): Promise<string>;
  gitLine(): string;
  meta: RunMeta;
};
test('a stop right after the launch is not missed', async () => {
  const run = new MissionRun({
    id: 'r', projectId: 'p', projectName: 'p', folder: await folder(), mission: 'm', budgetUsd: 1, costUsd: 0, status: 'running', startedAt: 0, workers: [],
  } as unknown as RunMeta, () => {}, () => {}, {
    director: {}, worker: { codex: { home: '/codex', load: async () => ({ runner: () => ({
      run: async function* (o: YokeRunOptions): AsyncGenerator<YokeEvent> { yield { type: 'done', status: o.signal.aborted ? 'stopped' : 'success' }; },
    }) }) } },
  }) as unknown as Scripted & { interrupt(): Promise<void> };
  const w = run.launchWorker('worker-1', 'do it');
  await run.interrupt();
  assert.equal((await w.promise).isError, true);
});

test('runWorker drives it: model, gate, progress, continuation, follow-up and usage', async () => {
  // The project is known by a link, and Codex answers with the real path.
  const dir = await realpath(await folder());
  const link = path.join(await folder(), 'link');
  await symlink(dir, link);
  const runs: YokeRunOptions[] = [];
  const seen: { event: string; data: any }[] = [];
  const script = async function* (o: YokeRunOptions): AsyncGenerator<YokeEvent> {
    const n = runs.push(o);
    yield { type: 'session', id: 's1' };
    if (n === 1) {
      const signal = o.signal;
      assert.equal((await o.gate({ id: '1', source: 'agent', tool: 'Bash', input: { command: 'touch ../x', cwd: dir } }, { signal })).decision, 'deny');
      assert.equal((await o.gate({ id: '2', source: 'agent', tool: 'Bash', input: { command: 'ls', cwd: dir } }, { signal })).decision, 'allow');
      assert.equal((await o.gate({ id: '3', source: 'agent', tool: 'Bash', input: { command: `touch ${link}/a`, cwd: dir } }, { signal })).decision, 'allow');
      assert.equal(o.cwd, dir);
      assert.match((await o.tools[0].run({ status: 'halfway' }) as { text: string }).text, /Noted/);
      assert.equal((await o.tools[0].run({ status: 3 }) as { isError?: boolean }).isError, true);
      for (let i = 0; i <= 100; i++) yield { type: 'tool_call', id: `c${i}`, name: 'Bash', input: { command: `echo ${i}` } };
      yield { type: 'done', status: 'limit', limitedBy: 'maxToolCalls', error: 'cap', usage: { inputTokens: 10 } };
    } else {
      yield { type: 'text', text: `report ${n}` };
      yield { type: 'done', status: 'success', usage: { inputTokens: 10 } };
    }
  };
  const run = new MissionRun({
    id: 'r', projectId: 'p', projectName: 'p', folder: link, mission: 'm', budgetUsd: 1, costUsd: 0, status: 'running', startedAt: 0, workers: [],
    git: { branch: 'b', base: 'main' },
  } as unknown as RunMeta, (event, data) => seen.push({ event, data }), () => {}, {
    director: {}, worker: { codex: { home: '/codex', model: 'from-connection', load: async () => ({ runner: () => ({ run: script }) }) } },
  }) as unknown as Scripted;
  const w = run.launchWorker('worker-1', 'do it');
  assert.deepEqual(await w.promise, { report: 'report 2', isError: false });
  assert.equal(w.engine, 'codex');
  assert.equal(w.toolCalls, 101);
  assert.deepEqual(runs.map((r) => [r.model, r.session]), [['from-connection', undefined], ['from-connection', 's1']], 'continued once, in its session');
  assert.match(await run.messageWorkerTool({ worker_id: 'worker-1', message: 'and?' }), /report 3/);
  assert.equal(runs[2].session, 's1');
  assert.equal(run.meta.usage?.inputTokens, 30);
  assert.equal(run.meta.costUsd, 0);
  assert.equal(seen.filter((e) => e.event === 'auto_denied').length, 1);
  assert.ok(seen.some((e) => e.event === 'worker_progress' && e.data.status === 'halfway'));
  assert.match(run.gitLine(), /workers cannot commit/);
});

test('each agent runs the way of the connection it is on', () => {
  const make = (worker?: string, toolPolicy?: RunMeta['toolPolicy']) => new MissionRun({
    id: 'r', projectId: 'p', projectName: 'p', folder: '/p', mission: 'm', budgetUsd: 1, costUsd: 0, status: 'running',
    startedAt: 0, workers: [], toolPolicy,
  } as unknown as RunMeta, () => {}, () => {}, { director: {}, worker: worker ? { codex: { home: worker } } : {} }) as unknown as {
    codexFor(w: { engine?: 'codex' }, resume?: string, overrides?: Record<string, unknown>): { home: string } | undefined;
  };
  const run = make('/codex');
  const other = { codex: { home: '/other' } };
  assert.equal(run.codexFor({})?.home, '/codex');
  assert.equal(run.codexFor({ engine: 'codex' }, 's')?.home, '/codex', 'its own session goes on');
  assert.equal(run.codexFor({}, 's'), undefined, 'a Claude Code session stays with Claude Code');
  assert.equal(run.codexFor({}, undefined, { crewPresetId: 'c', toolPolicy: REVIEWER_TOOL_POLICY })?.home, '/codex', 'a reviewer on the workers\' connection');
  assert.equal(run.codexFor({}, undefined, { env: {} }), undefined, 'a retry or a reviewer that is on Claude');
  assert.equal(run.codexFor({}, undefined, { env: other })?.home, '/other', 'one on another Codex');
  assert.equal(make().codexFor({}, undefined, { env: other })?.home, '/other', 'also when the workers are on Claude');
  assert.equal(run.codexFor({}, undefined, { toolPolicy: { Bash: 'deny' } }), undefined, 'a role without a shell that may edit');
  assert.equal(make('/codex', { Bash: 'deny' }).codexFor({}, undefined, { toolPolicy: REVIEWER_TOOL_POLICY }), undefined, 'a project without Bash');
  assert.equal(make('/codex', { Bash: 'ask' }).codexFor({}, undefined, { toolPolicy: REVIEWER_TOOL_POLICY }), undefined, 'a reviewer where Bash is asked about');
  assert.equal(make('/codex', { Bash: 'ask' }).codexFor({})?.home, '/codex', 'a worker there is asked about');
  assert.equal(make().codexFor({}), undefined, 'no Codex connection, or the trial is off');
});

/** A run whose Codex is `script`, with what it was asked to run. */
async function scripted(script: (o: YokeRunOptions) => AsyncIterable<YokeEvent>, meta: Partial<RunMeta> = {}) {
  const runs: YokeRunOptions[] = [];
  const seen: { event: string; data: any }[] = [];
  const codex = { home: '/codex', model: 'gpt', load: async () => ({ runner: () => ({ run: (o: YokeRunOptions) => { runs.push(o); return script(o); } }) }) };
  const run = new MissionRun({
    id: 'r', projectId: 'p', projectName: 'p', folder: await folder(), mission: 'm', budgetUsd: 1, costUsd: 0, status: 'running', startedAt: 0, workers: [], ...meta,
  } as unknown as RunMeta, (event, data) => seen.push({ event, data }), () => {}, { director: {}, worker: { codex } }) as unknown as {
    launchWorker(id: string, prompt: string, resume?: string, overrides?: Record<string, unknown>): { promise: Promise<{ report: string; isError: boolean }>; engine?: string };
    meta: RunMeta;
  };
  return { run, runs, seen };
}

test('Codex is priced and held to the budget while it works, a reviewer at its own rates', async () => {
  const spend = async function* (o: YokeRunOptions): AsyncGenerator<YokeEvent> {
    yield { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 40, outputTokens: 1 } };
    for (let i = 2; i < 50 && !o.signal.aborted; i++) {
      yield { type: 'usage', usage: { inputTokens: 100 * i, cacheReadTokens: 40, outputTokens: i } };
      await new Promise((r) => setTimeout(r, 1));
    }
    yield { type: 'done', status: o.signal.aborted ? 'stopped' : 'success' };
  };
  const { run, seen } = await scripted(spend, { costBasis: 'priced' });
  const inner = run as unknown as { prices: object; roleBasis: object; agentEnv: { crew?: object; worker: object } };
  inner.prices = { worker: { input: 0.001, output: 0 } };
  assert.equal((await run.launchWorker('worker-1', 'x').promise).isError, true);
  assert.ok(run.meta.costUsd >= 1.25 && run.meta.costUsd < 1.6, `stopped soon after 125%: ${run.meta.costUsd}`);
  assert.equal(run.meta.workers[0].costUsd, run.meta.costUsd);
  assert.equal(run.meta.usage?.cacheReadTokens, 40);
  assert.ok(!JSON.stringify(seen.filter((e) => e.event === 'message')).includes('"used"'), 'not logged');

  const review = await scripted(events({ type: 'done', status: 'success', usage: { inputTokens: 10 } }), { costBasis: 'priced' });
  Object.assign(review.run, { prices: { worker: { input: 9, output: 9 } }, roleBasis: { crew: { c: { basis: 'priced', native: false, price: { input: 0.01, output: 0 } } } } });
  await review.run.launchWorker('worker-1', 'x', undefined, { ownProvider: true, crewPresetId: 'c' }).promise;
  assert.ok(Math.abs(review.run.meta.costUsd - 0.1) < 1e-9, 'not at the workers\' rates');
});

test('a reviewer on Codex reads with its shell and is given no way to write', async () => {
  const answers: Record<string, string> = {};
  const { run, runs, seen } = await scripted(async function* (o) {
    const ask = async (tool: string, input: Record<string, unknown>) =>
      (await o.gate({ id: tool, source: 'agent', tool, input }, { signal: o.signal })).decision;
    answers.read = await ask('Bash', { command: 'git log', cwd: o.cwd });
    answers.patch = await ask('apply_patch', { command: '*** Begin Patch\n*** Add File: a\n+x\n*** End Patch', cwd: o.cwd });
    yield { type: 'text', text: 'VERDICT: PASS' };
    yield { type: 'done', status: 'success' };
  }, { browserTools: true, workerModel: 'gpt-x', crew: [{ id: 'c', name: 'C', kind: 'reviewer', brief: '', requiredForDone: true, model: 'opus' }] });
  const w = run.launchWorker('worker-1', 'review', undefined, { toolPolicy: REVIEWER_TOOL_POLICY, noBrowser: true, crewPresetId: 'c', model: 'opus' });
  assert.deepEqual(await w.promise, { report: 'VERDICT: PASS', isError: false });
  assert.equal(w.engine, 'codex');
  assert.deepEqual(answers, { read: 'allow', patch: 'deny' });
  assert.equal(runs[0].readOnly, true);
  assert.equal(runs[0].sandbox, undefined);
  assert.equal(runs[0].mcpServers, undefined);
  assert.equal(runs[0].model, 'gpt', 'a Claude alias means the connection\'s own model');
  assert.equal(seen.find((e) => e.event === 'worker_started')?.data.model, 'gpt', 'and that is the one shown');
  assert.match(runs[0].systemPrompt ?? '', /YOU ONLY READ/);
  assert.doesNotMatch(runs[0].systemPrompt ?? '', /YOUR SANDBOX/);
  assert.deepEqual(await readdir(run.meta.folder), [], 'nothing is made in the project for it');
});

test('a reviewer that is continued past the cap still only reads', async () => {
  let n = 0;
  const { run, runs } = await scripted(async function* () {
    yield { type: 'session', id: 's' };
    if (n++ === 0) yield { type: 'done', status: 'limit', limitedBy: 'maxToolCalls', error: 'cap' };
    else yield { type: 'done', status: 'success' };
  });
  await run.launchWorker('worker-1', 'review', undefined, { toolPolicy: REVIEWER_TOOL_POLICY, noBrowser: true }).promise;
  assert.deepEqual(runs.map((r) => [r.session, r.readOnly]), [[undefined, true], ['s', true]]);
});

test('a retry on the director\'s connection stays there after a restart', async () => {
  const homes: string[] = [];
  const codex = (home: string, model: string) => ({ codex: { home, model, load: async () => ({ runner: (_: 'codex', { env }: { env: Record<string, string | undefined> }) => ({
    run: async function* (o: YokeRunOptions): AsyncGenerator<YokeEvent> { homes.push(`${env.CODEX_HOME} ${o.model} ${o.readOnly ?? false}`); yield { type: 'session', id: 's' }; yield { type: 'done', status: 'success' }; },
  }) }) } });
  const start = async (workers: unknown[]) => new MissionRun({
    id: 'r', projectId: 'p', projectName: 'p', folder: await folder(), mission: 'm', budgetUsd: 1, costUsd: 0, status: 'running', startedAt: 0, workers,
    crew: [{ id: 'c', name: 'C', kind: 'reviewer', brief: '', requiredForDone: true, toolPolicy: 'read-only' }],
  } as unknown as RunMeta, () => {}, () => {}, { director: codex('/director', 'd'), worker: codex('/worker', 'w') }) as unknown as {
    launchWorker(id: string, prompt: string, resume?: string, overrides?: Record<string, unknown>): { promise: Promise<unknown> };
    messageWorkerTool(a: { worker_id: string; message: string }): Promise<string>;
    agentEnv: { director: object }; meta: RunMeta;
  };
  const first = await start([]);
  await first.launchWorker('worker-1', 'x', undefined, { env: first.agentEnv.director, priceRole: 'director', crewPresetId: 'c', toolPolicy: REVIEWER_TOOL_POLICY }).promise;
  const saved = JSON.parse(JSON.stringify(first.meta.workers));
  assert.ok(!JSON.stringify(saved).includes('/director'), 'no route is saved');
  await (await start(saved)).messageWorkerTool({ worker_id: 'worker-1', message: 'and?' });
  assert.deepEqual(homes, ['/director d true', '/director d true']);
});

test('a worker has the browser when the mission does, under the mission\'s rules', async () => {
  const answers: string[] = [];
  const script = async function* (o: YokeRunOptions): AsyncGenerator<YokeEvent> {
    for (const tool of ['browser_click', 'browser_run_code_unsafe']) {
      answers.push((await o.gate({ id: tool, source: 'agent', tool: `mcp__playwright__${tool}`, input: {} }, { signal: o.signal })).decision);
    }
    yield { type: 'done', status: 'success' };
  };
  const on = await scripted(script, { browserTools: true });
  await on.run.launchWorker('worker-1', 'look').promise;
  assert.equal(on.runs[0].mcpServers?.playwright.command, process.execPath);
  assert.deepEqual(answers, ['allow', 'deny']);
  const off = await scripted(events({ type: 'done', status: 'success' }));
  await off.run.launchWorker('worker-1', 'look').promise;
  assert.equal(off.runs[0].mcpServers, undefined);
});

test('an open call keeps a worker alive, but not for ever, and is not logged', async () => {
  const silent = (seconds: number) => async function* (o: YokeRunOptions): AsyncGenerator<YokeEvent> {
    yield { type: 'tool_call', id: 'a', name: 'Bash', input: { command: 'npm test' } };
    for (let i = 0; i < 15 && !o.signal.aborted; i++) {
      await new Promise((r) => setTimeout(r, 20));
      yield { type: 'tool_open', id: 'a', seconds };
    }
    yield { type: 'done', status: o.signal.aborted ? 'stopped' : 'success' };
  };
  const alive = await scripted(silent(30), { workerSilenceMs: 100 });
  assert.equal((await alive.run.launchWorker('worker-1', 'x').promise).isError, false);
  assert.ok(!JSON.stringify(alive.seen).includes('call_open'));
  const stuck = await scripted(silent(30 * 60), { workerSilenceMs: 60_000 });
  // An agent on an env of its own is not offered a retry, so nobody is asked here.
  const w = stuck.run.launchWorker('worker-1', 'x', undefined, { env: (stuck.run as unknown as { agentEnv: { worker: object } }).agentEnv.worker });
  assert.match((await w.promise).report, /STALLED[\s\S]*30 minute/);
});

test('a Codex session is not handed to Claude Code when the trial is off again', async () => {
  const run = new MissionRun({
    id: 'r', projectId: 'p', projectName: 'p', folder: '/p', mission: 'm', budgetUsd: 1, costUsd: 0, status: 'running', startedAt: 0,
    workers: [{ id: 'worker-1', status: 'done', costUsd: 0, task: 't', sessionId: 's', engine: 'codex' }],
  } as unknown as RunMeta, () => {}, () => {}, { director: {}, worker: {} }) as unknown as {
    runWorker(id: string, prompt: string, resume?: string): Promise<{ report: string; isError: boolean }>;
  };
  const out = await run.runWorker('worker-1', 'go on', 's');
  assert.equal(out.isError, true);
  assert.match(out.report, /cannot be continued/);
});
