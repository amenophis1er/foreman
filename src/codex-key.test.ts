import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { signInCodex } from './codex-key.js';
import { keyCodexHome } from './provider.js';
import { deleteSecret, putSecret } from './secrets.js';

/** A `codex` that writes down how it was called, and refuses the key `bad`. */
async function fakeCodex(dir: string): Promise<string> {
  const file = path.join(dir, 'codex');
  await writeFile(file, `#!/bin/sh
key=$(cat)
echo "$*" >> "$CODEX_HOME/calls"
[ "$key" = bad ] && exit 1
echo "$key" > "$CODEX_HOME/auth.json"
`);
  await chmod(file, 0o755);
  return file;
}

test('a key signs Codex in once, in a home of its own, and again only when it changes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'foreman-key-'));
  const codex = await fakeCodex(root);
  const home = keyCodexHome(root, 'oa');
  const calls = async () => (await readFile(path.join(home, 'calls'), 'utf8')).trim().split('\n');
  assert.deepEqual(await Promise.all([signInCodex(codex, home, 'one'), signInCodex(codex, home, 'one')]), [null, null]);
  assert.deepEqual(await calls(), ['login --with-api-key'], 'the key is not on the command line, and two roles ask once');
  assert.equal((await stat(home)).mode & 0o777, 0o700);
  assert.equal(await signInCodex(codex, home, 'two'), null);
  assert.equal((await calls()).length, 2);
  assert.equal((await readFile(path.join(home, 'auth.json'), 'utf8')).trim(), 'two');

  const refused = await signInCodex(codex, home, 'bad');
  assert.match(refused ?? '', /did not take the OpenAI key/);
  assert.equal(await signInCodex(codex, home, 'bad'), refused, 'asked again, not taken for signed in');
  assert.match(await signInCodex(path.join(root, 'none'), home, 'three') ?? '', /could not be signed in/);

  // Removing the key removes the sign-in made with it.
  await signInCodex(codex, home, 'two');
  await putSecret(root, 'oa', 'two');
  await deleteSecret(root, 'oa');
  await assert.rejects(stat(path.join(home, 'auth.json')));
  await signInCodex(codex, home, 'two');
  assert.ok(await stat(path.join(home, 'auth.json')), 'and the same key can be given again');
});
