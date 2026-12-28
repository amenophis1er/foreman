/**
 * The rules for a worker that is Codex itself: what its calls are translated
 * to, and that anything leaving the folder or the sandbox is refused without
 * a card. The real makePolicy is behind it, so these are the mission's rules.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { codexGate, patchTargets, type CodexCall } from './codex-gate.js';
import { makePolicy, type PendingPermission } from './policy.js';
import type { ToolPolicy } from './types.js';

const FOLDER = '/Users/x/proj';
const patch = (...lines: string[]) => ['*** Begin Patch', ...lines, '*** End Patch'].join('\n');

function gate(opts: { toolPolicy?: ToolPolicy; roots?: string[]; answer?: 'allow' | 'deny'; autoAllowReadOnly?: boolean } = {}) {
  const allowedRoots = new Set(opts.roots);
  const cards: { toolName: string; input: Record<string, unknown> }[] = [];
  const denied: string[] = [];
  const pending = new Map<string, PendingPermission>();
  const ask = codexGate({
    folder: FOLDER, allowedRoots,
    policy: (shellCwd) => makePolicy('worker-1', FOLDER, new Set(), allowedRoots, {
      onAutoAllow: () => {},
      onAsk: (_a, _id, req) => { cards.push(req); },
      register: (id, p) => {
        pending.set(id, p);
        if (opts.answer) p.resolve(opts.answer === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: 'no' });
      },
      unregister: (id) => pending.delete(id),
    }, { toolPolicy: opts.toolPolicy, autoAllowReadOnly: opts.autoAllowReadOnly, shellCwd }),
    onDeny: (tool) => denied.push(tool),
  });
  const call = (tool: string, input: Record<string, unknown>, source: CodexCall['source'] = 'agent', signal = new AbortController().signal) =>
    ask({ id: 'c1', source, tool, input }, { signal });
  return {
    call, cards, denied, pending,
    bash: (command: string, cwd = FOLDER) => call('Bash', { command, cwd }),
    edit: (text: string, cwd = FOLDER) => call('apply_patch', { command: text, cwd }),
  };
}
const reason = (d: { decision: string; reason?: string }) => { assert.equal(d.decision, 'deny'); return d.reason ?? ''; };

test('a patch names every file it touches, resolved against its own directory', () => {
  assert.deepEqual(patchTargets(patch(
    '*** Add File: a.ts', '+x', '*** Update File: ../b.ts', '*** Move to: /etc/c.ts', '@@', '-x', '+y', '*** Delete File: d.ts',
  ), '/w/sub'), [
    { tool: 'Write', path: '/w/sub/a.ts' }, { tool: 'Edit', path: '/w/b.ts' },
    { tool: 'Edit', path: '/etc/c.ts' }, { tool: 'Edit', path: '/w/sub/d.ts' },
  ]);
});

test('a patch that cannot be read with certainty is not guessed at', () => {
  assert.equal(patchTargets('', '/w'), null);
  assert.equal(patchTargets(patch('+x'), '/w'), null);
  assert.equal(patchTargets(patch('*** Add File: a', '+x', '*** Copy File: ../b'), '/w'), null);
  assert.deepEqual(patchTargets(patch('  *** Add File: ../x\r', '+x'), '/w'), [{ tool: 'Write', path: '/x' }], 'indented, with CRLF');
  for (const hidden of ['\u0085', '\u200b', '\u0001', '\ufeff']) {
    const t = patchTargets(patch('*** Add File: ok', '+x', `${hidden}*** Delete File: b`), '/w');
    assert.ok(t === null || t.some((f) => f.path === '/w/b'), `a header behind ${JSON.stringify(hidden)} is seen or refused`);
  }
  assert.equal(patchTargets(patch('*** Add File:  .foreman/x', '+x'), '/w'), null, 'the space is part of the name to Codex');
  assert.equal(patchTargets(patch('*** Add File: ../w\ufeff', '+x'), '/w')?.[0].path, '/w\ufeff', 'part of the name to Codex, so not /w itself');
  assert.equal(patchTargets(patch('*** Environment ID: x', '*** Add File: a', '+x'), '/w'), null);
  assert.equal(patchTargets(patch('*** Update File: a.md', '@@', ' *** a note ***', '+y'), '/w')?.length, 1, 'text is not a header');
});

test('an edit inside the folder is allowed; one file outside refuses the whole patch, with no card', async () => {
  const g = gate();
  assert.equal((await g.edit(patch('*** Add File: src/a.ts', '+x'))).decision, 'allow');
  assert.equal((await g.edit(patch('*** Update File: ../a.ts', '+x'), `${FOLDER}/src`)).decision, 'allow', 'relative to its cwd');
  for (const p of ['../x', '/etc/hosts', '/Users/x/proj-backup/a']) {
    assert.match(reason(await g.edit(patch('*** Add File: ok.ts', '+x', `*** Add File: ${p}`, '+x'))), /outside the mission folder/);
  }
  assert.match(reason(await g.edit(patch('*** Update File: a.ts', '*** Move to: ../a.ts'))), /outside/);
  assert.match(reason(await g.edit(patch('*** Add File: /tmp/a', '+x'))), /\.foreman\/work/, 'a temp path is redirected');
  assert.match(reason(await g.edit('nonsense')), /could not be read/);
  assert.equal(g.cards.length, 0);
  assert.equal(g.denied.length, 6);
});

test('a folder already granted for the run counts as inside', async () => {
  const g = gate({ roots: ['/Users/x/other'] });
  assert.equal((await g.edit(patch('*** Add File: /Users/x/other/a', '+x'))).decision, 'allow');
  assert.equal((await g.bash('touch a', '/Users/x/other')).decision, 'allow');
});

test('the project\'s rules for Write and Edit hold for a patch', async () => {
  const noEdit = gate({ toolPolicy: { Edit: 'deny' } });
  assert.equal((await noEdit.edit(patch('*** Add File: a', '+x'))).decision, 'allow');
  assert.match(reason(await noEdit.edit(patch('*** Add File: a', '+x', '*** Delete File: b'))), /Edit is denied/);
  const asks = gate({ toolPolicy: { Write: 'ask' }, answer: 'allow' });
  assert.equal((await asks.edit(patch('*** Add File: .foreman/n', '+x', '*** Add File: a', '+x', '*** Add File: b', '+x'))).decision, 'allow');
  assert.equal(asks.cards.length, 1, 'one card for the patch');
  assert.equal(asks.cards[0].input.file_path, `${FOLDER}/a`, 'not the mission file, which would be waved through');
  const refused = gate({ toolPolicy: { Write: 'ask' }, answer: 'deny' });
  assert.equal(reason(await refused.edit(patch('*** Add File: a', '+x'))), 'no');
});

test('a patch that also changes Claude\'s settings is asked about, wherever it stands in the patch', async () => {
  const g = gate({ answer: 'deny' });
  assert.equal(reason(await g.edit(patch('*** Add File: a', '+x', '*** Add File: .claude/settings.local.json', '+{}'))), 'no');
  assert.equal(g.cards[0].input.file_path, `${FOLDER}/.claude/settings.local.json`);
});

test('leaving the sandbox is refused, for any tool and whatever the policy, with no card', async () => {
  const g = gate({ toolPolicy: { Bash: 'allow', Write: 'allow', Edit: 'allow' } });
  for (const [tool, input] of [
    ['Bash', { command: 'git commit -m x', cwd: FOLDER, runs: '/bin/zsh -lc x' }],
    ['apply_patch', {}], ['apply_patch', { command: patch('*** Add File: a', '+x'), cwd: FOLDER }],
  ] as const) assert.match(reason(await g.call(tool, { ...input, outsideSandbox: true })), /outside its sandbox/);
  assert.equal(g.cards.length, 0);
});

test('a shell command is judged from the directory it names', async () => {
  const g = gate();
  assert.equal((await g.bash('npm test')).decision, 'allow');
  assert.equal((await g.bash('touch ../a', `${FOLDER}/sub`)).decision, 'allow');
  assert.match(reason(await g.bash('touch ../a')), /outside the mission folder/);
  assert.match(reason(await g.bash('touch a', '/Users/x')), /outside the mission folder/);
  assert.match(reason(await g.bash('echo x > /tmp/a')), /\.foreman\/work/);
  await g.bash('cd sub && ls');
  assert.match(reason(await g.bash('touch ../a')), /outside/, 'an earlier cd does not carry over');
  assert.match(reason(await g.call('Bash', { command: 'ls' })), /could not be checked/);
  assert.equal(g.cards.length, 0);
  assert.match(reason(await gate({ toolPolicy: { Bash: 'deny' } }).bash('ls')), /Bash is denied/);
});

test('Foreman\'s own tool passes, reads pass, and an unknown tool is refused', async () => {
  const g = gate({ toolPolicy: { WebFetch: 'deny' } });
  assert.equal((await g.call('report_progress', { status: 'x' }, 'app')).decision, 'allow');
  const strict = gate({ toolPolicy: { WebSearch: 'deny' }, autoAllowReadOnly: false });
  assert.equal((await strict.call('update_plan', { plan: [] })).decision, 'allow');
  assert.equal(strict.cards.length, 0, 'its plan is not worth a card');
  for (const more of [{}, { open: [] }, { image_query: [] }]) {
    assert.match(reason(await strict.call('webrun', { search_query: [], ...more })), /WebSearch is denied/, 'a search with something else is still a search');
  }
  assert.equal((await g.call('view_image', { path: 'a.png' })).decision, 'allow');
  assert.equal((await g.call('webrun', { search_query: [{ q: 'x' }], response_length: 'short' })).decision, 'allow');
  assert.match(reason(await g.call('webrun', { open: [{ ref_id: 'https://x' }] })), /WebFetch is denied/);
  for (const t of ['report_progress', 'mcp__foreman__finish', 'spawn_agent', 'request_permissions', 'constructor']) {
    assert.match(reason(await g.call(t, {})), /not a tool this worker may use/);
  }
});

test('a card still open when the worker is stopped is taken back', async () => {
  const g = gate({ toolPolicy: { Bash: 'ask' } });
  const stop = new AbortController();
  const answer = g.call('Bash', { command: 'ls', cwd: FOLDER }, 'agent', stop.signal);
  await new Promise((r) => setImmediate(r));
  assert.equal(g.pending.size, 1);
  stop.abort();
  assert.match(reason(await answer), /interrupted/);
  assert.equal(g.pending.size, 0);
});
