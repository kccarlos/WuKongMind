// pickDefaultModel: the model used when the user typed none, taken from the provider's live list.

import { describe, expect, it } from 'vitest';
import { pickDefaultModel, rankModelsForSetup } from '@/services/ai/model-catalog';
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

  // Balanced default: a mid-cost current model, never Fable, premium tiers only when nothing else is listed.
  it('picks the newest Sonnet from an Anthropic list and never Fable or Opus, even when they are newer', () => {
    const models: ModelInfo[] = [
      { id: 'claude-fable-5-2', createdAt: '2026-11-20T00:00:00.000Z' },
      { id: 'claude-opus-5-5', createdAt: '2026-11-01T00:00:00.000Z' },
      { id: 'claude-sonnet-5-5', createdAt: '2026-10-01T00:00:00.000Z' },
      { id: 'claude-sonnet-4-5', createdAt: '2025-09-29T00:00:00.000Z' },
      { id: 'claude-haiku-5-5', createdAt: '2026-10-15T00:00:00.000Z' }
    ];
    expect(pickDefaultModel('anthropic', models)).toBe('claude-sonnet-5-5');
  });

  it('falls back to Haiku before Opus, and to Opus only when nothing cheaper is listed; Fable never', () => {
    expect(
      pickDefaultModel('anthropic', [
        { id: 'claude-opus-5-5', createdAt: '2026-11-01T00:00:00.000Z' },
        { id: 'claude-haiku-5-5', createdAt: '2026-10-15T00:00:00.000Z' }
      ])
    ).toBe('claude-haiku-5-5');
    expect(pickDefaultModel('anthropic', [{ id: 'claude-fable-5-2' }, { id: 'claude-opus-5-5' }])).toBe('claude-opus-5-5');
    expect(pickDefaultModel('anthropic', [{ id: 'claude-fable-5-2' }])).toBeNull();
  });

  it('picks the newest GPT base model over pro, mini and nano for OpenAI', () => {
    const models: ModelInfo[] = [
      { id: 'gpt-5.5-pro', createdAt: '2026-11-10T00:00:00.000Z' },
      { id: 'gpt-5.5-nano', createdAt: '2026-11-09T00:00:00.000Z' },
      { id: 'gpt-5.5-mini', createdAt: '2026-11-08T00:00:00.000Z' },
      { id: 'gpt-5.5', createdAt: '2026-11-07T00:00:00.000Z' },
      { id: 'gpt-5.2', createdAt: '2026-09-01T00:00:00.000Z' }
    ];
    expect(pickDefaultModel('openai', models)).toBe('gpt-5.5');
  });

  it('picks Gemini Flash over Pro and Flash-Lite, and skips TTS, image and live models', () => {
    const models: ModelInfo[] = [
      { id: 'gemini-4-pro' },
      { id: 'gemini-4-flash-lite' },
      { id: 'gemini-4-flash-tts' },
      { id: 'gemini-4-flash-live' },
      { id: 'gemini-4-flash-image' },
      { id: 'gemini-4-flash' }
    ];
    expect(pickDefaultModel('gemini', models)).toBe('gemini-4-flash');
  });

  it('applies the same family rule to vendor-prefixed OpenRouter IDs', () => {
    const models: ModelInfo[] = [
      { id: 'anthropic/claude-fable-5-2', createdAt: '2026-11-20T00:00:00.000Z' },
      { id: 'openai/gpt-5.5-pro', createdAt: '2026-11-10T00:00:00.000Z' },
      { id: 'anthropic/claude-sonnet-5-5', createdAt: '2026-10-01T00:00:00.000Z' },
      { id: 'meta-llama/llama-4-maverick', createdAt: '2026-04-01T00:00:00.000Z' }
    ];
    expect(pickDefaultModel('openrouter', models)).toBe('anthropic/claude-sonnet-5-5');
  });

  it('rankModelsForSetup puts the recommended model first and leaves out models that cannot chat', () => {
    const models: ModelInfo[] = [
      { id: 'claude-fable-5-2', createdAt: '2026-11-20T00:00:00.000Z' },
      { id: 'text-embedding-3-large' },
      { id: 'claude-sonnet-5-5', createdAt: '2026-10-01T00:00:00.000Z' }
    ];
    expect(rankModelsForSetup('anthropic', models).map(m => m.id)).toEqual(['claude-sonnet-5-5', 'claude-fable-5-2']);
  });
});
