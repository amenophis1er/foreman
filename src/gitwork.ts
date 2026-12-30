/**
 * Git around a mission: which branch a folder is on, a branch of its own for
 * each mission, and the commit that closes one.
 *
 * A mission is a unit of work; in a repository, a branch makes it one in
 * git too — isolation, a diff that is exactly the mission, an easy revert,
 * a pull request if there is a remote. Foreman creates the branch and
 * commits on it. It never merges, and it pushes only when the human presses
 * the button that says so — once, for that branch, to open the pull request.
 */
import path from 'node:path';
import { lstat, mkdir, readdir, readFile, readlink, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import type { ReviewVerdict } from './crew.js';

export interface GitInfo {
  repo: boolean;
  /** Current branch; a short sha when detached. */
  branch?: string;
  /** Uncommitted changes, tracked or untracked. */
  dirty?: boolean;
  head?: string | null;
  /**
   * The work tree's top level, resolved; absent when git will not say. A folder
   * can be inside a repository without being its root, and worktree isolation
   * is only honest at the root — `git worktree add` checks out the whole
   * repository, not the subdirectory somebody linked.
   */
  root?: string;
  /** `origin`'s URL when there is one, so the UI can say "has a remote". */
  remote?: string;
}

/** Recorded on a run that got a branch of its own. */
export interface MissionGit {
  branch: string;
  /** Where it was made from: the branch (or short sha) that was checked out. */
  base: string;
  baseHead: string | null;
  /** Commits on the branch since `baseHead`, updated when the mission closes. */
  commits?: number;
  /** The closing commit, when the mission's work was committed. */
  commit?: string;
}

function git(args: string[], cwd: string, timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8',
      env: { ...process.env, GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args[0]}: ${(stderr || err.message).trim()}`));
      else resolve(String(stdout));
    });
  });
}

/** What git says about a folder; `{ repo: false }` for anything that is not a work tree. Never throws. */
export async function gitInfo(folder: string): Promise<GitInfo> {
  try {
    const inside = (await git(['rev-parse', '--is-inside-work-tree'], folder)).trim();
    if (inside !== 'true') return { repo: false };
  } catch {
    return { repo: false };
  }
  const info: GitInfo = { repo: true };
  try {
    const ref = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], folder)).trim();
    info.branch = ref === 'HEAD' ? (await git(['rev-parse', '--short', 'HEAD'], folder)).trim() : ref;
  } catch {
    // An empty repository: HEAD names a branch with no commits yet.
    try { info.branch = (await git(['symbolic-ref', '--short', 'HEAD'], folder)).trim(); } catch { /* leave unset */ }
  }
  try { info.head = (await git(['rev-parse', '--verify', 'HEAD'], folder)).trim() || null; } catch { info.head = null; }
  try {
    const top = (await git(['rev-parse', '--show-toplevel'], folder)).trim();
    if (top) info.root = path.resolve(top);
  } catch { /* unknown */ }
  try { info.dirty = (await git(['status', '--porcelain', '--untracked-files=normal'], folder)).trim().length > 0; } catch { /* unknown */ }
  try { info.remote = (await git(['remote', 'get-url', 'origin'], folder)).trim() || undefined; } catch { /* no remote */ }
  return info;
}

/** `foreman/<first words of the brief>-<id tail>`: readable in `git branch`, unique per run. */
export function missionBranchName(mission: string, runId: string): string {
  const first = mission.split('\n').find((l) => l.trim())?.trim() ?? 'mission';
  // Whole words up to six and forty characters: a name cut mid-word
  // ("null-handli") reads worse than a shorter one.
  const words = first.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').split('-').filter(Boolean).slice(0, 6);
  let slug = '';
  for (const w of words) { const next = slug ? `${slug}-${w}` : w; if (next.length > 40) break; slug = next; }
  slug = slug || words[0]?.slice(0, 40) || 'mission';
  const tail = runId.replace(/[^a-z0-9]/gi, '').slice(-4).toLowerCase();
  return `foreman/${slug}-${tail}`;
}

/**
 * A branch of the mission's own, made from what is checked out now.
 * Uncommitted changes come along, as `checkout -b` always does. Resolves to
 * the record for the run, or to one sentence on why it could not.
 */
/**
 * The paths with uncommitted changes, tracked or untracked, capped for a
 * message. `checkout -b` carries all of them onto the mission's branch, and
 * the closing commit sweeps whatever is still uncommitted into the mission's
 * own commit — so this is what a human stands to have committed under a
 * mission's name without noticing.
 */
/**
 * When this folder is a linked git worktree, the repository it was made from:
 * the main worktree's root. Null when the folder is that main worktree, is
 * not a repository, or git is too old to say.
 *
 * Worktrees are the reason a mission asks the human the same question all
 * day. A worktree holds a branch's files but not the repository's shared
 * scaffolding — the build config, the type declarations, the parent package's
 * node_modules — so a crew working in one steps up to the parent constantly,
 * and every step is a boundary crossing.
 */
export interface WorktreeShape {
  /** The main worktree's root: the repository this folder was made from. */
  parent: string;
  /** Every other worktree of the same repository, this folder excluded. */
  siblings: string[];
}

export async function worktreeParent(folder: string): Promise<WorktreeShape | null> {
  try {
    const out = await git(['worktree', 'list', '--porcelain'], folder);
    // The first entry is always the main worktree; the rest are the linked ones.
    const roots = out.split('\n').filter((l) => l.startsWith('worktree '))
      .map((l) => path.resolve(l.slice('worktree '.length).trim()));
    const main = roots[0];
    if (!main || roots.length < 2) return null;
    const here = (await git(['rev-parse', '--show-toplevel'], folder)).trim();
    if (!here || path.resolve(here) === main) return null;
    return { parent: main, siblings: roots.slice(1).filter((r) => r !== path.resolve(here)) };
  } catch {
    return null;
  }
}

/**
 * Should this run be given its parent repository, and why not when not.
 * Pure so the rule is testable: the parent is opened unless another live run
 * is working in it, because two crews in one checkout is the situation the
 * dirty-checkout guard exists to prevent.
 */
export function worktreeGrant(
  shape: WorktreeShape | null,
  busyFolders: Iterable<string>,
): { grant: string | null; reason?: string } {
  if (!shape) return { grant: null };
  const { parent, siblings } = shape;
  for (const f of busyFolders) {
    if (path.resolve(f) === parent) {
      return { grant: null, reason: `its parent repository ${parent} is held by another running mission` };
    }
  }
  // A grant is a subtree, so a worktree that lives *inside* the repository
  // (the common `/repo/.worktrees/x` layout) would be opened along with the
  // parent — and one of those may be another mission's workspace. The promise
  // that siblings stay closed cannot be kept by granting the parent here, so
  // the grant is declined and the human keeps deciding, one command at a time.
  const nested = siblings.filter((s) => s === parent || s.startsWith(parent + path.sep));
  if (nested.length) {
    return {
      grant: null,
      reason: `opening ${parent} would also open ${nested.length} other worktree${nested.length === 1 ? '' : 's'} inside it `
        + `(${nested.slice(0, 2).map((s) => path.basename(s)).join(', ')}${nested.length > 2 ? ', …' : ''})`,
    };
  }
  return { grant: parent };
}

/**
 * A fingerprint of everything this checkout has changed, for pinning a
 * reviewer's PASS to the code it actually read.
 *
 * Deliberately not computed from the deck: the deck is a *view* — it stops at
 * 200 files and carries no binary content — so a change to the 201st file, or
 * a swapped image, would leave a deck-derived hash identical and a stale PASS
 * looking current. This asks git instead: the full diff against the mission's
 * BASE commit including binary deltas, plus the blob hash of every untracked
 * file. Null when the folder is not a repository or git will not answer, which
 * callers must treat as "cannot verify", never as "nothing changed".
 *
 * `base` is the commit the run started from — the same one the deck diffs
 * against (see deck.ts's `baseline.head`), so the hash covers exactly the
 * change the reviewer was shown. It matters that it is the base and not HEAD:
 * the charter tells the director it may commit as it goes, and a diff against
 * HEAD changes every time it does. Reviewed work that is then committed
 * unchanged used to hash differently — a valid PASS read as stale and a
 * finished mission was demoted to interrupted — while a pre-commit hook that
 * rewrote files during the closing commit moved HEAD and emptied the diff,
 * which hashed the same as a clean tree and let a PASS stand over content
 * nobody had read. Anchoring to the base makes the hash a fact about CONTENT:
 * committing it does not change it, and changing it does.
 *
 * Without a base — a run with no branch of its own — the comparison falls back
 * to HEAD and includes HEAD's sha, which is the conservative reading: a commit
 * then reads as a change, so the gate errs towards "not reviewed" rather than
 * towards a PASS nobody earned.
 */
/** git's empty tree, for diffing a repository that has no commit yet. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const FINGERPRINT_FILE_CAP = 20_000;
const FINGERPRINT_HASH_MAX_BYTES = 1024 * 1024;
const FINGERPRINT_SKIP = new Set(['.git', '.foreman', 'node_modules']);

/**
 * The same fingerprint for a folder that is not a repository — Foreman links
 * plain folders too, and a gate that only worked in git would make every
 * mission in one impossible to finish.
 *
 * Content-hashed up to a megabyte a file, size and mtime beyond that, since
 * reading a large binary on every gate check costs more than it proves.
 * Dependency trees and Foreman's own directory are skipped: they are not the
 * work under review. Null past the file cap, which the caller reads as
 * "cannot verify" — the honest answer for a tree too large to pin.
 */
async function walkFingerprint(folder: string): Promise<string | null> {
  const parts: string[] = [];
  const walk = async (dir: string, rel: string): Promise<boolean> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
    // A directory we cannot read may be where the change is. Failing open
    // would let a PASS stand over work nobody could see.
    if (!entries) return false;
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (FINGERPRINT_SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const here = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!await walk(full, here)) return false;
        continue;
      }
      // A symlink is neither a file nor a directory to readdir, and retargeting
      // one changes what the project is without touching a byte of content.
      if (e.isSymbolicLink()) {
        const target = await readlink(full).catch(() => null);
        if (target === null) return false;
        parts.push(`${here}\0link\0${target}`);
        continue;
      }
      if (!e.isFile()) continue;
      if (parts.length >= FINGERPRINT_FILE_CAP) return false;
      const st = await stat(full).catch(() => null);
      if (!st) continue;
      if (st.size <= FINGERPRINT_HASH_MAX_BYTES) {
        const buf = await readFile(full).catch(() => null);
        parts.push(`${here}\0${st.size}\0${buf ? createHash('sha256').update(buf).digest('hex') : 'unreadable'}`);
      } else {
        parts.push(`${here}\0${st.size}\0${st.mtimeMs}`);
      }
    }
    return true;
  };
  if (!await walk(folder, '')) return null;
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

export async function changeFingerprint(folder: string, base?: string | null): Promise<string | null> {
  try {
    const inside = await git(['rev-parse', '--is-inside-work-tree'], folder).catch(() => '');
    if (inside.trim() !== 'true') return walkFingerprint(folder);
    // The mission's base, when it has one and this repository still has it.
    // A base that no longer resolves (history rewritten under the run) is not
    // usable, and the HEAD fallback below is the safe reading of it.
    const pinned = base && await git(['rev-parse', '--verify', '--quiet', base], folder)
      .then(() => true).catch(() => false) ? base : null;
    // A repository with no commit yet has no HEAD to compare against, and a
    // mission that starts one is ordinary — so the comparison falls back to
    // git's empty tree rather than failing, which would make every run with a
    // required reviewer impossible to finish until someone committed.
    const head = pinned ? null : ((await git(['rev-parse', 'HEAD'], folder).catch(() => '')).trim() || null);
    const from = pinned ?? head ?? EMPTY_TREE;
    // Every path that differs from the comparison point, hashed by the content
    // that is in the working tree RIGHT NOW — not by the text of a diff.
    //
    // That distinction is the whole rule. A diff renders the same file two
    // different ways depending on whether it is tracked yet: as an untracked
    // blob before a commit, as a diff hunk after one. So a fingerprint built
    // from diff text moved when the director committed work it had already
    // shown the reviewer, and a PASS on unchanged code read as stale. Asking
    // each path for its content answers the question the gate actually has —
    // "is this the code that was reviewed?" — and a commit does not change it.
    //
    // `--relative` on both halves, so the paths are spelled the same way (from
    // this folder) and can be de-duplicated and handed back to `hash-object`.
    // -z on both, because git C-quotes any path with a quote, a tab or a
    // non-ASCII character otherwise, and a quoted path is not a path.
    //
    // `--no-renames`, because rename detection makes the ANSWER depend on
    // whether the work has been committed yet. A mission that renames a file
    // without staging it shows up as a deleted source plus an untracked
    // destination — two paths. Commit it and git recognises the rename and
    // reports one. The tree is identical either way, so the fingerprint has to
    // be identical too: with detection on, the closing commit moved the hash
    // and the post-commit gate interrupted a mission whose PASS was good.
    const changed = (await git(
      ['diff', '--name-only', '-z', '--relative', '--no-renames', '--no-color', '--no-ext-diff', from, '--', '.'],
      folder, 60_000,
    )).split('\0');
    const untracked = (await git(['ls-files', '--others', '--exclude-standard', '-z'], folder)).split('\0');
    const paths = [...new Set([...changed, ...untracked])]
      // The mission doc and the crew's scratch space are Foreman's own and
      // change constantly; they are not the work under review, and the deck
      // does not show them to the reviewer either.
      .filter((p) => p && !p.startsWith('.foreman/') && p !== '.foreman')
      .sort();
    // The comparison point is part of the hash — two runs from different bases
    // must not collide — and which KIND of point it was, so a pinned hash and
    // a HEAD-relative one can never be mistaken for each other.
    const parts: string[] = [pinned ? `BASE\0${pinned}` : `HEAD\0${head || 'none'}`];
    // Whether git tracks the executable bit here. It is the one piece of file
    // MODE git records, and `chmod -x` on a reviewed script is a change to the
    // work that no content hash can see — the final diff shows it, so the gate
    // must too. Asked rather than assumed, because on a filesystem where git
    // ignores the bit (`core.filemode=false`, the Windows default) reading it
    // would make a chmod that git itself does not see invalidate a PASS.
    const filemode = (await git(['config', '--get', 'core.filemode'], folder).catch(() => 'true')).trim() !== 'false';
    // What each path IS, before anything is hashed: lstat, not stat, so a
    // symlink is judged as a link and not as whatever it points at.
    type Entry = { p: string; line: string } | { p: string; hashMe: true };
    const entries: Entry[] = [];
    const modes = new Map<string, string>();
    for (const p of paths) {
      const full = path.resolve(folder, p);
      const st = await lstat(full).catch(() => null);
      // A path that differs from the base and is not there any more was
      // deleted, which is a change like any other with no blob to hash.
      if (!st) { entries.push({ p, line: `${p}\0deleted` }); continue; }
      if (st.isSymbolicLink()) {
        // Retargeting a link changes what the project is without changing a
        // byte of content, and `hash-object` would follow it and see no
        // difference — so the link's target goes into the hash instead,
        // exactly as walkFingerprint does above.
        const target = await readlink(full).catch(() => null);
        // A link that cannot be read is a fingerprint that cannot be trusted.
        if (target === null) return null;
        entries.push({ p, line: `${p}\0link\0${target}` });
        continue;
      }
      // A directory among the changed paths is a SUBMODULE — that is the only
      // way git reports one — and what changed about it is which commit it
      // points at, plus whatever is uncommitted inside it. Recording it as a
      // shape ("not a file") collapsed every revision to one marker, so moving
      // a submodule from one commit to another after a PASS left the
      // fingerprint untouched and cleared the gate.
      if (st.isDirectory()) {
        const at = (await git(['rev-parse', 'HEAD'], full).catch(() => '')).trim();
        if (!at) {
          // Not a work tree: a plain directory where the base had a file. A
          // change of shape, and the content it holds is hashed under its own
          // paths anyway. But a directory that IS a repository whose HEAD will
          // not answer is a submodule nobody can pin, and that fails closed.
          const isRepo = await stat(path.join(full, '.git')).then(() => true).catch(() => false);
          if (isRepo) return null;
          entries.push({ p, line: `${p}\0not-a-file` });
          continue;
        }
        // The submodule's own working tree, by the same rule as this one: its
        // commit is the pointer, and this covers anything uncommitted inside
        // it — a dirty submodule is work too, and recursion is how nested ones
        // are reached.
        const inner = await changeFingerprint(full, at);
        if (inner === null) return null;
        entries.push({ p, line: `${p}\0submodule\0${at}\0${inner}` });
        continue;
      }
      // A socket, a device, a fifo: no blob to hash, and `hash-object` would
      // fail on it. Recorded as the change of shape it is rather than failing
      // the whole fingerprint.
      if (!st.isFile()) { entries.push({ p, line: `${p}\0not-a-file` }); continue; }
      // The executable bit rides with the content, by git's own rule: it reads
      // S_IXUSR and nothing else, recording 100755 or 100644. Testing all three
      // execute bits would call a file git considers 644 executable, and a
      // chmod git does not see would then invalidate a PASS.
      modes.set(p, filemode && (st.mode & 0o100) !== 0 ? 'x' : '-');
      entries.push({ p, hashMe: true });
    }
    // Hashed in batches rather than one process per file: a refactor touching
    // several hundred files is ordinary, and the gate asks this question at
    // every review request and again at the end of the run.
    const blobs = new Map<string, string>();
    const files = entries.filter((e): e is { p: string; hashMe: true } => 'hashMe' in e).map((e) => e.p);
    for (let i = 0; i < files.length; i += 200) {
      const chunk = files.slice(i, i + 200);
      // No catch: a file that exists and whose hash cannot be read is a
      // fingerprint that cannot be trusted, and the honest answer for the
      // whole thing is then "cannot verify" — see the outer catch. A short
      // answer is the same kind of failure, so it throws rather than guessing
      // which hash belongs to which path.
      const out = (await git(['hash-object', '--', ...chunk], folder, 60_000)).split('\n').map((l) => l.trim()).filter(Boolean);
      if (out.length !== chunk.length) {
        throw new Error(`git hash-object answered ${out.length} hashes for ${chunk.length} paths`);
      }
      chunk.forEach((p, j) => blobs.set(p, out[j]));
    }
    for (const e of entries) {
      parts.push('line' in e ? e.line : `${e.p}\0${modes.get(e.p)}\0${blobs.get(e.p)}`);
    }
    return createHash('sha256').update(parts.join('\n')).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Whether this checkout holds work no commit has: true dirty, false clean,
 * NULL when git would not answer.
 *
 * `dirtyPaths` cannot be used where the answer guards a delete — it swallows
 * its own failures and returns `[]`, so a git that could not run reads exactly
 * like a clean tree. In front of `git worktree remove --force` that difference
 * is somebody's uncommitted work, so this reports the three states there
 * really are and lets the caller treat the third as "assume there is
 * something".
 *
 * Untracked files count, and ignored ones do not: `.env` and a data directory
 * are the human's own and would not have been committed by the mission either,
 * while an untracked source file is work.
 */
export async function uncommittedState(folder: string): Promise<boolean | null> {
  try {
    const out = await git(['status', '--porcelain', '--untracked-files=normal'], folder);
    return out.trim().length > 0;
  } catch {
    return null;
  }
}

export async function dirtyPaths(folder: string, limit = 8): Promise<string[]> {
  try {
    const out = await git(['status', '--porcelain', '--untracked-files=normal'], folder);
    return out.split('\n').map((l) => l.slice(3).trim()).filter(Boolean).slice(0, limit);
  } catch {
    return [];
  }
}

export async function startMissionBranch(folder: string, mission: string, runId: string): Promise<MissionGit | { error: string }> {
  const info = await gitInfo(folder);
  if (!info.repo) return { error: 'not a git repository' };
  const branch = missionBranchName(mission, runId);
  try {
    await git(['checkout', '-b', branch], folder);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  return { branch, base: info.branch ?? 'HEAD', baseHead: info.head ?? null };
}

/**
 * The branch takes the run's title once there is one. Branches are created
 * before the title exists (the title is a model call that lands seconds
 * later), so they started from the brief's first words — and briefs that all
 * open with the same boilerplate gave every run the same name. Renamed in
 * place, only while nothing has been committed on it and it is still checked
 * out. Returns the new name, or null when it was left as it was.
 */
export async function renameMissionBranch(folder: string, from: string, title: string, runId: string): Promise<string | null> {
  const to = missionBranchName(title, runId);
  if (to === from) return null;
  const info = await gitInfo(folder);
  if (!info.repo || info.branch !== from) return null;
  try {
    await git(['branch', '-m', from, to], folder);
    return to;
  } catch {
    return null;
  }
}

/**
 * Back on the mission's branch for a resume. Returns null when already or
 * now there, else why not — a dirty tree that would be clobbered, typically.
 */
export async function ensureMissionBranch(folder: string, branch: string): Promise<string | null> {
  const info = await gitInfo(folder);
  if (!info.repo) return 'the folder is no longer a git repository';
  if (info.branch === branch) return null;
  try {
    await git(['checkout', branch], folder);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Commits whatever the mission left uncommitted, on its branch, as the user
 * (their git config), falling back to a Foreman identity only when the
 * repository has none. Then counts the branch's commits since its base.
 */
export async function closeMissionBranch(folder: string, g: MissionGit, message: string): Promise<MissionGit & { committed: boolean; error?: string }> {
  const out: MissionGit & { committed: boolean; error?: string } = { ...g, committed: false };
  try {
    const info = await gitInfo(folder);
    if (!info.repo) return { ...out, error: 'not a git repository' };
    if (info.branch !== g.branch) return { ...out, error: `the folder is on ${info.branch ?? 'another branch'}, not ${g.branch}; nothing committed` };
    if (info.dirty) {
      await git(['add', '-A', '--', '.'], folder);
      const identity = ['-c', 'user.name=Foreman', '-c', 'user.email=foreman@localhost'];
      const hasName = await git(['config', 'user.name'], folder).then((v) => v.trim().length > 0).catch(() => false);
      await git([...(hasName ? [] : identity), 'commit', '-q', '-m', message], folder);
      out.commit = (await git(['rev-parse', '--short', 'HEAD'], folder)).trim();
      out.committed = true;
    }
    if (g.baseHead) {
      out.commits = Number((await git(['rev-list', '--count', `${g.baseHead}..HEAD`], folder)).trim()) || 0;
    } else {
      out.commits = Number((await git(['rev-list', '--count', 'HEAD'], folder)).trim()) || 0;
    }
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The pull request: the one outward-facing act, and only ever on a button
// ---------------------------------------------------------------------------

/** `git@github.com:o/r.git` or `https://host/o/r(.git)` → the repository's web page. Null for anything else. */
export function remoteWebUrl(remote: string | undefined): { host: string; web: string; path: string } | null {
  if (!remote) return null;
  let m = /^git@([^:]+):(.+?)(?:\.git)?\/?$/.exec(remote.trim());
  if (m) return { host: m[1].toLowerCase(), path: m[2], web: `https://${m[1]}/${m[2]}` };
  m = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/.exec(remote.trim());
  if (m) return { host: m[1].toLowerCase(), path: m[2], web: `https://${m[1]}/${m[2]}` };
  m = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(remote.trim());
  if (m) return { host: m[1].toLowerCase(), path: m[2], web: `https://${m[1]}/${m[2]}` };
  return null;
}

/** Where a human finishes the pull request in a browser when `gh` is not around: GitHub, GitLab and Bitbucket forms; null elsewhere. */
export function compareUrl(remote: string | undefined, base: string, branch: string): string | null {
  const r = remoteWebUrl(remote);
  if (!r) return null;
  const enc = encodeURIComponent;
  if (r.host === 'github.com' || r.host.endsWith('.github.com')) return `${r.web}/compare/${enc(base)}...${enc(branch)}?expand=1`;
  if (r.host.includes('gitlab')) return `${r.web}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${enc(branch)}&merge_request%5Btarget_branch%5D=${enc(base)}`;
  if (r.host.includes('bitbucket')) return `${r.web}/pull-requests/new?source=${enc(branch)}&dest=${enc(base)}`;
  return `${r.web}`;
}

/** How much of a reviewer's findings go in the body; the rest is in the run's record. */
const FINDINGS_HEAD = 800;

/**
 * The pull request as Foreman drafts it: the run's title, and a body a reviewer
 * can read without opening Foreman.
 *
 * `reviews` is passed in rather than read from the run's record here, because
 * this module knows about git and nothing else — and because the caller is the
 * only one that knows which verdicts are the ones this branch was judged by.
 */
export function prDraft(
  run: { title?: string; mission: string; costUsd: number; costBasis?: string; git?: MissionGit },
  missionDoc: string | null,
  reviews?: readonly ReviewVerdict[],
): { title: string; body: string } {
  const first = run.mission.split('\n').find((l) => l.trim())?.trim() ?? 'Mission';
  const title = (run.title || first).slice(0, 120);
  const boxes = (missionDoc ?? '').split('\n').filter((l) => /^\s*[-*] \[[ xX]\]/.test(l)).map((l) => l.trim());
  const spend = run.costBasis === 'priced' || run.costBasis === undefined ? `$${run.costUsd.toFixed(2)}` : run.costBasis;
  const parts = [
    '## Mission', '', run.mission.trim(), '',
  ];
  if (boxes.length) parts.push('## Done when', '', ...boxes, '');
  // Who reviewed this before it was offered to a human, and what they said.
  // The whole point of the reviewer gate is that the answer travels with the
  // work; a PASS nobody outside Foreman can see is worth nothing on a branch.
  if (reviews?.length) {
    parts.push('## Review', '');
    for (const v of reviews) {
      parts.push(`**${v.name}: ${v.accepted ? 'accepted by the owner without a PASS' : v.pass ? 'PASS' : 'FAIL'}**`);
      const head = v.findings.trim();
      if (head) {
        parts.push('', head.length > FINDINGS_HEAD ? `${head.slice(0, FINDINGS_HEAD).trimEnd()}\n\n… the rest is in the run's record.` : head);
      }
      parts.push('');
    }
  }
  parts.push('---', `Run by [Foreman](https://github.com/amenophis1er/foreman) on branch \`${run.git?.branch ?? ''}\` from \`${run.git?.base ?? ''}\` · spend ${spend}.`);
  return { title, body: parts.join('\n') };
}

/** `git push -u origin <branch>`, as the user. Null on success, git's reason otherwise. */
export async function pushBranch(folder: string, branch: string): Promise<string | null> {
  try {
    await git(['push', '-u', 'origin', branch], folder, 5 * 60_000);
    return null;
  } catch (err) {
    const t = err instanceof Error ? err.message : String(err);
    if (/could not read Username|Authentication failed|Permission denied|terminal prompts disabled/i.test(t)) {
      return 'Git could not authenticate to the remote. Set up a credential helper or gh auth, or use an SSH remote with a key this machine has.';
    }
    return t.replace(/^git push:\s*/, 'git push failed: ');
  }
}

/** Is GitHub's CLI here and signed in? Best effort, a few seconds at most. */
export async function ghReady(): Promise<{ present: boolean; authed: boolean }> {
  return new Promise((resolve) => {
    execFile('gh', ['auth', 'status'], { timeout: 8_000 }, (err) => {
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return resolve({ present: false, authed: false });
      resolve({ present: true, authed: !err });
    });
  });
}

/** What became of a pull request, from gh: open, merged or closed. Null when gh cannot say. */
export function pullRequestState(folder: string, url: string): Promise<{ state: 'open' | 'merged' | 'closed'; mergedAt?: string; number?: number } | null> {
  return new Promise((resolve) => {
    execFile('gh', ['pr', 'view', url, '--json', 'state,mergedAt,number'], {
      cwd: folder, timeout: 15_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const d = JSON.parse(String(stdout)) as { state?: string; mergedAt?: string | null; number?: number };
        const state = d.state === 'MERGED' ? 'merged' : d.state === 'CLOSED' ? 'closed' : d.state === 'OPEN' ? 'open' : null;
        resolve(state ? { state, mergedAt: d.mergedAt ?? undefined, number: d.number } : null);
      } catch { resolve(null); }
    });
  });
}

/**
 * The repository's default branch as origin sees it, from the remote HEAD git
 * recorded at clone time, then from the usual names, and `main` as the last
 * word. Local only: no network, so it works offline and cannot hang.
 */
export async function defaultBranch(folder: string): Promise<string> {
  try {
    const ref = (await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], folder)).trim();
    const name = ref.replace(/^origin\//, '');
    if (name) return name;
  } catch { /* no remote HEAD recorded */ }
  for (const name of ['main', 'master']) {
    try {
      await git(['rev-parse', '--verify', `refs/remotes/origin/${name}`], folder);
      return name;
    } catch { /* not this one */ }
  }
  return 'main';
}

/** Does origin have this branch? Asks the remote, and says no if it cannot ask. */
export async function remoteHasBranch(folder: string, branch: string): Promise<boolean> {
  try {
    const out = await git(['ls-remote', '--heads', 'origin', branch], folder, 10_000);
    return out.trim().length > 0;
  } catch {
    // Offline or unauthenticated: fall back to what the last fetch recorded.
    try {
      await git(['rev-parse', '--verify', `refs/remotes/origin/${branch}`], folder);
      return true;
    } catch { return false; }
  }
}

/**
 * What a pull request from this mission should actually target.
 *
 * A finished mission leaves the checkout on its own branch, so the next
 * mission is branched from *that* — and records it as its base. That base
 * lives only on this machine, so `gh pr create --base foreman/…` fails and a
 * compare URL built from it 404s. When the recorded base is not on the
 * remote, the default branch is the honest target, and the caller says so
 * rather than quietly retargeting the request.
 */
export async function resolvePrBase(folder: string, recorded: string): Promise<{ base: string; fellBack: boolean }> {
  if (recorded && await remoteHasBranch(folder, recorded)) return { base: recorded, fellBack: false };
  const base = await defaultBranch(folder);
  return { base, fellBack: base !== recorded };
}

// ---------------------------------------------------------------------------
// A worktree per mission: the repository's own checkout is never borrowed
// ---------------------------------------------------------------------------

/**
 * A worktree of the mission's own, at `wtPath`, on a branch of its own.
 *
 * Unlike `startMissionBranch`, this leaves the repository's checkout exactly
 * as it was — no branch is checked out there, nothing uncommitted moves — so
 * several missions can run in one project at once without stepping on each
 * other's HEAD.
 *
 * The base is the repository's DEFAULT branch, deliberately not whatever is
 * checked out right now: basing on the current HEAD is what produced pull
 * requests against branches that exist nowhere but one laptop, because the
 * previous mission had left the checkout on its own `foreman/…` branch. The
 * default branch is taken from the local head when there is one and from
 * `origin/<it>` when there is not, so a clone that never checked main out is
 * still branched from main. A repository with no origin and no `main` has no
 * default branch to use, and
 * there the current HEAD is the only honest base — so it is used, and recorded
 * as `base`, rather than guessing a name that does not resolve.
 *
 * Resolves to the record for the run plus where it put it, or to one sentence
 * on why it could not.
 */
export async function addMissionWorktree(
  repo: string, wtPath: string, mission: string, runId: string,
): Promise<MissionGit & { path: string } | { error: string }> {
  const info = await gitInfo(repo);
  if (!info.repo) return { error: 'not a git repository' };
  const branch = missionBranchName(mission, runId);
  let base = await defaultBranch(repo);
  // `defaultBranch` answers with a name, not with a ref that must exist: it
  // falls back to 'main' for a repository that has no remote at all. So the
  // name has to be turned into a start point, and a LOCAL head is only the
  // first place to look: a clone made with `--single-branch -b release/x`, or
  // any repository whose default branch was never checked out, has an
  // `origin/main` and no `main`. Going straight to the current HEAD there is
  // the very failure this function exists to prevent — the mission would be
  // based on whatever the last mission left checked out. The remote-tracking
  // ref is a legal `git worktree add` start point and is the default branch as
  // origin has it, so it is tried before giving up on the name entirely.
  let start = base;
  const resolves = (ref: string) => git(['rev-parse', '--verify', '--quiet', ref], repo).then(() => true).catch(() => false);
  if (!await resolves(`refs/heads/${base}`)) {
    if (await resolves(`refs/remotes/origin/${base}`)) {
      // `base` stays the plain branch name even though the start point was
      // `origin/<base>`: it is what a pull request targets and what
      // `resolvePrBase`/`remoteHasBranch` ask origin about, and neither
      // understands a remote-qualified ref. Read `base` as "the branch this
      // mission is a change to", not as "the ref it was cut from".
      start = `refs/remotes/origin/${base}`;
    } else {
      base = start = info.branch ?? 'HEAD';
    }
  }
  try {
    await mkdir(path.dirname(wtPath), { recursive: true });
    await git(['worktree', 'add', wtPath, '-b', branch, start], repo, 120_000);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  // Read the sha from the worktree, not from the repository: that is the
  // commit the mission's work will be measured against. A repository with no
  // commit yet has none, and null is the truthful answer.
  const baseHead = (await git(['rev-parse', '--verify', 'HEAD'], wtPath).catch(() => '')).trim() || null;
  return { branch, base, baseHead, path: wtPath };
}

/**
 * The worktree goes away when the mission does; the branch stays, because the
 * branch is the mission's work. Run from the repository, since the worktree's
 * own directory is what is being removed. Null on success, one sentence
 * otherwise — and a path that is already gone is a success, not a failure:
 * the caller asked for it to not be there, and it is not there.
 */
export async function removeMissionWorktree(repo: string, wtPath: string): Promise<string | null> {
  const present = await stat(wtPath).then(() => true).catch(() => false);
  if (present) {
    try {
      await git(['worktree', 'remove', '--force', wtPath], repo, 60_000);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
  await pruneWorktrees(repo);
  return null;
}

/**
 * Forget worktrees whose directories a human (or a crashed run) deleted.
 * Housekeeping, never worth failing a caller over, so it swallows everything.
 */
export async function pruneWorktrees(repo: string): Promise<void> {
  await git(['worktree', 'prune'], repo).catch(() => '');
}

/**
 * Is every commit on `branch` already in `base` — is the mission's work landed?
 * Local only, no network, so it answers offline and cannot hang: it asks what
 * `base..branch` still contains.
 *
 * Null when git cannot answer at all (the base ref is gone, typically), which
 * the caller must read as "cannot tell" and warn about. Reading it as "merged"
 * would delete a branch holding work nobody has.
 */
export async function worktreeBranchMerged(repo: string, branch: string, base: string): Promise<boolean | null> {
  try {
    const out = (await git(['rev-list', '--count', `${base}..${branch}`], repo)).trim();
    if (!/^\d+$/.test(out)) return null;
    return Number(out) === 0;
  } catch {
    return null;
  }
}

/** `gh pr create`, as the user. Resolves to the PR's URL, or to why not. */
export function createPullRequest(folder: string, opts: { base: string; branch: string; title: string; body: string }): Promise<{ url?: string; error?: string }> {
  return new Promise((resolve) => {
    execFile('gh', ['pr', 'create', '--base', opts.base, '--head', opts.branch, '--title', opts.title, '--body', opts.body], {
      cwd: folder, timeout: 60_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
    }, (err, stdout, stderr) => {
      if (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return resolve({ error: 'gh is not installed' });
        const t = String(stderr || err.message).trim();
        const existing = /already exists:\s*(https?:\S+)/.exec(t);
        if (existing) return resolve({ url: existing[1] });
        return resolve({ error: `gh pr create: ${t.split('\n').filter(Boolean).pop() ?? t}` });
      }
      const url = String(stdout).split('\n').map((l) => l.trim()).find((l) => /^https?:\/\//.test(l));
      resolve(url ? { url } : { error: 'gh did not return a pull request URL' });
    });
  });
}
