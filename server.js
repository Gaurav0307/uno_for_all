'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { attachWebSocketServer } = require('./src/ws');
const { RoomManager } = require('./src/roomManager');
const { StatsStore } = require('./src/statsStore');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function createUnoServer(options = {}) {
  const publicDir = options.publicDir || path.join(__dirname, 'public');
  const statsStore = new StatsStore(options.dbPath);
  const roomManager = new RoomManager({
    statsStore,
    sessionTtlMs: options.sessionTtlMs,
    maxMessagesPerIpWindow: options.maxMessagesPerIpWindow,
  });

  const httpServer = http.createServer((req, res) => {
    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/', 'http://localhost');
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    if (reqUrl.pathname === '/api/health') {
      const roomsByMode = { friends: 0, bots: 0, random: 0 };
      for (const room of roomManager.rooms.values()) {
        const m = room.mode || 'friends';
        roomsByMode[m] = (roomsByMode[m] || 0) + 1;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          engine: 'node',
          rooms: roomManager.rooms.size,
          roomsByMode,
          queue: roomManager.matchQueue.length,
          wsClients: wss.clients.size,
        })
      );
      return;
    }

    if (reqUrl.pathname === '/api/leaderboard') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ entries: statsStore.getLeaderboard(15) }));
      return;
    }

    if (reqUrl.pathname === '/unoEngine.js') {
      fs.readFile(path.join(__dirname, 'src', 'unoEngine.js'), (err, content) => {
        if (err) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(content);
      });
      return;
    }

    let filePath = reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname;
    const safePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(publicDir, safePath);

    if (!fullPath.startsWith(publicDir)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    fs.readFile(fullPath, (err, content) => {
      if (err) {
        // Fallback to index.html for SPA-friendly links
        fs.readFile(path.join(publicDir, 'index.html'), (idxErr, idxContent) => {
          if (idxErr) {
            res.writeHead(404);
            res.end('Not found');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(idxContent);
        });
        return;
      }

      const ext = path.extname(fullPath).toLowerCase();
      const base = path.basename(fullPath);
      let contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const headers = {};
      if (base === 'manifest.json') {
        contentType = 'application/manifest+json; charset=utf-8';
      } else if (base === 'sw.js') {
        headers['Cache-Control'] = 'no-cache';
      }
      headers['Content-Type'] = contentType;
      res.writeHead(200, headers);
      res.end(content);
    });
  });

  const wss = attachWebSocketServer(httpServer, {
    path: '/ws',
    maxClients: options.maxClients ?? 2000,
    maxPerIp: options.maxPerIp ?? 25,
    trustProxy: options.trustProxy ?? process.env.TRUST_PROXY === '1',
    onConnection(client) {
      roomManager.registerConnection(client);
    },
  });

  return {
    httpServer,
    wss,
    roomManager,
    statsStore,
    close() {
      wss.closeAll();
      roomManager.close();
      statsStore.close();
      return new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const instance = createUnoServer();
  instance.httpServer.listen(port, host, () => {
    console.log(`UNO Arena server running at http://localhost:${port}`);
  });
}

module.exports = { createUnoServer };
