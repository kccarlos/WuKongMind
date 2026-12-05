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

/**
 * Init script for http(s) pages: a main-thread heartbeat. Each beat is a MessageChannel task, paced by setTimeout(0) so
 * the page is not busy-looping. A gap between beats is time the main thread spent on something else; extension
 * content scripts run on the same thread, so their long tasks show up as gaps even though the page's longtask
 * observer does not report them. It starts at document start; `__wkHeartbeat.rearm()` starts a new window (call it
 * after bringing a tab to the front: background tabs throttle timers to once a second).
 */
export const HEARTBEAT_INIT_SCRIPT = `(() => {
  if (!/^https?:$/.test(location.protocol) || window.__wkHeartbeat) return;
  const LONG = ${LONG_BLOCK_MS};
  const channel = new MessageChannel();
  let last = performance.now();
  let stats = { ticks: 0, longBlocks: 0, blockedMs: 0, maxGapMs: 0 };
  channel.port1.onmessage = () => {
    const now = performance.now();
    const gap = now - last;
    last = now;
    stats.ticks += 1;
    if (gap > stats.maxGapMs) stats.maxGapMs = gap;
    if (gap >= LONG) { stats.longBlocks += 1; stats.blockedMs += gap; }
    setTimeout(() => channel.port2.postMessage(0), 0);
  };
  channel.port2.postMessage(0);
  Object.defineProperty(window, '__wkHeartbeat', {
    value: {
      rearm() { last = performance.now(); stats = { ticks: 0, longBlocks: 0, blockedMs: 0, maxGapMs: 0 }; },
      read() {
        // The gap still open counts too, so a block that has not ended yet is not missed.
        const open = performance.now() - last;
        const s = { ...stats };
        if (open > s.maxGapMs) s.maxGapMs = open;
        if (open >= LONG) { s.longBlocks += 1; s.blockedMs += open; }
        return s;
      }
    }
  });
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
