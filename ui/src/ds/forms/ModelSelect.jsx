import React, { useEffect, useRef, useState } from 'react';
import { Icon } from '../core/Icon';
import { HealthDot } from './ConnectionHealth';
import { groupByProvider, readRecent, recentRows, rememberModel, rowKey, searchModels, SHORT_LIST } from './modelMenu';

/** Used until `GET /models` answers (or when it fails). Same shape the endpoint returns. */
export const FALLBACK_MODELS = [
  { id: 'fable', label: 'Fable', model: 'latest', cost: 4, note: 'Frontier. Long-horizon planning and verification.' },
  { id: 'opus', label: 'Opus', model: 'latest', cost: 3, note: 'Deep reasoning for hard refactors.' },
  { id: 'sonnet', label: 'Sonnet', model: 'latest', cost: 2, note: 'Balanced. The usual worker.' },
  { id: 'haiku', label: 'Haiku', model: 'latest', cost: 1, note: 'Fast and cheap for reads and mechanical edits.' },
];
const INHERIT = { id: '', label: 'Default', model: 'inherits your Claude Code default', cost: 0 };

/**
 * Loads the model list once. `source` is a URL (`'/models'` → `{models:[…]}`) or an async function returning the array.
 * Pass a stable reference (module-level fn or constant string), not an inline closure.
 */
function useModels(source) {
  const [state, setState] = useState({ models: null, loading: Boolean(source), error: null });
  useEffect(() => {
    if (!source) return undefined;
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    const p = typeof source === 'string'
      ? fetch(source).then((r) => { if (!r.ok) throw new Error(`${r.status} from ${source}`); return r.json(); }).then((j) => j.models || j)
      : Promise.resolve().then(source);
    p.then((models) => live && setState({ models, loading: false, error: null }))
      .catch((e) => live && setState({ models: null, loading: false, error: String(e && e.message || e) }));
    return () => { live = false; };
  }, [source]);
  return state;
}

function CostMark({ cost }) {
  if (!cost) return <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-xs)', color: 'var(--ink-2)' }}>—</span>;
  return (
    <span aria-label={`cost ${cost} of 4`} style={{ display: 'inline-flex', gap: 2 }}>
      {[1, 2, 3, 4].map((i) => <span key={i} style={{ width: 4, height: 10, borderRadius: 1, background: i <= cost ? 'var(--ink-1)' : 'var(--line-strong)' }} />)}
    </span>
  );
}

/**
 * The connection an id names, tolerating ids written before connections
 * existed: `ollama-local` is the Ollama row, `codex-local` or a `pr-…` the row
 * whose ref still carries it. An id that names no connection comes back as is.
 */
export function connectionIdOf(id, connections) {
  if (!id || !connections) return id || undefined;
  const wanted = id === 'ollama-local' ? 'ollama:local' : id;
  return (connections.find((c) => c.id === wanted) ?? connections.find((c) => c.ref && c.ref.id === id))?.id ?? id;
}

/**
 * The row a stored choice means. With a connection it is that connection's
 * row or none; a bare model id (older settings, the phone) is the first row
 * offering it, which for a Claude model is this machine's Claude Code.
 */
export function findModel(models, id, providerId, connections) {
  if (!id || !models) return undefined;
  const on = connectionIdOf(providerId, connections);
  return models.find((m) => m.id === id && (!on || m.providerId === on));
}

/**
 * The one way to choose a model. Every row is a model on a connection, and
 * choosing it chooses both: the trigger reads "Opus 5.6 · Claude Code". The
 * menu starts with the models used last, then each connection folded; a search
 * goes through all of them, by model or by connection. `quiet` is the
 * borderless form for a footer.
 */
export function ModelSelect({ align = 'left', block = false, quiet = false, value = '', providerId: givenProviderId, onChange, models, loading, note, inheritLabel, inheritNote, unnamedLabel, placeholder, allowDefault = true, connections, disabled, title, style }) {
  const providerId = connectionIdOf(givenProviderId, connections);
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(null);
  const [q, setQ] = useState('');
  const root = useRef(null);
  const listRef = useRef(null);
  const menuRef = useRef(null);
  // Connections unfolded or folded by hand, since the menu opened.
  const [folds, setFolds] = useState({});
  const [used, setUsed] = useState([]);
  const filterRef = useRef(null);
  // "inherits your Claude Code default" is only true on a Claude Code provider.
  // Elsewhere the caller says what Default actually inherits.
  const inherit = { ...INHERIT, ...(inheritNote ? { model: inheritNote } : {}), ...(inheritLabel ? { label: inheritLabel } : {}) };
  const empty = allowDefault ? inherit : { ...INHERIT, label: placeholder ?? 'Choose a model' };
  const rows = models || FALLBACK_MODELS;
  const list = [...(allowDefault ? [inherit] : []), ...rows];
  const nameOf = (id) => connections?.find((c) => c.id === id)?.name ?? id;
  // With `providerId` the pick is a (model, provider) pair — the same model
  // id can sit under two connections. Without it, the first row with the id.
  const exact = value && providerId ? rows.find((m) => m.id === value && m.providerId === providerId) : undefined;
  // A provider this list does not carry (a connection list still loading):
  // the model's own row for its label, named by the connection when known.
  const loose = value && !exact ? rows.find((m) => m.id === value) : undefined;
  const current = exact
    || (loose && !providerId && unnamedLabel ? { ...loose, providerLabel: unnamedLabel } : null)
    || (loose && providerId ? { ...loose, providerId, providerLabel: nameOf(providerId) } : loose)
    || (value ? { id: value, label: value, model: value, ...(providerId ? { providerId, providerLabel: nameOf(providerId) } : {}) } : empty);
  const currentKey = exact ? rowKey(exact) : loose && !providerId ? rowKey(loose) : value ? null : '';
  const healthOf = (id) => (id && connections ? connections.find((c) => c.id === id)?.health ?? null : null);
  const filterable = rows.length > 6;
  const needle = q.trim();
  const found = filterable && needle ? searchModels(rows, needle) : null;
  const groups = groupByProvider(rows);
  // One connection needs no heading, and a short list no folding.
  const showHeadings = groups.length > 1;
  const short = rows.length <= SHORT_LIST;
  const unfolded = (key) => folds[key] ?? (short || !showHeadings);
  const recent = short ? [] : recentRows(rows, exact ?? (loose && !providerId && !unnamedLabel ? loose : undefined), used);

  // Opens towards the room there is: a picker in a chat bar sits at the very
  // bottom of the page, one in Settings near the top.
  const [room, setRoom] = useState({ up: false, max: 360 });
  const toggle = () => {
    if (!open && root.current) {
      const r = root.current.getBoundingClientRect();
      // Whatever clips the menu is the edge that counts, not the window.
      let box = { top: 0, bottom: window.innerHeight };
      for (let el = root.current.parentElement; el; el = el.parentElement) {
        if (getComputedStyle(el).overflowY === 'visible') continue;
        const b = el.getBoundingClientRect();
        box = { top: Math.max(box.top, b.top), bottom: Math.min(box.bottom, b.bottom) };
      }
      const below = box.bottom - r.bottom;
      const above = r.top - box.top;
      const up = below < 440 && above > below;
      // The search box and the note above the list take their part.
      setRoom({ up, max: Math.max(140, Math.min(360, (up ? above : below) - (note ? 120 : 84))) });
    }
    setOpen(!open);
  };

  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => { if (root.current && !root.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc); document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);

  useEffect(() => {
    // Each opening starts afresh: nothing typed, everything folded.
    if (!open) { setQ(''); setFolds({}); return; }
    setUsed(readRecent());
    // Not on touch, where the keyboard would cover the list.
    if (!window.matchMedia('(pointer: coarse)').matches) filterRef.current?.focus();
  }, [open]);
  const pick = (m) => { rememberModel(m.id, m.providerId); onChange?.(m.id, m); setOpen(false); };
  const onMenuKey = (e) => {
    if (e.key === 'Enter' && e.target === filterRef.current) {
      e.preventDefault();
      if (found?.[0]) pick(found[0]);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const stops = [...menuRef.current.querySelectorAll('input, button')];
      const next = stops.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1);
      stops[Math.max(0, Math.min(stops.length - 1, next))]?.focus();
    }
  };
  const row = (m, extra) => (
    <ModelRow key={rowKey(m)} m={m} selected={currentKey === rowKey(m)} {...extra}
      hover={hover === rowKey(m)} onHover={setHover} hoverKey={rowKey(m)} onClick={() => pick(m)} />
  );

  // Where it runs is half of what was chosen, so it is always said.
  const currentProvider = current.providerLabel;
  const showProviderTag = Boolean(current.id && currentProvider);
  // The chosen connection is unhealthy: the tag carries its dot, so the
  // trouble shows on the closed picker, not only inside the list.
  const currentHealth = healthOf(current.providerId);
  const tagDot = currentHealth && currentHealth.state !== 'ok';

  return (
    <div ref={root} style={{ position: 'relative', display: block ? 'block' : 'inline-block', ...(block ? { width: '100%' } : {}), ...style }}>
      <button type="button" disabled={disabled || loading} onClick={toggle} title={title} aria-haspopup="listbox" aria-expanded={open}
        style={{
          display: block ? 'flex' : 'inline-flex', alignItems: 'center', gap: quiet ? 5 : 8, minWidth: quiet ? 0 : 150, padding: quiet ? '3px 6px' : '6px 8px 6px 10px',
          maxWidth: '100%', boxSizing: 'border-box', font: 'inherit', ...(quiet ? { fontSize: 'var(--fs-xs)' } : {}),
          ...(block ? { width: '100%' } : {}),
          background: quiet ? (open ? 'var(--bg-hover)' : 'transparent') : 'var(--bg-card)',
          border: `1px solid ${open ? 'var(--ink-2)' : quiet ? 'var(--line)' : 'var(--line-strong)'}`, borderRadius: 'var(--r-sm)',
          color: loading ? 'var(--ink-2)' : 'var(--ink-0)', cursor: disabled || loading ? 'default' : 'pointer', textAlign: 'left',
          transition: 'border-color var(--dur-fast) var(--ease)',
        }}>
        <Icon name={loading ? 'loading' : 'model'} size={quiet ? 12 : 14} color="var(--ink-2)" />
        <span style={{ flex: 1, display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {loading ? 'Fetching models…' : current.label}
          </span>
          {showProviderTag && (
            <span style={{
              fontSize: 'var(--fs-xs)', color: 'var(--ink-2)', whiteSpace: 'nowrap', minWidth: 0,
              display: 'inline-flex', alignItems: 'center', gap: 4,
            }}>{tagDot && <HealthDot bare health={currentHealth} />}<span aria-hidden>·</span><span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{currentProvider}</span></span>
          )}
        </span>
        <Icon name="chevronDown" size={14} color="var(--ink-2)" />
      </button>
      {open && (
        <div ref={menuRef} role="listbox" onKeyDown={onMenuKey} style={{
          // Anchor to whichever edge the trigger sits on. Left-anchored inside a
          // right-aligned settings row, the 300px menu overhangs the modal and
          // gives the whole panel a horizontal scrollbar.
          position: 'absolute', [room.up ? 'bottom' : 'top']: 'calc(100% + 4px)', zIndex: 60, minWidth: 300, ...(block ? {} : { width: 'max-content', maxWidth: 'min(420px, 88vw)' }),
          // Block mode: the menu is exactly as wide as the trigger, edge to edge.
          ...(block ? { left: 0, right: 0 } : align === 'right' ? { right: 0 } : { left: 0 }),
          background: 'var(--bg-panel)', border: '1px solid var(--line-strong)', borderRadius: 'var(--r-sm)',
          boxShadow: '0 8px 24px rgba(0,0,0,0.28)', padding: 4, display: 'flex', flexDirection: 'column',
        }}>
          {note && (
            // An empty list has a reason — an unreachable endpoint reads very
            // differently from one with nothing installed, and a picker that
            // shows neither leaves the operator guessing.
            <div style={{
              padding: '6px 10px', fontSize: 'var(--fs-xs)', color: 'var(--ink-2)',
              borderBottom: list.length ? '1px solid var(--line)' : 'none',
            }}>{note}</div>
          )}
          {filterable && (
            <div style={{ padding: 6, borderBottom: '1px solid var(--line)' }}>
              <input ref={filterRef} value={q} onChange={(e) => setQ(e.target.value)}
                placeholder="Search models or connections…" aria-label="Search models or connections"
                style={{
                  width: '100%', boxSizing: 'border-box', padding: '5px 8px', font: 'inherit', fontSize: 'var(--fs-sm)',
                  color: 'var(--ink-0)', background: 'var(--bg-inset)', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)', outline: 'none',
                }} />
            </div>
          )}
          {/* Keyed, so each search starts at the top. */}
          <div key={needle} ref={listRef} style={{ maxHeight: room.max, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
            {found && found.length === 0 && (
              <div style={{ padding: '10px', fontSize: 'var(--fs-xs)', color: 'var(--ink-2)' }}>No model or connection matches “{needle}”.</div>
            )}
            {found ? found.map((m) => row(m, { where: m.providerLabel })) : (
              <>
                {allowDefault && (
                  <ModelRow key={inherit.id} m={inherit} selected={currentKey === ''} about={inherit.model}
                    hover={hover === rowKey(inherit)} onHover={setHover} hoverKey={rowKey(inherit)}
                    onClick={() => { onChange?.(inherit.id, inherit); setOpen(false); }} />
                )}
                {recent.length > 0 && (
                  <>
                    <div style={{
                      padding: '6px 8px 4px', fontSize: 'var(--fs-xs)', fontWeight: 'var(--fw-semibold)',
                      color: 'var(--ink-2)', textTransform: 'uppercase', letterSpacing: '0.04em',
                    }}>Recent</div>
                    {recent.map((m) => row(m, { where: m.providerLabel ?? 'Anthropic' }))}
                    <div style={{ borderTop: '1px solid var(--line)', margin: '4px 0' }} />
                  </>
                )}
                {groups.map((g) => {
                  const isOpen = unfolded(g.key);
                  return (
                    <React.Fragment key={g.key}>
                      {showHeadings && (
                        <button type="button" aria-expanded={isOpen} onClick={() => setFolds((f) => ({ ...f, [g.key]: !isOpen }))}
                          onMouseEnter={() => setHover(`group ${g.key}`)} onMouseLeave={() => setHover(null)}
                          style={{
                            display: 'flex', alignItems: 'center', gap: 6, width: '100%', padding: '7px 8px', border: 0, borderRadius: 4,
                            font: 'inherit', textAlign: 'left', color: 'var(--ink-0)', cursor: 'pointer',
                            // Sticky, so a long connection does not scroll its own name away.
                            position: 'sticky', top: 0, zIndex: 1, background: hover === `group ${g.key}` ? 'var(--bg-hover)' : 'var(--bg-panel)',
                          }}>
                          <Icon name={isOpen ? 'chevronDown' : 'chevronRight'} size={12} color="var(--ink-2)" />
                          <span style={{ flex: 1, display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, fontWeight: 'var(--fw-semibold)' }}>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g.label}</span>
                            {connections && g.providerId && connections.some((c) => c.id === g.providerId) && (
                              <HealthDot bare health={healthOf(g.providerId)} />
                            )}
                          </span>
                          <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--ink-2)', whiteSpace: 'nowrap' }}>{g.items.length} model{g.items.length === 1 ? '' : 's'}</span>
                        </button>
                      )}
                      {isOpen && g.items.map((m) => row(m))}
                    </React.Fragment>
                  );
                })}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * One listbox row. With `where` (Recent, a search) it is one line: the model
 * and its connection. Under its connection's heading it also says what the
 * model is good for and what it has done here. The exact id is the tooltip.
 */
function ModelRow({ m, where, about, selected, hover, onHover, hoverKey, onClick }) {
  const small = { fontSize: 'var(--fs-xs)', color: 'var(--ink-2)' };
  return (
    <button type="button" role="option" aria-selected={selected} title={m.id && (m.model === 'latest' ? m.id : m.model || m.id)}
      onMouseEnter={() => onHover(hoverKey ?? m.id)} onMouseLeave={() => onHover(null)}
      onClick={onClick}
      style={{
        display: 'grid', gridTemplateColumns: '14px 1fr auto', columnGap: 10, alignItems: 'start', textAlign: 'left',
        padding: '7px 8px', border: 'none', borderRadius: 4, cursor: 'pointer', color: 'var(--ink-0)', font: 'inherit',
        background: hover ? 'var(--bg-hover)' : 'transparent', width: '100%',
      }}>
      <span style={{ paddingTop: 2 }}>{selected && <Icon name="check" size={14} color="var(--brand)" />}</span>
      <span style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
        <span style={{ fontWeight: selected ? 'var(--fw-semibold)' : 'inherit', overflowWrap: 'anywhere' }}>{m.label}</span>
        {/* `note` is the server's, with where it runs and what it costs: never reworded here. */}
        {!where && (about || m.note) && <span style={small}>{about || m.note}</span>}
        {!where && m.record && <span title="From Foreman's own run records on this machine" style={{ ...small, color: 'var(--ink-1)', fontVariantNumeric: 'tabular-nums' }}>{m.record}</span>}
      </span>
      {where
        ? <span style={{ ...small, paddingTop: 2, maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{where}</span>
        : <span style={{ paddingTop: 3 }}>{Boolean(m.cost) && <CostMark cost={m.cost} />}</span>}
    </button>
  );
}
ModelSelect.useModels = useModels;
