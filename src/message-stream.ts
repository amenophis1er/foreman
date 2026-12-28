/**
 * What is said to a running director: the mission first, then the human's
 * notes and Foreman's own notices. Claude Code reads it as an endless prompt
 * (one user message each); for Codex, `codexDirector` takes from it.
 */
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

export class MessageStream implements AsyncIterable<SDKUserMessage> {
  private queue: string[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;
  /** How many there have been. */
  pushed = 0;
  private listeners = new Set<() => void>();
  /** What the model has not been shown to have read; followed only for a reader that says so. The same words sent twice are two messages. */
  private unread: string[] | null = null;

  push(text: string): boolean {
    if (this.closed) return false;
    this.queue.push(text);
    this.pushed++;
    this.unread?.push(text);
    this.wake();
    for (const told of [...this.listeners]) told();
    return true;
  }

  close(): void {
    this.closed = true;
    this.wake();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Messages pushed but not yet taken by the agent's side. */
  get pending(): number {
    return this.queue.length;
  }

  /** Whether this still waits to be taken, as it was pushed or as it was given back. */
  holds(text: string): boolean {
    return this.queue.some((t) => t.includes(text));
  }

  /** Told of each push. Returns the way to stop. */
  onPush(told: () => void): () => void {
    this.listeners.add(told);
    return () => { this.listeners.delete(told); };
  }

  // -- for a reader that says what the model has read -----------------------

  follow(): void {
    this.unread = [];
  }

  /** Whether something is on its way to a model that has not read it. Always false for a reader that does not say. */
  get hasUnread(): boolean {
    return (this.unread?.length ?? 0) > 0;
  }

  /** The model has it, or will not get it now: it is no longer on its way. */
  settle(text: string): void {
    const at = this.unread?.indexOf(text) ?? -1;
    if (at >= 0) this.unread!.splice(at, 1);
  }

  /** Everything queued, as one prompt; waits for it. Undefined once closed: nothing starts after that. */
  async take(): Promise<string | undefined> {
    while (!this.closed && !this.queue.length) await new Promise<void>((resolve) => { this.waiter = resolve; });
    if (this.closed) return undefined;
    const texts = this.queue.splice(0);
    // It is the prompt now, and no wait can start before the model has it.
    for (const t of texts) this.settle(t);
    return texts.join('\n\n');
  }

  /** Offers what is queued one by one, in order, until one is not taken. */
  offer(taken: (text: string) => boolean): void {
    while (this.queue.length && taken(this.queue[0])) this.queue.shift();
  }

  /** Back at the front of the queue: it did not reach the model. */
  putBack(texts: string[]): void {
    this.queue.unshift(...texts);
  }

  // -- for Claude Code ------------------------------------------------------

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => new Promise((resolve) => {
        const give = () => {
          const text = this.queue.shift();
          resolve(text === undefined ? { value: undefined, done: true } : {
            done: false,
            value: {
              type: 'user',
              message: { role: 'user', content: [{ type: 'text', text }] },
              parent_tool_use_id: null,
              session_id: '',
            },
          });
        };
        // Handed over within push() itself, so `pending` is right at once.
        if (this.queue.length || this.closed) give(); else this.waiter = give;
      }),
    };
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }
}
