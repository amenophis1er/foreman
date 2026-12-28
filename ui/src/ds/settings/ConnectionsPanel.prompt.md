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
- **Add connection opens inline**, not as another modal over Settings, and scrolls itself into view. Pick a service, paste its key, press **Connect**: that is the whole path. The preset fills the name (numbered if taken), address and key variable. A server of your own asks for its address first.
- **Address, a fixed model and the key variable wait under Advanced**, closed: a preset already knows them.
- **One button, two requests.** The key route is addressed by the connection's id, so the button creates the connection, then stores the key. If the key fails, the form stays and says so; pressing again finishes that same connection. Picking another service clears a typed key.
- **Saving tests it.** The editor closes and the row checks itself, so the answer to "did it work" is a sentence under the row.
- **Edit is the same form in place** under its row, without the preset grid (a connection's kind is for life). The key field is empty with the stored key's last four characters as placeholder: empty keeps it, a new one replaces it.
- The Settings footer says connections are saved as you change them; its Save button is for the other sections.
- **Remove asks first** (`ConfirmDialog`) and says what follows: a key stored for it alone goes too, projects and roles pointed at it stop resolving, runs that pinned it refuse to resume.
- Errors are the server's own sentences, inline beside the thing that failed.
