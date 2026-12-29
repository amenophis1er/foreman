The planning conversation's input, docked at the bottom of the transcript column while a project is idle.

```jsx
<ChatBar busy={chat.thinking} onSend={(t) => chat.send(t)} />
<ChatBar disabled disabledReason="A mission is running — steer the director instead." />
```

- Same shell as `SteerBar` (card surface, brand focus border, auto-grow textarea to 160px, ⌘↵ sends) minus the recipient chip and timing tabs. One listener, nothing to interrupt.
- The footer line is a standing reminder of the contract: `Reads the project, never changes it.` It becomes `The foreman is looking…` while a turn is in flight.
- Pass `who={chat.who}` with `models`, `connections` and `onPickModel`, and the footer leads with **who is answering** as a small `ModelSelect`: `Haiku · Claude Code ⌄  Reads the project…`. The one place the planner's model is named is where it is changed. `onPickModel` saves it and resolves an error sentence when it could not; what shows afterwards is again the server's `who`, never a guess. A model that costs nothing, or whose price is not known, says so beside it.
- When the planner asks a question with options, `ProjectView` swaps this bar for `QuestionPicker` in the same slot. They never render together.
- Waiting borrows the existing `.pulse` class on the icon. Do not add a spinner — the design system moves two things and no more.

`autoFocus` puts the caret in the input on mount; the planning screen's empty state uses it, since the input is the whole page there.

The bar takes files: an Attach button, drop onto the bar, or paste an image. Picked files show as `AttachmentChip`s above the footer until sent; `onSend` receives them with the text.

While a reply is in flight and `onStop` is given, Send becomes a red **Stop**: the planner is aborted and the rest of the reply discarded; the conversation stays.

The input shows three lines at rest and grows to ten as you type: a one-line slot read as a command prompt, and a brief wants room to be a paragraph.

When the server reports `who.connection` (the planner answers on a connection — not a legacy provider or the server default), the picker shows that connection. If the connection is unhealthy, a caution `Banner` sits above the input with `healthSentence()` — the server's detail — so the failure shows before anything is typed. Pass `refused={chat.refused}` too: when `GET /chat` could not route the planner at all (its connection is gone), that sentence is an error banner in the same place. Both are server-provided; the bar resolves nothing itself.
