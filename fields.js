// Map only prompt-bearing fields of the client's protocol. Each accessor reads the
// current value so the next rule sees the previous rule's replacement.
const list = value => Array.isArray(value) ? value : [];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const roleOf = (value, fallback = 'user') => typeof value === 'string' && value ? value.toLowerCase() : fallback;
const responseText = ['text', 'input_text', 'output_text'];

function textField(fields, parent, key, role) {
  if (parent && typeof parent[key] === 'string') {
    fields.push({ role, read: () => parent[key], write: value => { parent[key] = value; } });
  }
}

function contentFields(fields, parent, key, role, types) {
  if (typeof parent[key] === 'string') return textField(fields, parent, key, role);
  for (const part of list(parent[key])) {
    if (part && types.includes(part.type)) textField(fields, part, 'text', role);
  }
}

// A native tool object represents one serialized prompt. Accept a rewritten JSON
// value only if all keys, array lengths and non-string values survive unchanged.
// Otherwise reject the request instead of sending the original sensitive field.
function sameShape(before, after) {
  if (typeof before === 'string') return typeof after === 'string';
  if (Array.isArray(before)) {
    return Array.isArray(after) && before.length === after.length && before.every((v, i) => sameShape(v, after[i]));
  }
  if (object(before)) {
    if (!object(after)) return false;
    const keys = Object.keys(before);
    return keys.length === Object.keys(after).length && keys.every(key =>
      Object.prototype.hasOwnProperty.call(after, key) && sameShape(before[key], after[key]));
  }
  return before === after;
}

export class UnrepresentableMask extends Error {}

// Native structured fields can normalize text on write. Re-read the canonical
// representation after a mask, and reuse it across rules until the next write.
function cachedField(role, read, write) {
  let text;
  return {
    role,
    read() { return text ??= read(); },
    write(value) { write(value); text = undefined; }
  };
}

function toolValue(fields, parent, key, role) {
  if (!object(parent)) return;
  if (typeof parent[key] === 'string') return textField(fields, parent, key, role);
  if (!object(parent[key]) && !Array.isArray(parent[key])) return;
  fields.push(cachedField(role, () => JSON.stringify(parent[key]), value => {
    let parsed;
    try { parsed = JSON.parse(value); } catch { throw new UnrepresentableMask(); }
    if (!sameShape(parent[key], parsed)) throw new UnrepresentableMask();
    parent[key] = parsed;
  }));
}

function chatFields(fields, body) {
  for (const msg of list(body.messages)) {
    if (!object(msg)) continue;
    const role = roleOf(msg.role);
    contentFields(fields, msg, 'content', role, ['text']);
    for (const call of list(msg.tool_calls)) toolValue(fields, call?.function, 'arguments', role);
    toolValue(fields, msg.function_call, 'arguments', role);
  }
}

function anthropicFields(fields, body) {
  contentFields(fields, body, 'system', 'system', ['text']);
  for (const msg of list(body.messages)) {
    if (!object(msg)) continue;
    const role = roleOf(msg.role);
    contentFields(fields, msg, 'content', role, ['text']);
    for (const block of list(msg.content)) {
      if (block?.type === 'tool_result') contentFields(fields, block, 'content', 'tool', ['text']);
      if (block?.type === 'tool_use') toolValue(fields, block, 'input', role);
    }
  }
}

function responsesFields(fields, body) {
  textField(fields, body, 'instructions', 'system');
  if (typeof body.input === 'string') return textField(fields, body, 'input', 'user');
  for (const item of list(body.input)) {
    if (!object(item)) continue;
    const role = roleOf(item.role);
    switch (item.type) {
      case undefined: case 'message': case 'input_text':
        if (item.content == null) textField(fields, item, 'text', role);
        else contentFields(fields, item, 'content', role, responseText);
        break;
      case 'function_call': toolValue(fields, item, 'arguments', 'assistant'); break;
      case 'custom_tool_call': textField(fields, item, 'input', 'assistant'); break;
      case 'function_call_output': case 'custom_tool_call_output':
        contentFields(fields, item, 'output', 'tool', responseText);
        break;
    }
  }
}

function geminiSystem(fields, system) {
  if (!object(system)) return;
  const visible = () => list(system.parts).filter(p => !p?.thought && typeof p?.text === 'string' && p.text.length);
  const parts = visible();
  if (parts.length === 0) return;
  if (parts.length === 1) return textField(fields, parts[0], 'text', 'system');
  // Gemini's unified system message joins parts with newlines. Keep the parts
  // when possible and merge plain text parts if a match spans their boundary.
  fields.push(cachedField('system', () => visible().map(p => p.text).join('\n'), value => {
    const current = visible();
    const lines = value.split('\n');
    if (lines.length === current.length && lines.every(line => line.length)) {
      current.forEach((part, i) => { part.text = lines[i]; });
      return;
    }
    const removed = new Set(current.slice(1));
    for (const part of removed) if (Object.keys(part).some(key => key !== 'text')) throw new UnrepresentableMask();
    current[0].text = value;
    system.parts = system.parts.filter(part => !removed.has(part));
  }));
}

function geminiFields(fields, body) {
  geminiSystem(fields, body.systemInstruction ?? body.system_instruction);
  for (const msg of list(body.contents)) {
    if (!object(msg)) continue;
    const role = roleOf(msg.role) === 'model' ? 'assistant' : roleOf(msg.role);
    for (const part of list(msg.parts)) {
      if (!object(part)) continue;
      if (!part.thought) textField(fields, part, 'text', role);
      toolValue(fields, part.functionResponse ?? part.function_response, 'response', 'tool');
      toolValue(fields, part.functionCall ?? part.function_call, 'args', role);
    }
  }
}

export function promptFields(body, protocol) {
  const fields = [];
  if (!object(body)) return fields;
  switch (protocol) {
    case 'anthropic': anthropicFields(fields, body); break;
    case 'chat': chatFields(fields, body); break;
    case 'responses': responsesFields(fields, body); break;
    case 'gemini': geminiFields(fields, body); break;
  }
  return fields;
}
