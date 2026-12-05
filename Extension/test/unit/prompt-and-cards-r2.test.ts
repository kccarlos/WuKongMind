// @vitest-environment happy-dom

// Eval round 2 small fixes: rule 10 format wording, run_js hidden while user scripts are off, cookie card URL once.

import { afterEach, describe, expect, it } from 'vitest';
import { buildAgentSystemPrompt, withoutUnavailableTools } from '@/background/agent-loop';
import { LOCALES, setLocale } from '@/shared/locales/i18n';
import type { ToolDefinition } from '@/shared/types';
import type { ConfirmationRequest } from '@/shared/types/agent';
import { mountConfirmationCard } from '@/sidepanel/views/ConfirmationCard';

afterEach(() => {
  setLocale('auto');
  document.body.replaceChildren();
});

describe('rule 10: a requested format applies to the final answer', () => {
  const prompt = buildAgentSystemPrompt({ registeredToolNames: ['summarize_topic', 'read_page'] });
  const rule10 = prompt.split('\n').find(line => line.startsWith('10.')) ?? '';

  it('says the final answer follows the format the user asked for, even when the card shows it', () => {
    expect(rule10).toContain('the final answer itself must follow that format, even if the card shows the same content');
    expect(rule10).not.toContain('you may give the answer in that format');
  });

  it('still says not to restate the card when no format was asked', () => {
    expect(rule10).toContain('Do not restate the summary card when no format was asked');
  });
});

describe('run_js is not offered while Chrome user scripts are off', () => {
  const def = (name: string): ToolDefinition =>
    ({ name, description: name, inputSchema: { type: 'object', properties: {} } }) as unknown as ToolDefinition;
  const tools = [def('read_page'), def('run_js'), def('click')];

  it('drops run_js when scripts are unavailable and keeps it otherwise', () => {
    expect(withoutUnavailableTools(tools, false).map(t => t.name)).toEqual(['read_page', 'click']);
    expect(withoutUnavailableTools(tools, true).map(t => t.name)).toEqual(['read_page', 'run_js', 'click']);
    expect(withoutUnavailableTools(tools, undefined).map(t => t.name)).toEqual(['read_page', 'run_js', 'click']);
  });

  it('the prompt does not point at run_js when it is not registered', () => {
    const prompt = buildAgentSystemPrompt({ registeredToolNames: ['read_page', 'click'] });
    expect(prompt).not.toContain('run_js');
    const withFiles = buildAgentSystemPrompt({ registeredToolNames: ['read_page', 'http_request', 'file_read'] });
    expect(withFiles).toContain('Workspace files:');
    expect(withFiles).not.toContain('run_js');
    expect(withFiles).not.toContain('wukong.');
    const noActions = buildAgentSystemPrompt({ registeredToolNames: ['read_page', 'inject_css', 'wait_for'] });
    expect(noActions).not.toContain('run_js');
    expect(noActions).toContain('after injecting CSS or mutating the page, check the result with `read_page` or `wait_for`');
    expect(noActions).toContain('after `inject_css`, WukongMind adds');
  });

  it('names run_js and wukong.* in the workspace rule when registered', () => {
    const prompt = buildAgentSystemPrompt({ registeredToolNames: ['read_page', 'run_js', 'file_read'] });
    expect(prompt).toContain('`wukong.fetch` inside `run_js`');
  });

  it('still names run_js in rules 2 and 6 when it is registered', () => {
    const prompt = buildAgentSystemPrompt({ registeredToolNames: ['read_page', 'run_js', 'inject_css', 'wait_for'] });
    expect(prompt).toContain('check the result with `read_page`, `run_js`, or `wait_for`');
    expect(prompt).toContain('after `run_js` or `inject_css`, WukongMind adds');
  });
});

describe('cookie card shows the target URL once', () => {
  const request: ConfirmationRequest = {
    requestId: 'r1',
    taskId: 't1',
    kind: 'cookie_cross_site',
    toolName: 'http_request',
    title: 'Send a request to api.other.org using your login there?',
    pageUrl: 'https://page.example/',
    targetUrl: 'https://api.other.org/start'
  } as ConfirmationRequest;

  it.each(Object.keys(LOCALES) as (keyof typeof LOCALES)[])('in %s', locale => {
    setLocale(locale);
    const view = mountConfirmationCard(document.createElement('div'), { onResolve: () => undefined });
    view.show(request);
    const text = view.element.textContent ?? '';
    expect(text.split('https://api.other.org/start')).toHaveLength(2);
  });
});
