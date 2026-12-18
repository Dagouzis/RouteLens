'use strict';
(() => {
const $=id=>document.getElementById(id);
const all=s=>[...document.querySelectorAll(s)];
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ico=n=>'<svg class="ico" aria-hidden="true"><use href="#i-'+n+'"/></svg>';
all('[data-ico]').forEach(e=>e.outerHTML=ico(e.dataset.ico));
const pad=n=>String(n).padStart(2,'0');
const clock=t=>new Date(t).toTimeString().slice(0,8);
const stamp=t=>{let d=new Date(t);return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+' '+clock(t)};
const names=['Codex','Antigravity'],colors=['cyan','violet'];
const rules={process:'进程规则',default:'默认代理',other:'其他规则',unknown:'未识别'};
const labels=['专用节点','默认节点'];
const appIcons=[
'<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2.35" stroke-linecap="round" stroke-linejoin="round"><path d="M9 25H7a6.2 6.2 0 0 1-2-11.9A10 10 0 0 1 24 10a7.6 7.6 0 0 1-.5 15H13"/><path d="m10 12 4 4-4 4m7 0h5"/></svg>',
'<svg viewBox="0 0 34 34" fill="none"><defs><linearGradient id="agy" x1="0" y1="1" x2="1" y2="1"><stop stop-color="#42bbff"/><stop offset=".29" stop-color="#678fff"/><stop offset=".54" stop-color="#c28bfa"/><stop offset=".78" stop-color="#ff9fad"/><stop offset="1" stop-color="#ffc388"/></linearGradient></defs><path d="M3 26C13 25 11 7 17 7S21 25 31 26" stroke="url(#agy)" stroke-width="5.1" stroke-linecap="round"/><path d="M12 25Q17 29 22 25" stroke="#daa7ff" stroke-width="2.5" stroke-linecap="round"/></svg>'];
const offline=!!$('recording');
let items=[],frozen=null,index=0,page='overview',period=60,filter='all',chunk=0,events=[],lost=false;
let hideNames=false,still=matchMedia('(prefers-reduced-motion: reduce)').matches,compare=false,playTimer=null;
let pointCache=null,hoverPoint=null,wireKey='',eventKey='',notifTimer;
const list=()=>frozen||items;
const current=()=>list()[frozen?index:items.length-1];
const nodeName=(n,i)=>hideNames||!n.known?labels[i]:n.name||labels[i];
const targetName=(s,a)=>{let i=s.nodes.findIndex(n=>n.key===a.target);return i<0?'目标未识别':nodeName(s.nodes[i],i)};
const pretty=v=>v<0?['—','KB/s']:v>=1048576?[(v/1048576).toFixed(2),'MB/s']:v>=1024||v===0?[(v/1024).toFixed(1),'KB/s']:[String(Math.round(v)),'B/s'];
function toast(msg){$('toast').hidden=false;$('toast').textContent=msg;clearTimeout(notifTimer);notifTimer=setTimeout(()=>$('toast').hidden=true,2600)}
function configInfo(s){
 if(!s.client)return '未检测到 v2rayN 进程。请确认应用正在运行。';
 if(s.conf)return '已读取本机配置，代理入口端口为 '+s.port+'。';
 let reason={
  path:'检测到 v2rayN，但无法确认程序所在目录。',
  access:'Windows 未允许读取运行配置。',
  missing:'当前程序目录下找不到 binConfigs/config.json。',
  format:'当前配置中没有可识别的 Xray 代理入口或出站。',
  read:'运行配置正在更新或暂时无法读取。'
 }[s.configIssue] || '暂未读到运行配置。';
 return reason+(s.core?'仍可从连接表确认本机端口 '+s.port+'。':'请检查 v2rayN 当前是否使用 Xray 核心。')+' 面板将自动重试。';
}
function status(s){
 if(!s.client)return ['v2rayN 未运行','var(--warn)'];
 if(!s.conf)return [s.core?'仅显示连接':'配置待读取','var(--warn)'];
 if(!s.core)return ['未检测到监听','var(--warn)'];
 if(s.shared)return ['共用节点','var(--violet)'];
 if(s.apps.every(a=>s.nodes.some(n=>n.key===a.target&&n.known)))return ['规则已分流','var(--green)'];
 return ['规则待确认','var(--warn)'];
}
function spark(i,seq){
 let vals=seq.slice(-36).map(s=>s.apps[i].connections);
 if(vals.length<2)return '<span class="chev">'+ico('ChevronRight')+'</span>';
 let max=Math.max(2,...vals),xy=vals.map((v,k)=>[(k+36-vals.length)*1.48,24-v*20/max]);
 let points=xy.map(p=>p.join(',')).join(' '),[x,y]=xy.at(-1);
 return '<svg class="spark" viewBox="0 0 54 29" fill="none" style="color:var(--t)" aria-hidden="true"><defs><linearGradient id="sp'+i+'" x1="0" x2="0" y1="0" y2="1"><stop stop-color="currentColor" stop-opacity=".2"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs><polygon points="'+xy[0][0]+',29 '+points+' '+x+',29" fill="url(#sp'+i+')" stroke="none"/><polyline points="'+points+'" stroke-linejoin="round" stroke-width="1.6"/><circle cx="'+x+'" cy="'+y+'" r="2" fill="var(--t)"/></svg>';
}
function renderMap(s,seq){
 let [text,color]=status(s);
 $('state').style.setProperty('--badge',color);
 $('state').innerHTML=ico(s.shared?'Merge':'Split')+text;
 $('port').textContent=s.port?':'+s.port:'—';$('core').classList.toggle('off',!s.core);
 $('tun').textContent='TUN '+(s.tun===null?'未知':s.tun?'开启':'关闭');
 $('tun').style.setProperty('--led',s.tun?'var(--green)':'#70839d');
 all('.entity').forEach((el,k)=>{
  let i=k%2,isApp=k<2,a=isApp?s.apps[i]:s.nodes[i],title=isApp?names[i]:nodeName(a,i);
  let online=a.connections>0&&s.core,off=isApp?!a.running:!a.known||!s.core;
  el.classList.toggle('off',off);
  let note=off?(isApp?'未运行':!s.conf?'出口未确认':a.known?'未检测到监听':'未识别'):!s.core?(s.conf?'监听未就绪':'端口未确认'):a.connections<0?'不可观测':(isApp?'本地连接':'节点连接')+' <b>'+a.connections+'</b>';
  let led=online?'var(--green)':off?'var(--soft)':'var(--warn)';
  el.title=title+' · 点击查看详情';
  el.innerHTML='<span class="logo">'+(isApp?appIcons[i]:ico('Server'))+'</span><span class="details"><strong>'+esc(title)+'</strong><span class="sub"><span class="dot" style="--led:'+led+'"></span>'+note+'</span></span>'+(isApp?spark(i,seq):'<span class="chev">'+ico('ChevronRight')+'</span>');
  if(isApp){let tag=$('rule'+i);tag.textContent=rules[a.rule];tag.classList.toggle('off',!online)}
 });
 drawWires(s);
}
function drawWires(s){
 if(!s||page!=='overview')return;
 const graph=$('graph'),w=graph.clientWidth,h=graph.clientHeight;
 if(!w||!h)return;
 const gap=graph.querySelector('.apps').offsetWidth,core=$('core').clientWidth;
 let key=[w,h,gap,core,s.core,s.shared,...s.apps.map(a=>a.connections>0),...s.nodes.map(n=>n.connections>0)].join('-');
 if(wireKey===key)return;
 wireKey=key;
 let svg='',c=w/2,t=h*.5,b=Math.min(core*.208,h*.276);
 for(let i=0;i<2;i++){
  const sign=i?1:-1,y=h*(i?.75:.25),end=t+sign*Math.min(15,h*.052),color=i?'#ae95ff':'#48e6d4';
  for(let side=0;side<2;side++){
   const active=s.core&&(side?s.nodes[i]:s.apps[i]).connections>0,ink=active?color:'#506378';
   const x=gap-1,d=c-b-x;
   const q=x+d*.42;
   $('rule'+i).style.left=(x+Math.max(31,d*.24))+'px';$('rule'+i).style.top=(y-17)+'px';
   let path='M'+x+' '+y+' H'+q+' C'+(q+d*.26)+' '+y+' '+(q+d*.25)+' '+end+' '+(c-b)+' '+end+' H'+c;
   let tr=side?'translate('+w+',0) scale(-1,1)':'';
   svg+='<g transform="'+tr+'"><path d="'+path+'" stroke="'+ink+'" stroke-opacity=".12" stroke-width="7" style="filter:blur(4px)"/><path d="'+path+'" stroke="'+ink+'" stroke-width="1.6" stroke-opacity=".72" '+(active?'':'stroke-dasharray="4 5"')+'/>';
   if(active)svg+='<g style="--period:'+(i?4.6:3.8)+'s" '+(side?'class="ret"':'')+'><path d="'+path+'" pathLength="100" stroke="'+ink+'" stroke-width="3" stroke-dasharray="8 92" stroke-linecap="round" class="packet" opacity=".55"/><path d="'+path+'" pathLength="100" stroke="#edffff" stroke-width="2.4" stroke-dasharray="2 98" stroke-linecap="round" class="packet"/></g>';
   svg+='<circle cx="'+(x+1)+'" cy="'+y+'" r="7" fill="'+ink+'" opacity=".16"/><circle cx="'+(x+1)+'" cy="'+y+'" r="4.2" stroke="'+ink+'" stroke-width="1.7" fill="#0d1b29"/><circle cx="'+(x+1)+'" cy="'+y+'" r="1.7" fill="'+ink+'"/></g>';
  }
 }
 $('wires').innerHTML=svg;
}
function plotChart(seq,s){
 const svg=$('plot'),W=$('chart').clientWidth,H=$('chart').clientHeight;
 if(!W||!H)return;
 let end=seq.at(-1).time,span=period*1000;
 if(frozen){end=Math.min(end,Math.max(s.time+span*.25,seq[0].time+span))}
 let start=end-span,view=seq.filter(v=>v.time>=start&&v.time<=end);
 if(compare)view=view.map(v=>({time:v.time,rx:v.core?v.apps[0].connections:-1,tx:v.core?v.apps[1].connections:-1}));
 const max=Math.max(compare?4:1024,...view.map(v=>Math.max(v.rx,v.tx)));
 const scale=compare?1:max>=1048576?1048576:1024,unit=compare?'条':scale===1024?'KB/s':'MB/s';
 let step=max/scale/4,magnitude=Math.pow(10,Math.floor(Math.log10(step)));
 step=([1,1.5,2,2.5,3,4,5,6,8,10].find(x=>x*magnitude>=step)||10)*magnitude;
 if(compare)step=Math.ceil(max/4);
 const left=W<430?54:68,right=W-9,top=11,base=H-28;
 const x=v=>left+(v.time-start)*(right-left)/span,y=v=>base-Math.max(0,v)*(base-top)/(scale*4*step);
 let out='';
 for(let i=0;i<=4;i++){
  let yy=base-(base-top)*i/4;
  out+='<text text-anchor="end" x="'+(left-9)+'" y="'+(yy+4)+'">'+(i===0?'0':+(i*step).toFixed(2)+(i===4?' '+unit:''))+'</text><path stroke="#273649" stroke-dasharray="'+(i?'3 4':'none')+'" d="M'+left+' '+yy+' H'+right+'"/>';
 }
 let ticks=W<430?3:W<620?4:6;
 for(let i=0;i<=ticks;i++){
  let at=start+span*i/ticks;
  out+='<text text-anchor="'+(!i?'start':i===ticks?'end':'middle')+'" x="'+(left+(right-left)*i/ticks)+'" y="'+(H-4)+'">'+clock(at)+'</text>';
 }
 ['tx','rx'].forEach(k=>{
  let color=k==='rx'?'#48e6d4':'#ae95ff';
  out+='<defs><linearGradient id="g'+k+'" x1="0" x2="0" y1="0" y2="1"><stop stop-color="'+color+'" stop-opacity=".23"/><stop stop-color="'+color+'" offset="1" stop-opacity=".006"/></linearGradient></defs>';
  let path='',from=0,last=null;
  function flush(){
   if(!last)return;
   out+='<path fill="url(#g'+k+')" d="'+path+'L'+x(last)+' '+base+'H'+from+'Z"/><path d="'+path+'" stroke="'+color+'" stroke-width="2.1" stroke-linecap="round" fill="none"/>';
   out+='<circle cx="'+x(last)+'" cy="'+y(last[k])+'" r="3" fill="'+color+'" stroke="#101825" stroke-width="1.2"/>';
   last=null;
  }
  for(const v of view){
   if(v[k]<0||(last&&v.time-last.time>2300))flush();
   if(v[k]<0)continue;
   let vx=x(v),vy=y(v[k]);
   if(!last){path='M'+vx+' '+vy;from=vx}
   else if(compare)path+='H'+vx+'V'+vy;
   else {let r=(vx-x(last))*.37;path+='C'+(x(last)+r)+' '+y(last[k])+' '+(vx-r)+' '+vy+' '+vx+' '+vy}
   last=v;
  }
  flush();
 });
 if(!view.some(v=>v.rx>=0||v.tx>=0))out+='<text text-anchor="middle" x="'+W/2+'" y="'+H/2+'">'+(compare?'等待 Xray 监听':'等待网卡数据')+'</text>';
 if(frozen)out+='<path d="M'+x(s)+' '+top+'V'+base+'" stroke="#eaf3ff" stroke-dasharray="3 4" opacity=".7"/>';
 svg.innerHTML=out;pointCache={view,x,W};
 if(hoverPoint!==null)showTip(hoverPoint);
}
function showTip(px){
 if(!pointCache?.view.length)return;
 let {view,x,W}=pointCache;
 let v=view.reduce((a,b)=>Math.abs(x(a)-px)<Math.abs(x(b)-px)?a:b);
 if(Math.abs(x(v)-px)>Math.max(18,W/period)){hideTip();return}
 hoverPoint=px;
 $('cursor').hidden=$('tip').hidden=false;
 $('cursor').style.left=x(v)+'px';
 $('tip').style.left=Math.max(0,Math.min(W-156,x(v)+(px>W-163?-160:12)))+'px';
 $('tip').innerHTML='<time>'+clock(v.time)+'</time>'+['rx','tx'].map((k,i)=>'<div class="'+colors[i]+'"><span>'+(compare?names[i]:i?'上传':'下载')+'</span>'+(compare?(v[k]>=0?v[k]+' 条':'—'):pretty(v[k]).join(' '))+'</div>').join('');
 return v;
}
function hideTip(){hoverPoint=null;$('cursor').hidden=$('tip').hidden=true}
$('chart').onpointermove=e=>showTip(e.clientX-$('chart').getBoundingClientRect().left);
$('chart').onpointerleave=hideTip;
$('chart').onclick=e=>{let v=showTip(e.clientX-$('chart').getBoundingClientRect().left);if(v){hideTip();review(v.time)}};
function calcEvents(seq){
 let out=[],prev=null;
 for(const s of seq){
  const add=(icon,title,detail,idx=-1,warn=false)=>out.push({icon,title,detail,style:warn?'warn':colors[idx]||'system',key:['codex','agy'][idx]||'system',time:s.time});
  if(!prev){
   add('Radio','采样窗口起点',s.core?'已检测到 Xray 监听端口 '+s.port:'正在检查本机环境');
   if(s.conf)add('Split',status(s)[0],s.tun?'TUN 开启':s.tun===false?'TUN 关闭':'TUN 状态未知');
   else if(s.client)add('Split',status(s)[0],s.core?'本机代理连接可见，出口待确认':'详见路由诊断',-1,true);
  } else {
   if(s.time-prev.time>3500)add('Timer','采样间隔变化','间隔 '+Math.round((s.time-prev.time)/1000)+' 秒，缺失时段不做插值',-1,true);
   if(prev.core!==s.core)add('Radio',s.core?'Xray 恢复监听':'未检测到 Xray 监听',s.core?'端口 '+s.port:'可能正在重启或切换配置',-1,!s.core);
   if(s.tun!==prev.tun)add('Network','TUN 状态变化',s.tun===null?'未知':s.tun?'已开启':'已关闭');
   if(prev.shared!==s.shared||s.conf!==prev.conf)add('Split','路由状态变化',status(s)[0]);
   s.nodes.forEach((n,i)=>{
    let old=prev.nodes[i];
    if(n.name!==old.name||n.known!==old.known)add('Server',labels[i]+'变更',n.known?nodeName(n,i):'当前未识别');
    else if(n.known&&n.connections>=0&&old.connections>=0&&!!n.connections!==!!old.connections)
      add('Cable',n.connections?'节点有活动连接':'节点进入空闲',nodeName(n,i));
   });
  }
  s.apps.forEach((a,i)=>{
   const old=prev?.apps[i],n=names[i];
   if(!old||old.rule!==a.rule||old.target!==a.target)
    add('Route',n+' · '+rules[a.rule],targetName(s,a),i);
   if(!old)return;
   if(old.running!==a.running)add('Power',n+(a.running?' 已启动':' 已关闭'),'本机进程状态变化',i);
   else if(old.connections!==a.connections){
    const more=a.connections>old.connections;
    add(more?'ArrowUpRight':'ArrowDownRight',n+' 连接'+(more?'增加':'减少'),'本地 TCP 连接  '+old.connections+' → '+a.connections,i);
   }
  });
  prev=s;
 }
 return out.reverse();
}
function renderEvents(seq){
 const count=10,q=$('query').value.toLowerCase().trim();
 const key=[seq[0].time,seq.at(-1).time,filter,q,chunk,page,hideNames].join('/');
 if(key===eventKey)return;
 eventKey=key;events=calcEvents(seq);
 let selected=events.filter(e=>(filter==='all'||filter===e.key)&&(!q||(e.title+' '+e.detail+' '+clock(e.time)).toLowerCase().includes(q)));
 const pages=Math.max(1,Math.ceil(selected.length/count));chunk=Math.min(chunk,pages-1);
 const html=(arr,long)=>arr.map(e=>'<button class="event '+e.style+'" data-review="'+e.time+'" title="回看 '+clock(e.time)+'"><span class="ev-icon">'+ico(e.icon)+'</span><span class="evtext"><b>'+esc(e.title)+'</b><small>'+esc(e.detail)+'</small></span><time>'+clock(e.time)+'</time>'+(long?ico('ChevronRight'):'')+'</button>').join('');
 if(page==='overview'){
  const next=html(events.slice(0,4),false);
  if($('recent').dataset.head!==next){$('recent').innerHTML=next;$('recent').dataset.head=next}
 }else{
  $('eventtotal').textContent='共 '+selected.length+' 条 · 点击事件回看';
  $('eventlist').innerHTML=html(selected.slice(chunk*count,(chunk+1)*count),true)||'<div class="empty">没有匹配的事件</div>';
  $('pageInfo').textContent=(chunk+1)+' / '+pages;
  $('older').disabled=chunk===0;$('newer').disabled=chunk>=pages-1;
 }
}
function renderChecks(s){
 let checks=[],add=(icon,name,detail,ok,state)=>checks.push({icon,name,detail,ok,state});
 add('Monitor','v2rayN 配置',configInfo(s),s.conf,s.conf?'已读取':'需检查');
 add('Radio','Xray 核心',s.core?'检测到 Xray 正在监听本地端口。此项只反映本机服务状态。':'暂未检测到对应的 TCP 监听端口。若正在切换节点，可等几秒后再查看。',s.core,s.core?'监听中':'未检测到');
 let assigned=s.conf&&!s.shared&&s.apps.every(a=>s.nodes.some(n=>n.key===a.target&&n.known));
 add('Split','分流规则',!s.conf?'需要读取配置才能判断预计出口。':assigned?'常规代理连接按当前规则分别指向两个节点。域名、地址或特定端口的例外规则可能改变路径。':s.shared?'两个应用指向同一个出口。如需分流，可在当前规则集为 codex 指定唯一的节点别名。':'当前配置无法完整推断两个应用的出口。请在 v2rayN 核对进程名、出站别名和先后顺序。',assigned,assigned?'分别路由':s.shared?'共用节点':'未确定');
 s.apps.forEach((a,i)=>add('AppWindow',names[i],(a.running?rules[a.rule]+' → '+targetName(s,a)+'。'+(a.connections>0?'本机有 '+a.connections+' 条连接进入代理。':'当前未见本地代理连接。应用可能空闲、直连或通过 TUN 联网。'):'本机未检测到这个应用的进程。启动后会自动更新。'),a.connections>0,a.connections>0?'有连接':a.running?'暂无连接':'未运行'));
 s.nodes.forEach((n,i)=>{if(n.known)add('Server',labels[i],nodeName(n,i)+' · '+(n.connections<0?'无法按地址统计。域名节点、UDP 和其他核心的连接可能不可见。':n.connections?'Xray 到该端点有 '+n.connections+' 条 TCP 连接。无法从连接数推断请求频率。':'当前没有已建立的 TCP 连接。空闲时连接数为零属正常情况。'),n.connections>0,n.connections<0?'不可观测':n.connections?'有连接':'空闲')});
 $('checked').textContent=clock(s.time)+' · 只读检查';
 $('findings').innerHTML=checks.map(c=>'<div class="finding '+(c.ok?'cyan':'warn')+'"><span class="ev-icon">'+ico(c.icon)+'</span><strong>'+c.name+'</strong><p>'+esc(c.detail)+'</p><small>'+ico(c.ok?'CircleCheck':'CircleHelp')+c.state+'</small></div>').join('');
}
function render(){
 const s=current();
 if(!s)return;
 const seq=frozen?list().slice(0,index+1):items;
 const mode=offline?'离线回放':frozen?'已暂停':lost?'采样中断':'实时';
 $('status').textContent=mode;$('clock').textContent=clock(s.time);
 $('signal').style.setProperty('--led',offline?'var(--violet)':frozen||lost?'var(--warn)':'var(--green)');
 $('timeline').hidden=!frozen;
 $('pause').hidden=offline;
 $('pause').innerHTML=ico(frozen?'Play':'Pause');$('pause').title=frozen?'返回实时':'暂停画面';$('pause').setAttribute('aria-label',$('pause').title);
 document.body.classList.toggle('hold',!!frozen&&!playTimer||lost);
 if(frozen){
  $('scrub').max=frozen.length-1;$('scrub').value=index;
  $('scrub').style.setProperty('--position',(index/Math.max(1,frozen.length-1)*100)+'%');
  $('prev').disabled=!index;$('next').disabled=index>=frozen.length-1;
  $('review').textContent=offline?'实测回放':'历史回看';
  $('reviewTime').textContent=stamp(s.time);
  $('resume').innerHTML=ico(playTimer?'Pause':'Play')+(offline?(playTimer?'暂停':'播放'):'返回实时');
 }
 $('retention').textContent=offline?'离线数据 · '+items.length+' 个样本':'每秒采样 · 保留 15 分钟';
 if(page==='overview'){
  renderMap(s,seq);plotChart(list(),s);
  ['rx','tx'].forEach((k,i)=>{let [v,u]=compare?[s.core?s.apps[i].connections:'—','条']:pretty(s[k]);$(k).textContent=v;$(k+'Unit').textContent=u});
 }
 if(page==='check')renderChecks(s);else renderEvents(seq);
}
function showPage(p){
 page=p;all('nav button').forEach(el=>{el.classList.toggle('active',el.dataset.page===p);el.setAttribute('aria-current',el.dataset.page===p?'page':'false')});
 all('main>section').forEach(el=>el.hidden=el.id!==p);setLarge(false);hideTip();
 render();window.scrollTo(0,0);
}
function stopPlay(){clearInterval(playTimer);playTimer=null}
function review(t){
 stopPlay();if(!frozen)frozen=items.slice();
 index=frozen.findIndex(v=>v.time>=t);
 if(index<0)index=frozen.length-1;
 showPage('overview');
}
function resume(){
 if(!current())return;
 if(!offline){frozen=null;render();return}
 if(playTimer)stopPlay();
 else {
  if(index>=frozen.length-1)index=0;
  playTimer=setInterval(()=>{index++;if(index>=frozen.length-1)stopPlay();render()},1000);
 }
 render();
}
function setLarge(on){
 $('map').classList.toggle('large',on);
 $('expand').innerHTML=ico(on?'Minimize2':'Maximize2');$('expand').title=on?'退出放大':'放大拓扑';$('expand').setAttribute('aria-label',$('expand').title);
}
function modal(title,body){
 $('dialogTitle').textContent=title;$('dialogBody').innerHTML=body;$('dialog').showModal();
}
function detail(id){
 let s=current();if(!s)return;
 let [type,j]=id.split(':'),i=Number(j),rows=[],title,note;
 if(type==='app'){
  let a=s.apps[i];title=names[i];
  rows=[['本机进程',a.running?'运行中':'未运行'],['代理连接',s.core?a.connections+' 条':'无法确认'],['路由依据',rules[a.rule]],['预计出口',targetName(s,a)]];
  note=(i?'合并统计 Antigravity 主程序及其语言服务。':'统计 codex 进程。')+'只计入到本机 Xray 代理端口的已建立 TCP 连接。单条连接可以传输多次请求。';
  let scope=list().filter(v=>v.core&&v.time<=s.time&&v.time>s.time-period*1000);
  if(scope.length){
   const counts=scope.map(v=>v.apps[i].connections);
   rows.push(['样本均值 / 峰值',(counts.reduce((a,b)=>a+b,0)/counts.length).toFixed(2)+' / '+Math.max(...counts)+' 条']);
  }
 }else if(type==='node'){
  let n=s.nodes[i];title=nodeName(n,i);
  rows=[['出站类型',labels[i]],['端点连接',n.connections<0?'不可观测':n.connections+' 条'],['规则指向',s.apps.map((a,k)=>a.target===n.key?names[k]:null).filter(Boolean).join('、')||'未匹配']];
  note='统计 Xray 到该节点的全部 TCP 连接，可能包含其他应用。同一进程可能复用连接，实际分流还取决于每条请求的目标。';
 }else if(type==='core'){
  title='Xray 核心';rows=[['v2rayN',s.client?'运行中':'未检测到'],['本机监听',s.core?'端口 '+s.port:'未检测到'],['分流状态',status(s)[0]],['TUN',s.tun===null?'未知':s.tun?'开启':'关闭']];
  note=configInfo(s)+' RouteLens 不会变更系统代理、切换节点或打开 TUN。';
 }else if(compare){
  const scope=list().filter(v=>v.core&&v.time<=s.time&&v.time>s.time-period*1000);
  if(!scope.length)return modal('应用连接','<p>这段时间没有可用的 Xray 监听记录。</p>');
  const boxes=names.map((name,i)=>{
   const counts=scope.map(v=>v.apps[i].connections),peak=Math.max(...counts),at=scope[counts.indexOf(peak)].time;
   return '<button class="'+colors[i]+'" data-review="'+at+'"><b>'+name+'</b><strong>'+(counts.reduce((a,b)=>a+b,0)/counts.length).toFixed(2)+'<small>条</small></strong><span>峰值 '+peak+' 条</span><time>'+clock(at)+ico('ArrowUpRight')+'</time></button>';
  });
  modal('平均并发连接数','<p>'+clock(scope[0].time)+' 至 '+clock(scope.at(-1).time)+' · '+scope.length+' 个有效样本</p><div class="compare-data">'+boxes.join('')+'</div><p>点击卡片回到首次峰值。这里比较两个应用与本机代理之间同时建立的 TCP 连接数，无法据此推算模型请求频率、用量或等待时间。</p>');return;
 }else{
  title='本机流量';
  let scope=list().filter(v=>v.time<=s.time&&v.time>s.time-period*1000);
  rows=['rx','tx'].map((k,j)=>[(j?'上传':'下载')+'峰值',pretty(Math.max(...scope.map(v=>v[k]))).join(' ')]);
  note='图表统计整台电脑的网卡吞吐量，尽量排除回环、隧道和常见虚拟网卡。峰值取所选时间范围内、截至当前时刻的可用样本。点击曲线可以回看。';
 }
 rows.push(['采样时间',stamp(s.time)]);
 modal(title,rows.map(([k,v])=>'<div class="kv"><span>'+k+'</span><b>'+esc(v)+'</b></div>').join('')+'<p>'+note+'</p><button class="primary" data-go="check">查看路由诊断'+ico('ArrowRight')+'</button>');
}
function download(text,ext,mime){
 let a=document.createElement('a');
 a.download='RouteLens-'+stamp(list().at(-1).time).replaceAll(':','-').replace(' ','_')+'.'+ext;
 a.href=URL.createObjectURL(new Blob([text],{type:mime}));document.body.append(a);a.click();a.remove();
 setTimeout(()=>URL.revokeObjectURL(a.href),30000);
}
async function saveAs(kind){
 const seq=list().map(s=>({...s,nodes:s.nodes.map((n,i)=>({...n,name:nodeName(n,i)}))}));
 const data=JSON.stringify({samples:seq});
 if(kind==='csv'){
  const rows=seq.map(s=>[stamp(s.time),+s.core,s.tun===null?'':+s.tun,s.port,...s.apps.flatMap(a=>[a.connections,a.rule,a.target]),...s.nodes.map(n=>n.connections),s.rx,s.tx]);
  download('\ufeff时间,Xray监听,TUN,本地端口,Codex连接,Codex规则,Codex出口,AGY连接,AGY规则,AGY出口,专用节点连接,默认节点连接,本机下载字节每秒,本机上传字节每秒\r\n'+rows.map(r=>r.join(',')).join('\r\n'),'csv','text/csv;charset=utf-8');
 }else if(kind==='json')download(data,'json','application/json');
 else{
  let [html,styles,script,svg]=await Promise.all(['index.html','style.css','app.js','icon.svg'].map(async f=>{const r=await fetch(f);if(!r.ok)throw Error(f);return r.text()}));
  const doc=html.replaceAll('src="icon.svg"','src="data:image/svg+xml;base64,'+btoa(svg)+'"').replace('href="icon.svg"','href="data:image/svg+xml;base64,'+btoa(svg)+'"')
  .replace('<link rel="stylesheet" href="style.css">',()=>'<style>'+styles+'</style>')
  .replace('<!--recording-->',()=>'<script id="recording" type="application/json">'+data.replace(/</g,'\\u003c')+'<\/script>')
  .replace('<script src="app.js"><\/script>',()=>'<script>'+script+'<\/script>');
  download(doc,'html','text/html;charset=utf-8');
 }
 toast('已生成 '+kind.toUpperCase()+' 文件');
}
$('export').onclick=()=>{
 if(!current())return toast('尚无可导出的记录');
 let formats=offline?[]:[['html','FileChartLine','交互报告','离线打开，保留图表、时间轴和诊断']];
 formats.push(['csv','Sheet','CSV 数据表','每秒一行，未采集到的数值记为 -1'],['json','FileJson','JSON 记录','按采样顺序保留状态和连接数据']);
 modal('导出 '+list().length+' 个样本',formats.map(([k,icon,label,desc])=>'<button class="option" data-save="'+k+'">'+ico(icon)+'<span>'+label+'<small>'+desc+'</small></span></button>').join('')+'<p>覆盖 '+stamp(list()[0].time)+' 至 '+clock(list().at(-1).time)+'。'+(hideNames?'已隐藏节点别名。':'报告及 JSON 包含节点别名，可在显示设置中隐藏。')+'</p>');
};
function settings(){
 modal('显示设置','<label class="setting"><span>隐藏节点别名<small>导出时也用通用名称替代节点别名</small></span><input id="privacy" type="checkbox" '+(hideNames?'checked':'')+'></label><label class="setting"><span>路径动画<small>动画表示连接活动，速度不代表带宽</small></span><input id="motion" type="checkbox" '+(!still?'checked':'')+'></label><p>这些选项仅在当前页面有效，不会修改代理设置。</p>');
 $('privacy').onchange=e=>{hideNames=e.target.checked;render()};
 $('motion').onchange=e=>{still=!e.target.checked;document.body.classList.toggle('still',still)};
}
$('settings').onclick=settings;
$('help').onclick=()=>modal('使用说明 · v1.0.1','<h3>读懂网络拓扑</h3><p>左边是应用进入本地代理的连接，右边是 Xray 到两个端点的总连接。绿色圆点表示检测到连接，琥珀色表示空闲或无法统计。路径按常规 TCP 443 规则推断，点击卡片可看详情。</p><h3>回看与导出</h3><p>点击图表或事件，可定位到采样时刻。'+(offline?'按播放键从头回放，也能用方向键逐秒查看。':'暂停画面不会中断采集。按空格可暂停或继续，导出交互报告可保留快照。')+'</p><h3>隐私和退出</h3><p>只显示聚合数据，不读取聊天内容。'+(offline?'这是独立的离线文件，无需后台服务。':'托盘菜单可以退出程序。关闭所有面板后，服务将在约 4 分钟后退出。')+'</p>');
$('close').onclick=()=>$('dialog').close();
$('dialog').onclick=e=>{if(e.target===$('dialog')){const b=$('dialog').getBoundingClientRect();if(e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom)$('dialog').close()}};
function switchChart(value){
 compare=value;hideTip();
 document.querySelector('.traffic').classList.toggle('compare',compare);
 all('.dir').forEach((el,i)=>el.textContent=compare?names[i]:i?'上传':'下载');
 $('hostMode').setAttribute('aria-pressed',String(!compare));$('appMode').setAttribute('aria-pressed',String(compare));
 $('chart').setAttribute('aria-label',(compare?'两个应用的代理连接数':'本机上传与下载速率')+'历史图，点击可回看');
 render();
}
$('hostMode').onclick=()=>switchChart(false);$('appMode').onclick=()=>switchChart(true);
$('pause').onclick=()=>{if(!current())return;if(frozen)resume();else review(current().time)};
$('resume').onclick=resume;
function step(n){if(!frozen)return;stopPlay();index=Math.min(frozen.length-1,Math.max(0,index+n));render()}
$('prev').onclick=()=>step(-1);$('next').onclick=()=>step(1);
$('scrub').oninput=e=>step(Number(e.target.value)-index);
$('state').onclick=()=>showPage('check');
$('expand').onclick=()=>setLarge(!$('map').classList.contains('large'));
$('query').oninput=()=>{chunk=0;render()};
$('older').onclick=()=>{chunk=Math.max(0,chunk-1);render()};
$('newer').onclick=()=>{chunk++;render()};
document.addEventListener('click',e=>{
 let b=e.target.closest('button');if(!b)return;
 let d=b.dataset;
 if(d.page||d.go){$('dialog').close();showPage(d.page||d.go)}
 if(d.seconds){period=Number(d.seconds);all('[data-seconds]').forEach(n=>n.classList.toggle('active',b===n));hideTip();render()}
 if(d.filter){filter=d.filter;chunk=0;all('[data-filter]').forEach(n=>n.classList.toggle('active',b===n));render()}
 if(d.review){$('dialog').close();review(+d.review)}
 if(d.detail)detail(d.detail);
 if(d.save){$('dialog').close();saveAs(d.save).catch(()=>toast('导出失败，请检查本机服务'))}
});
document.addEventListener('keydown',e=>{
 if($('dialog').open||e.target.matches('input,textarea,select'))return;
 if(e.key==='Escape')setLarge(false);
 if(e.code==='Space'&&!e.target.closest('button')){e.preventDefault();if(offline)resume();else $('pause').click()}
 if(frozen&&e.key==='ArrowLeft')step(-1);if(frozen&&e.key==='ArrowRight')step(1);
});
new ResizeObserver(()=>{if(current()&&page==='overview'){drawWires(current());plotChart(list(),current())}}).observe($('graph'));
let last=0,stale=0;
async function poll(){
 try{
  let r=await fetch('api/history'+(last?'?after='+last:''),{cache:'no-store',signal:AbortSignal.timeout(3500)});
  if(!r.ok)throw Error();
  let values=(await r.json()).samples;
  if(values.length){
   if(values[0].time<=last||last===0)items=[];
   last=values.at(-1).time;
   items=items.concat(values).filter(v=>v.time>last-900000).slice(-900);
   stale=0;
  }else if(++stale>4){last=0;throw Error()}
  lost=false;$('notice').hidden=true;
 }catch{
  lost=true;$('status').textContent='已断开';$('signal').style.setProperty('--led','var(--warn)');
  $('notice').hidden=false;$('notice').textContent='暂时无法连接本机服务，正在重试。若已退出 RouteLens，请双击应用重新打开。';
 }
 render();setTimeout(poll,lost?2600:1000);
}
document.body.classList.toggle('still',still);
if(offline){
 items=JSON.parse($('recording').textContent).samples;frozen=items;index=items.length-1;
 document.title='RouteLens · '+stamp(items[0].time)+' 实测回放';
 document.querySelector('[data-page="overview"]').lastChild.textContent='回放总览';render();
}else poll();
})();
