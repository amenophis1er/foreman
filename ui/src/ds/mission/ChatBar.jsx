import React, { useState, useRef, useEffect } from 'react';
import { AttachmentChip } from '../forms/AttachmentChip';
import { Button } from '../core/Button';
import { Icon } from '../core/Icon';
import { Banner } from '../status/Banner';
import { ModelSelect } from '../forms/ModelSelect';
import { healthSentence } from '../forms/ConnectionHealth';

/**
 * Talking to the planner before a mission exists. Docked under the planning
 * transcript, the same shell as SteerBar without the recipient and timing
 * controls — there is one listener here, and nothing to interrupt.
 */
const fileKey = (f) => `${f.name}:${f.size}`;
const LINE_PX = 22;
const MIN_ROWS_PX = LINE_PX * 3;
const MAX_ROWS_PX = LINE_PX * 10;

export function ChatBar({ value, onChange, onSend, onStop, busy, disabled, disabledReason, placeholder, who, refused, models, modelsLoading, connections, onPickModel, autoFocus, style, hint, busyHint, attach = true }) {
  const [localText, setLocalText] = useState('');
  // Shown while it is being saved; after that the server says who answers.
  const [picked, setPicked] = useState(null);
  const [pickError, setPickError] = useState('');
  const pickModel = async (id, m) => {
    setPicked({ id, providerId: m?.providerId }); setPickError('');
    const error = await onPickModel(id, m);
    setPicked(null);
    if (error) setPickError(error);
  };
  const [focus, setFocus] = useState(false);
  const [files, setFiles] = useState([]);
  const [dragging, setDragging] = useState(false);
  const ta = useRef(null);
  const picker = useRef(null);
  const addFiles = (list) => {
    if (!attach) return;
    const incoming = Array.from(list || []);
    if (!incoming.length) return;
    setFiles((cur) => { const seen = new Set(cur.map(fileKey)); return [...cur, ...incoming.filter((f) => !seen.has(fileKey(f)))]; });
  };

  const text = value ?? localText;
  const setText = onChange ?? setLocalText;
  const canSend = !disabled && !busy && (text.trim().length > 0 || files.length > 0);

  useEffect(() => {
    const el = ta.current; if (!el) return;
    // Three lines at rest, growing to ten: a one-line slot said "type a
    // command"; a mission brief wants room to be a paragraph.
    el.style.height = 'auto';
    el.style.height = Math.max(MIN_ROWS_PX, Math.min(el.scrollHeight, MAX_ROWS_PX)) + 'px';
  }, [text]);

  const send = () => {
    if (!canSend) return;
    onSend?.(text.trim() || (files.length ? 'See the attached files.' : ''), files);
    setText('');
    setFiles([]);
  };

  // The connection the planner would answer on, when it is one. Trouble with
  // it is said above the input before anything is typed, in the server's own
  // words — not as a chat_error after the first message.
  const conn = who?.connection;
  const trouble = refused || (conn ? healthSentence(conn.name, conn.health) : null);

  return (
    <>
    {trouble && (
      <Banner tone={refused ? 'error' : 'caution'} inline style={{ marginBottom: 4 }}>
        {refused ? trouble : `${trouble}. The planner is likely to fail until that is fixed.`}
      </Banner>
    )}
    {pickError && <Banner tone="error" inline style={{ marginBottom: 4 }}>The model was not changed: {pickError}</Banner>}
    <div style={{
      flex: '0 0 auto',
      background: dragging ? 'var(--brand-wash)' : 'var(--bg-card)', border: `1px solid ${focus || dragging ? 'var(--brand)' : 'var(--line-strong)'}`,
      borderRadius: 'var(--r-md)', padding: 'var(--sp-2) var(--sp-3)',
      display: 'flex', flexDirection: 'column', gap: 'var(--sp-2)',
      opacity: disabled ? 0.6 : 1,
      transition: 'border-color var(--dur-fast) var(--ease)', ...style,
    }}
      onDragOver={(e) => { if (!disabled) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={(e) => { if (e.target === e.currentTarget) setDragging(false); }}
      onDrop={(e) => { e.preventDefault(); setDragging(false); if (!disabled) addFiles(e.dataTransfer.files); }}>
      <div style={{ display: 'flex', gap: 'var(--sp-2)', alignItems: 'flex-start' }}>
        {/* The design system moves two things and no more, so a waiting
            planner borrows the existing pulse rather than adding a spinner. */}
        <span className={busy ? 'pulse' : undefined} style={{ marginTop: 3, flex: '0 0 auto', display: 'inline-flex' }}>
          <Icon name={busy ? 'loading' : 'steer'} size={15} color="var(--brand)" />
        </span>
        <textarea ref={ta} rows={3} value={text} disabled={disabled} autoFocus={autoFocus}
          placeholder={disabled
            ? (disabledReason || 'Not available right now.')
            : (placeholder || 'Ask, think out loud, or describe what you want built…')}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => { if (e.clipboardData?.files?.length) { e.preventDefault(); addFiles(e.clipboardData.files); } }}
          onFocus={() => setFocus(true)} onBlur={() => setFocus(false)}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); send(); } }}
          style={{
            // The bar's own border turns gold on focus; the global focus ring on
            // the textarea drew a second, square frame inside the rounded one.
            flex: 1, minWidth: 0, resize: 'none', border: 'none', outline: 'none', boxShadow: 'none', background: 'transparent', borderRadius: 'var(--r-sm)',
            color: 'var(--ink-0)', font: 'inherit', lineHeight: `${LINE_PX}px`, padding: '2px 0', minHeight: MIN_ROWS_PX, maxHeight: MAX_ROWS_PX,
          }} />
      </div>
      {files.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {files.map((f, i) => <AttachmentChip key={fileKey(f)} name={f.name} size={f.size} onRemove={() => setFiles((cur) => cur.filter((_, j) => j !== i))} />)}
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-2)' }}>
        {/* Who is answering, always, and the place to change it: it decides
            both the quality of the advice and who pays for it. */}
        {onPickModel && (
          <ModelSelect quiet allowDefault={false} models={models} loading={modelsLoading} connections={connections}
            value={picked?.id ?? who?.model ?? ''} providerId={picked ? picked.providerId : conn?.id ?? who?.providerId}
            title={busy ? 'Answers from the next message on' : 'Who answers here. Changing it keeps the conversation.'}
            onChange={(id, m) => void pickModel(id, m)} style={{ minWidth: 0, flex: '0 1 auto' }} />
        )}
        <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--ink-2)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '0 100 auto' }}
          title={who ? `${who.modelName || who.model} via ${who.provider}${conn ? ` (connection: ${conn.name})` : ''}` : undefined}>
          {who && !onPickModel && (
            <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--ink-1)' }}>
              {who.modelName || who.model} · {conn ? conn.name : who.provider.split(' · ')[0]}{' — '}
            </span>
          )}
          {who && who.costBasis !== 'priced' && !picked ? `${who.costBasis === 'free' ? 'Free' : 'No price known'} · ` : ''}
          {busy ? (busyHint ?? 'The foreman is looking…') : (hint ?? 'Reads the project, never changes it.')}
        </span>
        <span style={{ marginLeft: 'auto' }} />
        {attach && <input ref={picker} type="file" multiple style={{ display: 'none' }} onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />}
        {attach && (
          <Button size="sm" variant="ghost" icon="attach" disabled={disabled}
            title="Attach files — or drop them here, or paste an image"
            onClick={() => picker.current?.click()}>Attach</Button>
        )}
        {busy && onStop
          ? <Button size="sm" variant="danger" icon="close" onClick={onStop} title="Stop the planner and discard the rest of this reply">Stop</Button>
          : <Button size="sm" icon="send" onClick={send} disabled={!canSend} title="⌘↵">Send</Button>}
      </div>
    </div>
    </>
  );
}
