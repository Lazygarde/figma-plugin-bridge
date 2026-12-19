// Smoke test without Figma: fakes the plugin UI over WebSocket and drives the bridge
// through HTTP (cli path) and MCP stdio (agent path).
//   1) node server.mjs        (in another terminal)
//   2) node smoke-test.mjs

import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PNG } from 'pngjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareImages } from './compare.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const PORT = process.env.PORT || '3055';
const BASE = `http://127.0.0.1:${PORT}`;

// --- fake plugin ---
const ws = new WebSocket(`ws://127.0.0.1:${PORT}/plugin`);
await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
ws.on('message', (raw) => {
  const m = JSON.parse(raw.toString());
  const reply = { type: 'result', reqId: m.reqId, ok: true };
  if (m.cmd === 'ping') reply.data = { fileName: 'FAKE', page: 'Page 1', selectionCount: 1 };
  else if (m.cmd === 'get_node') reply.data = { document: { id: m.args.id ?? '1:1', type: 'FRAME', name: 'Login' }, variables: { 'VariableID:x/1:1': { name: 'spacing/md' } } };
  else if (m.cmd === 'export_image') { reply.data = { id: m.args.id ?? '1:1', name: 'Login', format: 'PNG', scale: m.args.scale ?? 2 }; reply.base64 = PNG_1x1; reply.mime = 'image/png'; }
  else if (m.cmd === 'export_image_fills') {
    reply.data = { images: [{ imageRef: 'abc', fileName: 'fill_abc.png', width: 1, height: 1 }] };
    reply.files = [{ name: 'fill_abc.png', mime: 'image/png', base64: PNG_1x1 }];
  }
  else if (m.cmd === 'get_component') reply.data = { id: m.args.id ?? '1:1', name: 'Button', type: 'COMPONENT_SET', variants: [], componentPropertyDefinitions: {} };
  else if (m.cmd === 'get_annotations') reply.data = { root: { id: '1:1', name: 'Login' }, truncated: false, items: [] };
  else if (m.cmd === 'get_reactions') reply.data = { root: { id: '1:1', name: 'Login' }, truncated: false, items: [] };
  else { reply.ok = false; reply.error = 'Unknown command: ' + m.cmd; }
  ws.send(JSON.stringify(reply));
});

const assert = (c, msg) => { if (!c) { console.error('FAIL:', msg); process.exit(1); } console.log('ok  -', msg); };

// --- HTTP path ---
const http = async (cmd, args) => (await fetch(`${BASE}/call`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'x-bridge': '1' }, body: JSON.stringify({ cmd, args }),
})).json();

assert((await http('ping', {})).result.fileName === 'FAKE', 'HTTP ping reaches plugin');
const files = await (await fetch(`${BASE}/files`)).json();
assert(Array.isArray(files) && files.length === 1 && files[0].fileName === 'FAKE' && files[0].page === 'Page 1' && files[0].connectedAt, 'GET /files lists the fake file');
const byName = await http('ping', { file: 'fake' });
assert(byName.ok && byName.result.fileName === 'FAKE', 'call with file substring (case-insensitive) routes to the file');
const noMatch = await http('ping', { file: 'nope-xyz' });
assert(noMatch.ok === false && /Open files/.test(noMatch.error), 'call with unknown file name errors and lists open files');
const img = await http('export_image', { id: '5:6', scale: 3 });
assert(img.ok && img.result.file.endsWith('5_6@3x.png') && img.result.bytes > 0, 'export_image saved file: ' + img.result.file);
const fills = await http('export_image_fills', { id: '5:6' });
assert(fills.ok && fills.result.images[0].file?.endsWith('fills/fill_abc.png') && fills.result.files[0].bytes > 0, 'export_image_fills saved: ' + fills.result.images[0].file);
assert((await http('nope', {})).ok === false, 'unknown command returns error');
const noHdr = await fetch(`${BASE}/call`, { method: 'POST', body: '{"cmd":"ping"}' });
assert(noHdr.status === 403, 'request without x-bridge header is rejected');

// --- compareImages unit check (two tiny generated PNGs) ---
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cmp-'));
const makePng = (file, paint) => {
  const p = new PNG({ width: 8, height: 32 });
  for (let y = 0; y < 32; y++) for (let x = 0; x < 8; x++) {
    const i = (y * 8 + x) * 4;
    const v = paint(x, y);
    p.data[i] = v; p.data[i + 1] = v; p.data[i + 2] = v; p.data[i + 3] = 255;
  }
  fs.writeFileSync(file, PNG.sync.write(p));
  return file;
};
const pA = makePng(path.join(tmp, 'a.png'), () => 40);
const pSame = makePng(path.join(tmp, 'same.png'), () => 40);
const pDiff = makePng(path.join(tmp, 'diff.png'), (x, y) => (y >= 16 && y < 20 ? 200 : 40));
const same = compareImages(pA, pSame, path.join(tmp, 'out-same.png'));
assert(same.diffPercent === 0 && same.diffPixels === 0, 'compareImages: identical images give diffPercent 0');
const diff = compareImages(pA, pDiff, path.join(tmp, 'out-diff.png'));
assert(diff.diffPercent > 0 && diff.worstBands[0].y0 === 16 && fs.existsSync(diff.diffImage), 'compareImages: different images give diffPercent > 0 and worst band at y=16');

// --- MCP path ---
const client = new Client({ name: 'smoke', version: '0' });
await client.connect(new StdioClientTransport({ command: 'node', args: [path.join(dir, 'mcp.mjs')], env: { ...process.env, BRIDGE_URL: BASE, FIGMA_WRITE: '0' } }));
const tools = (await client.listTools()).tools.map((t) => t.name);
assert(['figma_get_node', 'figma_resolve_variables', 'figma_list_image_fills', 'figma_export_image_fills', 'figma_get_component', 'figma_get_annotations', 'figma_get_reactions', 'figma_list_open_files', 'figma_compare_images', 'figma_compare_node'].every((t) => tools.includes(t)) && tools.length === 17, 'MCP lists 17 read-only tools: ' + tools.join(', '));
const schemaOk = (await client.listTools()).tools.every((t) => t.inputSchema?.properties?.file);
assert(schemaOk, 'every MCP tool has the optional file argument');
const r = await client.callTool({ name: 'figma_get_node', arguments: { id: '9:9' } });
assert(JSON.parse(r.content[0].text).document.id === '9:9', 'MCP figma_get_node round-trip');
const comp = await client.callTool({ name: 'figma_get_component', arguments: { id: '7:7' } });
assert(JSON.parse(comp.content[0].text).type === 'COMPONENT_SET', 'MCP figma_get_component round-trip');
const open = await client.callTool({ name: 'figma_list_open_files', arguments: {} });
const openList = JSON.parse(open.content[0].text);
assert(Array.isArray(openList) && openList[0].fileName === 'FAKE', 'MCP figma_list_open_files lists FAKE');
const ping2 = await client.callTool({ name: 'figma_ping', arguments: { file: 'FAKE' } });
assert(JSON.parse(ping2.content[0].text).fileName === 'FAKE', 'MCP figma_ping with file argument');
const pRef = path.join(tmp, 'ref-1x1.png');
fs.writeFileSync(pRef, Buffer.from(PNG_1x1, 'base64'));
const cn = await client.callTool({ name: 'figma_compare_node', arguments: { id: '5:6', reference: pRef } });
const cnj = JSON.parse(cn.content[0].text);
assert(!cn.isError && cnj.diffPercent === 0 && cnj.exported.endsWith('5_6@1x.png'), 'MCP figma_compare_node exports and compares (identical -> 0)');

await client.close();
ws.close();
console.log('ALL PASSED');
process.exit(0);
