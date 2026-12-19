# Writing to Figma

Use only when the user asks you to create or change something in Figma. Reading needs nothing extra; writing needs two switches:

- The MCP server runs with `FIGMA_WRITE=1` (otherwise the write tools are not listed). If the tools are missing, tell the user (see "Write tools" in docs/SETUP.md of the figma-to-android repo).
- **Allow write** is ticked in the plugin window. Otherwise every write returns an error that says so: ask the user to tick it.

`figma_exec` (any plugin code) also needs `FIGMA_EXEC=1` and **Allow exec**. Do not use it unless the user asks; prefer the dedicated tools.

## Rules

- Write on a dedicated page (`figma_create_page`, then `figma_set_page`). Never change or delete nodes the user did not name.
- Every write is one undo step in Figma. Report what you created or changed, with node ids.
- `figma_update` and `figma_delete` need explicit ids; they never use the selection. Pages cannot be deleted.

## Order that works

1. Fonts: `figma_list_fonts`, `figma_load_fonts` for every family/style you will use. If a font is missing, tell the user instead of swapping it silently.
2. Tokens first: `figma_upsert_variable_collection`, `figma_upsert_variables` (values per mode, `{alias: "other/name"}`, `codeSyntax.ANDROID`), and styles with `figma_upsert_paint_style` / `figma_upsert_text_style` / `figma_upsert_effect_style`. Upsert means: same name updates, it does not duplicate.
   - The Starter plan allows 1 mode per collection: extra modes come back in `modeErrors`.
3. Build the screen in one call: `figma_build_tree` with a nested spec. Use `ref` names to get ids back. Inside a spec:
   - styles by name: `fillStyle`, `textStyle`, `effectStyle`, `strokeStyle`
   - tokens: a paint `{ type: "SOLID", color: "#000000", variable: "color/primary" }`, and `boundVariables: { itemSpacing: "space/md", cornerRadius: "radius/lg" }`
   - auto layout: `layoutMode`, `itemSpacing`, `padding*`, `layoutSizingHorizontal/Vertical` (FIXED, HUG, FILL), `layoutPositioning: "ABSOLUTE"` for overlays
   - check `errors` in the result: one bad node does not stop the others.
4. Several dependent steps: `figma_batch` with `@ref` to use ids created earlier in the same batch.
5. Components: build the parts, `figma_create_component`, rename variants to `Prop=Value` (for example `State=Default`, `State=Disabled`), `figma_combine_variants`, **then** `figma_add_component_property` on the set (adding properties before combining breaks the set). Use with `figma_create_instance` and `figma_set_instance_props`.
6. Bind tokens to existing nodes: `figma_bind_tokens` (`fills[0]`, `cornerRadius`, `itemSpacing`, or a style by name).
7. Handoff: `figma_set_annotations` for notes on nodes.

## Check the result

- Read it back with `figma_get_node` (`format: "simplified"`): token names and style names should appear where you bound them.
- Compare against a reference image: `figma_reference_overlay` puts the image over the frame (remove it with `figma_remove_overlay`), and `figma_compare_node` gives a pixel diff.
