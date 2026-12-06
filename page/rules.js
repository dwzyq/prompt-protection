// 同一文件供页面经典脚本和 moejs 中间件加载。保持无 DOM、网络及 Node 依赖。
(() => {
  const SCOPES = Object.freeze(['system', 'developer', 'user', 'assistant', 'tool']);

  function compileRule(rule) {
    if (!rule || typeof rule.pattern !== 'string' || !rule.pattern.length) {
      throw new Error('请输入正则表达式');
    }
    const settings = rule.settings;
    if (!settings || !['mask', 'reject'].includes(settings.action)) throw new Error('请选择脱敏或拒绝');
    if (settings.action === 'mask' && settings.replacement !== undefined && typeof settings.replacement !== 'string') {
      throw new Error('替换文本必须为字符串');
    }
    const scopes = settings.scopes ?? [];
    if (!Array.isArray(scopes) || scopes.some(scope => !SCOPES.includes(scope))) throw new Error('消息角色无效');

    let regex;
    try { regex = new RegExp(rule.pattern, 'gu'); }
    catch (error) { throw new Error('正则表达式无效：' + error.message); }
    return { regex, scopes, action: settings.action, replacement: settings.replacement ?? '' };
  }

  function validateRule(rule) { compileRule(rule); }

  function applyText(compiled, text) {
    const re = compiled.regex;
    re.lastIndex = 0;
    const hasMatch = re.test(text);
    re.lastIndex = 0;
    if (!hasMatch) return { hasMatch, result: text };
    if (compiled.action === 'reject') return { hasMatch, result: 'reject' };
    return { hasMatch, result: text.replace(re, compiled.replacement) };
  }

  function previewRule(rule, testText) { return applyText(compileRule(rule), testText); }

  globalThis.PromptProtectionRules = Object.freeze({ SCOPES, compileRule, validateRule, applyText, previewRule });
})();
