'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class WebSocketClient extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.readyState = 1; // 1 = OPEN, 2 = CLOSING, 3 = CLOSED
    this.buffer = Buffer.alloc(0);
    this.fragmentedOpcode = null;
    this.fragmentedChunks = [];
    this.isAlive = true;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => {
      const wasOpen = this.readyState !== 3;
      this.readyState = 3;
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
      if (wasOpen) {
        this.emit('close');
      }
    });
    socket.on('close', () => {
      if (this.readyState !== 3) {
        this.readyState = 3;
        this.emit('close');
      }
    });
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const firstByte = this.buffer[0];
      const secondByte = this.buffer[1];
      const fin = (firstByte & 0x80) !== 0;
      const opcode = firstByte & 0x0f;
      const masked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < offset + 2) return;
        payloadLen = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.buffer.length < offset + 8) return;
        const bigLen = this.buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(1024 * 1024)) {
          this.close(1009, 'Message too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      if (payloadLen > 1024 * 1024) {
        this.close(1009, 'Message too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + payloadLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen));
      this.buffer = this.buffer.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i % 4];
        }
      }

      this._handleFrame(fin, opcode, payload);
      if (this.readyState !== 1) return;
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      // Close frame
      this.close(1000, 'Normal closure');
      return;
    }
    if (opcode === 0x9) {
      // Ping -> Pong
      this._sendFrame(0x0a, payload);
      return;
    }
    if (opcode === 0x0a) {
      // Pong
      this.isAlive = true;
      return;
    }

    if (opcode === 0x0) {
      if (this.fragmentedOpcode === null) return;
      this.fragmentedChunks.push(payload);
      const totalLen = this.fragmentedChunks.reduce((sum, b) => sum + b.length, 0);
      if (totalLen > 1024 * 1024) {
        this.fragmentedOpcode = null;
        this.fragmentedChunks = [];
        this.close(1009, 'Message too large');
        return;
      }
      if (fin) {
        const full = Buffer.concat(this.fragmentedChunks);
        const origOpcode = this.fragmentedOpcode;
        this.fragmentedOpcode = null;
        this.fragmentedChunks = [];
        this._dispatchMessage(origOpcode, full);
      }
      return;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (!fin) {
        this.fragmentedOpcode = opcode;
        this.fragmentedChunks = [payload];
      } else {
        this.fragmentedOpcode = null;
        this.fragmentedChunks = [];
        this._dispatchMessage(opcode, payload);
      }
    }
  }

  _dispatchMessage(opcode, payload) {
    if (opcode === 0x1) {
      this.emit('message', payload.toString('utf8'));
    } else if (opcode === 0x2) {
      this.emit('message', payload);
    }
  }

  _sendFrame(opcode, data) {
    if (this.readyState !== 1 || this.socket.destroyed) return;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
    } catch {
      const wasOpen = this.readyState !== 3;
      this.readyState = 3;
      if (!this.socket.destroyed) this.socket.destroy();
      if (wasOpen) this.emit('close');
    }
  }

  send(data) {
    this._sendFrame(0x1, data);
  }

  sendJSON(obj) {
    this.send(JSON.stringify(obj));
  }

  ping() {
    this._sendFrame(0x9, Buffer.alloc(0));
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    let reasonBuf = Buffer.from(reason, 'utf8');
    if (reasonBuf.length > 123) reasonBuf = reasonBuf.subarray(0, 123);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    if (!this.socket.destroyed) {
      const header = Buffer.from([0x88, payload.length]);
      try {
        this.socket.end(Buffer.concat([header, payload]));
      } catch {
        this.socket.destroy();
      }
    }
    this.readyState = 3;
    this.emit('close');
  }
}

function extractClientIp(req, trustProxy = false) {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      return xff.split(',')[0].trim();
    }
  }
  const raw = (req.socket && req.socket.remoteAddress) || 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function attachWebSocketServer(
  httpServer,
  { path = '/ws', onConnection, maxClients = 2000, maxPerIp = 25, trustProxy = false }
) {
  const clients = new Set();
  const ipCounts = new Map();

  function decrementIp(ip) {
    const count = ipCounts.get(ip) || 0;
    if (count <= 1) {
      ipCounts.delete(ip);
    } else {
      ipCounts.set(ip, count - 1);
    }
  }

  httpServer.on('upgrade', (req, socket) => {
    socket.on('error', () => {
      if (!socket.destroyed) socket.destroy();
    });
    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/', 'http://localhost');
    } catch {
      try {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      } catch {
        // Ignore
      }
      socket.destroy();
      return;
    }
    if (reqUrl.pathname !== path) {
      socket.destroy();
      return;
    }

    if (clients.size >= maxClients) {
      try {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      } catch {
        // Ignore write error on closed socket
      }
      socket.destroy();
      return;
    }

    const clientIp = extractClientIp(req, trustProxy);
    const currentIpCount = ipCounts.get(clientIp) || 0;
    if (currentIpCount >= maxPerIp) {
      try {
        socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      } catch {
        // Ignore write error on closed socket
      }
      socket.destroy();
      return;
    }

    const key = req.headers['sec-websocket-key'];
    const upgrade = (req.headers['upgrade'] || '').toLowerCase();
    if (!key || upgrade !== 'websocket') {
      try {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      } catch {
        // Ignore write error on closed socket
      }
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(key + WS_MAGIC)
      .digest('base64');

    try {
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '\r\n',
        ].join('\r\n')
      );
      socket.setNoDelay(true);
    } catch {
      socket.destroy();
      return;
    }

    const client = new WebSocketClient(socket);
    client.ip = clientIp;
    clients.add(client);
    ipCounts.set(clientIp, currentIpCount + 1);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clients.delete(client);
      decrementIp(clientIp);
    };
    client.on('close', cleanup);
    client.on('error', cleanup);
    onConnection(client, reqUrl);
  });

  const heartbeat = setInterval(() => {
    for (const client of Array.from(clients)) {
      if (!client.isAlive) {
        client.close(1001, 'Heartbeat timeout');
        clients.delete(client);
        decrementIp(client.ip);
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, 30000);
  heartbeat.unref();

  return {
    clients,
    ipCounts,
    closeAll() {
      clearInterval(heartbeat);
      for (const c of clients) c.close(1001, 'Server shutting down');
    },
  };
}

module.exports = { attachWebSocketServer, WebSocketClient };
