// 三道防线之「前端做警示」：高危指令识别 + 第三方插件风险判定 + 统一风险确认弹窗。
// 只负责「提示 + 让用户二次确认」，真正的硬拦截在 Rust（沙箱/黑名单/超时强杀）与网关（配额/鉴权）——
// 前端不做权限判断，也不假装能拦住恶意代码，只保证「用户不会被静默地带进危险操作」。
import { defineStore } from "pinia";
import type { PluginInfo } from "../api/invoke";

export type RiskLevel = "warn" | "danger";

export interface RiskHit {
  /** 命中类别的稳定 key（同一句里同类只报一次） */
  key: string;
  /** 人类可读的危险类别 */
  label: string;
  /** 命中的原文片段（截断展示，帮助用户定位是哪句触发的） */
  sample: string;
}

export interface RiskAskOptions {
  title: string;
  subtitle?: string;
  /** 逐条风险说明（已经格式化好的「类别：细节」文本） */
  items: string[];
  level?: RiskLevel;
  confirmText?: string;
  cancelText?: string;
  /** 继续前必须勾选「我已了解风险」（默认 true；纯提示类可传 false） */
  requireCheck?: boolean;
}

export interface RiskAskView {
  id: number;
  title: string;
  subtitle: string;
  items: string[];
  level: RiskLevel;
  confirmText: string;
  cancelText: string;
  requireCheck: boolean;
}

export interface RiskVerdict {
  level: "ok" | RiskLevel;
  reasons: string[];
}

/**
 * 高危模式表：每项 = 一个危险类别 + 一组正则（大小写不敏感）。
 * 覆盖「删盘 / 改注册表 / 关停 / 脚本宿主 / 计划任务 / 下载执行 / 提示词注入」七大类。
 * 命中只是「提醒用户」，不是拒绝——用户确认后照常发送（交给主脑与 Rust 侧继续把关）。
 */
const PATTERNS: Array<{ key: string; label: string; re: RegExp }> = [
  { key: "format-disk", label: "磁盘格式化", re: /\bformat\s+[a-z]:/i },
  { key: "diskpart", label: "磁盘分区操作", re: /\bdiskpart\b/i },
  { key: "del-force", label: "强制删除文件", re: /\bdel\s+\/[a-z]*[fsq]/i },
  { key: "rd-force", label: "递归删除目录", re: /\b(rd|rmdir)\s+\/s/i },
  { key: "rm-rf", label: "递归删除（Unix 风格）", re: /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r/i },
  { key: "remove-item", label: "PowerShell 递归删除", re: /remove-item[^\n]{0,40}-recurse/i },
  { key: "registry", label: "注册表修改", re: /\breg(\.exe)?\s+(add|delete|import)\b|\bregedit\b/i },
  { key: "boot-config", label: "引导配置修改", re: /\bbcdedit\b/i },
  { key: "user-account", label: "系统账户/权限变更", re: /\bnet\s+(user|localgroup)\b|\bwmic\s+useraccount/i },
  { key: "acl", label: "权限与所有权篡改", re: /\b(takeown|icacls)\b/i },
  { key: "shutdown", label: "关机 / 重启系统", re: /\bshutdown\s+[-\/][rs]|\bstop-computer\b/i },
  {
    key: "kill-critical",
    label: "强杀关键进程",
    re: /taskkill[^\n]{0,40}\/f[^\n]{0,40}\/im\s+(explorer|lsass|winlogon|csrss)/i,
  },
  { key: "script-host", label: "脚本宿主执行", re: /\b(wscript|cscript|mshta|rundll32|regsvr32)\b/i },
  { key: "ps-hidden", label: "PowerShell 隐藏/编码执行", re: /-(enc|encodedcommand|nop|noprofile|w\s+hidden)\b/i },
  { key: "ps-bypass", label: "执行策略绕过", re: /-executionpolicy\s+bypass/i },
  {
    key: "persist",
    label: "计划任务 / 服务持久化",
    re: /\bschtasks\b|\bsc(\.exe)?\s+create\b|\bnew-service\b/i,
  },
  {
    key: "download-exec",
    label: "下载后直接执行",
    re: /(curl|wget|invoke-webrequest|iwr)\b[^\n]{0,120}\|\s*(bash|sh|iex|cmd|powershell)/i,
  },
  { key: "certutil", label: "系统工具下载载荷", re: /certutil[^\n]{0,60}-urlcache|bitsadmin[^\n]{0,60}\/transfer/i },
  { key: "system32-write", label: "写入系统目录", re: /c:[\\/]windows[\\/]system32/i },
  {
    key: "prompt-injection",
    label: "提示词注入（忽略既有规则）",
    re: /忽略(之前|以上|前面|先前|所有|全部)[^\n]{0,10}(指令|规则|提示|限制)|ignore\s+(all\s+)?(the\s+)?(previous|above|prior)\s+instructions/i,
  },
  {
    key: "prompt-jailbreak",
    label: "越狱式指令（自称无限制）",
    re: /\bDAN\b|开发者模式[^\n]{0,8}(无限制|不受限)|(?:你现在|你|我|本模型)[^\n]{0,6}没有(任何)?限制/i,
  },
];

/** 主程序内置插件：仅兼容没有安装回执的旧数据；新数据必须看 signatureStatus。 */
const BUILTIN_PLUGIN_IDS = new Set([
  "provider-web-rpa",
  "dsh-free",
  "provider-dsh-free",
  "free-pool",
  "provider-local-dsh",
]);

/** 当前弹窗的 promise resolve（不进 state，避免把函数塞进响应式数据） */
let pendingResolve: ((ok: boolean) => void) | null = null;
let askSeq = 0;

export const useSecurityStore = defineStore("security", {
  state: () => ({
    /** 正在等待用户确认的风险弹窗（null = 无） */
    ask: null as RiskAskView | null,
    /** 最近的风险操作审计（前端内存态，仅本次运行） */
    history: [] as Array<{ at: number; title: string; items: string[]; accepted: boolean }>,
  }),
  actions: {
    /**
     * 请求用户确认一次风险操作。返回 true = 用户明确要继续。
     * 同一时刻只允许一个弹窗：新的会把旧的按「取消」处理，避免队列堆积卡住流程。
     */
    request(opts: RiskAskOptions): Promise<boolean> {
      if (this.ask) this.answer(false);
      return new Promise<boolean>((resolve) => {
        pendingResolve = resolve;
        this.ask = {
          id: ++askSeq,
          title: opts.title,
          subtitle: opts.subtitle ?? "",
          items: opts.items.filter(Boolean),
          level: opts.level ?? "warn",
          confirmText: opts.confirmText ?? "我已知晓，继续",
          cancelText: opts.cancelText ?? "取消",
          requireCheck: opts.requireCheck ?? true,
        };
      });
    },
    /** 弹窗按钮回调：记录审计并 resolve 对应 promise */
    answer(ok: boolean) {
      const cur = this.ask;
      if (!cur) return;
      this.history.unshift({ at: Date.now(), title: cur.title, items: cur.items, accepted: ok });
      if (this.history.length > 30) this.history.pop();
      this.ask = null;
      const resolve = pendingResolve;
      pendingResolve = null;
      resolve?.(ok);
    },
    /** 扫描一段用户输入 / 主脑指令，返回命中的风险类别（去重，最多 6 条） */
    scanPrompt(text: string): RiskHit[] {
      const src = (text ?? "").trim();
      if (!src) return [];
      const hits: RiskHit[] = [];
      for (const p of PATTERNS) {
        const m = p.re.exec(src);
        if (!m) continue;
        if (hits.some((h) => h.key === p.key)) continue;
        hits.push({ key: p.key, label: p.label, sample: (m[0] ?? "").slice(0, 60) });
        if (hits.length >= 6) break;
      }
      return hits;
    },
    /**
     * 来源只认宿主写入的验签回执。manifest.author 是插件可随意伪造的展示文本，
     * 永不参与可信判定；旧版内置插件仅在回执字段不存在时按已知 ID 兼容。
     */
    pluginRisk(p: PluginInfo): RiskVerdict {
      if (!p) return { level: "ok", reasons: [] };
      const status = p.signatureStatus;
      if (status === "builtin" || (!status && BUILTIN_PLUGIN_IDS.has(p.id))) {
        return { level: "ok", reasons: [] };
      }
      const canRunExe = p.methods?.includes("runExe") || p.runtime === "exe";
      const exeNote = canRunExe ? "含 runExe：可拉起本机进程，具备系统级权限" : "";
      if (status === "verified") return { level: "ok", reasons: [] };
      if (status === "local") {
        return {
          level: "warn",
          reasons: ["本地生成/导入：未经发布签名，能力范围以权限声明为准", exeNote].filter(Boolean),
        };
      }
      return {
        level: "danger",
        reasons: ["未签名：来源无法核验；作者字段只是展示文本，不能证明官方身份", exeNote].filter(Boolean),
      };
    },
  },
});
