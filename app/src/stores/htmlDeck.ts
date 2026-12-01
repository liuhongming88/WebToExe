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

export const useHtmlDeckStore = defineStore("htmlDeck", {
  state: () => ({
    topic: "",
    style: "cyber" as DeckStyle,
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
    recordHistory() {
      const item: DeckHistoryItem = {
        topic: this.topic.trim(),
        style: this.style,
        slides: this.slides,
        ts: Date.now(),
      };
      this.history = [item, ...this.history.filter((h) => h.topic !== item.topic)].slice(0, 12);
      try {
        localStorage.setItem(LS_HISTORY, JSON.stringify(this.history));
      } catch {
        /* 本地存储满了不影响生成 */
      }
    },
    /** AI 生成整套单文件 HTML 演示；失败自动回落内置模板 */
    async generate(topic?: string, style?: DeckStyle, slides?: number) {
      if (this.generating) return;
      if (topic != null) this.topic = topic;
      if (style != null) this.style = style;
      if (slides != null) this.slides = slides;
      const t = this.topic.trim();
      if (!t) {
        this.error = "请先输入演示主题";
        return;
      }
      this.generating = true;
      this.error = "";
      this.fallbackUsed = false;
      this.progress = 8;
      this.stage = "解析主题与叙事结构";
      const timer = setInterval(() => {
        if (this.progress < 88) this.progress += Math.max(1, Math.round((90 - this.progress) / 12));
      }, 420);
      try {
        this.stage = "AI 编排页面与动效";
        const html = await this.aiGenerate(t);
        if (html) {
          this.html = sanitizeDeckHtml(html);
          this.stage = "页面装配完成";
          this.log(`HTML 演示已生成：${t}（${this.slides} 页 · ${this.styleDef.name}）`, "ok");
        } else {
          throw new Error("模型未返回有效 HTML");
        }
      } catch (e) {
        this.stage = "切换到内置赛博模板";
        this.html = this.buildFallback(t);
        this.fallbackUsed = true;
        this.error = `AI 生成未成功（${errMsg(e)}），已用内置模板兜底`;
        this.log(`HTML 演示使用内置模板兜底：${t}`, "warn");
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
