(() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const el = id => document.getElementById(id);
  const editor = el('editor');
  const confirmDialog = el('confirm');
  const rowMenu = el('row-menu');
  const roleNames = { system: '系统', developer: '开发者', user: '用户', assistant: '助手', tool: '工具' };
  const selected = new Map();

  let core, bridge;
  let rules = [], pageRows = [], page = 1, pageSize = 20;
  let sortField = 'createdAt', sortDesc = true;
  let ready = false, busy = false, loaded = false;
  let editBase = null, editConflict = false;
  let confirmTargets = [], pendingStatus = null;
  let menuRule = null, menuAnchor = null;
  let previewTimer = null, toastTimer = null;
  let nextWriteAt = 0;

  function node(tag, text, className) {
    const item = document.createElement(tag);
    if (text !== undefined) item.textContent = text;
    if (className) item.className = className;
    return item;
  }

  function svgIcon(paths) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ico');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const def of paths) {
      const shape = document.createElementNS(SVG_NS, def.tag);
      for (const [k, v] of Object.entries(def.attrs)) shape.setAttribute(k, v);
      svg.append(shape);
    }
    return svg;
  }

  function dotsIcon() {
    return svgIcon([
      { tag: 'circle', attrs: { cx: '12', cy: '5', r: '1.2', fill: 'currentColor' } },
      { tag: 'circle', attrs: { cx: '12', cy: '12', r: '1.2', fill: 'currentColor' } },
      { tag: 'circle', attrs: { cx: '12', cy: '19', r: '1.2', fill: 'currentColor' } },
    ]);
  }

  function checkCircleIcon() {
    return svgIcon([
      { tag: 'circle', attrs: { cx: '12', cy: '12', r: '10' } },
      { tag: 'path', attrs: { d: 'm9 12 2 2 4-4' } },
    ]);
  }

  function alertCircleIcon() {
    return svgIcon([
      { tag: 'circle', attrs: { cx: '12', cy: '12', r: '10' } },
      { tag: 'path', attrs: { d: 'M12 8v4' } },
      { tag: 'path', attrs: { d: 'M12 16h.01' } },
    ]);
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
    const mode = tone === true ? 'error' : tone === false ? 'info' : tone;
    const isError = mode === 'error';
    showToast(text, mode);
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

  function closeRowMenu() {
    rowMenu.hidden = true;
    menuRule = null;
    menuAnchor = null;
  }

  function openRowMenu(rule, anchor) {
    if (!rowMenu.hidden && menuRule && menuRule.id === rule.id) {
      closeRowMenu();
      return;
    }
    menuRule = rule;
    menuAnchor = anchor;
    rowMenu.hidden = false;
    const rect = anchor.getBoundingClientRect();
    const menuWidth = 156;
    const menuHeight = rowMenu.offsetHeight || 88;
    const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
    const spaceBelow = window.innerHeight - rect.bottom;
    const top = spaceBelow < menuHeight + 12
      ? Math.max(8, rect.top - menuHeight - 4)
      : rect.bottom + 4;
    rowMenu.style.left = `${left}px`;
    rowMenu.style.top = `${top}px`;
  }

  function refreshSelection() {
    const count = pageRows.filter(rule => selected.has(rule.id)).length;
    const checkbox = el('check-page');
    checkbox.checked = count > 0 && count === pageRows.length;
    checkbox.indeterminate = count > 0 && count < pageRows.length;
    checkbox.disabled = busy || !ready || !pageRows.length;
    el('bulk').hidden = !selected.size;
    el('selected-count').textContent = String(selected.size);
    for (const id of ['bulk-enable', 'bulk-disable', 'bulk-delete', 'bulk-clear']) {
      el(id).disabled = busy || !ready;
    }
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
    checkbox.disabled = busy || !ready;
    checkbox.setAttribute('aria-label', `选择规则「${rule.name}」`);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selected.set(rule.id, rule);
      else selected.delete(rule.id);
      tr.dataset.selected = String(checkbox.checked);
      refreshSelection();
      updatePaginationInfo(lastFilteredTotal);
    });
    tdSelect.append(checkbox);

    // 2. 名称
    const tdName = node('td', undefined, 'col-name');
    const nameEl = node('div', rule.name, 'cell-name');
    nameEl.title = rule.name;
    tdName.append(nameEl);

    // 3. 描述
    const tdDesc = node('td', undefined, 'col-desc');
    const descEl = node('div', rule.description || '-', 'cell-desc');
    if (rule.description) descEl.title = rule.description;
    tdDesc.append(descEl);

    // 4. 匹配规则
    const tdPattern = node('td', undefined, 'col-pattern');
    const patternEl = node('div', rule.pattern, 'cell-pattern');
    patternEl.title = rule.pattern;
    tdPattern.append(patternEl);

    // 5. 处理方式
    const tdAction = node('td', undefined, 'col-action');
    const actionBadge = node('span', isReject ? '拒绝' : '脱敏', `badge ${isReject ? 'badge-destructive' : 'badge-secondary'}`);
    if (!isReject && rule.settings.replacement) {
      actionBadge.title = `替换为：${rule.settings.replacement}`;
    }
    tdAction.append(actionBadge);

    // 6. 作用范围（对齐 AxonHub Badge variant='outline' 显示数量，悬停显示详情）
    const tdScopes = node('td', undefined, 'col-scopes');
    const scopeBadge = node('span', String(scopes.length), 'badge badge-outline');
    scopeBadge.title = scopes.length ? scopes.map(roleName).join('、') : '全部角色';
    tdScopes.append(scopeBadge);

    // 7. 状态开关
    const tdStatus = node('td', undefined, 'col-status');
    const sw = node('button', undefined, 'switch');
    sw.type = 'button';
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', String(enabled));
    sw.setAttribute('aria-label', `${enabled ? '禁用' : '启用'}规则「${rule.name}」`);
    sw.disabled = busy || !ready;
    sw.append(node('span', undefined, 'switch-thumb'));
    sw.addEventListener('click', () => changeStatus([rule], enabled ? 'disabled' : 'enabled'));
    tdStatus.append(sw);

    // 8. 创建时间
    const tdCreated = node('td', undefined, 'col-created');
    const dateEl = node('div', formatDate(rule.createdAt, false), 'cell-date');
    dateEl.title = rule.createdAt ? formatDate(rule.createdAt, true) : `#${rule.id}`;
    tdCreated.append(dateEl);

    // 9. 操作（三点菜单）
    const tdActions = node('td', undefined, 'col-actions');
    const menuBtn = node('button', undefined, 'btn btn-ghost btn-icon');
    menuBtn.type = 'button';
    menuBtn.setAttribute('aria-label', `打开规则「${rule.name}」的操作菜单`);
    menuBtn.disabled = busy || !ready;
    menuBtn.append(dotsIcon());
    menuBtn.addEventListener('click', event => {
      event.stopPropagation();
      openRowMenu(rule, menuBtn);
    });
    tdActions.append(menuBtn);

    tr.append(tdSelect, tdName, tdDesc, tdPattern, tdAction, tdScopes, tdStatus, tdCreated, tdActions);
    return tr;
  }

  let lastFilteredTotal = 0;

  function updatePaginationInfo(totalCount) {
    el('pagination-info').textContent = loaded
      ? `已选 ${selected.size} 行，当前显示 ${pageRows.length} 条（共 ${totalCount} 条）`
      : '';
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

  function updateSortHeaders() {
    for (const btn of [el('sort-name'), el('sort-created')]) {
      const indicator = btn.querySelector('.sort-indicator');
      if (btn.dataset.sort === sortField) {
        indicator.textContent = sortDesc ? '↓' : '↑';
      } else {
        indicator.textContent = '↕';
      }
    }
  }

  function render() {
    closeRowMenu();
    const query = el('search').value.trim().toLocaleLowerCase();
    const filtered = rules
      .filter(rule => visible(rule) && (!query || rule.name.toLocaleLowerCase().includes(query)))
      .sort(compareRules);

    lastFilteredTotal = filtered.length;
    const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
    page = Math.min(Math.max(1, page), pages);
    pageRows = filtered.slice((page - 1) * pageSize, page * pageSize);

    const tbody = el('rules');
    if (!loaded) {
      const tr = node('tr');
      const td = node('td', '加载中...', 'empty-cell');
      td.colSpan = 9;
      tr.append(td);
      tbody.replaceChildren(tr);
    } else if (!pageRows.length) {
      const tr = node('tr');
      const td = node('td', '暂无数据', 'empty-cell');
      td.colSpan = 9;
      tr.append(td);
      tbody.replaceChildren(tr);
    } else {
      tbody.replaceChildren(...pageRows.map(ruleRow));
    }

    updateSortHeaders();
    updatePaginationInfo(filtered.length);
    const hasPrev = page > 1;
    const hasNext = page < pages;
    el('page-status').textContent = loaded ? `${hasPrev ? `第 ${page} 页` : '首页'} | ${hasNext ? `共 ${pages} 页` : '末页'}` : '';
    el('first').disabled = !hasPrev || busy;
    el('prev').disabled = !hasPrev || busy;
    el('next').disabled = !hasNext || busy;
    el('page-size').disabled = busy;

    el('create').disabled = !ready || busy;
    el('refresh').disabled = busy;
    refreshSelection();

    el('fields').disabled = busy;
    el('replacement').disabled = busy || el('action').value !== 'mask';
    el('save').disabled = busy || !ready || editConflict;
    el('editor-refresh').hidden = ready;
    el('editor-refresh').disabled = busy;
    el('remove').disabled = busy || !ready || !confirmTargets.length;
    el('keep').disabled = el('cancel').disabled = el('editor-close').disabled = el('confirm-close').disabled = busy;
  }

  async function run(operation) {
    if (busy) return;
    busy = true;
    render();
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
        if (!shared || typeof shared.validateRule !== 'function' || typeof shared.previewRule !== 'function' || !Array.isArray(shared.SCOPES)) {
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

  function changeStatus(targets, status) {
    if (!targets.length || busy || !ready) return;
    pendingStatus = status;
    confirmTargets = targets;
    const isBulk = targets.length > 1;
    if (isBulk) {
      el('confirm-title').textContent = status === 'enabled' ? '启用所选规则' : '禁用所选规则';
      el('confirm-text').textContent = status === 'enabled'
        ? `确定启用 ${targets.length} 条已选规则吗？`
        : `确定禁用 ${targets.length} 条已选规则吗？`;
    } else {
      el('confirm-title').textContent = '更新规则状态';
      el('confirm-text').textContent = status === 'enabled'
        ? `确定启用规则“${targets[0].name}”吗？`
        : `确定禁用规则“${targets[0].name}”吗？`;
    }
    el('remove').textContent = status === 'enabled' ? '启用' : '禁用';
    el('remove').className = 'btn btn-primary';
    message('confirm-message', '');
    render();
    confirmDialog.showModal();
  }

  function saveStatus(targets, status) {
    const ids = new Set(targets.map(rule => rule.id));
    const isBulk = targets.length > 1;
    commit(targets, latest => {
      if (targets.every(rule => rule.status === status)) return latest;
      return latest.map(rule => ids.has(rule.id) ? { ...rule, status } : rule);
    }, () => {
      for (const id of ids) selected.delete(id);
      confirmDialog.close();
      report(isBulk
        ? (status === 'enabled' ? '已启用所选规则' : '已禁用所选规则')
        : '规则状态已更新', 'ok');
    });
  }

  function askDelete(targets) {
    if (!targets.length || busy || !ready) return;
    confirmTargets = targets;
    pendingStatus = null;
    const isBulk = targets.length > 1;
    el('confirm-title').textContent = isBulk ? '删除所选规则' : '删除提示保护规则';
    el('confirm-text').textContent = isBulk
      ? `确定删除 ${targets.length} 条已选规则吗？此操作不可撤销。`
      : `确定删除规则“${targets[0].name}”吗？此操作不可撤销。`;
    el('remove').textContent = '删除';
    el('remove').className = 'btn btn-destructive';
    message('confirm-message', '');
    render();
    confirmDialog.showModal();
  }

  function removeRules() {
    const targets = confirmTargets;
    if (!targets.length) return;
    const ids = new Set(targets.map(rule => rule.id));
    const isBulk = targets.length > 1;
    commit(targets, latest => {
      const deletedAt = new Date().toISOString();
      return latest.map(rule => ids.has(rule.id) ? { ...rule, deletedAt } : rule);
    }, () => {
      for (const id of ids) selected.delete(id);
      confirmDialog.close();
      report(isBulk ? '已删除所选规则' : '提示保护规则已删除', 'ok');
    });
  }

  function draft() {
    const action = el('action').value;
    const settings = {
      ...editBase?.settings,
      action,
      scopes: Array.from(el('scopes').querySelectorAll('input:checked'), checkbox => checkbox.value),
    };
    if (action === 'mask') settings.replacement = el('replacement').value;
    else delete settings.replacement;

    return {
      ...editBase,
      id: editBase?.id ?? 1,
      name: el('name').value.trim(),
      description: el('description').value,
      pattern: el('pattern').value,
      status: editBase?.status ?? 'disabled',
      settings,
    };
  }

  function syncReplacementDisabled() {
    el('replacement').disabled = busy || el('action').value !== 'mask';
  }

  function clearPreview() {
    el('preview-result-wrap').hidden = true;
    el('preview-output').replaceChildren();
  }

  function runPreview() {
    const sample = el('sample').value;
    const pattern = el('pattern').value;
    if (!sample || !pattern) {
      clearPreview();
      return;
    }
    const action = el('action').value;
    const rule = {
      pattern,
      settings: {
        action,
        replacement: action === 'mask' ? (el('replacement').value || '[MASKED]') : undefined,
        scopes: Array.from(el('scopes').querySelectorAll('input:checked'), checkbox => checkbox.value),
      },
    };
    const out = el('preview-output');
    try {
      core.validateRule(rule);
      const { hasMatch, result } = core.previewRule(rule, sample);
      if (hasMatch) {
        const row = node('div', undefined, 'preview-row preview-match');
        row.append(checkCircleIcon(), node('pre', result, 'preview-pre'));
        out.replaceChildren(row);
      } else {
        out.replaceChildren(node('div', '无匹配', 'preview-none'));
      }
    } catch (error) {
      const row = node('div', undefined, 'preview-row preview-error');
      row.append(alertCircleIcon(), node('span', reason(error) || '无效的正则表达式'));
      out.replaceChildren(row);
    }
    el('preview-result-wrap').hidden = false;
  }

  function schedulePreview() {
    syncReplacementDisabled();
    clearTimeout(previewTimer);
    if (!el('sample').value || !el('pattern').value) {
      clearPreview();
      return;
    }
    previewTimer = setTimeout(runPreview, 250);
  }

  function openEditor(rule = null) {
    closeRowMenu();
    editBase = rule;
    editConflict = false;
    const isEdit = !!rule;
    el('editor-title').textContent = isEdit ? '编辑提示保护规则' : '创建提示保护规则';
    el('editor-desc').textContent = isEdit
      ? '更新匹配规则、处理方式和作用范围。'
      : '配置正则匹配规则，并选择命中后脱敏还是直接拒绝。';
    el('save').textContent = isEdit ? '更新' : '创建';

    el('name').value = rule?.name ?? '';
    el('description').value = rule?.description ?? '';
    el('pattern').value = rule?.pattern ?? '';
    el('action').value = rule?.settings.action ?? 'mask';
    el('replacement').value = isEdit ? (rule.settings.replacement ?? '') : '[MASKED]';
    const scopes = isEdit ? (rule.settings.scopes ?? []) : ['user'];
    for (const checkbox of el('scopes').querySelectorAll('input')) {
      checkbox.checked = scopes.includes(checkbox.value);
    }
    el('sample').value = '';
    clearPreview();
    message('editor-message', '');
    render();
    syncReplacementDisabled();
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
        throw new Error('请输入正则表达式');
      }
      if (rule.settings.action === 'mask' && !rule.settings.replacement) {
        el('replacement').focus();
        throw new Error('请输入替换文本');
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

  for (const btn of [el('sort-name'), el('sort-created')]) {
    btn.addEventListener('click', () => {
      const target = btn.dataset.sort;
      if (sortField === target) sortDesc = !sortDesc;
      else { sortField = target; sortDesc = target === 'createdAt'; }
      render();
    });
  }

  el('page-size').addEventListener('change', event => {
    pageSize = Number(event.target.value) || 20;
    page = 1;
    selected.clear();
    render();
  });

  el('first').addEventListener('click', () => { page = 1; render(); });
  el('prev').addEventListener('click', () => { page--; render(); });
  el('next').addEventListener('click', () => { page++; render(); });

  el('check-page').addEventListener('change', event => {
    for (const rule of pageRows) {
      if (event.target.checked) selected.set(rule.id, rule);
      else selected.delete(rule.id);
    }
    render();
  });

  el('bulk-clear').addEventListener('click', () => { selected.clear(); render(); });
  el('bulk-enable').addEventListener('click', () => changeStatus([...selected.values()], 'enabled'));
  el('bulk-disable').addEventListener('click', () => changeStatus([...selected.values()], 'disabled'));
  el('bulk-delete').addEventListener('click', () => askDelete([...selected.values()]));

  el('menu-edit').addEventListener('click', () => {
    const target = menuRule;
    closeRowMenu();
    if (target) openEditor(target);
  });
  el('menu-delete').addEventListener('click', () => {
    const target = menuRule;
    closeRowMenu();
    if (target) askDelete([target]);
  });

  document.addEventListener('click', event => {
    if (!rowMenu.hidden && !rowMenu.contains(event.target) && event.target !== menuAnchor) {
      closeRowMenu();
    }
  });
  window.addEventListener('resize', closeRowMenu);
  window.addEventListener('scroll', closeRowMenu, true);

  el('keep').addEventListener('click', () => confirmDialog.close());
  el('confirm-close').addEventListener('click', () => { if (!busy) confirmDialog.close(); });
  el('remove').addEventListener('click', () => {
    if (pendingStatus) saveStatus(confirmTargets, pendingStatus);
    else removeRules();
  });

  el('cancel').addEventListener('click', () => editor.close());
  el('editor-close').addEventListener('click', () => { if (!busy) editor.close(); });
  el('fields').addEventListener('input', schedulePreview);
  el('fields').addEventListener('change', schedulePreview);
  el('save').addEventListener('click', saveDraft);

  for (const dialog of [editor, confirmDialog]) {
    dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  }
  editor.addEventListener('close', () => { editBase = null; editConflict = false; clearTimeout(previewTimer); });
  confirmDialog.addEventListener('close', () => { confirmTargets = []; pendingStatus = null; });

  refresh(true);
})();
