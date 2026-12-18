(function () {
  'use strict';

  const Redactor = window.MemoryRedactor;

  const SOURCE_PALETTE = {
    claude: { color: '#3b82f6', bg: 'rgba(59, 130, 246, 0.15)' },
    antigravity: { color: '#10b981', bg: 'rgba(16, 185, 129, 0.15)' },
    codex: { color: '#a855f7', bg: 'rgba(168, 85, 247, 0.15)' },
    cursor: { color: '#06b6d4', bg: 'rgba(6, 182, 212, 0.15)' },
    memorypanel: { color: '#f59e0b', bg: 'rgba(245, 158, 11, 0.15)' },
    manual: { color: '#f59e0b', bg: 'rgba(245, 158, 11, 0.15)' },
  };
  const FALLBACK_COLORS = [
    { color: '#06b6d4', bg: 'rgba(6, 182, 212, 0.15)' },
    { color: '#ec4899', bg: 'rgba(236, 72, 153, 0.15)' },
    { color: '#eab308', bg: 'rgba(234, 179, 8, 0.15)' },
    { color: '#f97316', bg: 'rgba(249, 115, 22, 0.15)' },
  ];

  const RECOMMENDED_TAGS = ['config', 'decision', 'project', 'infra', 'lesson', 'todo', 'meta', 'guide'];

  const state = {
    memories: [],
    stats: { total: 0, by_source: {} },
    health: null,
    fetchedAt: '',
    query: '',
    remoteMode: false,
    remoteIds: null,
    selectedSource: 'all',
    selectedTags: new Set(),
    tagLogic: 'OR', // OR | AND
    onlySensitive: false,
    sortBy: 'newest',
    // Every new page starts on metadata only, including upgrades from v2.3.
    viewMode: 'tree',
    maskLevel: localStorage.getItem('mp_mask') || 'standard',
    theme: localStorage.getItem('mp_theme') || 'dark',
    statsCollapsed: localStorage.getItem('mp_stats_collapsed') === '1',
    revealedSecrets: new Set(),
    drawerItemId: null,
    drawerOverrideUnmasked: false,
    editingItem: null,
    deletingItem: null,
    renamingItem: null,
    readOnly: true,
    admin: false,
    capabilities: {},
    lifecycle: 'active',
    tier: '',
    syncSeq: 0,
    remoteSeq: 0,
    modalSeq: 0,
    latestRecord: null,
    draftBase: null,
  };

  const $ = (id) => document.getElementById(id);
  const inTree = () => state.viewMode === 'tree';
  let tree, reflection;

  // ---- Utilities ----

  const updated = (item) => item.updated_at || item.created_at || '';
  const mask = (value, level = state.maskLevel) => Redactor.redactText(String(value ?? ''), level);
  const display = (value) => Redactor.escapeHtml(mask(value));
  const validVersion = (item) => Number.isSafeInteger(item?.id) && item.id > 0 &&
    Number.isSafeInteger(item.version) && item.version > 0;

  function parseTime(ts) {
    const iso = String(ts || '').replace(' ', 'T');
    return new Date(/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/.test(iso) ? iso + 'Z' : iso);
  }

  const clock = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium',
  });
  function localTime(ts) {
    const date = parseTime(ts);
    return ts && !Number.isNaN(date.getTime()) ? clock.format(date) : '—';
  }


  function getSourceStyle(source) {
    const key = String(source || 'unknown').toLowerCase();
    if (Object.prototype.hasOwnProperty.call(SOURCE_PALETTE, key)) return SOURCE_PALETTE[key];
    let hash = 0;
    for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
    return FALLBACK_COLORS[hash % FALLBACK_COLORS.length];
  }

  function parseTags(tagStr) {
    if (!tagStr) return [];
    return String(tagStr)
      .split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean);
  }

  function extractTitle(text) {
    const lines = String(text || '').split(/\r?\n/);
    const first = (lines.find((l) => l.trim().length > 0) || '无标题记忆').trim();
    return first.length > 76 ? first.slice(0, 76) + '…' : first;
  }

  function extractBodyWithoutTitle(text) {
    const lines = String(text || '').split(/\r?\n/);
    const firstIdx = lines.findIndex((l) => l.trim().length > 0);
    if (firstIdx < 0) return '';
    const firstLine = lines[firstIdx].trim();
    const rest = lines.slice(firstIdx + 1).join('\n').trim();
    if (!rest) return firstLine;
    return rest;
  }

  function formatRelativeTime(tsStr) {
    if (!tsStr) return '未知时间';
    const dt = parseTime(tsStr);
    if (Number.isNaN(dt.getTime())) return tsStr;
    const diffSec = Math.floor((Date.now() - dt.getTime()) / 1000);
    if (diffSec < 60 && diffSec >= 0) return '刚刚';
    if (diffSec < 3600 && diffSec > 0) return `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400 && diffSec > 0) return `${Math.floor(diffSec / 3600)} 小时前`;
    const days = Math.floor(diffSec / 86400);
    if (days >= 1 && days <= 30) return `${days} 天前`;
    return localTime(tsStr).slice(0, 10);
  }

  function showToast(msg, type) {
    const el = document.createElement('div');
    el.className = `toast ${type || ''}`;
    el.textContent = mask(msg);
    $('toastStack').appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(6px)';
      el.style.transition = '180ms ease';
      setTimeout(() => el.remove(), 200);
    }, 3200);
  }

  async function apiFetch(url, options) {
    const opts = Object.assign({ headers: {} }, options || {});
    opts.headers = Object.assign({ 'X-Memory-Panel': '1' }, opts.headers);
    if (opts.body && typeof opts.body === 'object') {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const resp = await fetch(url, opts);
    let data = {};
    try {
      data = await resp.json();
    } catch (_) {
      data = { ok: false, error: `HTTP ${resp.status}` };
    }
    const reject = data?.result?.created?.ok === false ? data.result.created
      : data?.result?.ok === false ? data.result : null;
    if (!resp.ok || data?.ok !== true || reject) {
      const err = new Error(mask(reject?.hint || reject?.error || data?.error || `请求失败（HTTP ${resp.status}）`));
      err.status = resp.status;
      throw err;
    }
    return data;
  }

  // A transport acknowledgement alone is insufficient. Require a new version on the expected row.
  async function mutate(path, method, body, item) {
    if (state.readOnly || (item && !validVersion(item))) throw new Error('当前为只读模式，或缺少版本号。请刷新并检查权限。');
    const payload = item ? { ...body, version: item.version } : body;
    const { result } = await apiFetch(path, { method, body: payload });
    if (result?.ok !== true || !result.action || !validVersion(result) || result.version !== (item?.version || 0) + 1 ||
        (item && result.id !== item.id) || result.item?.id !== result.id || result.item?.version !== result.version) {
      throw new Error('未能核实写入结果。请刷新核对记录后再操作。');
    }
    return result;
  }

  function newSnapshot(data) {
    if (!Array.isArray(data.items)) throw new Error('未收到有效的记忆列表。');
    if (data.complete !== true || data.stats?.total !== data.items.length ||
        new Set(data.items.map(item => item.id)).size !== data.items.length) {
      throw new Error('条目不完整或有重复，已中止全量导出。请同步后再试。');
    }
    const required = ['key','title','text','source','tier','tags','expires_at','updated_at','created_at'];
    const v23 = data.stats.schema_version === '2.3';
    if (v23) required.push('last_verified_at','review_after','changed_by');
    if (data.items.some(row => (v23 && !validVersion(row)) || row.deleted_at ||
        required.some(key => typeof row[key] !== 'string'))) {
      throw new Error('快照缺少完整字段或混入了已删除记录，已中止全量导出。');
    }
    return data.items;
  }

  async function copyToClipboard(text, successMsg) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(successMsg || '已复制到剪贴板', 'success');
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast(successMsg || '已复制到剪贴板', 'success');
    }
  }

  // ---- Theme & Mask Controls ----

  function applyTheme(theme) {
    state.theme = theme;
    localStorage.setItem('mp_theme', theme);
    document.documentElement.setAttribute('data-theme', theme);
    $('themeIconSun').classList.toggle('hidden', theme !== 'dark');
    $('themeIconMoon').classList.toggle('hidden', theme === 'dark');
  }

  function setMaskLevel(level) {
    state.maskLevel = level;
    state.drawerOverrideUnmasked = false;
    localStorage.setItem('mp_mask', level);
    state.revealedSecrets.clear();
    $('maskSegmented')
      .querySelectorAll('.seg-btn')
      .forEach((btn) => btn.classList.toggle('active', btn.dataset.mask === level));
    $('strictBanner').classList.toggle('hidden', level !== 'strict');
    renderAll();
  }

  function setViewMode(mode, first = false) {
    if (!['tree','cards','timeline'].includes(mode) || (!first && state.viewMode === mode)) return;
    const needsLoad = first || inTree() || mode === 'tree';
    if (needsLoad) {
      tree.invalidate();
      resetRemote();
      state.query = $('searchInput').value = '';
      $('clearSearchBtn').classList.add('hidden');
      state.memories = [];
      state.stats = {total:0, by_source:{}};
      state.revealedSecrets.clear();
      for (const id of ['cardsGrid','timelineView','tagCloud','sourceFilterRow','sourceLegend']) $(id).replaceChildren();
    }
    state.viewMode = mode;
    $('workspace').dataset.view = mode;
    $('searchInput').placeholder = inTree() ? '过滤目录，按回车检索全文…' : '搜索键、标题、正文、标签、来源…';
    $('remoteSearchBtn').title = inTree() ? '检索全库，仅返回匹配目录' : '调用远端 MCP 检索';
    $('viewSegmented')
      .querySelectorAll('.seg-btn')
      .forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.view === mode);
        btn.setAttribute('aria-pressed',String(btn.dataset.view === mode));
      });
    if (!needsLoad) return renderMemories();
    if (inTree()) $('inlineReader').appendChild($('detailDrawer'));
    else {
      document.body.appendChild($('detailDrawer'));
      loadHealth();
    }
    return loadMemories(true);
  }

  function applyStatsCollapse() {
    $('statsPanel').classList.toggle('collapsed', state.statsCollapsed);
    $('statsGrid').classList.toggle('hidden', state.statsCollapsed);
    $('toggleStatsBtn').textContent = state.statsCollapsed ? '展开看板' : '收起看板';
  }

  // ---- Data Loading ----

  async function loadHealth() {
    if (inTree()) return;
    const pill = $('connStatus');
    try {
      const info = await apiFetch('/api/health');
      if (inTree()) return;
      state.health = info;
      pill.classList.remove('offline');
      pill.classList.add('online');
      pill.querySelector('.status-text').textContent = `已连接 · ${info.latencyMs}ms`;
      pill.title = mask(`远端接口 ${info.endpoint}\n配置来源 ${info.configSource}`);
    } catch (err) {
      if (inTree()) return;
      pill.classList.remove('online');
      pill.classList.add('offline');
      pill.querySelector('.status-text').textContent = '连接异常';
      pill.title = err.message;
    }
  }

  function resetRemote() {
    ++state.remoteSeq;
    state.remoteMode = false;
    state.remoteIds = null;
    $('remoteSearchBtn').classList.remove('active');
    $('remoteSearchBtn').textContent = '远端检索';
  }

  function applyPermissions(data) {
    state.capabilities = data.capabilities || {};
    const role = state.capabilities.role;
    state.readOnly = data.readOnly !== false || !['admin', 'writer'].includes(role);
    state.admin = !state.readOnly && role === 'admin';
    $('newMemoryBtn').disabled = state.readOnly;
    $('roleBadge').textContent = state.readOnly ? '只读' : state.admin ? '管理员' : '可编辑';
    $('trashBtn').classList.toggle('hidden', !state.admin);
    $('auditBtn').classList.toggle('hidden', !state.admin);
    const notices = [];
    if (data.complete === false) notices.push('列表未完整同步，统计和筛选仅覆盖已加载的记录。');
    if (state.readOnly) notices.push('当前凭据或服务版本仅支持查看。');
    $('syncWarning').textContent = notices.join(' ');
    $('syncWarning').classList.toggle('hidden', !notices.length);
  }

  function prepareItem(item) {
    return Object.assign({},item,{
      _tags: parseTags(item.tags),
      _title: item.title || extractTitle(item.text),
      _bodyPreview: item.title && item.title !== extractTitle(item.text) ? item.text : extractBodyWithoutTitle(item.text),
      _stdSensitive: Redactor.detectSensitive(item.text,'standard'),
      _strictSensitive: Redactor.detectSensitive(item.text,'strict'),
    });
  }

  async function loadMemories(showSpinner, reopen = '') {
    const seq = ++state.syncSeq;
    const browsing = inTree();
    const pill = $('connStatus');
    if (browsing) {
      tree.invalidate();
      resetRemote();
      state.query = $('searchInput').value = '';
      $('clearSearchBtn').classList.add('hidden');
      $('lastSyncText').textContent = '正在读取类目…';
      $('trashBtn').textContent = '回收站';
      $('newMemoryBtn').disabled = true;
    }
    $('treeView').classList.add('hidden');
    if (showSpinner || browsing) {
      $('loadingState').querySelector('p').textContent = browsing ? '正在读取类目和条数…' : '正在加载完整记忆列表…';
      $('loadingState').classList.remove('hidden');
      $('errorState').classList.add('hidden');
      $('cardsGrid').classList.add('hidden');
      $('timelineView').classList.add('hidden');
      $('emptyState').classList.add('hidden');
    }
    try {
      if (browsing) {
        const data = await apiFetch('/api/classes?include_expired=' + ($('treeExpired').checked ? 1 : 0));
        if (seq !== state.syncSeq) return false;
        if (!Array.isArray(data.classes)) throw new Error('未收到类目清单。');
        reflection.update(data);
        applyPermissions(data);
        state.stats = {total:data.total_items,schema_version:data.capabilities.schema_version};
        pill.classList.remove('offline');
        pill.classList.add('online');
        pill.querySelector('.status-text').textContent = '已连接';
        pill.title = 'MCP v' + data.capabilities.schema_version + ' · 目录响应 ' + data.latencyMs + ' ms';
        $('loadingState').classList.add('hidden');
        $('treeView').classList.remove('hidden');
        await tree.start(data,reopen);
        return seq === state.syncSeq;
      }
      const data = await apiFetch('/api/memories');
      if (seq !== state.syncSeq) return false;
      if (!Array.isArray(data.items)) throw new Error('未收到有效的记忆列表。');
      applyPermissions(data);
      resetRemote();
      state.revealedSecrets.clear();
      state.memories = data.items.map(prepareItem);
      state.stats = data.stats || { total: state.memories.length, by_source: {} };
      $('trashBtn').textContent = `回收站 · ${state.stats.trash_count ?? 0}`;
      const due = state.memories.filter(m => !m.expired && m.review_due).length;
      const expired = state.memories.filter(m => m.expired).length;
      $('dueOption').textContent = `待复查 · ${due}`;
      $('expiredOption').textContent = `已过期 · ${expired}`;
      state.fetchedAt = data.fetchedAt || '';
      $('loadingState').classList.add('hidden');
      $('errorState').classList.add('hidden');
      renderAll();
      return true;
    } catch (err) {
      if (seq !== state.syncSeq) return false;
      applyPermissions({ readOnly: true });
      hideReader();
      if (browsing) {
        $('treeView').classList.add('hidden');
        $('lastSyncText').textContent = '类目读取失败';
        pill.classList.remove('online');
        pill.classList.add('offline');
        pill.querySelector('.status-text').textContent = '连接异常';
      }
      $('loadingState').classList.add('hidden');
      $('cardsGrid').classList.add('hidden');
      $('timelineView').classList.add('hidden');
      $('emptyState').classList.add('hidden');
      $('errorState').classList.remove('hidden');
      $('errorMessage').textContent = mask(err.message);
      return false;
    }
  }

  async function triggerRemoteSearch() {
    const q = state.query.trim();
    if (inTree()) return tree.search(q);
    resetRemote();
    if (!q) {
      renderAll();
      showToast('请输入关键词后再使用远端检索', 'warning');
      return;
    }
    const seq = state.remoteSeq;
    try {
      $('remoteSearchBtn').textContent = '检索中…';
      const data = await apiFetch(`/api/memories?mode=remote&q=${encodeURIComponent(q)}&limit=100`);
      if (seq !== state.remoteSeq) return;
      state.remoteMode = true;
      state.remoteIds = new Set(data.items.map(i => i.id));
      $('remoteSearchBtn').classList.add('active');
      $('remoteSearchBtn').textContent = `远端命中 ${state.remoteIds.size}${data.items.length === 100 ? '+' : ''}`;
      renderAll();
      const stale = data.items.some(r => !state.memories.some(m => m.id === r.id && (!r.version || r.version === m.version)));
      if (stale) showToast('远端结果有变动，请同步后重新检索。', 'warning');
      else if (data.items.length === 100) showToast('仅显示远端前 100 条命中，全部匹配可用本地筛选。', 'warning');
    } catch (err) {
      if (seq !== state.remoteSeq) return;
      resetRemote();
      renderAll();
      showToast(`远端检索失败。${err.message}`, 'error');
    }
  }

  // ---- Filtering & Sorting ----

  function getSensitiveInfo(item) {
    return state.maskLevel === 'strict' ? item._strictSensitive : item._stdSensitive;
  }

  function getFilteredMemories() {
    const q = state.query.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];

    let list = state.memories.filter((item) => {
      if (state.lifecycle === 'active' && item.expired) return false;
      if (state.lifecycle === 'expired' && !item.expired) return false;
      if (state.lifecycle === 'review' && (!item.review_due || item.expired)) return false;
      if (state.tier && item.tier !== state.tier) return false;
      if (state.selectedSource !== 'all' && String(item.source || '未标注') !== state.selectedSource) {
        return false;
      }

      if (state.onlySensitive && getSensitiveInfo(item).count === 0) {
        return false;
      }

      if (state.selectedTags.size > 0) {
        const itemTagsLower = new Set(item._tags.map((t) => t.toLowerCase()));
        const selectedArr = Array.from(state.selectedTags).map((t) => t.toLowerCase());
        const matched =
          state.tagLogic === 'AND'
            ? selectedArr.every((t) => itemTagsLower.has(t))
            : selectedArr.some((t) => itemTagsLower.has(t));
        if (!matched) return false;
      }

      if (state.remoteMode && state.remoteIds) {
        if (!state.remoteIds.has(item.id)) return false;
      } else if (tokens.length > 0) {
        const hay = `${item.id} ${item.key || ''} ${item.title || ''} ${item.source || ''} ${item.tags || ''} ${item.text || ''}`.toLowerCase();
        if (!tokens.every((tok) => hay.includes(tok))) return false;
      }

      return true;
    });

    list = list.slice();
    if (state.sortBy === 'newest') {
      list.sort((a, b) => updated(b).localeCompare(updated(a)) || b.id - a.id);
    } else if (state.sortBy === 'oldest') {
      list.sort((a, b) => updated(a).localeCompare(updated(b)) || a.id - b.id);
    } else if (state.sortBy === 'id_desc') {
      list.sort((a, b) => b.id - a.id);
    } else if (state.sortBy === 'longest') {
      list.sort((a, b) => (b.text || '').length - (a.text || '').length);
    }
    return list;
  }

  function computeTagCounts() {
    const map = new Map();
    for (const item of state.memories) {
      for (const tag of item._tags) {
        map.set(tag, (map.get(tag) || 0) + 1);
      }
    }
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }

  function computeSourceCounts() {
    const map = new Map();
    for (const item of state.memories) {
      const src = item.source || '未标注';
      map.set(src, (map.get(src) || 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
  }

  // ---- Rendering ----

  function renderAll() {
    if (inTree()) {
      tree?.draw();
      if (state.drawerItemId && state.memories[0]) renderDrawerContent(state.memories[0]);
      return;
    }
    renderStats();
    renderFilters();
    renderMemories();
    if (state.drawerItemId !== null) {
      const found = state.memories.find((m) => m.id === state.drawerItemId);
      if (found) renderDrawerContent(found);
      else closeDrawer();
    }
  }

  function renderStats() {
    const total = state.memories.length;
    const filtered = getFilteredMemories().length;

    $('statTotal').textContent = String(total);
    $('statFilteredBadge').textContent = filtered === total ? '全部显示' : `命中 ${filtered} 条`;
    $('lastSyncText').textContent = state.fetchedAt ? `最近同步：${state.fetchedAt}` : '';

    if (total > 0) {
      const latest = state.memories.reduce((a, b) =>
        updated(a) >= updated(b) ? a : b
      );
      $('statLatestTime').textContent = `最近更新 ${localTime(updated(latest))}（${formatRelativeTime(updated(latest))}）`;
    } else {
      $('statLatestTime').textContent = '暂无记忆记录';
    }

    // Source distribution bar & legend
    const sources = computeSourceCounts();
    $('statSourceHint').textContent = `共 ${sources.length} 个来源`;
    const track = $('sourceBarTrack');
    const legend = $('sourceLegend');
    track.innerHTML = '';
    legend.innerHTML = '';

    for (const [src, count] of sources) {
      const style = getSourceStyle(src);
      const pct = total > 0 ? Math.max(4, (count / total) * 100) : 0;

      const seg = document.createElement('div');
      seg.className = 'source-bar-seg';
      seg.style.width = `${pct}%`;
      seg.style.background = style.color;
      seg.title = `${mask(src)}: ${count} 条 (${Math.round((count / total) * 100)}%)`;
      seg.addEventListener('click', () => toggleSourceFilter(src));
      track.appendChild(seg);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `legend-item ${state.selectedSource === src ? 'active' : ''}`;
      btn.innerHTML = `<span class="legend-dot" style="background:${style.color}"></span><span>${display(src)}</span><strong>${count}</strong>`;
      btn.addEventListener('click', () => toggleSourceFilter(src));
      legend.appendChild(btn);
    }

    // Sensitive records audit
    let sensitiveRecords = 0;
    let totalSensitiveHits = 0;
    for (const item of state.memories) {
      if (getSensitiveInfo(item).count > 0) {
        sensitiveRecords++;
        totalSensitiveHits += getSensitiveInfo(item).count;
      }
    }
    $('statSensitiveRecords').textContent = String(sensitiveRecords);
    $('statSensitiveHits').textContent = `共检测到 ${totalSensitiveHits} 处密码 / 链接 / 密钥`;
    $('sensitiveCard').classList.toggle('active', state.onlySensitive);
    $('sensitiveFilterChip').textContent = state.onlySensitive ? '已筛出 ✓' : '点击筛出';

    // Tag summary
    const tags = computeTagCounts();
    $('statTagCount').textContent = String(tags.length);
    $('statTopTag').textContent = tags.length > 0 ? `最高频：#${mask(tags[0][0])}（${tags[0][1]} 次）` : '暂无标签';
  }

  function renderFilters() {
    const sources = computeSourceCounts();
    const row = $('sourceFilterRow');
    row.innerHTML = '';

    const allChip = document.createElement('button');
    allChip.type = 'button';
    allChip.className = `filter-chip ${state.selectedSource === 'all' ? 'active' : ''}`;
    allChip.innerHTML = `全部 <span class="chip-count">${state.memories.length}</span>`;
    allChip.addEventListener('click', () => {
      state.selectedSource = 'all';
      renderAll();
    });
    row.appendChild(allChip);

    for (const [src, count] of sources) {
      const style = getSourceStyle(src);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `filter-chip ${state.selectedSource === src ? 'active' : ''}`;
      chip.innerHTML = `<span class="legend-dot" style="background:${style.color}"></span>${display(src)} <span class="chip-count">${count}</span>`;
      chip.addEventListener('click', () => toggleSourceFilter(src));
      row.appendChild(chip);
    }

    // Tag cloud
    const tags = computeTagCounts();
    const cloud = $('tagCloud');
    cloud.innerHTML = '';
    for (const [tag, count] of tags) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `filter-chip ${state.selectedTags.has(tag) ? 'active' : ''}`;
      chip.innerHTML = `#${display(tag)} <span class="chip-count">${count}</span>`;
      chip.addEventListener('click', () => {
        if (state.selectedTags.has(tag)) state.selectedTags.delete(tag);
        else state.selectedTags.add(tag);
        renderAll();
      });
      cloud.appendChild(chip);
    }

    $('tagLogicBtn').textContent = state.tagLogic === 'AND' ? '逻辑：全部 (AND)' : '逻辑：任一 (OR)';

    // Active filters summary bar
    const parts = [];
    if (state.query.trim()) {
      parts.push(`${state.remoteMode ? '远端检索' : '关键词'}：“${state.query.trim()}”`);
    }
    if (state.selectedSource !== 'all') parts.push(`来源：${state.selectedSource}`);
    if (state.selectedTags.size > 0) parts.push(`标签(${state.tagLogic})：${Array.from(state.selectedTags).join(', ')}`);
    if (state.onlySensitive) parts.push('仅含敏感凭据');
    if (state.lifecycle !== 'active') parts.push($('lifecycleSelect').selectedOptions[0].textContent);
    if (state.tier) parts.push(state.tier);

    const hasActive = parts.length > 0;
    $('activeFiltersBar').classList.toggle('hidden', !hasActive);
    if (hasActive) {
      const count = getFilteredMemories().length;
      $('activeFiltersSummary').textContent = `当前筛选：${mask(parts.join(' · '))} → 命中 ${count} / ${state.memories.length} 条`;
    }
  }

  function buildMemoryCard(item) {
    const card = document.createElement('article');
    card.className = 'memory-card';
    card.dataset.id = String(item.id);

    const style = getSourceStyle(item.source);
    const sens = getSensitiveInfo(item);
    const scopeKey = `card-${item.id}`;

    const titleHtml = Redactor.renderTextHtml(item._title, {
      maskLevel: state.maskLevel,
      query: state.query,
      revealedSet: state.revealedSecrets,
      scopeKey: `${scopeKey}-t`,
    });

    const previewSource = item._bodyPreview || item.text || '';
    const truncated = previewSource.length > 260 || previewSource.split(/\r?\n/).length > 6;
    const previewHtml = Redactor.renderTextHtml(previewSource, {
      maskLevel: state.maskLevel,
      query: state.query,
      revealedSet: state.revealedSecrets,
      scopeKey: `${scopeKey}-b`,
    });

    const tagsHtml = item._tags
      .map(
        (t) =>
          `<button type="button" class="tag-pill" data-tag="${Redactor.escapeHtml(t)}">#${display(t)}</button>`
      )
      .join('');

    const sensitiveBadge =
      sens.count > 0
        ? `<span class="sensitive-badge" title="检测到 ${sens.count} 处敏感信息">🔒 ${sens.count} 处敏感</span>`
        : '';

    const keyBadge = item.key
      ? `<span class="id-badge" style="color:#38bdf8;background:rgba(56,189,248,0.12)" title="唯一主题键">${display(item.key)}</span>`
      : '';
    const tierBadge =
      item.tier
        ? `<span class="id-badge" style="color:${item.tier === 'temp' ? '#f59e0b' : '#a78bfa'};background:${item.tier === 'temp' ? 'rgba(245,158,11,0.14)' : 'rgba(167,139,250,0.14)'}">${Redactor.escapeHtml(item.tier)}${item.expires_at ? ' · ' + Redactor.escapeHtml(item.expires_at) : ''}</span>`
        : '';

    card.innerHTML = `
      <div class="card-head">
        <div class="card-badges">
          <span class="id-badge">#${item.id}</span>
          ${keyBadge}
          ${tierBadge}
          ${item.expired ? '<span class="id-badge expired">已过期</span>' :
            item.review_due ? '<span class="id-badge needs-review">待复查</span>' : ''}
          <span class="source-badge" style="color:${style.color};background:${style.bg}">${display(item.source || '未标注')}</span>
          ${sensitiveBadge}
        </div>
        <span class="card-time" title="${localTime(updated(item))}">${Redactor.escapeHtml(formatRelativeTime(updated(item)))}</span>
      </div>
      <h3 class="card-title">${titleHtml}</h3>
      <div class="card-excerpt ${truncated ? 'truncated' : ''}">${previewHtml}</div>
      <div class="card-tags">${tagsHtml}</div>
      <div class="card-footer">
        <span class="card-meta-chars">${(item.text || '').length} 字 · ${localTime(updated(item)).slice(0, 16)}${validVersion(item) ? ` · v${item.version}` : ''}</span>
        <div class="card-actions">
          <button type="button" class="card-action-btn" data-action="copy" title="按当前打码模式复制内容">复制</button>
          <button type="button" class="card-action-btn ${state.readOnly || !validVersion(item) ? 'hidden' : ''}" data-action="edit">编辑</button>
          <button type="button" class="card-action-btn danger ${state.admin && validVersion(item) ? '' : 'hidden'}" data-action="delete">回收</button>
        </div>
      </div>
    `;

    card.addEventListener('click', (e) => {
      const secretBtn = e.target.closest('.secret-pill');
      if (secretBtn) {
        e.stopPropagation();
        toggleSecretPill(secretBtn);
        return;
      }
      const tagBtn = e.target.closest('.tag-pill');
      if (tagBtn) {
        e.stopPropagation();
        const tag = tagBtn.dataset.tag;
        if (state.selectedTags.has(tag)) state.selectedTags.delete(tag);
        else state.selectedTags.add(tag);
        renderAll();
        return;
      }
      const actionBtn = e.target.closest('.card-action-btn');
      if (actionBtn) {
        e.stopPropagation();
        const act = actionBtn.dataset.action;
        if (act === 'copy') {
          const out = state.maskLevel === 'off' ? item.text : Redactor.redactText(item.text, state.maskLevel);
          copyToClipboard(out, state.maskLevel === 'off' ? '已复制完整原文' : '已复制当前脱敏版本（详情页可复制原文）');
        } else if (act === 'edit') {
          openEditorModal(item);
        } else if (act === 'delete') {
          openDeleteModal(item);
        }
        return;
      }
      openDrawer(item);
    });

    return card;
  }

  function renderMemories() {
    if (inTree()) return;
    const filtered = getFilteredMemories();
    $('statFilteredBadge').textContent =
      filtered.length === state.memories.length ? '全部显示' : `命中 ${filtered.length} 条`;

    if (!$('errorState').classList.contains('hidden')) {
      return;
    }

    if (filtered.length === 0) {
      $('cardsGrid').classList.add('hidden');
      $('timelineView').classList.add('hidden');
      $('emptyState').classList.remove('hidden');
      return;
    }

    $('emptyState').classList.add('hidden');

    if (state.viewMode === 'timeline') {
      $('cardsGrid').classList.add('hidden');
      const tl = $('timelineView');
      tl.classList.remove('hidden');
      tl.innerHTML = '';

      const groups = new Map();
      for (const item of filtered) {
        const day = localTime(updated(item)).slice(0, 10);
        if (!groups.has(day)) groups.set(day, []);
        groups.get(day).push(item);
      }

      for (const [day, items] of groups.entries()) {
        const section = document.createElement('div');
        section.className = 'timeline-day';
        section.innerHTML = `
          <div class="timeline-date-col">
            <div class="timeline-date">${Redactor.escapeHtml(day)}</div>
            <div class="timeline-count">${items.length} 条记录</div>
          </div>
          <div class="timeline-items"></div>
        `;
        const container = section.querySelector('.timeline-items');
        for (const item of items) {
          const wrap = document.createElement('div');
          wrap.className = 'timeline-item';
          const dot = document.createElement('span');
          dot.className = 'timeline-node';
          dot.style.background = getSourceStyle(item.source).color;
          wrap.appendChild(dot);
          wrap.appendChild(buildMemoryCard(item));
          container.appendChild(wrap);
        }
        tl.appendChild(section);
      }
    } else {
      $('timelineView').classList.add('hidden');
      const grid = $('cardsGrid');
      grid.classList.remove('hidden');
      grid.innerHTML = '';
      for (const item of filtered) {
        grid.appendChild(buildMemoryCard(item));
      }
    }
  }

  function toggleSecretPill(btn) {
    const id = btn.dataset.secretId;
    const isRevealed = btn.classList.contains('revealed');
    if (isRevealed) {
      state.revealedSecrets.delete(id);
      btn.classList.remove('revealed');
      btn.querySelector('.secret-val').textContent = btn.dataset.secretMask;
      btn.title = `已隐藏${btn.dataset.secretLabel}（点击临时显示）`;
    } else {
      state.revealedSecrets.add(id);
      btn.classList.add('revealed');
      btn.querySelector('.secret-val').textContent = btn.dataset.secretRaw;
      btn.title = `${btn.dataset.secretLabel}（点击重新隐藏）`;
    }
  }

  function toggleSourceFilter(src) {
    state.selectedSource = state.selectedSource === src ? 'all' : src;
    renderAll();
  }

  function resetAllFilters() {
    state.query = '';
    state.remoteMode = false;
    state.remoteIds = null;
    state.selectedSource = 'all';
    state.selectedTags.clear();
    state.onlySensitive = false;
    state.lifecycle = $('lifecycleSelect').value = 'active';
    state.tier = $('tierSelect').value = '';
    resetRemote();
    $('searchInput').value = '';
    $('clearSearchBtn').classList.add('hidden');
    $('remoteSearchBtn').classList.remove('active');
    $('remoteSearchBtn').textContent = '远端检索';
    if (inTree()) {
      if ($('treeExpired').checked) {
        $('treeExpired').checked = false;
        return loadMemories(true);
      }
      return tree.filter('');
    }
    renderAll();
  }

  // ---- Detail Drawer ----

  function formatRichDocumentHtml(text, effectiveMaskLevel, scopeKey) {
    const lines = String(text || '').split(/\r?\n/);
    const parts = [];

    lines.forEach((rawLine, idx) => {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        parts.push('<div class="doc-spacer"></div>');
        return;
      }

      const renderOpts = {
        maskLevel: effectiveMaskLevel,
        query: state.query,
        revealedSet: state.revealedSecrets,
        scopeKey: `${scopeKey}-L${idx}`,
      };

      const html = Redactor.renderTextHtml(trimmed, renderOpts);

      if (/^(?:■|#{1,3}\s)/.test(trimmed)) {
        parts.push(`<div class="doc-section">${html}</div>`);
      } else if (/^[-*]\s+/.test(trimmed)) {
        const clean = Redactor.renderTextHtml(trimmed.replace(/^[-*]\s+/, ''), renderOpts);
        parts.push(`<div class="doc-bullet">${clean}</div>`);
      } else if (/^[·•]\s+/.test(trimmed)) {
        const clean = Redactor.renderTextHtml(trimmed.replace(/^[·•]\s+/, ''), renderOpts);
        parts.push(`<div class="doc-subbullet">${clean}</div>`);
      } else {
        parts.push(`<p class="doc-line">${html}</p>`);
      }
    });

    return parts.join('');
  }

  function openDrawer(item) {
    state.drawerItemId = item.id;
    state.drawerOverrideUnmasked = false;
    $('drawerBackdrop').classList.toggle('hidden',inTree());
    $('detailDrawer').classList.remove('hidden');
    $('detailDrawer').setAttribute('aria-hidden', 'false');
    renderDrawerContent(item);
    $('detailDrawer').querySelector('.drawer-body').scrollTop = 0;
  }

  function renderDrawerContent(item) {
    const style = getSourceStyle(item.source);
    const effectiveMask = state.drawerOverrideUnmasked ? 'off' : state.maskLevel;
    const sens = Redactor.detectSensitive(item.text, state.maskLevel === 'off' ? 'standard' : state.maskLevel);

    $('drawerId').textContent = `#${item.id}`;
    const srcEl = $('drawerSource');
    srcEl.textContent = mask(item.source || '未标注', effectiveMask);
    srcEl.style.color = style.color;
    srcEl.style.background = style.bg;
    $('drawerTime').textContent = `更新于 ${localTime(updated(item))} · ${formatRelativeTime(updated(item))}`;
    $('drawerMeta').textContent = mask([
      item.key || '未分配键', item.tier, validVersion(item) && `v${item.version}`,
      item.changed_by && `上次修改者 ${item.changed_by}`,
      item.expires_at && `${item.expired ? '已过期' : '有效至'} ${item.expires_at}`,
      item.last_verified_at && `已核验 ${item.last_verified_at}`,
      item.review_after && `${item.review_due ? '待复查' : '复查'} ${item.review_after}`,
    ].filter(Boolean).join(' · '), effectiveMask);
    $('drawerEditBtn').classList.toggle('hidden', state.readOnly || !validVersion(item));
    for (const id of ['drawerDeleteBtn','renameBtn','historyBtn']) {
      $(id).classList.toggle('hidden', !state.admin || !validVersion(item));
    }
    $('renameBtn').textContent = item.key ? '改键' : '补键';

    $('drawerTitle').innerHTML = Redactor.renderTextHtml(item._title, {
      maskLevel: effectiveMask,
      query: state.query,
      revealedSet: state.revealedSecrets,
      scopeKey: `drawer-${item.id}-title`,
    });

    $('drawerTags').innerHTML = item._tags
      .map((t) => `<span class="tag-pill">#${display(t)}</span>`)
      .join('');

    const noteEl = $('drawerSensitiveNote');
    if (sens.count > 0) {
      const detail = Object.entries(sens.kindCounts)
        .map(([k, v]) => `${k} ${v} 处`)
        .join('、');
      noteEl.classList.remove('hidden');
      noteEl.textContent =
        effectiveMask === 'off'
          ? `👁 当前正在明文查看本条记忆（含 ${detail}），请注意屏幕隐私。`
          : `🛡️ 已自动保护 ${sens.count} 处敏感信息（${detail}）。点击单个胶囊可逐项查看。`;
    } else {
      noteEl.classList.add('hidden');
    }

    const toggleBtn = $('drawerToggleMaskBtn');
    if (state.maskLevel === 'off') {
      toggleBtn.classList.add('hidden');
    } else {
      toggleBtn.classList.remove('hidden');
      toggleBtn.textContent = state.drawerOverrideUnmasked ? '恢复打码遮罩' : '临时显示本条明文';
    }

    $('drawerContent').innerHTML = formatRichDocumentHtml(item.text, effectiveMask, `drawer-${item.id}`);
  }

  function hideReader() {
    state.drawerItemId = null;
    state.drawerOverrideUnmasked = false;
    if (inTree()) {
      state.memories = [];
      state.revealedSecrets.clear();
    }
    for (const id of ['drawerContent','drawerTitle','drawerTags','drawerMeta','drawerSensitiveNote','drawerSource']) {
      $(id).replaceChildren();
    }
    $('drawerBackdrop').classList.add('hidden');
    $('detailDrawer').classList.add('hidden');
    $('detailDrawer').setAttribute('aria-hidden', 'true');
  }

  function closeDrawer() {
    if (inTree()) tree.showReaderParent();
    else hideReader();
  }

  // ---- Create / Edit Modal ----

  const editorIds = {
    title: 'inputTitle', text: 'inputText', tags: 'inputTags', tier: 'inputTier',
    expires_at: 'inputExpires', last_verified_at: 'inputVerified', review_after: 'inputReview',
  };

  function formValues() {
    const fields = {};
    for (const [name, id] of Object.entries(editorIds)) fields[name] = $(id).value.trim();
    return fields;
  }

  function changes() {
    return Object.fromEntries(Object.entries(formValues()).filter(([k, v]) => state.draftBase[k] !== v));
  }

  function updateExpiry() {
    const temp = $('inputTier').value === 'temp';
    $('inputExpires').required = temp;
    $('expiresLabel').textContent = temp ? '过期日（必填）' : '过期日（选填）';
  }

  function beijingDay(offset) {
    return localTime(new Date(Date.now() + offset * 86400000).toISOString()).slice(0,10);
  }

  function editorWarning(message = '') {
    $('editorError').textContent = mask(message);
    $('editorError').classList.toggle('hidden', !message);
    if (message) $('editorError').scrollIntoView({block:'nearest'});
  }

  function fillForm(item) {
    state.editingItem = item || null;
    state.latestRecord = null;
    $('compareBox').classList.add('hidden');
    $('latestPreview').textContent = '';
    $('editorTitle').textContent = item ? `编辑记忆 #${item.id} · v${item.version}` : '新建记忆';
    $('editorSub').classList.remove('hidden');
    $('editorSub').textContent = item
      ? '只保存改动的字段。更换主题键请使用详情中的改键功能。'
      : '仅创建新键。与现有记忆重复时，系统会拒绝保存。';
    $('editorSource').textContent = mask([
      item?.source && `来源 ${item.source}`, `本次写入 ${state.capabilities.client || '当前客户端'}`,
    ].filter(Boolean).join(' · '));
    $('inputKey').readOnly = Boolean(item);
    $('inputKey').required = !item;
    $('inputKey').value = item?.key || '';
    for (const [name, id] of Object.entries(editorIds)) $(id).value = item?.[name] || '';
    $('inputTier').value = item?.tier || 'warm';
    $('saveEditorBtn').textContent = item ? '保存更改' : '新建记忆';
    updateExpiry();
    editorWarning();
    state.draftBase = formValues();
  }

  function openEditorModal(item) {
    if (state.readOnly || (item && !validVersion(item))) return;
    if (item && state.maskLevel !== 'off' &&
        (state.maskLevel === 'strict' || item._stdSensitive.count) &&
        !window.confirm('编辑器会显示未经打码的完整内容，确认进入编辑？')) return;
    fillForm(item);

    // Populate quick tags
    const existingTags = computeTagCounts().map(([t]) => t);
    const mergedTags = Array.from(new Set([...RECOMMENDED_TAGS, ...existingTags])).slice(0, 14);
    const quickWrap = $('tagQuickPills');
    quickWrap.innerHTML = '';
    for (const tag of mergedTags) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini-pill';
      btn.textContent = `+ ${mask(tag)}`;
      btn.addEventListener('click', () => {
        const cur = parseTags($('inputTags').value);
        if (!cur.some((c) => c.toLowerCase() === tag.toLowerCase())) {
          cur.push(tag);
          $('inputTags').value = cur.join(', ');
        }
      });
      quickWrap.appendChild(btn);
    }

    updateEditorCounters();
    $('editorModal').classList.remove('hidden');
    $(item ? 'inputText' : 'inputKey').focus();
  }

  function closeEditorModal(saved = false) {
    if (!state.draftBase) return;
    if (saved !== true && ($('saveEditorBtn').disabled ||
        ((Object.keys(changes()).length || (!state.editingItem && $('inputKey').value)) &&
        !window.confirm('放弃尚未保存的修改？')))) return;
    state.editingItem = null;
    state.draftBase = null;
    state.latestRecord = null;
    $('editorForm').reset();
    $('latestPreview').textContent = '';
    $('editorModal').classList.add('hidden');
  }

  function updateEditorCounters() {
    const text = $('inputText').value || '';
    const chars = Array.from(text.trim()).length;
    const count = $('charCounter');
    count.classList.toggle('warning', chars > 1200);
    count.classList.toggle('error', chars > 3500);
    count.textContent = `${chars} / 3500 字${chars > 1200 ? ' · 建议精简到 1200 字以内' : ''}`;
    const blocked = Redactor.blocksWrite(text, $('inputKey').value);
    const detected = Redactor.detectSensitive(text, 'standard');
    $('editorDetectBar').classList.toggle('hidden', !detected.count);
    $('editorDetectBar').textContent = blocked ? '不能保存疑似凭据或连接链接，请改写为用途和本地存档位置。'
      : detected.count ? '检测到可能敏感的内容，显示打码不会改变保存的文字。请先核对。' : '';
  }

  function recordDescription(item) {
    return [
      `#${item.id} · v${item.version} · ${item.key || '无键'} · ${item.tier}`,
      item.title, `标签 ${item.tags || '无'}`,
      `过期日 ${item.expires_at || '无'} · 核验日 ${item.last_verified_at || '无'} · 复查日 ${item.review_after || '无'}`,
      '', item.text,
    ].join('\n');
  }

  async function compareLatest(original) {
    try {
      const data = await apiFetch('/api/memories/' + original.id + '?include_expired=1');
      if (state.editingItem !== original) return;
      const latest = data.item;
      if (latest?.id !== original.id) return;
      if (!validVersion(latest) || latest.version <= original.version || latest.deleted_at) return;
      state.latestRecord = latest;
      $('compareBox').classList.remove('hidden');
      $('compareBox').open = true;
      $('latestPreview').textContent = mask(recordDescription(latest));
      $('compareBox').scrollIntoView({block:'nearest'});
    } catch {
      if (state.editingItem === original) editorWarning('无法读取最新版本。草稿仍留在编辑器中，请稍后重试。');
    }
  }

  function mergeDraft() {
    const latest = state.latestRecord;
    if (!latest || !state.editingItem) return;
    const diff = changes();
    const conflicts = Object.keys(diff).filter(k => (latest[k] || '') !== (state.editingItem[k] || '') && latest[k] !== diff[k]);
    const message = conflicts.length
      ? `下列字段双方均有修改，保留草稿将替换这些字段的最新内容。请先核对差异。\n${conflicts.join(', ')}`
      : '将草稿中改动的字段应用到最新版本。';
    if (!window.confirm(message + '\n合并后仍需检查并手动保存。继续合并？')) return;
    fillForm(latest);
    for (const [k, v] of Object.entries(diff)) $(editorIds[k]).value = v;
    updateExpiry();
    updateEditorCounters();
    editorWarning('已合并到最新版本。请核对草稿后再保存。');
  }

  async function afterWrite(result, message) {
    showToast(result.warning ? `${message}。${result.warning}` : message, result.warning ? 'warning' : 'success');
    const reopen = inTree() && result.key ? result.key.split('.')[0] : '';
    if (!(await loadMemories(false,reopen))) showToast('操作已完成，但刷新失败。请重新同步。', 'warning');
    loadHealth();
  }

  async function handleEditorSubmit(e) {
    e.preventDefault();
    const btn = $('saveEditorBtn');
    if (btn.disabled || state.readOnly) return;
    const item = state.editingItem;
    const fields = formValues();
    const key = $('inputKey').value.trim();
    if (!item && !key) return editorWarning('请填写主题键。');
    if (!fields.text || Array.from(fields.text).length > 3500) return editorWarning('请填写 1 到 3500 字的正文。');
    if (Array.from(fields.title).length > 80) return editorWarning('请将标题缩短到 80 字以内。');
    if (fields.tier === 'temp' && !fields.expires_at) return editorWarning('临时记忆必须设置过期日。');
    if (fields.review_after && fields.review_after < fields.last_verified_at) return editorWarning('复查日不能早于核验日。');
    const payload = item ? changes() : { ...fields, key };
    if ([fields.text, fields.title, fields.tags].some(value => Redactor.blocksWrite(value, key))) {
      return editorWarning('已阻止提交疑似凭据或完整连接链接。请移除后重试，草稿已保留。');
    }
    if (!Object.keys(payload).length) return editorWarning('还没有修改任何字段。');
    const prevLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = '正在保存…';
    editorWarning();
    // Avoid losing edits while a write is in flight.
    const form = $('editorForm');
    form.inert = true;
    try {
      const result = item
        ? await mutate(`/api/memories/${item.id}`, 'PUT', payload, item)
        : await mutate('/api/memories', 'POST', payload);
      closeEditorModal(true);
      closeDrawer();
      await afterWrite(result, `已保存 ${result.key || '#' + result.id} · v${result.version}${result.item.expired ? '。在已过期列表中查看。' : ''}`);
    } catch (err) {
      editorWarning(`草稿已保留。${err.message}`);
      if (err.status === 409 && item) await compareLatest(item);
    } finally {
      form.inert = false;
      btn.disabled = false;
      btn.textContent = prevLabel;
    }
  }

  // ---- Key changes, history and recovery ----

  function openRename() {
    const item = state.memories.find(m => m.id === state.drawerItemId);
    if (!state.admin || !validVersion(item)) return;
    state.renamingItem = item;
    $('renameCurrent').textContent = mask(`#${item.id} · v${item.version} · ${item.key || '未分配键'}`);
    $('renameKey').value = item.key || '';
    $('renameModal').classList.remove('hidden');
    $('renameKey').select();
  }

  function closeRename(done) {
    if (done !== true && $('submitRenameBtn').disabled) return;
    state.renamingItem = null;
    $('renameModal').classList.add('hidden');
  }

  async function submitRename(e) {
    e.preventDefault();
    const item = state.renamingItem;
    const btn = $('submitRenameBtn');
    if (!state.admin || !item || btn.disabled) return;
    const key = $('renameKey').value.trim();
    if (!key || key === item.key) return showToast('请填写一个不同的新键。', 'warning');
    if (!window.confirm(`确认把 #${item.id} 的主题键改成 ${key}？`)) return;
    btn.disabled = true;
    try {
      const result = await mutate(`/api/memories/${item.id}/rename`, 'POST', {new_key: key}, item);
      closeRename(true);
      await afterWrite(result, `主题键已更新为 ${result.key}`);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  function closeVersions(done) {
    if (done !== true && $('versionsBody').inert) return;
    ++state.modalSeq;
    $('versionsModal').classList.add('hidden');
    $('versionsBody').replaceChildren();
  }

  async function restoreItem(item, target, newKey) {
    const body = $('versionsBody');
    if (body.inert || !state.admin || !validVersion(item)) return;
    const title = target ? `将 #${item.id} 从 v${item.version} 还原至 v${target}` : `从回收站恢复 #${item.id}`;
    if (!window.confirm(`确认${title}${newKey ? '，使用键 ' + newKey : ''}？将产生一个新版本。`)) return;
    body.inert = true;
    try {
      const args = target ? {target_version:target} : {};
      if (newKey) args.new_key = newKey;
      const result = await mutate(`/api/memories/${item.id}/restore`, 'POST', args, item);
      closeVersions(true);
      closeDrawer();
      await afterWrite(result, `已恢复 #${item.id} · v${result.version}${result.item?.expired ? '。在已过期列表中查看。' : ''}`);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      body.inert = false;
    }
  }

  function versionCard(row, current) {
    const card = document.createElement('details');
    card.className = 'version-card';
    const summary = document.createElement('summary');
    summary.textContent = mask(`#${row.id} · v${row.version} · ${row.title || row.key || '无标题'}`);
    const meta = document.createElement('span');
    meta.className = 'record-meta';
    meta.textContent = mask([
      current ? `归档于 ${localTime(row.saved_at)}` : `移入于 ${localTime(row.deleted_at)}`,
      row.saved_by || row.changed_by || row.source, row.operation,
    ].filter(Boolean).join(' · '));
    const preview = document.createElement('pre');
    preview.textContent = mask(recordDescription(row));
    card.append(summary, meta, preview);
    if (validVersion(row) && (!current || (current.id === row.id && current.version > row.version && !row.deleted_at))) {
      const fallback = document.createElement('input');
      fallback.type = 'text';
      fallback.autocomplete = 'off';
      fallback.placeholder = row.key ? '可选新键，原键被占用时填写' : '请为旧记录指定新键';
      fallback.setAttribute('aria-label', '恢复时指定新键');
      const bar = document.createElement('div');
      bar.className = 'form-field';
      const btn = document.createElement('button');
      btn.className = 'btn btn-ghost btn-sm';
      btn.type = 'button';
      btn.textContent = current ? `还原至 v${row.version}` : '恢复这条记忆';
      btn.addEventListener('click', () => restoreItem(current || row, current ? row.version : 0, fallback.value.trim()));
      bar.append(fallback, btn);
      card.appendChild(bar);
    }
    return card;
  }

  async function showAudit() {
    if (!state.admin) return;
    const seq = ++state.modalSeq;
    const body = $('versionsBody');
    $('versionsTitle').textContent = '记忆库体检';
    $('versionsHint').textContent = '当前仅预览。待复查、超长和缺少键的记录不会因这些原因被删除。';
    $('versionsModal').classList.remove('hidden');
    body.replaceChildren();
    const status = document.createElement('p');
    status.className = 'modal-sub';
    status.textContent = '正在核对记录…';
    body.appendChild(status);
    try {
      const { result: report } = await apiFetch('/api/compact', {method:'POST',body:{dry_run:true}});
      if (seq !== state.modalSeq) return;
      if (!report?.ok || !report.dry_run || !Array.isArray(report.expired) ||
          report.expired_count !== report.expired.length || !Number.isInteger(report.purgeable)) {
        throw new Error('体检预览不完整，无法执行清理。');
      }
      const total = report.expired_count + report.purgeable;
      status.textContent = '共 ' + report.total + ' 条 · 待复查 ' + report.review_due.length +
        ' · 超长 ' + report.oversized.length + ' · 缺少键 ' + report.unkeyed_count +
        (total ? '' : ' · 暂无需要清理的记录');
      if (!total) return;
      if (!/^[0-9a-f]{64}$/.test(report.preview_id) || !Array.isArray(report.purge_items) ||
          report.purgeable !== report.purge_items.length) {
        status.textContent += ' · 过期 ' + report.expired_count + ' · 已回收满 14 天 ' + report.purgeable +
          '。当前服务未提供完整的确认清单，批量操作已禁用。可在已过期列表中逐条核对和回收。';
        return;
      }
      for (const [label,rows] of [['已过期，将移至回收站',report.expired],
          ['回收已满 14 天，将永久删除记录及其历史',report.purge_items]]) {
        if (!rows.length) continue;
        const section = document.createElement('section');
        const heading = document.createElement('strong');
        heading.textContent = label + '（' + rows.length + ' 条）';
        section.appendChild(heading);
        for (const row of rows) {
          const line = document.createElement('p');
          line.className = 'modal-sub';
          line.textContent = '#' + row.id + '  ' + mask(row.key || row.title || '无键') +
            (row.expires_at ? ' · ' + row.expires_at : '');
          section.appendChild(line);
        }
        body.appendChild(section);
      }
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'btn btn-danger';
      go.textContent = '核对并清理 ' + total + ' 条';
      go.addEventListener('click', async () => {
        if (seq !== state.modalSeq || !state.admin || body.inert || go.disabled) return;
        const prompt = '将 ' + report.expired_count + ' 条过期记忆移入回收站。' +
          (report.purgeable ? '另有 ' + report.purgeable + ' 条回收记录及其历史会被永久删除，无法在面板恢复。' : '');
        if (!window.confirm(prompt + '确定执行吗？')) return;
        body.inert = true;
        go.disabled = true;
        try {
          const {result:r} = await apiFetch('/api/compact', {method:'POST',body:{dry_run:false,preview_id:report.preview_id}});
          if (!r?.ok || r.dry_run !== false || r.moved_to_trash !== report.expired_count ||
              r.purged !== report.purgeable) throw new Error('无法核实清理结果，请重新同步。');
          closeVersions(true);
          showToast('已回收 ' + r.moved_to_trash + ' 条，永久删除 ' + r.purged + ' 条。','success');
          await loadMemories(false);
        } catch (err) {
          status.textContent = mask(err.message);
          go.textContent = '请关闭并重新体检';
        } finally {
          body.inert = false;
        }
      });
      body.appendChild(go);
    } catch (err) {
      if (seq === state.modalSeq) status.textContent = mask(err.message);
    }
  }

  async function showVersions(trash) {
    if (!state.admin) return;
    const id = state.drawerItemId;
    const seq = ++state.modalSeq;
    const body = $('versionsBody');
    $('versionsTitle').textContent = trash ? '回收站' : `历史版本 · #${id}`;
    $('versionsHint').textContent = trash ? '展开记录即可预览并恢复。移入满 14 天后可被永久清理。' : '';
    $('versionsModal').classList.remove('hidden');
    body.textContent = '正在读取…';
    try {
      const data = await apiFetch(trash ? '/api/trash' : `/api/memories/${id}/history`);
      if (seq !== state.modalSeq) return;
      if (!trash && (!validVersion(data.current) || data.current.id !== id)) throw new Error('缺少当前版本，请重新同步。');
      if (!trash) $('versionsHint').textContent = `当前为 v${data.current.version}，最多保留 5 个旧版本。展开可预览并还原。`;
      body.replaceChildren();
      if (!data.items.length) body.textContent = trash ? '回收站为空。' : '暂无历史版本。';
      for (const row of data.items) body.appendChild(versionCard(row, trash ? null : data.current));
    } catch (err) {
      if (seq === state.modalSeq) body.textContent = mask(err.message);
    }
  }

  // ---- Delete Modal ----

  function openDeleteModal(item) {
    if (!state.admin || !validVersion(item)) return;
    state.deletingItem = item;
    const previewTitle =
      state.maskLevel === 'off' ? item._title : Redactor.redactText(item._title, state.maskLevel);
    $('deletePreview').innerHTML = `<strong>#${item.id} · ${display(item.source || '')}</strong><br>${Redactor.escapeHtml(previewTitle)}`;
    $('deleteModal').classList.remove('hidden');
  }

  function closeDeleteModal(done) {
    if (done !== true && $('confirmDeleteBtn').disabled) return;
    state.deletingItem = null;
    $('deleteModal').classList.add('hidden');
  }

  async function confirmDelete() {
    const item = state.deletingItem;
    const btn = $('confirmDeleteBtn');
    if (!item || btn.disabled || !state.admin) return;
    btn.disabled = true;
    btn.textContent = '正在移入…';
    try {
      const result = await mutate(`/api/memories/${item.id}`, 'DELETE', {}, item);
      closeDrawer();
      closeDeleteModal(true);
      await afterWrite(result, `#${item.id} 已移入回收站`);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '移入回收站';
    }
  }

  // ---- Export Backup ----

  function openExportModal() {
    const filtered = inTree() ? state.memories : getFilteredMemories();
    const current = document.querySelector('input[name="exportScope"][value="filtered"]');
    current.disabled = !filtered.length;
    if (!filtered.length || inTree()) document.querySelector('input[name="exportScope"][value="all"]').checked = true;
    $('exportFilteredLabel').textContent = inTree() ? '仅当前打开的记忆' : '仅当前筛选结果';
    $('exportAllCount').textContent = `共 ${state.memories.length} 条`;
    $('exportFilteredCount').textContent = `共 ${filtered.length} 条`;
    document.querySelector('input[name="exportPrivacy"][value="masked"]').checked = true;
    $('exportModal').classList.remove('hidden');
    if (inTree()) $('exportAllCount').textContent = '确认下载时读取完整快照';
  }

  function closeExportModal(done) {
    if (done !== true && $('confirmExportBtn').disabled) return;
    $('exportModal').classList.add('hidden');
  }

  function downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // Strip our synthetic render fields. Mask values across nested metadata, including title and tags.
  function exportRecords(items, masked) {
    return items.map(item => {
      const row = Object.fromEntries(Object.entries(item).filter(([k]) => !k.startsWith('_')));
      return masked ? JSON.parse(JSON.stringify(row, (_, v) => typeof v === 'string' ? mask(v, 'strict') : v)) : row;
    });
  }

  function buildMarkdownExport(items, masked) {
    const lines = [
      '# 共享记忆快照',
      '',
      `- 导出时间 ${new Date().toISOString()}`,
      `- 条目数量 ${items.length}`,
      `- ${masked ? '已按规则脱敏，请在分享前复查。' : '包含明文，请妥善保管。'}`, '',
    ];
    for (const m of exportRecords(items, masked)) {
      lines.push(`## #${m.id} · ${m.title || extractTitle(m.text)}`, '',
        `- 主题键 ${m.key || '未分配'} · ${m.tier || '未分层'} · v${m.version || '—'}`,
        `- 来源 ${m.source || '未标注'} · 标签 ${m.tags || '无'}`,
        `- 创建 ${localTime(m.created_at)} · 更新 ${localTime(updated(m))}（北京时间）`,
        `- 有效至 ${m.expires_at || '长期'} · 核验 ${m.last_verified_at || '未记录'} · 复查 ${m.review_after || '未安排'}`,
        '', m.text || '', '', '---', '');
    }
    return lines.join('\n');
  }

  async function handleConfirmExport() {
    const btn = $('confirmExportBtn');
    if (btn.disabled) return;
    const option = (name) => document.querySelector(`input[name="${name}"]:checked`).value;
    const format = option('exportFormat');
    const scope = option('exportScope');
    const masked = option('exportPrivacy') !== 'raw';
    if (!masked && !window.confirm('文件会包含敏感原文。确认导出至本机下载目录？')) return;
    btn.disabled = true;
    btn.textContent = '校验中…';
    const body = $('exportModal').querySelector('.modal-body');
    body.inert = true;
    try {
      const data = scope === 'all' ? await apiFetch('/api/export') : null;
      const items = data ? newSnapshot(data) : inTree() ? state.memories : getFilteredMemories();
      if (!items.length) return showToast('当前导出范围内没有记录。', 'warning');
      const name = `shared-memory-${scope}_${new Date().toISOString().replace(/[:.]/g, '-')}_${masked ? 'masked' : 'raw'}`;
      if (format === 'json') {
        const payload = {
          schema_version: (data?.stats || state.stats).schema_version,
          exportedAt: new Date().toISOString(),
          source: 'shared-memory', scope, masked, count: items.length,
          includes_history: false, includes_trash: false,
          revision: data?.revision ?? null,
          memories: exportRecords(items, masked),
        };
        if (data && !masked) payload.stats = data.stats;
        downloadFile(name + '.json', JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
      } else {
        downloadFile(name + '.md', buildMarkdownExport(items, masked), 'text/markdown;charset=utf-8');
      }
      closeExportModal(true);
      showToast(`已请求下载 ${items.length} 条记忆（${format.toUpperCase()} · ${masked ? '规则脱敏' : '明文'}）`, 'success');
    } catch (err) {
      showToast(`导出中止。${err.message}`, 'error');
    } finally {
      body.inert = false;
      btn.disabled = false;
      btn.textContent = '下载快照';
    }
  }

  // ---- Event Bindings ----

  function bindEvents() {
    $('brandReset').addEventListener('click', resetAllFilters);
    $('treeExpired').addEventListener('change', () => loadMemories(true));

    $('searchInput').addEventListener('input', (e) => {
      state.query = e.target.value;
      $('clearSearchBtn').classList.toggle('hidden', !state.query);
      resetRemote();
      if (inTree()) return tree.filter(state.query);
      renderFilters();
      renderMemories();
    });

    $('searchInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && state.query.trim()) {
        triggerRemoteSearch();
      }
    });

    $('clearSearchBtn').addEventListener('click', () => {
      state.query = '';
      resetRemote();
      $('searchInput').value = '';
      $('clearSearchBtn').classList.add('hidden');
      $('remoteSearchBtn').classList.remove('active');
      $('remoteSearchBtn').textContent = '远端检索';
      if (inTree()) {
        tree.filter('');
        $('searchInput').focus();
        return;
      }
      renderFilters();
      renderMemories();
      $('searchInput').focus();
    });

    $('remoteSearchBtn').addEventListener('click', triggerRemoteSearch);

    $('maskSegmented').addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (btn && btn.dataset.mask) setMaskLevel(btn.dataset.mask);
    });

    $('exitStrictBtn').addEventListener('click', () => setMaskLevel('standard'));

    $('viewSegmented').addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (btn && btn.dataset.view) return setViewMode(btn.dataset.view);
    });

    $('lifecycleSelect').addEventListener('change', e => {
      state.lifecycle = e.target.value;
      renderAll();
    });
    $('tierSelect').addEventListener('change', e => {
      state.tier = e.target.value;
      renderAll();
    });
    $('sortSelect').addEventListener('change', (e) => {
      state.sortBy = e.target.value;
      renderMemories();
    });

    $('tagLogicBtn').addEventListener('click', () => {
      state.tagLogic = state.tagLogic === 'OR' ? 'AND' : 'OR';
      renderAll();
    });

    $('sensitiveCard').addEventListener('click', () => {
      state.onlySensitive = !state.onlySensitive;
      renderAll();
    });

    $('toggleStatsBtn').addEventListener('click', () => {
      state.statsCollapsed = !state.statsCollapsed;
      localStorage.setItem('mp_stats_collapsed', state.statsCollapsed ? '1' : '0');
      applyStatsCollapse();
    });

    $('resetFiltersBtn').addEventListener('click', resetAllFilters);
    $('emptyResetBtn').addEventListener('click', resetAllFilters);

    $('refreshBtn').addEventListener('click', async () => {
      const [, ok] = await Promise.all([loadHealth(), loadMemories(false)]);
      if (ok) showToast('已与远端 MCP 记忆库同步最新数据', 'success');
    });

    $('retryBtn').addEventListener('click', () => {
      loadHealth();
      loadMemories(true);
    });

    $('reloadConfigBtn').addEventListener('click', async () => {
      try {
        await apiFetch('/api/config/reload', { method: 'POST' });
        await loadHealth();
        if (await loadMemories(true)) showToast('已重新加载本机 MCP 配置', 'success');
      } catch (err) {
        showToast(`重载配置失败：${err.message}`, 'error');
      }
    });

    $('themeBtn').addEventListener('click', () => {
      applyTheme(state.theme === 'dark' ? 'light' : 'dark');
    });

    $('newMemoryBtn').addEventListener('click', () => openEditorModal(null));

    // Drawer events
    $('closeDrawerBtn').addEventListener('click', closeDrawer);
    $('drawerBackdrop').addEventListener('click', closeDrawer);

    $('drawerContent').addEventListener('click', (e) => {
      const btn = e.target.closest('.secret-pill');
      if (btn) toggleSecretPill(btn);
    });
    $('drawerTitle').addEventListener('click', (e) => {
      const btn = e.target.closest('.secret-pill');
      if (btn) toggleSecretPill(btn);
    });

    $('drawerToggleMaskBtn').addEventListener('click', () => {
      state.drawerOverrideUnmasked = !state.drawerOverrideUnmasked;
      const item = state.memories.find((m) => m.id === state.drawerItemId);
      if (item) renderDrawerContent(item);
    });

    $('drawerCopyRawBtn').addEventListener('click', () => {
      const item = state.memories.find((m) => m.id === state.drawerItemId);
      if (item) copyToClipboard(item.text || '', '已复制完整原文');
    });

    $('drawerCopyMaskedBtn').addEventListener('click', () => {
      const item = state.memories.find((m) => m.id === state.drawerItemId);
      if (item) copyToClipboard(Redactor.redactText(item.text || '', 'strict'), '已复制严格脱敏版文本');
    });

    $('drawerExportMdBtn').addEventListener('click', () => {
      const item = state.memories.find((m) => m.id === state.drawerItemId);
      if (!item) return;
      const masked = state.maskLevel !== 'off' && !state.drawerOverrideUnmasked;
      if (!masked && !window.confirm('此文件会包含敏感原文。确认导出？')) return;
      const md = buildMarkdownExport([item], masked);
      downloadFile(`memory_${item.id}${masked ? '_masked' : ''}.md`, md, 'text/markdown;charset=utf-8');
      showToast(`已导出记忆 #${item.id}`, 'success');
    });

    $('drawerEditBtn').addEventListener('click', () => {
      const item = state.memories.find((m) => m.id === state.drawerItemId);
      if (item) openEditorModal(item);
    });

    $('drawerDeleteBtn').addEventListener('click', () => {
      const item = state.memories.find((m) => m.id === state.drawerItemId);
      if (item) openDeleteModal(item);
    });

    // Editor modal
    $('closeEditorBtn').addEventListener('click', closeEditorModal);
    $('cancelEditorBtn').addEventListener('click', closeEditorModal);
    $('editorModal').addEventListener('click', (e) => {
      if (e.target === $('editorModal')) closeEditorModal();
    });
    $('inputText').addEventListener('input', updateEditorCounters);
    $('inputText').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        $('editorForm').requestSubmit();
      }
    });
    $('inputTier').addEventListener('change', updateExpiry);
    $('verifiedToday').addEventListener('click', () => { $('inputVerified').value = beijingDay(0); });
    $('reviewWeek').addEventListener('click', () => { $('inputReview').value = beijingDay(7); });
    $('reviewMonth').addEventListener('click', () => { $('inputReview').value = beijingDay(30); });
    $('reviewClear').addEventListener('click', () => { $('inputReview').value = ''; });
    $('mergeBtn').addEventListener('click', mergeDraft);
    $('trashBtn').addEventListener('click', () => showVersions(true));
    $('auditBtn').addEventListener('click', showAudit);
    $('historyBtn').addEventListener('click', () => showVersions(false));
    $('closeVersionsBtn').addEventListener('click', closeVersions);
    $('versionsModal').addEventListener('click', e => {
      if (e.target === $('versionsModal')) closeVersions();
    });
    $('renameBtn').addEventListener('click', openRename);
    $('closeRenameBtn').addEventListener('click', closeRename);
    $('cancelRenameBtn').addEventListener('click', closeRename);
    $('renameForm').addEventListener('submit', submitRename);
    $('editorForm').addEventListener('submit', handleEditorSubmit);

    // Export modal
    $('exportBtn').addEventListener('click', openExportModal);
    $('closeExportBtn').addEventListener('click', closeExportModal);
    $('cancelExportBtn').addEventListener('click', closeExportModal);
    $('exportModal').addEventListener('click', (e) => {
      if (e.target === $('exportModal')) closeExportModal();
    });
    $('confirmExportBtn').addEventListener('click', handleConfirmExport);

    // Delete modal
    $('closeDeleteBtn').addEventListener('click', closeDeleteModal);
    $('cancelDeleteBtn').addEventListener('click', closeDeleteModal);
    $('deleteModal').addEventListener('click', (e) => {
      if (e.target === $('deleteModal')) closeDeleteModal();
    });
    $('confirmDeleteBtn').addEventListener('click', confirmDelete);

    // Global keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName) || '';
      const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      if (e.key === 'Escape') {
        if (!$('reflectionModal').classList.contains('hidden')) return reflection.close();
        if (!$('versionsModal').classList.contains('hidden')) closeVersions();
        else if (!$('renameModal').classList.contains('hidden')) closeRename();
        else if (!$('deleteModal').classList.contains('hidden')) closeDeleteModal();
        else if (!$('editorModal').classList.contains('hidden')) closeEditorModal();
        else if (!$('exportModal').classList.contains('hidden')) closeExportModal();
        else if (!$('detailDrawer').classList.contains('hidden')) closeDrawer();
        return;
      }

      if (isTyping || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('.modal-backdrop:not(.hidden)')) return;

      if (e.key === '/') {
        e.preventDefault();
        $('searchInput').focus();
      } else if (e.key === 'n' || e.key === 'N') {
        e.preventDefault();
        openEditorModal(null);
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        $('refreshBtn').click();
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        const order = ['standard', 'strict', 'off'];
        const next = order[(order.indexOf(state.maskLevel) + 1) % order.length];
        setMaskLevel(next);
        const names = { standard: '标准打码', strict: '严格打码（含 IP/邮箱）', off: '明文显示' };
        showToast(`隐私模式切换为：${names[next]}`);
      }
    });
  }

  // ---- Init ----

  function init() {
    $('newMemoryBtn').disabled = true;
    reflection = window.createReflection({
      apiFetch, mask, toast:showToast, canWrite:() => !state.readOnly,
      saved:result => afterWrite(result,'已确认并保存经验 ' + result.key),
    });
    tree = window.createMemoryTree({
      apiFetch, mask, localTime, toast: showToast, clearReader: hideReader,
      read(item) {
        state.memories = [prepareItem(item)];
        openDrawer(state.memories[0]);
      },
      canCreate: () => !state.readOnly,
      create(prefix) {
        if (state.readOnly) return;
        openEditorModal(null);
        $('inputKey').value = prefix;
        $('inputKey').focus();
      },
    });
    applyTheme(state.theme);
    applyStatsCollapse();
    setMaskLevel(state.maskLevel);
    bindEvents();
    return setViewMode('tree', true);
  }

  init();
})();
