// Long conversations: the transcript re-renders on every run update, so finished turns keep their DOM node (and their
// parsed markdown) while nothing they show has changed, and the list is patched in place instead of rebuilt. Nodes that
// stay never leave the document, so their entry animation, focus and text selection survive a re-render.

interface Entry {
  readonly key: string;
  readonly el: HTMLElement;
}

export class TurnNodes {
  private kept = new Map<string, Entry>();
  private next = new Map<string, Entry>();

  /** The node built for turn `id` last render, if it was built with the same `key`. */
  reuse(id: string, key: string | null): HTMLElement | undefined {
    const hit = key === null ? undefined : this.kept.get(id);
    if (hit?.key !== key) return undefined;
    this.next.set(id, hit);
    return hit.el;
  }

  /** Remembers `el` for turn `id` until a render asks with another key. A null key (a live run) is never kept. */
  keep<T extends HTMLElement>(id: string, key: string | null, el: T): T {
    if (key !== null) this.next.set(id, { key, el });
    return el;
  }

  get(id: string, key: string | null, build: () => HTMLElement): HTMLElement {
    return this.reuse(id, key) ?? this.keep(id, key, build());
  }

  /** Forgets every node, so the next render builds all turns again (e.g. in a new language). */
  clear(): void {
    this.kept.clear();
    this.next.clear();
  }

  /** Ends a render: turns it did not ask for are forgotten. */
  commit(): void {
    this.kept = this.next;
    this.next = new Map();
  }
}

/** Makes `parent`'s children exactly `nodes`, in order, inserting or moving only what changed. */
export function reconcileChildren(parent: Element, nodes: readonly Element[]): void {
  const wanted = new Set(nodes);
  for (const child of [...parent.children]) {
    if (!wanted.has(child)) child.remove();
  }
  let cursor = parent.firstElementChild;
  for (const node of nodes) {
    if (node === cursor) {
      cursor = cursor.nextElementSibling;
    } else {
      parent.insertBefore(node, cursor);
    }
  }
}
