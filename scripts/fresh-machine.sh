#!/usr/bin/env bash
# A first-time user's machine, for looking at the onboarding: plain Node,
# nobody signed in to anything, no Chrome, no gh. Packs the working tree,
# installs it globally in a container as an ordinary user, and starts it with
# the dashboard on http://localhost:4190 (services on 4191).
#
#   scripts/fresh-machine.sh           build and start (replaces a running one)
#   scripts/fresh-machine.sh doctor    just run `foreman doctor` and exit
#   scripts/fresh-machine.sh stop      remove the container
#   ANTHROPIC_API_KEY=sk-ant-… scripts/fresh-machine.sh   the signed-in (API key) path
#   FRESH_CLAUDE_AUTH=1 scripts/fresh-machine.sh            signed in as you are: the host's Claude Code
#                                                           credentials file, read-only (see below)
#   FRESH_BROWSER_DEPS=1 scripts/fresh-machine.sh          with Chromium's system libraries, so a
#                                                          browser installed from the setup page runs
#
# FOREMAN_BIND=all inside, because the container's loopback is not the host's;
# the port is published on 127.0.0.1 only, so nothing else can reach it.
set -euo pipefail
cd "$(dirname "$0")/.."
NAME=foreman-fresh
case "${1:-start}" in
  stop) docker rm -f "$NAME" >/dev/null 2>&1 || true; echo "stopped"; exit 0 ;;
esac
BUILD=$(mktemp -d)
trap 'rm -rf "$BUILD"' EXIT
cp scripts/fresh-machine/Dockerfile "$BUILD/Dockerfile"
TGZ=$(npm pack --pack-destination "$BUILD" 2>/dev/null | tail -1)
mv "$BUILD/$TGZ" "$BUILD/foreman.tgz"
docker build -q --build-arg "BROWSER_DEPS=${FRESH_BROWSER_DEPS:-0}" -t "$NAME" "$BUILD" >/dev/null
case "${1:-start}" in
  doctor) docker run --rm "$NAME" foreman doctor ;;
  start)
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    # An API key set in the shell that runs this script is handed to the
    # container's environment — the signed-in path, without the key passing
    # through anything but the shell you typed it in. A key exported inside
    # `docker exec` reaches only that shell, never the server (PID 1).
    # FRESH_CLAUDE_AUTH=1 lends the container the Claude Code login on this
    # machine. ONE FILE, read-only, deliberately: a whole ~/.claude is the
    # user's sessions, project history and memory — gigabytes of it — and a
    # mission in this container runs agents with a shell, which would then be
    # able to write to all of it. The credentials file alone signs the
    # container in and leaves its own ~/.claude writable for everything Claude
    # Code needs to write. Read-only means a token refresh cannot be saved
    # back, so a container left running past the token's life needs a restart,
    # and the host's login is never modified by the test.
    CLAUDE_MOUNT=()
    if [ "${FRESH_CLAUDE_AUTH:-0}" = "1" ]; then
      if [ -f "$HOME/.claude/.credentials.json" ]; then
        CLAUDE_MOUNT=(-v "$HOME/.claude/.credentials.json:/home/newuser/.claude/.credentials.json:ro")
        echo "lending the container this machine's Claude Code login (read-only, credentials file only)"
        # On macOS the LIVE token lives in the Keychain and this file can be a
        # stale copy of an older one. Mounted, it makes the container's
        # preflight say "signed in" and then every model call answers 401 with
        # the token revoked — which reads as a broken build rather than a
        # credential that expired yesterday. So the expiry is checked here,
        # where the sentence can say what actually happened.
        node -e '
          const fs = require("fs");
          try {
            const raw = JSON.parse(fs.readFileSync(process.env.HOME + "/.claude/.credentials.json", "utf8"));
            const at = (raw.claudeAiOauth || raw).expiresAt;
            if (typeof at === "number" && at < Date.now()) {
              const hours = Math.round((Date.now() - at) / 3600000);
              console.error(`  WARNING: that token expired ${hours}h ago, so missions will fail with a 401.`);
              console.error("  On macOS the live login is in the Keychain, not this file. Sign the container in instead:");
              console.error("    docker exec -it foreman-fresh claude   then /login");
              console.error("  or start it with ANTHROPIC_API_KEY set.");
            }
          } catch { /* unreadable or an unfamiliar shape: the server will say */ }
        ' || true
      else
        echo "FRESH_CLAUDE_AUTH=1 but no ~/.claude/.credentials.json on this machine — starting signed out." >&2
        echo "  (a macOS login kept only in the Keychain cannot be lent this way; use ANTHROPIC_API_KEY instead)" >&2
      fi
    fi
    docker run -d --name "$NAME" -p 127.0.0.1:4190:4177 -p 127.0.0.1:4191:4178 \
      ${CLAUDE_MOUNT[@]+"${CLAUDE_MOUNT[@]}"} \
      ${ANTHROPIC_API_KEY:+-e ANTHROPIC_API_KEY} "$NAME" >/dev/null
    sleep 3; docker logs "$NAME" 2>&1 | tail -20
    echo; echo "fresh machine: http://localhost:4190  ·  shell: docker exec -it $NAME bash  ·  stop: $0 stop" ;;
esac
