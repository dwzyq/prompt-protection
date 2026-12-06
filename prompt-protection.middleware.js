import './page/rules.js';
import { promptFields, UnrepresentableMask } from './fields.js';

const { compileRule, applyText } = globalThis.PromptProtectionRules;
const blocked = 'request blocked by prompt protection policy';
let previousInputs = [];
let orderedRules = [];

function sameInputs(rule, cached) {
  const settings = rule.settings;
  if (!settings || cached.id !== rule.id || cached.pattern !== rule.pattern || cached.action !== settings.action) return false;
  const { useRegex = false, replacement = '' } = settings;
  if (useRegex !== Boolean(cached.regex) || (cached.action === 'mask' && replacement !== cached.replacement)) return false;
  const scopes = settings.scopes ?? [];
  return Array.isArray(scopes) && scopes.length === cached.scopes.length && scopes.every((s, i) => s === cached.scopes[i]);
}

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
  if (active.length === previousInputs.length && active.every((r, i) => sameInputs(r, previousInputs[i]))) return orderedRules;
  const inputs = active.map(rule => ({ ...compileRule(rule), id: rule.id }));
  const ordered = inputs.slice().sort((a, b) => a.id - b.id);
  if (ordered.some((rule, i) => i > 0 && ordered[i - 1].id === rule.id)) throw new Error('duplicate active rule id');
  previousInputs = inputs;
  orderedRules = ordered;
  return orderedRules;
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
        const result = applyText(rule, text);
        if (result === null) return ctx.reject(400, blocked);
        if (result !== text) {
          field.write(result);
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
