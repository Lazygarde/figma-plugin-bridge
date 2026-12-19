// MCP tool registrations for the write commands (see write.ts). Imported by bridge/mcp.mjs.
// `call(cmd, args)` forwards to the bridge; `z` is the zod instance the server uses.
// Usage: registerWriteTools(server, call, z, { exec: false })  (exec stays off unless enabled).

import fs from 'node:fs';
import path from 'node:path';

const SPEC_DOC = `Node spec (one object per node, children nested in "children"):
type: FRAME | TEXT | RECTANGLE | ELLIPSE | LINE | VECTOR (needs svg) | INSTANCE | COMPONENT | SECTION | IMAGE (rectangle, use import_image instead)
ref: local name, later usable as "@name" in parentId, componentId, or batch args. Returned in refs.
name, x, y, width, height
fill: "#RRGGBB[AA]" | null | paint | paint[]; stroke/strokes same. Paint: {type:"SOLID",color,opacity,variable} | {type:"GRADIENT_LINEAR"|"GRADIENT_RADIAL",stops:[{pos,color}],angle}. "variable" = color variable name or VariableID to bind.
strokeWeight, strokeAlign (INSIDE|OUTSIDE|CENTER), cornerRadius, topLeftRadius/topRightRadius/bottomLeftRadius/bottomRightRadius
effects: [{type:"DROP_SHADOW"|"INNER_SHADOW", color, offset:{x,y}, radius, spread} | {type:"LAYER_BLUR"|"BACKGROUND_BLUR", radius}]
opacity, visible, locked, rotation, clipsContent, blendMode
layout (flat keys or inside "layout"): layoutMode (HORIZONTAL|VERTICAL|NONE), itemSpacing, counterAxisSpacing, padding (number | [v,h] | [t,r,b,l]) or paddingTop/Right/Bottom/Left, primaryAxisAlignItems (MIN|CENTER|MAX|SPACE_BETWEEN), counterAxisAlignItems (MIN|CENTER|MAX|BASELINE), primaryAxisSizingMode / counterAxisSizingMode (FIXED|AUTO), layoutWrap (NO_WRAP|WRAP)
child of auto layout only (applied after append): layoutSizingHorizontal / layoutSizingVertical (FIXED|HUG|FILL), layoutPositioning (AUTO|ABSOLUTE), minWidth, maxWidth, minHeight, maxHeight
constraints: {horizontal, vertical}
TEXT: characters, fontFamily (default Inter), fontStyle (default Regular), fontSize, lineHeight (px number | "150%" | "AUTO"), letterSpacing (px | "2%"), textAlignHorizontal (LEFT|CENTER|RIGHT|JUSTIFIED), textAlignVertical, textAutoResize (NONE|WIDTH_AND_HEIGHT|HEIGHT|TRUNCATE)
INSTANCE: componentId (node id or "@ref") or componentKey; properties: {"Label": "text"} (short names ok)
styles by name or id: fillStyle, strokeStyle, textStyle, effectStyle as "name:<style name>" or a style id
boundVariables: {propField: variableName or VariableID}, e.g. {itemSpacing:"space/8", cornerRadius:"radius/md"} (FLOAT props)
children: [spec, ...]
Fonts load automatically. A bad node is reported in errors[] and skipped; the rest still builds.`;

/**
 * @param {{ registerTool: Function }} server
 * @param {(cmd: string, args?: object) => Promise<object>} call
 * @param {typeof import('zod').z} z
 * @param {{ exec?: boolean }} [opts]
 */
export function registerWriteTools(server, call, z, { exec = false } = {}) {
  const idStr = z.string().describe('Node id like "12:34" or "@ref"');
  const ids = z.array(z.string()).min(1).describe('Explicit node ids (never defaults to selection)');
  const spec = z.any().describe(SPEC_DOC);
  const props = z.record(z.any()).describe('Same keys as a node spec, except type and children');

  server.registerTool('figma_build_tree', {
    description: 'Create one or many node trees from specs (frames, text, shapes, instances, SVG). Returns rootIds, refs (name -> id), created count and errors. One undo step.',
    inputSchema: {
      spec: spec.optional().describe('A single node spec'),
      specs: z.array(spec).optional().describe('Several root node specs'),
      parentId: z.string().optional().describe('Parent node id or "@ref". Default: current page.'),
      index: z.number().int().min(0).optional().describe('Insert position inside the parent'),
    },
  }, (a) => call('build_tree', a));

  server.registerTool('figma_create', {
    description: 'Alias of figma_build_tree for a single spec.',
    inputSchema: {
      spec,
      parentId: z.string().optional(),
      index: z.number().int().min(0).optional(),
    },
  }, (a) => call('create', a));

  server.registerTool('figma_update', {
    description: 'Change properties of existing nodes. Pass id + props, or updates: [{id, props}]. Same keys as a spec, without type/children.',
    inputSchema: {
      id: z.string().optional().describe('Node id to update'),
      props: props.optional(),
      updates: z.array(z.object({ id: z.string(), props })).optional(),
    },
  }, (a) => call('update', a));

  server.registerTool('figma_delete', {
    description: 'Delete nodes by explicit id. Refuses pages and the document.',
    inputSchema: { ids },
  }, (a) => call('delete', a));

  server.registerTool('figma_clone', {
    description: 'Duplicate a node. Optional parentId/index/x/y place the copy.',
    inputSchema: {
      id: idStr,
      parentId: z.string().optional(),
      index: z.number().int().min(0).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
    },
  }, (a) => call('clone', a));

  server.registerTool('figma_reparent', {
    description: 'Move a node into another parent (keeps its on-canvas position when the parent is not rotated).',
    inputSchema: {
      id: idStr,
      parentId: z.string().describe('New parent id or "@ref"'),
      index: z.number().int().min(0).optional(),
    },
  }, (a) => call('reparent', a));

  server.registerTool('figma_group', {
    description: 'Group nodes that share one parent.',
    inputSchema: { ids, name: z.string().optional() },
  }, (a) => call('group', a));

  server.registerTool('figma_ungroup', {
    description: 'Ungroup a GROUP node. Returns the ids of its children.',
    inputSchema: { id: idStr },
  }, (a) => call('ungroup', a));

  server.registerTool('figma_batch', {
    description: 'Run several write commands in order as one undo step. Each op: {cmd, args}. Strings "@ref" in args are replaced by ids from refs returned by earlier build_tree ops in the same batch. Commands: build_tree, create, update, delete, clone, reparent, group, ungroup, create_page, set_page, select, load_fonts, import_svg, import_image.',
    inputSchema: {
      ops: z.array(z.object({ cmd: z.string(), args: z.record(z.any()).optional() })).min(1),
      stopOnError: z.boolean().optional().describe('Stop at the first failing op (default true)'),
    },
  }, (a) => call('batch', a));

  server.registerTool('figma_create_page', {
    description: 'Create a page in the open file.',
    inputSchema: { name: z.string().optional() },
  }, (a) => call('create_page', a));

  server.registerTool('figma_set_page', {
    description: 'Switch the current page by id or name.',
    inputSchema: { id: z.string().optional(), name: z.string().optional() },
  }, (a) => call('set_page', a));

  server.registerTool('figma_select', {
    description: 'Select nodes and scroll the viewport to them. Empty ids clears the selection.',
    inputSchema: { ids: z.array(z.string()) },
  }, (a) => call('select', a));

  server.registerTool('figma_list_fonts', {
    description: 'List available font families and their styles, optionally filtered by query.',
    inputSchema: { query: z.string().optional() },
  }, (a) => call('list_fonts', a));

  server.registerTool('figma_load_fonts', {
    description: 'Load fonts before using them. Returns loaded and failed lists.',
    inputSchema: {
      fonts: z.array(z.object({ family: z.string(), style: z.string().optional() })).min(1),
    },
  }, (a) => call('load_fonts', a));

  server.registerTool('figma_import_svg', {
    description: 'Insert an SVG string as editable vector nodes.',
    inputSchema: {
      svg: z.string().describe('SVG markup'),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      name: z.string().optional(),
    },
  }, (a) => call('import_svg', a));

  server.registerTool('figma_import_image', {
    description: 'Insert an image as a rectangle with an image fill. Give a local file `path` (PNG/JPG/GIF/WEBP), read here and sent as base64.',
    inputSchema: {
      path: z.string().optional().describe('Absolute or repo-relative path to an image file'),
      base64: z.string().optional().describe('Image bytes as base64 (used when path is not given)'),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      scaleMode: z.enum(['FILL', 'FIT', 'CROP', 'TILE']).optional(),
      name: z.string().optional(),
    },
  }, (a) => {
    const { path: file, ...rest } = a;
    let base64 = rest.base64;
    if (file) {
      try {
        base64 = fs.readFileSync(path.resolve(file)).toString('base64');
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: `Cannot read ${file}: ${e.message}` }] };
      }
    }
    if (!base64) return { isError: true, content: [{ type: 'text', text: 'Pass path or base64.' }] };
    return call('import_image', { ...rest, base64 });
  });

  if (exec) {
    server.registerTool('figma_exec', {
      description: 'Run JavaScript in the plugin with `figma` and `args` in scope; the return value is sent back. Escape hatch for anything the other tools do not cover. Only enabled when the bridge runs with exec on.',
      inputSchema: {
        code: z.string().describe('Async function body. Use `return` for the result.'),
        args: z.any().optional(),
      },
    }, (a) => call('exec', a));
  }
}
