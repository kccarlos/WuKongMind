import { describe, expect, it } from 'vitest';
import { closeRunTabs, groupRunTab, type RunTabsApi, runGroupTitle } from '@/background/run-tabs';

interface FakeTab {
  id: number;
  groupId: number;
}

function fakeBrowser(granted: boolean, tabs: FakeTab[]) {
  const groups = new Map<number, { title?: string; color?: string }>();
  let nextGroupId = 100;
  const removed: number[] = [];
  const api: RunTabsApi = {
    permissions: { contains: async () => granted },
    tabs: {
      get: async id => {
        const tab = tabs.find(t => t.id === id);
        if (!tab) {
          throw new Error(`No tab with id: ${id}.`);
        }
        return { ...tab };
      },
      group: async ({ tabIds, groupId }) => {
        if (groupId !== undefined && !groups.has(groupId)) {
          throw new Error(`No group with id: ${groupId}.`);
        }
        const id = groupId ?? nextGroupId++;
        if (!groups.has(id)) {
          groups.set(id, {});
        }
        for (const tabId of [tabIds].flat()) {
          const tab = tabs.find(t => t.id === tabId);
          if (tab) {
            tab.groupId = id;
          }
        }
        return id;
      },
      remove: async ids => {
        removed.push(...[ids].flat());
      }
    },
    tabGroups: {
      update: async (id, props) => {
        groups.set(id, { ...groups.get(id), ...props });
        return {};
      }
    }
  };
  return { api, groups, removed };
}

describe('run tab group', () => {
  it('puts every tab a run opens into one yellow group titled with the task', async () => {
    const tabs = [
      { id: 1, groupId: -1 },
      { id: 2, groupId: -1 }
    ];
    const { api, groups } = fakeBrowser(true, tabs);
    const title = runGroupTitle('Compare the top stories on Hacker News with GitHub trending');

    const first = await groupRunTab(1, undefined, title, api);
    const second = await groupRunTab(2, first, title, api);

    expect(first).toBe(100);
    expect(second).toBe(100);
    expect(tabs.map(t => t.groupId)).toEqual([100, 100]);
    expect(groups.get(100)).toEqual({ title: 'Compare the top stories…', color: 'yellow' });
  });

  it('starts a new group when the user closed the old one', async () => {
    const { api, groups } = fakeBrowser(true, [{ id: 3, groupId: -1 }]);
    expect(await groupRunTab(3, 42, 'Task', api)).toBe(100);
    expect(groups.get(100)?.color).toBe('yellow');
  });

  it('leaves tabs ungrouped until tabGroups is granted', async () => {
    const tabs = [{ id: 1, groupId: -1 }];
    const { api, groups } = fakeBrowser(false, tabs);
    expect(await groupRunTab(1, undefined, 'Task', api)).toBeUndefined();
    expect(tabs[0]?.groupId).toBe(-1);
    expect(groups.size).toBe(0);
  });

  it('closes only the tabs the run opened that are still in its group', async () => {
    const tabs = [
      { id: 1, groupId: 7 },
      { id: 2, groupId: -1 },
      { id: 4, groupId: 7 }
    ];
    const { api, removed } = fakeBrowser(true, tabs);
    // 1 is still grouped, 2 was dragged out by the user, 3 is already closed, 4 is the user's own tab in the group.
    await closeRunTabs([1, 2, 3], 7, api);
    expect(removed).toEqual([1]);
  });

  it('closes the run tabs that are still open when they were never grouped', async () => {
    const { api, removed } = fakeBrowser(false, [
      { id: 1, groupId: -1 },
      { id: 2, groupId: 9 }
    ]);
    await closeRunTabs([1, 2, 3], undefined, api);
    expect(removed).toEqual([1, 2]);
  });
});
