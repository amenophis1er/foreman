import React from 'react';

/**
 * A connection's health as a colour and a word. The word is what a reader
 * goes by — a dot alone is colour alone, which Foreman never ships (see
 * StatusBadge) — and the server's one-line detail rides as the tooltip.
 * `null` health is a row nobody has probed yet: neutral, never green.
 */
export const HEALTH_META = {
  ok: { color: 'var(--status-good)', label: 'ok' },
  'stale-login': { color: 'var(--status-warning)', label: 'stale login' },
  'no-key': { color: 'var(--status-warning)', label: 'no key' },
  unreachable: { color: 'var(--status-critical)', label: 'unreachable' },
  'no-codex': { color: 'var(--status-critical)', label: 'no Codex' },
  unsupported: { color: 'var(--status-critical)', label: 'cannot be used' },
};
const UNCHECKED = { color: 'var(--ink-2)', label: 'checking' };
const MISSING = { color: 'var(--status-critical)', label: 'missing' };

function metaOf(health) {
  return health ? HEALTH_META[health.state] ?? UNCHECKED : UNCHECKED;
}

/**
 * One sentence for a connection that is not ok — "Codex (stale login): the
 * login could not be refreshed — run `codex login`" — or null when there is
 * nothing to warn about. The detail is the server's own words; only the name
 * and the state's word are added.
 */
export function healthSentence(name, health) {
  if (!health || health.state === 'ok') return null;
  const m = HEALTH_META[health.state] ?? UNCHECKED;
  return `${name} (${m.label}): ${health.detail}`;
}

/** Dot, and the word unless `bare` — then the word is the tooltip's first line. */
export function HealthDot({ health, bare, missing, style }) {
  const m = missing ? MISSING : metaOf(health);
  const title = missing ? 'not in the connections list' : health ? `${m.label} — ${health.detail}` : 'not checked yet';
  return (
    <span title={title} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flex: '0 0 auto', ...style }}>
      <span style={{ width: 7, height: 7, borderRadius: 'var(--r-pill)', background: m.color, flex: '0 0 auto' }} />
      {!bare && <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--ink-1)', whiteSpace: 'nowrap' }}>{m.label}</span>}
    </span>
  );
}
