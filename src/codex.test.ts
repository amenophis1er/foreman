/** What Foreman asks of the installed Codex, and that it never opens its login. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { chmod, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { codexHomeUsed, codexStatus, codexStatusSoon } from './codex.js';
import { checkConnection } from './connection-health.js';
import { providerEnv, resolveProvider } from './provider.js';
import type { Yoke } from './yoke-worker.js';

const dir = () => mkdtemp(path.join(os.tmpdir(), 'foreman-codex-'));
const CAN = { gate: 'every-call', readOnly: true, mcpServers: true, send: true };

/** A yoke whose Codex is `found`. */
function fake(found: Partial<Awaited<ReturnType<Yoke['detect']>>[number]> | null = {}) {
  const asked: string[] = [];
  const load = async (): Promise<Yoke> => ({
    detect: async ({ env }) => {
      asked.push(env.CODEX_HOME!);
      return found ? [{ id: 'codex', path: '/none', version: '0.2', testedVersion: '0.2', versionIs: 'tested', signedIn: true, can: CAN, ...found }] : [];
    },
    runner: () => ({ run: () => { throw new Error('not run'); }, models: async () => [{ id: 'gpt-a' }] }),
  });
  return { load, asked };
}

test('a Codex that cannot be used says why', async () => {
  const why = async (found: Parameters<typeof fake>[0]) => {
    const { state, detail } = await codexStatus(await dir(), { load: fake(found).load });
    return `${state}: ${detail}`;
  };
  assert.match(await why(null), /^no-codex: .*not installed/);
  assert.match(await why({ version: '0.1', can: { ...CAN, gate: 'partial' } }), /^no-codex: Codex 0\.1 .*update it to 0\.2/);
  assert.match(await why({ can: { gate: 'every-call' } }), /^no-codex: .*too old/);
  assert.match(await why({ signedIn: false }), /^stale-login: .*codex login/);
  assert.equal(await why({ versionIs: 'older' }), 'ok: undefined', 'an early build of the tested version is good enough');
  const gone = await codexStatus(await dir(), { load: async () => { throw new Error('no yoke'); } });
  assert.deepEqual([gone.state, gone.detail], ['no-codex', 'no yoke']);
});

test('an answer is shared and kept, a bad one for less long, and one from now can be asked for', async () => {
  const home = await dir();
  const good = fake();
  const [a, b] = await Promise.all([codexStatus(home, good), codexStatus(home, good)]);
  assert.deepEqual([a.models, b.models], [['gpt-a'], ['gpt-a']]);
  await codexStatus(home, { ...good, maxAgeMs: 15_000 });
  assert.equal(good.asked.length, 1);
  await codexStatus(home, { ...good, maxAgeMs: 0 });
  assert.equal(good.asked.length, 2);
  assert.ok(!('path' in a));
});

test('a page gets the last answer at once while a new one is asked for, and never waits long', async () => {
  const home = await dir();
  const never = { load: () => new Promise<Yoke>(() => {}) };
  assert.match((await codexStatusSoon(home, { ...never, waitMs: 5 })).detail!, /not answered yet/);
  const other = await dir();
  await codexStatus(other, fake());
  assert.equal((await codexStatusSoon(other, { ...never, maxAgeMs: 0 })).state, 'ok');
  assert.equal((await codexStatusSoon(other, { ...never, waitMs: 5 })).state, 'ok', 'also while that one is still being asked');
});

test('a list of models that cannot be had is no reason not to run', async () => {
  const { load } = fake();
  const status = await codexStatus(await dir(), { load: async () => ({ ...await load(), runner: () => ({ run: () => { throw new Error(); }, models: async () => { throw new Error('slow'); } }) }) });
  assert.deepEqual([status.state, status.models], ['ok', []]);
});

test('a key signs its own home in, whether or not Codex says that home is signed in', async () => {
  const bin = await dir();
  const codex = path.join(bin, 'codex');
  await writeFile(codex, '#!/bin/sh\nread -r key\n[ "$key" = good ] && echo x > "$CODEX_HOME/took"\n');
  await chmod(codex, 0o755);
  const home = path.join(await dir(), 'new');
  const { load } = fake({ path: codex, signedIn: false });
  assert.equal((await codexStatus(home, { load, key: 'good' })).state, 'ok');
  assert.ok((await readdir(home)).includes('took'));
  const bad = await codexStatus(home, { load, key: 'bad' });
  assert.equal(bad.state, 'stale-login');
  assert.doesNotMatch(bad.detail!, /bad/);
});

test('Foreman never opens the file Codex keeps its login in', async () => {
  const home = await dir();
  await writeFile(path.join(home, 'auth.json'), '{"tokens":{"access_token":"secret"}}');
  const opened: string[] = [];
  const real = { ...fs.promises };
  const sync = { open: fs.open, openSync: fs.openSync, readFile: fs.readFile, readFileSync: fs.readFileSync, createReadStream: fs.createReadStream };
  const note = (f: any) => (file: unknown, ...rest: unknown[]) => { opened.push(String(file)); return f(file, ...rest); };
  for (const name of ['readFile', 'writeFile', 'open', 'copyFile', 'rename'] as const) (fs.promises as any)[name] = note(real[name]);
  for (const [name, f] of Object.entries(sync)) (fs as any)[name] = note(f);
  syncBuiltinESMExports();
  try {
    const ref = { kind: 'codex' as const, id: 'codex-local', codexHome: home };
    assert.equal(await codexHomeUsed(home), true);
    const { load } = fake();
    assert.equal((await checkConnection({ id: 'codex:x', name: 'Codex', ref, revision: 1 } as never, home, { load, active: true })).state, 'ok');
    assert.equal(providerEnv(await resolveProvider(ref, home)).codex?.home, home);
    await readFile(path.join(home, 'auth.json')).catch(() => {});
    assert.equal(opened.filter((f) => f.endsWith('auth.json')).length, 1, 'only this test\'s own look, which shows that one would be seen');
  } finally {
    Object.assign(fs.promises, real);
    Object.assign(fs, sync);
    syncBuiltinESMExports();
  }

  // And in what is written: the file is named only to see that it is there, or to remove Foreman's own.
  const src = path.dirname(new URL(import.meta.url).pathname);
  const naming: string[] = [];
  for (const f of await readdir(src, { recursive: true })) {
    if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue;
    if ((await readFile(path.join(src, f), 'utf8')).includes('auth.json')) naming.push(f);
  }
  assert.deepEqual(naming.sort(), ['codex-key.ts', 'codex.ts']);
});
