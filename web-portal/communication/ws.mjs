// Server WebSocket minimale (RFC 6455) senza dipendenze: solo frame di testo, client sempre mascherati.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_PAYLOAD = 1024 * 1024;
export const MAX_MESSAGES_PER_SEC = 50;
const MAX_WRITE_BACKLOG = 8 * 1024 * 1024;
const CLOSE_GRACE_MS = 3000;

const utf8Strict = new TextDecoder('utf-8', { fatal: true });

function validCloseCode(code) {
  return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1011) || (code >= 3000 && code <= 4999);
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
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
  return Buffer.concat([header, payload]);
}

export class WsConnection extends EventEmitter {
  constructor(socket, { maxPayload = MAX_PAYLOAD, maxMessagesPerSec = MAX_MESSAGES_PER_SEC, now = Date.now } = {}) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.maxMessagesPerSec = maxMessagesPerSec;
    this.now = now;
    this.buf = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = 0;
    this.closing = false;
    this.closedEmitted = false;
    this.windowStart = now();
    this.windowCount = 0;
    this.meta = {};

    socket.setNoDelay?.(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', () => {});
    // I socket HTTP hanno allowHalfOpen: alla FIN del client chiudiamo noi la nostra metà.
    socket.on('end', () => socket.end());
    socket.on('close', () => this._onSocketClose());
  }

  get open() {
    return !this.closing && !this.socket.destroyed;
  }

  send(obj) {
    if (!this.open) return false;
    if (this.socket.writableLength > MAX_WRITE_BACKLOG) {
      this.close(1008, 'backpressure');
      return false;
    }
    try {
      this.socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
      return true;
    } catch {
      return false;
    }
  }

  close(code = 1000, reason = '') {
    if (this.closing) return;
    this.closing = true;
    this.buf = Buffer.alloc(0);
    if (this.socket.destroyed) return;
    const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 120);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.socket.write(encodeFrame(0x8, payload));
      this.socket.end();
    } catch {
      /* socket già chiuso */
    }
    const t = setTimeout(() => this.socket.destroy(), CLOSE_GRACE_MS);
    t.unref?.();
    this.socket.once('close', () => clearTimeout(t));
  }

  _onSocketClose() {
    this.closing = true;
    if (this.closedEmitted) return;
    this.closedEmitted = true;
    this.emit('close');
  }

  _onData(chunk) {
    if (this.closing) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    this._parse();
  }

  _countMessage() {
    const t = this.now();
    if (t - this.windowStart >= 1000) {
      this.windowStart = t;
      this.windowCount = 0;
    }
    this.windowCount += 1;
    if (this.windowCount > this.maxMessagesPerSec) {
      this.close(1008, 'rate limit');
      return false;
    }
    return true;
  }

  _parse() {
    while (!this.closing) {
      const buf = this.buf;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const rsv = buf[0] & 0x70;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;

      if (rsv !== 0) return this.close(1002, 'rsv bits');
      if (!masked) return this.close(1002, 'client frames must be masked');
      if ((opcode > 2 && opcode < 8) || opcode > 10) return this.close(1002, 'opcode');
      if (opcode === 2) return this.close(1003, 'binary not supported');

      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayload)) return this.close(1009, 'message too big');
        len = Number(big);
        off = 10;
      }
      const isControl = opcode >= 8;
      if (isControl && (!fin || len > 125)) return this.close(1002, 'bad control frame');
      if (len > this.maxPayload) return this.close(1009, 'message too big');
      if (opcode === 0 && this.fragmentOpcode === 0) return this.close(1002, 'unexpected continuation');
      if ((opcode === 1) && this.fragmentOpcode !== 0) return this.close(1002, 'fragment interleaving');
      if (this.fragmentBytes + len > this.maxPayload && !isControl) return this.close(1009, 'message too big');

      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const payload = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i += 1) payload[i] = buf[off + 4 + i] ^ mask[i & 3];
      this.buf = buf.subarray(off + 4 + len);

      if (!this._countMessage()) return;
      this._onFrame(fin, opcode, payload);
    }
  }

  _onFrame(fin, opcode, payload) {
    switch (opcode) {
      case 0x9: // ping
        if (this.open) this.socket.write(encodeFrame(0xa, payload));
        return;
      case 0xa: // pong
        return;
      case 0x8: {
        let code = 1000;
        if (payload.length === 1) code = 1002;
        else if (payload.length >= 2) {
          const received = payload.readUInt16BE(0);
          code = validCloseCode(received) ? received : 1002;
        }
        this.close(code === 1005 ? 1000 : code, '');
        return;
      }
      default:
        break;
    }
    if (opcode === 1) this.fragmentOpcode = 1;
    this.fragments.push(payload);
    this.fragmentBytes += payload.length;
    if (!fin) return;
    const data = Buffer.concat(this.fragments);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = 0;
    let text;
    try {
      text = utf8Strict.decode(data);
    } catch {
      this.close(1007, 'invalid utf-8');
      return;
    }
    this.emit('message', text);
  }
}

export function rejectUpgrade(socket, status, message) {
  const body = String(message || '');
  const reasons = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found' };
  try {
    socket.end(
      `HTTP/1.1 ${status} ${reasons[status] || 'Error'}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
    );
  } catch {
    socket.destroy();
  }
  const t = setTimeout(() => socket.destroy(), CLOSE_GRACE_MS);
  t.unref?.();
}

/**
 * Esegue l'handshake. L'autorizzazione (Host/Origin) spetta al chiamante.
 * Ritorna la connessione oppure null se la richiesta di upgrade non è valida.
 */
export function handleUpgrade(req, socket, head, { onConnection, maxPayload, maxMessagesPerSec, now } = {}) {
  const key = req.headers['sec-websocket-key'];
  const valid =
    req.method === 'GET' &&
    /(^|,)\s*websocket\s*(,|$)/i.test(String(req.headers.upgrade || '')) &&
    /upgrade/i.test(String(req.headers.connection || '')) &&
    req.headers['sec-websocket-version'] === '13' &&
    typeof key === 'string' &&
    Buffer.from(key, 'base64').length === 16;
  if (!valid) {
    rejectUpgrade(socket, 400, 'Richiesta WebSocket non valida');
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  const conn = new WsConnection(socket, { maxPayload, maxMessagesPerSec, now });
  onConnection?.(conn);
  if (head && head.length) conn._onData(head);
  return conn;
}
