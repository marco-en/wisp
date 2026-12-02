// Minimal WebSocket server (RFC 6455, text frames only) for local test tools.
// Not for production: no extensions, no limits beyond what tests need.

import http from 'node:http';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE_BYTES = 1024 * 1024;

class WebSocketConnection extends EventEmitter {
  #socket;
  #buffer = Buffer.alloc(0);
  #fragments = [];
  #closed = false;

  constructor(socket) {
    super();
    this.#socket = socket;
    socket.on('data', (chunk) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      this.#parse();
    });
    socket.on('close', () => {
      this.#closed = true;
      this.emit('close');
    });
    socket.on('error', () => socket.destroy());
  }

  send(text) {
    this.#frame(0x1, Buffer.from(text, 'utf8'));
  }

  close() {
    if (this.#closed) return;
    this.#frame(0x8, Buffer.alloc(0));
    this.#socket.end();
  }

  destroy() {
    this.#socket.destroy();
  }

  #frame(opcode, payload) {
    if (this.#closed || this.#socket.destroyed) return;
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    this.#socket.write(Buffer.concat([header, payload]));
  }

  #parse() {
    for (;;) {
      const buf = this.#buffer;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let length = buf[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buf.length < 4) return;
        length = buf.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buf.length < 10) return;
        length = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      if (length > MAX_MESSAGE_BYTES) return this.destroy();
      const maskLength = masked ? 4 : 0;
      if (buf.length < offset + maskLength + length) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      offset += maskLength;
      const payload = Buffer.from(buf.subarray(offset, offset + length));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      this.#buffer = buf.subarray(offset + length);

      if (opcode === 0x8) return this.close();
      if (opcode === 0x9) {
        this.#frame(0xa, payload); // ping -> pong
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x2) this.#fragments = [payload];
      else if (opcode === 0x0) this.#fragments.push(payload);
      if (fin && opcode <= 0x2) {
        const message = Buffer.concat(this.#fragments).toString('utf8');
        this.#fragments = [];
        this.emit('message', message);
      }
    }
  }
}

/** Start a WebSocket server; onConnection(conn) gets 'message'/'close' events and send(). */
export function startWebSocketServer({ port = 0, host = '127.0.0.1', onConnection }) {
  const connections = new Set();
  const server = http.createServer((req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain' });
    res.end('WebSocket only');
  });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket') return socket.destroy();
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n'),
    );
    const conn = new WebSocketConnection(socket);
    connections.add(conn);
    conn.on('close', () => connections.delete(conn));
    onConnection(conn, req);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () =>
      resolve({
        port: server.address().port,
        close() {
          for (const conn of connections) conn.destroy();
          return new Promise((r) => server.close(r));
        },
      }),
    );
  });
}
