// Which roles read "Same as the agent model", shared by Settings (folded roles) and the side panel (model seal).
// The stored shape stays as is: Summaries follow as an equal copy; Scripts follow as null, or as an equal copy while Summaries do.

import type { ModelSelection, SyncRolesConfig } from '@/shared/types';

export function sameModel(a: ModelSelection | null | undefined, b: ModelSelection | null | undefined): boolean {
  return Boolean(a && b && a.providerId === b.providerId && a.modelId === b.modelId);
}

export function rolesFollowingAgent(roles: Pick<SyncRolesConfig, 'agent' | 'summary' | 'scripts'>): { summary: boolean; scripts: boolean } {
  const summary = sameModel(roles.summary, roles.agent);
  return { summary, scripts: roles.scripts === null || (summary && sameModel(roles.scripts, roles.agent)) };
}

/** A new agent model, carried to every role that follows the agent (Scripts null already follows through Summaries). */
export function agentSwitchPatch(
  roles: Pick<SyncRolesConfig, 'agent' | 'summary' | 'scripts'>,
  model: ModelSelection
): Partial<SyncRolesConfig> {
  const follows = rolesFollowingAgent(roles);
  return {
    agent: model,
    ...(follows.summary ? { summary: model } : {}),
    ...(follows.scripts && roles.scripts !== null ? { scripts: model } : {})
  };
}
