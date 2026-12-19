# Setup and details

**English** | [Tiếng Việt](SETUP.vi.md) · [Back to README](../README.md)
## Install on a machine (clone, then one command)

Requirements: macOS/Linux, Node.js >= 18, Figma **Desktop**.

```bash
git clone <this-repo-url> ~/tools/figma-to-android
cd ~/tools/figma-to-android
./scripts/install.sh
```

`install.sh` builds the Figma plugin, installs the bridge dependencies, then **shows a menu to pick the agents** you use:

```
Select the AI agents to set up:
  1) [ ] Antigravity
  2) [x] Claude Code  (detected)
  3) [ ] Codex CLI
  4) [ ] Cursor (MCP only)
Toggle by number (e.g. 1 3), a = all, n = none, Enter = confirm:
```

Agents found on the machine are selected by default. Type numbers to toggle, `a` for all, `n` for none, Enter to confirm. Without the menu, pass flags:

```bash
./scripts/install.sh --agents claude,codex   # pick agents
./scripts/install.sh --all                   # all agents
./scripts/install.sh --yes                   # no prompt, use the detected agents
```

| Agent | Skill | MCP registration |
|---|---|---|
| Antigravity | plugin `~/.gemini/config/plugins/figma-to-android` (skill + rules + `mcp_config.json`) | inside the plugin |
| Claude Code | `~/.claude/skills/figma-to-compose` | `claude mcp add --scope user` |
| Codex CLI | `~/.agents/skills/figma-to-compose` | `codex mcp add` |
| Cursor | no skill folder, use the per-repo rules | `~/.cursor/mcp.json` (merged, backup in `.bak-figma`) |

The MCP path points to **the clone on this machine** and is written at install time, so each person can use a different path. If the `claude`/`codex` CLI is missing, the script prints the command to run later. Your choice is saved so `update.sh` can reuse it.

> Only the Antigravity setup has been tried for real. Claude Code, Codex and Cursor follow their public docs and are **not yet verified on a real machine**: if a path or command differs in your version, report it so the script can be fixed.

For Antigravity, open Customizations and check that the `figma-to-android` plugin is enabled.

### Figma side (once per machine)

> Run `./scripts/install.sh` first (or the manual steps below) to build `code.js`. This file is not committed. If Figma shows `ENOENT ... code.js`, run `npm install && npm run build`.

1. Open Figma **Desktop** and a design file you can run plugins on (you need edit access; if you can only view it, duplicate it to your Drafts).
2. Menu **Plugins → Development → Import plugin from manifest...** → pick `manifest.json` in the clone.
3. Run **Design Live Bridge** and **keep the plugin window open** (green dot = connected). Tick **Allow write** only when you want the agent to write to the file (see [Write tools](#write-tools)).

The bridge server **starts by itself** the first time the agent calls a `figma_*` tool.

#### Manual setup without `install.sh`

```bash
npm install && npm run build     # build code.js for the Figma plugin
npm install --prefix bridge      # install bridge server dependencies
./scripts/start-bridge.sh        # or: npm run bridge
```

## Use it in an app repo

```bash
~/tools/figma-to-android/scripts/init-repo.sh /path/to/app-repo
```

This command (never overwrites existing files, safe to run again):
- creates `design/figma-tokens.json`, `design/figma-components.json`, `design/screens.json`
- adds a "Figma to Compose" section to the repo's `AGENTS.md`

Then fill in the `design/` files (Figma token → Kotlin token, Figma component → Composable) and the `TODO` lines in `AGENTS.md`. Commit these files to the app repo so the whole team shares them.

Add `--with-skill` to put a copy of the skill in the repo (in `.agents/skills/figma-to-compose/`), for teammates who have not installed the plugin:

```bash
~/tools/figma-to-android/scripts/init-repo.sh /path/to/app-repo --with-skill
```

If the plugin is installed globally, you **do not need** `--with-skill` (it avoids two skills with the same name; the repo copy wins).

## Update

```bash
~/tools/figma-to-android/scripts/update.sh   # git pull + reinstall for the agents picked last time
```
Then relaunch the plugin in Figma to load the new `code.js`. For repos set up with `--with-skill`, run `init-repo.sh ... --with-skill` again.

Uninstall: `./scripts/uninstall.sh` (all agents) or `./scripts/uninstall.sh --agents claude`. It removes only what was installed; the clone and app repos are not touched.

## Write tools

The write tools are **listed by default**, but the plugin refuses every write until the user ticks **Allow write** in the plugin window (off each time the plugin opens). That switch is the real safety gate.

To hide the write tools (read-only agent, fewer tool definitions in its context), set `FIGMA_WRITE=0` for the MCP server. Example for Claude Code:

```bash
claude mcp remove --scope user figma-to-android-bridge
claude mcp add --scope user -e FIGMA_WRITE=0 figma-to-android-bridge -- node ~/tools/figma-to-android/bridge/mcp.mjs
```

Codex: `codex mcp add --env FIGMA_WRITE=0 ...`. Cursor/Antigravity: add `"env": { "FIGMA_WRITE": "0" }` to the `figma-to-android-bridge` entry in the MCP config file. `figma_exec` is never listed unless you set `FIGMA_EXEC=1`.

| Group | Tools |
|---|---|
| Build nodes | `figma_build_tree` (build a whole tree from one spec, `ref` → id), `figma_batch` (several commands, uses `@ref`), `figma_update`, `figma_delete`, `figma_clone`, `figma_reparent`, `figma_group`, `figma_ungroup` |
| Pages, fonts, assets | `figma_create_page`, `figma_set_page`, `figma_select`, `figma_list_fonts`, `figma_load_fonts`, `figma_import_svg`, `figma_import_image` |
| Tokens, styles | `figma_upsert_paint_style`, `figma_upsert_text_style`, `figma_upsert_effect_style`, `figma_upsert_variable_collection`, `figma_upsert_variables` (with `codeSyntax`), `figma_bind_tokens` |
| Components | `figma_create_component`, `figma_combine_variants`, `figma_add_component_property`, `figma_create_instance`, `figma_set_instance_props`, `figma_copy_instance_overrides` |
| Handoff, checks | `figma_set_annotations`, `figma_reference_overlay` (put a reference image over a frame), `figma_remove_overlay` |
| Run any code | `figma_exec`: only with `FIGMA_EXEC=1` as well. High risk, enable only when needed |

Besides the environment variables, the plugin window has **Allow write** and **Allow exec** switches (off every time the plugin opens): when off, the plugin refuses write commands. **Pause** refuses every agent command for a while; click an id in the log to select that node.

Each write command is one undo step (Cmd+Z in Figma). Delete and update take explicit ids only and never use the selection. Let the agent write on a separate page.

Exported files go to `out/` in the clone (node images) and `out/fills/` (original image fills). Change this with the `OUT_DIR` environment variable.

## Test the bridge without Figma

```bash
cd bridge
PORT=3056 node server.mjs &      # or in another terminal
PORT=3056 node smoke-test.mjs    # fake plugin, checks HTTP + MCP
node test-simplify.mjs           # checks the simplified format on a fixture
```

CLI to test single commands: `node bridge/cli.mjs ping`, `node bridge/cli.mjs get_node '{"id":"12:34"}'`.

Test the write tools on real Figma (plugin open, **Allow write** ticked): `node bridge/live-write-test.mjs`. The script creates a page `Bridge test <time>`, a collection `Bridge Test Tokens` and styles `Bridge Test/…` in the open file, then prints PASS/FAIL per tool. Run it on a scratch file and delete those items afterwards.

## Development

```bash
npm install && npm run build   # build code.ts + write.ts + ds.ts -> one code.js (generated, ignored)
npm run watch
npm run lint
```

`code.js` is generated from `code.ts` (read), `write.ts` (build nodes) and `ds.ts` (tokens, components), so it is not committed. `install.sh` always rebuilds it. After changing the plugin sources, relaunch the plugin in Figma.

## Security

- The server listens on loopback only: `127.0.0.1:3055` (and `::1` when available).
- `POST /call` needs the `x-bridge: 1` header; WebSocket connections from web origins (`http(s)://`) are refused.
- The bridge can read everything in the Figma file that has the plugin open, and write to it while **Allow write** is ticked in the plugin window. Do not expose it to the network.
- After an update, import the manifest again and relaunch the plugin.
