(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const editor = el('editor'), confirmDialog = el('confirm'), rowMenu = el('row-menu');
  const roleNames = { system: '系统', developer: '开发者', user: '用户', assistant: '助手', tool: '工具' };
  const scopeOptions = ['system', 'developer', 'user', 'assistant', 'tool'];
  const selected = new Map();

  let core, bridge, rules = [], page = 1, pageSize = 20, busy = false, confirmTargets = [], pendingStatus = null;
  let menuRule = null, menuAnchor = null;

  function node(tag, text, className) {
    const item = document.createElement(tag);
    if (text !== undefined) item.textContent = text;
    if (className) item.className = className;
    return item;
  }

  function report(text, tone = 'info') {
    const toast = el('toast');
    el('toast-text').textContent = text;
    toast.dataset.tone = tone;
    toast.hidden = false;
    setTimeout(() => { toast.hidden = true; }, 3200);
  }

  function refreshSelection() {
    const tableRows = Array.from(el('rules').querySelectorAll('tr'));
    const checkbox = el('check-page');
    checkbox.checked = selected.size > 0 && tableRows.every(tr => selected.has(Number(tr.dataset.id)));
    el('bulk').hidden = selected.size === 0;
    el('selected-count').textContent = String(selected.size);
  }

  function ruleRow(rule) {
    const tr = document.createElement('tr');
    tr.dataset.id = rule.id;
    const enabled = rule.status === 'enabled';
    const isReject = rule.settings.action === 'reject';
    tr.innerHTML = `
      <td class="col-select"><input type="checkbox" class="checkbox" ${selected.has(rule.id) ? 'checked' : ''}></td>
      <td class="cell-name">${rule.name}</td>
      <td class="cell-pattern">${rule.pattern}</td>
      <td><span class="badge ${isReject ? 'badge-destructive' : 'badge-secondary'}">${isReject ? '拒绝' : '脱敏'}</span></td>
      <td><span class="badge badge-outline" title="${(rule.settings.scopes || []).map(s => roleNames[s] || s).join('、') || '全部角色'}">${(rule.settings.scopes || []).length || '全'}</span></td>
      <td><button class="switch" aria-checked="${enabled}"><span class="switch-thumb"></span></button></td>
      <td class="cell-date">${rule.createdAt ? new Date(rule.createdAt).toLocaleDateString() : '-'}</td>
      <td class="col-actions"><button class="btn btn-ghost btn-icon">⋮</button></td>
    `;
    tr.querySelector('input').onchange = (e) => {
      if (e.target.checked) selected.set(rule.id, rule); else selected.delete(rule.id);
      refreshSelection();
    };
    tr.querySelector('.switch').onclick = () => changeStatus([rule], enabled ? 'disabled' : 'enabled');
    tr.querySelector('.btn-icon').onclick = (e) => { e.stopPropagation(); menuRule = rule; menuAnchor = e.currentTarget; rowMenu.hidden = false; const r = menuAnchor.getBoundingClientRect(); rowMenu.style.top = (r.bottom + 4) + 'px'; rowMenu.style.left = (r.left - 120) + 'px'; };
    return tr;
  }

  function render() {
    const tbody = el('rules');
    tbody.innerHTML = '';
    const filtered = rules.filter(r => !r.deletedAt).sort((a, b) => b.id - a.id);
    filtered.slice((page - 1) * pageSize, page * pageSize).forEach(r => tbody.appendChild(ruleRow(r)));
    refreshSelection();
  }

  async function changeStatus(targets, status) {
    rules = rules.map(r => targets.find(t => t.id === r.id) ? { ...r, status } : r);
    await bridge.options.set({ rules });
    render();
    report(status === 'enabled' ? '已启用' : '已禁用', 'ok');
  }

  async function removeRules(targets) {
    rules = rules.map(r => targets.find(t => t.id === r.id) ? { ...r, deletedAt: new Date().toISOString() } : r);
    await bridge.options.set({ rules });
    render();
    report('已删除', 'ok');
  }

  let editBase = null;
  el('create').addEventListener('click', () => {
    editBase = null;
    el('editor').showModal();
    el('name').value = '';
    el('pattern').value = '';
    el('replacement').value = '[MASKED]';
    el('scopes').querySelectorAll('input').forEach(i => i.checked = false);
  });

  el('save').addEventListener('click', async () => {
    const rule = {
      id: editBase ? editBase.id : (rules.length > 0 ? Math.max(...rules.map(r => r.id)) + 1 : 1),
      name: el('name').value,
      pattern: el('pattern').value,
      status: 'enabled',
      settings: {
        action: el('action').value,
        replacement: el('replacement').value,
        scopes: Array.from(el('scopes').querySelectorAll('input:checked'), i => i.value)
      },
      createdAt: editBase ? editBase.createdAt : new Date().toISOString()
    };
    rules = editBase ? rules.map(r => r.id === rule.id ? rule : r) : [...rules, rule];
    await bridge.options.set({ rules });
    editor.close();
    render();
  });

  const init = async () => {
    bridge = globalThis.magpie;
    await bridge.ready;
    const { rules: latest } = await bridge.options.get();
    rules = latest || [];
    el('create').disabled = false;
    render();
  };
  init();
})();
