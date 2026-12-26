// Voice bench: every page of the bench, served from this machine. `respond` answers a request without a network, for
// tests; `startSite` puts it behind a local port, for a browser or a phone on the same network. No page loads anything
// from outside.
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { forum } from './forum/handler';
import { respondHackerNews } from './hn/handler';

export interface SiteResponse {
  readonly status: number;
  readonly type: string;
  readonly body: string;
}
/** Answers a request, or returns undefined to let the next one try. */
export type Handler = (url: URL) => SiteResponse | undefined;

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};
const ROOT = import.meta.dirname;

export const json = (value: unknown): SiteResponse => ({ status: 200, type: TYPES['.json'] ?? '', body: JSON.stringify(value) });
export const html = (body: string): SiteResponse => ({ status: 200, type: TYPES['.html'] ?? '', body });

const files: Handler = url => {
  const path = normalize(decodeURIComponent(url.pathname)).replace(/\/$/, '/index.html');
  const type = TYPES[extname(path)];
  const file = join(ROOT, path);
  return type && file.startsWith(`${ROOT}/`) && existsSync(file) ? { status: 200, type, body: readFileSync(file, 'utf8') } : undefined;
};

/** Pages made by code, before the files. Each site registers its own. */
const HANDLERS: Handler[] = [respondHackerNews, forum];

export function respond(url: URL): SiteResponse {
  for (const handler of [...HANDLERS, files]) {
    const response = handler(url);
    if (response) {
      return response;
    }
  }
  return { status: 404, type: 'text/plain; charset=utf-8', body: 'not found' };
}

export interface Site {
  readonly origin: string;
  close(): Promise<void>;
}

export async function startSite(port = 0): Promise<Site> {
  const server = createServer((request, response) => {
    const { status, type, body } = respond(new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`));
    response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    response.end(body);
  });
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}
