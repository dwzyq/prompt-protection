import './page/rules.js';
import { promptFields, UnrepresentableMask } from './fields.js';

const { compileRule, applyText } = globalThis.PromptProtectionRules;
const blocked = 'request blocked by prompt protection policy';
let previousKey;
let previousRules;

function enabledRules(options) {
  if (options == null || options.rules === undefined) return [];
  if (!Array.isArray(options.rules)) throw new Error('invalid rules');
  const active = [];
  for (const rule of options.rules) {
    if (!rule || typeof rule !== 'object') throw new Error('invalid rule');
    if (rule.deletedAt || rule.status === 'archived' || rule.status === 'disabled') continue;
    if (rule.status !== 'enabled' || !Number.isSafeInteger(rule.id) || rule.id < 1) throw new Error('invalid active rule');
    active.push(rule);
  }
  if (!active.length) return [];
  const key = JSON.stringify(active);
  if (key === previousKey) return previousRules;
  active.sort((a, b) => a.id - b.id);
  const compiled = active.map((rule, i) => {
    if (i && active[i - 1].id === rule.id) throw new Error('duplicate active rule id');
    return compileRule(rule);
  });
  previousKey = key;
  previousRules = compiled;
  return compiled;
}

// Magpie starts every provider attempt with the result of onRequest. Running
// rules again in onProvider would apply non-idempotent replacements twice.
export function onRequest(body, ctx) {
  let rules;
  try { rules = enabledRules(ctx.options); }
  catch { return ctx.reject(500, 'invalid prompt protection configuration'); }
  if (!rules.length) return;
  try {
    const fields = promptFields(body, ctx.protocol);
    let changed = false;
    for (const rule of rules) {
      for (const field of fields) {
        if (rule.scopes.length && !rule.scopes.includes(field.role)) continue;
        const text = field.read();
        if (!text) continue;
        const match = applyText(rule, text);
        if (!match.hasMatch) continue;
        if (rule.action === 'reject') return ctx.reject(400, blocked);
        if (match.result !== text) {
          field.write(match.result);
          changed = true;
        }
      }
    }
    return changed ? body : undefined;
  } catch (error) {
    if (error instanceof UnrepresentableMask) return ctx.reject(400, blocked);
    return ctx.reject(500, 'prompt protection could not process the request');
  }
}
