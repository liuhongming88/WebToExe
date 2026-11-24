// 技能系统：%APPDATA%/WebToExeLhm/skills/*.md 为可扩展技能库。
// 选中的技能内容会拼接到系统 Prompt 最前方，约束网页主脑的代码风格。
// 技能模式：auto（默认，按需求关键词自动识别）/ manual（用户手动指定，绝对尊重）。
import { defineStore } from "pinia";
import { api, errMsg, type SkillMeta } from "../api/invoke";

const LS_KEY = "webtoexe.skill.current";
const LS_MODE = "webtoexe.skill.mode";

/** 技能模式：auto = 自动识别，manual = 用户手动锁定 */
export type SkillMode = "auto" | "manual";

/** 技能名 → 顶栏展示用的短标签 */
export function skillShortLabel(name: string): string {
  const s = name.toLowerCase();
  if (s.includes("python")) return "Python";
  if (s.includes("bigdata") || s.includes("dashboard")) return "大屏";
  if (s.includes("kid") || s.includes("game")) return "儿童游戏";
  if (s.includes("mobile") || s.includes("html")) return "H5";
  if (s.includes("qt")) return "Qt";
  if (s.includes("gui")) return "GUI";
  if (s.includes("utf8")) return "防乱码";
  if (s.includes("console")) return "控制台";
  if (s.includes("book") || s.includes("knowledge")) return "书籍→技能";
  return "C++";
}

export type CodeLanguage = "cpp" | "html" | "python";

/**
 * 代码内容嗅探：不盲信当前挂载的技能（技能可能残留或切错）。
 * 与 Rust 侧 sniff_code_language 保持同一套规则，保证「前端切技能」和「后端落盘」一致。
 */
export function detectCodeLanguage(code: string): CodeLanguage | null {
  // 抓取结果可能带 BOM：不剥掉会让「行首 #include」判定落空（与 Rust 侧保持一致）
  const lower = code.replace(/^\uFEFF/, "").toLowerCase();
  const lineStarts = (needle: string) =>
    lower.split("\n").some((line) => line.trimStart().startsWith(needle));
  // `# include` 的带空格写法同样是 C++ 编译单元特征
  const hasDirective = (name: string) =>
    lower.split("\n").some((line) => {
      const t = line.trimStart();
      return t.startsWith("#") && t.slice(1).trimStart().startsWith(name);
    });
  const cppAnnotation = lower
    .split("\n")
    .slice(0, 10)
    .some((line) => /^\/\/\s*(filename|file|srcfile)\s*=\s*[^\n]*\.(cpp|cc|cxx|h)\s*$/i.test(line.trim()));
  // C++ 强特征优先：纯网页里不会出现 #include / WinMain
  if (
    hasDirective("include") ||
    hasDirective("pragma") ||
    lower.includes("int main(") ||
    lower.includes("int main (") ||
    lower.includes("winmain") ||
    lower.includes("std::cout") ||
    cppAnnotation
  ) {
    return "cpp";
  }
  // HTML 必须是真正的文档结构标签
  if (lower.includes("<!doctype") || lower.includes("<html") || lower.includes("<body")) {
    return "html";
  }
  // Python：排除 JS/前端工程（import/from 在 React/Vue 里同样常见）
  const jsLike =
    lower.includes("=>") ||
    lower.includes("</") ||
    lower.includes("jsx") ||
    lower.includes("tsx") ||
    lower.includes("document.") ||
    lower.includes("window.");
  if (
    !jsLike &&
    (lineStarts("def ") ||
      lower.includes("print(") ||
      // 纯 import 的 Python 片段：Python 几乎不用 ; 和 {，用这两个符号排除 JS/TS
      (lineStarts("import ") && !lower.includes(";") && !lower.includes("{")))
  ) {
    return "python";
  }
  return null;
}

/** 按代码特征挑选最合适的技能名（优先保持「内容说是什么就挂什么」） */
function skillForCode(code: string, lang: CodeLanguage): string {
  if (lang === "html") return "mobile_web";
  if (lang === "python") return "python";
  // C++ 再细分：Qt / Win32 GUI / 控制台
  const lower = code.toLowerCase();
  if (lower.includes("#include <q") || lower.includes("qapplication") || lower.includes("qwidget")) {
    return "cpp_qt";
  }
  if (
    lower.includes("winmain") ||
    lower.includes("createwindow") ||
    lower.includes("messagebox") ||
    lower.includes("dispatchmessage") ||
    lower.includes("getmessage")
  ) {
    return "cpp_gui";
  }
  return "cpp_console";
}

export const useSkillsStore = defineStore("skills", {
  state: () => ({
    list: [] as SkillMeta[],
    /** 当前挂载的技能名（md 文件名，无扩展名）；空串表示不挂载 */
    current: (localStorage.getItem(LS_KEY) ?? "cpp_console") as string,
    /** 技能选择模式：默认全自动识别 */
    mode: (localStorage.getItem(LS_MODE) ?? "auto") as SkillMode,
    /** 最近一次自动识别命中的技能名（空串 = 还没识别过，顶栏不显示结果标签） */
    detected: "",
    /** 技能内容缓存：name -> md 全文 */
    contents: {} as Record<string, string>,
    loaded: false,
    /** 本轮需求级强制语言（大屏/看板 = html）：由 devmode 入口按需求文本写入，空串 = 按技能走 */
    forcedLang: "" as "" | "cpp" | "python" | "html",
  }),
  getters: {
    /** 是否处于「自动识别」模式 */
    isAuto(): boolean {
      return this.mode === "auto";
    },
    /** 自动识别的结果短标签（如 H5 / C++），未识别过为空串 */
    autoTarget(): string {
      return this.detected ? skillShortLabel(this.detected) : "";
    },
    /** 当前技能标题（下拉框兜底显示） */
    currentTitle(): string {
      if (this.mode === "auto") return "自动识别";
      const meta = this.list.find((s) => s.name === this.current);
      return meta?.title || this.current || "未挂载技能";
    },
    /** 拼到系统 Prompt 最前方的内容（未挂载/未加载时为空串） */
    promptPrefix(): string {
      if (!this.current) return "";
      return (this.contents[this.current] ?? "").trim();
    },
    /** 当前技能的目标语言：决定 write_code 落盘文件与构建流水线（html → H5 套壳 APK） */
    language(): "cpp" | "python" | "html" {
      // 需求级强制语言优先（大屏/看板 = web）：由 devmode 入口按需求文本写入，
      // 压住项目里 .cpp 文件带来的 cpp 惯性（2026-11-24 真机：大屏被生成 GDI exe）
      if (this.forcedLang) return this.forcedLang;
      const meta = this.list.find((s) => s.name === this.current);
      if (meta?.language === "python") return "python";
      if (meta?.language === "html") return "html";
      return "cpp";
    },
    /**
     * 当前技能的「角色智能体」信息（role 非空才算角色技能）。
     * 用于 Prompt 拼装（角色身份/工作流/交付标准）与 UI 悬浮展示；普通技能返回 null。
     */
    roleInfo(): { role: string; workflow: string; successMetrics: string } | null {
      const meta = this.list.find((s) => s.name === this.current);
      const role = meta?.role?.trim() ?? "";
      if (!role) return null;
      return {
        role,
        workflow: meta?.workflow?.trim() ?? "",
        successMetrics: meta?.successMetrics?.trim() ?? "",
      };
    },
  },
  actions: {
    /** 启动时加载技能列表，并预热当前技能内容（幂等） */
    async ensure(): Promise<void> {
      if (this.loaded) return;
      this.loaded = true;
      try {
        this.list = await api.getSkills();
      } catch {
        this.list = [];
        return;
      }
      // 持久化的技能已被用户删除时，回退到第一个可用技能
      if (this.current && !this.list.some((s) => s.name === this.current)) {
        this.current = this.list[0]?.name ?? "";
      }
      if (this.current) await this.preload(this.current);
    },
    /** 预读某个技能内容进缓存 */
    async preload(name: string): Promise<void> {
      if (!name || this.contents[name]) return;
      try {
        this.contents[name] = await api.readSkill(name);
      } catch (e) {
        console.warn(`读取技能 ${name} 失败：${errMsg(e)}`);
      }
    },
    /**
     * 切换当前技能并持久化（同时切到手动模式：用户的选择绝对优先）；返回错误信息（成功为 null）。
     * remember=false 用于平台自动切换（自动进货 / 按需求切 mobile_web / 儿童模式临时切换），
     * 不把机器的选择误记成用户偏好。
     */
    async select(name: string, remember = true): Promise<string | null> {
      this.current = name;
      this.mode = "manual";
      this.detected = "";
      localStorage.setItem(LS_KEY, name);
      localStorage.setItem(LS_MODE, "manual");
      try {
        await this.preload(name);
        // 记忆管理 Agent（场景 B）：用户手动选的技能 = UI/技术栈偏好，沉淀进偏好库
        if (remember) {
          const title = this.currentTitle;
          void import("./memory").then((m) =>
            m.useMemoryStore().rememberPref("ui.skill", title),
          );
        }
        return null;
      } catch (e) {
        return errMsg(e);
      }
    },
    /** 切回「自动识别」模式（不改变当前已挂载的技能，发送时再按需求识别） */
    selectAuto(): void {
      this.mode = "auto";
      this.detected = "";
      localStorage.setItem(LS_MODE, "auto");
    },
    /** 关闭「自动识别技术栈」：锁定手动模式并保留当前技能（设置页开关用） */
    selectManual(): void {
      this.mode = "manual";
      this.detected = "";
      localStorage.setItem(LS_MODE, "manual");
    },
    /**
     * 按实际抓到的代码内容校正技能（内容嗅探，仅作跨语言兜底）。
     * 关键：技能语言与代码语言一致时「绝不事后覆盖」——技能必须由发送前的
     * 前置意图路由（routeSkill）定好；否则大屏/看板的 HTML 会被这里的
     * content 嗅探误判成 mobile_web → 错误打包成安卓 APK。
     * 只有真正的跨语言错配（如技能残留 H5、用户手写 C++）才校正，且 HTML
     * 一律优先桌面大屏技能（web_exe 出 .exe），绝不默认落回移动端 APK。
     * 返回实际生效的技能名；内容无法判定、技能库未加载或无需校正时返回 null。
     */
    async adoptForCode(code: string): Promise<string | null> {
      // 儿童模式锁定的技能不参与内容嗅探：H5 小游戏会被误判成 mobile_web → 出 APK
      if (this.current === "kid_game_ui") return null;
      const lang = detectCodeLanguage(code);
      if (!lang) return null;
      // 落盘前已由前置意图路由定好同语言技能 → 尊重它，绝不事后切换（防大屏被切到 mobile_web）
      if (this.language === lang) return null;
      let want = skillForCode(code, lang);
      // HTML 一律优先桌面大屏技能（web_exe 出桌面 .exe），绝不默认落回移动端 APK
      if (lang === "html" && this.list.some((s) => s.name === "bigdata_dashboard")) {
        want = "bigdata_dashboard";
      }
      if (!this.list.some((s) => s.name === want)) {
        const fallback = this.list.find((s) => (lang === "cpp" ? s.language === "cpp" : s.language === lang));
        if (!fallback) return null;
        want = fallback.name;
      }
      if (this.current === want) return null;
      await this.select(want);
      return want;
    },
    /** 自动识别命中：挂载目标技能但保持 auto 模式（不会把用户切到手动锁定） */
    async applyAuto(name: string): Promise<string | null> {
      this.current = name;
      this.detected = name;
      localStorage.setItem(LS_KEY, name);
      try {
        await this.preload(name);
        return null;
      } catch (e) {
        return errMsg(e);
      }
    },
    /**
     * 新建项目时按「起点模板」同步技能（RAE 模板即用户明确意图，覆盖手动残留技能）。
     * 关键修复：之前新建「网页应用」项目后 skills.current 仍是默认 cpp_console，
     * 导致「写个深色大屏数据看板」被 write_code 当 C++ 落盘成 main.cpp（稳定复现 bug）。
     * - html → 桌面大屏技能（web_exe 出 .exe）优先，其次移动端 H5；
     * - python → Python 技能；
     * - cpp → C++ 控制台（当前不是 C++ 语言时）；
     * - blank → 不动（交给发送时 routeSkill 按需求识别）。
     */
    async syncForTemplate(template: string): Promise<void> {
      await this.ensure();
      const has = (n: string) => this.list.some((s) => s.name === n);
      if (template === "html") {
        const want = has("bigdata_dashboard")
          ? "bigdata_dashboard"
          : has("mobile_web")
            ? "mobile_web"
            : "";
        if (want && this.current !== want) await this.applyAuto(want);
      } else if (template === "python") {
        if (has("python") && this.current !== "python") await this.applyAuto("python");
      } else if (template === "cpp") {
        if (this.language !== "cpp" && has("cpp_console")) await this.applyAuto("cpp_console");
      }
      // blank：不预设语言，交给发送时的意图路由
    },
    /** 刷新技能列表（导入 / 卸载后调用），保持 current 合法 */
    async refresh(): Promise<void> {
      try {
        this.list = await api.getSkills();
      } catch {
        return;
      }
      if (this.current && !this.list.some((s) => s.name === this.current)) {
        const first = this.list[0]?.name ?? "";
        if (this.isAuto) await this.applyAuto(first);
        else await this.select(first);
      }
    },
    /** 弹窗选 zip → 安装技能包；返回错误信息（成功/用户取消为 null） */
    async importPackage(): Promise<string | null> {
      const zipPath = await api.pickSkillPackage();
      if (!zipPath) return null; // 用户取消
      try {
        const meta = await api.installSkillPackage(zipPath);
        await this.refresh();
        await this.select(meta.name);
        return null;
      } catch (e) {
        return errMsg(e);
      }
    },
    /**
     * 外部技能自动进货：从 Gitee 仓库地址安装技能（后端只接受 prompt.md + manifest.json）。
     * 返回安装结果；失败时给前端可读原因，不抛异常（调用方静默降级）。
     */
    async installFromRepoUrl(url: string): Promise<{ meta?: SkillMeta; error?: string }> {
      const m = /gitee\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)/i.exec(url.trim());
      if (!m) return { error: "暂只支持 Gitee 公开仓库地址" };
      const repo = m[2].replace(/\.git$/i, "");
      // 守护 Agent 审计（动态导入避免 store 循环依赖）
      const { useGuardianStore } = await import("./guardian");
      const guardian = useGuardianStore();
      guardian.auditSkillPack(url);
      try {
        const meta = await api.installSkillFromGitee(m[1], repo);
        await this.refresh();
        return { meta };
      } catch (e) {
        const msg = errMsg(e);
        if (/SKILL_PKG_UNSAFE|非文本文件/.test(msg)) guardian.blockedSkillPack(msg);
        return { error: msg };
      }
    },
    /** 卸载技能（内置技能由后端拒绝）；返回错误信息（成功为 null） */
    async uninstall(name: string): Promise<string | null> {
      try {
        await api.uninstallSkill(name);
      } catch (e) {
        return errMsg(e);
      }
      delete this.contents[name];
      await this.refresh();
      return null;
    },
  },
});
