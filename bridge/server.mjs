// Bridge server: HTTP (for MCP/CLI/curl) + WebSocket (for the Figma plugin).
//
//   agent --MCP--> mcp.mjs --HTTP POST /call--> server.mjs --WS--> plugin UI --> figma.*
//
// Bound to 127.0.0.1 (and ::1 best-effort). Several Figma files may be connected at once;
// a call picks one by `args.file` (substring of the file name), else the newest connection.
// Run:  node server.mjs   (PORT env to change, default 3055)

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { simplifyNodeResponse } from './simplify.mjs';

const PORT = Number(process.env.PORT || 3055);
const HOST = '127.0.0.1';
const HOST6 = '::1';
const CALL_TIMEOUT_MS = Number(process.env.CALL_TIMEOUT_MS || 60_000);
const OUT_DIR = process.env.OUT_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'out');

/** @type {Map<string, {id: string, ws: import('ws').WebSocket, fileName: string|null, page: string|null, connectedAt: number}>} */
const connections = new Map();
/** @type {Map<string, {resolve: (v: any) => void, reject: (e: Error) => void, timer: NodeJS.Timeout, conn: object}>} */
const pending = new Map();

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- WebSocket (plugin side) ----------

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });

wss.on('connection', (ws) => {
  const conn = { id: randomUUID().slice(0, 8), ws, fileName: null, page: null, connectedAt: Date.now() };
  connections.set(conn.id, conn);
  log('plugin connected', conn.id);

  // Ask the plugin which file it belongs to (fire and forget; the name is stored when it answers).
  sendTo(conn, 'ping', {})
    .then((r) => {
      if (r.ok && r.data) {
        conn.fileName = r.data.fileName ?? null;
        conn.page = r.data.page ?? null;
        log('plugin', conn.id, 'is file', conn.fileName);
      }
    })
    .catch(() => {});

  ws.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (m.type !== 'result') return;
    const p = pending.get(m.reqId);
    if (!p || p.conn !== conn) return;
    clearTimeout(p.timer);
    pending.delete(m.reqId);
    p.resolve(m);
  });

  ws.on('close', () => {
    connections.delete(conn.id);
    log('plugin disconnected', conn.id);
    // Only the requests sent to this connection fail.
    for (const [id, p] of pending) {
      if (p.conn !== conn) continue;
      clearTimeout(p.timer);
      p.reject(new Error('Plugin disconnected before replying'));
      pending.delete(id);
    }
  });
});

const openList = () => [...connections.values()].map((c) => `"${c.fileName ?? '(unnamed)'}"`).join(', ') || 'none';

/** Pick the connection for a call: by file substring if given, else the newest one. */
function pickConnection(file) {
  const open = [...connections.values()];
  if (open.length === 0) {
    throw new Error('Figma plugin is not connected. Open Figma Desktop > Plugins > Development > "Design Live Bridge".');
  }
  if (file === undefined || file === null || file === '') {
    return open.reduce((a, b) => (b.connectedAt >= a.connectedAt ? b : a));
  }
  const needle = String(file).toLowerCase();
  const hits = open.filter((c) => (c.fileName ?? '').toLowerCase().includes(needle));
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) throw new Error(`No open Figma file matches "${file}". Open files: ${openList()}`);
  throw new Error(`"${file}" matches several open files: ${hits.map((c) => `"${c.fileName}"`).join(', ')}. Use a longer name.`);
}

/** Send a command over one connection and wait for its reply. */
function sendTo(conn, cmd, args = {}) {
  return new Promise((resolve, reject) => {
    if (conn.ws.readyState !== 1) {
      reject(new Error('Figma plugin connection is closed'));
      return;
    }
    const reqId = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(reqId);
      reject(new Error(`Timeout after ${CALL_TIMEOUT_MS}ms waiting for plugin (${cmd})`));
    }, CALL_TIMEOUT_MS);
    pending.set(reqId, { resolve, reject, timer, conn });
    conn.ws.send(JSON.stringify({ type: 'command', reqId, cmd, args }));
  });
}

/** Send a command to the chosen plugin connection. `args.file` selects the file and is not forwarded. */
function callPlugin(cmd, args = {}) {
  const { file, ...rest } = args;
  const conn = pickConnection(file);
  return sendTo(conn, cmd, rest);
}

/** Turn a plugin reply into a JSON-friendly result; image bytes are saved to disk instead of returned inline. */
function finalize(cmd, reply, args) {
  if (!reply.ok) throw new Error(reply.error || 'Plugin error');

  // Opt-in token-saving view of a node (see simplify.mjs). Default (no format / 'raw') is unchanged.
  if (cmd === 'get_node' && args?.format === 'simplified') {
    return simplifyNodeResponse(reply.data, { includeHidden: args.includeHidden === true });
  }

  // Several files (image fills): written to <OUT_DIR>/fills/, paths returned next to the plugin data.
  if (Array.isArray(reply.files)) {
    const dir = path.resolve(OUT_DIR, 'fills');
    fs.mkdirSync(dir, { recursive: true });
    const files = reply.files.map((f) => {
      const safe = String(f.name).replace(/[^\w.-]+/g, '_');
      const file = path.join(dir, safe);
      const buf = Buffer.from(f.base64, 'base64');
      fs.writeFileSync(file, buf);
      return { name: f.name, file, bytes: buf.length, mime: f.mime };
    });
    const byName = new Map(files.map((f) => [f.name, f.file]));
    const images = (reply.data?.images ?? []).map((im) => (im.fileName ? { ...im, file: byName.get(im.fileName) } : im));
    return { ...reply.data, images, files };
  }

  if (reply.base64) {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/svg+xml': 'svg' }[reply.mime] || 'bin';
    const safeId = String(reply.data?.id ?? 'node').replace(/[^\w.-]+/g, '_');
    const file = path.resolve(OUT_DIR, `${safeId}${reply.data?.scale ? `@${reply.data.scale}x` : ''}.${ext}`);
    const buf = Buffer.from(reply.base64, 'base64');
    fs.writeFileSync(file, buf);
    return { ...reply.data, file, bytes: buf.length };
  }
  return reply.data;
}

// ---------- HTTP (agent side) ----------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

const handleRequest = async (req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (req.method === 'GET' && req.url === '/status') {
    return send(200, {
      pluginConnected: connections.size > 0,
      connectedFiles: connections.size,
      pending: pending.size,
      outDir: path.resolve(OUT_DIR),
    });
  }

  if (req.method === 'GET' && req.url === '/files') {
    const files = [...connections.values()]
      .sort((a, b) => a.connectedAt - b.connectedAt)
      .map((c) => ({ id: c.id, fileName: c.fileName, page: c.page, connectedAt: new Date(c.connectedAt).toISOString() }));
    return send(200, files);
  }

  if (req.method === 'POST' && req.url === '/call') {
    // Custom header forces a CORS preflight, which we never approve: blocks random web pages
    // from driving the bridge via fetch() to localhost.
    if (req.headers['x-bridge'] !== '1') return send(403, { ok: false, error: 'missing x-bridge header' });
    try {
      const { cmd, args } = JSON.parse((await readBody(req)) || '{}');
      if (typeof cmd !== 'string') return send(400, { ok: false, error: 'cmd is required' });
      log('call', cmd, JSON.stringify(args ?? {}));
      const reply = await callPlugin(cmd, args ?? {});
      return send(200, { ok: true, result: finalize(cmd, reply, args) });
    } catch (e) {
      return send(200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  send(404, { ok: false, error: 'not found' });
};

const handleUpgrade = (req, socket, head) => {
  // Plugin iframe has origin "null"; reject real web origins (cross-site WebSocket hijacking).
  const origin = req.headers.origin;
  if (req.url !== '/plugin' || (origin && origin.startsWith('http'))) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
};

const server = http.createServer(handleRequest);
server.on('upgrade', handleUpgrade);

server.listen(PORT, HOST, () => {
  log(`bridge listening on http://${HOST}:${PORT}  (ws path /plugin)`);
  log('waiting for the Figma plugin to connect...');
});

// IPv6 loopback too, so "localhost" resolving to ::1 also works. Best effort: ignored if IPv6 is off.
const server6 = http.createServer(handleRequest);
server6.on('upgrade', handleUpgrade);
server6.on('error', (e) => log(`IPv6 ${HOST6} not available (${e.code || e.message}); IPv4 only`));
server6.listen(PORT, HOST6, () => log(`bridge also listening on http://[${HOST6}]:${PORT}`));
