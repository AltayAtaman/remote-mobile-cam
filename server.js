'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');

loadDotEnv(path.join(__dirname, '.env'));

const HTTP_HOST = '127.0.0.1';
const HTTP_PORT = Number(process.env.HTTP_PORT || 3000);
const HTTPS_HOST = '0.0.0.0';
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 3443);
const CERT_PATH = path.join(__dirname, 'certs', 'cert.pem');
const KEY_PATH = path.join(__dirname, 'certs', 'key.pem');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_VIEWERS = 2;

const SESSION_TOKEN = process.env.CAM_TOKEN && process.env.CAM_TOKEN.trim()
  ? process.env.CAM_TOKEN.trim()
  : crypto.randomBytes(12).toString('base64url');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const ROUTE_MAP = {
  '/': 'index.html',
  '/cam': 'cam.html',
  '/view': 'view.html'
};

const state = {
  senderOnline: false,
  senderState: 'Idle',
  senderMeta: {
    width: 0,
    height: 0,
    fps: 0,
    bitrateKbps: 0,
    facingMode: 'environment',
    deviceId: '',
    devices: [],
    zoomSupported: false,
    zoomMin: 1,
    zoomMax: 1,
    zoomStep: 0.1,
    zoom: 1
  },
  camConfig: {
    preset: '1080p30',
    maxBitrateMbps: 6,
    facingMode: 'environment',
    deviceId: '',
    mirror: false,
    audio: false,
    contentHint: 'motion',
    zoom: 1
  },
  viewConfig: {
    fit: 'contain',
    mirror: false,
    rotate: 0
  }
};

const clients = {
  sender: null,
  viewers: new Map(),
  controllers: new Set()
};

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

function getLanInterfaces() {
  const ifaces = os.networkInterfaces();
  const virtualPattern = /(vethernet|wsl|hyper-v|docker|virtualbox|vbox|vmware|loopback|bluetooth|tailscale|zerotier|npcap)/i;
  const results = [];

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries || virtualPattern.test(name)) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const ip = info.address;
      let priority = 3;
      let kind = 'LAN';
      if (ip.startsWith('172.20.10.')) {
        priority = 1;
        kind = 'iOS USB Hotspot';
      } else if (ip.startsWith('192.168.')) {
        priority = 1;
        kind = 'Wi-Fi / LAN';
      } else if (ip.startsWith('10.')) {
        priority = 2;
        kind = 'Private LAN';
      }
      results.push({ name, ip, kind, priority });
    }
  }

  results.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  return results;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendText(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(html);
}

function serveStaticFile(res, relPath) {
  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(fullPath, (err, data) => {
    if (err) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500);
      res.end(err.code === 'ENOENT' ? 'Not found' : 'Server error');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    res.end(data);
  });
}

function createRequestHandler({ isHttps, httpsReady }) {
  return async (req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    if (pathname === '/api/state' && req.method === 'GET') {
      const interfaces = getLanInterfaces();
      return sendJson(res, 200, {
        interfaces,
        token: SESSION_TOKEN,
        httpsPort: HTTPS_PORT,
        httpPort: HTTP_PORT,
        httpsReady,
        viewerCount: clients.viewers.size,
        maxViewers: MAX_VIEWERS,
        state
      });
    }

    if (pathname === '/api/qr' && req.method === 'GET') {
      const targetUrl = parsedUrl.searchParams.get('url');
      if (!targetUrl) return sendJson(res, 400, { error: 'Missing url parameter' });
      try {
        const svg = await QRCode.toString(targetUrl, {
          type: 'svg',
          margin: 1,
          width: 200,
          color: { dark: '#141416', light: '#ffffff' }
        });
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        return res.end(svg);
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }

    if (pathname === '/ca.crt' && req.method === 'GET') {
      const caCandidates = [
        path.join(__dirname, 'certs', 'rootCA.pem'),
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'mkcert', 'rootCA.pem') : '',
        path.join(os.homedir(), 'AppData', 'Local', 'mkcert', 'rootCA.pem')
      ].filter(Boolean);
      const caPath = caCandidates.find((p) => fs.existsSync(p));
      if (!caPath) {
        return sendText(res, 404, 'rootCA.pem not found.');
      }
      res.writeHead(200, {
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="mkcert-rootCA.crt"',
        'Cache-Control': 'no-store'
      });
      return res.end(fs.readFileSync(caPath));
    }

    if (pathname === '/cam') {
      const token = parsedUrl.searchParams.get('t');
      if (token !== SESSION_TOKEN) {
        return sendText(
          res,
          401,
          '<!doctype html><html><body style="background:#141416;color:#e4e4e7;font-family:system-ui,sans-serif;padding:24px;"><h2>Unauthorized</h2><p>Invalid or missing session token. Scan the QR code from the PC dashboard.</p></body></html>'
        );
      }
      if (!isHttps && req.socket.remoteAddress !== '127.0.0.1' && req.socket.remoteAddress !== '::1') {
        return sendText(
          res,
          403,
          '<!doctype html><html><body style="background:#141416;color:#e4e4e7;font-family:system-ui,sans-serif;padding:24px;"><h2>HTTPS Required</h2><p>iOS Safari requires HTTPS on port ' + HTTPS_PORT + ' for camera access.</p></body></html>'
        );
      }
    }

    if (ROUTE_MAP[pathname]) {
      return serveStaticFile(res, ROUTE_MAP[pathname]);
    }

    const assetPath = pathname.replace(/^\/+/, '');
    return serveStaticFile(res, assetPath);
  };
}

function safeSend(ws, payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastControllers(payload) {
  for (const ctrl of clients.controllers) {
    safeSend(ctrl, payload);
  }
}

function broadcastViewers(payload) {
  for (const [, viewer] of clients.viewers) {
    safeSend(viewer, payload);
  }
}

function attachWebSocketServer(server, { isHttps }) {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws, req) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const queryToken = reqUrl.searchParams.get('t') || '';
    ws.id = crypto.randomUUID();
    ws.role = null;
    ws.isAlive = true;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'ping') {
        return safeSend(ws, { type: 'pong', ts: msg.ts || Date.now() });
      }

      if (msg.type === 'hello') {
        const role = msg.role;
        if (role === 'sender') {
          const token = msg.token || queryToken;
          if (token !== SESSION_TOKEN) {
            safeSend(ws, { type: 'error', code: 'unauthorized', message: 'Invalid session token.' });
            ws.close(4001, 'Unauthorized');
            return;
          }
          if (clients.sender && clients.sender !== ws) {
            safeSend(clients.sender, { type: 'replaced', message: 'Another sender connected.' });
            clients.sender.close(4002, 'Replaced by new sender');
          }
          ws.role = 'sender';
          clients.sender = ws;
          state.senderOnline = true;
          safeSend(ws, {
            type: 'welcome',
            clientId: ws.id,
            camConfig: state.camConfig,
            viewers: Array.from(clients.viewers.keys())
          });
          broadcastControllers({ type: 'state', state, viewerCount: clients.viewers.size });
          return;
        }

        if (role === 'viewer') {
          if (clients.viewers.size >= MAX_VIEWERS && !clients.viewers.has(ws.id)) {
            safeSend(ws, {
              type: 'error',
              code: 'max_viewers',
              message: `Viewer limit (${MAX_VIEWERS}) reached to keep iPhone thermals low.`
            });
            ws.close(4003, 'Max viewers reached');
            return;
          }
          ws.role = 'viewer';
          clients.viewers.set(ws.id, ws);
          safeSend(ws, {
            type: 'welcome',
            clientId: ws.id,
            senderOnline: state.senderOnline,
            viewConfig: state.viewConfig
          });
          if (clients.sender) {
            safeSend(clients.sender, { type: 'viewer-joined', viewerId: ws.id });
          }
          broadcastControllers({ type: 'state', state, viewerCount: clients.viewers.size });
          return;
        }

        if (role === 'controller') {
          if (isHttps && req.socket.remoteAddress !== '127.0.0.1' && req.socket.remoteAddress !== '::1') {
            const token = msg.token || queryToken;
            if (token !== SESSION_TOKEN) {
              safeSend(ws, { type: 'error', code: 'unauthorized', message: 'Token required for remote controller.' });
              ws.close(4001, 'Unauthorized');
              return;
            }
          }
          ws.role = 'controller';
          clients.controllers.add(ws);
          safeSend(ws, {
            type: 'welcome',
            clientId: ws.id,
            state,
            viewerCount: clients.viewers.size
          });
          return;
        }
        return;
      }

      if (!ws.role) return;

      if (ws.role === 'sender') {
        if (msg.type === 'offer' || msg.type === 'ice') {
          const targetViewer = clients.viewers.get(msg.to);
          if (targetViewer) {
            safeSend(targetViewer, { ...msg, from: ws.id });
          }
          return;
        }
        if (msg.type === 'sender-status') {
          if (msg.senderState) state.senderState = msg.senderState;
          if (msg.senderMeta) {
            state.senderMeta = { ...state.senderMeta, ...msg.senderMeta };
          }
          if (msg.camConfig) {
            state.camConfig = { ...state.camConfig, ...msg.camConfig };
          }
          broadcastControllers({ type: 'state', state, viewerCount: clients.viewers.size });
          return;
        }
        return;
      }

      if (ws.role === 'viewer') {
        if (msg.type === 'answer' || msg.type === 'ice' || msg.type === 'request-offer') {
          if (clients.sender) {
            safeSend(clients.sender, { ...msg, from: ws.id });
          }
          return;
        }
        return;
      }

      if (ws.role === 'controller') {
        if (msg.type === 'cam-control') {
          state.camConfig = { ...state.camConfig, ...(msg.patch || {}) };
          if (clients.sender) {
            safeSend(clients.sender, { type: 'cam-control', patch: msg.patch || {}, camConfig: state.camConfig });
          }
          broadcastControllers({ type: 'state', state, viewerCount: clients.viewers.size });
          return;
        }
        if (msg.type === 'view-control') {
          state.viewConfig = { ...state.viewConfig, ...(msg.patch || {}) };
          broadcastViewers({ type: 'view-control', viewConfig: state.viewConfig });
          broadcastControllers({ type: 'state', state, viewerCount: clients.viewers.size });
          return;
        }
      }
    });

    ws.on('close', () => {
      if (ws.role === 'sender' && clients.sender === ws) {
        clients.sender = null;
        state.senderOnline = false;
        state.senderState = 'Idle';
        broadcastViewers({ type: 'sender-offline' });
        broadcastControllers({ type: 'state', state, viewerCount: clients.viewers.size });
      } else if (ws.role === 'viewer') {
        clients.viewers.delete(ws.id);
        if (clients.sender) {
          safeSend(clients.sender, { type: 'viewer-left', viewerId: ws.id });
        }
        broadcastControllers({ type: 'state', state, viewerCount: clients.viewers.size });
      } else if (ws.role === 'controller') {
        clients.controllers.delete(ws);
      }
    });
  });

  const interval = setInterval(() => {
    for (const client of wss.clients) {
      if (!client.isAlive) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, 30000);

  wss.on('close', () => clearInterval(interval));
  return wss;
}

function printMissingCertInstructions() {
  console.warn('\n[WARN] TLS certificates not found at:');
  console.warn(`       ${CERT_PATH}`);
  console.warn(`       ${KEY_PATH}`);
  console.warn('[WARN] iOS Safari requires HTTPS for getUserMedia() on non-localhost addresses.');
  console.warn('[WARN] Falling back to local HTTP dashboard only (http://127.0.0.1:' + HTTP_PORT + ').');
  console.warn('\nSetup steps using mkcert:');
  console.warn('  1. Install mkcert (e.g., winget install FiloSottile.mkcert)');
  console.warn('  2. Run: mkcert -install');
  console.warn('  3. Run: powershell -ExecutionPolicy Bypass -File .\\scripts\\setup-certs.ps1');
  console.warn('  4. Transfer rootCA.pem to iPhone and enable full trust in:');
  console.warn('     Settings > General > About > Certificate Trust Settings');
  console.warn('  5. Restart this server with: npm start\n');
}

function start() {
  const hasCerts = fs.existsSync(CERT_PATH) && fs.existsSync(KEY_PATH);

  const httpServer = http.createServer(createRequestHandler({ isHttps: false, httpsReady: hasCerts }));
  attachWebSocketServer(httpServer, { isHttps: false });

  httpServer.listen(HTTP_PORT, HTTP_HOST, () => {
    console.log(`[HTTP] Local Dashboard: http://${HTTP_HOST}:${HTTP_PORT}/`);
    console.log(`[HTTP] OBS Browser Source: http://${HTTP_HOST}:${HTTP_PORT}/view`);
  });

  if (!hasCerts) {
    printMissingCertInstructions();
    return;
  }

  const tlsOptions = {
    cert: fs.readFileSync(CERT_PATH),
    key: fs.readFileSync(KEY_PATH)
  };

  const httpsServer = https.createServer(tlsOptions, createRequestHandler({ isHttps: true, httpsReady: true }));
  attachWebSocketServer(httpsServer, { isHttps: true });

  httpsServer.listen(HTTPS_PORT, HTTPS_HOST, () => {
    const interfaces = getLanInterfaces();
    console.log(`[HTTPS] Listening on 0.0.0.0:${HTTPS_PORT}`);
    if (interfaces.length > 0) {
      for (const iface of interfaces) {
        console.log(`        ${iface.kind} (${iface.name}): https://${iface.ip}:${HTTPS_PORT}/cam?t=${SESSION_TOKEN}`);
      }
    } else {
      console.log(`        https://<LAN-IP>:${HTTPS_PORT}/cam?t=${SESSION_TOKEN}`);
    }
  });
}

start();
