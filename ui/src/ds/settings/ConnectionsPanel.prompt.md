Settings → Connections, global scope only: the one list of everything a mission can run on, and the only place keys live. See docs/connections.md §2 and §7.

```jsx
const conns = useConnections(settingsOpen);   // state.ts: list + actions
<ConnectionsPanel connections={conns.connections} loading={conns.loading} error={conns.error}
  onCreate={conns.create} onUpdate={conns.update} onRemove={conns.remove}
  onTest={conns.test} onStoreKey={conns.storeKey} onClearKey={conns.clearKey} />
```

- **One list, two families.** Device rows first — Claude Code installs, a Codex login, a local Ollama — found on this machine and never editable: no Edit, no Remove, only Test. They appear when present and go grey when stale; you fix them where they live (`claude /login`, `codex login`), not here. Added rows follow, oldest first, with Test · Edit · Remove.
- **A row is four facts:** kind icon · name · where it lives (config dir, Codex home, base URL, or `Anthropic API · $VAR`, in mono with the full value as a tooltip) · health. Health is `HealthDot` — a dot and a word, the server's detail as the tooltip. A row that takes a key also shows `····a1b2` (or `key stored` / `no stored key`), never the key.
- **Test is per row** and shows the answer under that row — the word and the detail sentence — rather than only flipping the dot, so a refused key reads as a sentence.
- **Add connection opens inline**, not as another modal over Settings. A preset grid first (OpenRouter, Groq, Gemini, DeepSeek, Together, Mistral, xAI, Fireworks, LM Studio, Anthropic API key, Custom endpoint); a pick fills name, base URL, key variable and "requires a key", all editable. A preset name that is already taken gets a number.
- **A key is offered only after Save.** The key route is addressed by the connection's id and there is no id until the server makes one, so the editor saves the connection first, then expands with the key row. It does not show a key field it could not honour. Keys save the moment they are submitted, to their own route, not with Settings' Save.
- **Edit is the same editor in place** under its row, without the preset grid (a connection's kind is for life). It says that changing the URL, model or key variable bumps the revision — runs started on the old one refuse to resume.
- **Remove asks first** (`ConfirmDialog`) and says what follows: a key stored for it alone goes too, projects and roles pointed at it stop resolving, runs that pinned it refuse to resume.
- Errors are the server's own sentences, inline beside the thing that failed.
