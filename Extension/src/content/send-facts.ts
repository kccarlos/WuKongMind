// What a send or delete button on the page would do, read from the page itself and never from the model's words: the site,
// who receives it (or what is deleted) and the whole text. The app shows these to the user before the act and reads them
// again in the same turn as the click (ActionGuard), so a page that changes in between gets no click.
// Every fact the page does not show plainly is "not found": the user is then told so, never given a guess.

import {
  collapseSpaces,
  composedParent,
  extractVisibleText,
  fieldText,
  formControls,
  hasHiddenAncestorOrSelf,
  isEditableHost,
  isSensitiveField,
  isTextField
} from './page-bridge-core';

export interface SendFacts {
  /** The page's host, with a port that is not the scheme's own. */
  host: string;
  /** Who receives it, or the thing deleted; null when the page does not say. */
  target: string | null;
  /** All the words that go out, or the text of the thing deleted, never cut; null when it cannot be read whole. */
  text: string | null;
}

const DELETE = /\b(delete|remove|trash|discard|erase|unsend)\b|删除|刪除|移除|撤回/i;
// The words on a button that sends what was written, in the languages the app speaks.
const SEND = /\b(send|post|reply|publish|comment|tweet)\b|发送|發送|傳送|送出|发布|發布|發佈|发表|發表|回复|回覆|留言/i;
// The same words on a field, and what a message box is called: "Message Ada", "Add a comment".
const MESSAGE_BOX =
  /\b(messages?|msg|repl(?:y|ies)|comments?|chat|dm|tweet|send|publish|post(?!\s*(?:code|al|box|office)))\b|消息|訊息|讯息|私信|私訊|聊天|回复|回覆|留言|评论|評論|发送|發送|傳送|送出|发信|發信|发表|發表|发布|發布|發佈/i;
const HOLDS_BACK = /\b(cancel|close|keep|back|preview|draft)\b|取消|关闭|關閉|返回|保留|预览|預覽|草稿/i;
const SEARCH = /\bsearch\b|搜索|搜寻|搜尋|查找/i;
const DIALOG = 'dialog, [role=dialog], [role=alertdialog]';
const ITEM = 'li, tr, article, [role=listitem], [role=row], [role=article], [role=option], [role=treeitem]';
const HEADING = 'h1, h2, h3, h4, h5, h6, [role=heading]';
const RECIPIENT =
  /^(to|cc|bcc|recipients?|receivers?|send to|收件人|收件者|抄送|密送|副本|密件副本|发送给|傳送給)\b[\s:：*]*$|^(收件人|收件者|抄送|密送|副本|密件副本|发送给|傳送給)[\s:：*]*$/i;
const RECIPIENT_NAME = /^(to|cc|bcc|recipients?|receivers?)$/i;
// "Message Ada", "Reply to @ada", but not "Reply to this post", which names nobody.
const ADDRESSED =
  /^(?:(?:send (?:a )?(?:direct )?message to|message|dm|write to|reply(?:ing)? to|send to|email)\s+|(?:回复|回覆|发消息给|傳訊息給|發訊息給|发送给|傳送給)\s*[:：]?\s*)(.+?)[.…\s]*$/i;
const NOBODY =
  /^(this|the|that|these|a|an|your|my|us|all|post|topic|thread|comment|discussion|conversation|message|text|here|此|该|該|这|這|本|主题|主題|帖子|贴子|文章|评论|評論|留言)(?![\p{L}\p{N}])|^(此|该|該|这|這|本|主题|主題|帖子|评论|評論)/iu;

const clean = (text: string | null | undefined): string => collapseSpaces(text ?? '');
const shownText = (el: Element): string => clean(extractVisibleText(el, el.ownerDocument.defaultView));

function closest(el: Element, selector: string): Element | null {
  for (let node: Node | null = el; node; node = composedParent(node)) {
    if (node.nodeType === 1 && (node as Element).matches(selector)) return node as Element;
  }
  return null;
}

// Every element in `scope` in page order, open shadow roots included. An editor counts as one element.
function* elementsIn(scope: Element): Generator<Element> {
  for (const child of [...(scope.shadowRoot?.children ?? []), ...scope.children]) {
    yield child;
    if (!isEditableHost(child)) yield* elementsIn(child);
  }
}

const isComposer = (el: Element): boolean => isTextField(el) || isEditableHost(el);

function controlLabels(el: Element): string[] {
  const root = el.getRootNode() as Document | ShadowRoot;
  const ids = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
  return [
    ...Array.from((el as HTMLInputElement).labels ?? [], label => label.textContent),
    ...ids.map(id => root.getElementById?.(id)?.textContent),
    el.getAttribute('aria-label'),
    el.getAttribute('placeholder'),
    el.getAttribute('data-placeholder'),
    el.getAttribute('title')
  ]
    .map(clean)
    .filter(Boolean);
}

const isRecipient = (el: Element): boolean =>
  isComposer(el) && (controlLabels(el).some(label => RECIPIENT.test(label)) || RECIPIENT_NAME.test(el.getAttribute('name') ?? ''));

// The recipient field's row: the widest box around it with no other field in it. Recipients already chosen stand there
// as chips. The row's own caption is not part of the answer.
function recipientsOf(field: Element, scope: Element, fields: readonly Element[]): string {
  let row = field;
  // Around a field linked from outside the form stands the rest of the page: only what it holds counts.
  const linked = field.getRootNode() === scope.getRootNode() && !scope.contains(field);
  for (let up = linked ? null : composedParent(row); up && up !== scope && up.nodeType === 1; up = composedParent(up)) {
    if (fields.some(other => other !== field && (up as Element).contains(other))) break;
    row = up as Element;
  }
  const typed = isTextField(field) ? field.value : '';
  const around = row === field && isTextField(field) ? '' : shownText(row);
  const labels = controlLabels(field);
  const caption = labels.find(label => around.toLowerCase().startsWith(label.toLowerCase())) ?? '';
  return clean(`${around.slice(caption.length).replace(/^[\s:：*]+/, '')} ${typed}`);
}

// What a field or choice would send, in words; '' when it holds nothing.
function wordsOf(el: Element): string {
  if (isTextField(el)) return el.value;
  // biome-ignore lint/performance/useDomNodeTextContent: the user sees line breaks, which textContent drops
  if (isEditableHost(el)) return (el as HTMLElement).innerText ?? el.textContent ?? '';
  const named = (value: string): string => [controlLabels(el)[0], value].filter(Boolean).join(': ');
  if (el.tagName === 'SELECT') {
    return Array.from((el as HTMLSelectElement).selectedOptions, option => clean(option.textContent))
      .filter(Boolean)
      .map(named)
      .join('\n');
  }
  if (el.tagName !== 'INPUT') return '';
  const input = el as HTMLInputElement;
  if (input.type === 'file') return Array.from(input.files ?? [], file => file.name).join('\n');
  return /^(checkbox|radio)$/.test(input.type) && input.checked ? (controlLabels(el)[0] ?? input.value) : '';
}

function addressee(text: string): string | undefined {
  const name = clean(ADDRESSED.exec(text)?.[1]);
  return name && !NOBODY.test(name) ? name : undefined;
}

interface Fields {
  /** Every element the user can see in the composer. */
  shown: Element[];
  fields: Element[];
  recipients: Element[];
  /** What goes out beside the recipients. */
  others: Element[];
  /** A frame or a closed shadow root may hold more than can be read. */
  unread: boolean;
}

function fieldsOf(scope: Element): Fields {
  const win = scope.ownerDocument.defaultView;
  // A form also sends the fields linked to it by form="id", wherever they stand.
  const linked = scope.tagName === 'FORM' ? formControls(scope as HTMLFormElement).filter(field => !scope.contains(field)) : [];
  const shown = [...elementsIn(scope), ...linked].filter(node => !hasHiddenAncestorOrSelf(node, win));
  const fields = shown.filter(node => /^(INPUT|SELECT|TEXTAREA)$/.test(node.tagName) || isEditableHost(node));
  const recipients = fields.filter(isRecipient);
  const findRoot = globalThis.chrome?.dom?.openOrClosedShadowRoot as ((e: Element) => ShadowRoot | null) | undefined;
  return {
    shown,
    fields,
    recipients,
    others: fields.filter(field => !recipients.includes(field)),
    unread: shown.some(node => /^(IFRAME|FRAME|OBJECT|EMBED)$/.test(node.tagName) || (!node.shadowRoot && findRoot?.(node)))
  };
}

function sendFacts(el: Element, scope: Element | null): Pick<SendFacts, 'target' | 'text'> {
  if (!scope) return { target: null, text: null };
  const { fields, recipients, others, unread } = fieldsOf(scope);
  const text = others
    .map(wordsOf)
    .filter(words => words.trim())
    .join('\n');
  const named = recipients
    .map(field => recipientsOf(field, scope, fields))
    .filter(Boolean)
    .join(', ');
  const heading = scope.querySelector(HEADING);
  const addressed = new Set(
    [...controlLabels(el), shownText(el), ...others.filter(isComposer).flatMap(controlLabels), heading ? shownText(heading) : '']
      .map(addressee)
      .filter(name => name !== undefined)
  );
  // Two names that differ are no answer.
  const target = named || (recipients.length === 0 && addressed.size === 1 ? ([...addressed][0] ?? '') : '');
  return { target: target || null, text: unread || fields.some(isSensitiveField) || !text ? null : text };
}

function deleteFacts(scope: Element | null): Pick<SendFacts, 'target' | 'text'> {
  if (!scope) return { target: null, text: null };
  const heading = scope.querySelector(HEADING) ?? scope.querySelector('a[href], strong, b, th');
  const name = (heading ? shownText(heading) : '') || clean(scope.getAttribute('aria-label'));
  // "Delete “Trip notes”?" names the thing in quotes.
  const quoted = DELETE.test(name) ? /[“"「『](.+)[”"」』]/.exec(name)?.[1] : undefined;
  return { target: quoted || name || null, text: shownText(scope) || null };
}

// The composer the button belongs to: its form or dialog, else the nearest box around it that holds a filled field.
function sendScope(el: Element): Element | null {
  const around = closest(el, `form, ${DIALOG}`);
  // The button may stand outside its form, or in another one: form="id" says which it sends.
  const { form } = el as HTMLButtonElement;
  if (form && (!around || around.tagName === 'FORM')) return form;
  if (around) return around;
  const doc = el.ownerDocument;
  for (let up = composedParent(el); up && up !== doc.body && up !== doc.documentElement; up = composedParent(up)) {
    if (up.nodeType === 1 && [...elementsIn(up as Element)].some(node => isComposer(node) && wordsOf(node).trim())) return up as Element;
  }
  return null;
}

const wordsOn = (el: Element): string =>
  [shownText(el), ...controlLabels(el), fieldText(el), (el as HTMLInputElement).value ?? ''].join(' ');

function deletes(el: Element): boolean {
  const words = wordsOn(el);
  if (DELETE.test(words)) return true;
  const heading = closest(el, DIALOG)?.querySelector(HEADING);
  return heading ? DELETE.test(shownText(heading)) && !HOLDS_BACK.test(words) : false;
}

const isSearchBox = (field: Element): boolean =>
  closest(field, '[role=search], [role=searchbox], [type=search], [enterkeyhint=search], [name=q]') !== null
  || controlLabels(field).some(label => SEARCH.test(label));
const isSearch = (field: Element): boolean => isSearchBox(field) || closest(field, '[role=combobox]') !== null;

const isLongField = (el: Element): boolean => el.tagName === 'TEXTAREA' || isEditableHost(el);

const BUTTON = 'button, [role=button], input[type=submit], input[type=image], input[type=button]';
const buttonsIn = (box: Element): Element[] => [...elementsIn(box)].filter(node => node.matches(BUTTON));
const isSubmit = (el: Element): boolean => /^(submit|image)$/.test((el as HTMLButtonElement).type);
const captionOf = (el: Element): string => clean([el.textContent, ...controlLabels(el), (el as HTMLInputElement).value ?? ''].join(' '));

// Hidden ones count: many a chat shows its send button only once something is typed.
const isSendButton = (button: Element): boolean => {
  const words = `${captionOf(button)} ${wordsOn(button)}`;
  return SEND.test(words) && !SEARCH.test(captionOf(button)) && (isSubmit(button) || !HOLDS_BACK.test(words));
};

// "Message Ada" by any of its names. "Search messages" is a search; a message box with a second name "search" is not.
const isMessageBox = (field: Element): boolean =>
  [...controlLabels(field), field.getAttribute('name') ?? '', field.id]
    .map(name => name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' '))
    .some(name => MESSAGE_BOX.test(name) && !SEARCH.test(name));

// Whether a send button belongs to the field: one of its form's, else one in the boxes around it. A search box looks
// only at the nearest buttons: a page of posts has a "Reply" everywhere.
function hasSendButton(field: Element, form: HTMLFormElement | null, search: boolean): boolean {
  if (form && !search) return [...formControls(form).filter(node => node.matches(BUTTON)), ...buttonsIn(form)].some(isSendButton);
  const { body } = field.ownerDocument;
  let levels = search ? 3 : 6;
  for (let up = composedParent(field); up && levels > 0; up = composedParent(up)) {
    if (up.nodeType !== 1) continue;
    const box = up as Element;
    const own = [...elementsIn(box)].every(node => node === field || !isComposer(node));
    if (box !== field.parentElement && (box === body || box.tagName === 'HTML' || !own)) return false;
    const buttons = buttonsIn(box);
    if (buttons.some(isSendButton)) return true;
    if ((search && buttons.length > 0) || box.matches(`form, article, section, main, aside, header, nav, footer, ${DIALOG}`)) return false;
    levels -= 1;
  }
  return false;
}

/**
 * What Enter in a text field may do. 'send': it is a message box, or a send button belongs to it. 'asks': the page's own
 * code decides, with no form and no button's words to say what; no "Allow for this task" covers that. Undefined: a
 * search, or a form whose button says what it does.
 */
export function enterActOf(el: Element): 'send' | 'asks' | undefined {
  // The Agent may point at a paragraph inside an editor.
  const field = isTextField(el)
    ? el
    : (closest(el, '[contenteditable]:not([contenteditable=false]), [role=textbox], [role=searchbox]')
      ?? ((el as HTMLElement).isContentEditable ? el : null));
  if (!field) return undefined;
  const form = ((field as HTMLInputElement).form ?? closest(field, 'form')) as HTMLFormElement | null;
  const search = isSearchBox(field);
  if (isMessageBox(field) || hasSendButton(field, form, search)) return 'send';
  if (search) return undefined;
  if (field.tagName !== 'INPUT') return 'send';
  const says = form && formControls(form).some(node => node.matches(BUTTON) && isSubmit(node) && /\p{L}/u.test(captionOf(node)));
  return says ? undefined : 'asks';
}

/** Whether pressing `el`, or Enter in it, would send what was written or delete something: the app then asks each time. */
export function sendActOf(el: Element, enter = false): 'send' | 'delete' | undefined {
  if (enter) return enterActOf(el) === 'send' ? 'send' : undefined;
  const link = closest(el, 'a[href]') as HTMLAnchorElement | null;
  const opens = link !== null && /^https?:/.test(link.href) && !link.getAttribute('href')?.startsWith('#');
  // A folder named "Trash" is a place to go to.
  if (deletes(el) && !(opens && /^trash$/i.test(shownText(el)))) return 'delete';
  const words = wordsOn(el);
  const scope = opens || HOLDS_BACK.test(words) ? null : sendScope(el);
  if (!scope) return undefined;
  const { others, unread } = fieldsOf(scope);
  const written = others.filter(field => isComposer(field) && !isSearch(field) && wordsOf(field).trim());
  const files = others.some(field => (field as HTMLInputElement).type === 'file' && wordsOf(field));
  if (SEND.test(words)) return written.length > 0 || files || unread ? 'send' : undefined;
  const submits = (el as HTMLButtonElement).form && isSubmit(el);
  return submits && written.some(isLongField) ? 'send' : undefined;
}

/** Reads the facts for the button `el`. Changes nothing on the page. */
export function sendFactsOf(el: Element): SendFacts {
  const { host } = el.ownerDocument.location;
  return { host, ...(deletes(el) ? deleteFacts(closest(el, DIALOG) ?? closest(el, ITEM)) : sendFacts(el, sendScope(el))) };
}

export const sameFacts = (a: SendFacts, b: SendFacts): boolean => a.host === b.host && a.target === b.target && a.text === b.text;
