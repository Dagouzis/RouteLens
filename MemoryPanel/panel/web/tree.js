// Tree navigation keeps metadata in memory. The reader owns at most one body.
(function () {
  'use strict';

  const labels = new Map(Object.entries({
    infra: '基础设施', project: '项目', note: '笔记归档',
    meta: '记忆库指南', lesson: '项目经验', pref: '偏好', study: '学习', todo: '待办', unclassified: '未分类',
  }));
  const tiers = {core: '核心', warm: '常用', temp: '临时', index: '目录'};
  const reminderLabels = {review_due:'待复查', expiring:'7 天内到期', review_soon:'7 天内复查'};
  function validReminders(value) {
    return value?.days === 7 && /^\d{4}-\d{2}-\d{2}$/.test(value.as_of) &&
      Object.keys(reminderLabels).every(k => (k === 'review_soon' && value[k] === null) ||
        (Number.isSafeInteger(value[k]) && value[k] >= 0));
  }
  const paths = {
    home: 'M3 7c0-5 18-5 18 0s-18 5-18 0M3 7v10c0 5 18 5 18 0V7M3 12c0 5 18 5 18 0',
    closed: 'M3 18V6a2 2 0 012-2h5l2 3h7a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z',
    open: 'M3 18V6a2 2 0 012-2h5l2 3h7a2 2 0 012 2M3 19l3-8h16l-3 9H3z',
    arrow: 'M9 5l7 7-7 7',
    leaf: 'M5 3h9l5 5v13H5zM14 3v6h5M8.5 12.5h7m-7 4h5',
    infra: 'M3 4h18v6H3zM3 14h18v6H3zM6 7h1m-1 10h1',
    project: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 17h6m-3-3v6',
    note: 'M5 4h14a2 2 0 012 2v12a2 2 0 01-2 2H5a2 2 0 01-2-2V6a2 2 0 012-2zM8 9h8M8 13h8M8 17h5',
    meta: 'M12 6C9 4 5 4 2 5v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-3-1-7-1-10 1v14',
    lesson: 'M9 18h6M10 21h4M9 15c0-3-4-3-4-7a7 7 0 0114 0c0 4-4 4-4 7zM12 15v-5m-2-2 2 2 2-2',
    pref: 'M3 7h7m4 0h7M3 17h12m4 0h2M10 4v6h4V4zM15 14v6h4v-6z',
    todo: 'M4 4h16v16H4zM8 12l3 3 6-7',
    search: 'M16 16l5 5M18 10.5a7.5 7.5 0 11-15 0 7.5 7.5 0 1115 0',
    review_due: 'M21 12a9 9 0 11-18 0 9 9 0 1118 0M12 7v6m0 3v.5',
    expiring: 'M21 12a9 9 0 11-18 0 9 9 0 1118 0M12 7v5l3 2',
    review_soon: 'M4 5h16v16H4zM8 3v4m8-4v4M4 10h16M9 15l2 2 4-4',
  };
  const $ = id => document.getElementById(id);
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function button(cls, action, text) {
    const b = el('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', action);
    return b;
  }
  function icon(name) {
    const wrap = el('span', 'lib-icon');
    wrap.setAttribute('aria-hidden', 'true');
    const path = Object.prototype.hasOwnProperty.call(paths,name) ? paths[name] : paths.closed;
    // SVG paths are constants. Never interpolate titles, keys or other MCP data as HTML.
    wrap.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" ' +
      'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="' + path + '"/></svg>';
    return wrap;
  }

  window.createMemoryTree = function ({apiFetch, mask, localTime, read, clearReader, canCreate, create, toast}) {
    let groups = [], total = 0, folder = null, selected = null, results = null, pending = null;
    let reminders = null, checking = false;
    let generation = 0, action = 0, filter = '', includeExpired = false, loading = false, failure = '';
    const expanded = new Set(), directories = new Map(), requests = new Map();
    const nav = $('libraryNav'), body = $('libraryBody'), path = $('libraryPath');
    const color = name => 'lib-c' + ((Math.max(0,groups.findIndex(g => g.class === name))) % 7);
    const nameOf = name => labels.get(name) || name;
    const titleOf = row => mask(row.title || row.key || '无标题记忆');
    const query = () => 'include_expired=' + (includeExpired ? 1 : 0);
    const groupOf = row => (row.key || '').split('.')[0] || 'unclassified';
    const byName = name => groups.find(g => g.class === name);
    const hasFilter = (str) => !filter || str.toLowerCase().includes(filter);
    const matchingRows = (g) => {
      const rows = directories.get(g.class);
      if (hasFilter(g.class + ' ' + nameOf(g.class))) return rows;
      return rows?.filter(r => hasFilter([r.key,r.title,r.tags].join(' '))) || [];
    };
    const matches = g => hasFilter(g.class + ' ' + nameOf(g.class)) || matchingRows(g).length > 0;

    function invalidate() {
      ++generation;
      ++action;
      groups = [];
      total = 0;
      results = selected = folder = pending = null;
      reminders = null;
      checking = false;
      loading = false;
      filter = failure = '';
      expanded.clear();
      requests.clear();
      directories.clear();
      nav.replaceChildren();
      body.replaceChildren();
      path.replaceChildren();
      clearReader();
    }

    function changePage() {
      ++action;
      selected = pending = null;
      checking = false;
      loading = false;
      failure = '';
      clearReader();
      return action;
    }

    function root() {
      changePage();
      folder = results = null;
      draw();
    }

    function showReaderParent() {
      if (!selected && !pending) return;
      changePage();
      draw();
    }

    function focusRow(key) {
      for (const n of nav.querySelectorAll('button')) {
        if (n.dataset.treeKey === key) { n.focus({preventScroll:true}); break; }
      }
    }

    function openFolder(name, toggle = false) {
      const g = byName(name);
      if (!g) return;
      const focus = toggle && document.activeElement?.dataset?.treeKey === name;
      if (toggle && expanded.has(name)) {
        expanded.delete(name);
        if (folder === name && !results) root();
        else drawNav();
        if (focus) focusRow(name);
        return;
      }
      const ticket = changePage();
      folder = name;
      results = null;
      expanded.add(name);
      if (directories.has(name)) {
        draw();
        if (focus) focusRow(name);
        return;
      }
      const version = generation;
      loading = true;
      if (!requests.has(name)) {
        const url = '/api/index?prefix=' + encodeURIComponent(g.prefix || 'unclassified.') + '&' + query();
        const req = apiFetch(url).then(data => {
          if (version !== generation) return;
          if (!Array.isArray(data.items)) throw new Error('无法读取该类目。');
          directories.set(name, data.items);
          total += data.items.length - g.count;
          g.count = data.items.length;
        }).finally(() => { if (version === generation) requests.delete(name); });
        requests.set(name, req);
      }
      const request = requests.get(name);
      draw();
      if (focus) focusRow(name);
      return request.catch(err => {
        if (version !== generation) return;
        expanded.delete(name);
        if (ticket === action) failure = mask(err.message);
      }).finally(() => {
        if (version !== generation) return;
        if (ticket === action) { loading = false; draw(); }
        else drawNav();
      });
    }

    async function openItem(row, fromNav = false) {
      if (pending === row.id || selected?.id === row.id) {
        if (fromNav && results) {
          results = null;
          folder = groupOf(row);
          draw();
        }
        return;
      }
      const ticket = changePage();
      if (fromNav) results = null;
      if (!results) folder = groupOf(row);
      pending = row.id;
      loading = true;
      draw();
      try {
        const response = await apiFetch('/api/memories/' + row.id + '?' + query());
        if (ticket !== action) return;
        const item = response.item;
        if (!item || item.id !== row.id || typeof item.text !== 'string') throw new Error('条目发生变化，请刷新后重试。');
        if (item.key !== row.key) throw new Error('条目已改键，请刷新目录。');
        if (item.version !== row.version) toast('这条记忆已更新，正在显示最新版本。', 'warning');
        const cached = directories.get(groupOf(item))?.find(r => r.id === item.id);
        for (const target of new Set([row,cached])) {
          if (!target) continue;
          for (const prop of ['title','tier','tags','version','updated_at','expires_at','review_due','review_after','chars']) target[prop] = item[prop];
        }
        selected = row;
        loading = false;
        pending = null;
        draw();
        read(item);
        if (window.matchMedia?.('(max-width: 760px)').matches) $('libraryPane').scrollIntoView({block:'start'});
      } catch (err) {
        if (ticket !== action) return;
        loading = false;
        pending = selected = null;
        failure = mask(err.message);
        draw();
      }
    }

    function search(term) {
      if (!term.trim()) return root();
      return loadResults({term});
    }

    async function loadResults({term, kind}) {
      const ticket = changePage();
      folder = null;
      results = {term, kind, title:kind ? reminderLabels[kind] : '搜索结果', items:[]};
      loading = true;
      draw();
      try {
        const data = await apiFetch(kind ? '/api/reminders?kind=' + kind :
          '/api/search?q=' + encodeURIComponent(term) + '&' + query());
        if (ticket !== action) return;
        if (!Array.isArray(data.items)) throw new Error('未收到有效的目录。');
        if (kind) {
          if (!validReminders(data.reminders) || data.reminders[kind] !== data.items.length) {
            throw new Error('提醒数据已变化，请重新读取。');
          }
          reminders = data.reminders;
        }
        results.items = data.items;
      } catch (err) {
        if (ticket === action) failure = mask(err.message);
      } finally {
        if (ticket === action) { loading = false; draw(); }
      }
    }

    function drawNav() {
      const focused = document.activeElement?.dataset?.treeKey;
      const top = button('lib-row lib-root' + (!folder && !results ? ' current' : ''),root);
      top.dataset.treeKey = 'root:';
      top.append(icon('home'),el('strong','lib-name','全部记忆'),el('span','lib-count',total));
      const list = el('ul','lib-folders');
      for (const g of groups) {
        const name = g.class;
        const isOpen = expanded.has(name);
        if (!matches(g)) continue;
        const shown = matchingRows(g);
        const line = el('li', 'lib-branch ' + color(name));
        const b = button('lib-row lib-folder' + (folder === name ? ' current' : ''), () => openFolder(name,true));
        b.dataset.treeKey = name;
        b.setAttribute('aria-expanded',String(isOpen));
        b.append(icon('arrow'),icon(isOpen ? 'open' : 'closed'),el('span','lib-name',mask(nameOf(name))));
        if (labels.has(name)) b.append(el('span','lib-code',name));
        b.append(el('span','lib-count',g.count));
        line.appendChild(b);
        if (isOpen) {
          const sub = el('ul','lib-entries');
          if (!shown || !shown.length) sub.appendChild(el('li','lib-note',shown ? '暂无条目' : '加载目录中…'));
          for (const row of shown || []) {
            const leaf = el('li','lib-leaf');
            const child = button('lib-row lib-child', () => openItem(row,true));
            child.title = titleOf(row);
            child.dataset.treeKey = 'id:' + row.id;
            if (selected?.id === row.id || pending === row.id) child.setAttribute('aria-current','page');
            const wrap = el('span','lib-name');
            wrap.append(el('span','lib-ellipsis',titleOf(row)),el('span','lib-key',mask(row.key || '#' + row.id)));
            child.append(icon('leaf'),wrap);
            leaf.appendChild(child);
            sub.appendChild(leaf);
          }
          line.appendChild(sub);
        }
        list.appendChild(line);
      }
      nav.replaceChildren(top,list);
      if (!list.children.length && filter) nav.appendChild(el('p','lib-note','目录无匹配，按回车检索全库。'));
      $('foldTree').disabled = !expanded.size;
      $('treeCount').textContent = groups.length + ' 个类目 · ' + total + ' 条';
      $('lastSyncText').textContent = groups.length + ' 个类目 · ' + total + ' 条记忆';
      if (focused) focusRow(focused);
    }

    // Older services have no aggregate in classes(). Read the index only on explicit request.
    async function checkReminders() {
      if (checking) return;
      const ticket = changePage();
      checking = true;
      draw();
      try {
        const data = await apiFetch('/api/reminders');
        if (ticket !== action) return;
        if (!validReminders(data.reminders)) throw new Error('未收到有效的提醒统计。');
        reminders = data.reminders;
      } catch (err) {
        if (ticket === action) toast('检查提醒失败。' + mask(err.message), 'error');
      } finally {
        if (ticket === action) { checking = false; draw(); }
      }
    }

    function reminderStrip() {
      if (!reminders) {
        const line = el('div','lib-reminder-check');
        const check = button('btn btn-ghost btn-sm',checkReminders,checking ? '检查中…' : '检查提醒');
        check.disabled = checking;
        check.dataset.reminder = 'check';
        line.append(el('span','lib-muted','到期与复查 · 按需检查有效记忆'),check);
        return line;
      }
      const strip = el('div','lib-reminders');
      strip.setAttribute('role','group');
      strip.setAttribute('aria-label','到期和复查提醒，仅统计有效记忆');
      for (const [kind, label] of Object.entries(reminderLabels)) {
        const count = reminders[kind];
        const b = button('lib-reminder' + (count > 0 ? ' has-items' : ''), () => loadResults({kind}));
        b.dataset.reminder = kind;
        b.disabled = count === null;
        b.title = b.disabled ? '升级记忆服务后可查看即将复查的条目' :
          '北京时间 ' + reminders.as_of + ' · 仅统计有效记忆';
        b.append(icon(kind),el('span','',label),
          el(b.disabled ? 'small' : 'strong','',b.disabled ? '需升级服务' : count));
        if (!b.disabled) b.appendChild(icon('arrow'));
        strip.appendChild(b);
      }
      return strip;
    }

    function overview() {
      const hero = el('section','lib-overview');
      const heading = el('div','lib-heading');
      const visible = groups.filter(matches);
      heading.append(el('h2','',filter ? '匹配的类目' : '类目概览'),el('span','lib-muted',includeExpired ? '含过期记忆' : '仅有效记忆'));
      const lead = filter ? '仅筛选类名与已加载的目录。按回车检索全库。' :
        total ? '展开类目查看目录，选择条目后加载正文。' : '还没有符合条件的记忆。';
      hero.append(heading,el('p','lib-lead',lead));
      if (!filter) hero.appendChild(reminderStrip());
      const bar = el('div','lib-bar');
      const tiles = el('div','lib-tiles');
      for (const g of visible) {
        const name = g.class;
        const section = el('span',color(name));
        section.style.flexGrow = String(g.count);
        section.title = mask(nameOf(name)) + ' · ' + g.count;
        bar.appendChild(section);
        const b = button('lib-tile ' + color(name), () => openFolder(name));
        const text = el('span','lib-name');
        text.append(el('strong','lib-ellipsis',mask(nameOf(name))),el('span','lib-key',mask(g.prefix || '未分配键')));
        b.append(icon(name),text,el('span','lib-amount',g.count + ' 条'),icon('arrow'));
        tiles.appendChild(b);
      }
      if (visible.length) hero.append(bar,tiles);
      body.appendChild(hero);
    }

    function entries() {
      const rows = results ? results.items : matchingRows(byName(folder)) || [];
      const title = results ? results.title : mask(nameOf(folder));
      const header = el('div','lib-heading');
      const heading = el('h2','',title);
      heading.appendChild(el('span','lib-muted',' · ' + rows.length + ' 条'));
      header.appendChild(heading);
      if (!results && canCreate() && byName(folder)?.prefix) {
        header.appendChild(button('btn btn-ghost btn-sm', () => create(byName(folder).prefix),'+ 类内新建'));
      }
      body.append(header);
      if (results?.kind) {
        const range = {review_due:'复查日为今天或更早', expiring:'今天至 7 天后到期', review_soon:'明天至 7 天后复查'};
        body.appendChild(el('p','lib-lead','北京时间 ' + reminders.as_of + ' · ' + range[results.kind] + ' · 仅有效记忆'));
      } else if (results) {
        body.appendChild(el('p','lib-lead','“' + mask(results.term) + '”' + (rows.length === 100 ? ' · 仅前 100 条' : '')));
      }
      if (!rows.length) body.appendChild(el('p','lib-lead',results || filter ? '没有找到匹配条目。' : '这个类目已清空，刷新可更新目录。'));
      const list = el('div','lib-list');
      const today = localTime(new Date().toISOString()).slice(0,10);
      for (const row of rows) {
        const b = button('lib-record ' + color(groupOf(row)), () => openItem(row));
        const word = el('span','lib-name');
        word.append(el('strong','lib-entry-title',titleOf(row)),el('span','lib-key',mask(row.key || '#' + row.id)));
        const info = el('span','lib-metadata');
        info.append(el('span','lib-tier',tiers[row.tier] || row.tier),el('span','',row.chars + ' 字'),
          el('span','',localTime(row.updated_at).slice(0,10)));
        if (row.review_due || results?.kind === 'review_soon') {
          info.append(el('span','lib-due',(row.review_due ? '待复查' : '复查日') + (row.review_after ? ' ' + row.review_after : '')));
        }
        if (row.expires_at) info.append(el('span','lib-due',(row.expires_at < today ? '已过期 · ' : '有效至 ') + row.expires_at));
        b.append(icon('leaf'),word,info,icon('arrow'));
        list.appendChild(b);
      }
      body.appendChild(list);
    }

    function draw() {
      drawNav();
      path.replaceChildren(button('lib-link',root,'全部记忆'));
      if (folder || results) {
        path.append(icon('arrow'),button('lib-link',showReaderParent,results ? results.title : mask(nameOf(folder))));
      }
      if (selected) path.append(icon('arrow'),el('span','lib-ellipsis',mask(selected.key || '#' + selected.id)));
      $('treeLevel').textContent = selected ? '正文 · 1 条' : loading && pending ? '正在读取正文' :
        (folder || results) ? '目录 · 未加载正文' : '类目 · 未加载正文';
      body.replaceChildren();
      body.classList.toggle('hidden',!!selected);
      if (selected) return;
      if (failure) {
        body.append(el('p','lib-lead',failure),button('btn btn-ghost btn-sm',
          () => results ? loadResults(results) : folder ? openFolder(folder) : root(),'重新打开目录'));
      } else if (loading) {
        body.append(el('div','lib-busy',pending ? '正在读取这条记忆…' : results?.kind ? '正在读取提醒…' : results ? '正在检索…' : '正在读取类目目录…'));
      } else if (folder || results) entries();
      else overview();
    }

    $('foldTree').addEventListener('click', () => { expanded.clear(); root(); });
    nav.addEventListener('keydown', e => {
      const key = e.target.dataset?.treeKey;
      if (!key || e.altKey || e.ctrlKey || e.metaKey) return;
      const all = Array.from(nav.querySelectorAll('button'));
      const i = all.indexOf(e.target);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        all[i + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
      } else if (e.key === 'ArrowRight' && byName(key)) {
        e.preventDefault();
        if (!expanded.has(key)) openFolder(key,true);
        else all[i+1]?.focus();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (expanded.has(key)) openFolder(key,true);
        else if (key.startsWith('id:')) e.target.closest('.lib-branch')?.querySelector('button')?.focus();
      }
    });

    return {
      invalidate, draw, search, showReaderParent,
      filter(value) {
        filter = value.toLowerCase().trim();
        if (results || !filter) root();
        else draw();
      },
      async start(data, reopen) {
        groups = data.classes;
        total = data.total_items;
        reminders = validReminders(data.reminders) ? data.reminders : null;
        includeExpired = $('treeExpired').checked;
        draw();
        if (reopen && byName(reopen)) await openFolder(reopen);
      },
    };
  };
})();
