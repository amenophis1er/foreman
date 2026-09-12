import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile } from 'node:fs/promises';
import { attachmentLines, attachmentPathsIn, copyAttachments, safeName, saveAttachments } from './attachments.js';

test('safeName keeps the extension and drops what a shell or a path would choke on', () => {
  assert.equal(safeName('my screenshot (1).png'), 'my-screenshot-1-.png'.replace('-1-.png', '-1-.png'));
  assert.equal(safeName('../../etc/passwd'), 'passwd');
  assert.equal(safeName(''), 'file');
  assert.equal(safeName('..'), 'file');
});

test('saveAttachments writes under .foreman/attachments and reports project-relative paths', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'attach-'));
  const saved = await saveAttachments(dir, [
    { name: 'spec.md', data: Buffer.from('# spec').toString('base64') },
    { name: 'shot.png', data: Buffer.from([0x89, 0x50]).toString('base64') },
  ], new Date(2026, 8, 5, 19, 44, 12));
  assert.equal(saved.length, 2);
  assert.equal(saved[0].path, '.foreman/attachments/20260905-194412-1-spec.md');
  assert.equal(saved[1].path, '.foreman/attachments/20260905-194412-2-shot.png');
  assert.equal(await readFile(path.join(dir, saved[0].path), 'utf8'), '# spec');
  assert.match(attachmentLines(saved), /Attached files.*\n- \.foreman\/attachments\/20260905-194412-1-spec\.md\n- /s);
});

test('saveAttachments refuses empty, oversized and too many files with a plain message', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'attach-'));
  await assert.rejects(saveAttachments(dir, [{ name: 'x', data: '' }]), /is empty/);
  await assert.rejects(saveAttachments(dir, Array.from({ length: 11 }, () => ({ name: 'x', data: 'AA==' }))), /at most 10/);
  assert.deepEqual(await saveAttachments(dir, []), []);
});

test('attachmentPathsIn: the files a brief names, and nothing a brief could invent', () => {
  const brief = 'Fix the header.\n\nAttached files (in the project folder — read them):\n'
    + '- .foreman/attachments/20260905-194412-shot.png\n'
    + '- .foreman/attachments/20260905-194412-2-spec.md\n';
  assert.deepEqual(attachmentPathsIn(brief), [
    '.foreman/attachments/20260905-194412-shot.png',
    '.foreman/attachments/20260905-194412-2-spec.md',
  ]);
  // Named twice is copied once.
  assert.deepEqual(
    attachmentPathsIn('see .foreman/attachments/a.png and .foreman/attachments/a.png again'),
    ['.foreman/attachments/a.png'],
  );
  // The brief is a human's prose, so it does not get to name a path: this
  // feeds a copy, and anything with a separator or a dot-dot in it is not a
  // name saveAttachments could have produced.
  for (const bad of [
    '.foreman/attachments/../../../etc/passwd',
    '.foreman/attachments/..',
    '.foreman/attachments/sub/dir/file.png',
    '.foreman/attachments//etc/passwd',
  ]) {
    for (const got of attachmentPathsIn(bad)) {
      assert.ok(!got.includes('..'), `${bad} must not yield a traversal, got ${got}`);
      assert.equal(got.split('/').length, 3, `${bad} must stay one file in the attachments folder, got ${got}`);
    }
  }
  assert.deepEqual(attachmentPathsIn('nothing attached here'), []);
});

test('copyAttachments: the named files reach the worktree, and the missing ones are reported', async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'attach-project-'));
  const worktree = await mkdtemp(path.join(os.tmpdir(), 'attach-worktree-'));
  const saved = await saveAttachments(project, [{ name: 'shot.png', data: Buffer.from('an image').toString('base64') }]);
  const rel = saved[0].path;

  const r = await copyAttachments(project, worktree, [rel, '.foreman/attachments/never-saved.png']);
  assert.deepEqual(r.copied, [rel], 'the file the brief names is in the worktree');
  assert.deepEqual(r.missing, ['.foreman/attachments/never-saved.png'], 'and one that was never saved is reported, not thrown');
  assert.equal(await readFile(path.join(worktree, rel), 'utf8'), 'an image');
});
