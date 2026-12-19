# Install guide for AI agents

These are instructions for an AI agent (Claude Code, Codex, Cursor, Antigravity) that a user asked to install **figma-to-android**: the Figma plugin, the local MCP bridge and the `figma-to-compose` skill. Follow the steps in order, run the commands yourself, and report the result of each step to the user.

Rules:
- Do not use `sudo`. Do not delete or overwrite the user's files.
- If a step fails, stop, show the error and tell the user what they need to do. Do not guess a workaround.
- Steps marked **(user)** cannot be done by an agent: tell the user exactly what to do and wait.

## 1. Check the machine

```bash
uname -s          # Darwin or Linux. On Windows, stop: the user must use WSL (see docs/SETUP.md).
node -v           # must be v18 or newer
git --version
```

If Node.js is missing or older than 18, stop and ask the user to install it from https://nodejs.org.

## 2. Get the repo

```bash
if [ -d ~/tools/figma-to-android/.git ]; then
  git -C ~/tools/figma-to-android pull --ff-only
else
  git clone https://github.com/Lazygarde/figma-plugin-bridge.git ~/tools/figma-to-android
fi
```

If the user wants another folder, use it everywhere below instead of `~/tools/figma-to-android`.

## 3. Install the plugin build, the bridge and the skill

Pick the id of the agent you are: `claude` (Claude Code), `codex` (Codex CLI), `cursor` (Cursor) or `antigravity` (Antigravity). Run the installer non-interactively:

```bash
~/tools/figma-to-android/scripts/install.sh --agents <id>
```

It builds the Figma plugin (`code.js`), installs the bridge dependencies, copies the skill and registers the MCP server `figma-to-android-bridge`. If it prints a command for you to run (for example when the `claude` or `codex` CLI was not found in its shell), run that command.

Check:

| Agent | Skill installed | MCP registered |
|---|---|---|
| Claude Code | `ls ~/.claude/skills/figma-to-compose/SKILL.md` | `claude mcp list` shows `figma-to-android-bridge` |
| Codex | `ls ~/.agents/skills/figma-to-compose/SKILL.md` | `~/.codex/config.toml` has a `figma-to-android-bridge` server |
| Cursor | (no skill folder; uses repo rules) | `~/.cursor/mcp.json` has `figma-to-android-bridge` |
| Antigravity | `ls ~/.gemini/config/plugins/figma-to-android/skills/figma-to-compose/SKILL.md` | the same plugin folder has `mcp_config.json` |

## 4. Write tools (only if the user asks)

The write tools are listed by default; Figma refuses writes until the user ticks **Allow write** in the plugin window. If the user wants a read-only agent, register the MCP server with `FIGMA_WRITE=0` (see "Write tools" in `docs/SETUP.md`). Never add `FIGMA_EXEC=1` unless the user asks for it by name.

## 5. Prepare the app repo (if the user works in an Android app repo)

Ask the user for the path of their Android app repo, or use the current repo if it is an Android project. Then:

```bash
~/tools/figma-to-android/scripts/init-repo.sh /path/to/app-repo
```

It creates `design/figma-tokens.json`, `design/figma-components.json`, `design/screens.json` and a "Figma to Compose" section in the repo's `AGENTS.md`. It never overwrites existing files. Tell the user these files have `TODO` lines to fill in (token map, component map, theme entry points), and offer to fill them by reading the app's theme code.

## 6. Figma side (user)

Tell the user to do this once:

1. Open **Figma Desktop** (not the browser) and a design file they can edit (with view-only access, duplicate the file to their Drafts).
2. **Plugins → Development → Import plugin from manifest...** and pick `~/tools/figma-to-android/manifest.json`.
3. Run **Design Live Bridge** and keep its window open. A green dot means it is connected.

## 7. Verify

The new MCP server and skill load in a **new session**. Ask the user to restart the agent (or start a new chat), then call `figma_ping`. It must return the open Figma file name.

- "Figma plugin is not connected": the plugin window is closed, or Figma Desktop is not running.
- The `figma_*` tools are missing: the MCP server is not registered for this agent; repeat step 3.

When `figma_ping` works, tell the user they can now say, for example: "Implement this frame in Compose: <Figma link>".
