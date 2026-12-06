// 同一文件供页面经典脚本和 moejs 中间件加载。保持无 DOM、网络及 Node 依赖。
(() => {
  const SCOPES = Object.freeze(['system', 'developer', 'user', 'assistant', 'tool']);

  function compileRule(rule) {
    if (!rule || typeof rule.pattern !== 'string' || !rule.pattern.length) {
      throw new Error('请输入匹配内容');
    }
    const settings = rule.settings;
    if (!settings || !['mask', 'reject'].includes(settings.action)) throw new Error('请选择脱敏或拒绝');
    if (settings.action === 'mask' && settings.replacement !== undefined && typeof settings.replacement !== 'string') {
      throw new Error('替换文本必须为字符串');
    }
    if (settings.useRegex !== undefined && typeof settings.useRegex !== 'boolean') throw new Error('正则开关必须为布尔值');
    const scopes = settings.scopes ?? [];
    if (!Array.isArray(scopes) || scopes.some(scope => !SCOPES.includes(scope))) throw new Error('消息角色无效');

    let regex = null;
    if (settings.useRegex === true) {
      try { regex = new RegExp(rule.pattern, 'gu'); }
      catch (error) { throw new Error('正则表达式无效：' + error.message); }
    }
    return { pattern: rule.pattern, regex, scopes, action: settings.action, replacement: settings.replacement ?? '' };
  }

  function validateRule(rule) { compileRule(rule); }

  function applyText({ pattern, regex, action, replacement }, text) {
    const hasMatch = regex ? regex.test(text) : text.includes(pattern);
    if (regex) regex.lastIndex = 0;
    if (!hasMatch) return { hasMatch, result: text };
    if (action === 'reject') return { hasMatch, result: 'reject' };
    const result = regex ? text.replace(regex, replacement) : text.split(pattern).join(replacement);
    return { hasMatch, result };
  }

  globalThis.PromptProtectionRules = Object.freeze({ SCOPES, compileRule, validateRule, applyText });
})();
