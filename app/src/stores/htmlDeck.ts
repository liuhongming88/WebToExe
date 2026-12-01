// stores/htmlDeck.ts — HTML 演示（网页幻灯片）生成器
//
// 不是「PPT 的升级版」，而是把幻灯片做成网页：
// - 单文件 HTML，CSS/JS 全内联，双击/链接即看，手机电脑都能开；
// - 可交互（滑块 / 投票 / 数据当场计算）、可动画、可塞 3D/地图；
// - 平台内置浏览器 iframe 直接放映，可全屏、可保存到项目、可复制源码。
//
// 生成策略：优先走网关对话模型（chatWithTools）一次性产出完整 HTML；
// 模型不可用/未配 Key 时，用内置「赛博演示模板」离线兜底，保证永远有产物。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import { useProjectStore } from "./project";
import { useLogStore } from "./log";

export type DeckStyle = "cyber" | "cinema" | "minimal" | "cockpit";

/** HTML 产物形态：幻灯片 / 实时数据看板 / 指令调度台 */
export type DeckKind = "slides" | "dashboard" | "console";

export interface DeckKindDef {
  id: DeckKind;
  name: string;
  desc: string;
  icon: string;
}

export const DECK_KINDS: DeckKindDef[] = [
  {
    id: "slides",
    name: "幻灯片",
    desc: "整套单文件网页幻灯片，键盘翻页、可交互、可全屏",
    icon: "◧",
  },
  {
    id: "dashboard",
    name: "实时看板",
    desc: "接平台实时数据：端在线/忙闲/PID、任务水位、事件流",
    icon: "◎",
  },
  {
    id: "console",
    name: "指令调度",
    desc: "在 HTML 里直接下发任务、派给多端、协作/合并",
    icon: "⌘",
  },
];

export interface DeckStyleDef {
  id: DeckStyle;
  name: string;
  desc: string;
  accent: string;
  hint: string;
}

export const DECK_STYLES: DeckStyleDef[] = [
  {
    id: "cyber",
    name: "赛博科技",
    desc: "霓虹青紫 / 扫描线 / 数据流 / 粒子网格",
    accent: "#00f3ff",
    hint: "深空黑底 + 青色霓虹 + 紫粉高光，网格与扫描线，适合技术发布、产品路演。",
  },
  {
    id: "cinema",
    name: "电影叙事",
    desc: "大标题 / 黑场 / 运镜感 / 逐页揭示",
    accent: "#f5c542",
    hint: "黑金电影感，大字号标题、缓慢视差、逐页点亮，适合品牌故事、年度回顾。",
  },
  {
    id: "minimal",
    name: "极简商务",
    desc: "留白 / 网格 / 克制动效 / 数据图表",
    accent: "#38bdf8",
    hint: "浅色留白、无衬线大字、克制动效与图表，适合汇报、方案、课程。",
  },
  {
    id: "cockpit",
    name: "数据驾驶舱",
    desc: "HUD / 仪表盘 / 实时数字 / 环形图",
    accent: "#34f5c5",
    hint: "深色 HUD、环形仪表、数字滚动、实时曲线，适合数据大屏、监控汇报。",
  },
];

const LS_HISTORY = "wte.htmldeck.history";

export interface DeckHistoryItem {
  topic: string;
  style: DeckStyle;
  slides: number;
  kind?: DeckKind;
  ts: number;
}

function loadHistory(): DeckHistoryItem[] {
  try {
    const raw = localStorage.getItem(LS_HISTORY);
    const arr = raw ? (JSON.parse(raw) as DeckHistoryItem[]) : [];
    return Array.isArray(arr) ? arr.slice(0, 12) : [];
  } catch {
    return [];
  }
}

/** 从模型回复里抠出完整 HTML（容忍代码围栏 / 前后解释） */
export function extractHtml(raw: string): string {
  let s = (raw ?? "").trim();
  // 去 ```html ... ``` / ``` ... ``` 围栏
  const fence = s.match(/```(?:html)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) s = fence[1].trim();
  // 截取 <!DOCTYPE ...> 或 <html ...> 到 </html>
  const start =
    s.search(/<!doctype\s+html/i) >= 0 ? s.search(/<!doctype\s+html/i) : s.search(/<html[\s>]/i);
  if (start >= 0) s = s.slice(start);
  const end = s.toLowerCase().lastIndexOf("</html>");
  if (end >= 0) s = s.slice(0, end + "</html>".length);
  if (!/<html[\s>]/i.test(s)) return "";
  return s;
}

/** 单文件 HTML 安全化：去掉可能拖慢/卡死的超长 base64，保留结构 */
export function sanitizeDeckHtml(html: string): string {
  return html
    // 模型偶尔塞入巨大 data URI，直接截断为占位，避免 iframe 卡死
    .replace(/data:[a-z-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{20000,}/gi, "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E")
    .slice(0, 1_800_000);
}

function slugOf(topic: string): string {
  const s = topic
    .trim()
    .replace(/[\\/:*?"<>|\r\n\t]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return s || "html-deck";
}

function escHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

function liveAccent(style: DeckStyle): { ac: string; ac2: string } {
  const map: Record<DeckStyle, { ac: string; ac2: string }> = {
    cyber: { ac: "#00f3ff", ac2: "#e879f9" },
    cinema: { ac: "#f5c542", ac2: "#f472b6" },
    minimal: { ac: "#38bdf8", ac2: "#818cf8" },
    cockpit: { ac: "#34f5c5", ac2: "#00f3ff" },
  };
  return map[style] ?? map.cyber;
}

/** 平台双向消息桥：iframe → 平台（ready/dispatch/action），平台 → iframe（data/event） */
function liveBridge(): string {
  return `<script>
(function(){
  var post=function(m){ try{ parent.postMessage(Object.assign({__wte:true}, m), '*'); }catch(e){} };
  window.__WTE_POST__=post;
  window.addEventListener('message', function(ev){
    var d=ev.data;
    if(!d || d.__wte!==true) return;
    if(d.type==='data' && window.WTE && window.WTE.update) window.WTE.update(d.payload||{});
    if(d.type==='event' && window.WTE && window.WTE.event) window.WTE.event(d.payload||{});
  });
  function ready(){ post({type:'ready'}); }
  if(document.readyState==='complete') setTimeout(ready,0); else window.addEventListener('load', ready);
})();
<\/script>`;
}

/** 实时看板与指令台共用的赛博 HUD 样式（单文件内联） */
function liveCss(ac: string, ac2: string): string {
  return `
  :root { --ac: ${ac}; --ac2: ${ac2}; }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; background: #03070d; color: #d8f8ff; font-family: "Microsoft YaHei", system-ui, sans-serif; }
  body { position: relative; overflow-x: hidden; }
  body::before { content: ""; position: fixed; inset: -20%; pointer-events: none; background-image: linear-gradient(rgba(0,243,255,.06) 1px, transparent 1px), linear-gradient(90deg, rgba(0,243,255,.06) 1px, transparent 1px); background-size: 46px 46px; transform: perspective(600px) rotateX(58deg) translateY(24%); transform-origin: center 80%; animation: grid 16s linear infinite; }
  @keyframes grid { to { background-position: 0 46px, 46px 0; } }
  .lw { position: relative; padding: 16px 20px 22px; max-width: 1500px; margin: 0 auto; }
  .lw-head { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding-bottom: 12px; border-bottom: 1px solid rgba(0,243,255,.18); }
  .lw-title { font-size: clamp(20px, 2.6vw, 32px); font-weight: 800; letter-spacing: 1px; color: #eaffff; text-shadow: 0 0 18px rgba(0,243,255,.35); }
  .lw-sub { font-size: 13px; color: #6f9db3; margin-top: 4px; }
  .lw-live { display: inline-flex; align-items: center; gap: 7px; color: #34f5c5; font-size: 13px; font-weight: 700; letter-spacing: 1px; white-space: nowrap; }
  .lw-live i { width: 8px; height: 8px; border-radius: 50%; background: #34f5c5; box-shadow: 0 0 10px #34f5c5; animation: blink 1.4s ease-in-out infinite; }
  @keyframes blink { 50% { opacity: .2; } }
  .lw-live b { font-family: Consolas, monospace; color: #bfe9f5; }
  .stat-row { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; margin: 14px 0; }
  .stat { border: 1px solid rgba(0,243,255,.2); border-radius: 10px; padding: 10px 12px; background: linear-gradient(180deg, rgba(10,26,40,.75), rgba(4,12,20,.7)); }
  .stat-k { font-size: 13px; color: #7fa4b8; }
  .stat-v { font-size: clamp(24px, 3vw, 38px); font-family: Consolas, monospace; font-weight: 800; color: var(--ac); line-height: 1.1; text-shadow: 0 0 16px rgba(0,243,255,.4); }
  .lw-cols { display: grid; grid-template-columns: 1.2fr 1fr 1fr; gap: 12px; }
  .card { border: 1px solid rgba(0,243,255,.16); border-radius: 10px; padding: 12px; background: linear-gradient(180deg, rgba(10,26,40,.7), rgba(4,12,20,.7)); min-height: 180px; }
  .card-t { font-size: 13px; font-weight: 700; letter-spacing: 1px; color: #7fe3ff; margin-bottom: 9px; }
  .ends { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
  .end { display: flex; align-items: center; gap: 7px; padding: 6px 8px; border-radius: 7px; border: 1px solid rgba(0,243,255,.16); background: rgba(0,0,0,.25); font-size: 13px; }
  .end .dot { width: 7px; height: 7px; border-radius: 50%; background: #475569; flex: 0 0 auto; }
  .end.idle .dot { background: #34f5c5; box-shadow: 0 0 8px #34f5c5; }
  .end.busy { border-color: rgba(245,158,11,.5); }
  .end.busy .dot { background: #f59e0b; box-shadow: 0 0 8px #f59e0b; }
  .end.offline { opacity: .5; }
  .end .en { font-weight: 700; color: #e6feff; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .end .em { color: #6f9db3; font-size: 12px; white-space: nowrap; }
  .end .ep { margin-left: auto; font-family: Consolas, monospace; font-size: 12px; color: #5f8da3; }
  .tasks, .events { display: flex; flex-direction: column; gap: 6px; max-height: 260px; overflow: auto; }
  .task { display: flex; align-items: center; gap: 8px; font-size: 13px; }
  .task .dot { width: 7px; height: 7px; border-radius: 50%; background: #64748b; flex: 0 0 auto; }
  .task.running .dot { background: #f59e0b; box-shadow: 0 0 8px #f59e0b; }
  .task.done .dot { background: #34f5c5; box-shadow: 0 0 8px #34f5c5; }
  .task.failed .dot { background: #f87171; box-shadow: 0 0 8px #f87171; }
  .task .tt { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #cfeaf5; }
  .task .ts { color: #7fa4b8; font-size: 12px; white-space: nowrap; }
  .event { font-size: 12px; line-height: 1.55; border-left: 2px solid rgba(0,243,255,.3); padding-left: 7px; display: flex; gap: 7px; }
  .event.ok { border-color: #34f5c5; }
  .event.warn { border-color: #f59e0b; }
  .event.err { border-color: #f87171; }
  .event .et { color: #5f8da3; font-family: Consolas, monospace; flex: 0 0 auto; }
  .event .em { color: #9fc6d6; }
  .empty { font-size: 13px; color: #5f8da3; }
  .lw-foot { margin-top: 14px; padding-top: 10px; border-top: 1px solid rgba(0,243,255,.14); display: flex; gap: 16px; flex-wrap: wrap; font-size: 12px; color: #4f7a8e; }
  .lw-foot b { color: #9fc6d6; font-family: Consolas, monospace; font-weight: 600; }
  .cmdbar { margin: 14px 0; border: 1px solid rgba(0,243,255,.22); border-radius: 10px; padding: 12px; background: rgba(4,14,22,.72); display: flex; flex-direction: column; gap: 9px; }
  .cmdbar textarea { width: 100%; min-height: 66px; resize: vertical; background: rgba(0,0,0,.42); border: 1px solid rgba(0,243,255,.24); border-radius: 8px; color: #d8f8ff; font-size: 14px; font-family: Consolas, "Microsoft YaHei", monospace; padding: 9px; outline: none; }
  .cmdbar textarea:focus { border-color: rgba(0,243,255,.6); box-shadow: 0 0 14px rgba(0,243,255,.16); }
  .cmdrow { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .cmdrow select { background: rgba(0,0,0,.42); border: 1px solid rgba(0,243,255,.24); border-radius: 7px; color: #d8f8ff; padding: 7px 9px; font-size: 13px; }
  .cmdrow button { border: 1px solid rgba(0,243,255,.4); background: rgba(0,243,255,.08); color: #bfe9f5; border-radius: 7px; padding: 7px 14px; font-size: 13px; cursor: pointer; }
  .cmdrow button:hover { background: rgba(0,243,255,.18); color: #fff; }
  .cmdrow button.primary { background: linear-gradient(90deg, rgba(0,243,255,.3), rgba(232,121,249,.24)); border-color: rgba(0,243,255,.6); color: #eaffff; font-weight: 700; }
  .cmdrow button.ghost { background: transparent; }
  @media (max-width: 900px) { .lw-cols { grid-template-columns: 1fr; } .stat-row { grid-template-columns: repeat(2, 1fr); } .ends { grid-template-columns: 1fr; } }
`;
}

/** 生成脚本里复用的渲染逻辑（看板与指令台共用） */
function liveRenderScript(): string {
  return `
  function el(id){ return document.getElementById(id); }
  function txt(id,v){ var e=el(id); if(e) e.textContent=String(v==null?'':v); }
  function esc(s){ return String(s==null?'':s).replace(/[&<>"']/g,function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  function statusText(s){ return s==='busy'?'忙碌':s==='queue'?'排队':s==='idle'?'空闲':'离线'; }
  function hhmmss(ts){ var d=new Date(ts||Date.now()); function p(n){return String(n).padStart(2,'0');} return p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds()); }
  function renderEnds(list){
    var box=el('ends'); if(!box) return;
    if(!list || !list.length){ box.innerHTML='<div class="empty">暂无端数据</div>'; return; }
    var h='';
    list.forEach(function(e){
      h+='<div class="end '+(e.status||'offline')+'"><span class="dot"></span><span class="en">'+esc(e.name)+'</span><span class="em">'+esc(e.kindLabel||'')+' · '+statusText(e.status)+'</span>'+(e.pid?'<span class="ep">PID '+e.pid+'</span>':'')+'</div>';
    });
    box.innerHTML=h;
  }
  function renderTasks(list){
    var box=el('tasks'); if(!box) return;
    if(!list || !list.length){ box.innerHTML='<div class="empty">暂无子任务</div>'; return; }
    var h='';
    list.slice(-12).forEach(function(t){
      h+='<div class="task '+(t.status||'pending')+'"><span class="dot"></span><span class="tt">'+esc(t.title)+'</span><span class="ts">'+statusText(t.status==='done'?'idle':t.status==='failed'?'offline':t.status==='running'?'busy':'queue')+'</span></div>';
    });
    box.innerHTML=h;
  }
  function renderEvents(list){
    var box=el('events'); if(!box) return;
    if(!list || !list.length){ box.innerHTML='<div class="empty">等待事件…</div>'; return; }
    var h='';
    list.slice(-40).reverse().forEach(function(e){
      h+='<div class="event '+(e.level||'info')+'"><span class="et">'+hhmmss(e.ts)+'</span><span class="em">'+esc(e.msg)+'</span></div>';
    });
    box.innerHTML=h;
  }
  window.WTE = {
    update: function(d){
      d=d||{}; var s=d.stats||{};
      txt('s-total',s.total||0); txt('s-online',s.online||0); txt('s-busy',s.busy||0); txt('s-done',s.done||0); txt('s-failed',s.failed||0);
      txt('root', d.projectRoot || '未选择项目根');
      txt('upd', hhmmss(d.ts));
      renderEnds(d.ends); renderTasks(d.subtasks); renderEvents(d.events);
    },
    event: function(e){
      var box=el('events'); if(!box) return;
      if(box.querySelector('.empty')) box.innerHTML='';
      var row=document.createElement('div');
      row.className='event '+((e&&e.level)||'info');
      row.innerHTML='<span class="et">'+hhmmss(e&&e.ts)+'</span><span class="em">'+esc(e&&e.msg)+'</span>';
      box.insertBefore(row, box.firstChild);
    }
  };
  function tickClock(){ var c=el('clock'); if(c) c.textContent=hhmmss(Date.now()); }
  setInterval(tickClock,1000); tickClock();
`;
}

function buildDashboardHtml(topic: string, style: DeckStyle): string {
  const { ac, ac2 } = liveAccent(style);
  const title = escHtml(topic);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title} · 实时数据看板</title>
<style>${liveCss(ac, ac2)}</style>
</head>
<body>
<div class="lw">
  <header class="lw-head">
    <div>
      <div class="lw-title">${title}</div>
      <div class="lw-sub">实时数据看板 · 平台实时推送端进程 / 任务水位 / 事件流</div>
    </div>
    <div class="lw-live"><i></i>LIVE <b id="clock">--:--:--</b></div>
  </header>
  <section class="stat-row">
    <div class="stat"><div class="stat-k">全部端</div><div class="stat-v" id="s-total">0</div></div>
    <div class="stat"><div class="stat-k">在线</div><div class="stat-v" id="s-online">0</div></div>
    <div class="stat"><div class="stat-k">执行中</div><div class="stat-v" id="s-busy">0</div></div>
    <div class="stat"><div class="stat-k">已完成</div><div class="stat-v" id="s-done">0</div></div>
    <div class="stat"><div class="stat-k">失败</div><div class="stat-v" id="s-failed">0</div></div>
  </section>
  <section class="lw-cols">
    <div class="card"><div class="card-t">◎ 端实时状态</div><div id="ends" class="ends"><div class="empty">等待平台数据…</div></div></div>
    <div class="card"><div class="card-t">▷ 任务水位</div><div id="tasks" class="tasks"><div class="empty">等待平台数据…</div></div></div>
    <div class="card"><div class="card-t">≋ 实时事件</div><div id="events" class="events"><div class="empty">等待平台数据…</div></div></div>
  </section>
  <footer class="lw-foot">
    <span>项目根：<b id="root">—</b></span>
    <span>最近更新：<b id="upd">—</b></span>
    <span>数据由平台 postMessage 实时推送；在平台内打开即为活数据</span>
  </footer>
</div>
${liveBridge()}
<script>
${liveRenderScript()}
// 独立打开时的演示数据（平台内会被实时数据覆盖）
window.WTE.update({
  ts: Date.now(),
  projectRoot: '等待平台选择项目根',
  stats: { total: 10, online: 4, busy: 1, done: 3, failed: 0 },
  ends: [
    { id:'opencode', name:'OpenCode', kindLabel:'Agent端', status:'busy', pid: 111 },
    { id:'workbuddy', name:'WorkBuddy', kindLabel:'IDE端', status:'idle', pid: 222 },
    { id:'doubao', name:'豆包', kindLabel:'模型端', status:'idle', pid: 333 },
    { id:'trae', name:'Trae', kindLabel:'IDE端', status:'offline', pid: null }
  ],
  subtasks: [
    { id:'a', title:'编译 C++ 后端模块', status:'running' },
    { id:'b', title:'生成前端数据大屏', status:'done' },
    { id:'c', title:'写产品发布文案', status:'done' }
  ],
  events: [
    { ts: Date.now()-60000, level:'ok', msg:'已发现 10 个端（已装 10 / 进程在跑 4）' },
    { ts: Date.now()-30000, level:'info', msg:'OpenCode 注入子任务 st-a' },
    { ts: Date.now()-5000, level:'ok', msg:'豆包 子任务 st-c 完成' }
  ]
});
<\/script>
</body>
</html>`;
}

function buildConsoleHtml(topic: string, style: DeckStyle): string {
  const { ac, ac2 } = liveAccent(style);
  const title = escHtml(topic);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title} · 指令调度台</title>
<style>${liveCss(ac, ac2)}</style>
</head>
<body>
<div class="lw">
  <header class="lw-head">
    <div>
      <div class="lw-title">${title}</div>
      <div class="lw-sub">指令调度台 · 在 HTML 里直接下发任务 / 派给多端 / 协作合并</div>
    </div>
    <div class="lw-live"><i></i>LIVE <b id="clock">--:--:--</b></div>
  </header>
  <section class="stat-row">
    <div class="stat"><div class="stat-k">全部端</div><div class="stat-v" id="s-total">0</div></div>
    <div class="stat"><div class="stat-k">在线</div><div class="stat-v" id="s-online">0</div></div>
    <div class="stat"><div class="stat-k">执行中</div><div class="stat-v" id="s-busy">0</div></div>
    <div class="stat"><div class="stat-k">已完成</div><div class="stat-v" id="s-done">0</div></div>
    <div class="stat"><div class="stat-k">失败</div><div class="stat-v" id="s-failed">0</div></div>
  </section>
  <section class="cmdbar">
    <textarea id="cmd" placeholder="输入总任务，或逐行子任务，例如：&#10;编译 C++ 后端模块&#10;生成前端数据大屏&#10;写产品发布文案"></textarea>
    <div class="cmdrow">
      <select id="mode"><option value="ends">拆给多端</option><option value="brain">总控主脑</option></select>
      <button id="send" class="primary">下发任务</button>
      <button data-act="discover" class="ghost">重新扫描</button>
      <button data-act="collab" class="ghost">协作开始</button>
      <button data-act="merge" class="ghost">合并产物</button>
    </div>
  </section>
  <section class="lw-cols">
    <div class="card"><div class="card-t">◎ 端实时状态</div><div id="ends" class="ends"><div class="empty">等待平台数据…</div></div></div>
    <div class="card"><div class="card-t">▷ 子任务流水线</div><div id="tasks" class="tasks"><div class="empty">等待平台数据…</div></div></div>
    <div class="card"><div class="card-t">≋ 调度事件</div><div id="events" class="events"><div class="empty">等待平台数据…</div></div></div>
  </section>
  <footer class="lw-foot">
    <span>项目根：<b id="root">—</b></span>
    <span>最近更新：<b id="upd">—</b></span>
    <span>Ctrl+Enter 下发；指令经平台执行并回传结果</span>
  </footer>
</div>
${liveBridge()}
<script>
${liveRenderScript()}
function sendCmd(){
  var box=el('cmd'); var text=box?box.value.trim():'';
  if(!text) return;
  var mode=el('mode')?el('mode').value:'ends';
  window.__WTE_POST__({ type:'dispatch', payload:{ mode:mode, text:text } });
  window.WTE.event({ level:'info', msg:'已下发：'+text, ts:Date.now() });
  box.value='';
}
if(el('send')) el('send').addEventListener('click', sendCmd);
if(el('cmd')) el('cmd').addEventListener('keydown', function(e){ if((e.ctrlKey||e.metaKey) && e.key==='Enter'){ e.preventDefault(); sendCmd(); } });
Array.prototype.forEach.call(document.querySelectorAll('[data-act]'), function(b){
  b.addEventListener('click', function(){
    window.__WTE_POST__({ type:'action', payload:{ action:b.getAttribute('data-act') } });
  });
});
window.WTE.update({
  ts: Date.now(),
  projectRoot: '等待平台选择项目根',
  stats: { total: 10, online: 4, busy: 1, done: 2, failed: 0 },
  ends: [
    { id:'opencode', name:'OpenCode', kindLabel:'Agent端', status:'busy', pid: 111 },
    { id:'workbuddy', name:'WorkBuddy', kindLabel:'IDE端', status:'idle', pid: 222 },
    { id:'doubao', name:'豆包', kindLabel:'模型端', status:'idle', pid: 333 },
    { id:'trae', name:'Trae', kindLabel:'IDE端', status:'offline', pid: null }
  ],
  subtasks: [
    { id:'a', title:'编译 C++ 后端模块', status:'running' },
    { id:'b', title:'生成前端数据大屏', status:'done' }
  ],
  events: [
    { ts: Date.now()-40000, level:'ok', msg:'指令调度台已就绪' },
    { ts: Date.now()-8000, level:'info', msg:'OpenCode 正在执行子任务' }
  ]
});
<\/script>
</body>
</html>`;
}

export const useHtmlDeckStore = defineStore("htmlDeck", {
  state: () => ({
    topic: "",
    style: "cyber" as DeckStyle,
    kind: "slides" as DeckKind,
    slides: 8,
    generating: false,
    progress: 0,
    /** 生成阶段提示（大屏式闪动） */
    stage: "",
    html: "",
    /** 是否走了离线兜底模板 */
    fallbackUsed: false,
    error: "",
    history: loadHistory(),
  }),
  getters: {
    styleDef(state): DeckStyleDef {
      return DECK_STYLES.find((s) => s.id === state.style) ?? DECK_STYLES[0];
    },
    kindDef(state): DeckKindDef {
      return DECK_KINDS.find((k) => k.id === state.kind) ?? DECK_KINDS[0];
    },
    /** 实时看板 / 指令调度台需要平台持续喂数据 */
    needsLiveData(state): boolean {
      return state.kind === "dashboard" || state.kind === "console";
    },
    ready(state): boolean {
      return !!state.html;
    },
  },
  actions: {
    log(msg: string, level: "info" | "ok" | "warn" | "err" = "info") {
      useLogStore().push("HTMLDECK", msg, level);
    },
    setStyle(id: DeckStyle) {
      this.style = id;
    },
    setKind(id: DeckKind) {
      this.kind = id;
    },
    recordHistory() {
      const item: DeckHistoryItem = {
        topic: this.topic.trim(),
        style: this.style,
        slides: this.slides,
        kind: this.kind,
        ts: Date.now(),
      };
      this.history = [item, ...this.history.filter((h) => h.topic !== item.topic)].slice(0, 12);
      try {
        localStorage.setItem(LS_HISTORY, JSON.stringify(this.history));
      } catch {
        /* 本地存储满了不影响生成 */
      }
    },
    /** 生成单文件 HTML：幻灯片走 AI（失败兜底），实时看板/指令台走平台确定性模板 */
    async generate(topic?: string, style?: DeckStyle, slides?: number, kind?: DeckKind) {
      if (this.generating) return;
      if (topic != null) this.topic = topic;
      if (style != null) this.style = style;
      if (slides != null) this.slides = slides;
      if (kind != null) this.kind = kind;
      const t = this.topic.trim();
      if (!t) {
        this.error = "请先输入主题";
        return;
      }
      this.generating = true;
      this.error = "";
      this.fallbackUsed = false;
      this.progress = 8;
      this.stage = "解析主题与产物形态";
      const timer = setInterval(() => {
        if (this.progress < 88) this.progress += Math.max(1, Math.round((90 - this.progress) / 12));
      }, 420);
      try {
        if (this.kind === "dashboard") {
          this.stage = "装配实时数据看板";
          this.html = sanitizeDeckHtml(this.buildLiveDashboard(t));
          this.log(`实时数据看板已生成：${t}`, "ok");
        } else if (this.kind === "console") {
          this.stage = "装配指令调度台";
          this.html = sanitizeDeckHtml(this.buildCommandConsole(t));
          this.log(`指令调度台已生成：${t}`, "ok");
        } else {
          this.stage = "AI 编排页面与动效";
          const html = await this.aiGenerate(t);
          if (html) {
            this.html = sanitizeDeckHtml(html);
            this.stage = "页面装配完成";
            this.log(`HTML 演示已生成：${t}（${this.slides} 页 · ${this.styleDef.name}）`, "ok");
          } else {
            throw new Error("模型未返回有效 HTML");
          }
        }
      } catch (e) {
        if (this.kind === "slides") {
          this.stage = "切换到内置赛博模板";
          this.html = this.buildFallback(t);
          this.fallbackUsed = true;
          this.error = `AI 生成未成功（${errMsg(e)}），已用内置模板兜底`;
          this.log(`HTML 演示使用内置模板兜底：${t}`, "warn");
        } else {
          // 实时形态是确定性模板，理论上不会失败；万一异常也保证有产物
          this.html =
            this.kind === "dashboard" ? this.buildLiveDashboard(t) : this.buildCommandConsole(t);
          this.fallbackUsed = true;
          this.error = `装配异常（${errMsg(e)}），已用内置模板重建`;
        }
      } finally {
        this.progress = 100;
        this.generating = false;
        this.recordHistory();
        clearInterval(timer);
      }
    },
    async aiGenerate(topic: string): Promise<string> {
      const def = this.styleDef;
      const system = [
        "你是顶级 HTML 演示（网页幻灯片）设计师，擅长把主题做成有电影感、可交互的单文件网页。",
        "硬性要求：",
        "1. 只输出一个完整的 HTML 文件，从 <!DOCTYPE html> 到 </html>，不要 Markdown 代码围栏、不要任何解释。",
        "2. 所有 CSS/JS 内联；禁止外部 CDN、外链字体、外链图片；图形用 SVG/Canvas/CSS 绘制。",
        "3. 使用键盘 ←/→、空格翻页，支持点击左右区域翻页；底部有进度条与页码。",
        "4. 自适应 16:9，手机竖屏也能完整阅读；不要出现横向滚动条。",
        "5. 每页都要有视觉冲击（渐变、光晕、网格、粒子、数据流动画之一），过渡自然。",
        "6. 至少一页是可交互页（滑块/投票/筛选，数据当场计算并更新），让演示“活”起来。",
        "7. 文案用简体中文，标题短、要点化，不写大段废话。",
        "8. 不要引用任何外部资源；不要使用 alert/prompt；不要自动播放声音。",
      ].join("\n");
      const user = [
        `主题：${topic}`,
        `页数：${this.slides} 页左右`,
        `视觉风格：${def.name} —— ${def.hint}`,
        "请直接输出完整 HTML。",
      ].join("\n");
      const r = await api.chatWithTools(
        [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        [],
        12000,
        "chat",
      );
      if (!r?.ok) throw new Error(r?.note || "网关未返回内容");
      const html = extractHtml(r.content ?? "");
      if (!html) throw new Error("回复中没有可识别的 HTML");
      return html;
    },
    /** 离线兜底：内置赛博演示模板（可交互 + 动画 + 键盘翻页） */
    buildFallback(topic: string): string {
      const title = topic.replace(/[<>&"]/g, "");
      const blocks = [
        { k: "封面", h: title, p: "HTML 演示 · 由 WebToExe 多端工作台生成" },
        {
          k: "为什么是网页",
          h: "PPT 是文件，HTML 演示是体验",
          p: "可交互 · 无页面上限 · 链接即看 · 手机电脑通吃",
        },
        {
          k: "三个关键能力",
          h: "互动 / 动画 / 传播",
          p: "观众能投票、拖滑块、数据当场算；动画能碰撞，还能塞 3D 与地图；不用传附件，点开链接就能看。",
        },
        {
          k: "数据洞察",
          h: "让数字自己说话",
          p: "拖动下面的滑块，实时看到变化。",
        },
        {
          k: "落地路径",
          h: "输入主题 → AI 生成 → 直接放映",
          p: "平台内置浏览器放映，可全屏、可保存、可二次编辑。",
        },
        {
          k: "结尾",
          h: "让内容被记住",
          p: "把每一次表达，做成一次体验。",
        },
      ];
      const slideHtml = blocks
        .map(
          (b, i) => `
      <section class="slide${i === 0 ? " cover" : ""}" data-i="${i}">
        <div class="kicker">${b.k}</div>
        <h1>${b.h}</h1>
        <p>${b.p}</p>
        ${
          i === 3
            ? `<div class="demo">
          <label>投入强度 <input id="rng" type="range" min="0" max="100" value="62" /></label>
          <div class="bars"><i style="--h: 42%"></i><i style="--h: 68%"></i><i style="--h: 86%"></i><i style="--h: 54%"></i><i style="--h: 74%"></i></div>
          <div class="calc">预计产出提升 <b id="out">62%</b></div>
        </div>`
            : ""
        }
        <div class="page">${i + 1} / ${blocks.length}</div>
      </section>`,
        )
        .join("");
      return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title} · HTML 演示</title>
<style>
  :root { --ac: #00f3ff; --ac2: #e879f9; }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: #03070d; color: #d8f8ff; font-family: "Microsoft YaHei", system-ui, sans-serif; overflow: hidden; }
  body::before { content: ""; position: fixed; inset: -20%; background-image: linear-gradient(rgba(0,243,255,.07) 1px, transparent 1px), linear-gradient(90deg, rgba(0,243,255,.07) 1px, transparent 1px); background-size: 48px 48px; transform: perspective(600px) rotateX(58deg) translateY(24%); transform-origin: center 80%; animation: grid 14s linear infinite; }
  @keyframes grid { to { background-position: 0 48px, 48px 0; } }
  .deck { position: relative; height: 100%; }
  .slide { position: absolute; inset: 0; display: flex; flex-direction: column; justify-content: center; gap: 18px; padding: 8vw; opacity: 0; transform: translateY(24px) scale(.985); transition: opacity .55s ease, transform .55s ease; pointer-events: none; }
  .slide.active { opacity: 1; transform: none; pointer-events: auto; }
  .kicker { color: var(--ac); font-size: clamp(12px, 1.4vw, 16px); letter-spacing: .3em; text-transform: uppercase; }
  h1 { margin: 0; font-size: clamp(30px, 6vw, 82px); line-height: 1.08; letter-spacing: .02em; text-shadow: 0 0 30px rgba(0,243,255,.28); }
  p { margin: 0; max-width: 62ch; color: #9fc6d6; font-size: clamp(15px, 1.9vw, 24px); line-height: 1.7; }
  .cover h1 { background: linear-gradient(90deg, #fff, var(--ac) 45%, var(--ac2)); -webkit-background-clip: text; background-clip: text; color: transparent; }
  .demo { margin-top: 10px; display: flex; flex-direction: column; gap: 16px; max-width: 560px; }
  .demo label { display: flex; align-items: center; gap: 14px; color: #9fc6d6; font-size: 16px; }
  .demo input[type=range] { flex: 1; accent-color: var(--ac); }
  .bars { display: flex; align-items: flex-end; gap: 12px; height: 120px; }
  .bars i { flex: 1; height: var(--h); border-radius: 6px 6px 0 0; background: linear-gradient(180deg, var(--ac), rgba(232,121,249,.4)); box-shadow: 0 0 18px rgba(0,243,255,.3); transition: height .3s ease; }
  .calc { color: #9fc6d6; font-size: 16px; }
  .calc b { color: var(--ac2); font-size: 26px; font-family: Consolas, monospace; }
  .page { position: absolute; right: 4vw; bottom: 3vh; color: #4f7a8e; font-family: Consolas, monospace; }
  .bar { position: fixed; left: 0; bottom: 0; height: 4px; width: 100%; background: rgba(0,243,255,.12); }
  .bar > i { display: block; height: 100%; width: 0; background: linear-gradient(90deg, var(--ac), var(--ac2)); transition: width .4s ease; }
  .hint { position: fixed; right: 3vw; top: 3vh; color: #4f7a8e; font-size: 12px; letter-spacing: .08em; }
  @media (max-width: 640px) { .slide { padding: 10vw 8vw; } .hint { display: none; } }
</style>
</head>
<body>
<div class="deck">${slideHtml}</div>
<div class="bar"><i id="prog"></i></div>
<div class="hint">← → / 空格 翻页</div>
<script>
(function(){
  var slides = [].slice.call(document.querySelectorAll('.slide'));
  var i = 0; var prog = document.getElementById('prog');
  function show(n){
    i = Math.max(0, Math.min(slides.length - 1, n));
    slides.forEach(function(s, k){ s.classList.toggle('active', k === i); });
    prog.style.width = ((i + 1) / slides.length * 100) + '%';
  }
  function next(){ show(i + 1); }
  function prev(){ show(i - 1); }
  document.addEventListener('keydown', function(e){
    if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') { e.preventDefault(); next(); }
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); prev(); }
  });
  document.addEventListener('click', function(e){
    if (e.target.closest('input,label')) return;
    if (e.clientX > window.innerWidth * 0.5) next(); else prev();
  });
  var rng = document.getElementById('rng');
  if (rng) rng.addEventListener('input', function(){
    var v = +rng.value;
    document.getElementById('out').textContent = v + '%';
    [].slice.call(document.querySelectorAll('.bars i')).forEach(function(b, k){
      b.style.setProperty('--h', Math.min(100, 18 + v * (0.5 + k * 0.12)) + '%');
    });
  });
  show(0);
})();
</script>
</body>
</html>`;
    },
    /** 实时数据看板（确定性模板，平台 postMessage 喂实时数据） */
    buildLiveDashboard(topic: string): string {
      return buildDashboardHtml(topic, this.style);
    },
    /** 指令调度台（确定性模板，平台回传指令并执行） */
    buildCommandConsole(topic: string): string {
      return buildConsoleHtml(topic, this.style);
    },
    /** 保存到当前项目 _decks/ 下（无项目根则报错，由 UI 提供下载兜底） */
    async saveToProject(): Promise<{ ok: boolean; path?: string; error?: string }> {
      const proj = useProjectStore();
      if (!proj.root) return { ok: false, error: "未选择项目根，无法保存到项目" };
      if (!this.html) return { ok: false, error: "还没有生成 HTML" };
      const rel = `_decks/${slugOf(this.topic)}.html`;
      try {
        const r = await api.writeTextFile(proj.root, rel, this.html);
        this.log(`HTML 演示已保存：${r.path}`, "ok");
        return { ok: true, path: r.path };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      }
    },
    /** 浏览器下载兜底（Tauri WebView 支持 Blob a[download]） */
    download() {
      if (!this.html) return;
      const blob = new Blob([this.html], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${slugOf(this.topic)}.html`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    },
    clear() {
      this.html = "";
      this.error = "";
      this.fallbackUsed = false;
      this.progress = 0;
      this.stage = "";
    },
  },
});
