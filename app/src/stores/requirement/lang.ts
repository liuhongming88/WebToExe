/**
 * 语言检测（requirement 子模块，P2-10 第一刀）：
 * 从需求文本嗅探目标语言。纯函数、零 store 依赖、零 requirement 内部依赖，可独立单测。
 */
import { resolveContrast } from "../../utils/intentUnderstanding";
import type { CodeLanguage } from "../skills";

// 注意 `html5?`：`\bhtml\b` 匹配不到「HTML5」（5 是词字符，html 后无词边界），
// 实测缺口「用 HTML5 做个跳一跳」曾被判成 cpp/console。
const HTML_RE =
  /\b(html5?|css|javascript?|typescript)\b|\b(h5|前端|网页|web\s*app|webapp|web\s*game|小游戏|手机游戏|安卓|apk|webview|canvas|画布|3d|特效|打地鼠)\b/i;
/**
 * 语言名（第一优先级）：「用 C++ 写个带大屏 UI 的程序」必须锁定 cpp17，
 * 「大屏 / 网页 / 好看」只能作为视觉约束注入 Prompt，绝不允许把 C++ 改道 H5。
 */
export const CPP_NAME_RE = /c\+\+|(?<![a-z])cpp(?![a-z])|win\s*32/i;
/** Python 语言名：与 C++ 同级，同样优先于任何视觉词 */
export const PY_NAME_RE = /\bpython\b|\.py\b|pyinstaller/i;
/** 原生倾向词（第二优先级）：没点名语言时，控制台 / 黑框 / console 仍视为原生交付 */
const NATIVE_HINT_RE =
  /控制台|\bconsole\b|黑框|原生|(?<![a-z])exe(?![a-z])|可执行文件|双击运行|桌面程序|桌面应用/i;
/** 明确要求网页/移动端交付的词（第三优先级：只在完全没提 C++/Python 时生效） */
const WEB_HARD_RE =
  /(?<![a-z])h5(?![a-z])|网页|网站|官网|首页|主页|落地页|web\s*app|webapp|前端|小游戏|安卓|apk|webview|打地鼠|大屏|可视化|看板|驾驶舱|指挥中心|dashboard|架构图|流程图|时序图|关系图|依赖图|调用图|原理图|交互式图/i;

/**
 * 否定式形态提及：「不是要网页 / 别做 H5 / 不要大屏 / 别给我控制台」都是在**排除**该形态，
 * 不能当成形态信号。实测缺口：「不是要网页，我要能双击运行的 exe」被 网页 二字带偏成
 * html/dashboard；「别给我控制台程序，我要网页」被 控制台 带偏成 cpp/console。
 * 做法：判定前把这些否定片段抹掉，再跑原有的语言词 > 视觉词分层。
 */
const NEGATED_FORM_RE =
  /(不(?:是|要|做|用|想|需要)|别|无需|不用|不需要)[^，,。；;！？\n]{0,6}(?:网页|网站|web\s*app|webapp|h5|html|前端|大屏|看板|仪表盘|驾驶舱|控制台|console|命令行|黑框|桌面|窗口|exe|可执行)/gi;

export function stripNegatedWebHints(text: string): string {
  return String(text || "").replace(NEGATED_FORM_RE, " ");
}

/** 「改成」是否属于「换语言」：前半句点名了语言才切。属性改写（把首页改成深色）不切。 */
const SWITCH_LANG_HEAD_RE =
  /c\+\+|(?<![a-z])cpp(?![a-z])|python|java|rust|golang|kotlin|swift|c#|csharp|ruby|php|scala|elixir|dart|flutter|html|h5|网页|网站|web\s*app|webapp|前端|exe|语言/i;

/**
 * 否定消解（长尾语义 P0-4）：
 * 把「不是不要网页」「说反了，就要 H5」「不要用 C++，改用 Python」「Don't use C++; use Python instead」
 * 这类反讽 / 自我纠正 / 改换句式还原成真实意图，避免把否定词后面那个词当成主角。
 * 只做可解释的文本层归约，不引入模型调用。
 */
export function resolveNegatedLanguage(text: string): string {
  let t = String(text || "");
  // ① 双重否定 → 肯定：「不是不要网页」= 要网页
  t = t.replace(/不是不要|并非不要|不是不想要|不是不想做|不是不想|不是不能/g, "要");
  // ② 自指纠正：「不要网页这句话我说反了，就要 H5」→ 以「就要 H5」为准
  if (/说反了|讲反了|说错了/.test(t)) {
    const m = /(?:就要|要|改用|换成|改成)\s*(.+)$/.exec(t);
    if (m) t = m[1].trim();
  }
  // ③ 显式改换：「不要用 C++，改用 Python」→ 以改换后的子句为准
  //    但「改成」也用于改属性/写法（「把首页改成深色主题」「把循环改成 while」），
  //    此时前半句才是要交付的目标，整段切掉会把「首页」这类形态信号一起丢掉。
  //    判据：前面点名了语言、或明确否定了旧语言，才算「换语言」。
  const sw = /改用|换成|换为|改成/.exec(t);
  if (sw) {
    const head = t.slice(0, sw.index);
    const switchLang =
      sw[0] !== "改成" || SWITCH_LANG_HEAD_RE.test(head) || /(不要|别|不用|不需要|无需)/.test(head);
    if (switchLang) t = t.slice(sw.index + sw[0].length).trim();
  }
  // ④ 否定当前语言/形态：删除被否定的提及，让真正点名的语言生效
  t = t.replace(
    /(?:不要|别|不用|不需要|不想|无需)\s*(?:用|写|做|要|搞)?\s*(?:c\+\+|cpp|python|java|rust|golang|go|kotlin|swift|c#|csharp|ruby|php|scala|elixir|dart|flutter|html|h5|网页|网站|web\s*app|webapp|前端|exe)/gi,
    " ",
  );
  t = t.replace(
    /\b(?:don'?t|do\s+not|not)\s+(?:use|write|build|make)\s+(?:(?:c\+\+|cpp|python|java|rust|golang|go|kotlin|swift|c#|csharp|ruby|php|scala|elixir|dart|flutter|html|h5)|website|web|exe)/gi,
    " ",
  );
  return t;
}

/**
 * 文本里的显式语言（null = 没点名）。
 * 严格按「语言词 > 视觉词 > 兜底」分层：
 *   ① C++ / Python 语言名（用户亲口点名，最高优先）
 *   ② 原生倾向词（控制台 / 黑框 / console）—— 仅在没点名 Python 时生效
 *   ③ 网页 / H5 / 大屏等视觉词（只有完全没提原生语言时才走 H5 引擎）
 */
export function detectExplicitLanguage(text: string): CodeLanguage | null {
  const t = stripNegatedWebHints(resolveNegatedLanguage(resolveContrast(text).text));
  if (CPP_NAME_RE.test(t)) return "cpp";
  if (PY_NAME_RE.test(t)) return "python";
  if (NATIVE_HINT_RE.test(t)) return "cpp";
  if (WEB_HARD_RE.test(t) || HTML_RE.test(t)) return "html";
  return null;
}

/** 当前产品只交付 C++ / H5 / Python / APK 四类产物。
 *  用户明确点名 Rust / Go / Java 等其它工程语言时，直接给出 UNSUPPORTED_LANGUAGE，
 *  绝不偷偷改写成 C++ 或假装能生成（新领域 Builder 暂未开放）。 */
const UNSUPPORTED_LANG_RULES: Array<{ name: string; re: RegExp }> = [
  { name: "Rust", re: /\brust\b|rustlang/i },
  // Go 必须宽词边界命中（同 Rust `\brust\b` 口径），但排除英文常用词 "go"（"go to page"）：
  // 用 lookahead 限定后随上下文词，覆盖「写个 Go 微服务后端 / 做个 Go 程序 / 用 Go 写爬虫」。
  { name: "Go", re: /\bgolang\b|go\s*语言|\bgo\b(?=\s*(?:语言|写|做|实现|开发|重写|改|项目|程序|服务|后端|微服务|爬虫|工具|脚本|应用|模块))/i },
  { name: "Java", re: /\bjava\b(?!\s*script)/i },
  { name: "Kotlin", re: /\bkotlin\b/i },
  { name: "Swift", re: /\bswift\b/i },
  { name: "C#", re: /\bc#|\bcsharp\b|\.net\b/i },
  { name: "Ruby", re: /\bruby\b/i },
  { name: "PHP", re: /\bphp\b/i },
  { name: "Scala", re: /\bscala\b/i },
  { name: "Elixir", re: /\belixir\b/i },
  { name: "Dart/Flutter", re: /\bdart\b|\bflutter\b/i },
];

/** 返回被点名但当前不支持的语言展示名；null 表示没有命中。 */
export function detectUnsupportedLanguage(text: string): string | null {
  const t = resolveNegatedLanguage(String(text || ""));
  // 先消解否定：'不要用 Rust' 不算点名要求 Rust
  for (const rule of UNSUPPORTED_LANG_RULES) {
    if (rule.re.test(t)) return rule.name;
  }
  return null;
}

/** UI 形态词（含「大屏 UI」这类只有 UI 没有「窗口/界面」的写法） */
export const GUI_RE =
  /(窗口|界面|按钮|gui|可视化|窗体|对话框|桌面程序|桌面应用|大屏|看板|仪表盘|面板|(?<![a-z])ui(?![a-z])|(?<![a-z])exe(?![a-z])|可执行文件|双击运行)/i;
export const NET_RE = /(联网|网络请求|http|https|下载|爬虫|socket|websocket|请求接口|接口调用|api\s*调用)/i;

/** 当前语言：手动锁定技能时尊重用户选择；自动模式按「语言词 > 视觉词 > 兜底」嗅探 */
export function detectRequirementLanguage(text: string, locked?: CodeLanguage): CodeLanguage {
  if (locked) return locked;
  const t = stripNegatedWebHints(resolveNegatedLanguage(text));
  // ① 语言词优先：点名 C++/Python 就锁定该语言，绝不被大屏/网页等视觉词覆盖
  if (CPP_NAME_RE.test(t)) return "cpp";
  if (PY_NAME_RE.test(t)) return "python";
  // ② 原生倾向词：没点名 Python 时，控制台/黑框/console 仍判原生
  if (NATIVE_HINT_RE.test(t)) return "cpp";
  // ③ 视觉词兜底：只有完全没提 C++/Python 才允许走 H5
  if (WEB_HARD_RE.test(t) || HTML_RE.test(t)) return "html";
  return "cpp";
}
