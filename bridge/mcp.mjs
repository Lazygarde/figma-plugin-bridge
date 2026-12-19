// MCP stdio server. Exposes the Figma plugin commands as tools for an AI agent.
// It is a thin proxy: every tool call is forwarded to server.mjs (must be running).
// Stdio MCP: never write to stdout here (use console.error if needed).
//
// Write tools (tools-write.mjs, tools-ds.mjs) are listed by default; the plugin still refuses writes
// until the user ticks "Allow write". FIGMA_WRITE=0 hides them (read-only, fewer tool definitions).
// figma_exec is listed only with FIGMA_EXEC=1.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BRIDGE = process.env.BRIDGE_URL || 'http://127.0.0.1:3055';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = process.env.OUT_DIR || path.join(HERE, '..', 'out');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The `file` argument of the tool being run, so every call() forwards it even from handlers that ignore args.
const currentFile = new AsyncLocalStorage();

async function bridgeUp() {
  try {
    return (await fetch(`${BRIDGE}/status`)).ok;
  } catch {
    return false;
  }
}

/** Start server.mjs in the background if nothing answers on the bridge URL (local URLs only). */
async function ensureBridge() {
  if (await bridgeUp()) return true;
  const u = new URL(BRIDGE);
  if (!['127.0.0.1', 'localhost'].includes(u.hostname)) return false;
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs')], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, PORT: u.port || '3055' },
  });
  child.unref();
  for (let i = 0; i < 30; i++) {
    await sleep(150);
    if (await bridgeUp()) return true;
  }
  return false;
}

const notReachable = () => ({ ok: false, error: `Bridge not reachable at ${BRIDGE} and could not be started. Start it with: node bridge/server.mjs` });

/** Call the bridge and return its raw { ok, result | error } (no MCP wrapping). */
async function bridgeCall(cmd, args = {}) {
  if (!(await ensureBridge())) return notReachable();
  const store = currentFile.getStore();
  const body = { cmd, args: store?.file !== undefined && args.file === undefined ? { ...args, file: store.file } : args };
  let r;
  try {
    r = await fetch(`${BRIDGE}/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-bridge': '1' },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, error: `Bridge not reachable at ${BRIDGE}.` };
  }
  return r.json();
}

async function bridgeGet(urlPath) {
  if (!(await ensureBridge())) throw new Error(notReachable().error);
  const r = await fetch(`${BRIDGE}${urlPath}`);
  return r.json();
}

const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] });
const fail = (msg) => ({ isError: true, content: [{ type: 'text', text: msg }] });

async function call(cmd, args = {}) {
  const j = await bridgeCall(cmd, args);
  if (!j.ok) return fail(j.error);
  return text(j.result);
}

const server = new McpServer({ name: 'figma-live-bridge', version: '0.1.0' });

// Every tool (also those registered by tools-write.mjs / tools-ds.mjs) gets an optional `file` argument.
const registerTool = server.registerTool.bind(server);
server.registerTool = (name, config, cb) =>
  registerTool(
    name,
    {
      ...config,
      inputSchema: {
        ...(config.inputSchema ?? {}),
        file: z.string().optional().describe('Figma file name (substring) when several files have the plugin open'),
      },
    },
    (a, extra) => currentFile.run({ file: a?.file }, () => cb(a, extra)),
  );

const idArg = z.string().optional().describe('Node id like "12:34". Omit to use the first selected node in Figma.');

server.registerTool('figma_ping', {
  description: 'Check the Figma plugin connection. Returns file name, current page and selection count.',
  inputSchema: {},
}, () => call('ping'));

server.registerTool('figma_list_open_files', {
  description: 'List the Figma files that have the plugin open (fileName, page, connectedAt). Use the fileName as `file` in other tools when several are open.',
  inputSchema: {},
}, async () => {
  try {
    return text(await bridgeGet('/files'));
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
});

server.registerTool('figma_get_selection', {
  description: 'List the nodes currently selected in Figma (id, name, type, size).',
  inputSchema: {},
}, () => call('get_selection'));

server.registerTool('figma_get_pages', {
  description: 'List pages of the open Figma file.',
  inputSchema: {},
}, () => call('get_pages'));

server.registerTool('figma_get_metadata', {
  description: 'Thin layer tree (id, name, type, bounds, childCount). Cheap; use it to browse before get_node. Defaults to the selection, or the current page when nothing is selected.',
  inputSchema: { id: idArg, depth: z.number().int().min(0).max(8).optional().describe('Child levels to include (default 2)') },
}, (a) => call('get_metadata', a));

server.registerTool('figma_get_node', {
  description: 'Full design properties of a node as REST-compatible JSON: fills, strokes, effects (drop shadows), text style, auto layout, constraints. By default every bound variable is resolved: each VARIABLE_ALIAS gets a `name` (token name) and a top-level `variables` map gives collection, type, per-mode values and Android codeSyntax. Image fills only carry an `imageRef`; use figma_export_image_fills to get the actual files. Large; limit with depth.',
  inputSchema: {
    id: idArg,
    depth: z.number().int().min(0).max(20).optional().describe('Child levels to include (default 10)'),
    resolveVariables: z.boolean().optional().describe('Resolve VariableIDs to token names (default true)'),
    format: z.enum(['raw', 'simplified']).optional().describe('raw = Figma REST JSON as-is (default). simplified = compact view: hidden nodes dropped, repeated styles in globalVars.styles, vector-only groups marked exportAs SVG, only used tokens listed. Uses far fewer tokens.'),
    includeHidden: z.boolean().optional().describe('simplified only: include nodes with visible:false (default false)'),
  },
}, (a) => call('get_node', a));

server.registerTool('figma_resolve_variables', {
  description: 'Resolve VariableIDs (e.g. from boundVariables) to token name, collection, type, per-mode values and Android codeSyntax. Colors are returned as hex; aliases as { alias: "token/name" }.',
  inputSchema: { ids: z.array(z.string()).min(1).describe('VariableIDs like "VariableID:abc/123:4"') },
}, (a) => call('resolve_variables', a));

server.registerTool('figma_list_image_fills', {
  description: 'List image fills/strokes (imageRef) under a node, with original image size and, per use: node id/name, visibility, opacity, blendMode, scaleMode and imageTransform (needed to reproduce crop/flip/rotation). Use before figma_export_image_fills.',
  inputSchema: { id: idArg },
}, (a) => call('list_image_fills', a));

server.registerTool('figma_export_image_fills', {
  description: 'Download the original image files behind image fills (e.g. decorative patterns, photos) and save them to disk. Pass `imageRef` for one image, or `id` (or nothing = selection) to export every image under that node. Returns absolute file paths plus usage info per image. Files are the raw originals, without the Figma crop/transform/blend.',
  inputSchema: {
    id: idArg,
    imageRef: z.string().optional().describe('Specific imageRef (from get_node or list_image_fills). Overrides id.'),
  },
}, (a) => call('export_image_fills', a));

server.registerTool('figma_export_image', {
  description: 'Render a node to an image file on disk and return its absolute path. Use it as the visual reference for comparing generated UI.',
  inputSchema: {
    id: idArg,
    format: z.enum(['PNG', 'JPG', 'SVG']).optional().describe('Default PNG'),
    scale: z.number().min(0.5).max(4).optional().describe('Default 2'),
  },
}, (a) => call('export_image', a));

server.registerTool('figma_get_variables', {
  description: 'Local variable collections (color/spacing/typography tokens) with values per mode.',
  inputSchema: {},
}, () => call('get_variables'));

server.registerTool('figma_get_styles', {
  description: 'Local paint, text and effect (shadow) styles.',
  inputSchema: {},
}, () => call('get_styles'));

server.registerTool('figma_get_component', {
  description: 'Component info. For a COMPONENT_SET: variants, variantGroupProperties and componentPropertyDefinitions (e.g. State=Disabled as Compose params). For a COMPONENT: its variantProperties and parentSet. For an INSTANCE: main component (id, key, remote), variantProperties, componentProperties and overrides. Defaults to the selection.',
  inputSchema: { id: idArg },
}, (a) => call('get_component', a));

server.registerTool('figma_get_annotations', {
  description: 'Dev-handoff annotations (label, labelMarkdown, measured properties, category) on a node and its subtree. Defaults to the selection.',
  inputSchema: { id: idArg },
}, (a) => call('get_annotations', a));

server.registerTool('figma_get_reactions', {
  description: 'Prototype reactions (trigger and actions: navigation, destination name, transition, URL) on a node and its subtree. Defaults to the selection.',
  inputSchema: { id: idArg },
}, (a) => call('get_reactions', a));

server.registerTool('figma_compare_images', {
  description: 'Pixel-compare two PNG files on disk (e.g. a Figma export vs. a screenshot of the app). Overlapping top-left area is compared when sizes differ. Returns diffPercent, worstBands (top 5 horizontal 16px bands by diff) and the path of a diff PNG.',
  inputSchema: {
    a: z.string().describe('Path to the first PNG'),
    b: z.string().describe('Path to the second PNG'),
  },
}, async (a) => {
  try {
    const { compareImages } = await import('./compare.mjs');
    const out = path.join(OUT_DIR, 'compare', `diff-${Date.now()}.png`);
    return text(compareImages(path.resolve(a.a), path.resolve(a.b), out));
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
});

server.registerTool('figma_compare_node', {
  description: 'Export a Figma node (PNG via the bridge) and pixel-compare it with a reference PNG on disk. Returns the same report as figma_compare_images plus the exported file path.',
  inputSchema: {
    id: idArg,
    reference: z.string().describe('Path to the reference PNG'),
    scale: z.number().min(0.5).max(4).optional().describe('Export scale, default 1'),
  },
}, async (a) => {
  try {
    const scale = a.scale ?? 1;
    const exp = await bridgeCall('export_image', { id: a.id, scale, format: 'PNG' });
    if (!exp.ok) return fail(exp.error);
    const { compareImages } = await import('./compare.mjs');
    const safeId = String(exp.result.id ?? 'node').replace(/[^\w.-]+/g, '_');
    const out = path.join(OUT_DIR, 'compare', `diff-${safeId}@${scale}x-${Date.now()}.png`);
    const report = compareImages(exp.result.file, path.resolve(a.reference), out);
    return text({ exported: exp.result.file, ...report });
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
});

// Write / design-system tools: on unless FIGMA_WRITE=0. Missing files are skipped with a stderr note.
if (process.env.FIGMA_WRITE !== '0') {
  if (fs.existsSync(path.join(HERE, 'tools-write.mjs'))) {
    const { registerWriteTools } = await import('./tools-write.mjs');
    registerWriteTools(server, call, z, { exec: process.env.FIGMA_EXEC === '1' });
  } else {
    console.error('bridge/tools-write.mjs is missing; write tools not loaded');
  }
  if (fs.existsSync(path.join(HERE, 'tools-ds.mjs'))) {
    const { registerDsTools } = await import('./tools-ds.mjs');
    registerDsTools(server, call, z);
  } else {
    console.error('bridge/tools-ds.mjs is missing; design-system tools not loaded');
  }
}

await server.connect(new StdioServerTransport());
