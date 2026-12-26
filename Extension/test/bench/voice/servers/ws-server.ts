// Voice bench: the server side of a WebSocket (RFC 6455), as much of it as a local endpoint needs. Node has a WebSocket
// client but no server, and the bench adds no package for it.
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
/** How long the other side gets to answer a close before the socket is simply dropped. */
const CLOSE_WAIT_MS = 1_000;
export const OPCODE = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa } as const;

export interface SocketEvents {
  /** A whole message, text or binary, as text. */
  onMessage(text: string): void;
  /** Once, when the connection is over. 1006 when it broke without a close message. */
  onClose(code: number, reason: string): void;
}

export interface ServerSocket {
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

export function encodeFrame(opcode: number, payload: Uint8Array, fin = true): Buffer {
  const long = payload.length > 0xffff;
  const header = Buffer.alloc(payload.length < 126 ? 2 : long ? 10 : 4);
  header[0] = (fin ? 0x80 : 0) | opcode;
  if (payload.length < 126) {
    header[1] = payload.length;
  } else if (long) {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  } else {
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  }
  return Buffer.concat([header, payload]);
}

/** A reason may take 123 bytes at most; a longer one is cut between characters. */
function closePayload(code: number, reason: string): Buffer {
  let text = reason;
  while (Buffer.byteLength(text) > 123) {
    text = [...text].slice(0, -1).join('');
  }
  const payload = Buffer.alloc(2 + Buffer.byteLength(text));
  payload.writeUInt16BE(code, 0);
  payload.write(text, 2);
  return payload;
}

interface IncomingFrame {
  readonly fin: boolean;
  readonly opcode: number;
  readonly payload: Buffer;
}

/** Cuts a byte stream into frames. Throws a CloseError when the client breaks the protocol. */
class FrameReader {
  private chunks: Buffer[] = [];
  private size = 0;
  /** Bytes the next frame needs, as far as known. Avoids joining a large message again for every packet. */
  private needed = 2;

  push(chunk: Buffer): IncomingFrame[] {
    this.chunks.push(chunk);
    this.size += chunk.length;
    const frames: IncomingFrame[] = [];
    while (this.size >= this.needed) {
      const bytes = this.chunks.length === 1 && this.chunks[0] ? this.chunks[0] : Buffer.concat(this.chunks);
      const frame = this.read(bytes);
      this.chunks = frame ? [bytes.subarray(this.needed)] : [bytes];
      if (frame) {
        this.size -= this.needed;
        this.needed = 2;
        frames.push(frame);
      }
    }
    return frames;
  }

  /** The first frame, or nothing after raising `needed`. */
  private read(bytes: Buffer): IncomingFrame | undefined {
    const [first = 0, second = 0] = bytes;
    if ((second & 0x80) === 0) {
      throw new CloseError(1002, 'a client has to mask its frames');
    }
    const short = second & 0x7f;
    const lengthBytes = short === 127 ? 8 : short === 126 ? 2 : 0;
    const headerSize = 2 + lengthBytes + 4;
    if (bytes.length < headerSize) {
      this.needed = headerSize;
      return undefined;
    }
    const length = lengthBytes === 8 ? Number(bytes.readBigUInt64BE(2)) : lengthBytes === 2 ? bytes.readUInt16BE(2) : short;
    if (length > MAX_MESSAGE_BYTES) {
      throw new CloseError(1009, 'message too big');
    }
    this.needed = headerSize + length;
    if (bytes.length < this.needed) {
      return undefined;
    }
    const mask = bytes.subarray(headerSize - 4, headerSize);
    const payload = Buffer.from(bytes.subarray(headerSize, this.needed));
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
    }
    return { fin: (first & 0x80) !== 0, opcode: first & 0x0f, payload };
  }
}

class CloseError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message);
  }
}

/** Answers the upgrade request and takes over the socket. Undefined (and a 400) when it is not a WebSocket request. */
export function acceptSocket(request: IncomingMessage, socket: Duplex, head: Buffer, events: SocketEvents): ServerSocket | undefined {
  const key = request.headers['sec-websocket-key'];
  if (!key) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return undefined;
  }
  const accept = createHash('sha1').update(`${key}${MAGIC}`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);

  const reader = new FrameReader();
  let message: Buffer[] = [];
  let messageSize = 0;
  let closeSent = false;
  let over = false;

  const finish = (code: number, reason: string): void => {
    if (!over) {
      over = true;
      events.onClose(code, reason);
    }
  };
  const write = (opcode: number, payload: Uint8Array): void => {
    if (!socket.destroyed && !socket.writableEnded) {
      socket.write(encodeFrame(opcode, payload));
    }
  };
  const close = (code = 1000, reason = ''): void => {
    if (closeSent) {
      return;
    }
    closeSent = true;
    write(OPCODE.close, closePayload(code, reason));
    setTimeout(() => socket.destroy(), CLOSE_WAIT_MS).unref();
  };

  const take = ({ fin, opcode, payload }: IncomingFrame): void => {
    switch (opcode) {
      case OPCODE.ping:
        write(OPCODE.pong, payload);
        return;
      case OPCODE.pong:
        return;
      case OPCODE.close: {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        close(code === 1005 ? 1000 : code);
        socket.end();
        finish(code, payload.subarray(2).toString('utf8'));
        return;
      }
      default:
        message.push(payload);
        messageSize += payload.length;
        if (messageSize > MAX_MESSAGE_BYTES) {
          throw new CloseError(1009, 'message too big');
        }
        if (fin) {
          const text = Buffer.concat(message).toString('utf8');
          message = [];
          messageSize = 0;
          events.onMessage(text);
        }
    }
  };
  const onData = (chunk: Buffer): void => {
    try {
      for (const frame of reader.push(chunk)) {
        if (!over) {
          take(frame);
        }
      }
    } catch (error) {
      if (!(error instanceof CloseError)) {
        throw error;
      }
      close(error.code, error.message);
      finish(error.code, error.message);
    }
  };
  socket.on('data', onData);
  socket.on('error', () => finish(1006, ''));
  // Node's HTTP server keeps its side open when the client has gone without a word.
  socket.on('end', () => socket.end());
  socket.on('close', () => finish(1006, ''));
  if (head.length > 0) {
    onData(head);
  }
  return {
    send: text => {
      if (!closeSent) {
        write(OPCODE.text, Buffer.from(text, 'utf8'));
      }
    },
    close
  };
}
