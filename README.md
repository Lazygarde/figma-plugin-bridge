# Figma to Android

**English** | [Tiếng Việt](README.vi.md)

A Figma plugin + local MCP bridge that lets an AI agent (Claude Code, Codex, Cursor, Antigravity) read designs live from Figma Desktop and turn them into Jetpack Compose UI. No Figma REST API and no Figma MCP server, so it is **free** and has **no rate limits**. When you allow it, the agent can also write back to Figma.

<!-- Demo video: drag the .mp4 into a GitHub issue or PR, copy the user-attachments link, paste it here. -->

```
Agent ──MCP──> bridge/mcp.mjs ──HTTP──> bridge/server.mjs ──WebSocket──> Figma plugin ──> figma.*
```

## Project Structure

- `code.ts`, `write.ts`, `ds.ts`, `ui.html`, `manifest.json` - Figma plugin "Design Live Bridge" (read, write, design system, window)
- `bridge/` - local server and MCP server (starts by itself)
- `agent-plugin/` - `figma-to-compose` skill and rules for the agent
- `scripts/`, `templates/` - install scripts and files for app repos

## How to use

1. Install (macOS/Linux, Node.js >= 18):

```bash
git clone <this-repo-url> ~/tools/figma-to-android
~/tools/figma-to-android/scripts/install.sh   # pick your agents in the menu
```

2. In Figma **Desktop**: **Plugins → Development → Import plugin from manifest...** → `manifest.json` in the clone.

3. Run **Design Live Bridge** and keep its window open (green dot = connected).

4. Ask your agent:

> Implement this frame in Compose: https://www.figma.com/design/...?node-id=12-34

Per-repo setup (token and component maps), updates and other agents: see [docs/SETUP.md](docs/SETUP.md).

### Or let your AI agent install it

Paste this into Claude Code, Codex, Cursor or Antigravity:

```
Install figma-to-android for me by following
https://github.com/Lazygarde/figma-plugin-bridge/blob/main/docs/AGENT_INSTALL.md
```

The agent clones the repo, runs the installer for itself, prepares your app repo if you want, and tells you the Figma steps it cannot do (import the manifest, run the plugin).

## Examples

- **Figma → Compose**: the agent reads the layout, tokens (with `codeSyntax`), variants and image fills, writes the screen, then checks it with a pixel diff against the Figma export.
- **Fewer tokens**: `figma_get_node` with `format: "simplified"` was about 75% smaller than the raw JSON on a real screen.
- **Write back**: build a frame from one spec, create tokens and styles, make a component set with variants, add handoff annotations.

## MCP Tools

### Read (always on)

- `figma_ping`, `figma_get_selection`, `figma_get_pages`, `figma_list_open_files` - connection, selection, pages, open files
- `figma_get_metadata` - light layer tree
- `figma_get_node` - full node properties, tokens resolved; `format: "simplified"` for a compact view
- `figma_get_component` - variants, properties, overrides
- `figma_get_variables`, `figma_resolve_variables`, `figma_get_styles` - tokens and styles
- `figma_get_annotations`, `figma_get_reactions` - handoff notes and prototype flows
- `figma_export_image`, `figma_list_image_fills`, `figma_export_image_fills` - renders and original images
- `figma_compare_images`, `figma_compare_node` - pixel diff

### Write (refused until you tick **Allow write** in the plugin window)

- `figma_build_tree`, `figma_batch`, `figma_update`, `figma_delete`, `figma_clone`, `figma_reparent`, `figma_group`, `figma_ungroup` - build and edit nodes
- `figma_create_page`, `figma_set_page`, `figma_select`, `figma_list_fonts`, `figma_load_fonts`, `figma_import_svg`, `figma_import_image` - pages, fonts, assets
- `figma_upsert_paint_style`, `figma_upsert_text_style`, `figma_upsert_effect_style`, `figma_upsert_variable_collection`, `figma_upsert_variables`, `figma_bind_tokens` - tokens and styles
- `figma_create_component`, `figma_combine_variants`, `figma_add_component_property`, `figma_create_instance`, `figma_set_instance_props`, `figma_copy_instance_overrides` - components
- `figma_set_annotations`, `figma_reference_overlay`, `figma_remove_overlay` - handoff and checks
- `figma_exec` - any plugin code; also needs `FIGMA_EXEC=1` and **Allow exec**

The write tools are listed by default; set `FIGMA_WRITE=0` to hide them. Details: [docs/SETUP.md#write-tools](docs/SETUP.md#write-tools).

## Development

```bash
npm install && npm run build && npm run lint   # plugin -> code.js
cd bridge && node test-simplify.mjs            # offline tests (see docs/SETUP.md for the smoke test)
node bridge/live-write-test.mjs                # write tools on real Figma (scratch file, Allow write on)
```

Relaunch the plugin in Figma after changing its sources.

## Best Practices

1. Call `figma_ping` first. With several files open, pass `file` to every tool.
2. Browse with `figma_get_metadata`, then fetch details per section; use `format: "simplified"` for big frames.
3. Use tokens and styles, never raw values that have a token.
4. Let the agent write on a separate page. Each write is one undo step; delete and update need explicit ids.
5. Keep **Allow exec** off unless you really need it.

## Limits

- Figma Desktop must be open with the plugin running, and you need edit access to the file.
- The plugin is a development plugin (not on Figma Community yet).
- The Starter plan allows 1 mode per variable collection.
- The bridge listens on loopback only; it can read (and, when allowed, write) the open file. Do not expose it to the network.
