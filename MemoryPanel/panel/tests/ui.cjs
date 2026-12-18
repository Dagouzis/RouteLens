'use strict';

// Run with node tests/ui.cjs. Uses an isolated in-memory DOM and no network or browser.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = name => fs.readFileSync(path.join(__dirname, '..', 'web', name), 'utf8');
const app = source('app.js');

class Element {
  constructor(type = 'div', classes = '') {
    this.tagName = type.toUpperCase();
    this.value = '';
    this.disabled = false;
    this.style = {};
    this.dataset = {};
    this.children = [];
    this.handlers = {};
    this.selectedOptions = [{textContent:'All'}];
    const set = new Set(classes.split(/\s+/));
    this.classList = {
      add: x => set.add(x), remove: x => set.delete(x),
      contains: x => set.has(x), toggle: (x, yes) => yes ? set.add(x) : set.delete(x),
    };
  }
  replaceChildren(...kids) { this.children = kids; }
  set innerHTML(x) { this.children = []; this.html = x; }
  get innerHTML() { return this.html || ''; }
  append(...kids) { this.children.push(...kids); }
  appendChild(k) { this.children.push(k); }
  setAttribute(k,v) { this[k] = v; }
  addEventListener(k, fn) { this.handlers[k] = fn; }
  querySelectorAll() { return []; }
  querySelector(x) { return this[x] ||= new Element(); }
  focus() {}
  select() {}
  reset() {}
  scrollIntoView() {}
  click() { return this.handlers.click?.({target:this}); }
}

const ids = new Map();
for (const m of source('index.html').matchAll(/<(\w+)\b([^>]*)>/gs)) {
  const id = m[2].match(/\bid="([^"]+)"/)?.[1];
  if (!id) continue;
  assert(!ids.has(id), 'duplicate id ' + id);
  ids.set(id, new Element(m[1], m[2].match(/\bclass="([^"]+)"/)?.[1]));
}
function el(id) {
  assert(ids.has(id), 'missing element ' + id);
  return ids.get(id);
}
for (const m of app.matchAll(/\$\('(\w+)'\)/g)) el(m[1]);
const document = Object.assign(new Element('document'), {
  createElement: k => new Element(k), body: new Element(), documentElement: new Element(), getElementById: el,
});

const seed = {
  id:1, key:'project.foo', title:'title override', tags:'one', source:'team', tier:'core',
  version:3, expires_at:'', text:'one', last_verified_at:'', review_after:'', changed_by:'team',
  updated_at:'2026-08-06 22:56:10', created_at:'2025-02-03 14:04:00', review_due:true,
};
const rows = [
  seed,
  {...seed, id:2, key:'project.x', updated_at:'2026-01-02 00:00:00',
    created_at:'2026-01-01 00:00:00', review_due:false, title:'bar'},
  {...seed, id:3, key:'project.old', expired:true},
];
const trash = [{...seed, id:4, key:'project.in_trash', deleted_at:'2026-08-01 00:00:00'}];
const calls = [];
const summary = {review_due:1,expiring:0,review_soon:1,as_of:'2026-12-31',days:7};
let legacy = false;
let role = 'admin';
let next = null;
function response(data, status = 200) {
  return {
    status, ok:status >= 200 && status < 300,
    json: async () => JSON.parse(JSON.stringify({ok:true, ...data})),
  };
}
function request(path, options) {
  assert.equal(options.headers['X-Memory-Panel'], '1');
  if (options.body) assert.equal(options.headers['Content-Type'], 'application/json');
  const data = JSON.parse(options.body || '{}');
  calls.push({path, method:options.method || 'GET', data});
  if (next) {
    const fn = next;
    next = null;
    return fn();
  }
  if (path === '/api/health') return response({stats:{}, latencyMs:1});
  if (path.startsWith('/api/classes?')) return response({
    classes:[{class:'project',prefix:'project.',count:2}], total_items:2,
    reminders:legacy ? null : summary,
    capabilities:{role,client:'memorypanel',schema_version:'2.3'},readOnly:role==='reader',
  });
  if (path === '/api/reminders') return response({reminders:{...summary,review_soon:null}});
  if (path.startsWith('/api/reminders?kind=')) {
    const kind = path.split('=')[1];
    const {text,...row} = rows[kind === 'review_due' ? 0 : 1];
    const items = summary[kind] ? [{...row,chars:text.length,review_after:kind==='review_due'?'2026-12-30':'2027-01-04'}] : [];
    return response({reminders:summary,items});
  }
  if (path.startsWith('/api/index?') || path.startsWith('/api/search?')) return response({
    items:rows.slice(0,2).map(({text,...r})=>({...r,chars:text.length})),
  });
  if (!options.method && /^\/api\/memories\/\d+/.test(path) && !path.endsWith('/history')) {
    return response({item:rows[Number(path.split('/')[3].split('?')[0])-1]});
  }
  if (path === '/api/trash') return response({items:trash});
  if (path.endsWith('/history')) return response({items:[{...seed,version:2}], current:rows[0]});
  if (!options.method) return response({
    items:rows, stats:{schema_version:'2.3', total:rows.length},
    capabilities:{role,client:'memorypanel'}, complete:true, readOnly:role === 'reader',
  });
  const id = Number(path.split('/')[3]) || 9;
  const version = (data.version || 0) + 1;
  const item = {...seed, id, version, key:data.new_key || data.key || seed.key};
  return response({result:{ok:true, action:'updated', id, version, key:item.key, item}});
}

const context = vm.createContext({
  document, window:{confirm:() => true}, setTimeout:() => 0, fetch:request,
  localStorage:{getItem:() => null, setItem:() => {}}, console,
});
vm.runInContext(source('redactor.js'), context);
vm.runInContext(source('tree.js'), context);
vm.runInContext(source('reflection.js'), context);
// Expose the closure only in this test VM, never in the deployed page.
vm.runInContext(app.replace('  init();', `
  window.ui = {
    init, state, setViewMode, loadMemories, openEditorModal, handleEditorSubmit, mergeDraft,
    getFilteredMemories, resetAllFilters, exportRecords, newSnapshot, openDrawer,
    openDeleteModal, confirmDelete, openRename, submitRename, showVersions, mutate, localTime,
  };`), context);
const ui = context.window.ui;
const submit = () => ui.handleEditorSubmit({preventDefault() {}});
const lastWrite = () => calls.filter(c => c.method !== 'GET').at(-1);
const hidden = id => el(id).classList.contains('hidden');

function findNode(test, node=el('libraryBody')) {
  if (test(node)) return node;
  for (const child of node.children) {
    const found = findNode(test,child);
    if (found) return found;
  }
}

async function testReflections() {
  const row={id:'a'.repeat(32),key:'lesson.review',project:'demo',title:'demo title',created:'2026-12-17'};
  const rf=fn=>findNode(fn,el('rfBody'));
  const sequence=calls.length;
  next=()=>response({items:[row]});
  await el('reflectionBtn').click();
  assert(!hidden('reflectionModal'));
  assert.equal(calls.at(-1).path,'/api/reflections');
  const report={proposal:{...row,evidence:['practice one','practice two']},
    fields:{tier:'warm',review_after:'2027-03-17',tags:'lesson'},preview_id:'e'.repeat(64),similar:[]};
  next=()=>response(report);
  await rf(n=>n.className==='rf-line').click();
  const accept=rf(n=>n.textContent==='确认入库');
  assert(!accept.disabled);
  context.window.confirm=()=>false;
  await accept.click();
  assert.equal(calls.length,sequence+2);
  context.window.confirm=()=>true;
  next=()=>response({ok:false,error:'preview changed'},409);
  await accept.click();
  assert.equal(calls.at(-1).data.preview_id,report.preview_id);
  assert.equal(calls.at(-1).data.confirmed,true);
  assert(!hidden('reflectionModal') && !hidden('rfStatus'));
  let resolveList;
  next=()=>new Promise(resolve=>{resolveList=resolve;});
  const late=el('rfLibrary').click();
  el('reflectionClose').click();
  resolveList(response({items:[row]}));
  await late;
  assert.equal(el('rfBody').children.length,0);
  assert.deepEqual(calls.slice(sequence).filter(c=>c.method!=='GET').map(c=>c.path),
    ['/api/reflections/'+row.id+'/approve']);
  calls.splice(sequence); // Keep the editor suite's write log independent.
  console.log('OK reflection explicit approval, stale preview, discard delayed response');
}

async function testReminders() {
  const reminder = kind => findNode(n => n.dataset.reminder === kind);
  const entry = () => findNode(n => n.className?.includes('lib-record'));
  const home = () => el('libraryPath').children[0].click();
  const start = calls.length;
  assert.equal(reminder('review_due').children[2].textContent,1);
  assert.equal(reminder('expiring').children[2].textContent,0);
  await reminder('review_due').click();
  assert.equal(calls.at(-1).path,'/api/reminders?kind=review_due');
  assert(findNode(n=>n.textContent==='待复查 2026-12-30'));
  assert.equal(ui.state.memories.length,0);
  await entry().click();
  assert.equal(calls.at(-1).path,'/api/memories/1?include_expired=0');
  assert.equal(ui.state.drawerItemId,1);
  assert.equal(el('libraryPath').children[2].textContent,'待复查');
  await el('closeDrawerBtn').click();
  assert(entry());
  assert.equal(ui.state.memories.length,0);
  home();
  await reminder('expiring').click();
  assert.equal(calls.at(-1).path,'/api/reminders?kind=expiring');
  assert(!entry());
  assert.equal(calls.length-start,3);
  home();
  next=()=>response({ok:false,error:'offline'},502);
  await reminder('review_soon').click();
  await findNode(n=>n.textContent==='重新打开目录').click();
  assert.equal(calls.at(-1).path,'/api/reminders?kind=review_soon');
  assert(findNode(n=>n.textContent==='复查日 2027-01-04'));
  home();
  let old;
  next=()=>new Promise(resolve=>{old=resolve;});
  const pending=reminder('review_due').click();
  legacy=true;
  await el('refreshBtn').click();
  old(response({reminders:summary,items:[seed]}));
  await pending;
  assert(!entry() && !reminder('review_due'));
  assert.equal(calls.at(-1).path,'/api/classes?include_expired=0');
  await reminder('check').click();
  assert.equal(calls.at(-1).path,'/api/reminders');
  assert.equal(reminder('review_soon').disabled,true);
  assert.equal(reminder('review_soon').children[2].textContent,'需升级服务');
  assert.equal(calls.filter(c=>c.path==='/api/memories').length,0);
  legacy=false;
  console.log('OK reminder counts, directory, reader, retry, stale response and explicit legacy check');
}

async function test() {
  const redact = context.window.MemoryRedactor;
  for (const value of ['密码 DemoExample42','Bearer not_a_real_token','api_key=demo-EXAMPLE-123',
      'pbk：' + 'A'.repeat(43),'https://sample:demo@example.invalid',
      '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----']) {
    assert.equal(redact.blocksWrite(value,'node.demo'),true);
    assert.equal(redact.redactText(value,'standard').includes('DemoExample'),false);
  }
  assert.equal(redact.blocksWrite('UUID：见本机节点配置。密码：见原本地存档','node.demo'),false);
  assert.equal(redact.blocksWrite('文件校验 ' + 'f'.repeat(64),'project.docs'),false);
  console.log('OK credential checks and safe references');
  await ui.init();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.state.admin, true);
  assert.equal(ui.state.viewMode,'tree');
  assert.equal(ui.state.memories.length,0);
  assert.deepEqual(calls.map(c=>c.path),['/api/classes?include_expired=0']);
  const branch=()=>el('libraryNav').children[1].children[0];
  const folder=()=>branch().children[0];
  const child=n=>branch().children[1].children[n].children[0];
  await folder().click();
  assert.deepEqual(calls.map(c=>c.path),['/api/classes?include_expired=0','/api/index?prefix=project.&include_expired=0']);
  assert.equal(ui.state.memories.length,0);
  await folder().click();
  await folder().click();
  assert.equal(calls.length,2);
  await child(0).click();
  assert.equal(calls[2].path,'/api/memories/1?include_expired=0');
  assert.equal(ui.state.memories.length,1);
  assert.equal(ui.state.memories[0].text,'one');
  await el('closeDrawerBtn').click();
  assert.equal(ui.state.memories.length,0);
  let resolveOld;
  next=()=>new Promise(resolve=>{resolveOld=resolve;});
  const delayed=child(0).click();
  await child(1).click();
  resolveOld(response({item:rows[0]}));
  await delayed;
  assert.equal(ui.state.drawerItemId,2);
  el('searchInput').handlers.input({target:{value:'foo'}});
  await el('remoteSearchBtn').click();
  assert.equal(calls.at(-1).path,'/api/search?q=foo&include_expired=0');
  assert.equal(ui.state.memories.length,0);
  await el('refreshBtn').click();
  assert(calls.at(-1).path.startsWith('/api/classes?'));
  assert.equal(calls.filter(c=>c.path==='/api/memories').length,0);
  console.log('OK tree startup, branch cache, one body, stale response, search and refresh');
  await testReminders();
  await testReflections();
  await ui.setViewMode('cards');
  assert.equal(calls.at(-1).path,'/api/memories');
  assert.equal(ui.localTime(seed.updated_at), '2026-08-07 06:56:10');
  assert.equal(ui.getFilteredMemories().length, 2);
  assert.equal(ui.getFilteredMemories()[0].id, 1);
  ui.state.query = 'project.foo override';
  assert.equal(ui.getFilteredMemories().length, 1);
  ui.state.query = '';
  ui.state.lifecycle = 'expired';
  assert.equal(ui.getFilteredMemories()[0].id, 3);
  ui.state.lifecycle = 'review';
  assert.equal(ui.getFilteredMemories().length, 1);
  ui.resetAllFilters();
  console.log('OK startup, filters, sort and timezone');

  ui.openEditorModal(ui.state.memories[0]);
  assert.equal(el('inputKey').readOnly, true);
  vm.runInContext("Date.now = () => Date.parse('2026-12-31T16:01:00Z')",context);
  el('verifiedToday').click();
  assert.equal(el('inputVerified').value,'2027-01-01');
  el('reviewWeek').click();
  assert.equal(el('inputReview').value,'2027-01-08');
  el('reviewMonth').click();
  assert.equal(el('inputReview').value,'2027-01-31');
  el('reviewClear').click();
  assert.equal(el('inputReview').value,'');
  el('inputVerified').value='';
  assert(!lastWrite());
  console.log('OK Beijing-day review presets affect only the draft');
  el('inputText').value = 'x'.repeat(3501);
  await submit();
  assert(!lastWrite());
  assert(!hidden('editorModal'));
  el('inputText').value = 'draft';
  next = () => response({result:{ok:false,error:'refused'}});
  await submit();
  assert(!hidden('editorModal'));
  assert.equal(el('inputText').value, 'draft');
  assert.deepEqual(lastWrite().data, {version:3, text:'draft'});
  next = () => response({result:{ok:true, id:88, version:4, action:'wrong', item:{id:88, version:4}}});
  await submit();
  assert(!hidden('editorModal'));
  rows[0] = {...seed, version:4, title:'other client title'};
  next = () => response({ok:false,error:'conflict'}, 409);
  await submit();
  assert(!hidden('compareBox'));
  assert.equal(el('inputText').value, 'draft');
  ui.mergeDraft();
  assert.equal(el('inputTitle').value, 'other client title');
  assert.equal(el('inputText').value, 'draft');
  await submit();
  assert(hidden('editorModal'));
  assert.deepEqual(lastWrite().data, {version:4,text:'draft'});
  console.log('OK draft safety, optimistic conflict, differential patch and merge');

  ui.openEditorModal(null);
  el('inputKey').value = 'project.b';
  el('inputText').value = 'new';
  el('inputTier').value = 'temp';
  const before = calls.length;
  await submit();
  assert.equal(calls.length, before);
  el('inputExpires').value = '2099-04-09';
  await submit();
  assert.equal(lastWrite().data.key, 'project.b');
  assert(hidden('editorModal'));
  ui.openDrawer(ui.state.memories[0]);
  ui.openRename();
  el('renameKey').value = 'project.renamed';
  await ui.submitRename({preventDefault() {}});
  assert.deepEqual(lastWrite().data, {version:4,new_key:'project.renamed'});
  assert.equal(lastWrite().path, '/api/memories/1/rename');
  await ui.showVersions(false);
  assert.equal(el('versionsBody').children.length, 1);
  await el('versionsBody').children[0].children.at(-1).children.at(-1).click();
  assert.deepEqual(lastWrite().data, {target_version:2,version:4});
  ui.openDeleteModal(ui.state.memories[0]);
  await ui.confirmDelete();
  assert.deepEqual(lastWrite().data, {version:4});
  assert.equal(lastWrite().method, 'DELETE');
  await ui.showVersions(true);
  const bar = el('versionsBody').children[0].children.at(-1);
  bar.children[0].value = 'project.available';
  await bar.children[1].click();
  assert.deepEqual(lastWrite().data, {new_key:'project.available',version:3});
  console.log('OK create, temp, rename, soft delete, history restore and trash fallback key');
  const preview = {ok:true,dry_run:true,preview_id:'a'.repeat(64),expired_count:1,purgeable:0,
    expired:[rows[2]],purge_items:[],total:3,review_due:[],oversized:[],unkeyed_count:0};
  next=()=>response({result:{...preview,preview_id:undefined,purge_items:undefined}});
  await el('auditBtn').click();
  assert.equal(el('versionsBody').children.length,1);
  assert(el('versionsBody').children[0].textContent.includes('批量操作已禁用'));
  el('closeVersionsBtn').click();
  next=()=>response({result:preview});
  await el('auditBtn').click();
  assert.deepEqual(lastWrite().data,{dry_run:true});
  const clean=el('versionsBody').children.at(-1);
  context.window.confirm=()=>false;
  await clean.click();
  assert.deepEqual(lastWrite().data,{dry_run:true});
  context.window.confirm=()=>true;
  next=()=>response({ok:false,error:'preview_changed'},409);
  await clean.click();
  assert(clean.disabled);
  assert.deepEqual(lastWrite().data,{dry_run:false,preview_id:preview.preview_id});
  el('closeVersionsBtn').click();
  console.log('OK admin preview, cancel and stale preview rejection');

  const items = Array.from({length:511}, (_,i) => ({
    ...seed, id:i+1, _tags:['private'], title:'sample@example.test', tags:'sample@example.test',
    source:'sample@example.test', text:'sample@example.test',
  }));
  const stats = {total:511, schema_version:'2.3'};
  const all = ui.newSnapshot({complete:true, stats, items});
  const raw = ui.exportRecords(all, false);
  for (const k of Object.keys(seed)) assert.equal(raw[0][k], items[0][k]);
  assert(!('_tags' in raw[0]));
  assert(!JSON.stringify(ui.exportRecords(all, true)).includes('sample@example.test'));
  assert.throws(() => ui.newSnapshot({complete:true, stats:{total:510}, items}));
  assert.throws(() => ui.newSnapshot({complete:true, stats:{total:2}, items:[seed,seed]}));
  assert.throws(() => ui.newSnapshot({complete:true, stats, items:items.map(r => ({...r, key:undefined}))}));
  role = 'writer';
  await ui.loadMemories(false);
  assert(!ui.state.readOnly && !ui.state.admin);
  role = 'reader';
  await ui.loadMemories(false);
  assert(el('newMemoryBtn').disabled && hidden('trashBtn'));
  await assert.rejects(ui.mutate('/api/memories','POST',{}));
  console.log('OK 511 records, raw and masked snapshots, completeness and read-only fallback');
}
test().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
