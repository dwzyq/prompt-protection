(() => {
  'use strict';

  const el = id => document.getElementById(id);
  const editor = el('editor');
  const confirmDialog = el('confirm');
  const pageSize = 20;
  let previewTimer;
  const roleNames = { system: '系统', developer: '开发者', user: '用户', assistant: '助手', tool: '工具' };
  const selected = new Map();
  let core, bridge;
  let rules = [], pageRows = [], page = 1;
  let ready = false, busy = false, loaded = false;
  let editBase = null, editConflict = false, confirmTargets = [];
  let nextWriteAt = 0;

  function node(tag, text, className) {
    const item = document.createElement(tag);
    if (text !== undefined) item.textContent = text;
    if (className) item.className = className;
    return item;
  }

  function message(id, text, error = false) {
    el(id).textContent = text;
    el(id).classList.toggle('is-error', error);
  }

  function report(text, error = false) {
    message('notice', text, error);
    if (editor.open) message('editor-message', text, error);
    if (confirmDialog.open) message('confirm-message', text, error);
  }

  const reason = error => error instanceof Error ? error.message : String(error);
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const visible = rule => rule.deletedAt === undefined && rule.status !== 'archived';
  const roleName = role => roleNames[role] || role;

  // 桥接传输的是 JSON。比较扩展字段，但不把对象键的排列变化算作编辑。
  function same(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && same(a[key], b[key]));
  }

  function checkedRules(options) {
    if (!record(options)) throw new Error('插件选项应为对象。');
    if (!Object.hasOwn(options, 'rules')) return [];
    if (!Array.isArray(options.rules)) throw new Error('rules 应为数组。');
    const ids = new Set(), names = new Set();
    for (const [index, rule] of options.rules.entries()) {
      try {
        if (!record(rule) || !Number.isSafeInteger(rule.id) || rule.id < 1 || ids.has(rule.id)) throw new Error('ID 无效或重复。');
        ids.add(rule.id);
        if (typeof rule.name !== 'string' || !rule.name.trim() || (rule.description != null && typeof rule.description !== 'string')) throw new Error('名称或说明无效。');
        if (!['enabled', 'disabled', 'archived'].includes(rule.status)) throw new Error('状态无效。');
        if (Object.hasOwn(rule, 'deletedAt') && (typeof rule.deletedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(rule.deletedAt) || !Number.isFinite(Date.parse(rule.deletedAt)))) throw new Error('删除时间无效。');
        core.validateRule(rule);
        if (!rule.deletedAt) {
          if (names.has(rule.name.trim())) throw new Error('名称重复。');
          names.add(rule.name.trim());
        }
      } catch (error) {
        throw new Error(`第 ${index + 1} 条规则的配置有误：${reason(error)}`);
      }
    }
    return options.rules;
  }

  function adopt(latest) {
    rules = structuredClone(latest);
    loaded = ready = true;
    const byId = new Map(rules.map(rule => [rule.id, rule]));
    for (const [id, old] of selected) if (!same(old, byId.get(id))) selected.delete(id);
    if (editBase && editor.open) editConflict = !same(editBase, byId.get(editBase.id));
  }

  async function readLatest() {
    try {
      const options = await bridge.options.get();
      const latest = checkedRules(options);
      adopt(latest);
      return { options, latest };
    } catch (error) {
      ready = false;
      throw new Error(`读取配置失败，已暂停写入。${reason(error)}`);
    }
  }

  function refreshSelection() {
    const count = pageRows.filter(rule => selected.has(rule.id)).length;
    const checkbox = el('check-page');
    checkbox.checked = count > 0 && count === pageRows.length;
    checkbox.indeterminate = count > 0 && count < pageRows.length;
    checkbox.disabled = busy || !ready || !pageRows.length;
    el('bulk').hidden = !selected.size;
    el('selected-count').textContent = `已选 ${selected.size} 条`;
    for (const id of ['bulk-enable', 'bulk-disable', 'bulk-delete']) el(id).disabled = busy || !ready;
  }

  function rowButton(text, rule, click, className) {
    const button = node('button', text, className);
    button.type = 'button';
    button.setAttribute('aria-label', `${text}规则「${rule.name}」`);
    button.disabled = busy || !ready;
    button.addEventListener('click', click);
    return button;
  }

  function ruleRow(rule) {
    const row = node('li', undefined, 'rule');
    const checkbox = node('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selected.has(rule.id);
    checkbox.disabled = busy || !ready;
    checkbox.setAttribute('aria-label', `选择规则「${rule.name}」`);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selected.set(rule.id, rule);
      else selected.delete(rule.id);
      refreshSelection();
    });
    const details = node('div'), title = node('div', undefined, 'rule-title');
    const enabled = rule.status === 'enabled';
    title.append(node('strong', rule.name), node('span', enabled ? '已启用' : '已禁用', enabled ? 'badge on' : 'badge'));
    const { action, scopes } = rule.settings;
    const roles = scopes?.length ? scopes.map(roleName).join('、') : '全部角色';
    details.append(title, node('p', `#${rule.id} · ${action === 'mask' ? '遮盖' : '拒绝'} · ${roles}`, 'meta'));
    if (rule.description) details.append(node('p', rule.description, 'description'));
    details.append(node('code', rule.pattern, 'expression'));
    const actions = node('div', undefined, 'actions');
    actions.append(rowButton('编辑', rule, () => openEditor(rule)),
      rowButton(enabled ? '禁用' : '启用', rule, () => changeStatus([rule], enabled ? 'disabled' : 'enabled')),
      rowButton('删除', rule, () => askDelete([rule]), 'danger'));
    row.append(checkbox, details, actions);
    return row;
  }

  function render() {
    const query = el('search').value.trim().toLocaleLowerCase();
    const filtered = rules.filter(rule => visible(rule) && rule.name.toLocaleLowerCase().includes(query)).sort((a, b) => b.id - a.id);
    const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
    page = Math.min(Math.max(1, page), pages);
    pageRows = filtered.slice((page - 1) * pageSize, page * pageSize);
    el('rules').replaceChildren(...pageRows.map(ruleRow));
    el('empty').hidden = !loaded || !!filtered.length;
    el('empty').textContent = query ? '没有名称匹配的规则。' : '暂无规则，可新建一条规则。';
    el('total').textContent = loaded ? `共 ${filtered.length} 条规则` : '';
    el('page-number').textContent = loaded ? `第 ${page} / ${pages} 页` : '';
    el('prev').disabled = page <= 1 || busy;
    el('next').disabled = page >= pages || busy;
    el('create').disabled = !ready || busy;
    el('refresh').disabled = busy;
    refreshSelection();
    el('fields').disabled = busy;
    el('save').disabled = busy || !ready || editConflict;
    el('editor-refresh').hidden = ready;
    el('editor-refresh').disabled = busy;
    el('remove').disabled = busy || !ready || !confirmTargets.length;
    el('keep').disabled = el('cancel').disabled = busy;
  }

  async function run(operation) {
    if (busy) return;
    busy = true;
    render();
    try { await operation(); }
    catch (error) { report(reason(error), true); }
    finally { busy = false; render(); }
  }

  function buildScopes() {
    const labels = core.SCOPES.map(scope => {
      const label = node('label', undefined, 'check');
      const checkbox = node('input');
      checkbox.type = 'checkbox';
      checkbox.value = scope;
      label.append(checkbox, node('span', roleName(scope)));
      return label;
    });
    el('scopes').replaceChildren(...labels);
  }

  function refresh() {
    run(async () => {
      ready = false;
      report('正在读取宿主配置…');
      bridge = globalThis.magpie;
      if (!bridge) throw new Error('未连接宿主桥接，请在插件管理页面中打开。');
      await bridge.ready;
      if (!core) {
        const shared = globalThis.PromptProtectionRules;
        if (!shared || typeof shared.validateRule !== 'function' || typeof shared.previewRule !== 'function' || !Array.isArray(shared.SCOPES)) throw new Error('规则核心加载失败，请重新打开页面。');
        core = shared;
        buildScopes();
      }
      await readLatest();
      if (editConflict) report('这条规则已被其他窗口更改或删除。草稿已保留，请复制需要的内容并重新打开规则。', true);
      else report('已读取最新配置。');
    });
  }

  // 每次写入前先等待限流间隔，再读完整选项，尽量缩短读写之间的窗口。
  async function commit(originals, transform, done) {
    if (!ready || busy) return;
    await run(async () => {
      report('正在保存…');
      const wait = nextWriteAt - performance.now();
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, Math.ceil(wait)));
      const { options, latest } = await readLatest();
      const byId = new Map(latest.map(rule => [rule.id, rule]));
      const changed = originals.find(old => !same(old, byId.get(old.id)));
      if (changed) {
        if (confirmDialog.open) confirmTargets = [];
        throw new Error(`规则「${changed.name}」已被其他窗口更改或删除，本次操作已取消。请查看最新列表后再操作。`);
      }
      const next = transform(latest);
      if (next !== latest) {
        try {
          nextWriteAt = performance.now() + 1050;
          const saved = await bridge.options.set({ ...options, rules: next });
          // 部分桥接实现不返回选项；再次读取，绝不以草稿替代宿主快照。
          const actual = saved === undefined ? await bridge.options.get() : saved;
          const stored = checkedRules(actual);
          if (!same(next, stored)) throw new Error('宿主返回的规则与提交内容不同。');
          adopt(stored);
        } catch (error) {
          ready = false;
          throw new Error(`未能确认保存结果，请重读配置后再操作。${reason(error)}`);
        }
      }
      done();
    });
  }

  let pendingStatus = null;

  function changeStatus(targets, status) {
    if (!targets.length || busy || !ready) return;
    pendingStatus = status;
    confirmTargets = targets;
    const verb = status === 'enabled' ? '启用' : '禁用';
    el('confirm-title').textContent = `${verb}规则？`;
    el('confirm-text').textContent = `${verb}${targets.length === 1 ? `「${targets[0].name}」` : `选中的 ${targets.length} 条规则`}，对后续请求生效。`;
    el('remove').textContent = `确认${verb}`;
    el('remove').className = 'primary';
    message('confirm-message', '');
    render();
    confirmDialog.showModal();
  }

  function saveStatus(targets, status) {
    const ids = new Set(targets.map(rule => rule.id));
    commit(targets, latest => {
      if (targets.every(rule => rule.status === status)) return latest;
      return latest.map(rule => ids.has(rule.id) ? { ...rule, status } : rule);
    }, () => {
      for (const id of ids) selected.delete(id);
      confirmDialog.close();
      report(`已${status === 'enabled' ? '启用' : '禁用'} ${ids.size} 条规则。`);
    });
  }

  function askDelete(targets) {
    if (!targets.length || busy || !ready) return;
    confirmTargets = targets;
    pendingStatus = null;
    el('confirm-title').textContent = '删除规则？';
    el('remove').textContent = '确认删除';
    el('remove').className = 'destructive';
    const subject = targets.length === 1 ? `规则「${targets[0].name}」` : `选中的 ${targets.length} 条规则`;
    el('confirm-text').textContent = `删除${subject}后将停止匹配，并从列表中隐藏。`;
    message('confirm-message', '');
    render();
    confirmDialog.showModal();
  }

  function removeRules() {
    const targets = confirmTargets;
    if (!targets.length) return;
    const ids = new Set(targets.map(rule => rule.id));
    commit(targets, latest => {
      const deletedAt = new Date().toISOString();
      return latest.map(rule => ids.has(rule.id) ? { ...rule, deletedAt } : rule);
    }, () => {
      confirmDialog.close();
      report(`已删除 ${targets.length} 条规则。`);
    });
  }

  function draft() {
    return {
      ...editBase, id: editBase?.id ?? 1, name: el('name').value.trim(),
      description: el('description').value, pattern: el('pattern').value, status: editBase?.status ?? 'disabled',
      settings: { ...editBase?.settings, action: el('action').value, replacement: el('replacement').value,
        scopes: Array.from(el('scopes').querySelectorAll('input:checked'), checkbox => checkbox.value) }
    };
  }

  function resetPreview() {
    el('replacement-label').hidden = el('action').value !== 'mask';
    el('match').textContent = '待预览';
    el('match').classList.remove('on');
    el('result').textContent = '';
    el('result').hidden = true;
  }

  function openEditor(rule = null) {
    editBase = rule;
    editConflict = false;
    el('editor-title').textContent = rule ? `编辑规则 #${rule.id}` : '新建规则';
    for (const key of ['name', 'description', 'pattern']) el(key).value = rule?.[key] ?? '';
    el('action').value = rule?.settings.action ?? 'mask';
    el('replacement').value = rule?.settings.replacement ?? '[MASKED]';
    const scopes = rule ? (rule.settings.scopes ?? []) : ['user'];
    for (const checkbox of el('scopes').querySelectorAll('input')) checkbox.checked = scopes.includes(checkbox.value);
    el('sample').value = '';
    resetPreview();
    message('editor-message', '');
    render();
    editor.showModal();
    el('name').focus();
  }

  function preview() {
    const rule = draft();
    try {
      core.validateRule(rule);
      const { hasMatch, result } = core.previewRule(rule, el('sample').value);
      el('match').textContent = hasMatch ? (rule.settings.action === 'reject' ? '已命中 · 拒绝' : '已命中 · 遮盖') : '未命中';
      el('match').classList.toggle('on', hasMatch);
      el('result').textContent = result === '' || result == null ? '（空结果）' : result;
    } catch (error) {
      el('match').textContent = '无法预览';
      el('match').classList.remove('on');
      el('result').textContent = reason(error);
    }
    el('result').hidden = false;
  }

  function saveDraft() {
    const rule = draft(), base = editBase;
    try {
      if (!rule.name) {
        el('name').focus();
        throw new Error('请填写规则名称。');
      }
      core.validateRule(rule);
    } catch (error) {
      message('editor-message', reason(error), true);
      return;
    }
    commit(base ? [base] : [], latest => {
      if (latest.some(item => !item.deletedAt && item.id !== base?.id && item.name.trim() === rule.name)) throw new Error('已有同名规则，请使用其他名称。');
      if (base) return same(base, rule) ? latest : latest.map(item => item.id === base.id ? rule : item);
      const id = latest.reduce((max, item) => Math.max(max, item.id), 0) + 1;
      if (!Number.isSafeInteger(id)) throw new Error('规则 ID 已达上限。');
      return [...latest, { ...rule, id }];
    }, () => {
      editor.close();
      report(`已保存规则「${rule.name}」。`);
    });
  }

  el('refresh').addEventListener('click', refresh);
  el('editor-refresh').addEventListener('click', refresh);
  el('create').addEventListener('click', () => openEditor());
  el('search').addEventListener('input', () => { page = 1; selected.clear(); render(); });
  el('prev').addEventListener('click', () => { page--; render(); });
  el('next').addEventListener('click', () => { page++; render(); });
  el('check-page').addEventListener('change', event => {
    for (const rule of pageRows) {
      if (event.target.checked) selected.set(rule.id, rule);
      else selected.delete(rule.id);
    }
    render();
  });
  el('bulk-enable').addEventListener('click', () => changeStatus([...selected.values()], 'enabled'));
  el('bulk-disable').addEventListener('click', () => changeStatus([...selected.values()], 'disabled'));
  el('bulk-delete').addEventListener('click', () => askDelete([...selected.values()]));
  el('keep').addEventListener('click', () => confirmDialog.close());
  el('remove').addEventListener('click', () => {
    if (pendingStatus) saveStatus(confirmTargets, pendingStatus);
    else removeRules();
  });
  el('cancel').addEventListener('click', () => editor.close());
  el('fields').addEventListener('input', () => {
    clearTimeout(previewTimer);
    resetPreview();
    if (el('pattern').value && el('sample').value) previewTimer = setTimeout(preview, 250);
  });
  el('preview-run').addEventListener('click', () => { clearTimeout(previewTimer); preview(); });
  el('save').addEventListener('click', saveDraft);
  for (const dialog of [editor, confirmDialog]) dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  editor.addEventListener('close', () => { editBase = null; editConflict = false; });
  confirmDialog.addEventListener('close', () => { confirmTargets = []; });
  refresh();
})();
