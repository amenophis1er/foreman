/**
 * The planners and the mission titles on Codex itself, with yoke scripted:
 * what they are started with, what they may do, and what comes of it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { answerChatQuestion, pendingChatQuestion, runPlanningTurn } from './planner.js';
import { runFleetTurn, type FleetHost } from './fleet-planner.js';
import { generateRunTitle } from './title.js';
import type { AgentEnv } from './provider.js';
import type { YokeEvent, YokeRunOptions } from './yoke-worker.js';

function scripted(script: (o: YokeRunOptions) => AsyncIterable<YokeEvent>) {
  const runs: YokeRunOptions[] = [];
  const agentEnv: AgentEnv = {
    env: {},
    codex: { home: '/codex', model: 'gpt', load: async () => ({ runner: () => ({ run: (o) => { runs.push(o); return script(o); } }) }) },
  };
  return { runs, agentEnv };
}
const folder = async () => realpath(await mkdtemp(path.join(os.tmpdir(), 'foreman-desk-')));
const signal = new AbortController().signal;
const call = (tool: string, input: Record<string, unknown> = {}, source: 'app' | 'agent' = 'agent') => ({ id: 'c', source, tool, input });
const done: YokeEvent = { type: 'done', status: 'success' };

test('a planner on Codex reads, asks, waits for the answer and proposes', async () => {
  const dir = await folder();
  await writeFile(path.join(dir, 'CLAUDE.md'), 'USE TABS');
  const said: unknown[] = [];
  const answers: unknown[] = [];
  const { runs, agentEnv } = scripted(async function* (o) {
    yield { type: 'session', id: 's2' };
    for (const c of [call('Bash', { command: 'cat x' }), call('Bash', { command: 'cat x', outsideSandbox: true }), call('webrun'), call('apply_patch'), call('ask_user', {}, 'app')]) {
      answers.push((await o.gate(c, { signal })).decision);
    }
    const tools = Object.fromEntries(o.tools.map((t) => [t.name, t]));
    said.push(await tools.ask_user.run({ questions: [{ question: 'Which?', options: ['A', 'B'] }] }));
    said.push(await tools.propose_mission.run({ mission: 'no criteria' }));
    yield { type: 'tool_call', id: 't', name: 'propose_mission', input: {} };
    yield { type: 'tool_open', id: 't', seconds: 30 };
    await tools.propose_mission.run({ mission: 'Build it', done_when: ['a screenshot is saved'], budget_usd: 2 });
    yield { type: 'text', text: 'Proposed.' };
    yield { type: 'done', status: 'success', usage: { inputTokens: 7 } };
  });
  const events: Array<{ event: string; data: any }> = [];
  const result = await runPlanningTurn({
    projectId: 'p', folder: dir, text: 'hello', sessionId: 's1', model: 'sonnet', agentEnv,
    emit: (event, data) => {
      events.push({ event, data });
      if (event === 'chat_question') setImmediate(() => answerChatQuestion('p', (data as { id: string }).id, { 'Which?': 'B' }));
    },
  });
  assert.deepEqual(answers, ['allow', 'deny', 'deny', 'deny', 'allow']);
  assert.match((said[0] as { text: string }).text, /B/);
  assert.equal((said[1] as { isError?: boolean }).isError, true, 'an input without its criteria is told to the model, not proposed');
  assert.equal(result.error, undefined);
  assert.equal((result.usage as { input_tokens: number }).input_tokens, 7, 'for pricing the turn');
  assert.equal(result.sessionId, 's2');
  assert.equal(result.proposal?.mission, 'Build it');
  assert.equal(result.proposal?.browser, true);
  assert.equal(pendingChatQuestion('p'), null);
  const [o] = runs;
  assert.equal(o.readOnly, true);
  assert.equal(o.sandbox, undefined);
  assert.equal(o.session, 's1');
  assert.equal(o.model, 'gpt', 'a Claude alias is not sent to Codex');
  assert.match(o.systemPrompt ?? '', /FOREMAN PLANNER[\s\S]*HOW YOU READ[\s\S]*USE TABS/);
  const shown = events.filter((e) => e.event === 'message').map((e) => e.data.msg);
  assert.ok(shown.some((m) => m.message?.content?.[0]?.name === 'mcp__foreman__propose_mission'));
  assert.ok(!shown.some((m) => m.type === 'call_open'), 'a sign of life is not a message of the chat');
});

test('a planner on Codex that fails says why, without advice meant for a director; a stopped one is not a failure', async () => {
  const failing = scripted(async function* () { yield { type: 'text', text: 'LONG REPLY' }; yield { type: 'done', status: 'limit', limitedBy: 'agent', error: 'try again at 5pm' }; });
  const turn = { projectId: 'p', folder: await folder(), text: 'x', emit: () => {} };
  const failed = await runPlanningTurn({ ...turn, agentEnv: failing.agentEnv });
  assert.match(failed.error ?? '', /CODEX ACCOUNT LIMIT: try again at 5pm/);
  assert.doesNotMatch(failed.error ?? '', /worker|LONG REPLY/);

  const abort = new AbortController();
  const stopped = scripted(async function* (o) {
    setImmediate(() => abort.abort());
    await new Promise((r) => o.signal.addEventListener('abort', r));
    yield { type: 'done', status: 'stopped' };
  });
  const r = await runPlanningTurn({ ...turn, agentEnv: stopped.agentEnv, abort });
  assert.equal(r.stopped, true);
  assert.equal(r.error, undefined);
});

test('the fleet planner on Codex has its own tools and nothing else', async () => {
  const decisions: string[] = [];
  let listed: unknown;
  const { runs, agentEnv } = scripted(async function* (o) {
    yield { type: 'session', id: 'f' };
    for (const c of [call('Bash', { command: 'ls' }), call('view_image'), call('update_plan'), call('list_projects', {}, 'app')]) decisions.push((await o.gate(c, { signal })).decision);
    listed = await o.tools.find((t) => t.name === 'list_projects')!.run({});
    yield { type: 'tool_call', id: 't', name: 'list_projects', input: {} };
    yield { type: 'text', text: 'All quiet.' };
    yield done;
  });
  const messages: any[] = [];
  const result = await runFleetTurn({
    text: 'status?', cwd: await folder(), via: 'http', news: [], agentEnv,
    host: { listProjects: async () => [] } as unknown as FleetHost,
    emit: (_event: string, data: unknown) => { messages.push((data as { msg: unknown }).msg); },
  } as Parameters<typeof runFleetTurn>[0]);
  assert.deepEqual(decisions, ['deny', 'deny', 'deny', 'allow']);
  assert.ok((listed as { text: string }).text);
  assert.equal(result.said, 'All quiet.');
  assert.ok(messages.some((m) => m.message?.content?.[0]?.name === 'mcp__fleet__list_projects'));
  assert.doesNotMatch(runs[0].systemPrompt ?? '', /PROJECT INSTRUCTIONS/);
});

test('a title on Codex is one answer with every tool refused, and its failure is no title', async () => {
  let decision = '';
  const ok = scripted(async function* (o) {
    decision = (await o.gate(call('Bash', { command: 'ls' }), { signal })).decision;
    yield { type: 'text', text: 'Let me think.' };
    yield { type: 'text', text: '"Fix the Counter".' };
    yield { type: 'done', status: 'success', usage: { outputTokens: 7 } };
  });
  const named = await generateRunTitle('Fix it', ok.agentEnv);
  assert.equal(named?.title, 'Fix the Counter');
  assert.equal((named?.usage as { output_tokens: number }).output_tokens, 7);
  assert.equal(decision, 'deny');
  assert.deepEqual(ok.runs[0].tools, []);
  assert.equal(ok.runs[0].model, 'gpt');
  const bad = scripted(async function* () { yield { type: 'text', text: 'half' }; yield { type: 'done', status: 'error', error: 'x' }; });
  assert.equal(await generateRunTitle('Fix it', bad.agentEnv), null);
});
