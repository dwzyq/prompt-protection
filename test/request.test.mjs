import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../prompt-protection.middleware.js';

function rule(id, pattern, action, scopes, replacement = '[MASKED]') {
  const settings = { action, scopes, replacement };
  if (pattern instanceof RegExp) {
    settings.useRegex = true;
    pattern = pattern.source;
  }
  return { id, status: 'enabled', pattern, settings };
}
function request(protocol, body, rules) {
  return onRequest(body, { protocol, options: { rules }, reject: (status, message) => ({ status, message }) });
}

test('ID order takes precedence over options order and reject sees previous masks', () => {
  const later = rule(8, '[MASKED]', 'reject', ['user']);
  const first = rule(2, /ticket-\d+/, 'mask', []);
  const result = request('chat', { messages: [{ role: 'user', content: 'ticket-37' }] }, [later, first]);
  assert.deepEqual(result, { status: 400, message: 'request blocked by prompt protection policy' });
});

test('Chat history processes assistant tool arguments without changing tool descriptions or images', () => {
  const body = { messages: [
    { role: 'assistant', tool_calls: [{ function: { name: 'ticket-1', arguments: '{"id":"ticket-2"}' } }] },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'ticket-3' } }] }
  ], tools: [{ description: 'ticket-4' }] };
  const out = request('chat', body, [rule(1, /ticket-\d/, 'mask', ['assistant'])]);
  assert.equal(out.messages[0].tool_calls[0].function.arguments, '{"id":"[MASKED]"}');
  assert.equal(out.messages[0].tool_calls[0].function.name, 'ticket-1');
  assert.equal(out.messages[1].content[0].image_url.url, 'ticket-3');
  assert.equal(out.tools[0].description, 'ticket-4');
});

test('Anthropic tool_result embedded in a user message has tool scope', () => {
  const msg = { role: 'user', content: [{ type: 'text', text: 'private' }, { type: 'tool_result', content: 'private' }] };
  const out = request('anthropic', { system: 'private', messages: [msg] }, [rule(1, 'private', 'mask', ['tool'])]);
  assert.equal(out.system, 'private');
  assert.equal(out.messages[0].content[0].text, 'private');
  assert.equal(out.messages[0].content[1].content, '[MASKED]');
});

test('Responses separates instructions, function arguments, and tool output', () => {
  const out = request('responses', { instructions: 'private', input: [
    { type: 'function_call', arguments: 'private' },
    { type: 'function_call_output', output: [{ type: 'input_text', text: 'private' }] }
  ] }, [rule(1, 'private', 'mask', ['system', 'tool'])]);
  assert.equal(out.instructions, '[MASKED]');
  assert.equal(out.input[0].arguments, 'private');
  assert.equal(out.input[1].output[0].text, '[MASKED]');
});

test('Gemini handles a cross-part system match and preserves tool JSON types', () => {
  const out = request('gemini', { systemInstruction: { parts: [{ text: 'top' }, { text: 'secret' }] },
    contents: [{ parts: [{ functionResponse: { name: 'fn', response: { x: ['secret', 3, false] } } }] }] },
    [rule(1, 'top\nsecret', 'mask', ['system']), rule(2, 'secret', 'mask', ['tool'])]);
  assert.deepEqual(out.systemInstruction.parts, [{ text: '[MASKED]' }]);
  assert.deepEqual(out.contents[0].parts[0].functionResponse.response, { x: ['[MASKED]', 3, false] });
});

test('later rules read the canonical JSON text of a masked tool value', () => {
  const response = { token: 'private' };
  const body = { contents: [{ parts: [{ functionResponse: { name: 'fn', response } }] }] };
  const out = request('gemini', body, [
    rule(1, 'private', 'mask', ['tool'], '\\u006dasked'),
    rule(2, '"masked"', 'mask', ['tool'], '"redacted"')
  ]);
  assert.deepEqual(out.contents[0].parts[0].functionResponse.response, { token: 'redacted' });
});

test('a mask that would remove a native JSON key rejects the request', () => {
  const msg = { role: 'assistant', content: [{ type: 'tool_use', input: { private: 'value' } }] };
  assert.equal(request('anthropic', { messages: [msg] }, [rule(1, 'private', 'mask', [])]).status, 400);
});

test('archived, disabled and soft-deleted rules leave original bytes for the host', () => {
  const deny = rule(1, 'x', 'reject', []);
  const options = [{ ...deny, status: 'archived' }, { ...deny, status: 'disabled' }, { ...deny, deletedAt: '2026-01-01T00:00:00Z' }];
  assert.equal(request('responses', { input: 'x' }, options), undefined);
});

test('pasted multiline content and replacement text are literal by default', () => {
  const pattern = '[草稿].*\n  第二行 ';
  const mask = rule(1, pattern, 'mask', ['user'], '$&/$1');
  const input = `前${pattern}中${pattern}后`;
  assert.equal(request('responses', { input }, [mask]).input, '前$&/$1中$&/$1后');
  assert.equal(request('responses', { input: '[草稿].*\n第二行' }, [mask]), undefined);
});

test('only the explicit regex switch interprets a pattern', () => {
  const deny = rule(1, '工单-\\d+', 'reject', []);
  assert.equal(request('responses', { input: '工单-42' }, [deny]), undefined);
  assert.equal(request('responses', { input: '工单-\\d+' }, [deny]).status, 400);
  deny.settings.useRegex = true;
  assert.equal(request('responses', { input: '工单-42' }, [deny]).status, 400);
  deny.settings.useRegex = false;
  assert.equal(request('responses', { input: '工单-42' }, [deny]), undefined);
});

test('capture replacements expand on every match', () => {
  const mask = rule(1, /work-(?<num>\d+)/, 'mask', [], '$<num>/$$/$1');
  assert.equal(request('responses', { input: 'work-42 work-81' }, [mask]).input, '42/$/42 81/$/81');
});

test('an empty replacement removes every match, including an entire message', () => {
  const mask = rule(1, 'private', 'mask', ['user'], '');
  const out = request('chat', { messages: [
    { role: 'user', content: 'a-private-b-private-c' },
    { role: 'user', content: 'private' }
  ] }, [mask]);
  assert.deepEqual(out.messages.map(msg => msg.content), ['a--b--c', '']);
});
