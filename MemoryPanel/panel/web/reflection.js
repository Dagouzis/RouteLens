(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const prompt = '请复盘刚完成的项目。仅提炼有至少两次独立实践依据、能跨任务复用的经验，最多 3 条。先查 lesson.* 去重，列出适用场景、问题、做法、例外、来源和验证依据。按 MemoryPanel 的 REFLECTION.md 把合格候选送到本机面板待审核，未获逐条确认不要写入共享库。没有合格经验就跳过。';
  function el(tag, name, content) {
    const node = document.createElement(tag);
    node.className = name;
    if (content !== undefined) node.textContent = content;
    return node;
  }
  function button(text, action, cls='btn btn-ghost btn-sm') {
    const btn = el('button',cls,text);
    btn.type = 'button';
    btn.addEventListener('click',action);
    return btn;
  }
  window.createReflection = function ({apiFetch,mask,toast,canWrite,saved}) {
    const modal = $('reflectionModal'), body = $('rfBody'), open = $('reflectionBtn');
    const tabs = [$('rfInbox'),$('rfLibrary'),$('rfMap')];
    let sequence=0, busy=false, page=0, pending=0, map=null;

    function status(message) {
      $('rfStatus').textContent = mask(message || '');
      $('rfStatus').classList.toggle('hidden',!message);
    }
    function badge() {
      const warning = map && (!map.consistent || map.dynamic.length);
      const label = pending === null ? '待检查' : pending > 0 ? String(pending) : warning ? '类目' : '';
      $('reflectionBadge').textContent = label;
      $('reflectionBadge').classList.toggle('hidden',!label);
      tabs[0].textContent = '待确认' + (pending ? ' · ' + pending : '');
      tabs[2].textContent = '类目检查' + (warning ? ' · !' : '');
    }
    function update(data) {
      pending = Number.isInteger(data.pending) ? data.pending : null;
      map = data.map || null;
      badge();
    }
    function close() {
      if (busy) return;
      sequence++;
      body.replaceChildren();
      status('');
      modal.classList.add('hidden');
      open.focus();
    }
    function lock(on) {
      busy=on;
      modal.querySelectorAll('button').forEach(b => {
        if (on) { b.dataset.wasDisabled=String(b.disabled); b.disabled=true; }
        else b.disabled=b.dataset.wasDisabled==='true';
      });
    }
    function empty(which) {
      const wrap = el('div','rf-empty');
      wrap.append(el('div','rf-symbol','✧'),
        el('h4','',which ? '还没有已确认的经验' : '没有待确认的经验'),
        el('p','','点击「复制复盘请求」，粘贴到刚完成项目的 AI 对话里。收到候选后，重新打开这里审核。'));
      const steps=el('div','rf-steps');
      ['发起复盘','核对依据','确认入库'].forEach((t,i)=>{
        const step=el('span','');
        step.append(el('b','',i+1),el('span','',t));
        steps.append(step);
      });
      wrap.append(steps);
      body.append(wrap);
    }
    function mapView() {
      const wrap=el('section','rf-map');
      wrap.append(el('h4','',map.consistent?'各客户端类目与复盘规则一致':'有规则需要核对'),
        el('p','rf-muted','按本机规则文件检查，当前会话可能尚未重新加载。'));
      for(const row of map.clients) {
        const info=el('div','rf-map-row');
        const errors=[];
        if (!row.available) errors.push('未读取到类目地图');
        else {
          if (!row.protocol) errors.push('缺少复盘规则');
          if (row.missing.length) errors.push('缺少 '+row.missing.join('、'));
          if (map.drift) errors.push('复盘规则有差异');
        }
        info.append(el('b','',row.name),el('span',errors.length?'rf-warn':'rf-good',errors.join(' · ') || '✓ 一致'));
        wrap.append(info);
      }
      wrap.append(el('h5','','共同声明的类目 · '+map.common.length));
      const list=el('div','rf-tags');
      for (const name of map.common) list.append(el('code','',name+'.*'));
      wrap.append(list,el('p','rf-muted',map.dynamic.length ?
        '动态发现且未在各端共同声明的类目有 '+map.dynamic.join('、')+'。目录树仍可正常使用。':
        '本次加载的类目都已覆盖。这里不会自动改写任何客户端规则。'));
      body.append(wrap);
    }

    async function showTab(which) {
      if (busy) return;
      page=which;
      const ticket=++sequence;
      tabs.forEach((b,i)=>{
        b.classList.toggle('active',i===which);
        b.setAttribute('aria-pressed',String(i===which));
      });
      status('');
      body.replaceChildren(el('p','rf-muted','正在读取…'));
      try {
        const url=['/api/reflections','/api/index?prefix=lesson.&include_expired=0','/api/classes?include_expired=0'][which];
        const data=await apiFetch(url);
        if (ticket!==sequence) return;
        body.replaceChildren();
        if (which===2) {
          update(data);
          if (!map) throw new Error('请重启本地面板后检查类目。');
          mapView();
          return;
        }
        if (!Array.isArray(data.items)) throw new Error('无法读取复盘目录。');
        if (which===0) {pending=data.items.length; badge();}
        if (!data.items.length) return empty(which);
        const list=el('div','rf-list');
        for (const row of data.items) {
          const b=button('',()=>read(row,which),'rf-line');
          const name=el('span','rf-name');
          name.append(el('strong','',mask(row.title||row.key)),el('code','',mask(row.key)));
          const source=which===0 ? row.project+' · '+row.created : 'v'+row.version+(row.review_due?' · 待复查':'');
          b.append(name,el('span','rf-muted',mask(source)),el('span','rf-angle','›'));
          list.append(b);
        }
        body.append(list);
      } catch (err) {
        if (ticket!==sequence) return;
        body.replaceChildren(button('重新读取',()=>showTab(which)));
        status(err.message);
      }
    }
    function back(which) {
      return button('‹ 返回'+(which?'经验目录':'待确认列表'),()=>showTab(which),'btn btn-text');
    }
    function record(item) {
      const wrap=el('div','rf-reading');
      wrap.append(el('h4','',mask(item.title || item.key)),el('code','',mask(item.key+' · v'+item.version)),
        el('pre','rf-text',mask(item.text)));
      return wrap;
    }
    function dismissButton(row) {
      return button('放弃本地候选',()=>submit(row,'dismiss'),'btn btn-ghost btn-sm');
    }
    function review(row, data) {
      const c=data.proposal,fields=data.fields, old=data.existing;
      const wrap=el('div','rf-reading');
      wrap.append(el('h4','',mask(c.title)),el('code','',mask(c.key)));
      const meta=[old?'修订 v'+old.version:'base_id' in c?'修订':'新建',fields.tier||old?.tier||'warm',
        '来源 '+c.project, '复查 '+fields.review_after];
      if (fields.last_verified_at || old?.last_verified_at) meta.push('核实 '+(fields.last_verified_at||old.last_verified_at));
      wrap.append(el('p','rf-muted',mask(meta.join('  ·  '))));
      const notes=el('dl','rf-notes');
      for (const [key,label] of [['context','适用场景'],['problem','问题'],['method','做法'],['limits','边界与例外'],['evidence','实践依据'],['tags','标签']]) {
        const v=key==='evidence'?c.evidence.map(t=>'• '+t).join('\n'):key==='tags'?fields.tags:c[key];
        notes.append(el('dt','',label),el('dd','',mask(v)));
      }
      wrap.append(notes);
      if (old) {
        const before=el('details','rf-old');
        before.open=true;
        before.append(el('summary','','核对原文 · v'+old.version),
          el('p','rf-muted',mask([old.tags,old.last_verified_at && '核实 '+old.last_verified_at,old.review_after && '复查 '+old.review_after].filter(Boolean).join(' · '))),
          el('pre','rf-text',mask(old.text)));
        wrap.append(before);
      }
      if (data.blocked || !canWrite()) wrap.append(el('p','rf-warn',mask(data.blocked || '当前连接只读。')));
      if (data.similar.length) wrap.append(el('p','rf-muted',mask(data.similar.map(t=>t.key).join('、'))));
      const controls=el('div','rf-choices');
      const save=button(old?'确认修订':'确认入库',()=>submit(row,'approve',data.preview_id),'btn btn-primary btn-sm');
      save.disabled=!!data.blocked||!canWrite();
      controls.append(dismissButton(row),save);
      wrap.append(controls);
      body.append(wrap);
    }
    async function read(row,which) {
      if (busy) return;
      const ticket=++sequence;
      body.replaceChildren(back(which),el('p','rf-muted','正在核对…'));
      status('');
      try {
        const data=await apiFetch((which?'/api/memories/':'/api/reflections/')+row.id);
        if (ticket!==sequence) return;
        body.replaceChildren(back(which));
        if (which) {
          if (data.item?.key!==row.key) throw new Error('条目已变化，请刷新目录。');
          body.append(record(data.item));
        } else review(row,data);
        body.scrollTop=0;
      } catch(err) {
        if (ticket!==sequence) return;
        body.replaceChildren(back(which),button('重试',()=>read(row,which)));
        if (!which) body.append(dismissButton(row));
        status(err.message);
      }
    }
    async function submit(row, action, preview_id) {
      if (busy) return;
      const publish=action==='approve';
      const message=publish?'已核对实践依据和例外，确认将 '+mask(row.key)+' 保存到共享记忆库？':
        '放弃本机候选 '+mask(row.key)+'？共享记忆不会改变。';
      if (!window.confirm(message)) return;
      lock(true);
      status(publish?'正在重新核对版本并保存…':'正在处理…');
      try {
        const {result}=await apiFetch('/api/reflections/'+row.id+'/'+action,
          {method:'POST',body:{confirmed:true,preview_id}});
        if (!result?.ok || (publish ? result.key!==row.key : result.action!=='dismissed')) {
          throw new Error('操作结果未核实，请刷新后核对。');
        }
        lock(false);
        pending=Math.max(0,pending-1);
        badge();
        if (publish) {close(); await saved(result);}
        else {toast('已放弃本机候选','success'); await showTab(0);}
      } catch (err) {
        lock(false);
        status(err.message);
      }
    }
    open.addEventListener('click',()=>{
      modal.classList.remove('hidden');
      $('reflectionClose').focus();
      return showTab(0);
    });
    $('reflectionClose').addEventListener('click',close);
    tabs.forEach((b,i)=>b.addEventListener('click',()=>showTab(i)));
    modal.addEventListener('click',evt=>{if(evt.target===modal) close();});
    modal.addEventListener('keydown',evt=>{
      if (evt.key!=='Tab') return;
      const all=Array.from(modal.querySelectorAll('button:not(:disabled),summary'));
      const first=all[0],last=all.at(-1);
      if (!first) {evt.preventDefault();return;}
      if ((evt.shiftKey && document.activeElement===first)||(!evt.shiftKey && document.activeElement===last)) {
        evt.preventDefault();(evt.shiftKey?last:first).focus();
      }
    });
    $('rfCopy').addEventListener('click',async()=>{
      try {
        await navigator.clipboard.writeText(prompt);
        toast('复盘请求已复制，粘贴到对应项目的 AI 对话即可。','success');
      } catch {status(prompt);}
    });
    return {close,update};
  };
})();
