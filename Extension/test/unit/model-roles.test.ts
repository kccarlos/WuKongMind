import { describe, expect, it } from 'vitest';
import { agentSwitchPatch, rolesFollowingAgent } from '@/shared/model-roles';
import type { ModelSelection, SyncRolesConfig } from '@/shared/types';

const gpt: ModelSelection = { providerId: 'openai', modelId: 'gpt-4o-mini' };
const gpt4o: ModelSelection = { providerId: 'openai', modelId: 'gpt-4o' };
const haiku: ModelSelection = { providerId: 'anthropic', modelId: 'claude-3-haiku' };
const roles = (r: Pick<SyncRolesConfig, 'agent' | 'summary' | 'scripts'>): SyncRolesConfig => ({ ...r, favorites: [], customModels: {} });

describe('roles that follow the agent model', () => {
  it('Summaries follow when they are an equal copy; Scripts when null, or an equal copy while Summaries follow', () => {
    expect(rolesFollowingAgent(roles({ agent: gpt, summary: gpt, scripts: null }))).toEqual({ summary: true, scripts: true });
    expect(rolesFollowingAgent(roles({ agent: gpt, summary: gpt, scripts: { ...gpt } }))).toEqual({ summary: true, scripts: true });
    expect(rolesFollowingAgent(roles({ agent: gpt, summary: haiku, scripts: gpt }))).toEqual({ summary: false, scripts: false });
    expect(rolesFollowingAgent(roles({ agent: gpt, summary: haiku, scripts: null }))).toEqual({ summary: false, scripts: true });
    expect(rolesFollowingAgent(roles({ agent: null, summary: gpt, scripts: null }))).toEqual({ summary: false, scripts: true });
  });

  it('switching the agent model carries every role that follows it, and only those', () => {
    expect(agentSwitchPatch(roles({ agent: gpt, summary: gpt, scripts: { ...gpt } }), gpt4o)).toEqual({
      agent: gpt4o,
      summary: gpt4o,
      scripts: gpt4o
    });
    expect(agentSwitchPatch(roles({ agent: gpt, summary: gpt, scripts: null }), gpt4o)).toEqual({ agent: gpt4o, summary: gpt4o });
    expect(agentSwitchPatch(roles({ agent: gpt, summary: haiku, scripts: gpt }), gpt4o)).toEqual({ agent: gpt4o });
  });
});
