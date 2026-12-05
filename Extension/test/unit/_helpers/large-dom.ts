/**
 * Builds a deterministic synthetic page of roughly `count` elements under `root`: headings, links, text, form controls
 * (including sensitive and split-code fields), tables, hidden subtrees, closed details, scroll boxes and shadow roots.
 * Self-contained (no imports or outer references) so Playwright can run it in a page with page.evaluate.
 */
export function buildLargeDom(root: HTMLElement, count: number): number {
  const doc = root.ownerDocument;
  let made = 0;
  const el = (tag: string, attrs: Record<string, string> = {}, text?: string): HTMLElement => {
    const node = doc.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) {
      node.setAttribute(name, value);
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    made += 1;
    return node;
  };
  let i = 0;
  while (made < count) {
    const section = el(i % 4 === 0 ? 'section' : i % 4 === 1 ? 'article' : 'div', i % 7 === 0 ? { 'aria-label': `Region ${i}` } : {});
    if (i % 5 === 0) {
      section.setAttribute('role', 'region');
    }
    section.append(el(`h${(i % 6) + 1}`, { id: `h-${i}` }, `Heading ${i} [with] <marks> "quoted"`));
    const p = el('p', { class: `para css-${i}x` }, `Paragraph ${i} text `);
    p.append(el('a', { href: `/item/${i}?ref=${i % 13}` }, `Link ${i}`), doc.createTextNode(` tail ${i}`));
    section.append(p);
    const form = el('form', { id: `f-${i}` });
    const label = el('label', { for: `in-${i}` }, `Field ${i}`);
    const kind = i % 6;
    const input =
      kind === 0
        ? el('input', { id: `in-${i}`, type: 'password', value: `pw-secret-${i}` })
        : kind === 1
          ? el('input', { id: `in-${i}`, type: 'text', name: 'otp', inputmode: 'numeric', maxlength: '6', value: '123456' })
          : kind === 2
            ? el('textarea', { id: `in-${i}`, placeholder: `Notes ${i}` }, `note ${i}`)
            : kind === 3
              ? el('select', { id: `in-${i}`, name: `s${i}` })
              : el('input', { id: `in-${i}`, type: kind === 4 ? 'email' : 'search', value: `v${i}@example.com` });
    if (kind === 3) {
      for (let o = 0; o < 4; o += 1) {
        input.append(el('option', { value: `o${o}` }, `Option ${o}`));
      }
    }
    form.append(label, input, el('button', { type: 'submit' }, `Send ${i}`));
    section.append(form);
    const list = el('ul');
    for (let j = 0; j < 4; j += 1) {
      const li = el('li', j === 2 ? { role: 'button', tabindex: '0' } : {}, `Item ${i}.${j}`);
      list.append(li);
    }
    section.append(list);
    if (i % 3 === 0) {
      const table = el('table');
      const row = el('tr');
      row.append(el('td', {}, `Cell ${i}a`), el('th', {}, `Cell ${i}b`));
      table.append(row);
      section.append(table);
    }
    if (i % 8 === 0) {
      const hidden = el('div', { hidden: '' });
      hidden.append(el('button', {}, `Hidden ${i}`));
      section.append(hidden);
      const details = el('details');
      details.append(el('summary', {}, `More ${i}`), el('a', { href: `/secret-${i}` }, `Inside closed ${i}`));
      section.append(details);
      section.append(el('div', { style: 'display:none' }, `Display none ${i}`));
    }
    if (i % 10 === 0) {
      const box = el('div', { style: 'overflow:auto;height:40px', id: `scroll-${i}` });
      box.append(el('p', {}, `Scrolling ${i}`));
      section.append(box);
    }
    if (i % 12 === 0) {
      const host = el('div', { class: 'host' });
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.append(doc.createTextNode(`Shadow text ${i}`));
      const inner = el('button', { 'aria-label': `Shadow button ${i}` });
      shadow.append(inner);
      section.append(host);
    }
    section.append(
      el('script', {}, `window.__x${i} = 1;`),
      el('img', { src: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', alt: `Picture ${i}` })
    );
    root.append(section);
    i += 1;
  }
  return made;
}
