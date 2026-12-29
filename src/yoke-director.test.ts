/**
 * The director as Codex, with yoke scripted: messages during a run and what
 * becomes of the ones nobody read, waits that a message ends, the caps, and
 * which conversation a resume may continue.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MessageStream } from './message-stream.js';
import { MissionRun } from './orchestrator.js';
import type { RunMeta } from './types.js';
import type { YokeEvent, YokeRunOptions } from './yoke-worker.js';

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const done = (more: Partial<Extract<YokeEvent, { type: 'done' }>> = {}): YokeEvent => ({ type: 'done', status: 'success', ...more });

/** One run of the scripted Codex: what it was started with, what was sent into it, and the hand on its events. */
class Script {
  sent: string[] = [];
  open = true;
  private queue: YokeEvent[] = [];
  private wake = () => {};
  constructor(readonly options: YokeRunOptions) {
    options.signal.addEventListener('abort', () => this.say(done({ status: 'stopped' })));
  }
  say(...events: YokeEvent[]) {
    this.queue.push(...events);
    if (events.some((e) => e.type === 'done')) this.open = false;
    this.wake();
  }
  send(text: string) { return this.open ? `m${this.sent.push(text) - 1}` : undefined; }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      const e = this.queue.shift();
      if (!e) { await new Promise<void>((r) => { this.wake = r; }); continue; }
      yield e;
      if (e.type === 'done') return;
    }
  }
}

async function mission(more: Partial<RunMeta> = {}, resume?: { sessionId?: string }, price?: { input: number; output: number }) {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foreman-director-')));
  const runs: Script[] = [];
  const events: { event: string; data: any }[] = [];
  const meta = {
    id: 'r', folder, mission: 'M', title: 't', status: 'running', budgetUsd: 1, costUsd: 0, createdAt: Date.now(), workers: [],
    directorModel: 'gpt', costBasis: price ? 'priced' : 'unpriced', ...more,
  } as unknown as RunMeta;
  const codex = { home: '/codex', load: async () => ({ runner: () => ({ run: (o: YokeRunOptions) => { const s = new Script(o); runs.push(s); return s; } }) }) };
  const run = new MissionRun(meta, (event, data) => events.push({ event, data }), () => {}, { director: { codex }, worker: {} } as never, price ? { director: price } : {});
  const over = run.start(resume);
  const nth = async (n: number) => { for (let i = 0; i < 400 && !runs[n]; i++) await tick(); assert.ok(runs[n], `run ${n} started`); await tick(); return runs[n]; };
  return { run, meta, events, runs, over, nth };
}
const tools = (s: Script) => (name: string, input = {}) => s.options.tools.find((t) => t.name === name)!.run(input);

test('a mission is one conversation of Codex, with the director\'s tools and no result left open', async () => {
  const { meta, over, nth, runs, events } = await mission();
  const s = await nth(0);
  assert.match(s.options.prompt, /MISSION: M/);
  assert.match(s.options.systemPrompt ?? '', /FOREMAN DIRECTOR[\s\S]*YOUR SANDBOX/);
  assert.deepEqual(s.options.tools.map((t) => t.name),
    ['spawn_worker', 'request_review', 'check_workers', 'wait_for_worker', 'message_worker', 'ask_human', 'expose_service', 'remember']);
  s.say({ type: 'session', id: 's' }, { type: 'text', text: 'all done' }, done({ usage: { inputTokens: 10, outputTokens: 2 } }));
  await over;
  assert.equal(runs.length, 1);
  assert.equal(meta.status, 'done');
  assert.equal(meta.directorSessionId, 's');
  assert.equal(meta.directorEngine, 'codex');
  assert.equal(meta.directorTotal, undefined);
  assert.deepEqual([meta.usage?.inputTokens, meta.usage?.outputTokens], [10, 2]);
  assert.equal(events.at(-1)?.event, 'run_finished');
});

test('a note goes into the run at once, and is kept with the run', async () => {
  const { run, meta, over, nth, runs } = await mission();
  const s = await nth(0);
  s.say({ type: 'session', id: 's' }, { type: 'text', text: 'working' });
  assert.equal(run.steer('use blue'), true);
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0], /OPERATOR STEER[\s\S]*use blue/);
  assert.deepEqual(meta.notes, ['use blue']);
  s.say({ type: 'message_seen', id: 'm0' });
  s.say(done());
  await over;
  assert.equal(runs.length, 1);
});

test('a note nobody read is given again, once, in the same conversation', async () => {
  const { run, meta, over, nth, runs } = await mission();
  const s = await nth(0);
  s.say({ type: 'session', id: 's' }, { type: 'text', text: 'last words' });
  run.steer('use blue');
  s.say(done({ usage: { inputTokens: 10 }, unseen: [{ id: 'm0', inSession: true }] }));
  const second = await nth(1);
  assert.equal(second.options.session, 's');
  assert.match(second.options.prompt, /Given again[\s\S]*use blue/);
  // This run ends before a word: the note was its prompt, and is not tried a third time.
  second.say({ type: 'session', id: 's' }, done({ status: 'error', error: 'lost', usage: { inputTokens: 5 } }));
  await over;
  assert.equal(runs.length, 2);
  assert.equal(meta.status, 'error');
  assert.equal(meta.usage?.inputTokens, 15, 'each run counts from zero, the director does not');
});

test('a note that comes as the run ends starts the next one', async () => {
  const { run, meta, over, nth } = await mission();
  const s = await nth(0);
  s.say({ type: 'session', id: 's' }, { type: 'text', text: 'x' });
  await tick();
  s.open = false;
  run.steer('one more');
  assert.equal(s.sent.length, 0);
  s.say(done());
  const second = await nth(1);
  assert.match(second.options.prompt, /one more/);
  second.say({ type: 'session', id: 's' }, { type: 'text', text: 'ok' }, done());
  await over;
  assert.equal(meta.status, 'done');
});

test('a resume repeats what the human said, above the mission as it was first given', async () => {
  const { run, meta, over, nth, runs } = await mission();
  const s = await nth(0);
  s.say({ type: 'session', id: 's' }, { type: 'text', text: 'x' });
  await tick();
  run.steer('use blue');
  await run.interrupt();
  await over;
  assert.equal(runs.length, 1);
  assert.equal(meta.status, 'interrupted');

  const again = await mission({ ...meta, status: 'running' }, { sessionId: 's' });
  const r = await again.nth(0);
  assert.equal(r.options.session, 's');
  assert.match(r.options.prompt, /^MISSION: M\n[\s\S]*the later one holds[\s\S]*- use blue[\s\S]*being resumed/);
  r.say({ type: 'session', id: 's' }, { type: 'text', text: 'ok' }, done());
  await again.over;
});

test('waiting for a worker ends when a note arrives, and does not start over one that is on its way', async () => {
  const { run, over, nth } = await mission();
  const s = await nth(0);
  s.say({ type: 'session', id: 's' }, { type: 'text', text: 'x' });
  await tick();
  const inner = run as unknown as { workers: Map<string, unknown> };
  inner.workers.set('worker-1', { id: 'worker-1', status: 'running', costUsd: 0, done: new Promise(() => {}) });
  const waiting = tools(s)('wait_for_worker', { timeoutSeconds: 60 });
  await tick();
  run.steer('look here');
  assert.match(String((await waiting as { text: string }).text), /message for you has arrived/);
  assert.match(String((await tools(s)('wait_for_worker', { timeoutSeconds: 60 }) as { text: string }).text), /message for you/, 'not read yet');
  for (let i = 0; i < 2; i++) await tools(s)('wait_for_worker', { timeoutSeconds: 60 });
  assert.match(String((await tools(s)('wait_for_worker', { timeoutSeconds: 0 }) as { text: string }).text), /Still running after 0s/, 'not for ever');
  s.say({ type: 'message_seen', id: 'm0' });
  await tick();
  assert.match(String((await tools(s)('wait_for_worker', { timeoutSeconds: 0 }) as { text: string }).text), /Still running after 0s/);
  inner.workers.clear();
  s.say(done());
  await over;
});

test('the budget warns during the run, and stops it at 125%', async () => {
  const { meta, over, nth, runs } = await mission({ budgetWarnAt: 80 } as never, undefined, { input: 1e-3, output: 0 });
  const s = await nth(0);
  s.say({ type: 'session', id: 's' }, { type: 'text', text: 'x' }, { type: 'usage', usage: { inputTokens: 850 } });
  await tick();
  assert.match(s.sent[0], /BUDGET — automated notice/);
  s.say({ type: 'usage', usage: { inputTokens: 1010 } });
  await tick();
  assert.match(s.sent[1], /BUDGET ENFORCEMENT/);
  s.say({ type: 'usage', usage: { inputTokens: 1300 } });
  await over;
  assert.equal(runs.length, 1);
  assert.equal(meta.status, 'interrupted');
  assert.ok(Math.abs(meta.costUsd - 1.3) < 1e-9, String(meta.costUsd));
});

test('past the time cap the last turn is announced during the run, which then ends for good', async () => {
  const { run, meta, over, nth, runs } = await mission({ maxSeconds: 0 } as never);
  const s = await nth(0);
  s.say({ type: 'session', id: 's' }, { type: 'text', text: 'x' });
  await tick();
  (run as unknown as { enforceCapsFromOutside(): void }).enforceCapsFromOutside();
  assert.match(s.sent[0], /TIME CAP REACHED[\s\S]*LAST turn/);
  s.say({ type: 'message_seen', id: 'm0' }, done());
  await over;
  assert.equal(runs.length, 1);
  assert.equal(meta.stopReason, 'time');
  assert.equal(meta.status, 'interrupted');
});

test('an order for the last turn that came as the run ended still gets its turn, and only one', async () => {
  const { run, meta, over, nth, runs } = await mission({ maxSeconds: 0 } as never);
  const s = await nth(0);
  s.say({ type: 'session', id: 's' }, { type: 'text', text: 'x' });
  await tick();
  s.open = false;
  (run as unknown as { enforceCapsFromOutside(): void }).enforceCapsFromOutside();
  assert.equal(s.sent.length, 0);
  s.say(done());
  const last = await nth(1);
  assert.match(last.options.prompt, /LAST turn/);
  last.say({ type: 'session', id: 's' }, { type: 'text', text: 'y' }, done());
  await over;
  assert.equal(runs.length, 2);
  assert.equal(meta.status, 'interrupted');
});

test('a run that fails before a word does not leave the next one without the mission', async () => {
  const { run, over, nth } = await mission();
  const s = await nth(0);
  run.steer('use blue');
  s.say(done({ status: 'error', error: 'no start', unseen: [{ id: 'm0', inSession: false }] }));
  const second = await nth(1);
  assert.match(second.options.prompt, /MISSION: M[\s\S]*use blue/);
  second.say({ type: 'session', id: 's' }, { type: 'text', text: 'ok' }, done());
  await over;
});

test('the same words sent twice are two messages', () => {
  const input = new MessageStream();
  input.follow();
  input.push('a'); input.push('a');
  input.settle('a');
  assert.equal(input.hasUnread, true);
  input.settle('a');
  assert.equal(input.hasUnread, false);
});

test('a conversation of Claude Code is not handed to Codex: a new one starts, and says so', async () => {
  const { meta, over, nth, events } = await mission({ directorSessionId: 'claude-1' } as never, { sessionId: 'claude-1' });
  const s = await nth(0);
  assert.equal(s.options.session, undefined);
  assert.match(s.options.prompt, /NEW session with no memory/);
  assert.ok(events.some((e) => e.event === 'run_note' && /cannot continue its earlier conversation/.test(e.data.text)));
  s.say({ type: 'session', id: 'codex-1' }, { type: 'text', text: 'x' }, done());
  await over;
  assert.equal(meta.directorSessionId, 'codex-1');
});

test('the account\'s limit pauses the run; it is not a failure', async () => {
  const { meta, over, nth, events } = await mission();
  const s = await nth(0);
  s.say({ type: 'session', id: 's' }, { type: 'text', text: 'x' }, done({ status: 'limit', limitedBy: 'agent', error: 'usage limit' }));
  await over;
  assert.equal(meta.status, 'interrupted');
  assert.match(events.find((e) => e.event === 'usage_limit')?.data.text, /Codex account/);
});

test('in a project that denies Bash a Codex director is not started, and the run says why', async () => {
  const events: { event: string; data: any }[] = [];
  const meta = { id: 'r', folder: await mkdtemp(path.join(os.tmpdir(), 'foreman-deny-')), mission: 'm', budgetUsd: 1, costUsd: 0, workers: [], toolPolicy: { Bash: 'deny' } } as never;
  const run = new MissionRun(meta, (event, data) => events.push({ event, data }), () => {}, { director: { codex: { home: '/codex', load: async () => { throw new Error('not started'); } } }, worker: {} } as never);
  await run.start();
  assert.equal(run.meta.status, 'error');
  assert.match(events.find((e) => e.event === 'run_error')?.data.error, /director cannot run on Codex.*denies shell/);
});

test('for Claude Code a pushed message is handed over at once, and the end comes after what is queued', async () => {
  const input = new MessageStream();
  const it = input[Symbol.asyncIterator]();
  const first = it.next();
  input.push('a');
  assert.equal(input.pending, 0);
  assert.equal(input.hasUnread, false, 'Claude Code does not say what was read');
  assert.equal((await first).value.message.content[0].text, 'a');
  input.push('b');
  assert.equal(input.pending, 1);
  input.close();
  assert.equal(input.push('c'), false);
  assert.equal((await it.next()).value.message.content[0].text, 'b');
  assert.equal((await it.next()).done, true);
});
