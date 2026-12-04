// Tabs an agent run opens: one yellow Chrome tab group per run, titled with the task, and "Close tabs" afterwards.
// Display only: nothing here takes part in deciding whether a tool call goes ahead.

export interface RunTabsApi {
  readonly permissions?: { contains(permissions: { permissions: string[] }): Promise<boolean> };
  readonly tabs?: {
    get(tabId: number): Promise<{ id?: number; groupId?: number }>;
    group(options: { tabIds: number | number[]; groupId?: number }): Promise<number>;
    remove(tabIds: number | number[]): Promise<void>;
  };
  readonly tabGroups?: { update(groupId: number, props: { title?: string; color?: 'yellow' }): Promise<unknown> };
}

const TITLE_MAX = 24;

function defaultApi(): RunTabsApi | undefined {
  return typeof chrome === 'undefined' ? undefined : (chrome as unknown as RunTabsApi);
}

/** A short group title: the task's first words, cut at a word boundary. */
export function runGroupTitle(prompt: string): string {
  const text = prompt.trim().split(/\r?\n/)[0]?.replace(/\s+/g, ' ') ?? '';
  if (text.length <= TITLE_MAX) {
    return text;
  }
  const cut = text.slice(0, TITLE_MAX + 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > 0 ? cut.slice(0, space) : cut.slice(0, TITLE_MAX)).trimEnd()}…`;
}

/**
 * Adds a tab the run opened to the run's group (a new yellow group the first time) and returns the group id.
 * Without the optional `tabGroups` permission, or when Chrome refuses, the tab stays where it is; never throws.
 */
export async function groupRunTab(
  tabId: number,
  groupId: number | undefined,
  title: string,
  api: RunTabsApi | undefined = defaultApi()
): Promise<number | undefined> {
  try {
    if (!api?.tabs || !api.tabGroups || !(await api.permissions?.contains({ permissions: ['tabGroups'] }))) {
      return groupId;
    }
    if (groupId !== undefined) {
      try {
        return await api.tabs.group({ tabIds: tabId, groupId });
      } catch {
        // The user closed or ungrouped the run's group: start a new one.
      }
    }
    const created = await api.tabs.group({ tabIds: tabId });
    await api.tabGroups.update(created, { title, color: 'yellow' });
    return created;
  } catch {
    return groupId;
  }
}

/** Closes the tabs the run opened that are still open and, when the run had a group, still in it. */
export async function closeRunTabs(
  tabIds: readonly number[],
  groupId: number | undefined,
  api: RunTabsApi | undefined = defaultApi()
): Promise<void> {
  const tabsApi = api?.tabs;
  if (!tabsApi) {
    return;
  }
  const open = await Promise.all(tabIds.map(id => tabsApi.get(id).catch(() => undefined)));
  const mine = open.flatMap(tab => (tab?.id !== undefined && (groupId === undefined || tab.groupId === groupId) ? [tab.id] : []));
  if (mine.length > 0) {
    await tabsApi.remove(mine);
  }
}
