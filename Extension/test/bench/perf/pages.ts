// Perf bench (test-only): what runs inside the bench's web pages.

/** Long block: a heartbeat gap of at least this many milliseconds (the long-task threshold). */
export const LONG_BLOCK_MS = 50;

export interface HeartbeatStats {
  readonly ticks: number;
  readonly longBlocks: number;
  /** Sum of the long gaps, in ms. */
  readonly blockedMs: number;
  readonly maxGapMs: number;
}

export interface HeartbeatControl {
  rearm(): void;
  read(): HeartbeatStats;
  stop(): void;
}

/**
 * A main-thread heartbeat: a MessageChannel that posts to itself, one hop per beat, so the next beat is queued as soon
 * as the last one ran. A gap between beats is time the thread spent on something else. Extension content scripts run
 * on the page's thread, so their long tasks show up as gaps even though the page's longtask observer does not report
 * them, and work that yields every 20 ms never shows a gap of 50 ms.
 *
 * (The first version paced beats with setTimeout(0) between two hops: one recorded gap then spanned two yielded slices,
 * so code yielding every ~20 ms read as ≥ 50 ms blocks.)
 *
 * Self-contained, so it can be serialized into the init script; installs `__wkHeartbeat` on `host` once.
 */
export function installHeartbeat(host: { __wkHeartbeat?: HeartbeatControl }, longMs: number): void {
  if (host.__wkHeartbeat) return;
  const channel = new MessageChannel();
  const empty = (): HeartbeatStats => ({ ticks: 0, longBlocks: 0, blockedMs: 0, maxGapMs: 0 });
  let last = performance.now();
  let stats = empty();
  let running = true;
  channel.port1.onmessage = () => {
    if (!running) return;
    const now = performance.now();
    const gap = now - last;
    last = now;
    stats = {
      ticks: stats.ticks + 1,
      longBlocks: stats.longBlocks + (gap >= longMs ? 1 : 0),
      blockedMs: stats.blockedMs + (gap >= longMs ? gap : 0),
      maxGapMs: Math.max(stats.maxGapMs, gap)
    };
    channel.port2.postMessage(0);
  };
  channel.port2.postMessage(0);
  Object.defineProperty(host, '__wkHeartbeat', {
    value: {
      rearm() {
        last = performance.now();
        stats = empty();
      },
      read() {
        // The gap still open counts too, so a block that has not ended yet is not missed.
        const open = performance.now() - last;
        return {
          ticks: stats.ticks,
          longBlocks: stats.longBlocks + (open >= longMs ? 1 : 0),
          blockedMs: stats.blockedMs + (open >= longMs ? open : 0),
          maxGapMs: Math.max(stats.maxGapMs, open)
        };
      },
      stop() {
        running = false;
        channel.port1.close();
        channel.port2.close();
      }
    } satisfies HeartbeatControl
  });
}

/**
 * Init script for http(s) pages: installs the heartbeat at document start. `__wkHeartbeat.rearm()` starts a new
 * window; the bench reads only the front tab.
 */
export const HEARTBEAT_INIT_SCRIPT = `(() => {
  if (!/^https?:$/.test(location.protocol)) return;
  (${installHeartbeat.toString()})(window, ${LONG_BLOCK_MS});
})();`;

/**
 * A heavy but ordinary page, served by the bench at /bench/heavy on the mock web server's origin: a long table of
 * links, buttons and inputs (what read_page walks), plus a burst of fetch calls to /bench/data after load (what the
 * developer-mode network hook wraps); `window.__benchFetchBurst(n)` runs another burst. Deterministic: no randomness.
 */
export function heavyPageHtml(rows = 2500, fetches = 40): string {
  const body: string[] = [];
  for (let i = 0; i < rows; i += 1) {
    body.push(
      `<tr><td><a href="/article?row=${i}">Row ${i} article</a></td><td>Item ${i} has a description that is long enough to be read as text by the agent.</td><td><button type="button" data-row="${i}">Open ${i}</button></td><td><label>Note ${i} <input name="note-${i}" value=""></label></td></tr>`
    );
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Heavy bench page</title></head><body>
<h1>Heavy bench page</h1>
<p>A long table for the perf bench.</p>
<table><thead><tr><th>Link</th><th>Text</th><th>Action</th><th>Input</th></tr></thead><tbody>${body.join('')}</tbody></table>
<script>
window.__benchFetchBurst = n => Promise.all(Array.from({ length: n }, (_, i) => fetch('/bench/data?n=' + i).then(r => r.json()).catch(() => null)));
window.addEventListener('load', () => { window.__benchFetchBurst(${fetches}); });
</script>
</body></html>`;
}

/**
 * JSON served at /bench/data: about 60 KB (under the network hook's 64 KB clone limit) of entries with URLs and query
 * strings, the kind of text the hook redacts before logging.
 */
export function benchDataJson(entries = 300): string {
  const items = Array.from({ length: entries }, (_, i) => ({
    id: i,
    url: `https://shop.example.test/items/${i}?ref=bench&session=s${i}&page=${i % 7}`,
    title: `Bench item ${i}`,
    note: `Entry ${i} links to https://cdn.example.test/img/${i}.png?w=320&h=200 and has a short note.`
  }));
  return JSON.stringify({ ok: true, items });
}
