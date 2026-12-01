// Shared chunked SSE and NDJSON streaming parsers with multi-byte UTF-8 and CRLF boundary safety.

export interface SseMessage {
  event: string;
  data: string;
}

export interface StreamParseOptions {
  signal?: AbortSignal;
  onRawChunk?: (text: string) => void;
}

function createAbortError(): Error {
  const err = new Error('Stream aborted.');
  err.name = 'AbortError';
  return err;
}

function stripSingleLeadingSpace(value: string): string {
  return value.startsWith(' ') ? value.slice(1) : value;
}

/**
 * Splits a text buffer into complete lines while handling \r\n, \n, and \r,
 * and holding back a trailing bare \r across chunks so split CRLF sequences
 * never produce spurious blank lines.
 */
function drainLines(buffer: string, flush: boolean): { lines: string[]; rest: string } {
  const lines: string[] = [];
  let start = 0;
  let i = 0;
  const len = buffer.length;

  while (i < len) {
    const ch = buffer[i];
    if (ch === '\n') {
      lines.push(buffer.slice(start, i));
      i += 1;
      start = i;
    } else if (ch === '\r') {
      if (i + 1 < len) {
        lines.push(buffer.slice(start, i));
        i += buffer[i + 1] === '\n' ? 2 : 1;
        start = i;
      } else if (flush) {
        lines.push(buffer.slice(start, i));
        i += 1;
        start = i;
      } else {
        // Hold trailing '\r' until the next chunk arrives so a split '\r\n' stays a single newline.
        break;
      }
    } else {
      i += 1;
    }
  }

  const rest = buffer.slice(start);
  if (flush && rest.length > 0) {
    lines.push(rest);
    return { lines, rest: '' };
  }
  return { lines, rest };
}

async function* iterateDecodedChunks(stream: ReadableStream<Uint8Array>, options: StreamParseOptions = {}): AsyncGenerator<string> {
  const { signal, onRawChunk } = options;
  if (signal?.aborted) {
    throw createAbortError();
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');

  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        throw createAbortError();
      }
      const { value, done } = await reader.read();
      if (signal?.aborted) {
        throw createAbortError();
      }
      if (done) {
        break;
      }
      if (value && value.byteLength > 0) {
        const text = decoder.decode(value, { stream: true });
        if (text.length > 0) {
          onRawChunk?.(text);
          yield text;
        }
      }
    }

    if (signal?.aborted) {
      throw createAbortError();
    }

    const tail = decoder.decode();
    if (tail.length > 0) {
      onRawChunk?.(tail);
      yield tail;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be released or errored.
    }
  }
}

export async function* iterateSseEvents(stream: ReadableStream<Uint8Array>, options: StreamParseOptions = {}): AsyncGenerator<SseMessage> {
  let buffer = '';
  let currentEvent = '';
  let dataLines: string[] = [];

  const processLine = (line: string): SseMessage | null => {
    if (line === '') {
      if (dataLines.length === 0) {
        currentEvent = '';
        return null;
      }
      const message: SseMessage = {
        event: currentEvent || 'message',
        data: dataLines.join('\n')
      };
      currentEvent = '';
      dataLines = [];
      return message;
    }

    // Comment / keepalive line (e.g., ": OPENROUTER PROCESSING").
    if (line.startsWith(':')) {
      return null;
    }

    const colonIndex = line.indexOf(':');
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    const value = colonIndex === -1 ? '' : stripSingleLeadingSpace(line.slice(colonIndex + 1));

    if (field === 'event') {
      currentEvent = value.trim();
    } else if (field === 'data') {
      dataLines.push(value);
    }
    return null;
  };

  for await (const text of iterateDecodedChunks(stream, options)) {
    buffer += text;
    const { lines, rest } = drainLines(buffer, false);
    buffer = rest;
    for (const line of lines) {
      const msg = processLine(line);
      if (msg !== null) {
        if (options.signal?.aborted) {
          throw createAbortError();
        }
        yield msg;
      }
    }
  }

  if (options.signal?.aborted) {
    throw createAbortError();
  }

  // Flush any trailing non-newline-terminated line and pending event on EOF.
  if (buffer.length > 0) {
    const { lines } = drainLines(buffer, true);
    for (const line of lines) {
      const msg = processLine(line);
      if (msg !== null) {
        if (options.signal?.aborted) {
          throw createAbortError();
        }
        yield msg;
      }
    }
  }

  if (dataLines.length > 0) {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    yield {
      event: currentEvent || 'message',
      data: dataLines.join('\n')
    };
  }
}

export async function* iterateNdjsonLines(stream: ReadableStream<Uint8Array>, options: StreamParseOptions = {}): AsyncGenerator<string> {
  let buffer = '';

  for await (const text of iterateDecodedChunks(stream, options)) {
    buffer += text;
    const { lines, rest } = drainLines(buffer, false);
    buffer = rest;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        if (options.signal?.aborted) {
          throw createAbortError();
        }
        yield trimmed;
      }
    }
  }

  if (options.signal?.aborted) {
    throw createAbortError();
  }

  if (buffer.length > 0) {
    const { lines } = drainLines(buffer, true);
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        if (options.signal?.aborted) {
          throw createAbortError();
        }
        yield trimmed;
      }
    }
  }
}
