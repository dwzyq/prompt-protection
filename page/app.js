(() => {
  'use strict';

  const el = id => document.getElementById(id);
  const editor = el('editor');
  const confirmDialog = el('confirm');
  const rowMenu = el('row-menu');
  const roleNames = { system: '系统', developer: '开发者', user: '用户', assistant: '助手', tool: '工具' };
  const selected = new Map();

  let core, bridge;
  let rules = [], filteredRules = [], pageRows = [], page = 1, pageSize = 20;
  let sortField = 'createdAt', sortDesc = false;
  let ready = false, busy = false, loaded = false;
  let editBase = null, editConflict = false;
  let pendingAction = null;
  let menuRule = null, menuAnchor = null;
  let toastTimer = null;
  let nextWriteAt = 0;

  function node(tag, text, className) {
    const item = document.createElement(tag);
    if (text !== undefined) item.textContent = text;
    if (className) item.className = className;
    return item;
  }

  function message(id, text, error = false) {
    const target = el(id);
    target.textContent = text;
    target.classList.toggle('is-error', error);
  }

  function showToast(text, tone = 'info') {
    const toast = el('toast');
    el('toast-text').textContent = text;
    toast.dataset.tone = tone;
    toast.hidden = false;
    clearTimeout(toastTimer);
    if (tone !== 'error') {
      toastTimer = setTimeout(() => { toast.hidden = true; }, 3200);
    }
  }

  function report(text, tone = 'info') {
    const isError = tone === 'error';
    showToast(text, tone);
    if (editor.open) message('editor-message', text, isError);
    if (confirmDialog.open) message('confirm-message', text, isError);
  }

  const reason = error => error instanceof Error ? error.message : String(error);
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const visible = rule => rule.deletedAt === undefined && rule.status !== 'archived';
  const roleName = role => roleNames[role] || role;

  function pad2(n) { return String(n).padStart(2, '0'); }

  function formatDate(iso, withTime = false) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '-';
    const base = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    if (!withTime) return base;
    return `${base} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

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
    rules = latest; // 规则快照只读；编辑和批量操作均创建新对象。
    loaded = ready = true;
    const byId = new Map(rules.map(rule => [rule.id, rule]));
    for (const [id, old] of selected) if (!same(old, byId.get(id))) selected.delete(id);
    if (editBase && editor.open) editConflict = !same(editBase, byId.get(editBase.id));
    return byId;
  }

  async function readLatest() {
    try {
      const options = await bridge.options.get();
      const latest = checkedRules(options);
      return { options, latest, byId: adopt(latest) };
    } catch (error) {
      ready = false;
      throw new Error(`读取配置失败，已暂停写入。${reason(error)}`);
    }
  }

  function closeRowMenu(restoreFocus = false) {
    const anchor = menuAnchor;
    rowMenu.hidden = true;
    menuRule = null;
    menuAnchor = null;
    anchor?.setAttribute('aria-expanded', 'false');
    if (restoreFocus) anchor?.focus({ preventScroll: true });
  }

  function openRowMenu(rule, anchor) {
    const wasOpen = menuAnchor === anchor;
    closeRowMenu();
    if (wasOpen) return;
    menuRule = rule;
    menuAnchor = anchor;
    anchor.setAttribute('aria-expanded', 'true');
    rowMenu.hidden = false;
    const rect = anchor.getBoundingClientRect();
    const menuWidth = rowMenu.offsetWidth;
    const menuHeight = rowMenu.offsetHeight;
    const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
    const spaceBelow = window.innerHeight - rect.bottom;
    const top = spaceBelow < menuHeight + 12
      ? Math.max(8, rect.top - menuHeight - 4)
      : rect.bottom + 4;
    rowMenu.style.left = `${left}px`;
    rowMenu.style.top = `${top}px`;
    el('menu-edit').focus({ preventScroll: true });
  }

  function refreshSelection() {
    const count = pageRows.filter(rule => selected.has(rule.id)).length;
    const checkbox = el('check-page');
    checkbox.checked = count > 0 && count === pageRows.length;
    checkbox.indeterminate = count > 0 && count < pageRows.length;
    checkbox.disabled = busy || !ready || !pageRows.length;
    el('pagination-info').textContent = loaded
      ? `共 ${filteredRules.length} 条规则${selected.size ? ` · 已选 ${selected.size} 条` : ''}`
      : '';
    el('bulk').hidden = !selected.size;
    el('selected-count').textContent = String(selected.size);
    for (const id of ['bulk-enable', 'bulk-disable', 'bulk-delete', 'bulk-clear']) {
      el(id).disabled = busy || !ready;
    }
  }

  function cellLabel(text) {
    const label = node('span', text, 'cell-meta-label');
    label.setAttribute('aria-hidden', 'true');
    return label;
  }

  function ruleRow(rule) {
    const enabled = rule.status === 'enabled';
    const isReject = rule.settings.action === 'reject';
    const scopes = rule.settings.scopes ?? [];
    const tr = node('tr');
    tr.dataset.selected = String(selected.has(rule.id));

    // 1. 复选框
    const tdSelect = node('td', undefined, 'col-select');
    const checkbox = node('input', undefined, 'checkbox');
    checkbox.type = 'checkbox';
    checkbox.checked = selected.has(rule.id);
    checkbox.setAttribute('aria-label', `选择规则「${rule.name}」`);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selected.set(rule.id, rule);
      else selected.delete(rule.id);
      tr.dataset.selected = String(checkbox.checked);
      refreshSelection();
    });
    tdSelect.append(checkbox);

    const tdName = node('td', undefined, 'col-name');
    const nameEl = node('span', rule.name, 'cell-name');
    nameEl.title = rule.name;
    tdName.append(nameEl, node('span', `#${rule.id}`, 'cell-id'));

    const tdPattern = node('td', undefined, 'col-pattern');
    const matchSummary = node('div', undefined, 'match-summary');
    const useRegex = rule.settings.useRegex === true;
    const mode = node('span', useRegex ? '正则表达式' : '原文匹配', useRegex ? 'mode-label regex' : 'mode-label');
    const patternEl = node('code', rule.pattern, 'cell-pattern');
    patternEl.title = rule.pattern;
    matchSummary.append(mode, patternEl);
    tdPattern.append(matchSummary);

    const tdAction = node('td', undefined, 'col-action');
    const actionBadge = node('span', isReject ? '拒绝' : '脱敏', isReject ? 'badge badge-destructive' : 'badge');
    if (!isReject) {
      actionBadge.title = rule.settings.replacement ? `替换为：${rule.settings.replacement}` : '删除匹配内容';
    }
    tdAction.append(cellLabel('处理方式'), actionBadge);

    const tdScopes = node('td', undefined, 'col-scopes');
    const scopeText = scopes.length ? scopes.map(roleName).join('、') : '全部角色';
    tdScopes.append(cellLabel('作用范围'), node('span', scopeText, 'cell-scopes'));

    const tdStatus = node('td', undefined, 'col-status');
    const sw = node('button', undefined, 'switch');
    sw.type = 'button';
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', String(enabled));
    sw.setAttribute('aria-label', `规则「${rule.name}」启用状态`);
    const track = node('span', undefined, 'switch-track');
    track.setAttribute('aria-hidden', 'true');
    track.append(node('span', undefined, 'switch-thumb'));
    sw.append(track, node('span', enabled ? '已启用' : '已禁用'));
    sw.addEventListener('click', () => confirmAction([rule], enabled ? 'disabled' : 'enabled'));
    tdStatus.append(sw);

    const tdCreated = node('td', undefined, 'col-created');
    const dateEl = node('span', formatDate(rule.createdAt), 'cell-date');
    dateEl.title = rule.createdAt ? formatDate(rule.createdAt, true) : '未记录创建时间';
    tdCreated.append(cellLabel('创建于'), dateEl);

    const tdActions = node('td', undefined, 'col-actions');
    const menuBtn = node('button', undefined, 'btn btn-ghost btn-icon');
    menuBtn.type = 'button';
    menuBtn.setAttribute('aria-label', `打开规则「${rule.name}」的操作菜单`);
    menuBtn.setAttribute('aria-controls', rowMenu.id);
    menuBtn.setAttribute('aria-expanded', 'false');
    menuBtn.append(el('row-menu-icon').content.cloneNode(true));
    menuBtn.addEventListener('click', event => {
      event.stopPropagation();
      openRowMenu(rule, menuBtn);
    });
    tdActions.append(menuBtn);

    tr.setAttribute('role', 'row');
    const cells = [tdSelect, tdName, tdPattern, tdAction, tdScopes, tdStatus, tdCreated, tdActions];
    for (const cell of cells) cell.setAttribute('role', 'cell');
    tr.append(...cells);
    return tr;
  }

  function compareRules(a, b) {
    const dir = sortDesc ? -1 : 1;
    if (sortField === 'name') {
      const diff = a.name.localeCompare(b.name, 'zh-CN');
      if (diff !== 0) return diff * dir;
    } else {
      const ta = a.createdAt ? Date.parse(a.createdAt) : 0;
      const tb = b.createdAt ? Date.parse(b.createdAt) : 0;
      if (ta !== tb) return (ta - tb) * dir;
    }
    return (a.id - b.id) * dir;
  }

  function render() {
    const query = el('search').value.trim().toLocaleLowerCase();
    filteredRules = rules
      .filter(rule => visible(rule) && (!query || rule.name.toLocaleLowerCase().includes(query)))
      .sort(compareRules);
    renderPage();
  }

  function renderPage() {
    const pages = Math.max(1, Math.ceil(filteredRules.length / pageSize));
    page = Math.min(Math.max(1, page), pages);
    pageRows = filteredRules.slice((page - 1) * pageSize, page * pageSize);

    const tbody = el('rules');
    if (pageRows.length) {
      tbody.replaceChildren(...pageRows.map(ruleRow));
    } else {
      let title, detail;
      if (!loaded) {
        title = busy ? '正在读取规则…' : '暂时无法读取规则';
        if (!busy) detail = '点击页面顶部的「刷新」重试。';
      } else if (rules.some(visible)) {
        title = '没有匹配的规则';
        detail = '可更换关键词，或清空搜索框。';
      } else {
        title = '还没有提示保护规则';
        detail = '点击「创建规则」添加要脱敏或拦截的内容。';
      }
      const tr = node('tr', undefined, 'placeholder-row');
      const td = node('td', undefined, 'empty-cell');
      tr.setAttribute('role', 'row');
      td.setAttribute('role', 'cell');
      td.colSpan = tbody.closest('table').tHead.rows[0].cells.length;
      td.append(node('p', title, 'empty-title'));
      if (detail) td.append(node('p', detail, 'empty-detail'));
      tr.append(td);
      tbody.replaceChildren(tr);
    }
    syncControls();
  }

  function syncControls() {
    closeRowMenu();
    const pages = Math.max(1, Math.ceil(filteredRules.length / pageSize));
    const tbody = el('rules');
    tbody.setAttribute('aria-busy', String(busy));
    for (const control of tbody.querySelectorAll('input, button')) control.disabled = busy || !ready;
    el('page-status').textContent = loaded ? `${page} / ${pages}` : '—';
    el('first').disabled = el('prev').disabled = page <= 1 || busy;
    el('next').disabled = page >= pages || busy;
    el('page-size').disabled = el('sort-order').disabled = busy;

    el('create').disabled = !ready || busy;
    el('refresh').disabled = busy;
    refreshSelection();

    el('fields').disabled = busy;
    syncReplacementDisabled();
    el('save').disabled = busy || !ready || editConflict;
    el('editor-refresh').hidden = ready;
    el('editor-refresh').disabled = busy;
    el('remove').disabled = busy || !ready || !pendingAction;
    el('keep').disabled = el('cancel').disabled = el('editor-close').disabled = el('confirm-close').disabled = busy;
  }

  async function run(operation) {
    if (busy) return;
    busy = true;
    if (loaded) syncControls();
    else renderPage();
    try { await operation(); }
    catch (error) { report(reason(error), 'error'); }
    finally { busy = false; render(); }
  }

  function buildScopes() {
    const labels = core.SCOPES.map(scope => {
      const label = node('label', undefined, 'scope-cell');
      const checkbox = node('input', undefined, 'checkbox');
      checkbox.type = 'checkbox';
      checkbox.value = scope;
      label.append(checkbox, node('span', roleName(scope)));
      return label;
    });
    el('scopes').replaceChildren(...labels);
  }

  function refresh(silent = false) {
    run(async () => {
      ready = false;
      if (!silent) showToast('正在读取宿主配置…', 'info');
      bridge = globalThis.magpie;
      if (!bridge) throw new Error('未连接宿主桥接，请在 Magpie 窗口中打开此页面。');
      await bridge.ready;
      if (!core) {
        const shared = globalThis.PromptProtectionRules;
        if (!shared || typeof shared.validateRule !== 'function' || !Array.isArray(shared.SCOPES)) {
          throw new Error('规则核心加载失败，请重新打开页面。');
        }
        core = shared;
        buildScopes();
      }
      await readLatest();
      if (editConflict) report('这条规则已被其他窗口更改或删除。草稿已保留，请复制需要的内容并重新打开规则。', 'error');
      else if (!silent) showToast('已读取最新规则配置', 'ok');
    });
  }

  // 每次写入前先等待限流间隔，再读完整选项，尽量缩短读写之间的窗口。
  async function commit(originals, transform, done) {
    if (!ready || busy) return;
    await run(async () => {
      const wait = nextWriteAt - performance.now();
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, Math.ceil(wait)));
      const { options, latest, byId } = await readLatest();
      const changed = originals.find(old => !same(old, byId.get(old.id)));
      if (changed) {
        if (confirmDialog.open) pendingAction = null;
        throw new Error(`规则「${changed.name}」已被其他窗口更改或删除，本次操作已取消。请查看最新列表后再操作。`);
      }
      const next = transform(latest);
      if (next !== latest) {
        try {
          nextWriteAt = performance.now() + 1050;
          const saved = await bridge.options.set({ ...options, rules: next });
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

  function confirmAction(targets, kind) {
    if (!targets.length || busy || !ready) return;
    const deleting = kind === 'delete';
    const verb = deleting ? '删除' : kind === 'enabled' ? '启用' : '禁用';
    const bulk = targets.length > 1;
    const subject = bulk ? `${targets.length} 条已选规则` : `规则“${targets[0].name}”`;
    pendingAction = { targets, kind, verb };
    el('confirm-title').textContent = bulk ? `${verb}所选规则` : deleting ? '删除提示保护规则' : '更新规则状态';
    el('confirm-text').textContent = `确定${verb}${subject}吗？${deleting ? '此操作不可撤销。' : ''}`;
    el('remove').textContent = verb;
    el('remove').className = deleting ? 'btn btn-destructive' : 'btn btn-primary';
    message('confirm-message', '');
    syncControls();
    confirmDialog.showModal();
  }

  function applyPendingAction() {
    if (!pendingAction) return;
    const { targets, kind, verb } = pendingAction;
    const ids = new Set(targets.map(rule => rule.id));
    commit(targets, latest => {
      if (targets.every(rule => rule.status === kind)) return latest;
      const patch = kind === 'delete' ? { deletedAt: new Date().toISOString() } : { status: kind };
      return latest.map(rule => ids.has(rule.id) ? { ...rule, ...patch } : rule);
    }, () => {
      for (const id of ids) selected.delete(id);
      confirmDialog.close();
      const notice = kind === 'delete' ? '提示保护规则已删除' : '规则状态已更新';
      report(targets.length > 1 ? `已${verb}所选规则` : notice, 'ok');
    });
  }

  function draft() {
    const action = el('action').value;
    const settings = {
      ...editBase?.settings,
      action,
      useRegex: el('use-regex').checked,
      scopes: Array.from(el('scopes').querySelectorAll('input:checked'), checkbox => checkbox.value),
    };
    if (action === 'mask') settings.replacement = el('replacement').value;
    else delete settings.replacement;

    return {
      ...editBase,
      id: editBase?.id ?? 1,
      name: el('name').value.trim(),
      pattern: el('pattern').value,
      status: editBase?.status ?? 'enabled',
      settings,
    };
  }

  function syncReplacementDisabled() {
    el('replacement').disabled = busy || el('action').value !== 'mask';
  }

  function syncMatchHint() {
    const regex = el('use-regex').checked;
    el('pattern').placeholder = regex ? '输入正则表达式，不需要 /…/ 定界符' : '可粘贴完整的多行文本';
    el('pattern-help').textContent = regex
      ? '使用 JavaScript 正则表达式，全局匹配（gu）。'
      : '按原文匹配，区分大小写、空格和换行。';
  }

  function openEditor(rule = null) {
    closeRowMenu();
    editBase = rule;
    editConflict = false;
    const isEdit = !!rule;
    el('editor-title').textContent = isEdit ? '编辑提示保护规则' : '创建提示保护规则';
    el('editor-desc').textContent = isEdit ? `规则 #${rule.id}` : '创建后默认启用。';
    el('save').textContent = isEdit ? '保存修改' : '创建规则';

    el('name').value = rule?.name ?? '';
    el('pattern').value = rule?.pattern ?? '';
    el('use-regex').checked = rule?.settings.useRegex === true;
    syncMatchHint();
    el('action').value = rule?.settings.action ?? 'mask';
    el('replacement').value = rule?.settings.replacement ?? '';
    const scopes = isEdit ? (rule.settings.scopes ?? []) : [];
    for (const checkbox of el('scopes').querySelectorAll('input')) {
      checkbox.checked = scopes.includes(checkbox.value);
    }
    message('editor-message', '');
    syncControls();
    editor.showModal();
    el('name').focus();
  }

  function saveDraft() {
    const rule = draft(), base = editBase;
    try {
      if (!rule.name) {
        el('name').focus();
        throw new Error('请输入名称');
      }
      if (!rule.pattern) {
        el('pattern').focus();
        throw new Error('请输入匹配内容');
      }
      core.validateRule(rule);
    } catch (error) {
      message('editor-message', reason(error), true);
      return;
    }
    commit(base ? [base] : [], latest => {
      if (latest.some(item => !item.deletedAt && item.id !== base?.id && item.name.trim() === rule.name)) {
        throw new Error('已有同名规则，请使用其他名称。');
      }
      if (base) return same(base, rule) ? latest : latest.map(item => item.id === base.id ? rule : item);
      const id = latest.reduce((max, item) => Math.max(max, item.id), 0) + 1;
      if (!Number.isSafeInteger(id)) throw new Error('规则 ID 已达上限。');
      return [...latest, { ...rule, id, createdAt: new Date().toISOString() }];
    }, () => {
      editor.close();
      selected.clear();
      report(base ? '提示保护规则已更新' : '提示保护规则已创建', 'ok');
    });
  }

  // 事件绑定（全部通过 addEventListener，符合 Magpie CSP 无内联脚本要求）
  el('refresh').addEventListener('click', () => refresh(false));
  el('editor-refresh').addEventListener('click', () => refresh(false));
  el('create').addEventListener('click', () => openEditor(null));
  el('search').addEventListener('input', () => { page = 1; selected.clear(); render(); });

  el('sort-order').addEventListener('change', event => {
    const [field, direction] = event.target.value.split(':');
    sortField = field;
    sortDesc = direction === 'desc';
    render();
  });

  el('page-size').addEventListener('change', event => {
    pageSize = Number(event.target.value) || 20;
    page = 1;
    selected.clear();
    renderPage();
  });

  el('first').addEventListener('click', () => { page = 1; renderPage(); });
  el('prev').addEventListener('click', () => { page--; renderPage(); });
  el('next').addEventListener('click', () => { page++; renderPage(); });

  function syncRowSelection() {
    const rows = el('rules').rows;
    pageRows.forEach((rule, i) => {
      const checked = selected.has(rule.id);
      rows[i].dataset.selected = String(checked);
      rows[i].querySelector('input').checked = checked;
    });
    refreshSelection();
  }

  el('check-page').addEventListener('change', event => {
    for (const rule of pageRows) {
      if (event.target.checked) selected.set(rule.id, rule);
      else selected.delete(rule.id);
    }
    syncRowSelection();
  });

  el('bulk-clear').addEventListener('click', () => { selected.clear(); syncRowSelection(); });
  el('bulk-enable').addEventListener('click', () => confirmAction([...selected.values()], 'enabled'));
  el('bulk-disable').addEventListener('click', () => confirmAction([...selected.values()], 'disabled'));
  el('bulk-delete').addEventListener('click', () => confirmAction([...selected.values()], 'delete'));

  el('menu-edit').addEventListener('click', () => {
    const target = menuRule;
    closeRowMenu(true);
    if (target) openEditor(target);
  });
  el('menu-delete').addEventListener('click', () => {
    const target = menuRule;
    closeRowMenu(true);
    if (target) confirmAction([target], 'delete');
  });

  function dismissMenuOutside(event) {
    if (menuAnchor && !rowMenu.contains(event.target) && !menuAnchor.contains(event.target)) closeRowMenu();
  }
  document.addEventListener('click', dismissMenuOutside);
  document.addEventListener('focusin', dismissMenuOutside);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menuAnchor) {
      event.preventDefault();
      closeRowMenu(true);
    }
  });
  window.addEventListener('resize', () => closeRowMenu());
  window.addEventListener('scroll', () => closeRowMenu(), true);
  el('toast-close').addEventListener('click', () => {
    clearTimeout(toastTimer);
    el('toast').hidden = true;
  });

  el('keep').addEventListener('click', () => confirmDialog.close());
  el('confirm-close').addEventListener('click', () => { if (!busy) confirmDialog.close(); });
  el('remove').addEventListener('click', applyPendingAction);

  el('cancel').addEventListener('click', () => editor.close());
  el('editor-close').addEventListener('click', () => { if (!busy) editor.close(); });
  el('action').addEventListener('change', syncReplacementDisabled);
  el('use-regex').addEventListener('change', syncMatchHint);
  el('save').addEventListener('click', saveDraft);

  for (const dialog of [editor, confirmDialog]) {
    dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  }
  editor.addEventListener('close', () => { editBase = null; editConflict = false; });
  confirmDialog.addEventListener('close', () => { pendingAction = null; });

  refresh(true);
})();
