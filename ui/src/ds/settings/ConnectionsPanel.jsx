import React, { useState } from 'react';
import { Button } from '../core/Button';
import { Icon } from '../core/Icon';
import { Empty } from '../core/Empty';
import { TextInput } from '../forms/TextInput';
import { Switch } from '../forms/Switch';
import { Banner } from '../status/Banner';
import { ConfirmDialog } from '../overlay/ConfirmDialog';
import { HealthDot } from '../forms/ConnectionSelect';
import { shortPath } from '../core/path';

/**
 * One click fills the base URL and the key-variable convention; "Custom
 * endpoint" is there for everything else. Roots only — the server normalises
 * a trailing `/v1` either way (normalizeOpenAiBaseUrl in src/provider.ts).
 * Only services that accept Claude's API format, which agents speak to them
 * directly; OpenAI is the exception, whose key goes to the installed Codex.
 */
export const CONNECTION_PRESETS = [
  { id: 'openai', name: 'OpenAI', kind: 'openai-compatible', baseUrl: 'https://api.openai.com', apiKeyEnv: 'OPENAI_API_KEY', needsKey: true },
  { id: 'openrouter', name: 'OpenRouter', kind: 'openai-compatible', baseUrl: 'https://openrouter.ai/api', apiKeyEnv: 'OPENROUTER_API_KEY', needsKey: true },
  { id: 'deepseek', name: 'DeepSeek', kind: 'openai-compatible', baseUrl: 'https://api.deepseek.com/anthropic', apiKeyEnv: 'DEEPSEEK_API_KEY', needsKey: true },
  { id: 'together', name: 'Together', kind: 'openai-compatible', baseUrl: 'https://api.together.xyz', apiKeyEnv: 'TOGETHER_API_KEY', needsKey: true },
  { id: 'mistral', name: 'Mistral', kind: 'openai-compatible', baseUrl: 'https://api.mistral.ai', apiKeyEnv: 'MISTRAL_API_KEY', needsKey: true },
  { id: 'xai', name: 'xAI', kind: 'openai-compatible', baseUrl: 'https://api.x.ai', apiKeyEnv: 'XAI_API_KEY', needsKey: true },
  { id: 'fireworks', name: 'Fireworks', kind: 'openai-compatible', baseUrl: 'https://api.fireworks.ai/inference', apiKeyEnv: 'FIREWORKS_API_KEY', needsKey: true },
  { id: 'lmstudio', name: 'LM Studio', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234', apiKeyEnv: '', needsKey: false },
  { id: 'anthropic', name: 'Anthropic API key', kind: 'anthropic-api', baseUrl: '', apiKeyEnv: 'ANTHROPIC_API_KEY', needsKey: true },
  { id: 'custom', name: 'Custom endpoint', kind: 'openai-compatible', baseUrl: '', apiKeyEnv: '', needsKey: false },
];

const KIND_ICON = { 'claude-code': 'orchestration', codex: 'Bash', 'anthropic-api': 'budget', 'openai-compatible': 'WebFetch' };

/** The second fact on a row: where it lives, in the terms a person would check. */
function detailOf(c) {
  const r = c.ref;
  switch (r.kind) {
    case 'claude-code': return { text: shortPath(r.configDir ?? '~/.claude'), title: r.configDir ?? 'the server’s own Claude Code install', mono: true };
    case 'codex': return { text: shortPath(r.codexHome ?? '~/.codex'), title: r.codexHome, mono: true };
    case 'anthropic-api': return { text: `Anthropic API${r.apiKeyEnv ? ` · $${r.apiKeyEnv}` : ''}`, mono: false };
    default: return { text: r.baseUrl, title: r.baseUrl, mono: true };
  }
}

const quiet = { fontSize: 'var(--fs-xs)', color: 'var(--ink-2)' };

/**
 * Global → Connections: the one list of everything a mission can run on.
 * Device rows (found on this machine) first, then added ones (records the
 * operator made). Presentational — the list and every action come from
 * `useConnections()` in state.ts; each action answers `{ok, error}` so the
 * row that asked can say what happened.
 */
export function ConnectionsPanel({
  connections, loading, error, onCreate, onUpdate, onRemove, onTest, onStoreKey, onClearKey, style,
}) {
  // One editor at a time: 'new', or the id of the added row being edited.
  const [editing, setEditing] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [removeError, setRemoveError] = useState('');
  const list = connections ?? [];
  const devices = list.filter((c) => c.family === 'device');
  const added = list.filter((c) => c.family === 'added');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)', ...style }}>
      <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--ink-1)', lineHeight: 'var(--lh-prose)' }}>
        Everything a mission can run on. Rows found on this machine come first and cannot be edited — sign in or out
        where they live. Added connections are yours: an Anthropic API key or any server that accepts Claude’s API format, with its
        key stored here. A project picks its default under its own <b style={{ color: 'var(--ink-0)' }}>Provider</b> tab;
        each role can pick another under Models.
      </div>
      {error && <Banner tone="error" inline>Could not load connections — {error}</Banner>}
      {connections == null && loading && <Empty>Loading connections…</Empty>}

      {connections != null && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {devices.length === 0 && <Empty>Nothing found on this machine — no Claude Code, Codex or local Ollama.</Empty>}
          {devices.map((c) => <ConnectionRow key={c.id} c={c} onTest={onTest} />)}
          {added.map((c) => (
            <ConnectionRow key={c.id} c={c} onTest={onTest}
              editing={editing === c.id}
              onEdit={() => setEditing(editing === c.id ? null : c.id)}
              onRemove={() => { setRemoveError(''); setRemoving(c); }}>
              {editing === c.id && (
                <ConnectionEditor existing={c} connections={list} onUpdate={onUpdate} onStoreKey={onStoreKey} onClearKey={onClearKey}
                  onDone={() => setEditing(null)} />
              )}
            </ConnectionRow>
          ))}
          {removeError && <Banner tone="error" inline>{removeError}</Banner>}
        </div>
      )}

      {editing === 'new' ? (
        <ConnectionEditor connections={list} onCreate={onCreate} onStoreKey={onStoreKey} onClearKey={onClearKey}
          onDone={() => setEditing(null)} />
      ) : (
        <div><Button size="sm" icon="add" onClick={() => setEditing('new')}>Add connection</Button></div>
      )}

      {removing && (
        <ConfirmDialog icon="unlink" title={`Remove ${removing.name}?`} confirmLabel="Remove"
          body={<>
            A key stored for it alone is deleted with it. Projects and roles pointed at it stop resolving and will refuse to
            dispatch until they are pointed elsewhere, and runs that pinned it will refuse to resume.
          </>}
          onCancel={() => setRemoving(null)}
          onConfirm={async () => {
            const target = removing;
            setRemoving(null);
            if (editing === target.id) setEditing(null);
            const r = await onRemove?.(target.id);
            if (r && !r.ok) setRemoveError(`${target.name} was not removed — ${r.error}`);
          }} />
      )}
    </div>
  );
}

function ConnectionRow({ c, onTest, editing, onEdit, onRemove, children }) {
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState(null);
  const d = detailOf(c);
  const hint = c.keyHint;
  const test = async () => {
    setTesting(true); setTested(null);
    const r = await onTest?.(c.id);
    setTesting(false);
    if (r) setTested(r);
  };

  return (
    <div style={{ border: '1px solid var(--line)', borderRadius: 'var(--r-sm)', background: 'var(--bg-inset)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-2)', padding: 'var(--sp-2) var(--sp-3)', minWidth: 0 }}>
        <Icon name={KIND_ICON[c.ref.kind] ?? 'provider'} size={14} color="var(--ink-2)" />
        <span style={{ fontSize: 'var(--fs-sm)', fontWeight: 'var(--fw-medium)', whiteSpace: 'nowrap' }}>{c.name}</span>
        <span title={d.title} style={{
          ...quiet, fontFamily: d.mono ? 'var(--font-mono)' : undefined,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1,
        }}>{d.text}</span>
        {hint && (
          <span title={hint.hasKey ? 'A key is stored. It cannot be shown — only replaced or removed.' : 'No key stored here.'}
            style={{ ...quiet, fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>
            {hint.hasKey ? (hint.last4 ? `····${hint.last4}` : 'key stored') : 'no stored key'}
          </span>
        )}
        <HealthDot health={c.health} />
        <span style={{ display: 'inline-flex', gap: 4, flex: '0 0 auto' }}>
          <Button size="sm" variant="ghost" disabled={testing} onClick={test}
            title="Check it now instead of waiting for the next background check">{testing ? 'Testing…' : 'Test'}</Button>
          {onEdit && <Button size="sm" variant="ghost" onClick={onEdit}>{editing ? 'Close' : 'Edit'}</Button>}
          {onRemove && <Button size="sm" variant="ghost" onClick={onRemove}>Remove</Button>}
        </span>
      </div>
      {tested && (
        <div style={{ padding: '0 var(--sp-3) var(--sp-2)', display: 'flex', alignItems: 'center', gap: 6 }}>
          {tested.ok
            ? <><HealthDot health={tested.value} /><span style={quiet}>{tested.value.detail}</span></>
            : <Banner tone="error" inline>Test failed — {tested.error}</Banner>}
        </div>
      )}
      {children}
    </div>
  );
}

function Labeled({ label, hint, children, style }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, ...style }}>
      <span style={quiet}>{label}</span>
      {children}
      {hint && <span style={quiet}>{hint}</span>}
    </label>
  );
}

/**
 * Add or edit one connection, inline. A new connection is created on Save and
 * only then offered a key: the key route is addressed by the connection's id,
 * and there is no id until the server has made one — so the editor does not
 * pretend a key typed earlier went anywhere.
 */
function ConnectionEditor({ existing, connections, onCreate, onUpdate, onStoreKey, onClearKey, onDone }) {
  const fromRef = (c) => ({
    preset: c.ref.kind === 'anthropic-api' ? 'anthropic' : 'custom',
    kind: c.ref.kind, name: c.name, baseUrl: c.ref.baseUrl ?? '', model: c.ref.model ?? '',
    apiKeyEnv: c.ref.apiKeyEnv ?? '', needsKey: c.ref.needsKey === true,
  });
  const [form, setForm] = useState(existing ? fromRef(existing) : null);
  const [saved, setSaved] = useState(existing ?? null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const patch = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  // The live row, once it exists, so the key row shows what the server says.
  const live = saved ? (connections ?? []).find((c) => c.id === saved.id) ?? saved : null;

  const choose = (p) => {
    // A preset's name is a suggestion: don't collide with one already listed.
    const taken = new Set((connections ?? []).map((c) => c.name));
    let name = p.id === 'custom' ? '' : p.name;
    for (let n = 2; name && taken.has(name); n += 1) name = `${p.name} ${n}`;
    setForm({ preset: p.id, kind: p.kind, name, baseUrl: p.baseUrl, model: '', apiKeyEnv: p.apiKeyEnv, needsKey: p.needsKey });
    setErr('');
  };

  const refOf = (f) => (f.kind === 'anthropic-api'
    ? { kind: 'anthropic-api', apiKeyEnv: f.apiKeyEnv.trim(), ...(f.model.trim() ? { model: f.model.trim() } : {}) }
    : {
        kind: 'openai-compatible', baseUrl: f.baseUrl.trim(), label: f.name.trim() || undefined,
        ...(f.model.trim() ? { model: f.model.trim() } : {}),
        ...(f.apiKeyEnv.trim() ? { apiKeyEnv: f.apiKeyEnv.trim() } : {}),
        ...(f.needsKey ? { needsKey: true } : {}),
      });

  const save = async () => {
    setBusy(true); setErr('');
    const r = saved
      ? await onUpdate?.(saved.id, { name: form.name.trim(), ref: refOf(form) })
      : await onCreate?.(form.name.trim(), refOf(form));
    setBusy(false);
    if (!r) return;
    if (!r.ok) { setErr(r.error); return; }
    if (existing) { onDone?.(); return; }
    setSaved(r.value);
  };

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)', padding: 'var(--sp-3)',
      ...(existing ? { borderTop: '1px solid var(--line)' } : { border: '1px solid var(--line-strong)', borderRadius: 'var(--r-sm)', background: 'var(--bg-inset)' }),
    }}>
      {!existing && !saved && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={quiet}>Start from</span>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(9rem, 1fr))', gap: 6 }}>
            {CONNECTION_PRESETS.map((p) => (
              <PresetTile key={p.id} p={p} selected={form?.preset === p.id} onClick={() => choose(p)} />
            ))}
          </div>
        </div>
      )}

      {form && !saved && !existing && form.preset !== 'custom' && form.kind === 'openai-compatible' && (
        <span style={quiet}>Base URL filled from the preset — editable below.</span>
      )}

      {form && (!saved || existing) && (
        <>
          <div style={{ display: 'flex', gap: 'var(--sp-3)', flexWrap: 'wrap' }}>
            <Labeled label="Name" style={{ flex: '1 1 12rem' }}>
              <TextInput value={form.name} placeholder="Mac Studio Ollama" onChange={(v) => patch('name', v)} autoFocus={!existing} />
            </Labeled>
            {form.kind === 'openai-compatible' && (
              <Labeled label="Base URL" style={{ flex: '2 1 16rem' }}>
                <TextInput mono value={form.baseUrl} placeholder="http://127.0.0.1:11434" onChange={(v) => patch('baseUrl', v)} />
              </Labeled>
            )}
          </div>
          <div style={{ display: 'flex', gap: 'var(--sp-3)', flexWrap: 'wrap' }}>
            <Labeled label="Model (optional)" hint="Pins every role on this connection to one model; blank lets each role choose."
              style={{ flex: '1 1 12rem' }}>
              <TextInput mono value={form.model} placeholder={form.kind === 'anthropic-api' ? 'claude-sonnet-5' : 'llama3.1'} onChange={(v) => patch('model', v)} />
            </Labeled>
            <Labeled label={form.kind === 'anthropic-api' ? 'Environment variable' : 'Environment variable (optional)'}
              hint="Read from the server’s environment when no key is stored here."
              style={{ flex: '1 1 12rem' }}>
              <TextInput mono value={form.apiKeyEnv} placeholder="OPENROUTER_API_KEY" onChange={(v) => patch('apiKeyEnv', v)} />
            </Labeled>
          </div>
          {form.kind === 'openai-compatible' && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-2)', fontSize: 'var(--fs-sm)' }}>
              <Switch checked={form.needsKey} onChange={(v) => patch('needsKey', v)} />
              This endpoint requires a key
            </label>
          )}
          {existing && <span style={quiet}>Changing the URL, model or key variable bumps its revision: runs started on the old one will refuse to resume.</span>}
          {err && <Banner tone="error" inline>{err}</Banner>}
          <div style={{ display: 'flex', gap: 'var(--sp-2)' }}>
            <Button size="sm" variant="good" disabled={busy || !form.name.trim() || (form.kind === 'openai-compatible' && !form.baseUrl.trim())}
              onClick={save}>{busy ? 'Saving…' : existing ? 'Save changes' : 'Save connection'}</Button>
            <Button size="sm" variant="ghost" onClick={onDone}>Cancel</Button>
          </div>
        </>
      )}

      {!form && <span style={quiet}>Pick one to fill in its address — or Custom endpoint for anything else that speaks OpenAI Chat Completions.</span>}
      {!form && <div><Button size="sm" variant="ghost" onClick={onDone}>Cancel</Button></div>}

      {live && (
        <>
          {!existing && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-2)' }}>
              <Icon name="check" size={14} color="var(--status-good)" />
              <span style={{ fontSize: 'var(--fs-sm)' }}>{live.name} saved.</span>
              <span style={quiet}>{form?.needsKey ? 'Add its key now — it is stored on this machine, never shown again.' : 'Add a key if it needs one.'}</span>
            </div>
          )}
          <StoredKey connectionId={live.id} hint={live.keyHint} onStore={onStoreKey} onClear={onClearKey} />
          {!existing && <div><Button size="sm" onClick={onDone}>Done</Button></div>}
        </>
      )}
    </div>
  );
}

function PresetTile({ p, selected, onClick }) {
  const [hover, setHover] = useState(false);
  return (
    <button type="button" onClick={onClick} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      title={p.baseUrl || (p.kind === 'anthropic-api' ? 'Anthropic’s own API, billed per token' : 'Any server that accepts Claude’s API format')}
      style={{
        display: 'flex', alignItems: 'center', gap: 6, padding: '6px 8px', textAlign: 'left', font: 'inherit',
        fontSize: 'var(--fs-sm)', color: 'var(--ink-0)', cursor: 'pointer', borderRadius: 'var(--r-sm)',
        background: selected ? 'var(--brand-wash-strong)' : hover ? 'var(--bg-hover)' : 'var(--bg-card)',
        border: `1px solid ${selected ? 'var(--brand)' : 'var(--line)'}`,
      }}>
      <Icon name={KIND_ICON[p.kind]} size={13} color={selected ? 'var(--brand)' : 'var(--ink-2)'} />
      <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.name}</span>
    </button>
  );
}

/**
 * The stored-key row. Write-only, because the server is: it can say a key
 * exists (and its last four characters, so "did I paste the right one" has
 * an answer) and offer to replace or remove it — never show it. A key is
 * saved the moment it is submitted, to its own route, not with Settings' Save.
 */
function StoredKey({ connectionId, hint, onStore, onClear }) {
  const [draft, setDraft] = useState('');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  if (!onStore) return null;
  const hasKey = Boolean(hint?.hasKey);
  const run = async (fn) => {
    setBusy(true); setErr('');
    const r = await fn();
    setBusy(false);
    if (r && !r.ok) setErr(r.error);
    return r;
  };
  const store = async () => {
    const r = await run(() => onStore(connectionId, draft.trim()));
    if (!r || r.ok) { setDraft(''); setOpen(false); }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-2)', flexWrap: 'wrap' }}>
        <span style={{ fontSize: 'var(--fs-sm)', color: 'var(--ink-1)' }}>
          {hasKey ? <>Key stored{hint.last4 && <span style={{ fontFamily: 'var(--font-mono)' }}> ····{hint.last4}</span>}.</> : 'No key stored.'}
        </span>
        {hasKey && <span style={quiet}>It cannot be shown — only replaced or removed.</span>}
        <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 'var(--sp-2)' }}>
          <Button size="sm" variant="ghost" onClick={() => setOpen((o) => !o)}>{open ? 'Cancel' : hasKey ? 'Replace' : 'Add a key'}</Button>
          {hasKey && <Button size="sm" variant="danger" disabled={busy} onClick={() => void run(() => onClear?.(connectionId))}>Remove key</Button>}
        </span>
      </div>
      {open && (
        <div style={{ display: 'flex', gap: 'var(--sp-2)', alignItems: 'center' }}>
          <TextInput mono type="password" placeholder="paste the key" value={draft} onChange={setDraft} autoFocus
            onKeyDown={(e) => { if (e.key === 'Enter' && draft.trim()) void store(); }} />
          <Button size="sm" variant="good" disabled={busy || !draft.trim()} onClick={() => void store()}>{busy ? 'Saving…' : 'Save key'}</Button>
        </div>
      )}
      {err && <Banner tone="error" inline>{err}</Banner>}
    </div>
  );
}
