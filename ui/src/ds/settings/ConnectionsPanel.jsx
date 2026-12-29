import React, { useEffect, useRef, useState } from 'react';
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
  connections, loading, error, onCreate, onUpdate, onRemove, onTest, onClearKey, style,
}) {
  // One editor at a time: 'new', or the id of the added row being edited.
  const [editing, setEditing] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [removeError, setRemoveError] = useState('');
  // What the last check of each row answered; `'testing'` while one runs. Kept
  // here, not in the row, so adding or changing a connection can start one.
  const [checks, setChecks] = useState({});
  const check = async (id) => {
    if (!onTest) return;
    setChecks((m) => ({ ...m, [id]: 'testing' }));
    const r = await onTest(id);
    setChecks((m) => ({ ...m, [id]: r }));
  };
  // Saved: close the editor and find out at once whether it works.
  const finish = (id) => { setEditing(null); void check(id); };
  const list = connections ?? [];
  const devices = list.filter((c) => c.family === 'device');
  const added = list.filter((c) => c.family === 'added');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)', ...style }}>
      <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--ink-1)', lineHeight: 'var(--lh-prose)' }}>
        Everything a mission can run on. The ones found on this machine are listed for you; add a service or a server of
        your own below. Choose which one does what under <b style={{ color: 'var(--ink-0)' }}>Models</b>, or per project.
      </div>
      {error && <Banner tone="error" inline>Could not load connections — {error}</Banner>}
      {connections == null && loading && <Empty>Loading connections…</Empty>}

      {connections != null && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {devices.length === 0 && <Empty>Nothing found on this machine — no Claude Code, Codex or local Ollama.</Empty>}
          {devices.map((c) => <ConnectionRow key={c.id} c={c} checked={checks[c.id]} onTest={() => check(c.id)} />)}
          {added.map((c) => (
            <ConnectionRow key={c.id} c={c} checked={checks[c.id]} onTest={() => check(c.id)}
              editing={editing === c.id}
              onEdit={() => setEditing(editing === c.id ? null : c.id)}
              onRemove={() => { setRemoveError(''); setRemoving(c); }}>
              {editing === c.id && (
                <ConnectionEditor existing={c} connections={list} onUpdate={onUpdate} onClearKey={onClearKey} onKeyRemoved={() => check(c.id)}
                  onSaved={finish} onCancel={() => setEditing(null)} />
              )}
            </ConnectionRow>
          ))}
          {removeError && <Banner tone="error" inline>{removeError}</Banner>}
        </div>
      )}

      {editing === 'new' ? (
        <ConnectionEditor connections={list} onCreate={onCreate}
          onSaved={finish} onCancel={() => setEditing(null)} />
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

function ConnectionRow({ c, checked, onTest, editing, onEdit, onRemove, children }) {
  const testing = checked === 'testing';
  const tested = testing ? null : checked;
  const d = detailOf(c);
  const hint = c.keyHint;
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
          <Button size="sm" variant="ghost" disabled={testing} onClick={onTest}
            title="Check it now instead of waiting for the next background check">{testing ? 'Testing…' : 'Test'}</Button>
          {onEdit && <Button size="sm" variant="ghost" onClick={onEdit}>{editing ? 'Close' : 'Edit'}</Button>}
          {onRemove && <Button size="sm" variant="ghost" onClick={onRemove}>Remove</Button>}
        </span>
      </div>
      {tested && (
        <div style={{ padding: '0 var(--sp-3) var(--sp-2)', display: 'flex', alignItems: 'center', gap: 6 }}>
          {tested.ok
            ? <span style={quiet}>{tested.value.detail}</span>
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

/** What to call a server nobody named: its host. */
const hostOf = (baseUrl) => { try { return new URL(baseUrl.trim()).host; } catch { return ''; } };

/** The line under the key field: what happens to a key, and what leaving it empty means. */
const keyHintText = (form, live) => {
  if (live?.keyHint?.hasKey && live.ref.baseUrl && hostOf(form.baseUrl) !== hostOf(live.ref.baseUrl)) {
    return `Leave this empty and the stored key will be sent to ${hostOf(form.baseUrl) || 'the new address'}.`;
  }
  if (live?.keyHint?.hasKey) return 'A key is stored and cannot be shown. Leave this empty to keep it.';
  const env = form.apiKeyEnv.trim();
  const kept = 'Stored on this machine, never shown again.';
  return env ? `${kept} Leave empty to use $${env}, if Foreman was started with it.` : kept;
};

/**
 * Add or edit one connection, inline: pick a service, paste its key, one
 * button. The key travels with the address it is for, in one request.
 */
function ConnectionEditor({ existing, connections, onCreate, onUpdate, onClearKey, onKeyRemoved, onSaved, onCancel }) {
  const fromRef = (c) => ({
    preset: c.ref.kind === 'anthropic-api' ? 'anthropic' : 'custom',
    kind: c.ref.kind, name: c.name, baseUrl: c.ref.baseUrl ?? '', model: c.ref.model ?? '',
    apiKeyEnv: c.ref.apiKeyEnv ?? '', needsKey: c.ref.needsKey === true,
  });
  const [form, setForm] = useState(existing ? fromRef(existing) : null);
  const [key, setKey] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const box = useRef(null);
  const patch = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  // The live row, so the key hint shows what the server says.
  const live = existing ? (connections ?? []).find((c) => c.id === existing.id) ?? existing : null;
  const hasKey = Boolean(live?.keyHint?.hasKey);

  // It opens under a list that may fill the panel: bring it, and the fields a
  // pick adds, into view.
  useEffect(() => { box.current?.scrollIntoView({ block: 'nearest' }); }, [form?.preset, advanced]);

  const choose = (p) => {
    // A preset's name is a suggestion: don't collide with one already listed.
    const taken = new Set((connections ?? []).map((c) => c.name));
    let name = p.id === 'custom' ? '' : p.name;
    for (let n = 2; name && taken.has(name); n += 1) name = `${p.name} ${n}`;
    setForm({ preset: p.id, kind: p.kind, name, baseUrl: p.baseUrl, model: '', apiKeyEnv: p.apiKeyEnv, needsKey: p.needsKey });
    // A key typed for one service must never be sent to the next one picked.
    setKey(''); setErr('');
  };

  const refOf = (f) => (f.kind === 'anthropic-api'
    ? { kind: 'anthropic-api', apiKeyEnv: f.apiKeyEnv.trim(), ...(f.model.trim() ? { model: f.model.trim() } : {}) }
    : {
        kind: 'openai-compatible', baseUrl: f.baseUrl.trim(), label: name || undefined,
        ...(f.model.trim() ? { model: f.model.trim() } : {}),
        ...(f.apiKeyEnv.trim() ? { apiKeyEnv: f.apiKeyEnv.trim() } : {}),
        // A key given to a server that may not need one is still used.
        ...(f.needsKey || key.trim() ? { needsKey: true } : {}),
      });

  const name = form ? form.name.trim() || hostOf(form.baseUrl) : '';
  const ready = Boolean(name) && (form.kind === 'anthropic-api' ? Boolean(form.apiKeyEnv.trim()) : Boolean(form.baseUrl.trim()));

  const save = async () => {
    if (busy || !ready) return;
    setBusy(true); setErr('');
    const secret = key.trim() || undefined;
    const r = existing
      ? await onUpdate?.(existing.id, { name, ref: refOf(form), key: secret })
      : await onCreate?.(name, refOf(form), secret);
    setBusy(false);
    if (!r?.ok) { if (r) setErr(r.error); return; }
    onSaved?.(r.value.id);
  };

  const removeKey = async () => {
    setBusy(true); setErr('');
    let r = await onClearKey?.(existing.id);
    // With no key and no variable to read one from, a server that was only
    // given a key is one without a key again, not one that lacks it.
    if (r?.ok && live.ref.needsKey && !live.ref.apiKeyEnv) {
      const { needsKey: _, ...ref } = live.ref;
      r = await onUpdate?.(existing.id, { ref });
      if (r?.ok) patch('needsKey', false);
    }
    setBusy(false);
    if (r && !r.ok) setErr(r.error);
    onKeyRemoved?.();
  };

  const onEnter = (e) => { if (e.key === 'Enter') { e.preventDefault(); void save(); } };
  const compatible = form?.kind === 'openai-compatible';
  // A preset's address is known, so it waits under Advanced; a server of your
  // own is nothing but its address, so there it is asked for up front.
  const addressFirst = compatible && (form.preset === 'custom' || !form.needsKey);
  const address = (
    <Labeled label="Address">
      <TextInput mono value={form?.baseUrl ?? ''} placeholder="http://127.0.0.1:11434" onChange={(v) => patch('baseUrl', v)} onKeyDown={onEnter}
        autoFocus={!existing && addressFirst} />
    </Labeled>
  );

  return (
    <div ref={box} style={{
      display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)', padding: 'var(--sp-3)',
      ...(existing ? { borderTop: '1px solid var(--line)' } : { border: '1px solid var(--line-strong)', borderRadius: 'var(--r-sm)', background: 'var(--bg-inset)' }),
    }}>
      {!existing && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={quiet}>What do you want to connect?</span>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(9rem, 1fr))', gap: 6 }}>
            {CONNECTION_PRESETS.map((p) => (
              <PresetTile key={p.id} p={p} selected={form?.preset === p.id} onClick={() => choose(p)} />
            ))}
          </div>
        </div>
      )}

      {form && (
        <>
          {/* Remounted per service, so the field to fill next has the focus. */}
          <div key={form.preset} style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
            {addressFirst && address}
            <Labeled label={form.needsKey || !compatible ? 'API key' : 'API key (only if the server asks for one)'} hint={keyHintText(form, live)}>
              <TextInput mono type="password" autoComplete="new-password" value={key} onChange={setKey} onKeyDown={onEnter}
                placeholder={hasKey ? `····${live.keyHint.last4 ?? ''} stored — paste another to replace it` : 'Paste the key'}
                autoFocus={!existing && !addressFirst} />
            </Labeled>
            <Labeled label="Name" hint={existing ? undefined : 'How it appears in Foreman’s lists.'}>
              <TextInput value={form.name} placeholder={hostOf(form.baseUrl) || 'Mac Studio'} onChange={(v) => patch('name', v)} onKeyDown={onEnter} />
            </Labeled>
          </div>

          <div>
            <Button size="sm" variant="ghost" icon={advanced ? 'chevronDown' : 'chevronRight'} onClick={() => setAdvanced((a) => !a)}>Advanced</Button>
          </div>
          {advanced && (
            <>
              {compatible && !addressFirst && address}
              <div style={{ display: 'flex', gap: 'var(--sp-3)', flexWrap: 'wrap' }}>
                <Labeled label="Always use this model" hint="Leave empty to choose a model per role."
                  style={{ flex: '1 1 12rem' }}>
                  <TextInput mono value={form.model} placeholder={compatible ? 'any' : 'claude-sonnet-5'} onChange={(v) => patch('model', v)} onKeyDown={onEnter} />
                </Labeled>
                <Labeled label="Key from an environment variable" hint="Used only when no key is stored here."
                  style={{ flex: '1 1 12rem' }}>
                  <TextInput mono value={form.apiKeyEnv} placeholder="MY_SERVER_KEY" onChange={(v) => patch('apiKeyEnv', v)} onKeyDown={onEnter} />
                </Labeled>
              </div>
              {hasKey && <div><Button size="sm" variant="danger" disabled={busy} onClick={removeKey}>Remove the stored key</Button></div>}
            </>
          )}

          {existing && <span style={quiet}>A mission started before you change the address, model or variable will not resume on the new one.</span>}
          {err && <Banner tone="error" inline>{err}</Banner>}
        </>
      )}
      <div style={{ display: 'flex', gap: 'var(--sp-2)' }}>
        {form && (
          <Button size="sm" variant="good" disabled={busy || !ready} onClick={save}>
            {busy ? 'Saving…' : existing ? 'Save changes' : 'Connect'}
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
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
