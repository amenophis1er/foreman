import React, { useEffect, useRef, useState } from 'react';
import { Icon } from '../core/Icon';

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
  'broken-gateway': { color: 'var(--status-critical)', label: 'gateway down' },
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

/**
 * Picks a connection: "Default" first (meaning whatever the level above
 * decides), then every connection in the server's order — device rows, then
 * added ones — each with its health. A value that is not in the list (a
 * connection removed since it was chosen) is shown as itself, marked
 * missing, rather than quietly read as Default.
 */
export function ConnectionSelect({
  value = '', onChange, connections, defaultLabel = 'Default', defaultNote,
  allowDefault = true, extra, align = 'left', block = false, disabled, style,
}) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const list = connections ?? [];
  const found = list.find((c) => c.id === value);
  const isExtra = extra && value === extra.value;

  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => { if (root.current && !root.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc); document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const pick = (id, row) => { setOpen(false); if (id !== value) onChange?.(id, row); };
  const loading = connections == null;

  let trigger;
  if (loading) trigger = <span style={{ color: 'var(--ink-2)' }}>Loading connections…</span>;
  else if (isExtra) trigger = <><HealthDot bare health={{ state: 'stale-login', detail: extra.note ?? extra.label }} /><span style={ellipsis}>{extra.label}</span></>;
  else if (found) trigger = <><HealthDot bare health={found.health} /><span style={ellipsis}>{found.name}</span></>;
  else if (value) trigger = <><HealthDot bare missing /><span style={{ ...ellipsis, fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-xs)' }}>{value}</span></>;
  else trigger = <span style={ellipsis}>{defaultLabel}</span>;

  return (
    <div ref={root} style={{ position: 'relative', display: block ? 'block' : 'inline-block', ...(block ? { width: '100%' } : {}), ...style }}>
      <button type="button" disabled={disabled || loading} onClick={() => setOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={open}
        style={{
          display: block ? 'flex' : 'inline-flex', alignItems: 'center', gap: 8, minWidth: 130, maxWidth: block ? undefined : 220,
          padding: '6px 8px 6px 10px', ...(block ? { width: '100%', boxSizing: 'border-box' } : {}),
          background: 'var(--bg-card)', border: `1px solid ${open ? 'var(--ink-2)' : 'var(--line-strong)'}`, borderRadius: 'var(--r-sm)',
          color: 'var(--ink-0)', font: 'inherit', cursor: disabled || loading ? 'default' : 'pointer', textAlign: 'left',
          transition: 'border-color var(--dur-fast) var(--ease)',
        }}>
        <Icon name="provider" size={14} color="var(--ink-2)" />
        <span style={{ flex: 1, display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>{trigger}</span>
        <Icon name="chevronDown" size={14} color="var(--ink-2)" />
      </button>
      {open && (
        <div role="listbox" style={{
          position: 'absolute', top: 'calc(100% + 4px)', [align === 'right' ? 'right' : 'left']: 0, zIndex: 20,
          minWidth: '100%', width: block ? '100%' : 280, maxHeight: 320, overflowY: 'auto',
          background: 'var(--bg-panel)', border: '1px solid var(--line-strong)', borderRadius: 'var(--r-sm)',
          boxShadow: '0 8px 24px rgba(0,0,0,0.28)', padding: 4, display: 'flex', flexDirection: 'column',
        }}>
          {extra && (
            <Option selected={isExtra} disabled title={extra.label} note={extra.note}
              lead={<HealthDot bare health={{ state: 'stale-login', detail: extra.note ?? extra.label }} />} />
          )}
          {allowDefault && <Option selected={!value} title={defaultLabel} note={defaultNote} onClick={() => pick('', undefined)} />}
          {list.map((c) => (
            <Option key={c.id} selected={c.id === value} title={c.name} note={c.health?.detail}
              lead={<HealthDot bare health={c.health} />} onClick={() => pick(c.id, c)} />
          ))}
          {!list.length && <div style={{ padding: 8, fontSize: 'var(--fs-xs)', color: 'var(--ink-2)' }}>No connections.</div>}
        </div>
      )}
    </div>
  );
}

const ellipsis = { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 };

function Option({ selected, disabled, title, note, lead, onClick }) {
  const [hover, setHover] = useState(false);
  return (
    <button type="button" role="option" aria-selected={selected} aria-disabled={disabled || undefined}
      onClick={disabled ? undefined : onClick} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      style={{
        display: 'grid', gridTemplateColumns: '14px 1fr', gap: 8, alignItems: 'start', padding: '6px 8px', textAlign: 'left',
        border: 0, borderRadius: 'var(--r-sm)', font: 'inherit', color: disabled ? 'var(--ink-2)' : 'var(--ink-0)',
        background: hover && !disabled ? 'var(--bg-hover)' : 'transparent', cursor: disabled ? 'default' : 'pointer',
      }}>
      <span style={{ paddingTop: 2 }}>{selected && <Icon name="check" size={14} color="var(--brand)" />}</span>
      <span style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: selected ? 'var(--fw-semibold)' : 'inherit' }}>
          {lead}<span style={ellipsis}>{title}</span>
        </span>
        {note && <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--ink-2)' }}>{note}</span>}
      </span>
    </button>
  );
}
