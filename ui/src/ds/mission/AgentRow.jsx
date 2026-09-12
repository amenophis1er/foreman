import React, { useState } from 'react';
import { AgentDot } from '../status/AgentDot';
import { StatusBadge } from '../status/StatusBadge';

/**
 * Where the tree's elbow meets the row: the vertical centre of the row itself,
 * in pixels, since the line has to be drawn against a block whose height
 * includes whatever is rendered under the row.
 */
const ELBOW = 16;

/**
 * A row in the crew list. Workers are indented under the director with a tree
 * line, drawn the way an ascii tree draws it: one unbroken rail down the left
 * with an elbow into each row, and the last child's rail stopping at its own
 * elbow.
 *
 * Anything passed as children belongs to the row — a worker's latest progress
 * line, usually — and is rendered INSIDE the same block, so the rail runs past
 * it rather than restarting at the next row. That gap is the whole reason this
 * takes children at all.
 */
export function AgentRow({ agent, label, status = 'running', task, selected, indent, last, onSelect, children, style }) {
  const [hover, setHover] = useState(false);
  return (
    // flow-root, because a child's bottom margin would otherwise collapse OUT
    // of this block: the rail is drawn at 100% of a height that did not include
    // the last 6px of the description, which is exactly where the line broke.
    <div style={{ position: 'relative', display: 'flow-root', marginLeft: indent ? 14 : 0 }}>
      {indent && (
        <span aria-hidden style={{
          position: 'absolute', left: -8, top: 0,
          // The last child's rail ends at its elbow; every other one runs the
          // full height of the block, including this row's own description.
          height: last ? ELBOW : '100%',
          borderLeft: '1px solid var(--line-strong)',
        }} />
      )}
      {indent && (
        <span aria-hidden style={{ position: 'absolute', left: -8, top: ELBOW, width: 8, borderTop: '1px solid var(--line-strong)' }} />
      )}
      <div
        role="button"
        title={task}
        onClick={() => onSelect?.(agent)}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        style={{
          display: 'flex', alignItems: 'center', gap: 'var(--sp-2)',
          padding: '6px 8px', borderRadius: 'var(--r-sm)', cursor: 'pointer',
          background: selected ? 'var(--bg-card)' : hover ? 'var(--bg-hover)' : 'transparent',
          border: selected ? '1px solid var(--line-strong)' : '1px solid transparent',
          transition: 'background var(--dur-fast) var(--ease)',
          ...style,
        }}
      >
        <AgentDot agent={agent} />
        <span style={{ flex: 1, minWidth: 0, fontSize: 'var(--fs-md)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label || agent}</span>
        <StatusBadge status={status} />
      </div>
      {children}
    </div>
  );
}
