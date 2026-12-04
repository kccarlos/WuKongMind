// pickDefaultModel: the model used when the user typed none, taken from the provider's live list.

import { describe, expect, it } from 'vitest';
import { pickDefaultModel } from '@/services/ai/model-catalog';
import { PROVIDER_DEFAULTS } from '@/shared/types';
import type { ModelInfo } from '@/shared/types';

describe('pickDefaultModel', () => {
  it('skips non-chat models and takes the newest chat model of a recorded OpenAI list', () => {
    const models: ModelInfo[] = [
      { id: 'text-embedding-3-large', createdAt: '2026-11-01T00:00:00.000Z' },
      { id: 'gpt-realtime', createdAt: '2026-10-01T00:00:00.000Z' },
      { id: 'gpt-image-2', createdAt: '2026-10-02T00:00:00.000Z' },
      { id: 'gpt-5-mini', createdAt: '2026-06-01T00:00:00.000Z' },
      { id: 'gpt-5.2', createdAt: '2026-09-01T00:00:00.000Z' },
      { id: 'omni-moderation-latest', createdAt: '2026-09-15T00:00:00.000Z' }
    ];
    expect(pickDefaultModel('openai', models)).toBe('gpt-5.2');
  });

  it('prefers tool-capable models and newest Anthropic created_at over list order', () => {
    const models: ModelInfo[] = [
      { id: 'claude-old', createdAt: '2025-01-01T00:00:00.000Z', supportsTools: true },
      { id: 'claude-new', createdAt: '2026-08-01T00:00:00.000Z', supportsTools: true },
      { id: 'claude-newest-no-tools', createdAt: '2026-11-01T00:00:00.000Z', supportsTools: false }
    ];
    expect(pickDefaultModel('anthropic', models)).toBe('claude-new');
  });

  it('takes the first eligible model when the list carries no dates, and skips search and guard models', () => {
    const models: ModelInfo[] = [{ id: 'llama-guard-4' }, { id: 'sonar-search-pro' }, { id: 'llama-4-scout' }, { id: 'qwen3' }];
    expect(pickDefaultModel('groq', models)).toBe('llama-4-scout');
  });

  it('takes the first listed model for a local server, even when a later one is newer', () => {
    const models: ModelInfo[] = [
      { id: 'llama3.2:latest', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'qwen3:8b', createdAt: '2026-09-01T00:00:00.000Z' }
    ];
    expect(pickDefaultModel('ollama', models)).toBe('llama3.2:latest');
  });

  it('returns null when a list-capable provider has no usable model, and never invents an ID', () => {
    expect(pickDefaultModel('openai', [])).toBeNull();
    expect(pickDefaultModel('gemini', [{ id: 'text-embedding-004' }])).toBeNull();
    expect(PROVIDER_DEFAULTS.openai.defaultModel).toBe('');
    expect(PROVIDER_DEFAULTS.lmstudio.defaultModel).toBe('');
  });

  it('keeps hand-kept defaults only where the provider has no list endpoint', () => {
    expect(pickDefaultModel('chromeBuiltin', [])).toBe('automatic');
    expect(pickDefaultModel('vertexai', [])).toBe('gemini-4-argon');
  });
});
