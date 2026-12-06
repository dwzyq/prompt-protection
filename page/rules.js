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
    return { pattern: rule.pattern, regex, scopes: scopes.slice(), action: settings.action, replacement: settings.replacement ?? '' };
  }

  function validateRule(rule) { compileRule(rule); }

  // null indicates a policy rejection. Every string, including '', is the resulting prompt.
  function applyText({ pattern, regex, action, replacement }, text) {
    if (action === 'reject') {
      if (regex) regex.lastIndex = 0;
      return (regex ? regex.test(text) : text.includes(pattern)) ? null : text;
    }
    if (regex) return text.replace(regex, replacement);
    return text.replaceAll(pattern, () => replacement);
  }

  globalThis.PromptProtectionRules = Object.freeze({ SCOPES, compileRule, validateRule, applyText });
})();
