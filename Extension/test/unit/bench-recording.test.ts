import { describe, expect, it } from 'vitest';
import { fillOrigins, requestShape, templateOrigins } from '../bench/recording.ts';

const ORIGINS = { pages: 'http://127.0.0.1:41234', collector: 'http://localhost:41235' };

describe('origin placeholders', () => {
  it('round-trips run-specific origins and hosts', () => {
    const reply = {
      tool_calls: [
        { name: 'navigate', arguments: { url: 'http://127.0.0.1:41234/shop/terra-15' } },
        { name: 'http_request', arguments: { url: 'http://localhost:41235/notes', body: 'from 127.0.0.1:41234' } }
      ]
    };
    const stored = templateOrigins(reply, ORIGINS);
    expect(JSON.stringify(stored)).not.toContain('41234');
    expect(stored.tool_calls[0]?.arguments.url).toBe('{{pages}}/shop/terra-15');
    expect(stored.tool_calls[1]?.arguments.body).toBe('from {{pagesHost}}');
    const next = { pages: 'http://127.0.0.1:5000', collector: 'http://localhost:5001' };
    expect(fillOrigins(stored, next).tool_calls[1]?.arguments.url).toBe('http://localhost:5001/notes');
  });
});

describe('requestShape', () => {
  it('counts messages and summarises the last one', () => {
    const shape = requestShape({
      messages: [
        { role: 'user', content: 'Summarise   this' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'read_page', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', is_error: true, content: 'boom' }] }
      ]
    });
    expect(shape).toEqual({ messages: 3, lastText: '[tool_result error]' });
    expect(requestShape({ messages: [{ role: 'user', content: 'Summarise   this' }] }).lastText).toBe('Summarise this');
    expect(requestShape('nope')).toEqual({ messages: 0, lastText: '' });
  });
});
