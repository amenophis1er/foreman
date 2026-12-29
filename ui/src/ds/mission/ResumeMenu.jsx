import React, { useEffect, useRef, useState } from 'react';
import { Button } from '../core/Button';
import { Icon } from '../core/Icon';
import { ModelSelect, connectionIdOf } from '../forms/ModelSelect';

/**
 * The Resume control: a split button. The wide half resumes as is; the caret
 * opens "on other models" — pick a director and workers, resume with those,
 * without a trip through Settings. The case the caret exists for is a
 * provider saying no — a usage limit, an outage — when the work is fine and
 * only the endpoint is not: pick another, resume, keep going.
 */
export function ResumeMenu({ director, worker, directorProviderId, workerProviderId, connections, budget, spent, models, loading, note, busy, onResume, style }) {
  const [open, setOpen] = useState(false);
  const [d, setD] = useState({ id: director || '', providerId: directorProviderId });
  const [wk, setW] = useState({ id: worker || '', providerId: workerProviderId });
  const [cap, setCap] = useState(budget ?? 0);
  const box = useRef(null);

  useEffect(() => { setD({ id: director || '', providerId: directorProviderId }); setW({ id: worker || '', providerId: workerProviderId }); setCap(budget ?? 0); }, [director, worker, directorProviderId, workerProviderId, budget, open]);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => { if (box.current && !box.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc); document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const capChanged = typeof budget === 'number' && Number.isFinite(cap) && cap > 0 && Math.abs(cap - budget) >= 0.005;
  // The same model on another connection is a change too: somebody else pays.
  const moved = (pick, id, on) => Boolean(pick.id) && (pick.id !== id
    || pick.providerId !== undefined && connectionIdOf(pick.providerId, connections) !== connectionIdOf(on, connections));
  const dMoved = moved(d, director, directorProviderId);
  const wMoved = moved(wk, worker, workerProviderId);
  const changed = dMoved || wMoved || capChanged;
  const go = () => {
    onResume?.({
      ...(dMoved ? { directorModel: d.id, directorProviderId: d.providerId } : {}),
      ...(wMoved ? { workerModel: wk.id, workerProviderId: wk.providerId } : {}),
      ...(capChanged ? { budgetUsd: Math.round(cap * 100) / 100 } : {}),
    });
    setOpen(false);
  };
  const bump = (n) => setCap(Math.round((cap + n) * 100) / 100);
  const label = { fontSize: 'var(--fs-xs)', color: 'var(--ink-2)', textTransform: 'uppercase', letterSpacing: 'var(--ls-caps)', marginBottom: 4 };

  return (
    <div ref={box} style={{ position: 'relative', display: 'inline-flex', ...style }}>
      <Button variant="good" icon="resume" disabled={busy}
        title="Restore the director's session and continue this mission"
        onClick={() => onResume?.({})}
        style={{ borderTopRightRadius: 0, borderBottomRightRadius: 0 }}>
        {busy ? 'Resuming…' : 'Resume'}
      </Button>
      <Button variant="good" disabled={busy} aria-label="Resume on other models" title="Resume on other models…"
        onClick={() => setOpen(!open)}
        style={{ borderTopLeftRadius: 0, borderBottomLeftRadius: 0, borderLeft: '1px solid rgba(255,255,255,0.35)', paddingLeft: 6, paddingRight: 6 }}>
        <Icon name="chevronDown" size={14} />
      </Button>
      {open && (
        <div role="dialog" aria-label="Resume on other models" style={{
          position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 50, width: 340,
          background: 'var(--bg-card)', border: '1px solid var(--line-strong)', borderRadius: 'var(--r-md)',
          boxShadow: '0 12px 32px rgba(0,0,0,0.25)', padding: 'var(--sp-3)', display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)',
        }}>
          <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--ink-1)', lineHeight: 'var(--lh)' }}>
            Same mission, other terms. A new director starts a fresh session and reads the mission doc; workers change for the next spawns; a new cap applies from the first turn.
          </div>
          {typeof budget === 'number' && (
            <div>
              <div style={label}>Budget cap</div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ color: 'var(--ink-2)' }}>$</span>
                <input type="number" min="0.5" step="0.5" value={cap}
                  onChange={(e) => setCap(Number(e.target.value))}
                  style={{ width: 72, font: 'inherit', fontFamily: 'var(--font-mono)', padding: '4px 6px', border: '1px solid var(--line-strong)', borderRadius: 'var(--r-sm)', background: 'var(--bg-inset)', color: 'var(--ink-0)' }} />
                <Button size="sm" onClick={() => bump(5)}>+$5</Button>
                <Button size="sm" onClick={() => bump(10)}>+$10</Button>
                <Button size="sm" onClick={() => setCap(Math.round(budget * 2 * 100) / 100)}>×2</Button>
                {typeof spent === 'number' && <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--ink-2)', fontVariantNumeric: 'tabular-nums' }}>${spent.toFixed(2)} spent of ${budget.toFixed(2)}</span>}
              </div>
            </div>
          )}
          <div>
            <div style={label}>Director</div>
            <ModelSelect block allowDefault={false} models={models} loading={loading} note={note} value={d.id} providerId={d.providerId} connections={connections}
              onChange={(id, m) => setD({ id, providerId: m?.providerId })} />
          </div>
          <div>
            <div style={label}>Workers</div>
            <ModelSelect block allowDefault={false} models={models} loading={loading} note={note} value={wk.id} providerId={wk.providerId} connections={connections}
              onChange={(id, m) => setW({ id, providerId: m?.providerId })} />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--sp-2)' }}>
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="good" size="sm" icon="resume" disabled={busy || !changed} onClick={go}
              title={changed ? 'Resume on these terms' : 'Change a model or the cap first — or use Resume as is'}>Resume</Button>
          </div>
        </div>
      )}
    </div>
  );
}
