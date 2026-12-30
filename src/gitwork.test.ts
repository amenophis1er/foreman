import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { addMissionWorktree, changeFingerprint, closeMissionBranch, defaultBranch, removeMissionWorktree, worktreeBranchMerged, worktreeGrant, worktreeParent, ensureMissionBranch, gitInfo, missionBranchName, pruneWorktrees, remoteHasBranch, resolvePrBase, startMissionBranch, renameMissionBranch, dirtyPaths,
} from './gitwork.js';
import type { ReviewVerdict } from './crew.js';

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).toString();

const exists = (p: string) => stat(p).then(() => true).catch(() => false);

async function repo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gitwork-'));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.email', 'me@example.com');
  sh(dir, 'config', 'user.name', 'Me');
  await writeFile(path.join(dir, 'README.md'), 'hello\n');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

test('missionBranchName: readable, bounded, unique per run', () => {
  assert.equal(missionBranchName('Build Tick, a vanilla Pomodoro timer\nmore', '1788713434983-226123af'), 'foreman/build-tick-a-vanilla-pomodoro-timer-23af');
  assert.match(missionBranchName('   \n!!!', 'run-xyz9'), /^foreman\/mission-xyz9$/);
  assert.ok(missionBranchName('a '.repeat(80), 'r1').length < 60);
});

test('gitInfo: a plain folder is not a repo; a repo reports branch, head, dirty, remote', async () => {
  const plain = await mkdtemp(path.join(os.tmpdir(), 'gitwork-plain-'));
  assert.deepEqual(await gitInfo(plain), { repo: false });
  const dir = await repo();
  const info = await gitInfo(dir);
  assert.equal(info.repo, true); assert.equal(info.branch, 'main'); assert.equal(info.dirty, false); assert.ok(info.head);
  sh(dir, 'remote', 'add', 'origin', 'git@github.com:acme/widget.git');
  await writeFile(path.join(dir, 'x.txt'), 'x');
  const again = await gitInfo(dir);
  assert.equal(again.dirty, true); assert.equal(again.remote, 'git@github.com:acme/widget.git');
});

test('gitInfo: a subdirectory of a repo reports the repository\'s root, not itself', async () => {
  const dir = await repo();
  const top = await realpath(dir);
  assert.equal((await gitInfo(dir)).root, top, 'the root of a repository is itself');
  const sub = path.join(dir, 'packages', 'api');
  await mkdir(sub, { recursive: true });
  const info = await gitInfo(sub);
  // A project linked here is inside a work tree, so `repo` is true — and a
  // worktree of it would be a checkout of `top`, not of this folder.
  assert.equal(info.repo, true);
  assert.equal(info.root, top, 'the subdirectory reports the repository it is in');
});

test('a mission gets its own branch from the current one, and closing commits the work on it', async () => {
  const dir = await repo();
  const g = await startMissionBranch(dir, 'Add a footer to the page', 'run-1234abcd');
  assert.ok(!('error' in g), JSON.stringify(g));
  if ('error' in g) return;
  assert.equal(g.branch, 'foreman/add-a-footer-to-the-page-abcd');
  assert.equal(g.base, 'main');
  assert.equal(sh(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), g.branch);

  // Nothing to commit yet: no commit, zero commits ahead.
  const idle = await closeMissionBranch(dir, g, 'foreman: nothing');
  assert.equal(idle.committed, false); assert.equal(idle.commits, 0); assert.equal(idle.error, undefined);

  await writeFile(path.join(dir, 'footer.html'), '<footer/>');
  const closed = await closeMissionBranch(dir, g, 'foreman: Add a footer');
  assert.equal(closed.committed, true); assert.equal(closed.commits, 1); assert.ok(closed.commit);
  assert.equal(sh(dir, 'status', '--porcelain').trim(), '');
  assert.match(sh(dir, 'log', '-1', '--format=%s'), /^foreman: Add a footer/);
  // main is untouched.
  assert.equal(sh(dir, 'rev-list', '--count', 'main').trim(), '1');
});

test('ensureMissionBranch goes back to the branch for a resume, and says why when it cannot', async () => {
  const dir = await repo();
  const g = await startMissionBranch(dir, 'Thing', 'run-1');
  if ('error' in g) throw new Error(g.error);
  sh(dir, 'checkout', '-q', 'main');
  assert.equal(await ensureMissionBranch(dir, g.branch), null);
  assert.equal(sh(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), g.branch);
  assert.match((await ensureMissionBranch(dir, 'foreman/does-not-exist')) ?? '', /checkout/);
});

test('startMissionBranch on a plain folder says so instead of throwing', async () => {
  const plain = await mkdtemp(path.join(os.tmpdir(), 'gitwork-plain2-'));
  assert.deepEqual(await startMissionBranch(plain, 'x', 'r'), { error: 'not a git repository' });
});

test('remoteWebUrl and compareUrl: the three hosts people use, and a plain page elsewhere', async () => {
  const { remoteWebUrl, compareUrl } = await import('./gitwork.js');
  assert.deepEqual(remoteWebUrl('git@github.com:acme/widget.git'), { host: 'github.com', path: 'acme/widget', web: 'https://github.com/acme/widget' });
  assert.deepEqual(remoteWebUrl('https://gitlab.com/group/sub/widget.git'), { host: 'gitlab.com', path: 'group/sub/widget', web: 'https://gitlab.com/group/sub/widget' });
  assert.equal(remoteWebUrl(undefined), null);
  assert.equal(compareUrl('git@github.com:acme/widget.git', 'main', 'foreman/x-1'), 'https://github.com/acme/widget/compare/main...foreman%2Fx-1?expand=1');
  assert.match(compareUrl('https://gitlab.com/g/w.git', 'main', 'foreman/x') ?? '', /merge_requests\/new\?merge_request%5Bsource_branch%5D=foreman%2Fx/);
  assert.match(compareUrl('git@bitbucket.org:t/w.git', 'main', 'foreman/x') ?? '', /pull-requests\/new\?source=foreman%2Fx&dest=main/);
  assert.equal(compareUrl('https://git.example.com/a/b', 'main', 'x'), 'https://git.example.com/a/b');
});

test('prDraft: the run title, the brief, the boxes as the mission left them, and a footer', async () => {
  const { prDraft } = await import('./gitwork.js');
  const d = prDraft({ title: 'Add a footer', mission: 'Add a footer to the page.\nKeep it small.', costUsd: 0.42, costBasis: 'priced', git: { branch: 'foreman/add-a-footer-ab12', base: 'main', baseHead: null } },
    '# Mission\n- [x] footer.html exists\n- [ ] linked from index\n');
  assert.equal(d.title, 'Add a footer');
  assert.match(d.body, /## Mission\n\nAdd a footer to the page\.\nKeep it small\./);
  assert.match(d.body, /## Done when\n\n- \[x\] footer\.html exists\n- \[ \] linked from index/);
  assert.match(d.body, /branch `foreman\/add-a-footer-ab12` from `main` · spend \$0\.42/);
  assert.ok(!/## Review/.test(d.body), 'a run nobody reviewed says nothing about review');
});

test('prDraft: the reviewers and their verdicts, with the head of the findings', async () => {
  const { prDraft } = await import('./gitwork.js');
  const verdict = (over: Partial<ReviewVerdict>): ReviewVerdict => ({
    presetId: 'reviewer', name: 'Reviewer', pass: true, findings: '', diffHash: 'h', workerId: 'w1', at: 1, ...over,
  });
  const d = prDraft(
    { mission: 'Add a footer.', costUsd: 1, costBasis: 'priced', git: { branch: 'b', base: 'main', baseHead: null } },
    null,
    [
      verdict({ findings: '- footer.html:12 the year is hard-coded' }),
      verdict({ presetId: 'security-review', name: 'Security review', pass: false, findings: `x${'y'.repeat(2000)}` }),
    ],
  );
  assert.match(d.body, /## Review\n\n\*\*Reviewer: PASS\*\*\n\n- footer\.html:12 the year is hard-coded/);
  assert.match(d.body, /\*\*Security review: FAIL\*\*/);
  assert.match(d.body, /… the rest is in the run's record\./, 'a long findings list is cut, not pasted whole');
  assert.ok(d.body.length < 2000, 'the body stays a pull request, not an archive');
});


test('renameMissionBranch takes the run title once there is one, and leaves a branch that moved on', async () => {
  const dir = await repo();
  const g = await startMissionBranch(dir, 'Repo: this folder is a git worktree. Do the thing.', '1788713434983-226123af');
  assert.ok(!('error' in g));
  assert.equal(g.branch, 'foreman/repo-this-folder-is-a-git-23af');
  const renamed = await renameMissionBranch(dir, g.branch, 'Studio data sanitization and null handling', '1788713434983-226123af');
  assert.equal(renamed, 'foreman/studio-data-sanitization-and-null-23af');
  assert.equal(sh(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), renamed);
  // Same name again: nothing to do. Not on the branch any more: left alone.
  assert.equal(await renameMissionBranch(dir, renamed!, 'Studio data sanitization and null handling', '1788713434983-226123af'), null);
  sh(dir, 'checkout', '-q', 'main');
  assert.equal(await renameMissionBranch(dir, renamed!, 'Another title', '1788713434983-226123af'), null);
});

test('dirtyPaths names the uncommitted work a mission branch would carry', async () => {
  const dir = await repo();
  assert.deepEqual(await dirtyPaths(dir), [], 'a clean checkout carries nothing');

  await writeFile(path.join(dir, 'README.md'), 'hello, edited\n');
  await writeFile(path.join(dir, 'scratch.txt'), 'untracked\n');
  const dirty = await dirtyPaths(dir);
  assert.deepEqual(dirty.sort(), ['README.md', 'scratch.txt'], 'tracked edits and untracked files both count');

  // The cap is for a message, not for the truth of it.
  assert.equal((await dirtyPaths(dir, 1)).length, 1);
  // Not a repository at all: nothing to report, and no throw.
  assert.deepEqual(await dirtyPaths(os.tmpdir()), []);
});

test('a pull request targets the default branch when the mission was branched from a local-only branch', async () => {
  const dir = await repo();
  // A bare origin, the way a real clone has one.
  const origin = await mkdtemp(path.join(os.tmpdir(), 'gitwork-origin-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { stdio: 'pipe' });
  sh(dir, 'remote', 'add', 'origin', origin);
  sh(dir, 'push', '-q', '-u', 'origin', 'main');

  assert.equal(await defaultBranch(dir), 'main');
  assert.equal(await remoteHasBranch(dir, 'main'), true);
  assert.equal(await remoteHasBranch(dir, 'foreman/earlier-1234'), false);

  // Branched from main: the base is real and is left alone.
  assert.deepEqual(await resolvePrBase(dir, 'main'), { base: 'main', fellBack: false });

  // The case from the field: the checkout was left on the previous mission's
  // branch, so this mission recorded that as its base and it exists nowhere
  // but here. gh would fail on it; the default branch is the honest target.
  sh(dir, 'checkout', '-q', '-b', 'foreman/earlier-1234');
  assert.deepEqual(await resolvePrBase(dir, 'foreman/earlier-1234'), { base: 'main', fellBack: true });
});

test('worktreeParent: a linked worktree knows its repository, and nothing else claims one', async () => {
  const dir = await repo();
  assert.equal(await worktreeParent(dir), null, 'the main worktree has no parent');
  assert.equal(await worktreeParent(os.tmpdir()), null, 'a plain directory is not a worktree');

  const wt = path.join(await mkdtemp(path.join(os.tmpdir(), 'gitwork-wt-')), 'feature');
  sh(dir, 'worktree', 'add', '-q', '-b', 'feature', wt);
  const shape = await worktreeParent(wt);
  assert.equal(shape && await realpath(shape.parent), await realpath(dir), 'the linked worktree points back at the repository');
  assert.deepEqual(shape?.siblings, [], 'and it is the only linked worktree');
  assert.equal(await worktreeParent(dir), null, 'and the main worktree still has none');
  // Kept outside the repository, so opening the parent opens nothing else:
  // this is the layout mission worktrees use, and it grants cleanly.
  assert.deepEqual(worktreeGrant(shape, []), { grant: shape!.parent },
    'a worktree outside the repository gets its parent');
});

test('worktreeGrant opens the parent unless a live run is working in it', () => {
  const shape = (siblings: string[] = []) => ({ parent: '/repos/app', siblings });
  assert.deepEqual(worktreeGrant(shape(), []), { grant: '/repos/app' });
  assert.deepEqual(worktreeGrant(shape(['/elsewhere/wt-a']), ['/repos/other']), { grant: '/repos/app' },
    'a sibling outside the parent is not opened by opening the parent');
  // Two crews in one checkout is the thing the dirty-checkout guard exists to
  // prevent; opening the parent into a live mission would arrange it.
  assert.deepEqual(worktreeGrant(shape(), ['/repos/app']), {
    grant: null, reason: 'its parent repository /repos/app is held by another running mission',
  });
  // A grant is a subtree: worktrees kept inside the repository would ride
  // along with it, so the parent is not opened at all.
  const nested = worktreeGrant(shape(['/repos/app/.worktrees/a', '/repos/app/.worktrees/b']), []);
  assert.equal(nested.grant, null);
  assert.match(nested.reason ?? '', /would also open 2 other worktrees inside it/);
  assert.deepEqual(worktreeGrant(null, []), { grant: null }, 'not a worktree: nothing to say');
});

test('a worktree kept inside the repository is not opened by opening the repository', async () => {
  const dir = await repo();
  // The common layout codex flagged: linked worktrees under the main checkout.
  const inside = path.join(dir, '.worktrees', 'a');
  sh(dir, 'worktree', 'add', '-q', '-b', 'inside-a', inside);
  const other = path.join(dir, '.worktrees', 'b');
  sh(dir, 'worktree', 'add', '-q', '-b', 'inside-b', other);

  const shape = await worktreeParent(inside);
  assert.ok(shape, 'it is a linked worktree');
  assert.equal(await realpath(shape.parent), await realpath(dir));
  assert.ok(shape.siblings.some((s) => s.endsWith(path.join('.worktrees', 'b'))), 'and it can see its sibling');

  const decision = worktreeGrant(shape, []);
  assert.equal(decision.grant, null, 'so the parent is not opened automatically');
  assert.match(decision.reason ?? '', /would also open/);
});

test('the fingerprint copes with awkward filenames and with a repository that has no commit', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fingerprint-git-'));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.email', 'me@example.com');
  sh(dir, 'config', 'user.name', 'Me');

  // No commit yet: `git diff HEAD` has nothing to diff against, and a run that
  // starts a repository from nothing is an ordinary mission.
  await writeFile(path.join(dir, 'first.txt'), 'work\n');
  const empty = await changeFingerprint(dir);
  assert.ok(empty, 'a repository with no HEAD still has a fingerprint');

  // A name git C-quotes in `ls-files`: a quoted path handed to hash-object
  // fails, which used to silently drop the file's content from the hash.
  const awkward = path.join(dir, 'répertoire "odd" name.txt');
  await writeFile(awkward, 'one\n');
  const withAwkward = await changeFingerprint(dir);
  assert.ok(withAwkward);
  assert.notEqual(withAwkward, empty);

  await writeFile(awkward, 'two\n');
  assert.notEqual(await changeFingerprint(dir), withAwkward, 'editing it moves the fingerprint');

  // And once there is a commit, the same file is tracked and still counts.
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'one');
  const committed = await changeFingerprint(dir);
  await writeFile(awkward, 'three\n');
  assert.notEqual(await changeFingerprint(dir), committed);
});

test('the fingerprint is scoped to the project folder, and sees a retargeted symlink', async () => {
  // A project that is a subdirectory of a bigger repository: a sibling's
  // changes are not this mission's, and must not invalidate its review.
  const repoRoot = await repo();
  const project = path.join(repoRoot, 'packages', 'app');
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, 'index.ts'), 'export const a = 1;\n');
  await mkdir(path.join(repoRoot, 'packages', 'other'), { recursive: true });
  await writeFile(path.join(repoRoot, 'packages', 'other', 'index.ts'), 'export const b = 1;\n');
  sh(repoRoot, 'add', '-A'); sh(repoRoot, 'commit', '-q', '-m', 'two packages');

  const reviewed = await changeFingerprint(project);
  assert.ok(reviewed);
  await writeFile(path.join(repoRoot, 'packages', 'other', 'index.ts'), 'export const b = 2;\n');
  assert.equal(await changeFingerprint(project), reviewed, 'a sibling package is not this mission');
  await writeFile(path.join(project, 'index.ts'), 'export const a = 2;\n');
  assert.notEqual(await changeFingerprint(project), reviewed, 'its own change still counts');

  // In a repository, a retargeted link is a change too. `git hash-object`
  // FOLLOWS a link, so hashing what it points at would call a repointed link
  // unchanged whenever the two targets happen to hold the same bytes.
  await writeFile(path.join(project, 'a.txt'), 'same\n');
  await writeFile(path.join(project, 'b.txt'), 'same\n');
  await symlink('a.txt', path.join(project, 'current'));
  const pointingAtA = await changeFingerprint(project);
  assert.ok(pointingAtA);
  await unlink(path.join(project, 'current'));
  await symlink('b.txt', path.join(project, 'current'));
  assert.notEqual(await changeFingerprint(project), pointingAtA,
    'a link repointed at identical content is still a change to the tree');

  // Non-git folder: a symlink is neither file nor directory, and retargeting
  // one changes the project without changing any content.
  const plain = await mkdtemp(path.join(os.tmpdir(), 'links-'));
  await writeFile(path.join(plain, 'one.txt'), 'one\n');
  await writeFile(path.join(plain, 'two.txt'), 'two\n');
  await symlink('one.txt', path.join(plain, 'current'));
  const linked = await changeFingerprint(plain);
  assert.ok(linked);
  await unlink(path.join(plain, 'current'));
  await symlink('two.txt', path.join(plain, 'current'));
  assert.notEqual(await changeFingerprint(plain), linked, 'a retargeted link moves the fingerprint');
});

test('the fingerprint sees a mode change and a moved submodule, not just content', async () => {
  const repoRoot = await repo();
  // The executable bit is the one file MODE git records, and losing it off a
  // script is a change the final diff shows — so a PASS must not survive it.
  await writeFile(path.join(repoRoot, 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
  sh(repoRoot, 'add', '-A'); sh(repoRoot, 'commit', '-q', '-m', 'a script');
  const base = sh(repoRoot, 'rev-parse', 'HEAD').trim();
  await writeFile(path.join(repoRoot, 'run.sh'), '#!/bin/sh\necho changed\n', { mode: 0o755 });
  const reviewed = await changeFingerprint(repoRoot, base);
  assert.ok(reviewed);
  await chmod(path.join(repoRoot, 'run.sh'), 0o644);
  assert.notEqual(await changeFingerprint(repoRoot, base), reviewed,
    'chmod -x on a reviewed script is a change to the work');

  // A submodule is a directory to the filesystem, so hashing it by shape alone
  // made every revision of it look identical: a reviewer passes the move from
  // A to B, and moving it to C would clear the same gate.
  const source = await repo();
  const revs: string[] = [];
  for (const n of ['one', 'two', 'three']) {
    await writeFile(path.join(source, 'lib.txt'), `${n}\n`);
    sh(source, 'add', '-A'); sh(source, 'commit', '-q', '-m', n);
    revs.push(sh(source, 'rev-parse', 'HEAD').trim());
  }
  const host = await repo();
  sh(host, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'dep');
  const dep = path.join(host, 'dep');
  sh(dep, 'checkout', '-q', revs[0]);
  sh(host, 'add', '-A'); sh(host, 'commit', '-q', '-m', 'vendor a dependency');
  const hostBase = sh(host, 'rev-parse', 'HEAD').trim();

  sh(dep, 'checkout', '-q', revs[1]);
  const atB = await changeFingerprint(host, hostBase);
  assert.ok(atB, 'a repository with a submodule still fingerprints');
  sh(dep, 'checkout', '-q', revs[2]);
  assert.notEqual(await changeFingerprint(host, hostBase), atB,
    'moving the submodule to another commit is a change the gate can see');

  // And work left uncommitted inside the submodule counts as work.
  await writeFile(path.join(dep, 'lib.txt'), 'edited in place\n');
  assert.notEqual(await changeFingerprint(host, hostBase), atB,
    'a dirty submodule is not the same tree as a clean one');
});

test('a mission worktree is made from the default branch, and the repository does not move', async () => {
  const dir = await repo();
  // The repository is sitting on some other branch, the way it is after any
  // earlier mission. The worktree must still come from main.
  sh(dir, 'checkout', '-q', '-b', 'sidetrack');
  await writeFile(path.join(dir, 'side.txt'), 'side\n');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'sidetrack work');
  const wasOn = sh(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
  const wasAt = sh(dir, 'rev-parse', 'HEAD').trim();

  // The parent directory does not exist yet: <home>/worktrees/<project>/<run>.
  const home = await mkdtemp(path.join(os.tmpdir(), 'gitwork-wthome-'));
  const wtPath = path.join(home, 'worktrees', 'proj-1', 'run-1234abcd');
  const g = await addMissionWorktree(dir, wtPath, 'Add a footer to the page', 'run-1234abcd');
  assert.ok(!('error' in g), JSON.stringify(g));
  if ('error' in g) return;

  assert.equal(g.branch, 'foreman/add-a-footer-to-the-page-abcd');
  assert.equal(g.base, 'main', 'the default branch, not whatever happened to be checked out');
  assert.equal(g.path, wtPath);
  assert.equal(g.baseHead, sh(dir, 'rev-parse', 'main').trim());
  assert.equal(sh(wtPath, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), g.branch);
  assert.ok(await exists(path.join(wtPath, 'README.md')), 'the worktree is a checkout of the repository');
  assert.ok(!await exists(path.join(wtPath, 'side.txt')), 'and it was made from main, so the sidetrack commit is not in it');

  // The whole point: the repository's own checkout is untouched.
  assert.equal(sh(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), wasOn);
  assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), wasAt);
});

test('a repository with no default branch to use is based on its current HEAD, and says so', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gitwork-trunk-'));
  sh(dir, 'init', '-q', '-b', 'trunk');
  sh(dir, 'config', 'user.email', 'me@example.com');
  sh(dir, 'config', 'user.name', 'Me');
  await writeFile(path.join(dir, 'README.md'), 'hello\n');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'init');

  // No origin and no `main`: defaultBranch still answers 'main', and a base
  // that does not resolve would fail the mission before it started.
  assert.equal(await defaultBranch(dir), 'main');
  const wt = path.join(await mkdtemp(path.join(os.tmpdir(), 'gitwork-wtroot-')), 'run-aaaa1111');
  const g = await addMissionWorktree(dir, wt, 'Do a thing', 'run-aaaa1111');
  assert.ok(!('error' in g), JSON.stringify(g));
  if ('error' in g) return;
  assert.equal(g.base, 'trunk', 'what it actually used is what it records');
  assert.equal(g.baseHead, sh(dir, 'rev-parse', 'trunk').trim());
});

test('a clone that never checked main out is still branched from origin/main', async () => {
  // `git clone --single-branch -b release/x` leaves an `origin/main` and no
  // local `main`. Basing on the checked-out branch there is exactly the bug
  // the worktree design named: pull requests against a branch nobody has.
  const dir = await repo();
  const mainAt = sh(dir, 'rev-parse', 'main').trim();
  sh(dir, 'update-ref', 'refs/remotes/origin/main', mainAt);
  sh(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  sh(dir, 'checkout', '-q', '-b', 'release/x');
  await writeFile(path.join(dir, 'release.txt'), 'release\n');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'release work');
  sh(dir, 'branch', '-q', '-D', 'main');
  assert.equal(await defaultBranch(dir), 'main');

  const wt = path.join(await mkdtemp(path.join(os.tmpdir(), 'gitwork-wtremote-')), 'run-bbbb2222');
  const g = await addMissionWorktree(dir, wt, 'Do a thing', 'run-bbbb2222');
  assert.ok(!('error' in g), JSON.stringify(g));
  if ('error' in g) return;
  assert.equal(g.base, 'main', 'the branch name, not the remote-qualified ref');
  assert.equal(g.baseHead, mainAt, 'made from the remote\'s main, not from the checked-out release branch');
  assert.ok(!await exists(path.join(wt, 'release.txt')), 'so the release commit is not in it');
});

test('addMissionWorktree on a plain folder says so instead of throwing', async () => {
  const plain = await mkdtemp(path.join(os.tmpdir(), 'gitwork-plain3-'));
  assert.deepEqual(
    await addMissionWorktree(plain, path.join(plain, 'wt'), 'x', 'r'),
    { error: 'not a git repository' },
  );
});

test('a mission worktree is removed cleanly, and removing one that is already gone is not a failure', async () => {
  const dir = await repo();
  const home = await mkdtemp(path.join(os.tmpdir(), 'gitwork-wtgone-'));
  const wtPath = path.join(home, 'worktrees', 'proj-1', 'run-5678efef');
  const g = await addMissionWorktree(dir, wtPath, 'Temporary work', 'run-5678efef');
  if ('error' in g) throw new Error(g.error);
  assert.equal(sh(dir, 'worktree', 'list').trim().split('\n').length, 2);

  assert.equal(await removeMissionWorktree(dir, wtPath), null);
  assert.equal(sh(dir, 'worktree', 'list').trim().split('\n').length, 1, 'only the main worktree is left');
  assert.ok(!await exists(wtPath), 'and the directory is gone');
  // The branch is the mission's work; it outlives the worktree.
  assert.match(sh(dir, 'branch', '--list', g.branch), /foreman\/temporary-work-efef/);

  // Asked again, or after a human deleted the folder: nothing to do, no failure.
  assert.equal(await removeMissionWorktree(dir, wtPath), null);
  assert.equal(await removeMissionWorktree(dir, path.join(home, 'never-existed')), null);
  await pruneWorktrees(dir);
  assert.equal(sh(dir, 'worktree', 'list').trim().split('\n').length, 1);
});

test('worktreeBranchMerged: no while the branch has a commit of its own, yes once it is in the base, null when it cannot tell', async () => {
  const dir = await repo();
  sh(dir, 'checkout', '-q', '-b', 'foreman/work-0001');
  await writeFile(path.join(dir, 'work.txt'), 'work\n');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'mission work');
  sh(dir, 'checkout', '-q', 'main');

  assert.equal(await worktreeBranchMerged(dir, 'foreman/work-0001', 'main'), false);
  sh(dir, 'merge', '-q', '--ff-only', 'foreman/work-0001');
  assert.equal(await worktreeBranchMerged(dir, 'foreman/work-0001', 'main'), true);

  // A base that is not there: "cannot tell", which the caller must never read
  // as "merged" — that would throw away the only copy of the work.
  assert.equal(await worktreeBranchMerged(dir, 'foreman/work-0001', 'gone'), null);
  assert.equal(await worktreeBranchMerged(dir, 'foreman/no-such-branch', 'main'), null);
});

test('prDraft: a version the owner accepted is not called a PASS', async () => {
  const { prDraft } = await import('./gitwork.js');
  const v = { presetId: 'reviewer', name: 'Reviewer', pass: false, findings: '', diffHash: 'h', workerId: 'worker-1', at: 1 };
  const { body } = prDraft({ mission: 'm', costUsd: 0 }, null, [v, { ...v, accepted: true }]);
  assert.match(body, /\*\*Reviewer: FAIL\*\*/);
  assert.match(body, /\*\*Reviewer: accepted by the owner without a PASS\*\*/);
});
