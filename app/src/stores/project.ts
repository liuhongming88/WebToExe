// 项目 store：当前项目、校验结果。
import { defineStore } from "pinia";
import { api, errMsg, type RootProbe } from "../api/invoke";
import { useLogStore } from "./log";
import { useSkillsStore } from "./skills";

/** 需求词 → 项目名时的泛化词 / 动词（先剔除，再取最长的中英词） */
const HINT_STOP =
  /(帮我|请|麻烦|写|做|开发|生成|创建|实现|制作|一个|一款|个|用|基于|的|程序|软件|系统|应用|代码|工具|项目|平台|界面|功能)/g;

/**
 * 产品类别后缀：命中说明这段词就是「用户要做的那个东西」，优先拿它当项目名。
 *
 * 为什么需要：旧逻辑只取「最长的一段」，长需求里修饰从句往往更长——
 * 「做一个贪吃蛇小游戏，网页版，深色科技风，键盘方向键控制」曾把产物命名成
 * 「键盘方向键控制.exe」（2026-11-18 实测），用户拿到手根本认不出是什么东西。
 */
const PRODUCT_SUFFIX =
  /(游戏|看板|大屏|网站|网页|应用|工具|助手|系统|管理器|计算器|编辑器|播放器|面板|仪表盘|报表|表格|文档|脚本|机器人|插件|商城|官网|后台|小程序|客户端|APP)$/i;

/** 从用户需求里提取目录名候选（如「写个贪吃蛇」→ 贪吃蛇），提取不到返回空串 */
/**
 * 动作 / 收尾短语：这类片段常出现在需求末尾（「…编译成 exe 并运行一遍验证」），
 * 但它描述的是「怎么验收」，不是「做什么东西」。兜底取名时必须先剔除，
 * 否则产物会叫「并运行一遍验证.exe」（2026-11-18 真机实测）。
 */
const ACTION_PHRASE =
  /(并|然后|再|最后|同时|运行|验证|测试|编译|检查|确认|修复|改成|加上|注意|要求|输出|保存|打包|安装|比对|核对)/;

/** 纯技术碎片：不作为项目名（C / cpp / exe / html… 取出来用户也认不出） */
const TECH_NOISE = /^(c|cpp|c\+\+|h|hpp|cc|exe|py|html|css|js|ts|json|txt|md|api|dll|bat|ps1)$/i;

/** 从 token 序列里抓「连续英文专名词组」（Hello World → Hello_World，snake_v2 → 原样保留），太短的不要 */
function latinRun(tokens: string[]): string {
  let best = "";
  let cur: string[] = [];
  const flush = () => {
    // 多 token 用下划线连接，保留 snake_v2 / snake-v2 里的分隔符；
    // 直接空拼会把 snake_v2.exe 拆成 snake + v2 → snakev2。
    const s = cur.join("_");
    if (s.length > best.length) best = s;
    cur = [];
  };
  for (const t of tokens) {
    // 允许 _ / - / . 等项目级命名里的分隔符，不再把 snake_v2.exe 硬吞成 snakev2
    if (/^[A-Za-z][A-Za-z0-9.+#_-]*$/.test(t) && t.length >= 2 && !TECH_NOISE.test(t)) cur.push(t);
    else flush();
  }
  flush();
  return best.length >= 3 ? best : "";
}

const NAMING_ANALYZE_RE =
  /(分析|理解|总结|梳理|研究|评估|检查|审查|诊断|解读|看看|看一下|了解|摸清|盘点|走查|摸底)/;
const NAMING_DELIVERABLE_RE = /(生成|写|做|实现|开发|制作|搭建|创建|输出|产出|出个|出一份|做一个|做个)/;
const NAMING_IMPLEMENT_AS_NOUN_RE =
  /(关键实现|核心实现|具体实现|主要实现|整体实现|实现思路|实现方式|实现原理|实现细节|实现逻辑|实现方案|实现机制|如何实现|怎么实现)/;

/**
 * 命名专用：只读分析不是产物需求，绝不能拿分析句里的名词给项目/EXE 起名。
 * 「请分析项目结构，说明关键实现和可改进点」曾因此被命名为「和可改进点_时间戳」。
 * 「分析项目并生成大屏」仍是交付需求，不受此隔离影响。
 */
export function isReadOnlyAnalysisRequest(requirement: string): boolean {
  const text = String(requirement || "").trim();
  if (!text || !NAMING_ANALYZE_RE.test(text)) return false;
  if (!NAMING_DELIVERABLE_RE.test(text)) return true;
  const otherVerbs = /(生成|写|做(?!法)|开发|制作|搭建|创建|输出|产出|出个|出一份|做一个|做个)/.test(text);
  return NAMING_IMPLEMENT_AS_NOUN_RE.test(text) && !otherVerbs;
}

export function extractProjectHint(requirement: string): string {
  if (isReadOnlyAnalysisRequest(requirement)) return "";
  const cleaned = String(requirement || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(HINT_STOP, " ")
    // 保留 _ 和 -（snake_v2 / snake-exe），否则 latinRun 只能看到 snake + v2 硬拼
    .replace(/[^\u4e00-\u9fa5A-Za-z0-9_-]+/g, " ")
    .trim();
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  if (!tokens.length) return "";
  const norm = (s: string) =>
    s
      .slice(0, 16)
      .replace(/^(\d+)([a-z])/i, (_m, d: string, c: string) => d + c.toUpperCase());
  // 第一优先：英文专名词组（「写个 Hello World」→ HelloWorld，比任何中文碎片都准）
  const latin = latinRun(tokens);
  if (latin) return norm(latin);
  // 第二优先：带产品类别后缀的那段（第一个命中即用，需求主体通常在前面）
  const product = tokens.find((t) => PRODUCT_SUFFIX.test(t) && t.length >= 2);
  if (product) return norm(product);
  // 兜底：先剔除「动作 / 收尾短语」，再取最长的一段（避开 C 这类过短的技术碎片）
  const meaningful = tokens.filter((t) => !ACTION_PHRASE.test(t) && !TECH_NOISE.test(t) && t.length >= 2);
  if (!meaningful.length) {
    // 全是技术碎片 / 动作词（如「写个 cpp」）→ 不硬取，返回空串交给调用方兜底命名
    return "";
  }
  const best = meaningful.reduce((a, b) => (b.length > a.length ? b : a));
  // 「3d射击游戏」→「3D射击游戏」：数字开头的型号按常规写法大写
  return norm(best);
}

/** 目录名时间戳：yyyyMMdd_HHmm（本地时间） */
function projectStamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

/** 需求里出现「这就是要改的项目目录」的信号词（路径前后 16 字内命中才算，避免把素材目录当项目） */
const DIR_INTENT_RE = /(项目|工程|目录|文件夹|源码|代码|针对|优化|修复|分析|修改|检查|打开)/;

/** 系统目录/骨架目录不允许当项目根（避免自动切换把工具指向 C:\Windows 之类） */
const BLOCKED_ROOT_RE =
  /^[A-Za-z]:[\\/](?:Windows|Program Files(?: \(x86\))?|ProgramData|Recovery|System Volume Information)(?:[\\/]|$)/i;

/**
 * 从需求原话里抽出用户显式点名的本机项目目录（Windows 绝对路径）。
 * 例：「本次只针对 D:\\pm_ws-证照大师最终版，不要改当前项目」→ D:\pm_ws-证照大师最终版
 *
 * 只在路径附近出现「项目/目录/针对/优化…」这类信号时才算命中，
 * 避免把「用 D:\images 里的图标」误判成要切换项目。
 */
export function extractExplicitDir(requirement: string): string {
  const text = String(requirement || "").replace(/```[\s\S]*?```/g, " ").replace(/^\\\\\?\\/, "");
  const re = /[A-Za-z]:[\\/][^\s"'“”‘’「」『』<>|*?。，、；;！!）)]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const raw = m[0].replace(/[\\/]+$/, "");
    // 太短的（如 C:\）不像项目目录，跳过
    if (raw.length < 5) continue;
    const around = text.slice(Math.max(0, m.index - 16), m.index + raw.length + 16);
    if (DIR_INTENT_RE.test(around)) return raw;
  }
  return "";
}

/** 自动建目录的并发去重：begin() 与 onCode 可能同时触发，只能建一个 */
let autoCreateInflight: Promise<boolean> | null = null;

interface ProjectState {
  root: string | null;
  valid: boolean | null;
  entryFiles: string[];
  errors: string[];
  /** 系统目录选择框打开中：防止重复点击 / 代码事件连续触发时弹出多个对话框 */
  picking: boolean;
  /** 当前 root 是否由平台自动创建（用户手动 pick / open 时为 false） */
  autoCreated: boolean;
  /** 自动建这个目录时用的需求原文：同一需求重复触发（输入框 + 网页侧回传）不重复建目录 */
  autoCreatedFor: string;
}

export const useProjectStore = defineStore("project", {
  state: (): ProjectState => ({
    root: null,
    valid: null,
    entryFiles: [],
    errors: [],
    picking: false,
    autoCreated: false,
    autoCreatedFor: "",
  }),
  actions: {
    /**
     * 全自动静默建项目：未选目录时在默认工作区（文档\WebToExeLhm_Projects）建一个
     * 「需求词_时间戳」目录并设为当前项目，不再弹系统对话框。
     * 用户手动「切换项目」优先：root 已存在时直接返回 true。
     * forceNew：给新需求另开一个项目目录（旧目录不会被新游戏污染）。
     */
    async ensureAuto(requirement = "", forceNew = false): Promise<boolean> {
      const req = requirement.trim();
      // 用户在本轮原话里点名了本机项目目录 → 优先切过去，不被旧的自动项目绑死
      const explicit = extractExplicitDir(req);
      if (explicit && explicit.replace(/[\\/]+$/, "") !== this.root) {
        const r = await this.switchTo(explicit);
        if (r.ok) {
          useLogStore().push("SYS", `已按需求切换到指定项目目录：${r.root}`, "ok");
          return true;
        }
        useLogStore().push(
          "SYS",
          `需求指定的目录不可用：${explicit}（不存在/不可访问/被安全策略拒绝），继续使用当前项目`,
          "warn",
        );
      }
      if (this.root && !forceNew) return true;
      // 同一需求重复触发（平台输入框发出后网页侧又回传一次）不能再建第二个目录
      if (this.root && forceNew && req && this.autoCreatedFor === req) return true;
      if (autoCreateInflight) return autoCreateInflight;
      const log = useLogStore();
      const hint = extractProjectHint(req);
      const stamp = projectStamp();
      const name = hint ? `${hint}_${stamp}` : `WebToExeLhm_项目_${stamp}`;
      const forNewReq = Boolean(this.root) && forceNew;
      autoCreateInflight = (async () => {
        log.push(
          "SYS",
          forNewReq ? "新需求：正在为它另建一个项目目录…" : "未选择目录，正在自动创建项目目录…",
          "warn",
        );
        try {
          const r = await api.createAutoProject(name);
          this.root = r.root.replace(/^\\\\\?\\/, "");
          this.autoCreated = true;
          this.autoCreatedFor = req;
          await this.validate();
          void this.recordOpen();
          log.push(
            "SYS",
            `${forNewReq ? "新需求已另开项目目录" : "未选择目录，已自动为您创建项目目录"}：${this.root}`,
            "ok",
          );
          return true;
        } catch (e) {
          log.push(
            "SYS",
            `自动创建项目目录失败：${errMsg(e)}（可点左侧「切换项目」手动选择）`,
            "err",
          );
          return false;
        }
      })();
      try {
        return await autoCreateInflight;
      } finally {
        autoCreateInflight = null;
      }
    },
    /** 启动恢复：把最近打开且仍可用的项目接回来。
     *  真机 11-19 05:24 重启后 root 为 null，用户第一句「用 codegraph 分析当前工程」直接被拦成
     *  "请先点左侧【+ 新建项目】"——workspace.json 只写不读，属于记忆断链。 */
    async restore(): Promise<boolean> {
      if (this.root) return true;
      try {
        const list = await api.getRecentProjects();
        const hit = list.find((r) => r && r.path);
        if (!hit) return false;
        const st = await this.open(hit.path);
        if (st === "unusable") {
          this.root = null;
          return false;
        }
        // 恢复同样体检（P0-2 全程锁定）：上次若误存成程序安装目录 / 平台自身源码，绝不接回来。
        const probe = await this.probe();
        if (probe?.looksLikeInstallDir || probe?.looksLikePlatformSource) {
          useLogStore().push(
            "SYS",
            `${probe.reason || "上次项目不可用"}（${this.root}），已忽略恢复；请选择独立项目源码目录`,
            "warn",
          );
          this.root = null;
          return false;
        }
        useLogStore().push("SYS", `已恢复上次项目：${this.root}`, "info");
        return true;
      } catch {
        return false;
      }
    },
    /** 项目目录体检（第一只眼睛）：全量语言扫整个项目根，回答「这是不是真的项目源码目录」 */
    async probe(): Promise<RootProbe | null> {
      if (!this.root) return null;
      try {
        return await api.probeProjectRoot(this.root);
      } catch {
        return null;
      }
    },
    async pick() {
      if (this.picking) return;
      this.picking = true;
      try {
        const r = await api.pickProjectDir();
        if (r.path) {
          // rfd 返回的路径可能带 \\?\ 长路径前缀，清理后再使用/展示
          this.root = r.path.replace(/^\\\\\?\\/, "");
          // 用户亲自挑的目录：后续新需求也用它，不再自动另开项目
          this.autoCreated = false;
          this.autoCreatedFor = "";
          // 系统目录拦截：probe 只扫源码，C:\Windows 之类没有源码也不会被判为平台目录，
          // 必须在这里用正则前置拦截，避免把项目根设成系统目录后产物写进去。
          if (BLOCKED_ROOT_RE.test(this.root || "")) {
            useLogStore().push("SYS", `已拒绝该目录：系统目录不能作为项目根（${this.root}）`, "err");
            this.root = null;
            return;
          }
          await this.validate();
          // 选完目录立即体检：平台自身源码目录当场拒绝，绝不写进 app/ 再污染 app/dist
          const probe = await this.probe();
          if (probe?.looksLikePlatformSource) {
            useLogStore().push(
              "SYS",
              `已拒绝该目录：${probe.reason}（${this.root}）`,
              "err",
            );
            this.root = null;
            return;
          }
          void this.recordOpen();
          if (probe?.reason) {
            useLogStore().push(
              "SYS",
              `⚠️ 所选目录可能不是项目源码目录：${probe.reason}（扫到 ${probe.sourceFiles} 个源码文件，顶层 ${probe.topEntries} 项）`,
              "warn",
            );
          }
        }
      } finally {
        this.picking = false;
      }
    },
    /** 切回历史项目：设置根目录并校验（技能恢复/预览恢复由调用方负责） */
    async open(path: string): Promise<"ok" | "invalid" | "unusable"> {
      this.root = path.replace(/^\\\\\?\\/, "");
      // 手动打开的历史项目同样视为用户选定目录，不再自动另开
      this.autoCreated = false;
      this.autoCreatedFor = "";
      // 与 switchTo() 对齐：系统目录一律拒绝作为项目根。
      if (BLOCKED_ROOT_RE.test(this.root || "")) {
        useLogStore().push("SYS", `已拒绝打开：系统目录不能作为项目根（${this.root}）`, "err");
        this.root = null;
        return "unusable";
      }
      const state = await this.validate();
      if (state !== "unusable") {
        // 平台自身源码目录一律拒绝（历史项目里也不能残留 app/ 这种根）
        const probe = await this.probe();
        if (probe?.looksLikePlatformSource) {
          useLogStore().push("SYS", `已拒绝打开：${probe.reason}（${this.root}）`, "err");
          this.root = null;
          return "unusable";
        }
        void this.recordOpen();
      }
      return state;
    },
    /**
     * 切换当前构建项目到指定目录（用户点名 / open_project 工具调用）。
     * 与 open() 的差别：目录不可用时会回滚到原 root，不把当前项目弄丢。
     */
    async switchTo(path: string): Promise<{ ok: boolean; state: "ok" | "unusable"; root: string | null }> {
      const clean = String(path || "").replace(/^\\\\\?\\/, "").replace(/[\\/]+$/, "");
      if (!clean) return { ok: false, state: "unusable", root: this.root };
      if (BLOCKED_ROOT_RE.test(clean)) return { ok: false, state: "unusable", root: this.root };
      const prev = this.root;
      this.root = clean;
      const state = await this.validate();
      if (state === "unusable") {
        this.root = prev;
        return { ok: false, state: "unusable", root: prev };
      }
      // 平台自身源码目录不得作为项目根：否则默认产物 <root>/dist 会覆盖 app/dist
      const probe = await this.probe();
      if (probe?.looksLikePlatformSource) {
        useLogStore().push("SYS", `已拒绝切换到平台自身源码目录：${probe.reason}`, "err");
        this.root = prev;
        return { ok: false, state: "unusable", root: prev };
      }
      // 用户点名的目录视为用户选定目录，后续新需求不再自动另开
      this.autoCreated = false;
      this.autoCreatedFor = "";
      void this.recordOpen();
      return { ok: true, state: "ok", root: this.root };
    },
    /**
     * 把「只有文件夹名、没有盘符」的项目引用解析成真实绝对路径。
     * 先查最近项目（快且安全），再让后端在盘符根 / 桌面 / 文档 / 下载做浅层查找。
     */
    async resolveDirByName(name: string): Promise<string | null> {
      const needle = String(name || "").trim().replace(/[\\/]+$/, "").toLowerCase();
      if (!needle) return null;
      const base = (p: string) => p.split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() ?? "";
      try {
        const recent = await api.getRecentProjects();
        const hit = recent.find((r) => {
          const b = base(r.path);
          return b === needle || b.includes(needle) || needle.includes(b);
        });
        if (hit?.path) return hit.path;
      } catch {
        // 最近项目读取失败时继续走后端扫描
      }
      try {
        const hits = await api.findDirByName(needle);
        return hits[0] ?? null;
      } catch {
        return null;
      }
    },
    /** 记录到最近项目（workspace.json）；note 为空时后端保留旧状态。失败不影响主流程 */
    async recordOpen(note = "") {
      if (!this.root) return;
      try {
        await api.recordProjectOpen(this.root, useSkillsStore().current, note);
      } catch {
        // 工作区记忆落盘失败不影响主流程
      }
    },
    /**
     * 校验当前项目根。返回：
     * - "ok"       目录合法且 src/ 下已有源文件
     * - "invalid"  目录存在但缺源文件（写入 main.cpp 后会自然变 ok）
     * - "unusable" 目录不存在/不可访问（必须先重新选择）
     */
    async validate(): Promise<"ok" | "invalid" | "unusable"> {
      if (!this.root) return "unusable";
      try {
        const v = await api.validateCppProject(this.root);
        this.valid = v.ok;
        this.entryFiles = v.entry_files;
        this.errors = v.errors;
        return v.ok ? "ok" : "invalid";
      } catch (e) {
        // validate_cpp_project 在目录不存在时直接抛 PROJECT_NOT_FOUND
        this.valid = false;
        this.entryFiles = [];
        this.errors = [errMsg(e)];
        return "unusable";
      }
    },
  },
});
