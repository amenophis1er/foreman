/**
 * The mission's rules, for an agent that is Codex itself, run through yoke.
 *
 * policy.ts knows Claude Code's tools: `Write` and `Edit` with a `file_path`,
 * and a Bash whose working directory persists. Codex has neither. Its edits
 * are one tool, `apply_patch`, with the paths inside the patch text, and each
 * shell call names its own `cwd`. Passed to policy.ts as they are, a patch
 * writing `../../x` would be an unknown tool with no path — the folder
 * boundary would simply not see it. So each call is translated here into the
 * terms policy.ts decides in, and anything with no translation is refused.
 *
 * Two answers differ from a Claude worker's, both because Codex runs its
 * commands in a sandbox Foreman does not open further mid-run:
 *
 *  - Leaving the sandbox (`outsideSandbox`) is refused, never asked: a yes
 *    runs that command with the human's full rights.
 *  - Leaving the mission folder is refused, never asked: the sandbox would
 *    still block the write after a human approved it, and a card whose
 *    "Allow" cannot work is worse than a clear no. Folders already granted
 *    when the worker starts are opened in the sandbox, and count as inside.
 *
 * The browser's tools are Claude's too, under the same names, so policy.ts
 * decides them as they are. That matters more here: the browser server runs
 * outside the sandbox, and those rules are all that holds it.
 */
import path from 'node:path';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { bashEscape, isClaudeSettings, isTempPath, tempDirDenial, underAnyRoot, WORK_DIR } from './policy.js';

/**
 * Why Codex cannot be used where the project has this rule for Bash, or null.
 *
 * Codex does everything through its shell, reading included. Where the human
 * denies commands it could not open a file, and that rule is not ours to
 * relax. Where they are asked about, an agent that only reads would raise a
 * card for every look, and an "always" there would free the workers' too.
 */
export function codexShellProblem(bash: string | undefined, reads: boolean): string | null {
  if (bash !== 'deny' && !(reads && bash === 'ask')) return null;
  return `this project ${bash === 'deny' ? 'denies' : 'asks about'} shell commands (Bash), and Codex ${bash === 'deny' ? 'does everything' : 'reads files only'} ` +
    'through them — allow Bash in the project\'s rules, or choose a connection that is not Codex';
}

/** A call as yoke's gate is asked about it (its `ToolCall`, the part used here). */
export interface CodexCall {
  id: string;
  /** app: one of the tools Foreman itself gave the agent. */
  source: 'app' | 'agent';
  tool: string;
  input: Record<string, unknown>;
}
export type CodexDecision = { decision: 'allow' } | { decision: 'deny'; reason?: string };

/** One file a patch touches. `Write` creates it; `Edit` changes, removes or renames it. */
export interface PatchTarget { tool: 'Write' | 'Edit'; path: string }

const PATCH_FILE_RE = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/;
const PATCH_MARKER_RE = /^\*\*\* (Begin Patch|End Patch|End of File)$/;
/**
 * What Codex's parser (Rust) trims from a line, and nothing else. JavaScript's
 * own set differs twice: it leaves U+0085, which hid a header, and takes
 * U+FEFF, which is part of the file's name to Codex.
 */
const RUST_SPACE = '[\\t-\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]+';
const PATCH_TRIM_RE = new RegExp(`^${RUST_SPACE}|${RUST_SPACE}$`, 'g');
const trimmed = (s: string): string => s.replace(PATCH_TRIM_RE, '');

/**
 * Every file an `apply_patch` text touches, resolved against `cwd`; null when
 * it cannot be read with certainty — no files at all, or a `***` line that is
 * not one of the format's own. Null means refuse: a header this does not
 * recognise may be one Codex does.
 *
 * Lines are trimmed before they are matched, as Codex's own parser does for
 * its headers, so an indented `*** Add File:` cannot slip past. A context line
 * that happens to look like a header is then read as one, which can only
 * refuse too much. A header behind other invisible characters, and a path with
 * space around it (part of the name to Codex), are refused rather than read.
 */
export function patchTargets(patch: string, cwd: string): PatchTarget[] | null {
  const out: PatchTarget[] = [];
  for (const raw of patch.split('\n')) {
    const line = trimmed(raw);
    const file = PATCH_FILE_RE.exec(line);
    if (file) {
      if (file[2] !== trimmed(file[2])) return null;
      out.push({ tool: file[1] === 'Add File' ? 'Write' : 'Edit', path: path.resolve(cwd, file[2]) });
    } else if (!PATCH_MARKER_RE.test(line)) {
      const visible = line.replace(/^[\p{C}\p{Z}]+/u, '');
      if (raw.startsWith('***') || /^\*\*\* (Add File|Update File|Delete File|Move to|Environment ID):/.test(visible)) return null;
    }
  }
  return out.length ? out : null;
}

/** Codex's own tools that only read, as the tools policy.ts knows them by; empty for any other. */
function readsLike(tool: string, input: Record<string, unknown>): string[] {
  if (tool === 'view_image') return ['Read'];
  if (tool !== 'webrun') return [];
  // One tool searches and opens pages, and one call can do both: it is held to
  // the rule for each, and to both when it says neither.
  const does = Object.keys(input).filter((k) => k !== 'response_length');
  const search = does.some((k) => k.endsWith('_query'));
  const fetch = does.some((k) => !k.endsWith('_query'));
  return [...(search || !fetch ? ['WebSearch'] : []), ...(fetch || !search ? ['WebFetch'] : [])];
}

/** How each asks for what it cannot do: a worker has only its report, the director can ask the human. */
const stuck = (director: boolean, what: string): string => director
  ? `ask the human with ask_human to do it themselves, naming ${what}, or finish without it and say so.`
  : `end your turn with "BLOCKED: <${what}>".`;

const sandboxDenial = (director: boolean): string =>
  'Denied: you may not run anything outside your sandbox. Inside it you can write in the working directory ' +
  'and use the network. You cannot write in .git: leave your changes uncommitted, Foreman commits them. If the task ' +
  `cannot be done inside the sandbox, ${stuck(director, 'what you need')}`;

function outsideDenial(p: string, folder: string, director: boolean): string {
  if (isTempPath(p)) return tempDirDenial(p, folder);
  return `Denied: ${p} is outside the mission folder, and you cannot be let out of it. Work inside ${folder} ` +
    `(scratch files under ${WORK_DIR}/). If the task needs that path, ${stuck(director, 'the path and why')}`;
}

export interface CodexGateOptions {
  folder: string;
  /** The folders outside the mission's that this worker's sandbox was opened for. */
  allowedRoots: ReadonlySet<string>;
  /** The mission's policy for this worker, with its shell starting in `shellCwd`. One is made per call. */
  policy(shellCwd: string): CanUseTool;
  /** A call refused here, before policy.ts was asked. */
  onDeny(toolName: string, reason: string): void;
  /** The mission's director rather than a worker of it. */
  director?: boolean;
}

/** The gate yoke asks before every call of a Codex worker or director. */
export function codexGate(
  { folder, allowedRoots, policy, onDeny, director = false }: CodexGateOptions,
): (call: CodexCall, context: { signal: AbortSignal }) => Promise<CodexDecision> {
  const deny = (tool: string, reason: string): CodexDecision => {
    onDeny(tool, reason);
    return { decision: 'deny', reason };
  };

  return async ({ id, source, tool, input }, { signal }) => {
    const ask = async (name: string, given: Record<string, unknown>, cwd = folder, askId = id): Promise<CodexDecision> => {
      const r = await policy(cwd)(name, given, { signal, toolUseID: askId, requestId: askId } as Parameters<CanUseTool>[2]);
      return r?.behavior === 'allow' ? { decision: 'allow' } : { decision: 'deny', reason: r?.message };
    };
    const roots = [folder, ...allowedRoots];

    if (source === 'app') return ask(`mcp__foreman__${tool}`, input);
    if (input.outsideSandbox === true) return deny(tool, sandboxDenial(director));

    if (tool === 'Bash' || tool === 'apply_patch') {
      const { command, cwd: given } = input;
      if (typeof command !== 'string' || typeof given !== 'string') {
        return deny(tool, 'Denied: this call does not say what it runs and where, so it could not be checked.');
      }
      const cwd = path.resolve(folder, given);

      if (tool === 'Bash') {
        // Where it runs is where its relative writes land, so an outside cwd
        // is the same thing as starting with `cd` there.
        const out = underAnyRoot(cwd, roots) ? bashEscape(command, folder, allowedRoots, { cwd })?.path : cwd;
        return out === undefined ? ask('Bash', input, cwd) : deny(tool, outsideDenial(out, folder, director));
      }

      const targets = patchTargets(command, cwd);
      if (!targets) return deny(tool, 'Denied: the files this patch changes could not be read from it, so it could not be checked.');
      const out = targets.find((t) => !underAnyRoot(t.path, roots));
      if (out) return deny(tool, outsideDenial(out.path, folder, director));
      // One question per kind of change rather than per file. It is put about
      // a file of the project when there is one: `.foreman/` is waved through,
      // and must not carry the rest of the patch with it.
      const bookkeeping = path.join(folder, '.foreman');
      for (const kind of ['Write', 'Edit'] as const) {
        const files = targets.filter((t) => t.tool === kind);
        if (!files.length) continue;
        const shown = files.find((t) => isClaudeSettings(t.path))
          ?? files.find((t) => !underAnyRoot(t.path, [bookkeeping])) ?? files[0];
        const answer = await ask(kind, { file_path: shown.path, patch: command }, cwd, `${id}:${kind}`);
        if (answer.decision !== 'allow') return answer;
      }
      return { decision: 'allow' };
    }

    if (tool.startsWith('mcp__playwright__')) return ask(tool, input);

    // Codex's notes to itself: they touch nothing, so no card is worth raising.
    if (tool === 'update_plan') return { decision: 'allow' };
    const known = readsLike(tool, input);
    for (const name of known) {
      const answer = await ask(name, input, folder, `${id}:${name}`);
      if (answer.decision !== 'allow') return answer;
    }
    return known.length ? { decision: 'allow' } : deny(tool, `Denied: ${tool} is not a tool you may use here. ${director && /agent/i.test(tool) ? 'Start workers with spawn_worker.' : 'Do it with the shell or apply_patch.'}`);
  };
}
