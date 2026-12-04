// Skeleton placeholder: three static hairline lines, hidden from assistive tech. The region it fills carries aria-busy.
// Layer: shared (ZERO chrome.* calls; DOM only when called).

export function createSkeleton(doc: Document, tag: 'div' | 'li' = 'div'): HTMLElement {
  const skeleton = doc.createElement(tag);
  skeleton.className = 'wk-skeleton';
  skeleton.dataset.testid = 'skeleton';
  skeleton.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 3; i += 1) {
    const line = doc.createElement('span');
    line.className = 'wk-skeleton-line';
    skeleton.appendChild(line);
  }
  return skeleton;
}
