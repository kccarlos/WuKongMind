import { Window } from 'happy-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '@/shared/locales/i18n';
import type { ConversationRecord } from '@/shared/types/agent';
import type { OutputReportTarget } from '@/shared/types/safety';
import { createAnswerCardElement, paintAnswerKeepButtons } from '@/sidepanel/components/ResultCards';
import { mountHistoryView, unkeptNote } from '@/sidepanel/views/HistoryView';

const target: OutputReportTarget = { feature: 'agent_answer', siteUrl: 'https://example.com', pageTitle: 'Example', model: 'm', text: 'x' };

function makeDoc(): Document {
  const win = new Window();
  win.document.write('<!DOCTYPE html><html><body><div id="root"></div></body></html>');
  return win.document as unknown as Document;
}

const convo = (id: string, kept?: boolean): ConversationRecord => ({
  id,
  host: 'example.com',
  messages: [
    { role: 'user', content: `Question ${id}` },
    { role: 'assistant', content: `Answer ${id}` }
  ],
  createdAt: 1,
  updatedAt: 1,
  ...(kept === undefined ? {} : { kept })
});

beforeEach(() => {
  setLocale('en');
});

describe('Keep on the answer card', () => {
  it('is a toggle button with a plain label, between Read aloud and Report', () => {
    const doc = makeDoc();
    const onToggleKeep = vi.fn();
    const card = createAnswerCardElement(
      {
        answer: 'A',
        developerMode: false,
        reportTarget: target,
        onCopy: async () => true,
        onReadAloud: vi.fn(),
        onReport: vi.fn(),
        kept: false,
        onToggleKeep
      },
      doc
    );
    const labels = Array.from(card.querySelectorAll('.wk-card-actions button')).map(b => b.getAttribute('aria-label'));
    expect(labels).toEqual(['Copy', 'Read aloud', 'Keep conversation', 'Report this answer']);
    const keep = card.querySelector<HTMLButtonElement>('[data-testid="answer-keep"]');
    expect(keep?.title).toBe('Keep conversation');
    expect(keep?.getAttribute('aria-pressed')).toBe('false');
    keep?.click();
    expect(keep?.getAttribute('aria-pressed')).toBe('true');
    expect(keep?.getAttribute('aria-label')).toBe('Keep conversation');
    expect(onToggleKeep).toHaveBeenLastCalledWith(true);
    keep?.click();
    expect(onToggleKeep).toHaveBeenLastCalledWith(false);
  });

  it('shows pressed for a kept conversation and is absent without a handler', () => {
    const doc = makeDoc();
    const kept = createAnswerCardElement(
      { answer: 'A', developerMode: false, reportTarget: target, kept: true, onToggleKeep: vi.fn() },
      doc
    );
    expect(kept.querySelector('[data-testid="answer-keep"]')?.getAttribute('aria-pressed')).toBe('true');
    const none = createAnswerCardElement({ answer: 'A', developerMode: false, reportTarget: target }, doc);
    expect(none.querySelector('[data-testid="answer-keep"]')).toBeNull();
  });
});

describe('Kept conversations in History', () => {
  it('marks kept conversations and offers a Keep toggle named after the conversation', () => {
    const doc = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;
    const onToggleKeepConversation = vi.fn();
    const history = mountHistoryView(root, {
      onClose: vi.fn(),
      onOpenConversation: vi.fn(),
      onDeleteSavedAnswer: vi.fn(),
      onDeleteConversation: vi.fn(),
      onToggleKeepConversation,
      onUnfollowTopic: vi.fn()
    });
    history.open({ savedAnswers: [], conversations: [convo('a', true), convo('b')], watched: [] }, 'conversations');

    const kept = root.querySelector<HTMLElement>('[data-conversation-id="a"]');
    const plain = root.querySelector<HTMLElement>('[data-conversation-id="b"]');
    expect(kept?.querySelector('[data-testid="activity-kept"]')?.textContent).toBe('Kept');
    expect(plain?.querySelector('[data-testid="activity-kept"]')).toBeNull();

    const keepA = kept?.querySelector<HTMLButtonElement>('[data-testid="activity-keep"]');
    expect(keepA?.getAttribute('aria-pressed')).toBe('true');
    expect(keepA?.getAttribute('aria-label')).toBe('Keep Question a');
    expect(keepA?.title).toBe('Keep');
    keepA?.click();
    expect(onToggleKeepConversation).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), false);

    const keepB = plain?.querySelector<HTMLButtonElement>('[data-testid="activity-keep"]');
    expect(keepB?.getAttribute('aria-pressed')).toBe('false');
    keepB?.click();
    expect(onToggleKeepConversation).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }), true);
    history.dispose();
  });
});

describe('Painting Keep state', () => {
  it('changes only the answer cards of the shown conversation, never History rows', () => {
    const doc = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;
    // Conversation A is shown and kept; History is open with rows A and B.
    root.appendChild(
      createAnswerCardElement({ answer: 'A', developerMode: false, reportTarget: target, kept: true, onToggleKeep: vi.fn() }, doc)
    );
    const history = mountHistoryView(root.appendChild(doc.createElement('aside')), {
      onClose: vi.fn(),
      onOpenConversation: vi.fn(),
      onDeleteSavedAnswer: vi.fn(),
      onDeleteConversation: vi.fn(),
      onToggleKeepConversation: vi.fn(),
      onUnfollowTopic: vi.fn()
    });
    history.open({ savedAnswers: [], conversations: [convo('a', true), convo('b', true)], watched: [] }, 'conversations');
    const card = root.querySelector('[data-testid="answer-keep"]');
    const rowA = root.querySelector('[data-conversation-id="a"] [data-testid="activity-keep"]');

    // Un-keeping B in History while A is shown leaves A's card and rows alone.
    paintAnswerKeepButtons(doc, { conversationId: 'b', activeConversationId: 'a', kept: false });
    expect(card?.getAttribute('aria-pressed')).toBe('true');
    expect(rowA?.getAttribute('aria-pressed')).toBe('true');

    // Un-keeping A updates its card but not the History rows (History re-renders from its own data).
    paintAnswerKeepButtons(doc, { conversationId: 'a', activeConversationId: 'a', kept: false });
    expect(card?.getAttribute('aria-pressed')).toBe('false');
    expect(rowA?.getAttribute('aria-pressed')).toBe('true');
    history.dispose();
  });
});

describe('History status note', () => {
  it('is a polite status that survives a re-render and clears when History opens again', () => {
    const doc = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;
    const history = mountHistoryView(root, {
      onClose: vi.fn(),
      onOpenConversation: vi.fn(),
      onDeleteSavedAnswer: vi.fn(),
      onDeleteConversation: vi.fn(),
      onUnfollowTopic: vi.fn()
    });
    const data = { savedAnswers: [], conversations: [convo('a')], watched: [] };
    history.open(data, 'conversations');
    history.announce('No longer kept.');
    history.updateData(data);
    const status = root.querySelector('[data-testid="history-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.textContent).toBe('No longer kept.');
    history.close();
    history.open(data, 'conversations');
    expect(root.querySelector('[data-testid="history-status"]')?.textContent).toBe('');
    history.dispose();
  });
});

describe('Un-keep note', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2026, 11, 5);
  const old = { ...convo('a'), updatedAt: now - 40 * DAY };

  it('says cleanup will remove an old conversation, or after you close it when it is open', () => {
    expect(unkeptNote(old, { kept: false, retentionDays: 30, now, activeConversationId: 'b' })).toBe(
      'No longer kept. It is older than 30 days, so History cleanup will remove it.'
    );
    expect(unkeptNote(old, { kept: false, retentionDays: 30, now, activeConversationId: 'a' })).toBe(
      'No longer kept. It is older than 30 days, so History cleanup will remove it after you close it.'
    );
  });

  it('says nothing when keeping, at Forever, or for a recent conversation', () => {
    expect(unkeptNote(old, { kept: true, retentionDays: 30, now })).toBe('');
    expect(unkeptNote(old, { kept: false, retentionDays: 0, now })).toBe('');
    expect(unkeptNote({ ...old, updatedAt: now - DAY }, { kept: false, retentionDays: 30, now })).toBe('');
  });
});
