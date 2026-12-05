// Settings field for one role's instructions: byte-aware sync budget (CJK) and the specific "too long to sync" message.

import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountRoleInstructionsField, rolesItemBytesWith } from '@/settings/sections/role-instructions-field';
import type { SettingsContext } from '@/settings/types';
import { MAX_ROLES_SYNC_ITEM_BYTES, serializeSyncRoles } from '@/services/storage/config-store';
import { setLocale } from '@/shared/locales/i18n';
import type { PublicConfigSnapshot, ResponseEnvelope } from '@/shared/types';
import { DEFAULT_SYNC_ROLES_CONFIG } from '@/shared/types';

const TOO_LONG = "Too long to sync. Shorten these or another model's instructions.";

function harness(instructions: PublicConfigSnapshot['roles']['instructions'], response?: ResponseEnvelope<PublicConfigSnapshot>) {
  const win = new Window();
  const doc = win.document as unknown as Document;
  let config = { roles: serializeSyncRoles({ ...DEFAULT_SYNC_ROLES_CONFIG, instructions }) } as PublicConfigSnapshot;
  const sendMessage = vi.fn(async (_action: string, payload: unknown) => {
    if (response) return response;
    const roles = serializeSyncRoles({ ...config.roles, ...(payload as { roles: object }).roles });
    config = { ...config, roles };
    return { success: true, data: config };
  });
  const alerts: string[] = [];
  const ctx = {
    doc,
    getConfig: () => config,
    setConfig: (next: PublicConfigSnapshot) => {
      config = next;
    },
    sendMessage,
    announceStatus: () => {},
    announceAlert: (m: string) => alerts.push(m)
  } as unknown as SettingsContext;
  const field = mountRoleInstructionsField(ctx, doc.body as unknown as HTMLElement, 'summary');
  field.hydrate(config);
  const textarea = doc.querySelector('textarea') as HTMLTextAreaElement;
  const warning = doc.querySelector('[data-testid="role-instructions-too-long"]') as HTMLElement;
  const type = (value: string) => {
    textarea.value = value;
    textarea.dispatchEvent(new win.Event('input') as unknown as Event);
  };
  const commit = async () => {
    textarea.dispatchEvent(new win.Event('change') as unknown as Event);
    await new Promise(r => setTimeout(r, 0));
  };
  return { win, textarea, warning, sendMessage, alerts, type, commit };
}

describe('role instructions field: sync budget', () => {
  afterEach(() => setLocale('en'));

  it('counts UTF-8 bytes of the whole roles item, so CJK text uses three bytes a character', () => {
    const roles = serializeSyncRoles(DEFAULT_SYNC_ROLES_CONFIG);
    const ascii = rolesItemBytesWith(roles, 'summary', 'a'.repeat(1000));
    const cjk = rolesItemBytesWith(roles, 'summary', '中'.repeat(1000));
    expect(cjk - ascii).toBe(2000);
    // Two roles of 2,000 CJK characters already pass the 8,192-byte roles item, though each is under the character cap.
    const withAgent = serializeSyncRoles({ ...roles, instructions: { agent: '中'.repeat(2000) } });
    expect(rolesItemBytesWith(withAgent, 'summary', '中'.repeat(2000))).toBeGreaterThan(MAX_ROLES_SYNC_ITEM_BYTES);
  });

  it('warns while typing when the roles item would not fit, and does not send the save', async () => {
    setLocale('en');
    const h = harness({ agent: '中'.repeat(2000) });
    h.type('中'.repeat(500));
    expect(h.warning.hidden).toBe(true);
    expect(h.textarea.getAttribute('aria-invalid')).toBeNull();

    h.type('中'.repeat(2000));
    expect(h.warning.hidden).toBe(false);
    expect(h.warning.textContent).toBe(TOO_LONG);
    expect(h.textarea.getAttribute('aria-invalid')).toBe('true');
    expect(h.textarea.getAttribute('aria-describedby')).toContain(h.warning.id);

    await h.commit();
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(h.alerts).toEqual([TOO_LONG]);
  });

  it('shows the same message when the background refuses the save for quota', async () => {
    setLocale('en');
    const h = harness(undefined, { success: false, error: 'Sync storage item "wk_sync_roles" is 9000 bytes', code: 'SYNC_ITEM_TOO_LARGE' });
    h.type('Short.');
    await h.commit();
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.alerts).toEqual([TOO_LONG]);
    expect(h.warning.hidden).toBe(false);
  });

  it('other save failures keep the general message, and zh-CN / zh-TW have the quota message', async () => {
    setLocale('en');
    const h = harness(undefined, { success: false, error: 'boom' });
    h.type('Short.');
    await h.commit();
    expect(h.alerts).toEqual(["Couldn't save the instructions."]);

    for (const [locale, text] of [
      ['zh-CN', '内容太长，无法同步。请缩短这些指令或其他模型的指令。'],
      ['zh-TW', '內容太長，無法同步。請縮短這些指令或其他模型的指令。']
    ] as const) {
      setLocale(locale);
      const z = harness({ agent: '中'.repeat(2000) });
      z.type('中'.repeat(2000));
      expect(z.warning.textContent).toBe(text);
    }
  });
});
