#!/usr/bin/env node
/*
 * Ein Prozess, der beides macht: die Seite ausliefern und den gemeinsamen
 * Zustand halten. Railway führt Prozesse aus, keine Serverless-Funktionen —
 * deshalb ersetzt diese Datei auf Railway die api/*.js aus der Vercel-Fassung.
 *
 * Der Zustand liegt als eine JSON-Datei auf dem gemounteten Volume. Das genügt
 * für zwei Hosts und spart eine Datenbank: geschrieben wird serialisiert und
 * über eine temporäre Datei umbenannt, damit nie eine halbe Datei entsteht.
 *
 * Umgebungsvariablen:
 *   SST_KEY   gemeinsames Passwort (Pflicht — ohne sie antwortet die API 503)
 *   DATA_DIR  Ablageort des Zustands, Vorgabe /data (Railway-Volume)
 *   PORT      setzt Railway selbst
 */
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { fetchRoster } = require('./lib/roster');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || '/data';
const MAX_BODY = 8 * 1024 * 1024;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8'
};

/* Nur diese Dateien werden ausgeliefert — der Rest des Repos (Skripte,
   Serverquelle) hat im Netz nichts verloren. */
const PUBLIC = new Set([
  'index.html', 'team-logos.json', 'spieler-vorlage.csv', 'spieler-super-league.csv'
]);

let storeDir = DATA_DIR;
let storeFile = path.join(DATA_DIR, 'state.json');

async function initStore() {
  try {
    await fsp.mkdir(DATA_DIR, { recursive: true });
    await fsp.access(DATA_DIR, fs.constants.W_OK);
  } catch (e) {
    storeDir = path.join(ROOT, '.data');
    storeFile = path.join(storeDir, 'state.json');
    await fsp.mkdir(storeDir, { recursive: true });
    console.warn('[store] ' + DATA_DIR + ' nicht beschreibbar — weiche auf ' + storeDir +
      ' aus. OHNE VOLUME GEHT DER STAND BEI JEDEM DEPLOY VERLOREN.');
  }
  console.log('[store] Zustand in ' + storeFile);
}

async function readStore() {
  try {
    const raw = await fsp.readFile(storeFile, 'utf8');
    const j = JSON.parse(raw);
    return { version: Number(j.version || 0), state: j.state ?? null };
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[store] Lesefehler:', e.message);
    return { version: 0, state: null };
  }
}

/* Schreibzugriffe hintereinander abarbeiten, damit zwei gleichzeitige
   Speichervorgänge sich nicht überholen. */
let chain = Promise.resolve();
function serialize(fn) {
  const next = chain.then(fn, fn);
  chain = next.then(() => {}, () => {});
  return next;
}

function writeStore(baseVersion, state) {
  return serialize(async () => {
    const cur = await readStore();
    if (cur.version !== Number(baseVersion)) return { conflict: true, version: cur.version };
    const next = { version: cur.version + 1, updatedAt: new Date().toISOString(), state };
    const tmp = storeFile + '.' + process.pid + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(next), 'utf8');
    await fsp.rename(tmp, storeFile);
    return { conflict: false, version: next.version };
  });
}

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* Der Client sendet das Passwort prozentkodiert, weil Kopfzeilen nur
   ISO-8859-1 tragen. Ein unkodierter Wert wird weiterhin akzeptiert. */
function incomingKey(req) {
  const raw = req.headers['x-sst-key'] || '';
  try { return decodeURIComponent(raw); } catch (e) { return raw; }
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,PUT,OPTIONS',
    'access-control-allow-headers': 'content-type,x-sst-key',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '', size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('Zu viele Daten.')); req.destroy(); return; }
      raw += c;
    });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch (e) { reject(new Error('Ungültiges JSON.')); } });
    req.on('error', reject);
  });
}

function authed(req, res) {
  const secret = process.env.SST_KEY;
  if (!secret) {
    sendJson(res, 503, { error: 'setup', message: 'SST_KEY ist auf dem Server nicht gesetzt.' });
    return false;
  }
  if (!sameSecret(incomingKey(req), secret)) {
    sendJson(res, 401, { error: 'auth', message: 'Passwort fehlt oder stimmt nicht.' });
    return false;
  }
  return true;
}

async function handleState(req, res) {
  if (!authed(req, res)) return;
  if (req.method === 'GET') {
    const cur = await readStore();
    sendJson(res, 200, { version: cur.version, state: cur.state });
    return;
  }
  if (req.method === 'PUT') {
    let body;
    try { body = await readBody(req); }
    catch (e) { sendJson(res, 400, { error: 'bad_request', message: e.message }); return; }
    if (!body || typeof body.state !== 'object' || body.state === null) {
      sendJson(res, 400, { error: 'bad_request', message: 'Feld "state" fehlt.' });
      return;
    }
    const r = await writeStore(body.baseVersion || 0, body.state);
    if (r.conflict) {
      sendJson(res, 409, { error: 'conflict', message: 'Jemand anderes hat zuerst gespeichert.', version: r.version });
      return;
    }
    sendJson(res, 200, { version: r.version });
    return;
  }
  sendJson(res, 405, { error: 'method', message: 'Nur GET und PUT.' });
}

async function handleRoster(req, res) {
  if (!authed(req, res)) return;
  if (req.method !== 'GET') { sendJson(res, 405, { error: 'method' }); return; }
  try {
    const rows = await fetchRoster();
    sendJson(res, 200, { rows, total: rows.length });
  } catch (e) {
    sendJson(res, 502, { error: 'upstream', message: e.message || 'sfl.ch nicht erreichbar.' });
  }
}

function serveStatic(req, res, name) {
  if (!PUBLIC.has(name)) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Nicht gefunden'); return; }
  const file = path.join(ROOT, name);
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Nicht gefunden'); return; }
    res.writeHead(200, {
      'content-type': TYPES[path.extname(name)] || 'application/octet-stream',
      'cache-control': name === 'index.html' ? 'no-store' : 'public, max-age=300',
      'content-length': data.length
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch (e) { res.writeHead(400); res.end(); return; }
  const p = url.pathname;

  if (req.method === 'OPTIONS' && p.startsWith('/api/')) {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,PUT,OPTIONS',
      'access-control-allow-headers': 'content-type,x-sst-key'
    });
    res.end();
    return;
  }

  if (p === '/api/state') { handleState(req, res).catch(() => sendJson(res, 500, { error: 'server' })); return; }
  if (p === '/api/roster') { handleRoster(req, res).catch(() => sendJson(res, 500, { error: 'server' })); return; }
  if (p === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return; }

  serveStatic(req, res, p === '/' ? 'index.html' : decodeURIComponent(p.replace(/^\/+/, '')));
});

initStore().then(() => {
  server.listen(PORT, '0.0.0.0', () => console.log('[server] hört auf Port ' + PORT));
});
