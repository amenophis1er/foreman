import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_REPEAT_LIMIT, DIRECTOR_CHARTER, MissionRun, RECENT_LINES, WORKER_CHARTER, WORK_DIR, accumulateUsage,
  activityHint, ensureIgnoreLines, loopingWorkerReport,
  stalledWorkerReport, workerStatusBlock,
  watchRepeats, watchSilence, REPEAT_EXEMPT, observeToolUse,
  DEFAULT_ASK_TIMEOUT_MS, armAskTimeout, unattendedAnswer, unattendedDenyMessage,
  tokenCapLabel, stopReasonOf, budgetWarnDue, doneAtCap, renderDeckDiff,
} from './orchestrator.js';
import { sessionUsage } from './session-count.js';
import { makePolicy, type PendingPermission } from './policy.js';
import { REVIEWER_TOOL_POLICY, reviewBlockers, type CrewPreset } from './crew.js';
import { captureBaseline } from './deck.js';
import { changeFingerprint } from './gitwork.js';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import type { AgentEnv } from './provider.js';
import type { ModelPrice } from './prices.js';
import type { RunMeta, ToolPolicy } from './types.js';

function meta(over: Partial<RunMeta> = {}): RunMeta {
  return {
    id: 'run-1', folder: '/tmp/x', mission: 'test', budgetUsd: 5,
    status: 'running', costUsd: 0, createdAt: Date.now(), workers: [],
    ...over,
  };
}

const noopAgentEnv = { director: {} as AgentEnv, worker: {} as AgentEnv };

// accumulateUsage is exported precisely so this needs no SDK, no query()
// mock, and no network — the shape it defends is the raw `usage` object off
// an SDK `result` message, which the tests below construct by hand.

test('accumulateUsage sums two result messages', () => {
  const first = accumulateUsage(
    { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 },
  );
  const second = accumulateUsage(first, {
    input_tokens: 200, output_tokens: 75, cache_read_input_tokens: 0, cache_creation_input_tokens: 20,
  });
  assert.deepEqual(second, {
    inputTokens: 300, outputTokens: 125, cacheReadTokens: 10, cacheWriteTokens: 25,
  });
});

test('accumulateUsage tolerates a missing usage object', () => {
  const start = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1 };
  assert.deepEqual(accumulateUsage(start, undefined), start);
  assert.deepEqual(accumulateUsage(start, null), start);
});

test('accumulateUsage tolerates a partial usage object without producing NaN', () => {
  const start = { inputTokens: 10, outputTokens: 10, cacheReadTokens: 10, cacheWriteTokens: 10 };
  // Only input_tokens present — the other three fields are absent, as a
  // provider that does not report cache usage at all would send it.
  const next = accumulateUsage(start, { input_tokens: 40 });
  assert.deepEqual(next, { inputTokens: 50, outputTokens: 10, cacheReadTokens: 10, cacheWriteTokens: 10 });
  for (const v of Object.values(next)) assert.ok(Number.isFinite(v), `${v} is not finite`);
});

test('accumulateUsage ignores non-numeric or NaN fields rather than throwing or poisoning the sum', () => {
  const start = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const next = accumulateUsage(start, {
    input_tokens: 'lots', output_tokens: NaN, cache_read_input_tokens: undefined, cache_creation_input_tokens: 5,
  });
  assert.deepEqual(next, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 5 });
});

// MissionRun's own addUsage/turns bookkeeping is private, reached here via
// bracket access — the SDK connection it would otherwise require (query(),
// a live director) is out of scope for what this covers: the accumulation
// into meta, not the mission loop around it.

test('MissionRun accumulates usage across two result messages into meta.usage', () => {
  const saved: RunMeta[] = [];
  const run = new MissionRun(meta(), () => {}, (m) => saved.push({ ...m }), noopAgentEnv);

  assert.deepEqual(run.meta.usage, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

  (run as unknown as { addUsage(raw: unknown): void }).addUsage({
    input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1,
  });
  (run as unknown as { addUsage(raw: unknown): void }).addUsage({
    input_tokens: 20, output_tokens: 8,
  });

  assert.deepEqual(run.meta.usage, { inputTokens: 30, outputTokens: 13, cacheReadTokens: 2, cacheWriteTokens: 1 });
  assert.ok(saved.length >= 2, 'saveMeta should be called on every accumulation');
});

test('MissionRun does not throw on a result message with no usage object at all', () => {
  const run = new MissionRun(meta(), () => {}, () => {}, noopAgentEnv);
  assert.doesNotThrow(() => (run as unknown as { addUsage(raw: unknown): void }).addUsage(undefined));
  assert.deepEqual(run.meta.usage, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
});

test('MissionRun persists director turns into meta.turns as it counts them', () => {
  const run = new MissionRun(meta(), () => {}, () => {}, noopAgentEnv) as unknown as {
    turns: number;
    addUsage(raw: unknown): void;
  };
  run.turns++;
  run.turns++;
  run.addUsage({ input_tokens: 1 });
  assert.equal((run as unknown as { meta: RunMeta }).meta.turns, 2);
});

test('MissionRun resumes usage and turns from persisted meta rather than resetting to zero', () => {
  const prior = meta({
    usage: { inputTokens: 100, outputTokens: 40, cacheReadTokens: 5, cacheWriteTokens: 5 },
    turns: 7,
  });
  const run = new MissionRun(prior, () => {}, () => {}, noopAgentEnv);
  assert.deepEqual(run.meta.usage, { inputTokens: 100, outputTokens: 40, cacheReadTokens: 5, cacheWriteTokens: 5 });
  assert.equal((run as unknown as { turns: number }).turns, 7);

  (run as unknown as { addUsage(raw: unknown): void }).addUsage({ input_tokens: 1, output_tokens: 1 });
  assert.deepEqual(run.meta.usage, { inputTokens: 101, outputTokens: 41, cacheReadTokens: 5, cacheWriteTokens: 5 });
});

test('cost event carries usage and metered alongside the dollar figure', () => {
  const events: Array<{ event: string; data: unknown }> = [];
  const run = new MissionRun(meta({ metered: false }), (event, data) => events.push({ event, data }), () => {}, noopAgentEnv);

  (run as unknown as { addCost(usd: number | undefined): void }).addCost(0.01);

  const cost = events.find((e) => e.event === 'cost');
  assert.ok(cost, 'a cost event should have been emitted');
  const data = cost!.data as { costUsd: number; budgetUsd: number; usage: unknown; metered: boolean };
  assert.equal(data.costUsd, 0.01);
  assert.equal(data.metered, false);
  assert.deepEqual(data.usage, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
});

// ---------------------------------------------------------------------------
// A director's exit is not proof its mission succeeded
// ---------------------------------------------------------------------------

/** Writes a mission doc into a temp folder and reads back the unmet criteria. */
async function unmetFor(doc: string | null): Promise<string[] | null> {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'foreman-donewhen-'));
  if (doc !== null) {
    await mkdir(path.join(folder, '.foreman'), { recursive: true });
    await writeFile(path.join(folder, '.foreman', 'MISSION.md'), doc);
  }
  const run = new MissionRun({ ...meta(), folder }, () => {}, () => {}, noopAgentEnv);
  try {
    return await (run as unknown as { unmetCriteria(): Promise<string[] | null> }).unmetCriteria();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test('unticked DONE WHEN criteria are reported', async () => {
  assert.deepEqual(await unmetFor([
    '# MISSION', '', '## DONE WHEN',
    '- [x] The site is built',
    '- [ ] Screenshots are saved',
    '- [ ] The console is clean',
    '', '## Plan',
    '- [ ] a plan step that is NOT a completion criterion',
  ].join('\n')), ['Screenshots are saved', 'The console is clean']);
});

test('a fully ticked doc reports nothing unmet', async () => {
  assert.deepEqual(await unmetFor([
    '## DONE WHEN', '- [x] one', '- [X] two (capital X counts)',
  ].join('\n')), []);
});

test('nothing to judge by returns null, not failure', async () => {
  // No doc at all, and a doc with no DONE WHEN section. Absence of evidence is
  // not evidence of failure — a director that never wrote a doc has already
  // failed more visibly than this check could report.
  assert.equal(await unmetFor(null), null);
  assert.equal(await unmetFor('# MISSION\n\nno criteria here'), null);
  assert.equal(await unmetFor('## DONE WHEN\n\nprose, no checkboxes'), null);
});

test('the plan section cannot mask an unfinished criterion', async () => {
  // The section ends at the next heading; Plan boxes describe the route, and a
  // route can legitimately change.
  assert.deepEqual(await unmetFor([
    '## DONE WHEN', '- [ ] the one that matters',
    '## Plan', '- [x] every plan step ticked',
  ].join('\n')), ['the one that matters']);
});

// ---------------------------------------------------------------------------
// Pricing a run from the endpoint's own rates
// ---------------------------------------------------------------------------

const RATES = { input: 0.000002, output: 0.00001 };

test('a role with published rates is billed from its own tokens', () => {
  const run = new MissionRun(meta({ costBasis: 'priced' }), () => {}, () => {}, noopAgentEnv,
    { director: RATES }) as unknown as { addUsage(raw: unknown, role?: string): void; meta: RunMeta };

  run.addUsage({ input_tokens: 1000, output_tokens: 500 });
  assert.ok(Math.abs(run.meta.costUsd - 0.007) < 1e-9, `got ${run.meta.costUsd}`);
});

test('each turn is billed for its own tokens, never for the running total', () => {
  // Charging the per-token rate against the accumulated figure would bill
  // every turn for every turn before it — a cost curve that looks like real
  // spend and is quadratic in the number of turns.
  const run = new MissionRun(meta({ costBasis: 'priced' }), () => {}, () => {}, noopAgentEnv,
    { director: RATES }) as unknown as { addUsage(raw: unknown, role?: string): void; meta: RunMeta };

  for (let i = 0; i < 3; i++) run.addUsage({ input_tokens: 1000 });
  assert.ok(Math.abs(run.meta.costUsd - 0.006) < 1e-9, `got ${run.meta.costUsd}`);
  assert.equal(run.meta.usage!.inputTokens, 3000);
});

test('the SDK figure is ignored for a role Foreman prices itself', () => {
  // The double-count trap. The SDK prices every response with Anthropic's
  // table, so on another server its number is fiction; adding it to a total
  // computed from the endpoint's own rates would corrupt the honest figure.
  const run = new MissionRun(meta({ costBasis: 'priced' }), () => {}, () => {}, noopAgentEnv,
    { director: RATES }) as unknown as {
      addUsage(raw: unknown, role?: string): void;
      addCost(usd: number | undefined, role?: string): void;
      meta: RunMeta;
    };

  run.addUsage({ input_tokens: 1000 });
  run.addCost(4.20);
  assert.ok(Math.abs(run.meta.costUsd - 0.002) < 1e-9, `SDK fiction leaked in: ${run.meta.costUsd}`);
});

test('a role with no published rates still uses the SDK figure', () => {
  // An Anthropic-native role: the SDK's number is the real one, and Foreman
  // must not stop trusting it just because the other half of the run is on
  // another server.
  const run = new MissionRun(meta({ costBasis: 'priced' }), () => {}, () => {}, noopAgentEnv,
    { worker: RATES }) as unknown as {
      addCost(usd: number | undefined, role?: string): void; meta: RunMeta;
    };

  run.addCost(0.5, 'director');
  assert.equal(run.meta.costUsd, 0.5);
});

test('a mixed run bills each role with its own rates', () => {
  const run = new MissionRun(meta({ costBasis: 'priced' }), () => {}, () => {}, noopAgentEnv, {
    director: { input: 0.00001, output: 0.00001 },
    worker: { input: 0.000001, output: 0.000001 },
  }) as unknown as { addUsage(raw: unknown, role?: string): void; meta: RunMeta };

  run.addUsage({ input_tokens: 1000 }, 'director');   // 0.01
  run.addUsage({ input_tokens: 1000 }, 'worker');     // 0.001
  assert.ok(Math.abs(run.meta.costUsd - 0.011) < 1e-9, `got ${run.meta.costUsd}`);
});

test('a priced run on another server still arms the budget cap', () => {
  // The point of pricing it: a real figure is a figure the cap may act on.
  const events: Array<{ event: string; data: any }> = [];
  const run = new MissionRun(
    meta({ costBasis: 'priced', budgetUsd: 0.01 }), (event, data) => events.push({ event, data }),
    () => {}, noopAgentEnv, { director: RATES },
  ) as unknown as { addUsage(raw: unknown, role?: string): void };

  run.addUsage({ output_tokens: 2000 }); // 0.02 — past 125% of a $0.01 cap
  assert.ok(events.some((e) => e.event === 'budget_alert' && e.data.level === 'exceeded'),
    'a real overrun on real rates must still stop the run');
});

// ---------------------------------------------------------------------------
// A worker that goes quiet must not hold the mission open
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('silence past the threshold fires exactly once', async () => {
  let fired = 0;
  let quietFor = 0;
  const w = watchSilence(60, (q) => { fired++; quietFor = q; });
  await sleep(250);
  w.stop();
  assert.equal(fired, 1, 'a stall is reported once, not once per poll');
  assert.ok(quietFor >= 60, `should report how long it was quiet, got ${quietFor}`);
});

test('any sign of life resets the clock', async () => {
  // The property that decides whether a slow-but-working worker survives: a
  // worker emits a message for every tool call, so activity must postpone the
  // verdict indefinitely.
  let fired = 0;
  const w = watchSilence(120, () => fired++);
  for (let i = 0; i < 6; i++) { await sleep(40); w.touch(); }
  assert.equal(fired, 0, 'a working worker must never be killed');
  w.stop();
});

test('a stopped watchdog never fires afterwards', async () => {
  // It is stopped in a finally block, so this is the difference between a
  // clean finish and a spurious "stalled" on a worker that already returned.
  let fired = 0;
  const w = watchSilence(50, () => fired++);
  w.stop();
  await sleep(200);
  assert.equal(fired, 0);
});

test('touching after a stall cannot revive the verdict', async () => {
  // The worker has already been interrupted by then; letting a late message
  // clear the flag would leave the run reporting success for a worker that
  // was killed.
  let fired = 0;
  const w = watchSilence(50, () => fired++);
  await sleep(200);
  w.touch();
  await sleep(150);
  assert.equal(fired, 1);
  w.stop();
});

test('the stall report steers the director away from repeating it', () => {
  const r = stalledWorkerReport('worker-2', 8 * 60_000);
  assert.match(r, /STALLED/);
  assert.match(r, /8 minute/);
  // The one response guaranteed to waste the same minutes again.
  assert.match(r, /Do NOT immediately respawn/);
  // And the escape hatch, so a run cannot spend itself entirely on silence.
  assert.match(r, /ask_human/);
  // It must not read as a task failure: that framing invites a retry.
  assert.match(r, /did not fail a task/);
});

test('partial output before the silence is handed back, not discarded', () => {
  const r = stalledWorkerReport('worker-1', 60_000, 'wrote index.html');
  assert.match(r, /Partial output/);
  assert.match(r, /wrote index\.html/);
  assert.doesNotMatch(stalledWorkerReport('worker-1', 60_000), /Partial output/);
});

// watchRepeats is the loop rule on its own, fed by hand: the tool_use blocks
// it sees in production come off SDK assistant messages, and none of what
// follows depends on the SDK to construct them.

test('watchRepeats fires once at exactly the limit of consecutive identical calls', () => {
  const hits: Array<{ toolName: string; count: number }> = [];
  const r = watchRepeats(3, (i) => hits.push({ toolName: i.toolName, count: i.count }));
  r.observe('Bash', { command: 'npm test' });
  r.observe('Bash', { command: 'npm test' });
  assert.equal(hits.length, 0); // two identical calls is a retry, not a loop
  r.observe('Bash', { command: 'npm test' });
  assert.deepEqual(hits, [{ toolName: 'Bash', count: 3 }]);
});

test('a different call between repeats breaks the streak', () => {
  let fired = 0;
  const r = watchRepeats(3, () => fired++);
  r.observe('Bash', { command: 'npm test' });
  r.observe('Bash', { command: 'npm test' });
  r.observe('Read', { file_path: 'a.ts' }); // reading the failure output is progress
  r.observe('Bash', { command: 'npm test' });
  r.observe('Bash', { command: 'npm test' });
  assert.equal(fired, 0);
  // Same tool with different input is a different call too.
  r.observe('Bash', { command: 'npm test -- --grep x' });
  r.observe('Bash', { command: 'npm test' });
  assert.equal(fired, 0);
});

test('key order in the input does not defeat detection', () => {
  let fired = 0;
  const r = watchRepeats(3, () => fired++);
  r.observe('Edit', { file_path: 'a.ts', old_string: 'x', new_string: 'y' });
  r.observe('Edit', { new_string: 'y', file_path: 'a.ts', old_string: 'x' });
  r.observe('Edit', { old_string: 'x', new_string: 'y', file_path: 'a.ts' });
  assert.equal(fired, 1);
  // Including nested objects.
  const r2 = watchRepeats(2, () => fired++);
  r2.observe('T', { a: { b: 1, c: [1, { d: 2, e: 3 }] } });
  r2.observe('T', { a: { c: [1, { e: 3, d: 2 }], b: 1 } });
  assert.equal(fired, 2);
});

test('a streak that continues past the report does not re-fire', () => {
  // The caller has already acted on the first report; a second one for the
  // same loop would be a second interrupt, or a second notice, for nothing.
  let fired = 0;
  const r = watchRepeats(2, () => fired++);
  for (let i = 0; i < 10; i++) r.observe('Bash', { command: 'ls' });
  assert.equal(fired, 1);
});

test('reset() re-arms detection for the same call', () => {
  // The director path notifies then resets, so that a director which ignores
  // the notice and starts the same streak again is caught a second time.
  let fired = 0;
  const r = watchRepeats(2, () => fired++);
  r.observe('Bash', { command: 'ls' });
  r.observe('Bash', { command: 'ls' });
  assert.equal(fired, 1);
  r.observe('Bash', { command: 'ls' });
  assert.equal(fired, 1);
  r.reset();
  r.observe('Bash', { command: 'ls' });
  assert.equal(fired, 1); // one call after a reset is a first call, not a streak
  r.observe('Bash', { command: 'ls' });
  assert.equal(fired, 2);
});

test('the default repeat limit tolerates an ordinary retry-with-backoff', () => {
  let fired = 0;
  const r = watchRepeats(DEFAULT_REPEAT_LIMIT, () => fired++);
  for (let i = 0; i < 3; i++) r.observe('Bash', { command: 'curl localhost:3000' });
  assert.equal(fired, 0);
});

test('the looping report steers the director away from resending the brief', () => {
  const r = loopingWorkerReport('worker-3', 'Bash', 5);
  assert.match(r, /LOOPING/);
  assert.match(r, /worker-3/);
  // What it was repeating, so the director can see the trap.
  assert.match(r, /identical Bash call 5 times/);
  assert.match(r, /Do NOT respawn/);
  assert.match(r, /ask_human/);
  // It must not read as a task failure: that framing invites a retry.
  assert.match(r, /not a task that failed/);
  assert.doesNotMatch(r, /Output before/);
  assert.match(loopingWorkerReport('worker-3', 'Bash', 5, 'ran tests'), /Output before it was stopped:\nran tests/);
});

// ---------------------------------------------------------------------------
// Spawning is asynchronous; the director supervises instead of waiting
// ---------------------------------------------------------------------------

type Outcome = { report: string; isError: boolean };
type ToolSurface = {
  runWorker(id: string, prompt: string, resume?: string): Promise<Outcome>;
  capReached(): string | null;
  spawnWorkerTool(a: { task: string }): string;
  checkWorkersTool(a?: { workerId?: string }): string;
  waitForWorkerTool(a?: { workerId?: string; timeoutSeconds?: number }): Promise<string>;
  messageWorkerTool(a: { worker_id: string; message: string }): Promise<string>;
  workers: Map<string, {
    status: string; sessionId?: string; recent?: string[]; toolCalls?: number;
    progress?: { status: string; done?: string[]; next?: string; blocked?: string; at: number };
  }>;
};

/**
 * A run whose workers are simulated: launchWorker() does the bookkeeping
 * (record, events, done promise, stored report) around a runWorker() that
 * here just sleeps and answers, so the tool handlers can be driven without an
 * SDK session behind them.
 */
function stubbedRun(script: (id: string, prompt: string) => Promise<Outcome>) {
  const events: Array<{ event: string; data: any }> = [];
  const run = new MissionRun(meta(), (event, data) => events.push({ event, data }), () => {}, noopAgentEnv);
  const t = run as unknown as ToolSurface;
  t.runWorker = script;
  return { run, t, events };
}

const slowWorker = (ms: number, report = 'did the thing') =>
  async (id: string) => { await sleep(ms); return { report: `${id}: ${report}`, isError: false }; };

test('spawn_worker returns before the worker resolves', async () => {
  const { t, events } = stubbedRun(slowWorker(80));
  const before = Date.now();
  const reply = t.spawnWorkerTool({ task: 'build it' });
  assert.ok(Date.now() - before < 50, 'the director must not be held for the worker');
  assert.match(reply, /worker-1/);
  assert.match(reply, /running/);
  assert.match(reply, /check_workers/);
  assert.match(reply, /wait_for_worker/);
  // The record and its start event exist by the time the reply is built.
  assert.equal(t.workers.get('worker-1')?.status, 'running');
  assert.ok(events.some((e) => e.event === 'worker_started' && e.data.id === 'worker-1'));
  await t.waitForWorkerTool({ workerId: 'worker-1' });
});

test('two spawns run concurrently and both show as running', async () => {
  const { t } = stubbedRun(slowWorker(100));
  t.spawnWorkerTool({ task: 'a' });
  t.spawnWorkerTool({ task: 'b' });
  const view = t.checkWorkersTool();
  assert.match(view, /worker-1  running/);
  assert.match(view, /worker-2  running/);
  // Concurrent, not sequential: both finish in about one worker's time.
  const start = Date.now();
  await t.waitForWorkerTool({ workerId: 'worker-1' });
  await t.waitForWorkerTool({ workerId: 'worker-2' });
  assert.ok(Date.now() - start < 180, `took ${Date.now() - start}ms — workers ran one after the other`);
});

test('check_workers shows a finished report, and shows it again on the next call', async () => {
  const { t, events } = stubbedRun(slowWorker(10, 'wrote index.html'));
  t.spawnWorkerTool({ task: 'x' });
  await t.waitForWorkerTool({ workerId: 'worker-1' });
  const first = t.checkWorkersTool();
  assert.match(first, /worker-1  done/);
  assert.match(first, /report:\n\s+worker-1: wrote index\.html/);
  // Already shown is not deleted: the director may need to re-read it.
  assert.match(t.checkWorkersTool({ workerId: 'worker-1' }), /wrote index\.html/);
  // The footer appears once for the whole response, not per worker.
  assert.equal(first.match(/\[Run cost so far/g)?.length, 1);
  const finished = events.find((e) => e.event === 'worker_finished');
  assert.equal(finished?.data.status, 'done');
  assert.match(finished?.data.report, /wrote index\.html/);
});

test('wait_for_worker returns the report on finish', async () => {
  const { t } = stubbedRun(slowWorker(30, 'tests pass'));
  t.spawnWorkerTool({ task: 'x' });
  const out = await t.waitForWorkerTool({ workerId: 'worker-1' });
  assert.match(out, /^\[worker-1 finished\] worker-1: tests pass/);
  assert.match(out, /Run cost so far/);
  // Asking again for a worker that has already finished answers immediately.
  assert.match(await t.waitForWorkerTool({ workerId: 'worker-1' }), /tests pass/);
});

test('wait_for_worker on timeout reports still-running and does not throw', async () => {
  const { t } = stubbedRun(slowWorker(150));
  t.spawnWorkerTool({ task: 'x' });
  const out = await t.waitForWorkerTool({ workerId: 'worker-1', timeoutSeconds: 0.02 });
  assert.match(out, /worker-1  running/);
  assert.match(out, /Still running/);
  assert.match(out, /call wait_for_worker again/i);
  assert.equal(t.workers.get('worker-1')?.status, 'running');
  await t.waitForWorkerTool({ workerId: 'worker-1' });
});

test('wait_for_worker with no id returns when the first of two finishes', async () => {
  const { t } = stubbedRun(async (id) => {
    await sleep(id === 'worker-2' ? 20 : 200);
    return { report: `${id} done`, isError: false };
  });
  t.spawnWorkerTool({ task: 'slow' });
  t.spawnWorkerTool({ task: 'fast' });
  const start = Date.now();
  const out = await t.waitForWorkerTool();
  assert.ok(Date.now() - start < 150, 'must not wait for the slow one');
  assert.match(out, /^\[worker-2 finished\] worker-2 done/);
  assert.equal(t.workers.get('worker-1')?.status, 'running');
  await t.waitForWorkerTool({ workerId: 'worker-1' });
  assert.match(await t.waitForWorkerTool(), /No worker is running/);
});

test('a failed worker is reported as FAILED and kept as error', async () => {
  const { t } = stubbedRun(async () => ({ report: 'BLOCKED: which port?', isError: true }));
  t.spawnWorkerTool({ task: 'x' });
  const out = await t.waitForWorkerTool({ workerId: 'worker-1' });
  assert.match(out, /^\[worker-1 FAILED\] BLOCKED/);
  assert.equal(t.workers.get('worker-1')?.status, 'error');
});

test('the spawn gate still refuses once a cap is reached', () => {
  const { t } = stubbedRun(slowWorker(10));
  t.capReached = () => 'TURN CAP REACHED: 150 director turns.';
  const reply = t.spawnWorkerTool({ task: 'one more' });
  assert.match(reply, /Do not start new work/);
  assert.equal(t.workers.size, 0, 'no worker may be started past the cap');
});

test('message_worker refuses a worker that is still running rather than forking its session', async () => {
  const { t } = stubbedRun(async (id) => {
    t.workers.get(id)!.sessionId = 'sess-1';
    await sleep(60);
    return { report: 'ok', isError: false };
  });
  t.spawnWorkerTool({ task: 'x' });
  await sleep(5);
  assert.match(await t.messageWorkerTool({ worker_id: 'worker-1', message: 'also do y' }), /still running/);
  await t.waitForWorkerTool({ workerId: 'worker-1' });
  // Finished: the follow-up resumes it, alongside whatever else is running.
  t.spawnWorkerTool({ task: 'other' });
  const out = await t.messageWorkerTool({ worker_id: 'worker-1', message: 'also do y' });
  assert.match(out, /^\[worker-1 finished\] ok/);
  await t.waitForWorkerTool({ workerId: 'worker-2' });
});

test('a worker persisted as running is not resurrected as running on resume', () => {
  const run = new MissionRun(meta({ workers: [
    { id: 'worker-1', status: 'running', costUsd: 0, task: 'x', sessionId: 's' },
  ] }), () => {}, () => {}, noopAgentEnv) as unknown as ToolSurface;
  const view = run.checkWorkersTool({ workerId: 'worker-1' });
  assert.match(view, /worker-1  error/);
  assert.match(view, /restarted/);
});

test('activityHint names the argument that identifies the call', () => {
  assert.equal(activityHint('Bash', { command: 'npm test', description: 'run tests' }), 'Bash npm test');
  assert.equal(activityHint('Read', { file_path: 'src/a.ts' }), 'Read src/a.ts');
  assert.equal(activityHint('Custom', { whatever: 42 }), 'Custom');
  assert.equal(activityHint('Custom', { note: 'a\n  multi   line' }), 'Custom a multi line');
  assert.ok(activityHint('Bash', { command: 'x'.repeat(200) }).length < 70);
});

test('workerStatusBlock reads as one glance: age, last activity, calls, recent, report', () => {
  const now = 1_000_000;
  const running = workerStatusBlock({
    id: 'worker-1', status: 'running', costUsd: 0, task: 't',
    startedAt: now - 134_000, lastActivityAt: now - 3_000, toolCalls: 12, recent: ['Read a.ts', 'Bash npm test'],
  }, now);
  assert.match(running, /^worker-1  running  age 2m14s  last activity 3s ago  12 tool calls/);
  assert.match(running, /recent:\n    Read a\.ts\n    Bash npm test/);
  assert.doesNotMatch(running, /report/);
  const done = workerStatusBlock({
    id: 'worker-2', status: 'error', costUsd: 0, task: 't', isError: true, report: 'line1\nline2',
  }, now);
  assert.match(done, /report \(FAILED\):\n    line1\n    line2/);
});

test('the recent window is bounded and counts tool calls', () => {
  const run = new MissionRun(meta(), () => {}, () => {}, noopAgentEnv) as unknown as {
    noteActivity(w: any, m: any): void;
  };
  const w: any = { id: 'w', status: 'running', costUsd: 0, task: 't' };
  for (let i = 0; i < RECENT_LINES + 4; i++) {
    run.noteActivity(w, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: `c${i}` } }] } });
  }
  run.noteActivity(w, { type: 'assistant', message: { content: [{ type: 'text', text: 'Now I will run the tests.' }] } });
  assert.equal(w.toolCalls, RECENT_LINES + 4);
  assert.equal(w.recent.length, RECENT_LINES);
  assert.equal(w.recent.at(-1), '"Now I will run the tests."');
  assert.ok(typeof w.lastActivityAt === 'number');
});

// ---------------------------------------------------------------------------
// report_progress: the worker's own account, beside the harness's
// ---------------------------------------------------------------------------

type ProgressSurface = ToolSurface & {
  reportProgressTool(id: string, a: { status: string; done?: string[]; next?: string; blocked?: string }): string;
};

test('a progress report is stored on the record with a timestamp and emitted', async () => {
  const { run, t, events } = stubbedRun(slowWorker(60));
  const p = t as ProgressSurface;
  t.spawnWorkerTool({ task: 'x' });
  const before = Date.now();
  const ack = p.reportProgressTool('worker-1', {
    status: 'two of three files written', done: ['a.ts', 'b.ts'], next: 'c.ts', blocked: undefined,
  });
  assert.match(ack, /Noted/);
  const w = p.workers.get('worker-1')!;
  assert.equal(w.progress?.status, 'two of three files written');
  assert.deepEqual(w.progress?.done, ['a.ts', 'b.ts']);
  assert.equal(w.progress?.next, 'c.ts');
  assert.equal(w.progress?.blocked, undefined);
  assert.ok(typeof w.progress?.at === 'number' && w.progress.at >= before);
  const ev = events.find((e) => e.event === 'worker_progress');
  assert.deepEqual(ev?.data, {
    id: 'worker-1', status: 'two of three files written', done: ['a.ts', 'b.ts'], next: 'c.ts', blocked: undefined,
  });
  // Persisted like every other field: the director may read it after a restart.
  assert.equal(run.meta.workers.find((x) => x.id === 'worker-1')?.progress?.status, 'two of three files written');
  await t.waitForWorkerTool({ workerId: 'worker-1' });
});

test('syncWorkersMeta hands progress to the meta sink', async () => {
  let saved: RunMeta | undefined;
  const run = new MissionRun(meta(), () => {}, (m) => { saved = structuredClone(m); }, noopAgentEnv);
  const t = run as unknown as ProgressSurface;
  t.runWorker = slowWorker(30);
  t.spawnWorkerTool({ task: 'x' });
  t.reportProgressTool('worker-1', { status: 'halfway', blocked: 'port 3000 is taken' });
  assert.equal(saved?.workers[0]?.progress?.status, 'halfway');
  assert.equal(saved?.workers[0]?.progress?.blocked, 'port 3000 is taken');
  await t.waitForWorkerTool({ workerId: 'worker-1' });
});

test('the progress line lands in recent, and check_workers prints progress above recent', async () => {
  const { t } = stubbedRun(slowWorker(60));
  const p = t as ProgressSurface;
  t.spawnWorkerTool({ task: 'x' });
  p.reportProgressTool('worker-1', { status: 'tests green', done: ['migration'], next: 'wire the route' });
  const w = p.workers.get('worker-1')!;
  assert.equal(w.recent?.at(-1), 'progress: tests green');
  const view = t.checkWorkersTool({ workerId: 'worker-1' });
  assert.match(view, /progress \(\d+s ago\): tests green\n    done: migration\n    next: wire the route/);
  assert.ok(view.indexOf('progress') < view.indexOf('recent:'), 'the worker\'s account comes before the harness\'s');
  // A blocker is loud in the timeline too, since that line may outlive the report.
  p.reportProgressTool('worker-1', { status: 'stuck', blocked: 'no DB credentials' });
  assert.equal(w.recent?.at(-1), 'progress: stuck — BLOCKED: no DB credentials');
  assert.match(t.checkWorkersTool({ workerId: 'worker-1' }), /blocked: no DB credentials/);
  await t.waitForWorkerTool({ workerId: 'worker-1' });
});

test('wait_for_worker on timeout shows the progress report too', async () => {
  const { t } = stubbedRun(slowWorker(150));
  const p = t as ProgressSurface;
  t.spawnWorkerTool({ task: 'x' });
  p.reportProgressTool('worker-1', { status: 'step 3 of 5' });
  const out = await t.waitForWorkerTool({ workerId: 'worker-1', timeoutSeconds: 0.02 });
  assert.match(out, /progress .*: step 3 of 5/);
  await t.waitForWorkerTool({ workerId: 'worker-1' });
});

test('progress status is capped at 200 chars and flattened to one line', async () => {
  const { t } = stubbedRun(slowWorker(30));
  const p = t as ProgressSurface;
  t.spawnWorkerTool({ task: 'x' });
  p.reportProgressTool('worker-1', { status: `a\n b ${'x'.repeat(400)}` });
  const status = p.workers.get('worker-1')!.progress!.status;
  assert.equal(status.length, 200);
  assert.doesNotMatch(status, /\n/);
  assert.match(status, /^a b x+…$/);
  await t.waitForWorkerTool({ workerId: 'worker-1' });
});

test('a progress report for an unknown worker does not throw', () => {
  const { t, events } = stubbedRun(slowWorker(10));
  const p = t as ProgressSurface;
  assert.doesNotThrow(() => p.reportProgressTool('worker-9', { status: 'hello' }));
  assert.match(p.reportProgressTool('worker-9', { status: 'hello' }), /No record/);
  assert.ok(!events.some((e) => e.event === 'worker_progress'));
});

test('the report_progress call itself is counted but not duplicated in recent', () => {
  const run = new MissionRun(meta(), () => {}, () => {}, noopAgentEnv) as unknown as {
    noteActivity(w: any, m: any): void;
  };
  const w: any = { id: 'w', status: 'running', costUsd: 0, task: 't' };
  run.noteActivity(w, { type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'mcp__foreman__report_progress', input: { status: 'halfway' } },
  ] } });
  assert.equal(w.toolCalls, 1);
  assert.deepEqual(w.recent ?? [], []);
});

// ---------------------------------------------------------------------------
// The sanctioned scratch space and the gitignore hygiene around it
// ---------------------------------------------------------------------------

/** Runs `fn` inside a fresh temp folder and removes it afterwards. */
async function inTempFolder<T>(fn: (folder: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'foreman-work-'));
  try {
    return await fn(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test('ensureIgnoreLines creates a missing file with exactly the rules', async () => {
  await inTempFolder(async (folder) => {
    const file = path.join(folder, '.gitignore');
    await ensureIgnoreLines(file, ['work/', '.gitignore']);
    assert.equal(await readFile(file, 'utf8'), 'work/\n.gitignore\n');
  });
});

test('ensureIgnoreLines appends only the missing rules and keeps existing content', async () => {
  await inTempFolder(async (folder) => {
    const file = path.join(folder, '.gitignore');
    await writeFile(file, '# mine\nnode_modules/\n  work/  \n');
    await ensureIgnoreLines(file, ['work/', '.gitignore']);
    // `work/` was already there (whitespace around a rule does not make it a
    // different rule), so only `.gitignore` is added — after what was there.
    assert.equal(await readFile(file, 'utf8'), '# mine\nnode_modules/\n  work/  \n.gitignore\n');
  });
});

test('ensureIgnoreLines does not fuse a new rule onto a last line without a newline', async () => {
  await inTempFolder(async (folder) => {
    const file = path.join(folder, '.gitignore');
    await writeFile(file, 'dist');
    await ensureIgnoreLines(file, ['work/']);
    assert.equal(await readFile(file, 'utf8'), 'dist\nwork/\n');
  });
});

test('ensureIgnoreLines leaves a complete file untouched', async () => {
  await inTempFolder(async (folder) => {
    const file = path.join(folder, '.gitignore');
    await writeFile(file, 'work/\n.gitignore\n');
    const before = (await stat(file)).mtimeMs;
    await ensureIgnoreLines(file, ['work/', '.gitignore']);
    assert.equal(await readFile(file, 'utf8'), 'work/\n.gitignore\n');
    assert.equal((await stat(file)).mtimeMs, before);
  });
});

// start() ensures `.foreman/.gitignore` with exactly this call; it is tested
// here directly because start() also launches the director's SDK query.

test('.foreman/.gitignore ignores the directory wholesale, scratch space included', async () => {
  await inTempFolder(async (folder) => {
    await mkdir(path.join(folder, '.foreman'), { recursive: true });
    const file = path.join(folder, '.foreman', '.gitignore');
    await ensureIgnoreLines(file, ['*']);
    assert.equal(await readFile(file, 'utf8'), '*\n');
    // Idempotent across runs: a second start adds nothing.
    await ensureIgnoreLines(file, ['*']);
    assert.equal(await readFile(file, 'utf8'), '*\n');
  });
});

test('a hand-written rule in .foreman/.gitignore survives; "*" is appended, not written over it', async () => {
  await inTempFolder(async (folder) => {
    await mkdir(path.join(folder, '.foreman'), { recursive: true });
    const file = path.join(folder, '.foreman', '.gitignore');
    await writeFile(file, '!MISSION.md\n');
    await ensureIgnoreLines(file, ['*']);
    assert.equal(await readFile(file, 'utf8'), '!MISSION.md\n*\n');
  });
});

test('both charters name the scratch space by path', () => {
  // A place, not a principle: the model needs the literal path. The charters
  // interpolate WORK_DIR, so this also guards against the constant moving
  // without the text following it.
  assert.equal(WORK_DIR, '.foreman/work');
  assert.match(DIRECTOR_CHARTER, /WORK INSIDE THE WORKSPACE/);
  assert.match(WORKER_CHARTER, /WORK INSIDE THE WORKSPACE/);
  assert.ok(DIRECTOR_CHARTER.includes(`${WORK_DIR}/`));
  assert.ok(WORKER_CHARTER.includes(`${WORK_DIR}/`));
  assert.ok(!DIRECTOR_CHARTER.includes('${'), 'WORK_DIR was not interpolated');
});

// ---------------------------------------------------------------------------
// Blocking prompts vs. an autonomous orchestrator (crew-resilience item 8)
// ---------------------------------------------------------------------------

type Pending = PendingPermission & { agent: string };
type Internals = {
  pendingPermissions: Map<string, Pending>;
  allowedRoots: Set<string>;
  runAllowed: Set<string>;
  askTimers: Map<string, unknown>;
  policyFor(agent: string): ReturnType<typeof makePolicy>;
};
const internals = (run: MissionRun) => run as unknown as Internals;
const policyOpts = (signal: AbortSignal, id: string) =>
  ({ signal, toolUseID: id }) as unknown as Parameters<ReturnType<typeof makePolicy>>[2];

test('resolvePermission allow_always on a pending WITH escapedPath grants the path, not the tool, and persists it', () => {
  const events: Array<{ event: string; data: unknown }> = [];
  let saved: RunMeta | undefined;
  const run = new MissionRun(meta(), (event, data) => events.push({ event, data }), (m) => { saved = structuredClone(m); }, noopAgentEnv);
  let result: unknown;
  internals(run).pendingPermissions.set('p1', {
    resolve: (r) => { result = r; }, toolName: 'Bash', escapedPath: '/Users/x/other', agent: 'worker-1',
  });

  assert.equal(run.resolvePermission('p1', 'allow_always'), true);
  assert.deepEqual([...internals(run).allowedRoots], ['/Users/x/other']);
  assert.equal(internals(run).runAllowed.size, 0, 'the tool is NOT granted — that is the re-prompt loop');
  assert.deepEqual(saved?.allowedRoots, ['/Users/x/other'], 'persisted for resume');
  assert.deepEqual(saved?.allowedTools, []);
  assert.deepEqual(result, { behavior: 'allow' }, 'no SDK tool rule rides along with a path grant');
  const rootAllowed = events.find((e) => e.event === 'root_allowed');
  assert.deepEqual(rootAllowed?.data, { path: '/Users/x/other', agent: 'worker-1', toolName: 'Bash' });
  assert.ok(events.some((e) => e.event === 'permission_resolved'));
});

test('resolvePermission allow_always on a pending WITHOUT escapedPath keeps the old meaning: a tool grant', () => {
  const events: Array<{ event: string; data: unknown }> = [];
  let saved: RunMeta | undefined;
  const run = new MissionRun(meta(), (event, data) => events.push({ event, data }), (m) => { saved = structuredClone(m); }, noopAgentEnv);
  let result: unknown;
  internals(run).pendingPermissions.set('p2', { resolve: (r) => { result = r; }, toolName: 'WebFetch', agent: 'director' });

  run.resolvePermission('p2', 'allow_always');
  assert.deepEqual([...internals(run).runAllowed], ['WebFetch']);
  assert.equal(internals(run).allowedRoots.size, 0);
  assert.deepEqual(saved?.allowedTools, ['WebFetch']);
  assert.equal((result as { behavior: string }).behavior, 'allow');
  assert.ok(!events.some((e) => e.event === 'root_allowed'));
});

test('resolvePermission allow_always on a browser card allows that address only', () => {
  const run = new MissionRun(meta(), () => {}, () => {}, noopAgentEnv);
  let result: unknown;
  internals(run).pendingPermissions.set('p3', {
    resolve: (r: unknown) => { result = r; }, toolName: 'mcp__playwright__browser_navigate', agent: 'worker-1',
  });
  assert.equal(run.resolvePermission('p3', 'allow_always'), true);
  assert.deepEqual(result, { behavior: 'allow' }, 'nothing is saved for other addresses or later runs');
  assert.equal(internals(run).runAllowed.size, 0);
});

test('a resumed run rehydrates allowedRoots from meta, and the policy honours them', async () => {
  const run = new MissionRun(meta({ allowedRoots: ['/Users/x/other'], allowedTools: ['WebFetch'] }), () => {}, () => {}, noopAgentEnv);
  assert.deepEqual([...internals(run).allowedRoots], ['/Users/x/other']);
  assert.deepEqual([...internals(run).runAllowed], ['WebFetch']);
  const policy = internals(run).policyFor('director');
  const ac = new AbortController();
  const r = await policy('Write', { file_path: '/Users/x/other/f.txt', content: '' }, policyOpts(ac.signal, 'tu_r'));
  assert.equal(r!.behavior, 'allow', 'a root granted before the restart is not re-asked');
});

test('armAskTimeout fires once after the delay; cancel prevents it; 0 never arms', async () => {
  let fired = 0;
  const a = armAskTimeout(20, () => { fired++; });
  await sleep(60);
  assert.equal(fired, 1);
  a.cancel(); // after firing: harmless
  assert.equal(fired, 1);

  const b = armAskTimeout(20, () => { fired++; });
  b.cancel();
  await sleep(60);
  assert.equal(fired, 1, 'cancelled before firing');

  const c = armAskTimeout(0, () => { fired++; });
  await sleep(30);
  assert.equal(fired, 1, '0 disables');
  c.cancel();
});

test('a pending permission unanswered past the timeout is denied with the unattended message and permission_timeout is emitted', async () => {
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const run = new MissionRun(meta({ askTimeoutMs: 30 }), (event, data) => events.push({ event, data: data as Record<string, unknown> }), () => {}, noopAgentEnv);
  const policy = internals(run).policyFor('worker-2');
  const ac = new AbortController();
  // Outside the folder (/tmp/x) and NOT a temp dir, so it reaches the ask path.
  const pending = policy('Write', { file_path: '/Users/x/other-repo/f', content: '' }, policyOpts(ac.signal, 'tu_t1'));
  assert.deepEqual(run.pendingPermissionIds, ['tu_t1']);
  assert.equal(internals(run).askTimers.size, 1);

  const r = await pending;
  assert.equal(r!.behavior, 'deny');
  assert.equal((r as { message: string }).message, unattendedDenyMessage(30));
  assert.equal((r as { message: string }).message,
    'Auto-denied after 1 minutes unattended — Foreman does not block a mission on a human who is away. ' +
    'Redo this inside the workspace (.foreman/work/) or record in MISSION.md why the outside is needed.');
  const timeout = events.find((e) => e.event === 'permission_timeout');
  assert.deepEqual(timeout?.data, { id: 'tu_t1', agent: 'worker-2', toolName: 'Write', afterMs: 30 });
  assert.ok(!events.some((e) => e.event === 'permission_resolved'), 'a timeout is not a human decision');
  assert.deepEqual(run.pendingPermissionIds, []);
  assert.equal(internals(run).askTimers.size, 0);
  // Late answers find nothing to answer.
  assert.equal(run.resolvePermission('tu_t1', 'allow'), false);
});

test('a pending permission answered in time is not timed out, and its timer is cleared', async () => {
  const events: Array<{ event: string; data: unknown }> = [];
  const run = new MissionRun(meta({ askTimeoutMs: 40 }), (event, data) => events.push({ event, data }), () => {}, noopAgentEnv);
  const policy = internals(run).policyFor('director');
  const ac = new AbortController();
  const pending = policy('Write', { file_path: '/Users/x/other-repo/f', content: '' }, policyOpts(ac.signal, 'tu_t2'));
  assert.equal(run.resolvePermission('tu_t2', 'allow'), true);
  assert.equal((await pending)!.behavior, 'allow');
  assert.equal(internals(run).askTimers.size, 0);
  await sleep(80);
  assert.ok(!events.some((e) => e.event === 'permission_timeout'));
});

test('askTimeoutMs: 0 leaves a pending permission waiting (a babysat run); an abort still settles it', async () => {
  const run = new MissionRun(meta({ askTimeoutMs: 0 }), () => {}, () => {}, noopAgentEnv);
  const policy = internals(run).policyFor('director');
  const ac = new AbortController();
  const pending = policy('Write', { file_path: '/Users/x/other-repo/f', content: '' }, policyOpts(ac.signal, 'tu_t3'));
  await sleep(30);
  assert.deepEqual(run.pendingPermissionIds, ['tu_t3'], 'still waiting');
  ac.abort();
  assert.equal((await pending)!.behavior, 'deny');
  assert.equal(internals(run).askTimers.size, 0);
});

test('the unattended messages and the temp-dir denial say where to go, and the charter carries the rule', () => {
  assert.equal(DEFAULT_ASK_TIMEOUT_MS, 10 * 60_000);
  assert.equal(unattendedAnswer(DEFAULT_ASK_TIMEOUT_MS),
    'No answer after 10 minutes — the human is away. Decide yourself, record the decision and its ' +
    'reasoning in MISSION.md, and continue; do not ask again unless the mission cannot proceed at all.');
  assert.match(unattendedDenyMessage(DEFAULT_ASK_TIMEOUT_MS), /after 10 minutes/);
  assert.ok(DIRECTOR_CHARTER.includes('DECIDE AND RECORD, DON\'T ASK'));
  assert.ok(DIRECTOR_CHARTER.includes('10\n   minutes is auto-answered "decide yourself"') ||
    DIRECTOR_CHARTER.includes('10 minutes is auto-answered "decide yourself"'));
  assert.ok(DIRECTOR_CHARTER.includes('DENIED outright'));
  assert.ok(WORKER_CHARTER.includes('denied outright'));
  assert.ok(!DIRECTOR_CHARTER.includes('prompts the human and stalls'), 'the old sentence is gone');
  assert.ok(!WORKER_CHARTER.includes('prompts the human and stalls'));
});

// ---------------------------------------------------------------------------
// Supervision is not a loop
// ---------------------------------------------------------------------------

test('polling check_workers with identical input never counts as a loop', () => {
  // Fired 27 seconds into the first mixed-provider run: a director calling
  // check_workers five times while a worker built. That is a director doing
  // its job; a second streak would have interrupted a healthy mission.
  let fired = 0;
  const r = watchRepeats(DEFAULT_REPEAT_LIMIT, () => fired++);
  for (let i = 0; i < 20; i++) observeToolUse(r, 'mcp__foreman__check_workers', {});
  for (let i = 0; i < 20; i++) observeToolUse(r, 'mcp__foreman__wait_for_worker', { workerId: 'worker-1' });
  for (let i = 0; i < 20; i++) observeToolUse(r, 'mcp__foreman__report_progress', { status: 'building' });
  assert.equal(fired, 0, 'status reads carry their information in when they are made, not in their input');
  for (const name of REPEAT_EXEMPT) assert.match(name, /^mcp__foreman__/, 'only Foreman’s own supervision tools are exempt');
});

test('a real repeat still fires through the same path', () => {
  // The exemption must not have quietly disabled the detector.
  let fired = 0;
  const r = watchRepeats(3, () => fired++);
  for (let i = 0; i < 3; i++) observeToolUse(r, 'Bash', { command: 'npm test' });
  assert.equal(fired, 1);
});

// ---------------------------------------------------------------------------
// An upstream that states its own cost outranks the rated figure
// ---------------------------------------------------------------------------

type Metered = {
  meterStream(agent: string, m: Record<string, unknown>, price?: ModelPrice): void;
  meterHelper(agent: string, m: Record<string, unknown>, price?: ModelPrice): void;
  meterResult(agent: string, raw: unknown, price?: ModelPrice): void;
  addCost(usd: number, role?: string): void; interrupt(): Promise<void>; meta: RunMeta;
};
const answer = (run: Metered, agent: string, start: object, delta: object, price?: ModelPrice, parent: string | null = null) => {
  run.meterStream(agent, { parent_tool_use_id: parent, event: { type: 'message_start', message: { usage: start } } }, price);
  run.meterStream(agent, { parent_tool_use_id: parent, event: { type: 'message_delta', usage: delta } }, price);
};
const meteredRun = (m: Partial<RunMeta> = {}) => {
  const events: Array<{ event: string; data: any }> = [];
  const run = new MissionRun(meta(m), (event, data) => events.push({ event, data }), () => {}, noopAgentEnv) as unknown as Metered;
  return { run, events };
};

test('a direct agent is counted answer by answer, and its result adds only what is missing', () => {
  const { run } = meteredRun({ costBasis: 'priced' });
  answer(run, 'worker-1', { input_tokens: 90, output_tokens: 0 }, { input_tokens: 100, output_tokens: 10 }, RATES);
  assert.equal(run.meta.usage?.inputTokens, 100, 'the closing figure, not the opening one');
  // Input tokens in the opening only; two agents and a subagent at once.
  answer(run, 'worker-1', { input_tokens: 200 }, { input_tokens: null, output_tokens: 20 }, RATES, 'task-1');
  answer(run, 'worker-2', { input_tokens: 1 }, { output_tokens: 1 }, RATES);
  assert.equal(run.meta.usage?.inputTokens, 301);
  const before = run.meta.costUsd;
  assert.ok(before > 0);
  run.meterResult('worker-1', { input_tokens: 300, output_tokens: 35 }, RATES);
  assert.deepEqual([run.meta.usage?.inputTokens, run.meta.usage?.outputTokens], [301, 36]);
  assert.ok(Math.abs(run.meta.costUsd - before - 5 * RATES.output) < 1e-12);
});

test('a result counts the calls that were never streamed, over more than one turn', () => {
  const { run } = meteredRun({ costBasis: 'priced' });
  const model = (inputTokens: number) => ({ inputTokens, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 });
  answer(run, 'director', {}, { input_tokens: 100 }, RATES);
  run.meterResult('director', sessionUsage({ usage: { input_tokens: 100 }, modelUsage: { main: model(100), small: model(7) } }), RATES);
  assert.equal(run.meta.usage?.inputTokens, 107);
  answer(run, 'director', {}, { input_tokens: 50 }, RATES);
  run.meterResult('director', sessionUsage({ usage: { input_tokens: 50 }, modelUsage: { main: model(150), small: model(7) } }), RATES);
  assert.equal(run.meta.usage?.inputTokens, 157);
  assert.equal(sessionUsage({ usage: { input_tokens: 3 } }).input_tokens, 3, 'without a breakdown, what there is');
});

test('a subagent counts while it works, and exactly once its agent is done', () => {
  const { run } = meteredRun({ costBasis: 'priced' });
  const part = { type: 'assistant', parent_tool_use_id: 't', message: { id: 'a1', usage: { input_tokens: 1000 } } };
  run.meterHelper('worker-1', part, RATES);
  run.meterHelper('worker-1', part, RATES);
  run.meterHelper('worker-1', { ...part, parent_tool_use_id: null, message: { ...part.message, id: 'a2' } }, RATES);
  assert.equal(run.meta.usage?.inputTokens, 1000, 'once for an answer in two parts, and not for the agent itself');
  assert.ok(run.meta.costUsd > 0, 'a budget sees it');
  const cached = meteredRun({ costBasis: 'priced' }).run;
  cached.meterHelper('worker-1', part, { ...RATES, cacheRead: RATES.input / 10 });
  assert.ok(Math.abs(cached.meta.costUsd - run.meta.costUsd / 10) < 1e-9, 'never more than it can turn out to be');
  // Most of it turns out to have come from the cache.
  run.meterResult('worker-1', { input_tokens: 200, cache_read_input_tokens: 800, output_tokens: 10 }, RATES);
  assert.deepEqual(run.meta.usage, { inputTokens: 200, outputTokens: 10, cacheReadTokens: 800, cacheWriteTokens: 0 });
  const exact = meteredRun({ costBasis: 'priced' }).run;
  exact.meterResult('worker-1', { input_tokens: 200, cache_read_input_tokens: 800, output_tokens: 10 }, RATES);
  assert.ok(Math.abs(run.meta.costUsd - exact.meta.costUsd) < 1e-9);
});

test('an answer that breaks off is counted by what it was asked with', () => {
  const { run } = meteredRun({ costBasis: 'priced' });
  run.meterStream('worker-1', { event: { type: 'message_start', message: { usage: { input_tokens: 500 } } } }, RATES);
  answer(run, 'worker-1', { input_tokens: 1 }, { input_tokens: 600, output_tokens: 5 }, RATES);
  assert.equal(run.meta.usage?.inputTokens, 1100, 'the retry does not wipe it');
  run.meterResult('worker-1', { input_tokens: 1100, output_tokens: 5 }, RATES);
  assert.equal(run.meta.usage?.inputTokens, 1100, 'and one that ended is counted once');
  run.meterResult('worker-1', { input_tokens: 1200, output_tokens: 5 }, RATES);
  assert.equal(run.meta.usage?.inputTokens, 1200, 'nor does it hide what the total has beyond the stream');
  // A subagent still answering is left alone when its agent starts another answer.
  run.meterStream('worker-1', { parent_tool_use_id: 't', event: { type: 'message_start', message: { usage: { input_tokens: 50 } } } }, RATES);
  answer(run, 'worker-1', {}, { input_tokens: 1 }, RATES);
  run.meterStream('worker-1', { parent_tool_use_id: 't', event: { type: 'message_delta', usage: { input_tokens: 50 } } }, RATES);
  assert.equal(run.meta.usage?.inputTokens, 1251);
});

test('what the server says an answer cost outranks its price list, and arms the cap', () => {
  const { run, events } = meteredRun({ costBasis: 'unpriced', budgetUsd: 5 });
  answer(run, 'director', {}, { input_tokens: 1000, output_tokens: 1, cost: 0.0031 }, RATES);
  assert.ok(Math.abs(run.meta.costUsd - 0.0031) < 1e-12);
  assert.equal(run.meta.costBasis, 'priced');
  assert.ok(events.some((e) => e.event === 'settings_changed' && /now priced/.test(e.data.changes[0])));
  // A later figure for the same answer replaces the first.
  run.meterStream('director', { event: { type: 'message_delta', usage: { input_tokens: 1000, output_tokens: 1, cost: 0.004 } } }, RATES);
  run.meterResult('director', { input_tokens: 1000, output_tokens: 1 }, RATES);
  // Priced from the list first, billed less after: the bill replaces it.
  answer(run, 'worker-1', {}, { input_tokens: 1000 }, RATES);
  run.meterStream('worker-1', { event: { type: 'message_delta', usage: { input_tokens: 1000, cost: 0 } } }, RATES);
  assert.ok(Math.abs(run.meta.costUsd - 0.004) < 1e-12);
  // Claude's own dollars are for other tokens and add up.
  run.addCost(0.5, 'worker');
  assert.ok(Math.abs(run.meta.costUsd - 0.504) < 1e-12);
});

test('a budget stops an agent in the middle of its work, before any result', () => {
  const { run, events } = meteredRun({ costBasis: 'priced', budgetUsd: 1 });
  let stopped = false;
  run.interrupt = async () => { stopped = true; };
  answer(run, 'worker-1', {}, { input_tokens: 1, cost: 1.1 });
  assert.equal(stopped, false);
  answer(run, 'worker-1', {}, { input_tokens: 1, cost: 0.2 });
  assert.equal(stopped, true);
  assert.ok(events.some((e) => e.event === 'budget_alert' && e.data.level === 'exceeded'));
});

test('a run of an older version keeps the cost its server stated', () => {
  const { run } = meteredRun({ costBasis: 'priced', costUsd: 1.25, costParts: { native: 0.25, rated: 0.7, ledger: 1.0 } });
  answer(run, 'worker-1', {}, { input_tokens: 1, cost: 0.4 });
  assert.ok(Math.abs(run.meta.costUsd - 1.65) < 1e-9, `got ${run.meta.costUsd}`);
});

// ---------------------------------------------------------------------------
// Item 6: a stalled worker asks the human, with the retry one tap away
// ---------------------------------------------------------------------------

function fallbackRun(over: Partial<RunMeta>, roleBasis?: { director: 'priced' | 'free' | 'unpriced'; worker: 'priced' | 'free' | 'unpriced' }) {
  const events: Array<{ event: string; data: any }> = [];
  const launched: any[] = [];
  const directorEnv = { env: { A: 'director' } } as unknown as AgentEnv;
  const workerEnv = { env: { A: 'worker' } } as unknown as AgentEnv;
  const run = new MissionRun(
    meta({ directorModel: 'sonnet', workerModel: 'glm-5.3-flash:cloud', costBasis: 'free', askTimeoutMs: 20, ...over }),
    (event, data) => events.push({ event, data }), () => {},
    { director: directorEnv, worker: workerEnv }, {}, roleBasis,
  ) as unknown as {
    askFallback(id: string, prompt: string, out: { report: string; isError: boolean }, why: string): Promise<{ report: string; isError: boolean }>;
    launchWorker(...a: unknown[]): unknown;
    answerQuestion(id: string, text: string): boolean;
    meta: RunMeta;
  };
  run.launchWorker = (...a: unknown[]) => { launched.push(a); return {}; };
  return { run, events, launched, directorEnv };
}

test('the human taps retry: the brief relaunches on the director’s provider and the basis flips, announced', async () => {
  const { run, events, launched, directorEnv } = fallbackRun({ askTimeoutMs: 60_000 }, { director: 'priced', worker: 'free' });
  const p = run.askFallback('worker-1', 'build the page', { report: 'WORKER STALLED…', isError: true }, 'stalled');
  await new Promise((r) => setTimeout(r, 10));
  const q = events.find((e) => e.event === 'question');
  assert.ok(q, 'the human is asked');
  assert.equal(q!.data.options.length, 2);
  assert.match(q!.data.options[1], /Retry once on the director's provider \(sonnet\)/);
  assert.equal(run.answerQuestion(q!.data.id, q!.data.options[1]), true);
  const out = await p;
  assert.equal(launched.length, 1, 'relaunched exactly once');
  const [id, prompt, resume, overrides] = launched[0] as [string, string, undefined, any];
  assert.match(id, /^worker-\d+$/);
  assert.equal(prompt, 'build the page');
  assert.equal(resume, undefined);
  assert.equal(overrides.env, directorEnv);
  assert.equal(overrides.model, 'sonnet');
  assert.equal(overrides.priceRole, 'director');
  assert.equal(run.meta.costBasis, 'priced', 'free worker → priced director: the run is priced now');
  assert.ok(events.some((e) => e.event === 'settings_changed' && /now priced/.test(e.data.changes[0])), 'and it is announced');
  assert.match(out.report, /THE HUMAN CHOSE TO RETRY/);
  assert.match(out.report, new RegExp(`running as ${id}`));
});

test('nobody answers: after the timeout the director simply continues, nothing is relaunched', async () => {
  const { run, events, launched } = fallbackRun({}, { director: 'priced', worker: 'free' });
  const out = await run.askFallback('worker-1', 'brief', { report: 'WORKER STALLED…', isError: true }, 'stalled');
  assert.equal(launched.length, 0);
  assert.equal(out.report, 'WORKER STALLED…', 'the outcome is handed back unchanged');
  assert.ok(events.some((e) => e.event === 'question_timeout'));
  assert.equal(run.meta.costBasis, 'free', 'no money was committed on the human’s behalf');
});

test('a worker already on the director’s provider is not asked — there is nowhere else to go', async () => {
  const { run, events, launched } = fallbackRun({ directorModel: 'sonnet', workerModel: 'sonnet' }, { director: 'priced', worker: 'priced' });
  (run as any).agentEnv.worker = (run as any).agentEnv.director;
  const out = await run.askFallback('worker-1', 'brief', { report: 'r', isError: true }, 'looping');
  assert.equal(events.filter((e) => e.event === 'question').length, 0);
  assert.equal(launched.length, 0);
  assert.equal(out.report, 'r');
  // And with no role bases known at all, likewise.
  const bare = fallbackRun({});
  await bare.run.askFallback('worker-1', 'brief', { report: 'r', isError: true }, 'stalled');
  assert.equal(bare.events.filter((e) => e.event === 'question').length, 0);
});

test('pendingAsks exposes an open question with its text and options, and forgets it once answered', async () => {
  // The fleet board and a phone answer asks away from the transcript; they
  // need what the ask *is*, not just that one exists.
  const events: Array<{ event: string; data: any }> = [];
  const directorEnv = { env: { A: 'd' } } as unknown as AgentEnv;
  const workerEnv = { env: { A: 'w' } } as unknown as AgentEnv;
  const run = new MissionRun(
    meta({ directorModel: 'sonnet', workerModel: 'glm', costBasis: 'free', askTimeoutMs: 60_000 }),
    (event, data) => events.push({ event, data }), () => {},
    { director: directorEnv, worker: workerEnv }, {}, { director: 'priced', worker: 'free' },
  ) as unknown as {
    askFallback(id: string, prompt: string, out: { report: string; isError: boolean }, why: string): Promise<unknown>;
    pendingAsks(): Array<{ id: string; kind: string; text: string; options?: string[]; since: number }>;
    answerQuestion(id: string, text: string): boolean;
  };
  const p = run.askFallback('worker-1', 'brief', { report: 'stalled', isError: true }, 'stalled');
  await new Promise((r) => setTimeout(r, 10));
  const open = run.pendingAsks();
  assert.equal(open.length, 1);
  assert.equal(open[0].kind, 'question');
  assert.match(open[0].text, /worker-1 stalled/);
  assert.equal(open[0].options?.length, 2);
  assert.ok(Date.now() - open[0].since < 5000);
  run.answerQuestion(open[0].id, open[0].options![0]);
  await p;
  assert.deepEqual(run.pendingAsks(), []);
});

// ---------------------------------------------------------------------------
// The token cap: the bound that holds where dollars cannot
// ---------------------------------------------------------------------------

/**
 * A run whose usage is whatever the test says it is. Usage is read through
 * liveUsage(), so setting `meta.usage` is enough — the confirmed half of the
 * figure the cap actually consults.
 */
function cappedRun(over: Partial<RunMeta> = {}, usage?: Partial<{
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
}>) {
  const run = new MissionRun(
    meta({ costBasis: 'free', ...over }), () => {}, () => {}, noopAgentEnv,
  ) as unknown as {
    meta: RunMeta; turns: number;
    capReached(): string | null;
    budgetLine(): string;
  };
  if (usage) {
    run.meta.usage = {
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, ...usage,
    };
  }
  return run;
}

test('capReached says nothing while the token total is under the cap', () => {
  const run = cappedRun({}, {
    inputTokens: 1_000_000, outputTokens: 100_000,
    cacheReadTokens: 1_000_000, cacheWriteTokens: 500_000,
  });
  assert.equal(run.capReached(), null);
});

test('capReached counts cache tokens too, and fires at the default 20M', () => {
  // Under on input and output alone; over once cache is counted — which is
  // exactly the run the cap exists for, since cache reads are most of the
  // traffic on a long director loop.
  const run = cappedRun({}, {
    inputTokens: 2_000_000, outputTokens: 400_000,
    cacheReadTokens: 16_000_000, cacheWriteTokens: 1_600_000,
  });
  const cap = run.capReached();
  assert.ok(cap?.startsWith('TOKEN CAP REACHED'), `got ${cap}`);
  assert.match(cap!, /20\.0M tokens/);
});

test('capReached: the largest finished missions stay under the default', () => {
  // 15.9M tokens, done, $8.55 — a real Fable run from this machine. A cap
  // that would have ended it is a cap set wrong.
  const run = cappedRun({}, { inputTokens: 300_000, outputTokens: 200_000, cacheReadTokens: 15_000_000, cacheWriteTokens: 400_000 });
  assert.equal(run.capReached(), null);
});

test('capReached honours an explicit maxTokens over the default', () => {
  const run = cappedRun({ maxTokens: 1_000_000 }, { inputTokens: 1_200_000 });
  assert.ok(run.capReached()?.startsWith('TOKEN CAP REACHED'));
  const roomy = cappedRun({ maxTokens: 40_000_000 }, { inputTokens: 25_000_000 });
  assert.equal(roomy.capReached(), null);
});

test('the turn cap still wins when turns and tokens are both past their caps', () => {
  const run = cappedRun({ maxTurns: 10, maxTokens: 1_000 }, { inputTokens: 9_000_000 });
  run.turns = 50;
  assert.match(run.capReached()!, /^TURN CAP REACHED/);
});

test('the token cap binds free and unpriced runs, and never a priced one', () => {
  for (const basis of ['free', 'unpriced'] as const) {
    const run = cappedRun({ costBasis: basis }, { inputTokens: 25_000_000 });
    assert.ok(run.capReached()?.startsWith('TOKEN CAP REACHED'), `basis ${basis}`);
  }
  // Priced: dollars are the cap. Under budget, tokens alone end nothing;
  // over budget, it is the budget that speaks.
  const priced = cappedRun({ costBasis: 'priced', budgetUsd: 5 }, { inputTokens: 25_000_000 });
  priced.meta.costUsd = 1;
  assert.equal(priced.capReached(), null);
  priced.meta.costUsd = 5;
  assert.match(priced.capReached()!, /^BUDGET CAP REACHED/);
});

test('budgetLine tells an unmetered director its turn AND token bounds', () => {
  const free = cappedRun({ costBasis: 'free' }).budgetLine();
  assert.match(free, /150 director turns and 20M tokens/);
  const unpriced = cappedRun({ costBasis: 'unpriced' }).budgetLine();
  assert.match(unpriced, /150 director turns and 20M tokens/);
  // A custom cap is quoted as set, not as the default.
  assert.match(cappedRun({ maxTokens: 2_000_000 }).budgetLine(), /2M tokens/);
  // A priced run still speaks in dollars, and says nothing about tokens.
  const priced = cappedRun({ costBasis: 'priced' }).budgetLine();
  assert.match(priced, /^Budget: \$5\.00/);
  assert.doesNotMatch(priced, /tokens/);
});

test('tokenCapLabel rounds to a figure a director can hold in mind', () => {
  assert.equal(tokenCapLabel(20_000_000), '20M tokens');
  assert.equal(tokenCapLabel(5_000_000), '5M tokens');
  assert.equal(tokenCapLabel(1_500_000), '1.5M tokens');
  assert.equal(tokenCapLabel(250_000), '250k tokens');
  assert.equal(tokenCapLabel(400), '400 tokens');
});

test('stopReasonOf names the cap behind a capReached sentence', () => {
  assert.equal(stopReasonOf('BUDGET CAP REACHED: $10.02 of $10.00.'), 'budget');
  assert.equal(stopReasonOf('TURN CAP REACHED: 150 director turns.'), 'turns');
  assert.equal(stopReasonOf('TIME CAP REACHED: 240 minutes.'), 'time');
  assert.equal(stopReasonOf('TOKEN CAP REACHED: 20.1M tokens.'), 'tokens');
});

test('budgetWarnDue: once past the threshold, and only while still under the cap', () => {
  assert.equal(budgetWarnDue(7.9, 10, 80), false);
  assert.equal(budgetWarnDue(8, 10, 80), true);
  assert.equal(budgetWarnDue(9.99, 10, 80), true);
  // At and past the cap the wind-down order speaks instead.
  assert.equal(budgetWarnDue(10, 10, 80), false);
  assert.equal(budgetWarnDue(12, 10, 80), false);
  // No threshold, a nonsensical one, or no cap: nothing to warn about.
  assert.equal(budgetWarnDue(9, 10, undefined), false);
  assert.equal(budgetWarnDue(9, 10, 0), false);
  assert.equal(budgetWarnDue(9, 10, 100), false);
  assert.equal(budgetWarnDue(9, 0, 80), false);
});

test('doneAtCap: budget-stopped with every criterion ticked is done, and nothing else is', () => {
  const budget = { budgetStopped: true, wasInterrupted: false, usageLimited: false };
  assert.equal(doneAtCap(budget, []), true);
  assert.equal(doneAtCap(budget, ['screenshots saved']), false, 'an unticked box is not done');
  assert.equal(doneAtCap(budget, null), false, 'no DONE WHEN section says nothing either way');
  assert.equal(doneAtCap({ ...budget, wasInterrupted: true }, []), false, 'a human stop is not a finish');
  assert.equal(doneAtCap({ ...budget, usageLimited: true }, []), false, 'a usage limit is not a finish');
  assert.equal(doneAtCap({ ...budget, budgetStopped: false }, []), false);
});

// ---------------------------------------------------------------------------
// The reviewer: a read-only worker whose PASS the run cannot be done without
// ---------------------------------------------------------------------------

type ReviewSurface = ToolSurface & {
  meta: RunMeta;
  requestReviewTool(a: { presetId: string; notes?: string }): Promise<string>;
  messageWorkerTool(a: { worker_id: string; message: string }): Promise<string>;
  crewLine(): string;
  settleFinalStatus(): Promise<void>;
  policyFor(agent: string, override?: ToolPolicy): CanUseTool;
  budgetStopped: boolean;
  workers: Map<string, { id: string; status: string; sessionId?: string; costUsd: number; overrides?: any; crewPresetId?: string }>;
  launchWorker(id: string, prompt: string, resume?: string, overrides?: any): { promise?: Promise<Outcome> };
};

/** The crew a human would pick: one required reviewer, read-only. */
function reviewerPreset(over: Partial<CrewPreset> = {}): CrewPreset {
  return {
    id: 'reviewer', name: 'Reviewer', kind: 'reviewer', model: 'opus',
    toolPolicy: 'read-only', requiredForDone: true, brief: 'Review it.',
    ...over,
  };
}

/**
 * A run with a crew, whose workers are simulated. `seen` records what
 * launchWorker passed down, which is how the reviewer's own model and tool
 * policy are checked without an SDK behind them.
 */
/**
 * A folder a review can actually be about: real files, a captured baseline,
 * and one edit since. Reviews are pinned to what changed, so a run whose
 * changes cannot be read is a different test (and there is one below).
 */
async function reviewableFolder(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'crew-'));
  await writeFile(path.join(dir, 'a.txt'), 'before\n');
  await captureBaseline(dir, 'run-1');
  await writeFile(path.join(dir, 'a.txt'), 'after\n');
  return dir;
}

function crewRun(
  crew: CrewPreset[],
  script: (id: string, prompt: string) => Promise<Outcome>,
  over: Partial<RunMeta> = {},
  crewEnv?: Record<string, AgentEnv>,
) {
  const events: Array<{ event: string; data: any }> = [];
  const seen: Array<{ id: string; prompt: string; overrides?: { model?: string; toolPolicy?: ToolPolicy; reason?: string; env?: AgentEnv; nativeCost?: boolean; crewPresetId?: string } }> = [];
  const run = new MissionRun(
    meta({ crew, workerModel: 'sonnet', ...over }),
    (event, data) => events.push({ event, data }), () => {},
    crewEnv ? { ...noopAgentEnv, crew: crewEnv } : noopAgentEnv,
  );
  const t = run as unknown as ReviewSurface;
  t.runWorker = ((id: string, prompt: string, _resume?: string, overrides?: any) => {
    seen.push({ id, prompt, overrides });
    return script(id, prompt);
  }) as ToolSurface['runWorker'];
  return { run, t, events, seen };
}

/** The hash of a run whose folder has no baseline: an empty deck, but a stable one. */
/** What the gate will hash for a folder: the working tree itself, not the deck. */
const fingerprintOf = (folder: string) => changeFingerprint(folder);

test('the reviewer cannot write, edit or run anything — and no other worker in the run is affected', async () => {
  const run = new MissionRun(meta({ folder: '/Users/x/proj' }), () => {}, () => {}, noopAgentEnv);
  const t = run as unknown as ReviewSurface;
  const opts = { signal: new AbortController().signal, toolUseID: 'u1' } as any;
  const ordinary = t.policyFor('worker-1');
  const reviewer = t.policyFor('worker-2', REVIEWER_TOOL_POLICY);

  const inputs: Record<string, Record<string, unknown>> = {
    Write: { file_path: '/Users/x/proj/a.ts', content: 'x' },
    Edit: { file_path: '/Users/x/proj/a.ts', old_string: 'a', new_string: 'b' },
    Bash: { command: 'npm test' },
  };
  for (const toolName of ['Write', 'Edit', 'Bash']) {
    const denied = await reviewer(toolName, inputs[toolName], opts);
    assert.equal(denied?.behavior, 'deny', `${toolName} must be denied for the reviewer`);
    const allowed = await ordinary(toolName, inputs[toolName], opts);
    assert.equal(allowed?.behavior, 'allow', `${toolName} must still be allowed for an ordinary worker`);
  }
  // What it does need is untouched: the diff arrives in its brief, but it can
  // still open the files the diff names.
  assert.equal((await reviewer('Read', { file_path: '/Users/x/proj/a.ts' }, opts))?.behavior, 'allow');
});

test('request_review refuses a run with no crew, and an unknown preset id names the ones there are', async () => {
  const { t: none } = crewRun(
[], slowWorker(1));
  none.meta.crew = undefined;
  assert.match(await none.requestReviewTool({ presetId: 'reviewer' }), /no crew/i);

  const { t, seen } = crewRun(
[reviewerPreset(), reviewerPreset({ id: 'security-review', name: 'Security review' })], slowWorker(1));
  const reply = await t.requestReviewTool({ presetId: 'nobody' });
  assert.match(reply, /No crew preset "nobody"/);
  assert.match(reply, /reviewer, security-review/);
  assert.equal(seen.length, 0, 'a refused review must not spend a worker');
});

test('a review retried on the director\'s provider is the verdict that counts', async () => {
  const folder = await reviewableFolder();
  let attempt = 0;
  const { t } = crewRun(
    [reviewerPreset()],
    async (id, prompt) => {
      attempt += 1;
      if (attempt === 1) {
        // Exactly what askFallback does when the human answers a stall with
        // "retry once on the director's provider": it launches the same brief
        // as a new worker and hands back an error that names it.
        t.launchWorker('worker-2', prompt, undefined, { crewPresetId: 'reviewer', priceRole: 'director' });
        return { report: `${id} stalled on the worker provider`, isError: true, fallbackId: 'worker-2' };
      }
      return { report: 'Read it on the director\'s provider.\nVERDICT: PASS\n- nothing blocking', isError: false };
    },
    { folder },
  );

  const reply = await t.requestReviewTool({ presetId: 'reviewer' });

  // The retry IS the review. Recording the superseded attempt as the preset's
  // FAIL left an approved, passing review unable to satisfy the gate, and
  // asking again went back to the provider that had just stalled.
  assert.equal(t.meta.reviews?.length, 1, 'one verdict for one review, not one per attempt');
  const v = (t.meta.reviews ?? [])[0];
  assert.equal(v.pass, true, 'the retry passed, so the preset has a PASS');
  assert.equal(v.presetId, 'reviewer');
  assert.equal(v.workerId, 'worker-2', 'attributed to the worker that actually produced it');
  assert.match(reply, /PASS/, 'and the director is told the review passed');
  // The gate reads meta.reviews, so nothing is outstanding now.
  assert.deepEqual(reviewBlockers(t.meta.crew, t.meta.reviews, v.diffHash), []);
});

test('a PASS from a review that then broke off does not count', async () => {
  const { t } = crewRun([reviewerPreset()], async () => ({ report: 'account limit\n\nVERDICT: PASS\n- fine', isError: true }), { folder: await reviewableFolder() });
  assert.match(await t.requestReviewTool({ presetId: 'reviewer' }), /VERDICT: FAIL/);
  assert.equal(t.meta.reviews?.[0].pass, false);
  assert.match(t.meta.reviews?.[0].findings ?? '', /ended with an error/);
});

test('a PASS is recorded against the current diff, emitted, and pinned to it', async () => {
  const folder = await reviewableFolder();
  const { run, t, events, seen } = crewRun(
    [reviewerPreset()],
    async () => ({ report: 'I read it all.\nVERDICT: PASS\n- nothing worth blocking on', isError: false }),
    { folder },
  );
  const reply = await t.requestReviewTool({ presetId: 'reviewer', notes: 'look at the gate' });

  assert.match(reply, /VERDICT: PASS/);
  assert.match(reply, /nothing worth blocking on/);
  assert.match(reply, /review last/);

  // The reviewer is an ordinary worker in the worker-N sequence, on its own
  // model, with the read-only policy attached to it alone.
  assert.equal(seen[0].id, 'worker-1');
  assert.equal(seen[0].overrides?.model, 'opus');
  assert.deepEqual(seen[0].overrides?.toolPolicy, REVIEWER_TOOL_POLICY);
  assert.match(seen[0].prompt, /Review it\./);
  assert.match(seen[0].prompt, /look at the gate/, 'the director\'s note reaches the reviewer');

  const v = run.meta.reviews?.[0];
  assert.ok(v, 'the verdict is recorded on the run');
  assert.equal(v!.pass, true);
  assert.equal(v!.presetId, 'reviewer');
  assert.equal(v!.workerId, 'worker-1');
  assert.equal(v!.diffHash, await fingerprintOf(run.meta.folder), 'pinned to the work as it stands now');

  const emitted = events.find((e) => e.event === 'review_verdict');
  assert.ok(emitted, 'review_verdict is emitted');
  assert.equal(emitted!.data.pass, true);
  assert.equal(emitted!.data.name, 'Reviewer');
  assert.equal(emitted!.data.diffHash, await fingerprintOf(run.meta.folder));
});

test('a preset with a provider of its own reviews on that provider; without one it reviews on the workers\'', async () => {
  const reviewerEnv = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9911', ANTHROPIC_API_KEY: 'crew' } as unknown as AgentEnv;
  const pass = async () => ({ report: 'VERDICT: PASS', isError: false });

  const folder = await reviewableFolder();
  const pinned = crewRun(
    [reviewerPreset({ providerId: 'kimi' })], pass, { folder }, { reviewer: reviewerEnv },
  );
  await pinned.t.requestReviewTool({ presetId: 'reviewer' });
  assert.equal(pinned.seen[0].overrides?.env, reviewerEnv, 'the reviewer runs on its preset\'s env');

  // No providerId at all: nothing to resolve, so nothing overrides the role.
  const plain = crewRun([reviewerPreset()], pass, { folder: await reviewableFolder() });
  await plain.t.requestReviewTool({ presetId: 'reviewer' });
  assert.equal(plain.seen[0].overrides?.env, undefined, 'no override means the worker env applies');

  // A providerId that dispatch could NOT resolve — deleted between compose and
  // review — leaves no entry under this preset's id, and must degrade to the
  // worker env rather than strand the run at its last step.
  const gone = crewRun(
    [reviewerPreset({ providerId: 'deleted' })], pass, { folder: await reviewableFolder() }, { 'some-other-preset': reviewerEnv },
  );
  const reply = await gone.t.requestReviewTool({ presetId: 'reviewer' });
  assert.equal(gone.seen[0].overrides?.env, undefined, 'an absent id falls back, it does not fail');
  assert.match(reply, /VERDICT: PASS/, 'the review still happens');
});

test('a report with no verdict line is recorded as a FAIL, and the director is told so', async () => {
  const { run, t, events } = crewRun(
    [reviewerPreset()],
    async () => ({ report: 'Looks broadly fine to me, I suppose.', isError: false }),
    { folder: await reviewableFolder() },
  );
  const reply = await t.requestReviewTool({ presetId: 'reviewer' });
  assert.match(reply, /NO VERDICT/);
  assert.match(reply, /recorded as a FAIL/i);
  assert.equal(run.meta.reviews?.[0].pass, false);
  assert.match(run.meta.reviews![0].findings, /never stated a verdict/);
  assert.equal(events.find((e) => e.event === 'review_verdict')!.data.pass, false);
});

test('the gate: a required reviewer that never passed keeps the run out of "done"', async () => {
  const { run, t, events } = crewRun(
[reviewerPreset()], slowWorker(1));
  run.meta.status = 'done';
  await t.settleFinalStatus();
  assert.equal(run.meta.status, 'interrupted');
  const ev = events.find((e) => e.event === 'mission_unreviewed');
  assert.ok(ev, 'mission_unreviewed says which reviewer and why');
  assert.equal(ev!.data.blockers[0].reason, 'missing');
  assert.match(ev!.data.text, /not done/);
});

test('the gate opens on a PASS pinned to the diff the run ends with, and shuts again if it goes stale', async () => {
  const folder = await reviewableFolder();
  const { run, t, events } = crewRun([reviewerPreset()], slowWorker(1), { folder });
  const pinned = await fingerprintOf(folder);
  assert.ok(pinned, 'the folder has a readable fingerprint');
  run.meta.reviews = [{
    presetId: 'reviewer', name: 'Reviewer', pass: true, findings: '', diffHash: pinned,
    workerId: 'worker-1', at: Date.now(),
  }];
  run.meta.status = 'done';
  await t.settleFinalStatus();
  assert.equal(run.meta.status, 'done');
  assert.equal(events.filter((e) => e.event === 'mission_unreviewed').length, 0);

  // The same PASS against a diff that has since moved on is not consent.
  run.meta.reviews![0].diffHash = 'a-diff-that-no-longer-exists';
  run.meta.status = 'done';
  await t.settleFinalStatus();
  assert.equal(run.meta.status, 'interrupted');
  assert.equal(events.find((e) => e.event === 'mission_unreviewed')!.data.blockers[0].reason, 'stale');
});

test('a run stopped at its cap with every box ticked is still not done without its required PASS', async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'foreman-gate-'));
  await mkdir(path.join(folder, '.foreman'), { recursive: true });
  await writeFile(path.join(folder, '.foreman', 'MISSION.md'), '# M\n\n## DONE WHEN\n- [x] it works\n');
  try {
    for (const crew of [[reviewerPreset()], []]) {
      const { run, t, events } = crewRun(crew, slowWorker(1), { folder });
      run.meta.status = 'interrupted';
      t.budgetStopped = true;
      await t.settleFinalStatus();
      if (crew.length) {
        assert.equal(run.meta.status, 'interrupted', 'no PASS, no promotion at the cap');
        assert.ok(events.some((e) => e.event === 'mission_unreviewed'));
        assert.ok(!events.some((e) => e.event === 'mission_done_at_cap'));
      } else {
        assert.equal(run.meta.status, 'done', 'without a required reviewer the cap rule is unchanged');
        assert.ok(events.some((e) => e.event === 'mission_done_at_cap'));
      }
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('renderDeckDiff cuts a large diff and says it did', () => {
  const file = (p: string, diff: string) => ({ path: p, status: 'modified' as const, additions: 1, deletions: 0, diff });
  const small = renderDeckDiff({ files: [file('a.ts', '+one')], totals: { files: 1, additions: 1, deletions: 0 } } as any);
  assert.equal(small.truncated, false);
  assert.match(small.diff, /--- a\.ts \(modified \+1 -0\)\n\+one/);

  const big = renderDeckDiff({ files: [file('a.ts', 'x'.repeat(200)), file('b.ts', 'y')], totals: { files: 2, additions: 2, deletions: 0 } } as any, 100);
  assert.equal(big.truncated, true, 'the reviewer must be told it is not seeing everything');
  // A file the deck itself already cut counts as truncated too.
  const perFile = renderDeckDiff({
    files: [{ ...file('a.ts', '+one'), truncated: true }], totals: { files: 1, additions: 1, deletions: 0 },
  } as any);
  assert.equal(perFile.truncated, true);
});

test('the charter tells the director to review last, and names the tool', () => {
  assert.match(DIRECTOR_CHARTER, /request_review/);
  assert.match(DIRECTOR_CHARTER, /review last/);
});

// --- what the codex review of this branch found, and what now holds -------

test('the fingerprint is of the work, not of the deck that displays it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fingerprint-'));
  // The deck stops at 200 files and carries no binary content, so a hash
  // derived from it would be blind to both of these.
  for (let i = 0; i < 250; i++) await writeFile(path.join(dir, `f${i}.txt`), `file ${i}\n`);
  await writeFile(path.join(dir, 'image.bin'), Buffer.from([0, 1, 2, 3]));
  const first = await changeFingerprint(dir);
  assert.ok(first);

  await writeFile(path.join(dir, 'f240.txt'), 'changed well past the deck cap\n');
  const afterLateFile = await changeFingerprint(dir);
  assert.notEqual(afterLateFile, first, 'a change beyond the deck cap moves the fingerprint');

  await writeFile(path.join(dir, 'image.bin'), Buffer.from([9, 9, 9, 9]));
  const afterBinary = await changeFingerprint(dir);
  assert.notEqual(afterBinary, afterLateFile, 'and so does a swapped binary of the same size');

  // Foreman's own directory is not the work under review.
  await mkdir(path.join(dir, '.foreman'), { recursive: true });
  await writeFile(path.join(dir, '.foreman', 'MISSION.md'), 'churn\n');
  assert.equal(await changeFingerprint(dir), afterBinary, '.foreman does not move it');
});

test('a run whose changes cannot be shown gets no review, rather than a review of nothing', async () => {
  // No baseline captured: deckFor answers with an empty deck instead of
  // throwing, which used to look exactly like "nothing changed".
  const folder = await mkdtemp(path.join(os.tmpdir(), 'nobaseline-'));
  await writeFile(path.join(folder, 'a.txt'), 'work happened here\n');
  const { t, seen } = crewRun([reviewerPreset()], async () => ({ report: 'VERDICT: PASS', isError: false }), { folder });
  const reply = await t.requestReviewTool({ presetId: 'reviewer' });
  assert.match(reply, /no baseline/i);
  assert.equal(seen.length, 0, 'and no worker is spent reviewing an empty diff');
});

test('a reviewer stays read-only when the director follows up on it', async () => {
  const folder = await reviewableFolder();
  const { t, seen } = crewRun([reviewerPreset()], async () => ({ report: 'VERDICT: FAIL\n- one thing', isError: false }), { folder });
  await t.requestReviewTool({ presetId: 'reviewer' });
  const first = seen[0].overrides;
  assert.ok(first?.toolPolicy, 'the review ran under the reviewer policy');

  // message_worker resumes the same agent; without its overrides it would come
  // back as an ordinary worker that can write, wearing the reviewer's id.
  const w = t.workers.get('worker-1')!;
  w.sessionId = 'session-1';
  w.status = 'done';
  await t.messageWorkerTool({ worker_id: 'worker-1', message: 'what exactly did you mean?' });
  assert.deepEqual(seen[1].overrides?.toolPolicy, first!.toolPolicy, 'the follow-up keeps the read-only policy');
  assert.equal(seen[1].overrides?.model, first!.model, 'and the preset\'s model');
});

test('a reviewer on its own priced provider has its dollars counted', async () => {
  const reviewerEnv = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9911' } as unknown as AgentEnv;
  const folder = await reviewableFolder();
  const pass = async () => ({ report: 'VERDICT: PASS', isError: false });

  // Workers on a free server, reviewer on a paid provider of its own: its
  // bill arrives whatever the workers cost, so the cap has to see it.
  const priced = new MissionRun(
    meta({ crew: [reviewerPreset({ providerId: 'openai' })], workerModel: 'sonnet', folder }),
    () => {}, () => {},
    { ...noopAgentEnv, crew: { reviewer: reviewerEnv } },
    {}, { director: 'free', worker: 'free', crew: { reviewer: { basis: 'priced', native: true } } },
  );
  const seen: any[] = [];
  (priced as any).runWorker = (id: string, prompt: string, _r?: string, overrides?: any) => {
    seen.push(overrides); return pass();
  };
  await (priced as unknown as ReviewSurface).requestReviewTool({ presetId: 'reviewer' });
  assert.equal(seen[0].nativeCost, true, 'the reviewer\'s spend is counted as real money');

  // The same preset on a free provider is not suddenly priced.
  const free = new MissionRun(
    meta({ crew: [reviewerPreset({ providerId: 'ollama' })], workerModel: 'sonnet', folder }),
    () => {}, () => {},
    { ...noopAgentEnv, crew: { reviewer: reviewerEnv } },
    {}, { director: 'free', worker: 'free', crew: { reviewer: { basis: 'free', native: true } } },
  );
  const seenFree: any[] = [];
  (free as any).runWorker = (id: string, prompt: string, _r?: string, overrides?: any) => {
    seenFree.push(overrides); return pass();
  };
  await (free as unknown as ReviewSurface).requestReviewTool({ presetId: 'reviewer' });
  assert.equal(seenFree[0].nativeCost, false);
});

test('the director is told which reviews it must get, by id', () => {
  const run = new MissionRun(
    meta({ crew: [reviewerPreset(), reviewerPreset({ id: 'security-review', name: 'Security review', requiredForDone: false })] }),
    () => {}, () => {}, noopAgentEnv,
  );
  const line = (run as unknown as ReviewSurface).crewLine();
  assert.match(line, /reviewer — Reviewer \(opus\): REQUIRED/);
  assert.match(line, /security-review — Security review \(opus\): optional/);
  assert.match(line, /request_review/, 'and how to call for one');
  assert.match(line, /stale/, 'and that changing things afterwards undoes it');

  // A run with no crew says nothing at all, rather than an empty heading.
  const bare = new MissionRun(meta(), () => {}, () => {}, noopAgentEnv);
  assert.equal((bare as unknown as ReviewSurface).crewLine(), '');
});

test('a commit is a change: a PASS does not survive one', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'committed-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'me@example.com');
  git('config', 'user.name', 'Me');
  await writeFile(path.join(dir, 'a.txt'), 'first\n');
  git('add', '-A'); git('commit', '-q', '-m', 'one');

  const reviewed = await changeFingerprint(dir);
  assert.ok(reviewed);

  // The director keeps working and commits. `git diff HEAD` is empty again —
  // which is exactly how a stale PASS used to look current.
  await writeFile(path.join(dir, 'a.txt'), 'second\n');
  git('add', '-A'); git('commit', '-q', '-m', 'two');
  assert.notEqual(await changeFingerprint(dir), reviewed, 'the committed change moves the fingerprint');
});

test('a reviewer resumed after a restart is rebuilt from the crew, not as a plain worker', async () => {
  const folder = await reviewableFolder();
  // A run that came back from disk: the worker record survived, the live
  // overrides (which hold a credential) did not.
  const { t, seen } = crewRun([reviewerPreset()], async () => ({ report: 'VERDICT: PASS', isError: false }), {
    folder,
    workers: [{ id: 'worker-1', status: 'done', costUsd: 0.1, task: 'review', sessionId: 'session-1', crewPresetId: 'reviewer' }],
  });
  await t.messageWorkerTool({ worker_id: 'worker-1', message: 'one more question' });
  assert.ok(seen[0].overrides?.toolPolicy, 'the rebuilt launch is still read-only');
  assert.equal(seen[0].overrides?.model, 'opus', 'and still on the preset\'s model');
  assert.equal(seen[0].overrides?.crewPresetId, 'reviewer');
});

test('a paid reviewer makes the run priced before it runs, so the cap is live', async () => {
  const folder = await reviewableFolder();
  const events: Array<{ event: string; data: any }> = [];
  const run = new MissionRun(
    meta({ crew: [reviewerPreset({ providerId: 'openai' })], workerModel: 'sonnet', folder, costBasis: 'free' }),
    (event, data) => events.push({ event, data }), () => {},
    { ...noopAgentEnv, crew: { reviewer: {} as AgentEnv } },
    {}, { director: 'free', worker: 'free', crew: { reviewer: { basis: 'priced', native: true } } },
  );
  (run as any).runWorker = async () => ({ report: 'VERDICT: PASS', isError: false });
  await (run as unknown as ReviewSurface).requestReviewTool({ presetId: 'reviewer' });

  assert.equal(run.meta.costBasis, 'priced', 'the run is priced from the moment the paid reviewer starts');
  assert.equal(run.meta.metered, true, 'so enforceBudget and capReached stop standing down');
  const said = events.find((e) => e.event === 'settings_changed');
  assert.match(said!.data.changes[0], /dollar cap is live/, 'and the change is announced, not silent');
});

test('a reviewer on its own paid provider is charged once, not twice', async () => {
  const folder = await reviewableFolder();
  // Workers with a published rate card AND a reviewer billing in dollars: the
  // tokens used to be priced at the worker's rates and the SDK's dollars added
  // on top, charging the same review twice and stopping runs early.
  const run = new MissionRun(
    meta({ crew: [reviewerPreset({ providerId: 'openai' })], workerModel: 'sonnet', folder, budgetUsd: 5 }),
    () => {}, () => {},
    { ...noopAgentEnv, crew: { reviewer: {} as AgentEnv } },
    { worker: { inputPerMTok: 1000, outputPerMTok: 1000 } as any },
    { director: 'priced', worker: 'priced', crew: { reviewer: { basis: 'priced', native: true } } },
  );
  (run as any).runWorker = async (_id: string, _p: string, _r: string | undefined, overrides: any) => {
    (run as any).addUsage({ input_tokens: 1_000_000, output_tokens: 1_000_000 }, overrides?.priceRole ?? 'worker', overrides?.nativeCost === true);
    (run as any).addCost(0.25, overrides?.priceRole ?? 'worker', overrides?.nativeCost === true);
    return { report: 'VERDICT: PASS', isError: false };
  };
  await (run as unknown as ReviewSurface).requestReviewTool({ presetId: 'reviewer' });
  assert.equal(run.meta.costUsd, 0.25, 'the provider\'s own figure, and only that');
});

test('a priced reviewer on another server is not treated as a native bill, and never drives the browser', async () => {
  const folder = await reviewableFolder();
  // Priced, but not Anthropic's: the SDK's dollar figure is not the bill,
  // its tokens at that server's rates are. Counting both is how a review gets charged twice.
  const elsewhere = new MissionRun(
    meta({ crew: [reviewerPreset({ providerId: 'kimi' })], workerModel: 'sonnet', folder, browserTools: true, costBasis: 'free' }),
    () => {}, () => {},
    { ...noopAgentEnv, crew: { reviewer: {} as AgentEnv } },
    {}, { director: 'free', worker: 'free', crew: { reviewer: { basis: 'priced', native: false } } },
  );
  const seen: any[] = [];
  (elsewhere as any).runWorker = (_i: string, _p: string, _r: string | undefined, o: any) => {
    seen.push(o); return Promise.resolve({ report: 'VERDICT: PASS', isError: false });
  };
  await (elsewhere as unknown as ReviewSurface).requestReviewTool({ presetId: 'reviewer' });
  assert.equal(seen[0].nativeCost, false, 'that bill is not the SDK\'s figure');
  assert.equal(elsewhere.meta.costBasis, 'priced', 'but it is still real money, so the cap is live');
  assert.equal(seen[0].noBrowser, true, 'and a read-only reviewer is given no browser to click with');

  // A specialist that is meant to run things keeps the browser.
  const specialist = new MissionRun(
    meta({ crew: [reviewerPreset({ id: 'runner', toolPolicy: 'default' })], workerModel: 'sonnet', folder, browserTools: true }),
    () => {}, () => {}, noopAgentEnv,
  );
  const seenTwo: any[] = [];
  (specialist as any).runWorker = (_i: string, _p: string, _r: string | undefined, o: any) => {
    seenTwo.push(o); return Promise.resolve({ report: 'VERDICT: PASS', isError: false });
  };
  await (specialist as unknown as ReviewSurface).requestReviewTool({ presetId: 'runner' });
  assert.equal(seenTwo[0].noBrowser, false);
});

test('a reviewer on another server is not priced with the workers\' rate card, and keeps its limits on a retry', async () => {
  const folder = await reviewableFolder();
  const run = new MissionRun(
    meta({ crew: [reviewerPreset({ providerId: 'kimi' })], workerModel: 'sonnet', folder, browserTools: true }),
    () => {}, () => {},
    { ...noopAgentEnv, crew: { reviewer: {} as AgentEnv } },
    { worker: { inputPerMTok: 1000, outputPerMTok: 1000 } as any },
    { director: 'priced', worker: 'priced', crew: { reviewer: { basis: 'priced', native: false } } },
  );
  const seen: any[] = [];
  (run as any).runWorker = (_i: string, _p: string, _r: string | undefined, o: any) => {
    seen.push(o);
    (run as any).addUsage({ input_tokens: 1_000_000, output_tokens: 1_000_000 }, o?.priceRole ?? 'worker',
      o?.nativeCost === true || o?.ownProvider === true);
    return Promise.resolve({ report: 'VERDICT: FAIL\n- no', isError: false });
  };
  await (run as unknown as ReviewSurface).requestReviewTool({ presetId: 'reviewer' });
  assert.equal(seen[0].ownProvider, true);
  assert.equal(run.meta.costUsd, 0, 'the workers\' rates do not describe another endpoint\'s tokens');
  assert.ok((run.meta.usage?.inputTokens ?? 0) > 0, 'but the tokens are still counted');
});

test('an unreadable directory is not an empty one', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'unreadable-'));
  await writeFile(path.join(dir, 'visible.txt'), 'hello\n');
  const closed = path.join(dir, 'closed');
  await mkdir(closed, { recursive: true });
  await writeFile(path.join(closed, 'secret.txt'), 'work\n');
  const before = await changeFingerprint(dir);
  assert.ok(before);

  // chmod 000: the walk cannot see inside, and must say so rather than
  // hashing the part of the tree it managed to read.
  execFileSync('chmod', ['000', closed]);
  try {
    assert.equal(await changeFingerprint(dir), null, 'cannot verify, so no fingerprint');
  } finally {
    execFileSync('chmod', ['755', closed]);
  }
});

// ---------------------------------------------------------------------------
// Rounds of review: what the next one is given, and when the human is asked
// ---------------------------------------------------------------------------

const failing = async (): Promise<Outcome> => ({ report: 'VERDICT: FAIL\n- SERIOUS: a.txt:1 is wrong', isError: false });
const review = (t: ReviewSurface) => t.requestReviewTool({ presetId: 'reviewer' });
type Answering = { answerQuestion(id: string, text: string): boolean };

/** Two failed reviews, then a third whose question is left open. */
async function thirdFail(over: Partial<RunMeta> = {}) {
  const c = crewRun([reviewerPreset()], failing, { folder: await reviewableFolder(), askTimeoutMs: 60_000, ...over });
  await review(c.t);
  await review(c.t);
  assert.ok(!c.events.some((e) => e.event === 'question'), 'two are the crew\'s own business');
  const third = review(c.t);
  while (!c.events.some((e) => e.event === 'question')) await new Promise((r) => setTimeout(r, 5));
  const q = c.events.find((e) => e.event === 'question')!.data;
  return { ...c, third, q, answer: (text: string) => (c.run as unknown as Answering).answerQuestion(q.id, text) };
}

test('the next review is given what the last one found', async () => {
  const { t, seen } = crewRun([reviewerPreset()], failing, { folder: await reviewableFolder() });
  await review(t);
  await review(t);
  assert.ok(!/previous-findings/.test(seen[0].prompt));
  assert.match(seen[1].prompt, /<previous-findings>\n- SERIOUS: a\.txt:1 is wrong/);
});

test('after three reviews without a PASS the human is asked; accepting opens the gate for that version, without a PASS', async () => {
  const { run, t, third, q, answer } = await thirdFail();
  assert.equal(q.options.length, 3);
  assert.match(q.question, /a\.txt:1 is wrong/);
  answer(q.options[1]);
  assert.match(await third, /^=== FOREMAN — THE HUMAN DECIDED ===\nThe human ACCEPTED this version/, 'before the reviewer\'s words, not among them');
  assert.ok(run.meta.reviews!.every((v) => !v.pass));

  run.meta.status = 'done';
  await t.settleFinalStatus();
  assert.equal(run.meta.status, 'done');

  await writeFile(path.join(run.meta.folder, 'a.txt'), 'later\n');
  await t.settleFinalStatus();
  assert.equal(run.meta.status, 'interrupted', 'work done after it is not covered');
});

test('continuing passes the human\'s words on and gives three more rounds', async () => {
  const { t, events, third, answer } = await thirdFail();
  answer('accept once a.txt is fixed');
  assert.match(await third, /In their words: accept once a\.txt is fixed/);
  await review(t);
  await review(t);
  assert.equal(events.filter((e) => e.event === 'question').length, 1);
});

test('stopping, or nobody answering, interrupts the run and never finishes it', async () => {
  const stopped = await thirdFail();
  stopped.answer('Stop');
  assert.match(await stopped.third, /being stopped/);
  const silent = await thirdFail({ askTimeoutMs: 20 });
  await silent.third;
  assert.ok(silent.events.some((e) => e.event === 'question_timeout'));
  for (const { run, events } of [stopped, silent]) {
    assert.equal((run as unknown as { wasInterrupted: boolean }).wasInterrupted, true);
    assert.ok(events.some((e) => e.event === 'mission_unreviewed'));
    assert.ok(!run.meta.reviews!.some((v) => v.accepted));
  }
});

test('an optional reviewer never holds the run, so nobody is asked about it', async () => {
  const { t, events } = crewRun([reviewerPreset({ requiredForDone: false })], failing, { folder: await reviewableFolder() });
  for (let i = 0; i < 4; i++) assert.match(await review(t), /optional/);
  assert.ok(!events.some((e) => e.event === 'question'));
});

test('the Stop button takes the question back: a late answer accepts nothing, and it is asked again after a resume', async () => {
  const { run, t, events, third, q } = await thirdFail();
  await (run as unknown as { interrupt(): Promise<void> }).interrupt();
  assert.match(await third, /being stopped/);
  assert.equal((run as unknown as Answering).answerQuestion(q.id, q.options[1]), false);
  assert.ok(events.some((e) => e.event === 'question_answered' && e.data.withdrawn));
  assert.ok(!run.meta.reviews!.some((v) => v.accepted || v.asked));

  // The same record in a new process, as a resume has it.
  const again = crewRun([reviewerPreset()], failing, { folder: run.meta.folder, reviews: run.meta.reviews, askTimeoutMs: 20 });
  await review(again.t);
  assert.ok(again.events.some((e) => e.event === 'question'), 'the human never answered, so they are asked at the next FAIL');
  void t;
});

test('a run stopped during its third review asks nothing', async () => {
  let release = () => {};
  let n = 0;
  const c = crewRun([reviewerPreset()], async () => {
    if (++n === 3) await new Promise<void>((r) => { release = r; });
    return failing();
  }, { folder: await reviewableFolder() });
  await review(c.t);
  await review(c.t);
  const third = review(c.t);
  while (n < 3) await new Promise((r) => setTimeout(r, 5));
  await (c.run as unknown as { interrupt(): Promise<void> }).interrupt();
  release();
  assert.match(await third, /being stopped/);
  assert.ok(!c.events.some((e) => e.event === 'question'));
});

test('a cut-off call takes its question back without stopping the run', async () => {
  const c = crewRun([reviewerPreset()], failing, { folder: await reviewableFolder(), askTimeoutMs: 60_000 });
  await review(c.t);
  await review(c.t);
  const stop = new AbortController();
  const third = (c.t as unknown as { requestReviewTool(a: object, s: AbortSignal): Promise<string> })
    .requestReviewTool({ presetId: 'reviewer' }, stop.signal);
  while (!c.events.some((e) => e.event === 'question')) await new Promise((r) => setTimeout(r, 5));
  stop.abort();
  await third;
  assert.equal((c.run as unknown as { wasInterrupted: boolean }).wasInterrupted, false);
  assert.ok(!c.run.pendingQuestionIds.length);
});

test('reviews that break off are not failures of the work', async () => {
  const { run, t, events } = crewRun([reviewerPreset()], async () => ({ report: 'provider error', isError: true }), { folder: await reviewableFolder() });
  for (let i = 0; i < 4; i++) assert.match(await review(t), /broke off/);
  assert.ok(run.meta.reviews!.every((v) => v.brokeOff && !v.pass));
  assert.ok(!events.some((e) => e.event === 'question'));
});
