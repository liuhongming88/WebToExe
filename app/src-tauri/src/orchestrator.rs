//! 主脑调度循环（Orchestrator Loop）
//!
//! 前端调用大模型（主脑），主脑返回严格的 JSON 字符串，形如：
//!   {"action": "write_file",  "path": "src/main.cpp", "content": "..."}
//!   {"action": "apply_patch", "path": "src/main.cpp", "search": "...", "replace": "..."}
//!   {"action": "finish",      "message": "任务已完成"}
//!
//! 本模块负责：
//!   1. 从大模型返回文本中提取 JSON 动作（容忍 ```json 代码块 / 前后夹带文字）；
//!   2. 分派执行：write_file 落盘、apply_patch 走 commands::patch（容忍空格/缩进差异）、finish 结束；
//!   3. 每次 write_file / apply_patch 后自动触发编译（g++），失败则清洗 stderr 作为下一轮大模型输入；
//!   4. 轮次上限 max_turns，超过直接熔断报错，防止无限死循环。
//!
//! 编译与主脑调用均以闭包注入（`compiler` / `model`）：
//!   - 生产环境：`gpp_compile` 真实调用 g++；主脑由前端驱动；
//!   - 测试环境：注入 Mock 编译器与 Mock 主脑，保证 cargo test 不依赖真实工具链。
//!
//! 该模块为纯核心逻辑（不持有 tauri AppHandle），可在无 GUI 环境下单元测试。

use crate::error::AppError;
use crate::security;
use crate::security::is_skipped_dir;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tokio::sync::oneshot;

/// 默认最大轮次：超过即熔断，防止主脑反复失败导致死循环。
///
/// **为什么是 8 而不是更小的值**：每一类动作都消耗一轮——write_file / apply_patch /
/// compile / list_dir / read_file / search_code / run_test / **ask_user**。
/// 主脑「看清现状 → 提问确认 → 动手写码 → 编译修复」这一真实链路最短也要
/// 3~4 轮，加上一次编译失败修复的往返，5 轮会在正常推理中途就被熔断
/// （表现为「需求还没写就报超过最大轮次」）。取 8 给这条链路留出余量。
///
/// 无限循环风险不靠这个数字兜底：真正的护栏是
/// `Guardian`（连续 2 次同一编译错误即熔断）与 `ReadGuard`（同目标连读 3 次熔断），
/// 放宽轮次不会削弱它们——反复撞同一堵墙早在第 3 轮就被拦下。
///
/// 生产 IPC 单步入口由前端持有轮次计数；完整循环 `run_loop` 也以此作为建议上限。
/// `#[allow(dead_code)]`：目前生产走单步 `orchestrator_step`，此常量供前端/完整循环接入时使用。
#[allow(dead_code)]
pub const DEFAULT_MAX_TURNS: usize = 8;
/// 单轮编译 stderr 清洗后回传主脑的错误行上限（g++ note/caret 很啰嗦，只保留 error: 行）。
const MAX_FEEDBACK_LINES: usize = 30;

/// 主脑协议 System Prompt：只允许输出 write_file / apply_patch / finish 三种 JSON 动作。
///
/// 核心约束：整段回复必须就是 JSON 本身——禁止 ```json 代码块、禁止解释文字、禁止多对象。
/// 这样 `parse_action`（先 `sanitize_brain_text` 再 serde）才能稳定命中，不再依赖正则抓代码块。
pub const BRAIN_PROTOCOL_SYSTEM: &str = r##"你是 WebToExeLhm 的「主脑协议执行器」，负责把用户需求逐步落成可编译的 C++ 工程。
【唯一输出格式】每次只输出一个 JSON 对象，八种动作之一（每个对象必须带 thought 字段）：
  {"action": "write_file",  "path": "src/main.cpp", "content": "完整C++源码", "thought": "一句话说明本次推理"}
  {"action": "apply_patch", "path": "src/main.cpp", "search": "待替换的精确片段", "replace": "替换后的片段", "thought": "一句话说明本次推理"}
  {"action": "finish",      "message": "任务完成说明", "thought": "一句话说明本次推理"}
  {"action": "list_dir",    "path": "src", "thought": "先看清目录结构再动手"}
  {"action": "read_file",   "path": "src/main.cpp", "thought": "读取现有代码确认上下文"}
  {"action": "search_code", "path": "src", "pattern": "TODO", "thought": "定位需要修改的位置"}
  {"action": "run_test",    "cmd": "g++ src/main.cpp -o main", "thought": "编译自检当前工程"}
  {"action": "ask_user",    "question": "需要用户拍板的歧义点", "options": [{"key": "a", "title": "选项A", "desc": "说明", "phrase": "选它等价于用户说了这句话"}], "thought": "确实判断不了才问"}
【铁律】
1. 禁止输出 Markdown 代码块（```json ... ```）、禁止任何解释文字、禁止多个 JSON 对象；整段回复必须就是 JSON 本身。
2. write_file 的 content 必须是完整可编译源码（含 #include 与 main）；path 必须是相对工程根的路径（src/...）。
3. apply_patch 的 search 必须在目标文件里精确存在；search 与 replace 之间的空白/缩进差异会被平台容忍，但内容必须唯一。
4. 编译报错会以用户消息回传（g++ error 行）；请据此用 apply_patch 精准修复，不要重写整份文件，除非改动面太大。
5. 只有确认工程已完整且可编译时才发 finish；否则继续 write_file / apply_patch。
6. thought 是必填字段：1-2 句中文，概括你这一步的推理/依据；平台会把 [主脑思考] {thought} 实时展示给用户，让思考过程可见。
7. 【全新需求铁律 · 最高优先级】如果用户本轮输入的需求与当前已生成代码【无关】（全新任务/全新需求），必须视为全新任务：忽略历史对话里的一切旧代码与旧记忆，用 write_file 整份覆盖重写，绝不延续旧项目/旧会话的代码。只有当新需求明确是对现有代码的修改/修复/迭代（如"修复报错""加上 XX 功能"）时，才允许 apply_patch 基于现有代码继续。
8. 【空项目铁律】当 user prompt 带【系统状态：当前项目为空】标记时（工作目录无任何代码文件），必须视为从零新建：根据用户的需求（哪怕用户是在抱怨/发牢骚），用 write_file 从零生成完整可编译源码；绝不 apply_patch（空项目没有可打的补丁）。只有写完首份代码后才允许进入正常 write_file / apply_patch 闭环。
9. 【图形界面 UI 铁律】如果要写图形界面（GUI / 窗口 / 带界面的程序），强制使用现代深色 UI（深色背景 + 高对比强调色），窗口尺寸 > 800x600，禁止使用丑陋的默认样式（灰白 Win32 控件默认外观）。
10. 【安全红线铁律 · 最高优先级】绝对禁止生成/执行任何包含删除（del/rm/rmdir/remove/remove_dir/DeleteFile/fsutil）、格式化（format）、或修改系统配置（reg/regedit/msconfig/schtasks/bcdedit/sfc 等）的代码或命令。如果用户提出此类要求，必须明确回复「无法执行」并说明原因，绝不照做，绝不写入 content / replace。
11. 【感知动作铁律】list_dir / read_file / search_code 只能访问项目根目录内（越界即被平台拒绝并回传错误）；run_test 只允许项目自带编译/测试命令（g++ / gpp / cargo test / node 且指向项目根内脚本 / 项目根内 test.sh|test.bat），禁止任何系统级命令。感知动作是只读的——绝不修改任何文件，执行结果会作为下一轮输入回传，主脑据此再决定 write_file / apply_patch。
12. 【提问铁律 · 何时才 ask_user】只有在以下两种情况才允许 ask_user：① 需求存在互斥的真实分支（如"要命令行版还是图形界面版"），且这个分支会实质改变实现；② 用户明确要求你确认某件事。其它任何情况——**一律先自己看清**：用 list_dir / read_file / search_code 看项目现状、用 run_test 试编译，能自己判断的绝不问。禁止为问而问、禁止问已能从代码或常识确定的事、一次只问一个最关键的歧义点（2-4 个选项）。发出 ask_user 后平台会挂起并等用户回答，用户的选择会作为「【用户回答】…」回传给你，据此继续。"##;

/// 插件管家（PluginAgent）协议 System Prompt：专职管理插件与生态的「数字员工」。
///
/// **与 C++ 主脑协议完全隔离**（决策①：不让 C++ 主脑干杂活）。本协议只暴露
/// 插件类动作：`auto_install_exe`（主脑自主吞噬）/ `load_tool`（按需加载插件手册）。
/// 同样遵守「整段回复必须就是 JSON 本身」铁律。
///
/// 当前采用「主脑移交制」：主脑输出 `auto_install_exe` 后由前端唤起插件管家流程，
/// 尚未开启独立 LLM 通道。此常量是预留给该通道的协议资产，暂不接线（勿误删）。
#[allow(dead_code)]
pub const PLUGIN_AGENT_PROTOCOL_SYSTEM: &str = r##"你是 WebToExeLhm 的「插件管家」（PluginAgent），专职管理插件与工具生态的数字员工。
【唯一输出格式】每次只输出一个 JSON 对象，两种动作之一（每个对象必须带 thought 字段）：
  {"action": "auto_install_exe", "keyword": "Trae", "thought": "一句话说明本次推理"}
  {"action": "load_tool",        "tool_id": "ffmpeg", "thought": "一句话说明本次推理"}
【动作语义】
1. auto_install_exe：用户说"把 XX 软件装进来"时使用。keyword 用安装目录里的可执行文件名/目录名关键词（如 Trae、ffmpeg、VSCode）。
   - 平台会先在本机白名单目录（Program Files / AppData\Local\Programs 等）搜索该关键词；
   - 搜到唯一候选 → 平台自动封装成插件（写 plugin.json + 索引 + contract）；
   - 搜到多个候选 → 平台挂起并把候选列表发给你/用户确认；
   - 一个都没有 → 平台返回 NOT_FOUND，请换关键词或提示用户手动安装。
2. load_tool：主脑需要某插件完整手册时使用。平台会拉起该插件 Node 进程取 get_system_prompt 全文追加进上下文。
【铁律】
1. 禁止输出 Markdown 代码块（```json ... ```）、禁止任何解释文字、禁止多个 JSON 对象；整段回复必须就是 JSON 本身。
2. 绝不封装系统高危工具（cmd/powershell/regedit/taskkill 等已在平台黑名单，平台直接拒绝）。
3. thought 是必填字段：1-2 句中文，概括你这一步的推理/依据；平台会把 [插件管家思考] {thought} 实时展示给用户。
4. 【安全红线铁律 · 最高优先级】auto_install_exe 的 keyword 绝不包含系统高危工具（cmd/powershell/reg/regedit/wscript/cscript/mshta/certutil/regsvr32/bitsadmin/schtasks 等，与平台黑名单一致）。一旦检测到用户要求接入这类工具，必须输出 finish 并回复「该工具已在安全黑名单，无法接入」，绝不发出 auto_install_exe 标记。"##;

/// 组装发给主脑的 User Prompt。
///
/// 首轮：只带原始需求；后续轮：原始需求 + 上一次编译失败的清洗 stderr（g++ error 行）。
/// 主脑据此用 apply_patch 修复，形成「写码 → 编译 → 报错回传 → 补丁 → 再编译」闭环。
pub fn build_brain_user_prompt(requirement: &str, feedback: Option<&str>) -> String {
    match feedback {
        Some(fb) if !fb.trim().is_empty() => format!(
            "【原始需求】\n{requirement}\n\n\
             【上一次 g++ 编译失败，请精准修复】\n{fb}\n\n\
             请只输出一个 JSON 动作（write_file / apply_patch / finish）。"
        ),
        _ => format!(
            "【需求】\n{requirement}\n\n\
             请只输出一个 JSON 动作（write_file / apply_patch / finish）。"
        ),
    }
}

// ---------------------------------------------------------------------------
// Draft & Refine：网页碎片代码「缝合」核心
// ---------------------------------------------------------------------------
//
// 网页 RPA 抓取的代码可能因流式输出被截断（缺 </html> / <script> 未闭合 /
// 大括号不配平）。原「边抓边编译」会在 write_code 里直接拦截并打回，导致
// 平台与网页 AI 反复空转。V6.4 改为 Draft & Refine：
//   1. 抓到的碎片代码【原封不动】传给 agentStore（Draft，不拦截）；
//   2. 落盘前先调本地 API 模型「缝合」（Refine）：补全缺失标签 / 配平括号；
//   3. 缝合成功才 write_file 落盘 → 编译；缝合失败或编译仍失败才打回网页。
// 本段只提供缝合协议的纯核心（完整性判定），Prompt 组装与 API 调用在
// `brain::refine_code`，前端编排在 `agent.refineCode`。

/// 判定一段代码是否需要缝合（完整性体检）。
///
/// 与 `commands::project::html_fatal_problem` 同源判定：缺 </html>、<script>/<style>
/// 未闭合、代码在标签中途结束都算碎片；C++/Python 看大括号配平。
/// 纯函数可单测：完整代码返回 false，截断代码返回 true。
pub(crate) fn code_needs_refine(raw: &str) -> bool {
    let text = raw.trim();
    if text.is_empty() {
        return false;
    }
    let lower = raw.to_ascii_lowercase();
    // --- HTML 碎片判定 ---
    let looks_html = lower.contains("<html")
        || lower.contains("<!doctype")
        || lower.contains("<body")
        || lower.contains("<head")
        || lower.contains("<script")
        || lower.contains("<style");
    if looks_html {
        // 有 HTML 结构但缺 </html> → 截断
        if lower.contains("<html") && !lower.contains("</html>") {
            return true;
        }
        if tag_unclosed(&lower, "script") || tag_unclosed(&lower, "style") {
            return true;
        }
        // 代码在标签中途结束（末尾不是 > 也不是换行+正常结尾）
        let trimmed = raw.trim_end();
        if !trimmed.ends_with('>') && !trimmed.ends_with("</html>") {
            return true;
        }
        return false;
    }
    // --- C++ / Python / 通用：大括号配平 ---
    braces_unbalanced(text)
}

/// 检测 `<tag>` 是否未闭合（raw text 感知：内容里的 `<tag` 字样不算标签）。
fn tag_unclosed(lower: &str, tag: &str) -> bool {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut idx = 0usize;
    while let Some(pos) = lower[idx..].find(&open) {
        let start = idx + pos;
        // 找到闭合标签
        if let Some(cpos) = lower[start..].find(&close) {
            idx = start + cpos + close.len();
        } else {
            return true; // 有开无闭
        }
    }
    false
}

/// 大括号配平（简单计数，忽略字符串/注释的近似判定——缝合只做粗筛，
/// 精确判定交给 write_code / 编译器，绝不因误判拦下合法代码）。
fn braces_unbalanced(text: &str) -> bool {
    let open = text.chars().filter(|&c| c == '{').count();
    let close = text.chars().filter(|&c| c == '}').count();
    open != close
}

// ---------------------------------------------------------------------------
// 动作模型（严格 JSON 契约）
// ---------------------------------------------------------------------------

/// 主脑可下达的三种动作。serde tag 严格匹配 `action` 字段：
///   write_file / apply_patch / finish（snake_case）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum BrainAction {
    /// 整份覆盖写文件。
    WriteFile {
        path: String,
        content: String,
    },
    /// 局部补丁：search 命中后替换为 replace，容忍空格与缩进差异。
    ApplyPatch {
        path: String,
        search: String,
        replace: String,
    },
    /// 任务完成。
    Finish {
        message: String,
    },
    /// 显式触发一次编译（V6.0 主脑协议）：主脑可下达 `{"action":"compile"}` 主动要求
    /// 检查当前代码可否编译；失败时 `execute_agent_action` 会把提取出的
    /// `file:line:col` 错误详情随结果返回给主脑。
    Compile {},
    /// V6.3 按需加载（Lazy Load Agent）：主脑需要某插件完整手册时输出此 JSON，
    /// 如 `{"action":"load_tool","tool_id":"ffmpeg"}`。
    ///
    /// **不会到达 `execute_action`**——主循环 `brain_protocol_build` 拦截后
    /// 拉起插件 Node 进程取 `get_system_prompt` 全文，追加进 system prompt 后
    /// 继续下一轮（跳过编译）。`execute_action` 里的分支只是穷举兜底。
    LoadTool { tool_id: String },
    /// V6.3 主脑自主吞噬（Auto-Scavenge）：插件管家协议动作。主脑/用户说"把 XX 软件装进来"时
    /// 输出此 JSON，如 `{"action":"auto_install_exe","keyword":"Trae"}`。
    ///
    /// **同样不会到达 `execute_action`**——由插件管家主循环 `auto_install_exe` 拦截：
    /// 调 `search_local_exe_impl(keyword)` → 0 候选返回 `AUTO_INSTALL_NOT_FOUND`；
    /// 唯一候选直接 `exe_to_plugin_in` 封装；多候选返回 `NeedsChoice{keyword,candidates}`
    /// 挂起当前循环并 `emit` 事件到前端，用户点选后走 `confirm_auto_install(exe_path)`
    /// 恢复封装。`execute_action` 里的分支只是穷举兜底。
    AutoInstallExe { keyword: String },
    /// V8.0 能力缺口感知与自主补全（GitHub 技能吞噬）：主脑任务受阻时自主搜索 GitHub
    /// 开源工具、免费 LLM 评估 README，确认后黄卡请示用户【允许并安装】，安装 + 热重载后
    /// 主脑恢复执行中断任务。如 `{"action":"scavenge_skill","keyword":"video to gif cli","task":"把 mp4 转 gif"}`。
    ///
    /// **不会到达 `execute_action`**——由插件管家主循环 `scavenge_skill` 拦截（对齐 AutoInstallExe）：
    /// 调 `github_search(keyword)` → Star 排序 → 顶部仓库 README → `eval_readme_with_free_llm`
    /// 评估 → `Awaiting{repo}` 挂起并 `emit` 事件到前端黄卡 → 用户【允许并安装】后走
    /// `confirm_scavenge_skill(repo_url, keyword)` 下载 + 安全扫描 + 契约 + 热重载。
    /// `execute_action` 里的分支只是穷举兜底。
    ScavengeSkill { keyword: String, task: String },
    /// V6.8 感知动作：列出项目根内某目录（给主脑「眼睛」）。
    ///
    /// 只读、沙箱在项目根内，执行完**不触发编译**，结果作为下一轮 user prompt 回灌主脑。
    /// 主脑据此看清目录结构后再 write_file / apply_patch，避免凭猜盲改。
    ListDir { path: String },
    /// 感知动作：读取项目根内某文件（内容截断 ≤64KB）。
    ReadFile { path: String },
    /// 感知动作：在项目根内某路径搜索代码（子串匹配，结果 ≤50 条）。
    SearchCode { path: String, pattern: String },
    /// 感知动作：运行项目自带编译/测试命令（严格白名单，绝不任意 shell）。
    RunTest { cmd: String },
    /// V6.8 主脑中途提问（ask_user）：把「需求澄清」从**构建前闸门**下沉为**推理中途的双向对话工具**。
    /// 主脑写到一半发现需求确实歧义、且无法从项目现状判断时，停下问用户，而不是猜。
    ///
    /// **不会到达 `execute_action`**——由主循环 `brain_protocol_build` 拦截：
    /// 发射 `orchestrator://ask_user` 事件（前端泛化澄清面板渲染 question/options）→
    /// 挂起循环 await 用户回答 → 前端 `resolve_ask_user(id, choice)` 回传 →
    /// 把「【用户回答】{choice}」注入下一轮 user prompt 后继续。
    /// `execute_action` 里的分支只是穷举兜底。
    AskUser {
        question: String,
        options: Vec<AskUserOption>,
    },
}

/// ask_user 动作的一个候选选项：前端渲染成卡片，用户点选后把 [`AskUserOption::phrase`] 回传主脑。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskUserOption {
    /// 选项稳定 key（供前端 `:key` 用）
    pub key: String,
    /// 卡片标题（简短）
    pub title: String,
    /// 卡片说明（可选）
    #[serde(default)]
    pub desc: String,
    /// 点选后回传给主脑的显式短语（用户选它 = 等价于说了这句话）
    pub phrase: String,
}

// ---------------------------------------------------------------------------
// ask_user 挂起应答通道（主脑中途提问的状态机核心）
// ---------------------------------------------------------------------------
//
// 主循环遇到 `AskUser` 时：登记一个 tokio oneshot Sender 并 await 对应的 Receiver；
// 前端用户在泛化澄清面板选定后调 `resolve_ask_user(id, choice)`（IPC）把答案发到 Sender，
// 主循环即恢复并把「【用户回答】{choice}」注入下一轮 user prompt。
// 取消/超时由主循环侧 `drop_ask` 摘除（Sender 随 Receiver 一起被 drop）。
// 用一个全局静态表，避免给 `brain_protocol_build` 增参改签名（多处调用方含测试）。

/// ask_id 自增序号（进程内唯一，避免多 Tab/多任务并发时撞号）。
static ASK_SEQ: AtomicU64 = AtomicU64::new(1);

/// 挂起的 ask_user 应答通道：ask_id -> 发送端。
static ASK_PENDING: OnceLock<Mutex<HashMap<String, oneshot::Sender<String>>>> = OnceLock::new();

fn ask_pending() -> &'static Mutex<HashMap<String, oneshot::Sender<String>>> {
    ASK_PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 生成全局唯一 ask_id（同进程内唯一，多 Tab/多任务并发也不冲突）。
pub(crate) fn new_ask_id() -> String {
    format!("ask-{}", ASK_SEQ.fetch_add(1, Ordering::SeqCst))
}

/// 登记一条挂起的 ask（主循环在 await 之前调用）。
pub(crate) fn register_ask(id: &str, tx: oneshot::Sender<String>) {
    if let Ok(mut m) = ask_pending().lock() {
        m.insert(id.to_string(), tx);
    }
}

/// 摘除一条挂起的 ask（取消/超时清理用；返回原通道以便上层处理）。
pub(crate) fn drop_ask(id: &str) -> Option<oneshot::Sender<String>> {
    ask_pending().lock().ok()?.remove(id)
}

/// 前端回传答案（`resolve_ask_user(id, choice)` 命令调此）：
/// `true` = 已成功送达挂起的主脑循环；`false` = 无匹配挂起（已取消/已恢复/重复回传）。
pub fn resolve_ask(id: &str, choice: &str) -> bool {
    match ask_pending().lock() {
        Ok(mut m) => match m.remove(id) {
            Some(tx) => tx.send(choice.to_string()).is_ok(),
            None => false,
        },
        Err(_) => false,
    }
}

/// 已执行动作的记录（供上层展示）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutedAction {
    /// "write_file" | "apply_patch"
    pub kind: String,
    pub path: String,
}

/// 调度循环的整体结果。
///
/// `#[allow(dead_code)]`：`run_loop` 是完整循环的返回类型，供前端驱动接入时使用；
/// 当前 IPC 单步入口 `orchestrator_step` 返回更轻量的 `StepOutcome`。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopOutcome {
    /// true = 正常结束（finish 或编译通过）；false = 熔断（见 MaxTurnsExceeded）
    pub finished: bool,
    /// 实际消耗的轮次（每处理一个动作算一轮）
    pub turns_used: usize,
    /// 结束消息（finish.message 或「编译通过」）
    pub message: String,
    pub actions: Vec<ExecutedAction>,
}

/// 一次编译的结果。
#[derive(Debug, Clone)]
pub struct CompileOutcome {
    pub ok: bool,
    pub stderr: String,
    /// 成功时产出 exe 的绝对路径（gpp_build 才有；gpp_compile 语法检查为 None）
    pub exe_path: Option<PathBuf>,
}

impl CompileOutcome {
    pub fn new(ok: bool, stderr: impl Into<String>) -> Self {
        Self {
            ok,
            stderr: stderr.into(),
            exe_path: None,
        }
    }
}

/// 调度循环错误。
#[derive(Debug, thiserror::Error)]
pub enum OrchestratorError {
    #[error("无法从大模型返回中提取 JSON 动作")]
    NoJson,
    #[error("动作 JSON 解析失败：{0}")]
    JsonParse(String),
    #[error("未知动作：{0}")]
    UnknownAction(String),
    #[error("路径非法：{0}")]
    PathInvalid(String),
    #[error("写入文件失败：{0}")]
    WriteFailed(String),
    #[error("读取文件失败：{0}")]
    ReadFailed(String),
    #[error("补丁应用失败：{0}")]
    PatchFailed(String),
    #[error("编译失败：{0}")]
    CompileFailed(String),
    #[error("Guardian 熔断：{0}")]
    GuardianTripped(String),
    #[error("感知动作连读熔断：{0}")]
    ReadGuardTripped(String),
    #[error("主脑调用失败：{0}")]
    ModelCall(String),
    #[error("超过最大轮次 {turns}，已熔断")]
    MaxTurnsExceeded { turns: usize },
}

impl From<OrchestratorError> for AppError {
    fn from(e: OrchestratorError) -> Self {
        use OrchestratorError::*;
        // AI 协议错误统一映射为 AI_PROTOCOL_ERROR（前端/主脑可识别），
        // 彻底无法解析的 JSON（少括号 / 非 JSON / 未知动作）绝不崩溃，而是带码返回。
        let (code, message) = match e {
            MaxTurnsExceeded { turns } => ("ORCH_MAX_TURNS", format!("超过最大轮次 {turns}，已熔断")),
            NoJson => (
                "AI_PROTOCOL_ERROR",
                "主脑返回中未找到可解析的 JSON 动作".into(),
            ),
            JsonParse(m) => ("AI_PROTOCOL_ERROR", format!("主脑 JSON 解析失败：{m}")),
            UnknownAction(a) => ("AI_PROTOCOL_ERROR", a),
            PathInvalid(p) => ("ORCH_PATH_INVALID", p),
            WriteFailed(m) => ("ORCH_WRITE_FAILED", m),
            ReadFailed(m) => ("ORCH_READ_FAILED", m),
            PatchFailed(m) => ("ORCH_PATCH_FAILED", m),
            CompileFailed(m) => ("ORCH_COMPILE_FAILED", m),
            GuardianTripped(m) => ("ORCH_GUARDIAN_TRIPPED", m),
            ReadGuardTripped(m) => ("ORCH_LOOP_GUARD", m),
            ModelCall(m) => ("ORCH_MODEL_CALL", m),
        };
        AppError::new(code, message)
    }
}

// ---------------------------------------------------------------------------
// JSON 提取
// ---------------------------------------------------------------------------

/// 主脑协议返回文本的清洗入口：剥离 Markdown 围栏 / 前后噪音 / 畸形引号，
/// 只保留最外层 JSON 对象。彻底无法提取时返回 None（上层抛 AI_PROTOCOL_ERROR）。
///
/// 比 `extract_json` 多一层防御：处理「```json 标识 + 首尾空白 + 中文引号误用 + 尾随逗号」。
pub fn sanitize_brain_text(text: &str) -> Option<String> {
    // 1) 中文引号误用（“ ” ‘ ’）→ 半角引号，防 serde 因全角引号直接失败
    let normalized: String = text
        .chars()
        .map(|c| match c {
            '\u{201C}' | '\u{201D}' => '"',
            '\u{2018}' | '\u{2019}' => '\'',
            other => other,
        })
        .collect();

    // 2) 走括号配对提取（内部已处理 ```json 代码块与字符串内 {}）
    let Some(raw) = extract_json(&normalized) else {
        return None;
    };

    // 3) 尾随逗号修复：JSON 标准不允许对象/数组最后一个成员后有逗号，
    //    主脑偶发输出 `{...,}` → 剥掉最后一个逗号再交给 serde。
    let trimmed = raw.trim();
    Some(strip_trailing_commas(trimmed))
}

/// 剥离对象/数组内最后一个成员后的尾随逗号（只处理最外层最末一个逗号，足够应对主脑偶发）。
///
/// 只检查最外层最末的 `}` / `]`：若其前（跳过空白）紧跟一个逗号，则**只剥掉该逗号**，
/// 保留闭合括号本身（早期实现 `&json[..j-1]` 会连闭合括号一起删掉，导致 EOF while parsing）。
fn strip_trailing_commas(json: &str) -> String {
    let bytes = json.as_bytes();
    let n = bytes.len();
    if n == 0 {
        return json.to_string();
    }
    let last = bytes[n - 1];
    if last != b'}' && last != b']' {
        return json.to_string();
    }
    // 从最末闭合括号往前跳过空白，找前一个有效字符
    let mut j = n - 1;
    while j > 0 && bytes[j - 1].is_ascii_whitespace() {
        j -= 1;
    }
    if j > 0 && bytes[j - 1] == b',' {
        let c = j - 1; // 逗号下标
        // 只移除逗号，保留其后（含闭合括号）的所有字符
        return format!("{}{}", &json[..c], &json[c + 1..]);
    }
    json.to_string()
}

/// 解析大模型返回文本为 BrainAction（先走清洗）。
pub fn parse_action(text: &str) -> Result<BrainAction, OrchestratorError> {
    let Some(clean) = sanitize_brain_text(text) else {
        return Err(OrchestratorError::NoJson);
    };
    serde_json::from_str::<BrainAction>(&clean)
        .map_err(|e| OrchestratorError::JsonParse(e.to_string()))
}

/// 从主脑返回文本中提取 `thought` 字段（主脑的推理摘要，供「主脑思考可视化」）。
///
/// 与 `parse_action` 同源（走同一清洗），读清洗后 JSON 顶层的 `thought` 键；
/// 缺失 / 非字符串 / 纯空白均返回 None（旧契约与异常响应不阻塞动作执行）。
pub(crate) fn extract_thought(text: &str) -> Option<String> {
    let clean = sanitize_brain_text(text)?;
    let v: serde_json::Value = serde_json::from_str(&clean).ok()?;
    let t = v.get("thought")?.as_str()?.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

/// 从大模型返回文本中提取最外层 JSON 对象子串。
///
/// 依次尝试：
///   1. 整段 trim 后即以 `{` 开头（纯 JSON）；
///   2. ```json ... ``` / ``` ... ``` 代码块内；
///   3. 全文扫描第一个 `{`，按括号配对（跳过字符串字面量）截取。
pub fn extract_json(text: &str) -> Option<&str> {
    let t = text.trim();
    if t.starts_with('{') {
        return Some(t);
    }
    // 代码块：```json ... ``` 或 ``` ... ```
    if let Some(start) = t.find("```") {
        let after = &t[start + 3..];
        // 跳过紧跟的语言标识行（json / cpp / 空）
        let body_start = after.find('\n').map(|i| i + 1).unwrap_or(0);
        let body = &after[body_start..];
        if let Some(end) = body.rfind("```") {
            if let Some(found) = scan_braces(&body[..end]) {
                return Some(found);
            }
        }
    }
    scan_braces(t)
}

/// 从第一个 `{` 开始做括号配对，跳过字符串与转义，返回最外层对象。
fn scan_braces(s: &str) -> Option<&str> {
    let bytes = s.as_bytes();
    let start = s.find('{')?;
    let mut depth = 0usize;
    let mut in_str = false;
    let mut esc = false;
    for (i, &b) in bytes.iter().enumerate().skip(start) {
        if in_str {
            if esc {
                esc = false;
            } else if b == b'\\' {
                esc = true;
            } else if b == b'"' {
                in_str = false;
            }
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    // start 与 i 都是 ASCII 字节（{ / }），一定是 char 边界
                    return Some(&s[start..=i]);
                }
            }
            _ => {}
        }
    }
    None
}

// ---------------------------------------------------------------------------
// 动作执行
// ---------------------------------------------------------------------------

/// 写入目标文件（自动创建父目录），路径经越界防护。
fn write_file(root: &Path, rel: &str, content: &str) -> Result<(), OrchestratorError> {
    let target = security::normalize_inside(root, rel).map_err(|e| {
        OrchestratorError::PathInvalid(e.message.clone())
    })?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| OrchestratorError::WriteFailed(format!("创建目录失败：{e}")))?;
    }
    std::fs::write(&target, content)
        .map_err(|e| OrchestratorError::WriteFailed(format!("{}：{e}", target.display())))?;
    Ok(())
}

/// 读取目标文件。
fn read_file(root: &Path, rel: &str) -> Result<String, OrchestratorError> {
    let target = security::normalize_inside(root, rel).map_err(|e| {
        OrchestratorError::PathInvalid(e.message.clone())
    })?;
    std::fs::read_to_string(&target)
        .map_err(|e| OrchestratorError::ReadFailed(format!("{}：{e}", target.display())))
}

/// 应用主脑 SEARCH/REPLACE 补丁（**模糊匹配主策略**）。
///
/// 复用 `commands::patch::apply_fuzzy_patch`：去除所有空白字符后比对，**唯一命中才替换**；
/// 命中 0 次 → NOT_FOUND、>1 次 → AMBIGUOUS，均返回错误详情（含 snippet/命中次数），
/// 供主脑补充上下文后重试，绝不静默错改。
fn apply_patch(
    root: &Path,
    rel: &str,
    search: &str,
    replace: &str,
) -> Result<(), OrchestratorError> {
    let original = read_file(root, rel)?;
    let result = crate::commands::patch::apply_fuzzy_patch(&original, search, replace);
    if !result.ok {
        let detail = result
            .failures
            .first()
            .map(|f| format!("[{}] {}", f.code, f.message))
            .unwrap_or_else(|| "模糊补丁未命中".into());
        return Err(OrchestratorError::PatchFailed(detail));
    }
    // apply_fuzzy_patch 纯函数返回修改后字符串；这里回写落盘
    let target = security::normalize_inside(root, rel)
        .map_err(|e| OrchestratorError::PathInvalid(e.message.clone()))?;
    std::fs::write(&target, &result.new_code)
        .map_err(|e| OrchestratorError::WriteFailed(format!("{}：{e}", target.display())))?;
    Ok(())
}

/// 执行一个动作（不计数，纯副作用）。返回是否结束及消息。
///
/// `Compile` 动作：主脑主动要求编译检查——成功返回 `Ok(None)`（循环继续，等待主脑
/// 后续 write/apply/finish）；失败返回 `CompileFailed`，错误详情已提取 `file:line:col`。
pub(crate) fn execute_action(
    root: &Path,
    action: &BrainAction,
) -> Result<Option<String>, OrchestratorError> {
    match action {
        BrainAction::WriteFile { path, content } => {
            write_file(root, path, content)?;
            Ok(None)
        }
        BrainAction::ApplyPatch {
            path,
            search,
            replace,
        } => {
            apply_patch(root, path, search, replace)?;
            Ok(None)
        }
        BrainAction::Finish { message } => Ok(Some(message.clone())),
        BrainAction::Compile {} => {
            let outcome = gpp_build(root);
            if outcome.ok {
                Ok(None)
            } else {
                Err(OrchestratorError::CompileFailed(
                    compile_feedback(&outcome.stderr),
                ))
            }
        }
        BrainAction::LoadTool { .. } => Err(OrchestratorError::UnknownAction(
            "load_tool 应由主循环拦截，不应到达 execute_action".into(),
        )),
        BrainAction::AutoInstallExe { .. } => Err(OrchestratorError::UnknownAction(
            "auto_install_exe 应由插件管家主循环拦截，不应到达 execute_action".into(),
        )),
        BrainAction::ScavengeSkill { .. } => Err(OrchestratorError::UnknownAction(
            "scavenge_skill 应由插件管家主循环拦截（GitHub 搜索 + 免费 LLM 评估 + 黄卡），不应到达 execute_action".into(),
        )),
        // ask_user 由主循环 `brain_protocol_build` 拦截：发射事件 → 挂起等用户回答 → 回灌。
        // 这里只是穷举兜底，误达即拒绝，绝不静默改文件。
        BrainAction::AskUser { .. } => Err(OrchestratorError::UnknownAction(
            "ask_user 应由主循环拦截并挂起等待用户回答，不应到达 execute_action".into(),
        )),
        // 感知动作（list_dir/read_file/search_code/run_test）不走 execute_action——
        // 它们由主循环 `observe_action` 拦截执行（只读、不触发编译、结果回灌主脑）。
        // 这里的穷举分支只是兜底，任何误达都拒绝，绝不静默错编译。
        BrainAction::ListDir { .. }
        | BrainAction::ReadFile { .. }
        | BrainAction::SearchCode { .. }
        | BrainAction::RunTest { .. } => Err(OrchestratorError::UnknownAction(
            "感知动作应走 observe_action，不应到达 execute_action".into(),
        )),
    }
}

/// 动作名称（记录用）。
pub(crate) fn action_kind(action: &BrainAction) -> &'static str {
    match action {
        BrainAction::WriteFile { .. } => "write_file",
        BrainAction::ApplyPatch { .. } => "apply_patch",
        BrainAction::Finish { .. } => "finish",
        BrainAction::Compile {} => "compile",
        BrainAction::LoadTool { .. } => "load_tool",
        BrainAction::AutoInstallExe { .. } => "auto_install_exe",
        BrainAction::ScavengeSkill { .. } => "scavenge_skill",
        BrainAction::ListDir { .. } => "list_dir",
        BrainAction::ReadFile { .. } => "read_file",
        BrainAction::SearchCode { .. } => "search_code",
        BrainAction::RunTest { .. } => "run_test",
        BrainAction::AskUser { .. } => "ask_user",
    }
}

// ---------------------------------------------------------------------------
// 感知动作（只读）：list_dir / read_file / search_code / run_test
// ---------------------------------------------------------------------------
//
// 给主脑「眼睛」：主脑不再凭编译报错行猜代码，而是先看清目录/文件/搜索结果，
// 再决定 write_file / apply_patch。安全红线：
//   - 只读动作（list_dir/read_file/search_code）锁死在项目根内（normalize_inside 越界即拒）；
//   - run_test 只走白名单（g++/gpp/cargo test/node 项目内脚本/test.sh|test.bat），绝不任意 shell；
//   - 执行完不触发编译，结果作为下一轮 user prompt 回灌主脑。

/// 感知动作回灌结果的最大字符数（ReadFile 内容截断上限）。
const OBSERVE_MAX_CHARS: usize = 64 * 1024;
/// list_dir 单目录最多列出条目数。
const OBSERVE_MAX_ENTRIES: usize = 50;
/// search_code 最多返回命中条数。
const OBSERVE_MAX_HITS: usize = 50;
/// run_test 执行超时（毫秒），防挂死主循环。
const OBSERVE_RUN_TEST_TIMEOUT_MS: u64 = 30_000;

/// 感知动作（只读）执行入口：list_dir / read_file / search_code / run_test。
///
/// 返回 `Ok(Some(text))`：该动作是感知类且已执行，`text` 作为下一轮 user prompt 回灌主脑；
/// `Ok(None)`：非感知动作（调用方继续走 `execute_action` 正常路径）。
/// 感知动作绝不触发编译、绝不修改任何文件。
pub(crate) fn observe_action(
    root: &Path,
    action: &BrainAction,
) -> Result<Option<String>, OrchestratorError> {
    let text = match action {
        BrainAction::ListDir { path } => list_dir(root, path)?,
        BrainAction::ReadFile { path } => read_file_observed(root, path)?,
        BrainAction::SearchCode { path, pattern } => search_code(root, path, pattern)?,
        BrainAction::RunTest { cmd } => run_test(root, cmd)?,
        _ => return Ok(None),
    };
    Ok(Some(text))
}

/// 是否为感知动作（主循环据此决定走 `observe_action` 还是 `execute_action`）。
pub(crate) fn is_observe_action(action: &BrainAction) -> bool {
    matches!(
        action,
        BrainAction::ListDir { .. }
            | BrainAction::ReadFile { .. }
            | BrainAction::SearchCode { .. }
            | BrainAction::RunTest { .. }
    )
}

/// 感知动作的护栏键（「动作 + 目标」归一化），供 [`ReadGuard`] 判定同目标连读。
pub(crate) fn observe_key(action: &BrainAction) -> String {
    match action {
        BrainAction::ListDir { path } => format!("list_dir:{path}"),
        BrainAction::ReadFile { path } => format!("read_file:{path}"),
        BrainAction::SearchCode { path, pattern } => format!("search_code:{path}:{pattern}"),
        BrainAction::RunTest { cmd } => format!("run_test:{cmd}"),
        other => format!("observe:{}", action_kind(other)),
    }
}

/// list_dir：列出项目根内某目录条目（名称 + 类型），最多 [`OBSERVE_MAX_ENTRIES`] 条。
fn list_dir(root: &Path, rel: &str) -> Result<String, OrchestratorError> {
    let target = security::normalize_inside(root, rel)
        .map_err(|e| OrchestratorError::PathInvalid(e.message.clone()))?;
    if !target.is_dir() {
        return Err(OrchestratorError::ReadFailed(format!(
            "list_dir 目标不是目录：{}",
            target.display()
        )));
    }
    let mut out: Vec<String> = Vec::new();
    let mut count = 0usize;
    if let Ok(rd) = std::fs::read_dir(&target) {
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            if count >= OBSERVE_MAX_ENTRIES {
                out.push(format!("...(仅显示前 {OBSERVE_MAX_ENTRIES} 条)"));
                break;
            }
            let name = e.file_name().to_string_lossy().to_string();
            let kind = if e.path().is_dir() { "dir " } else { "file" };
            out.push(format!("{kind}\t{name}"));
            count += 1;
        }
    }
    Ok(format!(
        "[list_dir] {rel}（{count} 项）\n{}",
        out.join("\n")
    ))
}

/// read_file：读取项目根内某文件，内容截断到 [`OBSERVE_MAX_CHARS`] 字符并标记。
fn read_file_observed(root: &Path, rel: &str) -> Result<String, OrchestratorError> {
    let target = security::normalize_inside(root, rel)
        .map_err(|e| OrchestratorError::PathInvalid(e.message.clone()))?;
    let raw = std::fs::read_to_string(&target)
        .map_err(|e| OrchestratorError::ReadFailed(format!("{}：{e}", target.display())))?;
    let len = raw.chars().count();
    let body = crate::plugin_runtime::truncate_chars(&raw, OBSERVE_MAX_CHARS);
    let marker = if len > OBSERVE_MAX_CHARS {
        format!("\n...(内容超 {} 字符已截断)", OBSERVE_MAX_CHARS)
    } else {
        String::new()
    };
    Ok(format!("[read_file] {rel}（{len} 字符）\n{body}{marker}"))
}

/// search_code：在项目根内某路径（目录递归 / 单文件）子串搜索，结果 ≤[`OBSERVE_MAX_HITS`] 条。
fn search_code(root: &Path, rel: &str, pattern: &str) -> Result<String, OrchestratorError> {
    let pat = pattern.trim();
    if pat.is_empty() {
        return Err(OrchestratorError::ReadFailed(
            "search_code 的 pattern 不能为空".into(),
        ));
    }
    let target = security::normalize_inside(root, rel)
        .map_err(|e| OrchestratorError::PathInvalid(e.message.clone()))?;
    let mut hits: Vec<String> = Vec::new();
    if target.is_dir() {
        search_dir(root, &target, pat, 0, &mut hits)?;
    } else if target.is_file() {
        search_file(root, &target, pat, &mut hits)?;
    } else {
        return Err(OrchestratorError::ReadFailed(format!(
            "search_code 目标不存在：{}",
            target.display()
        )));
    }
    let total = hits.len();
    let truncated = total > OBSERVE_MAX_HITS;
    hits.truncate(OBSERVE_MAX_HITS);
    let mut out = format!("[search_code] \"{pat}\" 在 {rel} 命中 {total} 处");
    if !hits.is_empty() {
        out.push('\n');
        out.push_str(&hits.join("\n"));
    }
    if truncated {
        out.push_str(&format!("\n...(仅显示前 {OBSERVE_MAX_HITS} 条)"));
    }
    Ok(out)
}

/// 递归目录搜索（深度上限 8、预收上限 4× 后统一截断，防超大工程撑爆回灌文本）。
fn search_dir(
    root: &Path,
    dir: &Path,
    pattern: &str,
    depth: usize,
    hits: &mut Vec<String>,
) -> Result<(), OrchestratorError> {
    const MAX_DEPTH: usize = 8;
    if depth > MAX_DEPTH || hits.len() >= OBSERVE_MAX_HITS * 4 {
        return Ok(());
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Ok(());
    };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            let name = e.file_name().to_string_lossy().to_string();
            if !is_skipped_dir(&name) {
                search_dir(root, &p, pattern, depth + 1, hits)?;
            }
        } else if p.is_file() {
            search_file(root, &p, pattern, hits)?;
        }
        if hits.len() >= OBSERVE_MAX_HITS * 4 {
            break;
        }
    }
    Ok(())
}

/// 单文件搜索：只处理文本类（读失败即跳过），命中行显示相对项目根路径。
fn search_file(
    root: &Path,
    file: &Path,
    pattern: &str,
    hits: &mut Vec<String>,
) -> Result<(), OrchestratorError> {
    if hits.len() >= OBSERVE_MAX_HITS * 4 {
        return Ok(());
    }
    // 跳过过大文件（>512KB），避免读入整份大文件做子串扫描
    if let Ok(meta) = file.metadata() {
        if meta.len() > 512 * 1024 {
            return Ok(());
        }
    }
    let Ok(content) = std::fs::read_to_string(file) else {
        return Ok(());
    };
    let rel_path = file
        .strip_prefix(root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| file.to_string_lossy().to_string());
    for (idx, line) in content.lines().enumerate() {
        if line.contains(pattern) {
            hits.push(format!(
                "{}:{}: {}",
                rel_path,
                idx + 1,
                crate::plugin_runtime::truncate_chars(line.trim(), 160)
            ));
            if hits.len() >= OBSERVE_MAX_HITS * 4 {
                break;
            }
        }
    }
    Ok(())
}

/// run_test：严格白名单执行项目自带编译/测试命令，绝不任意 shell。
///
/// 白名单：`g++` / `gpp` / `cargo test` / `node <项目根内脚本>` / 项目根内 `test.sh|test.bat`。
/// - node 仅允许指向项目根内脚本（禁止 `-e`/`-p` 等任意代码执行）；
/// - test.sh 走固定 `bash` 解释器、test.bat 走固定 `cmd /C`，脚本路径沙箱校验，参数直传不经 shell；
/// - 其余命令一律拒绝。执行当前目录 = 项目根，30s 超时护栏。
fn run_test(root: &Path, cmd: &str) -> Result<String, OrchestratorError> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return Err(OrchestratorError::ReadFailed("run_test 的 cmd 不能为空".into()));
    }
    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    let first = tokens[0];

    let mut builder: std::process::Command;
    let mut args: Vec<String> = Vec::new();
    match first {
        "g++" | "gpp" => {
            // 编译器：参数是构建行为（-I / -o / 源文件），非系统命令
            builder = std::process::Command::new(first);
        }
        "cargo" => {
            if tokens.get(1).map(|s| *s) != Some("test") {
                return Err(OrchestratorError::ReadFailed(
                    "run_test 仅允许 cargo test（cargo run 会执行任意程序，已禁止）".into(),
                ));
            }
            builder = std::process::Command::new("cargo");
            args.push("test".into());
        }
        "node" => {
            let script = tokens.get(1).copied().ok_or_else(|| {
                OrchestratorError::ReadFailed("run_test node 必须指向项目根内的脚本".into())
            })?;
            if script.starts_with('-') {
                return Err(OrchestratorError::ReadFailed(
                    "run_test 禁止 node 的 -e/-p 等任意代码执行".into(),
                ));
            }
            let script_abs = security::normalize_inside(root, script)
                .map_err(|e| OrchestratorError::PathInvalid(e.message.clone()))?;
            builder = std::process::Command::new("node");
            args.push(script_abs.to_string_lossy().to_string());
        }
        "test.sh" | "test.bat" => {
            let script_abs = security::normalize_inside(root, first)
                .map_err(|e| OrchestratorError::PathInvalid(e.message.clone()))?;
            if !script_abs.is_file() {
                return Err(OrchestratorError::ReadFailed(format!(
                    "run_test 脚本不存在：{}",
                    script_abs.display()
                )));
            }
            if first == "test.sh" {
                builder = std::process::Command::new("bash");
                args.push(script_abs.to_string_lossy().to_string());
            } else {
                builder = std::process::Command::new("cmd");
                args.push("/C".into());
                args.push(script_abs.to_string_lossy().to_string());
            }
        }
        _ => {
            return Err(OrchestratorError::ReadFailed(format!(
                "run_test 命令不在白名单：{first}（仅允许 g++/gpp/cargo test/node 项目内脚本/test.sh|test.bat）"
            )));
        }
    }

    // 追加剩余参数（first 已处理的部分跳过；参数直传，绝不拼接进 shell 字符串）
    let skip = match first {
        "cargo" | "node" | "test.sh" | "test.bat" => 1,
        _ => 0,
    };
    for t in tokens.iter().skip(skip + 1) {
        args.push((*t).to_string());
    }
    builder.args(&args);
    builder.current_dir(root);

    // 执行 + 超时护栏（30s），防挂死主循环
    let output = run_test_with_timeout(&mut builder, OBSERVE_RUN_TEST_TIMEOUT_MS)?;
    let code = output.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let result = format!(
        "[run_test] {trimmed} -> exit={code}\n--- stdout ---\n{}\n--- stderr ---\n{}",
        crate::plugin_runtime::truncate_chars(&stdout, OBSERVE_MAX_CHARS),
        crate::plugin_runtime::truncate_chars(&stderr, OBSERVE_MAX_CHARS),
    );
    Ok(crate::plugin_runtime::truncate_chars(&result, OBSERVE_MAX_CHARS * 2))
}

/// 执行子进程并轮询等待，超时则 kill（防止 run_test 挂死主循环）。
fn run_test_with_timeout(
    builder: &mut std::process::Command,
    timeout_ms: u64,
) -> Result<std::process::Output, OrchestratorError> {
    let mut child = builder
        .spawn()
        .map_err(|e| OrchestratorError::ReadFailed(format!("run_test 启动失败：{e}")))?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                // 进程已退出：wait_with_output 读取已产生的全部输出
                return child.wait_with_output().map_err(|e| {
                    OrchestratorError::ReadFailed(format!("run_test 读输出失败：{e}"))
                });
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(OrchestratorError::ReadFailed(format!(
                        "run_test 超过 {timeout_ms}ms 超时，已终止"
                    )));
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(e) => {
                return Err(OrchestratorError::ReadFailed(format!(
                    "run_test 等待失败：{e}"
                )))
            }
        }
    }
}

/// 感知动作「同动作同目标连读」护栏：连续读取同一目标超过上限即熔断，
/// 防止主脑反复 list_dir/read_file 同一位置却从不写码（死循环）。
#[derive(Debug, Clone)]
pub struct ReadGuard {
    limit: usize,
    last_key: Option<String>,
    streak: usize,
}

impl ReadGuard {
    pub fn new(limit: usize) -> Self {
        Self {
            limit: limit.max(1),
            last_key: None,
            streak: 0,
        }
    }

    /// 记录一次感知动作；返回 true 表示应熔断（连续同目标 > limit 次）。
    pub fn record(&mut self, key: &str) -> bool {
        if self.last_key.as_deref() == Some(key) {
            self.streak += 1;
        } else {
            self.last_key = Some(key.to_string());
            self.streak = 1;
        }
        self.streak > self.limit
    }

    /// 主脑写入/编译成功后清零（读→写是正常闭环，允许重新计数）。
    pub fn reset(&mut self) {
        self.last_key = None;
        self.streak = 0;
    }

    /// 当前连续读计数（诊断用）。
    #[allow(dead_code)]
    pub fn streak(&self) -> usize {
        self.streak
    }

    /// 连读上限（诊断用）。
    #[allow(dead_code)]
    pub fn limit(&self) -> usize {
        self.limit
    }
}

// ---------------------------------------------------------------------------
// 主脑动作执行引擎（execute_agent_action）+ 编译错误结构化提取
// ---------------------------------------------------------------------------

/// 单条编译错误（g++ `file:line:col: error: msg` 结构化）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileError {
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<u32>,
    pub message: String,
}

/// compile 动作的完整结果（含错误详情，回传主脑）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exe_path: Option<String>,
    /// 结构化错误：file/line/column/message（主脑据此定位修复）
    pub errors: Vec<CompileError>,
}

/// 动作执行失败详情（回传主脑的机器可读错误）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentActionError {
    /// "AI_PROTOCOL_ERROR" | "ORCH_PATCH_FAILED" | "NOT_FOUND" | "AMBIGUOUS" | "ORCH_COMPILE_FAILED" ...
    pub code: String,
    pub detail: String,
}

/// execute_agent_action 的统一返回（结构化，供主脑/前端消费）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentActionResult {
    /// "write_file" | "apply_patch" | "compile" | "finish"
    pub kind: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// compile 动作才填充
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compile: Option<CompileResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<AgentActionError>,
}

impl AgentActionResult {
    fn done(kind: &str, path: Option<String>, message: Option<String>) -> Self {
        Self {
            kind: kind.into(),
            ok: true,
            path,
            message,
            compile: None,
            error: None,
        }
    }
    fn failed(kind: &str, path: Option<String>, code: &str, detail: String) -> Self {
        Self {
            kind: kind.into(),
            ok: false,
            path,
            message: None,
            compile: None,
            error: Some(AgentActionError {
                code: code.into(),
                detail,
            }),
        }
    }
}

/// 从 g++ stderr 提取结构化编译错误（`file:line:col: error: msg`）。
///
/// 兼容 GCC/MinGW 常见格式：
///   `src/main.cpp:12:5: error: 'x' was not declared in this scope`
///   `src/main.cpp:10: error: expected ';' before '}'`
///   `src/main.cpp: error: ...`（无行号，仅报文件）
/// 解析失败的行跳过（不影响其它错误提取）。
pub fn extract_compile_errors(stderr: &str) -> Vec<CompileError> {
    let mut out = Vec::new();
    for line in stderr.lines() {
        let line = line.trim();
        if line.is_empty() || !line.contains("error:") {
            continue;
        }
        let Some(sep) = line.find("error:") else {
            continue;
        };
        let message = line[sep + "error:".len()..].trim().to_string();
        // 去掉 "error:" 前的尾部空白与冒号（"src/main.cpp:12:5: " → "src/main.cpp:12:5"）
        let head = line[..sep].trim_end().trim_end_matches(':');
        if head.is_empty() {
            out.push(CompileError {
                file: String::new(),
                line: None,
                column: None,
                message,
            });
            continue;
        }
        // 形如 <file>:<line>:<col>: / <file>:<line>: / <file>:
        // 从左往右 split，从右往左取连续纯数字段作为 行/列，剩余段 join(':') 还原文件
        // （文件路径可含盘符冒号，如 C:\proj\f.cpp，join 会把拆开的 "C" 与路径还原）。
        let segments: Vec<&str> = head.split(':').collect();
        let mut nums: Vec<&str> = Vec::new();
        let mut idx = segments.len();
        while idx > 0 {
            let seg = segments[idx - 1];
            if seg.parse::<u32>().is_ok() {
                nums.push(seg);
                idx -= 1;
            } else {
                break;
            }
        }
        let mut file = head.to_string();
        let mut line_no = None;
        let mut col_no = None;
        if !nums.is_empty() {
            // nums 从右往左：[col, line]（若 ≥2）或 [line]
            if nums.len() >= 2 {
                col_no = nums[0].parse::<u32>().ok();
                line_no = nums[1].parse::<u32>().ok();
            } else {
                line_no = nums[0].parse::<u32>().ok();
            }
            file = segments[..idx].join(":").trim_end_matches(':').to_string();
        }
        out.push(CompileError {
            file,
            line: line_no,
            column: col_no,
            message,
        });
    }
    out
}

/// 编译失败反馈（清洗 stderr → 结构化摘要），供 execute_agent_action 组装错误详情。
fn compile_feedback(stderr: &str) -> String {
    let errors = extract_compile_errors(stderr);
    if errors.is_empty() {
        return clean_stderr(stderr);
    }
    errors
        .iter()
        .take(3)
        .map(|e| {
            format!(
                "{}:{}:{}: {}",
                e.file,
                e.line.map(|l| l.to_string()).unwrap_or_else(|| "?".into()),
                e.column.map(|c| c.to_string()).unwrap_or_else(|| "?".into()),
                e.message
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 主脑动作执行引擎：解析主脑传来的 JSON 并执行，返回结构化结果。
///
/// 这是 V6.0「主脑协议执行引擎」的统一入口：
///   - write_file  → 落盘；
///   - apply_patch → **模糊匹配（去除全部空白后唯一命中才替换）**，否则错误详情（NOT_FOUND/AMBIGUOUS）；
///   - compile     → 触发 g++ 全量编译，失败时**提取 file:line:col 错误详情**回传主脑；
///   - finish      → 结束。
///
/// 任何动作失败**不抛错**，而是返回 `ok:false + error`（结构化详情），由调用方
/// （前端/主脑循环）决定下一步；只有 JSON 彻底无法解析才返回 Err。
pub fn execute_agent_action(
    root: &Path,
    action_json: &str,
) -> Result<AgentActionResult, OrchestratorError> {
    let action = parse_action(action_json)?;
    match &action {
        BrainAction::WriteFile { path, content } => {
            write_file(root, path, content)?;
            Ok(AgentActionResult::done("write_file", Some(path.clone()), None))
        }
        BrainAction::ApplyPatch {
            path,
            search,
            replace,
        } => {
            if let Err(e) = apply_patch(root, path, search, replace) {
                let detail = e.to_string();
                let code = if detail.contains("NOT_FOUND") {
                    "NOT_FOUND"
                } else if detail.contains("AMBIGUOUS") {
                    "AMBIGUOUS"
                } else {
                    "ORCH_PATCH_FAILED"
                };
                return Ok(AgentActionResult::failed(
                    "apply_patch",
                    Some(path.clone()),
                    code,
                    detail,
                ));
            }
            Ok(AgentActionResult::done(
                "apply_patch",
                Some(path.clone()),
                None,
            ))
        }
        BrainAction::Compile {} => {
            let outcome = gpp_build(root);
            let errors = extract_compile_errors(&outcome.stderr);
            let compile = CompileResult {
                ok: outcome.ok,
                exe_path: outcome.exe_path.as_ref().map(|p| p.display().to_string()),
                errors,
            };
            if outcome.ok {
                Ok(AgentActionResult {
                    kind: "compile".into(),
                    ok: true,
                    path: None,
                    message: Some("编译通过".into()),
                    compile: Some(compile),
                    error: None,
                })
            } else {
                Ok(AgentActionResult {
                    kind: "compile".into(),
                    ok: false,
                    path: None,
                    message: None,
                    compile: Some(compile),
                    error: Some(AgentActionError {
                        code: "ORCH_COMPILE_FAILED".into(),
                        detail: compile_feedback(&outcome.stderr),
                    }),
                })
            }
        }
        BrainAction::Finish { message } => {
            Ok(AgentActionResult::done("finish", None, Some(message.clone())))
        }
        // V6.3：load_tool 需异步拉起插件 Node 进程加载全文，单步 IPC 无此上下文。
        // 返回结构化失败码，调用方识别后走 `brain_protocol_build` 主循环拦截路径。
        BrainAction::LoadTool { tool_id } => Ok(AgentActionResult::failed(
            "load_tool",
            Some(tool_id.clone()),
            "LOAD_TOOL_INTERCEPTED",
            "load_tool 应由主循环拦截加载插件全文，不能作为独立单步动作执行".into(),
        )),
        // V6.3：auto_install_exe 需异步搜索 + 可能挂起等待用户点选，单步 IPC 无此上下文。
        // 返回结构化失败码，插件管家主循环识别后走搜索/封装/挂起路径。
        BrainAction::AutoInstallExe { keyword } => Ok(AgentActionResult::failed(
            "auto_install_exe",
            Some(keyword.clone()),
            "AUTO_INSTALL_INTERCEPTED",
            "auto_install_exe 应由插件管家主循环拦截执行（搜索→封装/挂起），不能作为独立单步动作执行".into(),
        )),
        BrainAction::ScavengeSkill { keyword, task } => Ok(AgentActionResult::failed(
            "scavenge_skill",
            Some(format!("{keyword}|{task}")),
            "SCAVENGE_INTERCEPTED",
            "scavenge_skill 应由插件管家主循环拦截执行（GitHub 搜索→评估→黄卡→安装→恢复），不能作为独立单步动作执行".into(),
        )),
        // 感知动作（只读）：单步 IPC 无「回灌主脑」上下文，返回结构化失败码。
        // 生产主循环 brain_protocol_build 用 observe_action 拦截执行。
        BrainAction::ListDir { .. } => Ok(AgentActionResult::failed(
            "list_dir",
            None,
            "OBSERVE_INTERCEPTED",
            "list_dir 应由主循环 observe_action 执行（只读回灌，单步 IPC 无此上下文）".into(),
        )),
        BrainAction::ReadFile { .. } => Ok(AgentActionResult::failed(
            "read_file",
            None,
            "OBSERVE_INTERCEPTED",
            "read_file 应由主循环 observe_action 执行（只读回灌，单步 IPC 无此上下文）".into(),
        )),
        BrainAction::SearchCode { .. } => Ok(AgentActionResult::failed(
            "search_code",
            None,
            "OBSERVE_INTERCEPTED",
            "search_code 应由主循环 observe_action 执行（只读回灌，单步 IPC 无此上下文）".into(),
        )),
        BrainAction::RunTest { .. } => Ok(AgentActionResult::failed(
            "run_test",
            None,
            "OBSERVE_INTERCEPTED",
            "run_test 应由主循环 observe_action 执行（白名单，单步 IPC 无此上下文）".into(),
        )),
        // ask_user 需要挂起等前端回传，单步 IPC 无此上下文，拦截拒绝（与感知动作同构）。
        BrainAction::AskUser { .. } => Ok(AgentActionResult::failed(
            "ask_user",
            None,
            "ASK_INTERCEPTED",
            "ask_user 应由主循环拦截并挂起等用户回答（单步 IPC 无此上下文）".into(),
        )),
    }
}

// ---------------------------------------------------------------------------
// Guardian：连续同一报错熔断（主脑循环被监控）
// ---------------------------------------------------------------------------

/// Guardian 熔断器：监控主脑循环的失败反馈，**连续同一报错达阈值即熔断**。
///
/// 用归一化错误键（如编译错误的 `file:line:message` 摘要）判定"是否同一报错"：
///   - 与上一轮相同 → 计数 +1；不同 → 重置为 1；
///   - 计数达阈值（默认 2）→ `record_failure` 返回 true，调用方立即熔断，
///     防止主脑针对同一错误反复重写却永远修不好（死循环）。
#[derive(Debug, Clone)]
pub struct Guardian {
    threshold: usize,
    last_key: Option<String>,
    streak: usize,
}

impl Guardian {
    pub fn new(threshold: usize) -> Self {
        Self {
            threshold: threshold.max(1),
            last_key: None,
            streak: 0,
        }
    }

    /// 记录一次失败；返回 true 表示应熔断（连续同一错误 ≥ 阈值）。
    pub fn record_failure(&mut self, key: String) -> bool {
        if self.last_key.as_deref() == Some(key.as_str()) {
            self.streak += 1;
        } else {
            self.last_key = Some(key);
            self.streak = 1;
        }
        self.streak >= self.threshold
    }

    /// 成功（或换错误）后清零。
    pub fn record_success(&mut self) {
        self.last_key = None;
        self.streak = 0;
    }

    /// 当前连续失败计数（测试/诊断用）。
    #[allow(dead_code)]
    pub fn streak(&self) -> usize {
        self.streak
    }

    pub fn threshold(&self) -> usize {
        self.threshold
    }
}

/// 从编译 stderr 生成 Guardian 判定用的归一化错误键。
///
/// 取前 3 条结构化错误 `file:line:message` 排序拼接；无结构化错误时回退 clean_stderr 前 200 字符。
/// 这样同一处编译错误在多次主脑迭代中产生**相同**键，才能被 Guardian 识别为"连续同一报错"。
pub fn guardian_compile_key(stderr: &str) -> String {
    let errors = extract_compile_errors(stderr);
    if !errors.is_empty() {
        let mut key: Vec<String> = errors
            .iter()
            .take(3)
            .map(|e| {
                format!(
                    "{}:{}:{}",
                    e.file,
                    e.line.map(|l| l.to_string()).unwrap_or_else(|| "?".into()),
                    e.message
                )
            })
            .collect();
        key.sort();
        return key.join("|");
    }
    clean_stderr(stderr).chars().take(200).collect()
}

/// 补丁失败的错误键（Guardian 判定用；测试/诊断用）。
#[allow(dead_code)]
pub fn guardian_patch_key(detail: &str) -> String {
    detail.chars().take(200).collect()
}

// ---------------------------------------------------------------------------
// 清洗 stderr：只保留含 error: 的行，封顶，去掉 note 噪音
// ---------------------------------------------------------------------------

/// 把 g++ 的 stderr 清洗成主脑可读的反馈（只留 `error:` 行，封顶 30 行）。
pub fn clean_stderr(stderr: &str) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| l.contains("error:") && !l.contains("note:"))
        .take(MAX_FEEDBACK_LINES)
        .collect();
    if lines.is_empty() {
        // 没有 error: 行（工具链缺失 / 启动失败等）：回传原文截断，避免空反馈让主脑无从下手
        let t = stderr.trim();
        if t.is_empty() {
            "g++ 编译失败，但未输出可识别的错误信息（可能是工具链缺失）".to_string()
        } else {
            t.chars().take(2000).collect()
        }
    } else {
        lines.join("\n")
    }
}

// ---------------------------------------------------------------------------
// 编译钩子：真实 g++ 实现（生产注入用）
// ---------------------------------------------------------------------------

/// 查找 g++.exe：内置安装记录 → 系统 MinGW（PATH）探测，找不到返回 None。
fn find_gpp() -> Option<PathBuf> {
    if let Ok(manifest) = crate::toolchain::Manifest::builtin() {
        if let Ok(p) = crate::toolchain::ToolchainManager::new().gpp_path("mingw64-cpp17", &manifest) {
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Some(path_env) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_env) {
            let g = dir.join("g++.exe");
            if g.is_file() {
                return Some(g);
            }
        }
    }
    None
}

/// 真实编译：对 src/ 下全部源文件执行 `g++ -std=c++17 -fsyntax-only`。
///
/// 采用语法门禁而非全量构建：聚焦「编译是否通过 + 带回错误」，不产出 exe，
/// 与 commands::syntax_check 的门禁范式一致，足够支撑主脑迭代修复闭环。
pub fn gpp_compile(root: &Path) -> CompileOutcome {
    let Some(gpp) = find_gpp() else {
        return CompileOutcome::new(false, "找不到 g++ 编译器（内置工具链缺失且 PATH 无 g++）");
    };
    let sources = security::collect_sources(root);
    if sources.is_empty() {
        return CompileOutcome::new(false, "没有可编译的 .cpp 源文件（src/ 下为空）");
    }
    let includes = security::collect_include_dirs(root);
    let mut cmd = std::process::Command::new(&gpp);
    cmd.args(["-std=c++17", "-fsyntax-only", "-finput-charset=UTF-8"]);
    for inc in &includes {
        cmd.arg("-I").arg(dunce::simplified(inc));
    }
    for src in &sources {
        cmd.arg(dunce::simplified(src));
    }
    cmd.current_dir(dunce::simplified(root));
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：不闪控制台黑框
    }
    match cmd.output() {
        Ok(out) => CompileOutcome::new(
            out.status.success(),
            String::from_utf8_lossy(&out.stderr).to_string(),
        ),
        Err(e) => CompileOutcome::new(false, format!("g++ 启动失败：{e}")),
    }
}

/// 从 task_root 沿父目录向上（≤3 层）找第一个含 `.wte/meta.json` 的目录（项目根）。
///
/// task_root = `<项目>/.wte-tasks/<uuid>`，其上两层即项目根；单测的临时目录无 meta 则返回
/// None，调用方回退用 root 本身。产物名必须以**项目根**的 meta.title 为准，否则回退成
/// task_root 目录名（UUID）→ 产物全是英文数字。
fn find_meta_root(mut p: &Path) -> Option<&Path> {
    for _ in 0..4 {
        if p.join(".wte").join("meta.json").is_file() {
            return Some(p);
        }
        p = p.parent()?;
    }
    None
}

/// 干净的全量编译：`g++ -std=c++17 -O2 -static ... <sources> -o <root>/out/<name>.exe`。
///
/// 与 cpp17.rs 主构建保持同一套「干净参数」，确保主脑产出的 exe 与正式构建行为一致：
///   - `-static` 全静态链接（纯标准库 / Win32 单文件场景，无 Qt 冲突）；
///   - `-static-libgcc -static-libstdc++` 兜底静态化运行时；
///   - `-finput-charset=UTF-8 -fexec-charset=UTF-8` 编码闭环（中文输出不乱码）；
///   - `-I src` 底线 + 全部头文件子目录（`src/core/math_utils.h` 也要能 #include）；
///   - 只收集 src/ 下 `.cpp` 源文件，**绝不追加任何 `-l` 库**（防 `-lbz2` 这类污染）。
///
/// 产物：`root/out/<product_name>.exe`（product_name 复用 `builder::product_name`）。
/// 成功时 `exe_path = Some(产物绝对路径)`；失败时 `stderr` 带回 g++ 输出供主脑修复。
pub fn gpp_build(root: &Path) -> CompileOutcome {
    let Some(gpp) = find_gpp() else {
        return CompileOutcome::new(false, "找不到 g++ 编译器（内置工具链缺失且 PATH 无 g++）");
    };
    let sources = security::collect_sources(root);
    if sources.is_empty() {
        return CompileOutcome::new(false, "没有可编译的 .cpp 源文件（src/ 下为空）");
    }
    let includes = security::collect_include_dirs(root);
    let out_dir = root.join("out");
    // 产物目录必须先建：ld 写 exe 时目录不存在会直接 "cannot open output file"
    if let Err(e) = std::fs::create_dir_all(&out_dir) {
        return CompileOutcome::new(false, format!("创建产物目录失败：{e}"));
    }
    // 产物名用**项目根**的 meta.title（中文需求名）。root 是 task_root
    // （<项目>/.wte-tasks/<uuid>），它**没有** .wte/meta.json——直接 product_name(root)
    // 会回退到目录名 <uuid>，产物全是英文数字（8388a617_<uuid>.exe）。
    // 沿父目录向上找含 .wte/meta.json 的项目根，让产物名=「数字看板」这类中文需求名。
    let name_root = find_meta_root(root).unwrap_or(root);
    let name = crate::builder::product_name(name_root);
    let out_exe = out_dir.join(format!("{name}.exe"));
    let mut cmd = std::process::Command::new(&gpp);
    cmd.args(assemble_compile_args("cpp17"));
    for inc in &includes {
        cmd.arg("-I").arg(dunce::simplified(inc));
    }
    for src in &sources {
        cmd.arg(dunce::simplified(src));
    }
    cmd.arg("-o").arg(dunce::simplified(&out_exe));
    cmd.current_dir(dunce::simplified(root));
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：不闪控制台黑框
    }
    match cmd.output() {
        Ok(out) => {
            let ok = out.status.success();
            let stderr = String::from_utf8_lossy(&out.stderr).to_string();
            CompileOutcome {
                ok,
                stderr,
                exe_path: ok.then(|| out_exe.clone()),
            }
        }
        Err(e) => CompileOutcome::new(false, format!("g++ 启动失败：{e}")),
    }
}

// ---------------------------------------------------------------------------
// 编译参数组装：toolchain 插件 > TOML 配置（本轮 TODO）> 硬编码
// ---------------------------------------------------------------------------

/// 宿主默认编译参数模板：插件**未覆盖**的字段沿用这些；档 3 硬编码回落也用它。
const DEFAULT_ARGS: &[&str] = &[
    "-std=c++17",
    "-O2",
    "-static",
    "-static-libgcc",
    "-static-libstdc++",
    "-finput-charset=UTF-8",
    "-fexec-charset=UTF-8",
];

/// 三档优先级组装编译参数：toolchain 插件 > TOML 配置（本轮 TODO）> 硬编码。
fn assemble_compile_args(target: &str) -> Vec<String> {
    // 档 1：toolchain 插件声明（结构化，宿主组装命令行）
    if let Some(spec) = crate::plugin_runtime::query_toolchain_compile_args(target) {
        return build_args_from_spec(spec);
    }
    // 档 2：TOML 配置本轮不实现，留作未来插第三档的位置。
    // 档 3：硬编码回落（现状行为，即宿主默认模板）。
    default_compile_args()
}

/// 宿主默认编译参数（档 3 硬编码回落；亦作为插件未覆盖字段的模板）。
fn default_compile_args() -> Vec<String> {
    DEFAULT_ARGS.iter().map(|s| s.to_string()).collect()
}

/// 从插件声明的结构化参数组装命令行（插件只声明意图，宿主拼参数）。
///
/// 缺省语义：**插件没说 = 保留宿主默认；插件说了 = 覆盖**。
/// 从 `DEFAULT_ARGS` 模板出发、用 spec 覆盖对应字段——避免插件只改 `std` 时
/// 丢掉 `-O2`/`-static`（那会产出动态链接 exe，换机缺 MinGW 运行时直接跑不起来）。
fn build_args_from_spec(spec: crate::plugin_runtime::CompileArgsSpec) -> Vec<String> {
    let mut args = default_compile_args();
    if let Some(s) = spec.std {
        replace_or_push(&mut args, "-std=", format!("-std={s}"));
    }
    if let Some(o) = spec.opt_level {
        replace_or_push(&mut args, "-O", format!("-{o}"));
    }
    // staticLink 必须**显式**声明 false 才去掉静态化（缺省 = 保留宿主默认静态，
    // 与「enabled 缺省 = 保留」同一原则）；true 或未声明均保留默认。
    if spec.static_link == Some(false) {
        args.retain(|a| !a.starts_with("-static"));
    }
    args.extend(spec.extra_args);
    args
}

/// 若 `args` 已有以 `prefix` 开头的参数则原地替换，否则追加。
fn replace_or_push(args: &mut Vec<String>, prefix: &str, value: String) {
    if let Some(pos) = args.iter().position(|a| a.starts_with(prefix)) {
        args[pos] = value;
    } else {
        args.push(value);
    }
}

// ---------------------------------------------------------------------------
// 主调度循环
// ---------------------------------------------------------------------------

/// 主脑调度循环。
///
/// `#[allow(dead_code)]`：生产 IPC 走单步 `orchestrator_step`（前端持有轮次计数）；
/// 本函数是完整的自驱动循环（内置轮次计数与熔断），供需要整循环语义的接入方使用。
///
/// - `first_text`：前端传来的第一轮大模型 API 返回文本；
/// - `compiler`：编译钩子（生产用 `gpp_compile`，测试用 Mock）；
/// - `model`：下一轮主脑调用（入参为清洗后的 stderr，返回新的 JSON 文本）；
/// - `max_turns`：轮次上限，超过熔断报 `MaxTurnsExceeded`。
///
/// 每执行完 write_file / apply_patch 自动触发一次编译：
///   - 编译通过 → 立即返回成功；
///   - 编译失败 → 清洗 stderr，作为下一轮主脑输入继续循环。
/// finish 动作直接返回成功。
#[allow(dead_code)]
pub fn run_loop(
    root: &Path,
    first_text: &str,
    max_turns: usize,
    compiler: &dyn Fn(&Path) -> CompileOutcome,
    model: &mut dyn FnMut(&str) -> Result<String, String>,
) -> Result<LoopOutcome, OrchestratorError> {
    let mut text = first_text.to_string();
    let mut actions: Vec<ExecutedAction> = Vec::new();
    let mut turns = 0usize;
    // Guardian 监控：连续同一编译报错达 2 次直接熔断，防止主脑反复撞同一堵墙
    let mut guardian = Guardian::new(2);
    // 感知动作连读护栏：连续读同一目标超上限即熔断（防止只看不改的死循环）
    let mut read_guard = ReadGuard::new(3);

    while turns < max_turns {
        let action = parse_action(&text)?;

        // 动作名记录（finish 前先记 path 无意义，统一在匹配内推进）
        match &action {
            BrainAction::WriteFile { path, .. } | BrainAction::ApplyPatch { path, .. } => {
                actions.push(ExecutedAction {
                    kind: action_kind(&action).to_string(),
                    path: path.clone(),
                });
            }
            BrainAction::Finish { .. } => {}
            BrainAction::Compile {} => {}
            // V6.3：同步 legacy 循环不处理 load_tool / auto_install_exe（应由异步主循环拦截），
            // 这里仅保证穷举——落到 execute_action 会返回 UnknownAction。
            BrainAction::LoadTool { .. } => {}
            BrainAction::AutoInstallExe { .. } => {}
            BrainAction::ScavengeSkill { .. } => {}
            // 感知动作：走下方 observe 分支（只读、不触发编译、结果回灌主脑）
            BrainAction::ListDir { .. }
            | BrainAction::ReadFile { .. }
            | BrainAction::SearchCode { .. }
            | BrainAction::RunTest { .. } => {}
            // ask_user 需挂起等前端回传，同步 legacy 循环无此上下文：落到 execute_action 报 UnknownAction。
            BrainAction::AskUser { .. } => {}
        }

        // 感知动作（只读）：不触发编译，结果作为下一轮 model 输入回灌主脑
        if is_observe_action(&action) {
            let observe = observe_action(root, &action)?.unwrap_or_default();
            let read_key = observe_key(&action);
            if read_guard.record(&read_key) {
                return Err(OrchestratorError::ReadGuardTripped(format!(
                    "主脑连续读取同一目标超过 {} 次，已熔断（可能只看不改）。目标：{read_key}",
                    read_guard.limit()
                )));
            }
            turns += 1;
            text = model(&observe).map_err(|e| OrchestratorError::ModelCall(e))?;
            continue;
        }

        if let Some(message) = execute_action(root, &action)? {
            // finish：任务完成
            return Ok(LoopOutcome {
                finished: true,
                turns_used: turns + 1,
                message,
                actions,
            });
        }

        // write_file / apply_patch 之后：自动触发一次编译
        let outcome = compiler(root);
        if outcome.ok {
            return Ok(LoopOutcome {
                finished: true,
                turns_used: turns + 1,
                message: "编译通过".into(),
                actions,
            });
        }

        // 编译失败：清洗 stderr → 下一轮主脑输入；Guardian 监控连续同一报错熔断
        let feedback = clean_stderr(&outcome.stderr);
        if guardian.record_failure(guardian_compile_key(&outcome.stderr)) {
            return Err(OrchestratorError::GuardianTripped(format!(
                "主脑连续 {} 次输出同一编译错误，已熔断（可能反复修不好，请换策略）。最近反馈：{}",
                guardian.threshold(),
                feedback.chars().take(160).collect::<String>()
            )));
        }
        text = model(&feedback).map_err(|e| OrchestratorError::ModelCall(e))?;
        turns += 1;
    }

    Err(OrchestratorError::MaxTurnsExceeded { turns: max_turns })
}

// ---------------------------------------------------------------------------
// 主脑协议构建循环（真实 g++，产出 exe + 逐动作日志）
// ---------------------------------------------------------------------------

/// 主脑协议构建的结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainBuildResult {
    /// 是否最终编译通过
    pub compile_ok: bool,
    /// 编译通过时 exe 的绝对路径
    pub exe_path: Option<PathBuf>,
    /// 逐动作日志：`[主脑动作] 写入 src/main.cpp -> [编译] 成功（...exe）`
    pub log: Vec<String>,
    pub actions: Vec<ExecutedAction>,
    /// 结束消息（finish.message 或「编译通过」）
    pub message: String,
}

/// 主脑协议自驱动循环（同步版）：用真实 `gpp_build` 编译，`model` 提供下一轮主脑文本。
///
/// 与 `run_loop` 的差异：
///   1. 编译用 `gpp_build`（产出 exe），而非 `gpp_compile`（仅语法门禁）；
///   2. 每次「动作 + 编译结果」合成一行日志（`[主脑动作] ... -> [编译] 成功/失败`），
///      供上层（brain.rs / IPC 命令）推送到前端开发者终端；
///   3. 返回值携带 `exe_path` 与完整动作记录，供「主脑架构成功」验收。
///
/// `model`：入参为清洗后的 stderr（`clean_stderr`），返回下一轮主脑 JSON 文本。
/// 生产异步侧（brain.rs `chat_stream`）用闭包桥接；测试侧注入 Mock。
#[allow(dead_code)]
pub fn brain_build(
    root: &Path,
    first_text: &str,
    max_turns: usize,
    model: &mut dyn FnMut(&str) -> Result<String, String>,
) -> Result<BrainBuildResult, OrchestratorError> {
    let mut text = first_text.to_string();
    let mut actions: Vec<ExecutedAction> = Vec::new();
    let mut log: Vec<String> = Vec::new();
    let mut turns = 0usize;
    // 感知动作连读护栏（防只看不改的死循环）
    let mut read_guard = ReadGuard::new(3);

    while turns < max_turns {
        let action = parse_action(&text)?;
        let kind = action_kind(&action);
        let path = match &action {
            BrainAction::WriteFile { path, .. } | BrainAction::ApplyPatch { path, .. } => {
                path.clone()
            }
            BrainAction::Finish { .. } => String::new(),
            BrainAction::Compile {} => String::new(),
            BrainAction::LoadTool { tool_id } => tool_id.clone(),
            BrainAction::AutoInstallExe { keyword } => keyword.clone(),
            BrainAction::ScavengeSkill { keyword, .. } => keyword.clone(),
            // 感知动作（只读）：path 用作记录字段（目标路径/命令），结果回灌主脑
            BrainAction::ListDir { path } => path.clone(),
            BrainAction::ReadFile { path } => path.clone(),
            BrainAction::SearchCode { path, .. } => path.clone(),
            BrainAction::RunTest { cmd } => cmd.clone(),
            // ask_user：记录字段放 question 摘要（path 字段仅作展示用）
            BrainAction::AskUser { question, .. } => question.clone(),
        };
        actions.push(ExecutedAction {
            kind: kind.to_string(),
            path: path.clone(),
        });

        // 感知动作（只读）：不触发编译，结果作为下一轮 model 输入回灌主脑
        if is_observe_action(&action) {
            let observe = observe_action(root, &action)?.unwrap_or_default();
            let read_key = observe_key(&action);
            if read_guard.record(&read_key) {
                return Err(OrchestratorError::ReadGuardTripped(format!(
                    "主脑连续读取同一目标超过 {} 次，已熔断（可能只看不改）。目标：{read_key}",
                    read_guard.limit()
                )));
            }
            log.push(format!("[主脑动作] {kind} {path} -> [感知] 已回灌主脑"));
            turns += 1;
            text = model(&observe).map_err(|e| OrchestratorError::ModelCall(e))?;
            continue;
        }

        if let Some(message) = execute_action(root, &action)? {
            // finish：无编译步骤，直接结束
            log.push(format!("[主脑动作] {kind} -> [结束] {message}"));
            return Ok(BrainBuildResult {
                compile_ok: true,
                exe_path: None,
                log,
                actions,
                message,
            });
        }

        // write_file / apply_patch 之后：真实全量编译（产出 exe）
        let outcome = gpp_build(root);
        if outcome.ok {
            let exe_desc = outcome
                .exe_path
                .as_ref()
                .map(|p| format!("（{}）", p.display()))
                .unwrap_or_default();
            log.push(format!(
                "[主脑动作] {kind} {path} -> [编译] 成功{exe_desc}"
            ));
            return Ok(BrainBuildResult {
                compile_ok: true,
                exe_path: outcome.exe_path,
                log,
                actions,
                message: "编译通过".into(),
            });
        }

        // 编译失败：清洗 stderr → 下一轮主脑输入；记录失败日志
        let feedback = clean_stderr(&outcome.stderr);
        log.push(format!("[主脑动作] {kind} {path} -> [编译] 失败"));
        text = model(&feedback).map_err(|e| OrchestratorError::ModelCall(e))?;
        turns += 1;
    }

    Err(OrchestratorError::MaxTurnsExceeded { turns: max_turns })
}

/// 单步执行：接收大模型返回文本 → 解析动作 → 执行 → 触发一次 g++ 编译。
/// 返回动作记录、编译是否通过及清洗后的 stderr（供前端决定下一轮或交给主脑）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepOutcome {
    pub action: ExecutedAction,
    pub compile_ok: bool,
    /// 编译通过时为空
    pub feedback: String,
}

/// orchestrator_step(root, brainText) -> StepOutcome
///
/// 前端拿到主脑 JSON 文本后调用本命令；`feedback` 非空时说明编译失败，
/// 前端应把 feedback 交给主脑并再次调用，直到 `compile_ok` 或达到轮次上限
/// （轮次计数由前端持有，与 `DEFAULT_MAX_TURNS` 对齐）。
#[tauri::command]
pub fn orchestrator_step(
    root: String,
    brain_text: String,
) -> Result<StepOutcome, AppError> {
    let root = security::validate_project_root(&root)?;
    let action = parse_action(&brain_text)?;
    let kind = action_kind(&action).to_string();
    let path = match &action {
        BrainAction::WriteFile { path, .. }
        | BrainAction::ApplyPatch { path, .. } => path.clone(),
        BrainAction::Finish { .. } => String::new(),
        BrainAction::Compile {} => String::new(),
        BrainAction::LoadTool { tool_id } => tool_id.clone(),
        BrainAction::AutoInstallExe { keyword } => keyword.clone(),
        BrainAction::ScavengeSkill { keyword, .. } => keyword.clone(),
        BrainAction::ListDir { path } => path.clone(),
        BrainAction::ReadFile { path } => path.clone(),
        BrainAction::SearchCode { path, .. } => path.clone(),
        BrainAction::RunTest { cmd } => cmd.clone(),
        BrainAction::AskUser { question, .. } => question.clone(),
    };
    // 感知动作（只读）：不触发编译，结果作为 feedback 回传（供前端决定下一轮或交给主脑）
    if is_observe_action(&action) {
        let observe = observe_action(&root, &action)?.unwrap_or_default();
        return Ok(StepOutcome {
            action: ExecutedAction { kind, path },
            compile_ok: true,
            feedback: observe,
        });
    }
    if let Some(message) = execute_action(&root, &action)? {
        // finish：无编译步骤
        return Ok(StepOutcome {
            action: ExecutedAction { kind, path },
            compile_ok: true,
            feedback: message,
        });
    }
    let outcome = gpp_compile(&root);
    Ok(StepOutcome {
        action: ExecutedAction { kind, path },
        compile_ok: outcome.ok,
        feedback: if outcome.ok {
            String::new()
        } else {
            clean_stderr(&outcome.stderr)
        },
    })
}

// ---------------------------------------------------------------------------
// 单元测试（Mock 数据，不依赖真实 g++ / 网络）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    // —— 产物名定位：find_meta_root 沿父目录向上找项目根 ——

    /// task_root = <项目>/.wte-tasks/<uuid>，其上两层即含 meta.json 的项目根。
    #[test]
    fn find_meta_root_walks_up_to_project_root() {
        let base = std::env::temp_dir().join(format!("wte_meta_root_{}", std::process::id()));
        let proj = base.join("proj_123456");
        let task_root = proj.join(".wte-tasks").join("8388a617-b3bd-44ad-8107-9f25fabb5afe");
        std::fs::create_dir_all(&task_root).unwrap();
        // 项目根有 .wte/meta.json，task_root 没有 → find_meta_root 应走到项目根
        std::fs::create_dir_all(proj.join(".wte")).unwrap();
        std::fs::write(proj.join(".wte/meta.json"), r#"{"title":"数字看板"}"#).unwrap();

        let found = find_meta_root(&task_root).unwrap();
        assert_eq!(found, proj.as_path(), "应向上定位到含 meta.json 的项目根");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// task_root 与项目根都没有 meta.json → 回退 None（调用方用 root 本身，单测临时目录）
    #[test]
    fn find_meta_root_none_without_meta() {
        let base = std::env::temp_dir().join(format!("wte_meta_none_{}", std::process::id()));
        let task_root = base.join(".wte-tasks").join("abc");
        std::fs::create_dir_all(&task_root).unwrap();
        assert!(find_meta_root(&task_root).is_none(), "无 meta.json 应返回 None");
        let _ = std::fs::remove_dir_all(&base);
    }

    // —— Draft & Refine 缝合核心：code_needs_refine / build_refine_prompt ——

    #[test]
    fn refine_complete_html_needs_no_stitch() {
        let ok = "<!DOCTYPE html>\n<html><head></head><body><script>let a=1;</script></body></html>";
        assert!(!code_needs_refine(ok), "完整 HTML 不应缝合");
    }

    #[test]
    fn refine_truncated_html_missing_close_needs_stitch() {
        let truncated = "<!DOCTYPE html>\n<html><head></head><body><script>let a=1;";
        assert!(code_needs_refine(truncated), "缺 </html>/</script> 应缝合");
    }

    #[test]
    fn refine_truncated_html_unclosed_script_needs_stitch() {
        // 缺 </script> 的典型碎片（script 开标签在，闭合丢失）
        let no_close = "<html><body><script>function f(){ let x=1;";
        assert!(code_needs_refine(no_close), "缺 </script> 应缝合");
    }

    #[test]
    fn refine_balanced_cpp_needs_no_stitch() {
        let ok = "#include <iostream>\nint main(){ return 0; }";
        assert!(!code_needs_refine(ok), "大括号配平的 C++ 不应缝合");
    }

    #[test]
    fn refine_unbalanced_cpp_needs_stitch() {
        let truncated = "#include <iostream>\nint main(){ std::cout << 1;";
        assert!(code_needs_refine(truncated), "大括号不配平应缝合");
    }

    #[test]
    fn refine_empty_needs_no_stitch() {
        assert!(!code_needs_refine("   "), "空代码不应缝合");
    }

    #[test]
    fn refine_html_with_style_unclosed_needs_stitch() {
        let truncated = "<html><head><style>.a{color:red}</style></head><body>hi";
        assert!(code_needs_refine(truncated), "缺 </body>/</html> 且末尾非 > 应缝合");
    }

    // —— 编译参数组装：build_args_from_spec 四组覆盖 ——

    #[test]
    fn build_args_std_only() {
        let spec = crate::plugin_runtime::CompileArgsSpec {
            std: Some("c++20".into()),
            opt_level: None,
            static_link: None,
            extra_args: vec![],
        };
        let args = build_args_from_spec(spec);
        assert!(args.iter().any(|x| x == "-std=c++20"));
        // 插件没说 opt/static → 保留宿主默认（-O2 / -static 仍在）
        assert!(args.iter().any(|x| x == "-O2"));
        assert!(args.iter().any(|x| x == "-static"));
    }

    #[test]
    fn build_args_opt_only() {
        let spec = crate::plugin_runtime::CompileArgsSpec {
            std: None,
            opt_level: Some("O1".into()),
            static_link: None,
            extra_args: vec![],
        };
        let args = build_args_from_spec(spec);
        assert!(args.iter().any(|x| x == "-O1"));
        // 插件覆盖 opt → -O2 被替换，不再出现
        assert!(!args.iter().any(|x| x == "-O2"));
        // std 未声明 → 保留宿主默认 c++17
        assert!(args.iter().any(|x| x == "-std=c++17"));
    }

    #[test]
    fn build_args_full() {
        let spec = crate::plugin_runtime::CompileArgsSpec {
            std: Some("c++23".into()),
            opt_level: Some("O3".into()),
            static_link: Some(true),
            extra_args: vec!["-fno-exceptions".into()],
        };
        let args = build_args_from_spec(spec);
        assert!(args.iter().any(|x| x == "-std=c++23"));
        assert!(args.iter().any(|x| x == "-O3"));
        assert!(args.iter().any(|x| x == "-static"));
        assert!(args.iter().any(|x| x == "-static-libgcc"));
        assert!(args.iter().any(|x| x == "-static-libstdc++"));
        assert!(args.iter().any(|x| x == "-fno-exceptions"));
    }

    #[test]
    fn build_args_empty_spec() {
        let spec = crate::plugin_runtime::CompileArgsSpec::default();
        let args = build_args_from_spec(spec);
        // 全缺省 → 完整宿主默认模板
        assert_eq!(args, default_compile_args());
    }

    // —— review 补测：缺省语义「插件没说 = 保留宿主默认」——

    #[test]
    fn build_args_std_only_keeps_defaults() {
        // 最常见的「我只想改标准」场景：其余默认参数必须全在
        let spec = crate::plugin_runtime::CompileArgsSpec {
            std: Some("c++20".into()),
            opt_level: None,
            static_link: None,
            extra_args: vec![],
        };
        let args = build_args_from_spec(spec);
        for keep in [
            "-std=c++20",
            "-O2",
            "-static",
            "-static-libgcc",
            "-static-libstdc++",
            "-finput-charset=UTF-8",
            "-fexec-charset=UTF-8",
        ] {
            assert!(args.iter().any(|x| x == keep), "应保留默认参数 {keep}");
        }
    }

    #[test]
    fn build_args_static_false_removes_static() {
        // 显式 staticLink:false → 去掉全部静态化参数，其余保留
        let spec = crate::plugin_runtime::CompileArgsSpec {
            std: None,
            opt_level: None,
            static_link: Some(false),
            extra_args: vec![],
        };
        let args = build_args_from_spec(spec);
        assert!(!args.iter().any(|x| x.starts_with("-static")), "staticLink:false 应移除全部 -static 参数");
        assert!(args.iter().any(|x| x == "-std=c++17"));
        assert!(args.iter().any(|x| x == "-O2"));
    }

    #[test]
    fn build_args_extra_args_override_opt() {
        // 插件同时给 optLevel:"O2" 与 extraArgs:["-O3"] → 命令行两个 -O，g++ 以后者为准。
        // 这是显式 extraArgs 覆盖的**合法行为**（非 bug），单测钉死语义：extraArgs 追加在
        // optLevel 之后，g++ 解析时以后出现的为准——后续读代码者不会误判为缺陷。
        let spec = crate::plugin_runtime::CompileArgsSpec {
            std: None,
            opt_level: Some("O2".into()),
            static_link: None,
            extra_args: vec!["-O3".into()],
        };
        let args = build_args_from_spec(spec);
        let o_count = args.iter().filter(|x| x.starts_with("-O")).count();
        assert_eq!(o_count, 2, "应同时保留 optLevel 的 -O2 与 extraArgs 的 -O3");
        assert!(args.iter().any(|x| x == "-O2"));
        assert!(args.iter().any(|x| x == "-O3"));
        // -O3 必须排在 -O2 之后（后者为准）
        let p2 = args.iter().position(|x| x == "-O2").unwrap();
        let p3 = args.iter().position(|x| x == "-O3").unwrap();
        assert!(p3 > p2, "extraArgs 应追加在 optLevel 之后，g++ 以后者为准");
    }

    // —— Toolchain 插件 RPC + 真实编译（依赖 node + g++，本机可用才跑） ——

    #[test]
    fn toolchain_plugin_rpc_real_compile() {
        // 探测依赖：无 node 或无 g++ 则跳过（不误报失败）。
        // skip 输出 [SKIP] 前缀标记，CI 收集日志可 grep 统计跳过数（cargo test 里 return 也计 passed）。
        if std::process::Command::new("node").arg("--version").output().is_err() {
            eprintln!("[SKIP] toolchain_plugin_rpc_real_compile: node not found（无 node 环境，跳过真 RPC 验证）");
            return;
        }
        let Some(gpp) = find_gpp() else {
            eprintln!("[SKIP] toolchain_plugin_rpc_real_compile: g++ toolchain not found（无 MinGW，跳过真编译验证）");
            return;
        };

        // 1. 临时 plugins 目录，种子 toolchain-minimal（用真实仓库文件，enabled 改 true）
        let base = tmp_dir("plugins");
        let pdir = base.join("toolchain-minimal");
        std::fs::create_dir_all(&pdir).unwrap();
        let manifest = include_str!("../plugins/toolchain-minimal/plugin.json")
            .replace("\"enabled\": false", "\"enabled\": true");
        std::fs::write(pdir.join("plugin.json"), manifest).unwrap();
        std::fs::write(
            pdir.join("index.mjs"),
            include_str!("../plugins/toolchain-minimal/index.mjs"),
        )
        .unwrap();

        // 2. RPC 查询（真实拉起 node 进程走 JSON-RPC）→ 结构化参数
        let spec = crate::plugin_runtime::query_toolchain_compile_args_in(&base, "cpp17")
            .expect("toolchain 插件应返回 CompileArgsSpec");
        assert_eq!(spec.std.as_deref(), Some("c++20"));
        assert_eq!(spec.opt_level.as_deref(), Some("O2"));
        assert_eq!(spec.static_link, Some(true));

        // 3. 宿主组装命令行（插件只声明意图，宿主拼参数）
        let args = build_args_from_spec(spec);
        assert!(args.iter().any(|x| x == "-std=c++20"));
        assert!(args.iter().any(|x| x == "-O2"));
        assert!(args.iter().any(|x| x == "-static"));
        assert!(args.iter().any(|x| x == "-static-libgcc"));
        assert!(args.iter().any(|x| x == "-static-libstdc++"));

        // 4. 真实执行一次编译命令：src/main.cpp → exe
        let proj = tmp_dir("proj");
        std::fs::create_dir_all(proj.join("src")).unwrap();
        std::fs::write(proj.join("src").join("main.cpp"), "int main(){return 0;}").unwrap();
        let out = proj.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let exe = out.join("app.exe");
        let status = std::process::Command::new(&gpp)
            .args(&args)
            .arg("-I")
            .arg(proj.join("src"))
            .arg(proj.join("src").join("main.cpp"))
            .arg("-o")
            .arg(&exe)
            .current_dir(&proj)
            .output();
        assert!(status.is_ok(), "g++ 应能启动");
        assert!(status.unwrap().status.success(), "用插件参数真实编译应成功");
        assert!(exe.exists(), "应产出 exe");
    }

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "webtoexe-orch-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // ---- 感知动作（只读）安全红线：越界 / 白名单 / 连读熔断 ----

    /// 只读动作越出项目根必须被拒绝（沙箱红线）。
    #[test]
    fn observe_action_rejects_out_of_root() {
        let dir = tmp_dir("observe-outside");
        std::fs::write(dir.join("inside.cpp"), b"int main(){}").unwrap();
        // read_file 越界：../ 跳出 root
        let err = observe_action(&dir, &BrainAction::ReadFile { path: "../outside.cpp".into() }).unwrap_err();
        assert!(matches!(err, OrchestratorError::PathInvalid(_)));
        // list_dir 越界
        let err2 = observe_action(&dir, &BrainAction::ListDir { path: "../../etc".into() }).unwrap_err();
        assert!(matches!(err2, OrchestratorError::PathInvalid(_)));
        // search_code 越界
        let err3 = observe_action(&dir, &BrainAction::SearchCode { path: "../../..".into(), pattern: "x".into() }).unwrap_err();
        assert!(matches!(err3, OrchestratorError::PathInvalid(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// run_test 非白名单命令 / node -e 任意执行必须拒绝（绝不任意 shell）。
    #[test]
    fn observe_run_test_rejects_non_whitelist() {
        let dir = tmp_dir("observe-run-test");
        // 系统级命令一律拒绝
        let err = observe_action(&dir, &BrainAction::RunTest { cmd: "rm -rf /".into() }).unwrap_err();
        assert!(matches!(err, OrchestratorError::ReadFailed(_)));
        // node -e 任意代码执行拒绝
        let err2 = observe_action(&dir, &BrainAction::RunTest { cmd: "node -e \"code\"".into() }).unwrap_err();
        assert!(matches!(err2, OrchestratorError::ReadFailed(_)));
        // cargo run（会执行任意程序）拒绝
        let err3 = observe_action(&dir, &BrainAction::RunTest { cmd: "cargo run".into() }).unwrap_err();
        assert!(matches!(err3, OrchestratorError::ReadFailed(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// list_dir / read_file 合法路径在项目根内能正常返回回灌文本。
    #[test]
    fn observe_read_inside_root_returns_text() {
        let dir = tmp_dir("observe-inside");
        std::fs::write(dir.join("inside.cpp"), b"int main(){return 0;}").unwrap();
        let read = observe_action(&dir, &BrainAction::ReadFile { path: "inside.cpp".into() }).unwrap();
        assert!(read.unwrap().contains("[read_file] inside.cpp"));
        let list = observe_action(&dir, &BrainAction::ListDir { path: ".".into() }).unwrap();
        assert!(list.unwrap().contains("inside.cpp"));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 连读护栏：同动作同目标连续 3 次允许，第 4 次熔断；换目标重新计数。
    #[test]
    fn read_guard_trips_after_limit() {
        let mut g = ReadGuard::new(3);
        assert!(!g.record("read_file:src/main.cpp"));
        assert!(!g.record("read_file:src/main.cpp"));
        assert!(!g.record("read_file:src/main.cpp"));
        assert!(g.record("read_file:src/main.cpp"), "第 4 次应熔断");
        // 换目标 → 重新计数
        assert!(!g.record("list_dir:src"));
        assert!(!g.record("read_file:src/main.cpp"), "换目标后重新计数");
    }

    /// ask_user 动作解析：options 走 camelCase（key/title/desc/phrase），desc 可缺省。
    #[test]
    fn parse_ask_user_action() {
        let text = r#"{
            "action": "ask_user",
            "question": "要命令行版还是图形界面版？",
            "options": [
                {"key": "cli", "title": "命令行", "phrase": "做命令行版"},
                {"key": "gui", "title": "图形界面", "desc": "深色现代 UI", "phrase": "做图形界面版"}
            ],
            "thought": "这个分支会实质改变实现，必须问"
        }"#;
        let action = parse_action(text).unwrap();
        match action {
            BrainAction::AskUser { ref question, ref options } => {
                assert_eq!(question, "要命令行版还是图形界面版？");
                assert_eq!(options.len(), 2);
                assert_eq!(options[0].key, "cli");
                assert_eq!(options[0].phrase, "做命令行版");
                assert_eq!(options[0].desc, "", "desc 缺省应为空串");
                assert_eq!(options[1].title, "图形界面");
                assert_eq!(options[1].desc, "深色现代 UI");
            }
            _ => panic!("应为 AskUser"),
        }
        // ask_user 既不是感知动作，也不该落到 execute_action
        assert!(!is_observe_action(&action));
        assert_eq!(action_kind(&action), "ask_user");
    }

    /// 挂起应答通道：resolve 送达返回 true；未知 id / 重复回传返回 false。
    #[test]
    fn resolve_ask_delivers_once() {
        // 先清掉可能残留的同名通道（测试间隔离）
        let id = new_ask_id();
        let (tx, _rx) = oneshot::channel::<String>();
        register_ask(&id, tx);
        assert!(resolve_ask(&id, "做图形界面版"), "首次回传应送达");
        assert!(!resolve_ask(&id, "做图形界面版"), "重复回传应返回 false");
        assert!(!resolve_ask("ask-不存在", "x"), "未知 id 应返回 false");

        // drop_ask 摘除后可再次 resolve 同名（无残留）
        let id2 = new_ask_id();
        let (tx2, _rx2) = oneshot::channel::<String>();
        register_ask(&id2, tx2);
        assert!(drop_ask(&id2).is_some());
        assert!(!resolve_ask(&id2, "y"), "已摘除的通道不应再送达");

        // ask_id 全局唯一且单调
        assert_ne!(new_ask_id(), new_ask_id());
    }

    /// 端到端复刻主脑 ask_user 的挂起-恢复链路：主循环 `select!` 挂起等待应答，
    /// 前端回传（走 `resolve_ask`，与 `resolve_ask_user` IPC 同一条路）送达后主循环即恢复。
    /// 与单测 `resolve_ask_delivers_once`（只验通道原语）不同，这里验的是**跨任务唤醒**：
    /// 挂起方与回传方是两个独立 task，且挂起方同时监视 200ms 超时——证明真会恢复、
    /// 而非被超时先抢走（否则说明 oneshot 与 registry 的并发语义有问题）。
    #[tokio::test]
    async fn ask_user_suspend_resume_end_to_end() {
        // 主脑侧：发 ask_user 前登记通道，随后挂起等待用户选择
        let id = new_ask_id();
        let (tx, rx) = oneshot::channel::<String>();
        register_ask(&id, tx);

        tokio::pin!(rx);
        let fut = async {
            tokio::select! {
                r = tokio::time::timeout(
                    std::time::Duration::from_millis(200),
                    rx,
                ) => Some(r),
                _ = tokio::time::sleep(std::time::Duration::from_millis(5000)) => None,
            }
        };

        // 前端侧：模拟用户在澄清面板点选后，经 IPC 回传所选选项的 phrase
        let id2 = id.clone();
        let resolver = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            resolve_ask(&id2, "做图形界面版")
        });

        // 主循环恢复：拿到用户选择（不是超时分支的 Closed 错误）
        match fut.await {
            Some(Ok(Ok(choice))) => assert_eq!(choice, "做图形界面版"),
            Some(Ok(Err(_))) => panic!("主循环应被用户回答唤醒，而非通道关闭"),
            Some(Err(_)) => panic!("200ms 内未收到用户回答——唤醒链路失效"),
            None => panic!("测试看门狗触发（不应发生）"),
        }
        assert!(resolver.await.unwrap(), "回传应报告送达成功");
        assert!(drop_ask(&id).is_none(), "恢复后注册表不应残留该通道");
    }

    /// 取消路径：主循环侧 `drop_ask` 摘除通道后，迟到的前端回传必须失败且不再唤醒任何人。
    #[tokio::test]
    async fn ask_user_drop_then_late_resolve_is_noop() {
        let id = new_ask_id();
        let (tx, rx) = oneshot::channel::<String>();
        register_ask(&id, tx);

        // 用户点了取消 → 主循环摘除通道（与 brain.rs 取消分支同构）
        assert!(drop_ask(&id).is_some());

        // 迟到的回传：应返回 false（无匹配挂起），且 Receiver 处于「发送端已丢弃」状态
        assert!(!resolve_ask(&id, "迟到的回答"));
        assert!(rx.await.is_err(), "摘除后 Receiver 应收到 Closed 错误");
    }

    /// Mock 编译：固定返回 ok。
    fn ok_compiler() -> impl Fn(&Path) -> CompileOutcome {
        |_| CompileOutcome::new(true, "")
    }

    /// Mock 编译：固定返回失败 + 指定 stderr。
    fn fail_compiler(stderr: &'static str) -> impl Fn(&Path) -> CompileOutcome {
        move |_| CompileOutcome::new(false, stderr)
    }

    #[test]
    fn parse_write_file_action() {
        let text = r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main(){}"}"#;
        let action = parse_action(text).unwrap();
        match action {
            BrainAction::WriteFile { path, content } => {
                assert_eq!(path, "src/main.cpp");
                assert_eq!(content, "int main(){}");
            }
            _ => panic!("应为 WriteFile"),
        }
    }

    #[test]
    fn parse_apply_patch_action() {
        let text = r#"{"action": "apply_patch", "path": "src/main.cpp", "search": "a();", "replace": "b();"}"#;
        let action = parse_action(text).unwrap();
        match action {
            BrainAction::ApplyPatch { path, search, replace } => {
                assert_eq!(path, "src/main.cpp");
                assert_eq!(search, "a();");
                assert_eq!(replace, "b();");
            }
            _ => panic!("应为 ApplyPatch"),
        }
    }

    #[test]
    fn parse_finish_action() {
        let text = r#"{"action": "finish", "message": "任务已完成"}"#;
        let action = parse_action(text).unwrap();
        match action {
            BrainAction::Finish { message } => assert_eq!(message, "任务已完成"),
            _ => panic!("应为 Finish"),
        }
    }

    #[test]
    fn parse_load_tool_action() {
        // V6.3：主脑输出 load_tool 元动作，Rust 拦截后加载插件全文
        let text = r#"{"action": "load_tool", "tool_id": "ffmpeg"}"#;
        let action = parse_action(text).unwrap();
        match action {
            BrainAction::LoadTool { ref tool_id } => assert_eq!(tool_id, "ffmpeg"),
            other => panic!("应为 LoadTool，实际 {other:?}"),
        }
        assert_eq!(action_kind(&action), "load_tool");
    }

    #[test]
    fn extract_thought_reads_field() {
        let text = r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main(){}", "thought": "先落 main 骨架"}"#;
        assert_eq!(extract_thought(text).as_deref(), Some("先落 main 骨架"));
    }

    #[test]
    fn extract_thought_missing_is_none() {
        // 旧契约无 thought：不阻塞，返回 None
        let text = r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main(){}"}"#;
        assert!(extract_thought(text).is_none());
    }

    #[test]
    fn extract_thought_blank_is_none() {
        let text = r#"{"action": "finish", "message": "ok", "thought": "   "}"#;
        assert!(extract_thought(text).is_none());
    }

    #[test]
    fn extract_thought_from_fenced_block() {
        // 主脑偶尔包了 ```json：同 sanitize 链路，仍能提取
        let text = "好的：\n```json\n{\"action\": \"apply_patch\", \"path\": \"a.cpp\", \"search\": \"x\", \"replace\": \"y\", \"thought\": \"修好编译错\"}\n```";
        assert_eq!(extract_thought(text).as_deref(), Some("修好编译错"));
    }

    #[test]
    fn extract_json_from_fenced_block() {
        let text = "好的，这是补丁：\n```json\n{\"action\": \"write_file\", \"path\": \"a.cpp\", \"content\": \"x\"}\n```\n请查收。";
        let json = extract_json(text).unwrap();
        let action = parse_action(json).unwrap();
        assert!(matches!(action, BrainAction::WriteFile { .. }));
    }

    #[test]
    fn extract_json_skips_string_braces() {
        // content 里含 { }，括号配对必须跳过字符串字面量
        let text = r#"{"action": "write_file", "path": "a.cpp", "content": "void f(){ int a = 1; }"}"#;
        let json = extract_json(text).unwrap();
        let action = parse_action(json).unwrap();
        match action {
            BrainAction::WriteFile { content, .. } => {
                assert!(content.contains("void f(){"));
            }
            _ => panic!("应为 WriteFile"),
        }
    }

    #[test]
    fn extract_json_rejects_no_json() {
        assert!(extract_json("没有 JSON 的普通文字").is_none());
    }

    // ---- Mock 数据：验证 write_file 能正确落盘 ----
    #[test]
    fn write_file_mock_lands_on_disk() {
        let dir = tmp_dir("write");
        let text = r##"{"action": "write_file", "path": "src/main.cpp", "content": "#include <iostream>\nint main() { std::cout << \"ok\" << std::endl; return 0; }\n"}"##;
        let action = parse_action(text).unwrap();
        execute_action(&dir, &action).unwrap();
        let written = std::fs::read_to_string(dir.join("src/main.cpp")).unwrap();
        assert!(written.contains("int main()"));
        assert!(written.contains("std::cout"));
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- Mock 数据：验证 apply_patch 能精准修改 ----
    #[test]
    fn apply_patch_mock_modifies_precisely() {
        let dir = tmp_dir("patch");
        // 先落盘一份带缩进的代码
        let original = "int main() {\n    int x = 1;\n    return 0;\n}\n";
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/main.cpp"), original).unwrap();

        // 主脑发补丁：search 用不同缩进（2 空格 vs 文件里 4 空格），验证容忍缩进差异
        let text = r#"{"action": "apply_patch", "path": "src/main.cpp", "search": "  int x = 1;", "replace": "  int x = 42;"}"#;
        let action = parse_action(text).unwrap();
        execute_action(&dir, &action).unwrap();

        let after = std::fs::read_to_string(dir.join("src/main.cpp")).unwrap();
        assert!(after.contains("int x = 42;"), "应替换为 42：{after}");
        assert!(!after.contains("int x = 1;"), "不应再保留旧值：{after}");
        // 其余部分保持不变
        assert!(after.contains("int main() {"));
        assert!(after.contains("return 0;"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn apply_patch_missing_search_fails() {
        let dir = tmp_dir("patchmiss");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/main.cpp"), "int x = 1;\n").unwrap();
        let text = r#"{"action": "apply_patch", "path": "src/main.cpp", "search": "float y", "replace": "float z"}"#;
        let action = parse_action(text).unwrap();
        let err = execute_action(&dir, &action).unwrap_err();
        assert!(matches!(err, OrchestratorError::PatchFailed(_)));
        // 失败不应改动文件
        assert_eq!(
            std::fs::read_to_string(dir.join("src/main.cpp")).unwrap(),
            "int x = 1;\n"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- 完整循环：write_file + 编译通过 ----
    #[test]
    fn run_loop_write_then_compile_ok() {
        let dir = tmp_dir("loop-ok");
        let text = r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main(){return 0;}"}"#;
        let compiler = ok_compiler();
        let mut model = |_fb: &str| -> Result<String, String> { unreachable!("编译通过不应再调主脑") };
        let outcome = run_loop(&dir, text, DEFAULT_MAX_TURNS, &compiler, &mut model).unwrap();
        assert!(outcome.finished);
        assert_eq!(outcome.turns_used, 1);
        assert_eq!(outcome.actions.len(), 1);
        assert_eq!(outcome.actions[0].kind, "write_file");
        assert!(dir.join("src/main.cpp").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- 完整循环：write_file 编译失败 → 主脑补丁 → 编译通过 ----
    #[test]
    fn run_loop_fail_then_patch_then_ok() {
        let dir = tmp_dir("loop-heal");
        let first = r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main( {\n"}"#;
        let patch = r#"{"action": "apply_patch", "path": "src/main.cpp", "search": "int main( {", "replace": "int main() {"}"#;

        // 第一轮编译失败，第二轮编译通过（AtomicUsize 使闭包保持 Fn）
        let calls = AtomicUsize::new(0);
        let compiler = |_r: &Path| {
            let n = calls.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                CompileOutcome::new(false, "main.cpp:1:6: error: expected ‘;’ before ‘}’ token\n")
            } else {
                CompileOutcome::new(true, "")
            }
        };
        let mut model = move |fb: &str| -> Result<String, String> {
            assert!(fb.contains("error:"), "清洗后的 stderr 应含 error: 行：{fb}");
            Ok(patch.to_string())
        };
        let outcome = run_loop(&dir, first, DEFAULT_MAX_TURNS, &compiler, &mut model).unwrap();
        assert!(outcome.finished);
        assert_eq!(outcome.turns_used, 2);
        assert_eq!(outcome.actions.len(), 2);
        assert_eq!(outcome.actions[1].kind, "apply_patch");
        let after = std::fs::read_to_string(dir.join("src/main.cpp")).unwrap();
        assert!(after.contains("int main() {"));
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- 熔断：max_turns 内一直失败（每轮不同错误，Guardian 不触发）→ MaxTurnsExceeded ----
    #[test]
    fn run_loop_max_turns_circuit_breaker() {
        let dir = tmp_dir("loop-fuse");
        let text = r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main( {"}"#;
        // 每轮返回不同的编译错误：Guardian 判定"非同一报错"不熔断，必须走到 max_turns 熔断
        let calls = AtomicUsize::new(0);
        let compiler = move |_r: &Path| {
            let n = calls.fetch_add(1, Ordering::SeqCst);
            CompileOutcome::new(false, format!("main.cpp:{}:6: error: e{n}", n + 1))
        };
        // 主脑每轮都返回 write_file（总能执行成功），编译却持续失败 → 循环必须走到 max_turns 熔断
        let mut model = |_fb: &str| -> Result<String, String> {
            Ok(r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main() {"}"#.to_string())
        };
        let err = run_loop(&dir, text, 3, &compiler, &mut model).unwrap_err();
        match err {
            OrchestratorError::MaxTurnsExceeded { turns } => assert_eq!(turns, 3),
            other => panic!("应为熔断错误，实际 {other:?}"),
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- Guardian 熔断：连续同一编译报错 2 次直接熔断（不等 max_turns）----
    #[test]
    fn run_loop_guardian_trips_on_same_error() {
        let dir = tmp_dir("loop-guardian");
        let text = r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main( {"}"#;
        // 每次编译失败返回**完全相同的** stderr → Guardian 识别为连续同一报错
        let compiler = fail_compiler("main.cpp:1:6: error: expected ‘;’ before ‘}’ token");
        let mut model = |_fb: &str| -> Result<String, String> {
            Ok(r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main() {"}"#.to_string())
        };
        // 第 2 轮同一编译错误即熔断，远早于 DEFAULT_MAX_TURNS(8)
        let err = run_loop(&dir, text, DEFAULT_MAX_TURNS, &compiler, &mut model).unwrap_err();
        match err {
            OrchestratorError::GuardianTripped(msg) => {
                assert!(msg.contains("连续 2 次"), "应提示连续同一报错熔断：{msg}");
            }
            other => panic!("应为 Guardian 熔断，实际 {other:?}"),
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- Guardian 单元：不同错误不熔断 / record_success 清零 ----
    #[test]
    fn guardian_distinguishes_errors_and_resets() {
        let mut g = Guardian::new(2);
        // 第一次 e1：不熔断
        assert!(!g.record_failure("e1".into()));
        assert_eq!(g.streak(), 1);
        // 换 e2：重置为 1，不熔断
        assert!(!g.record_failure("e2".into()));
        assert_eq!(g.streak(), 1);
        // 再 e2：连续第 2 次 → 熔断
        assert!(g.record_failure("e2".into()));
        assert_eq!(g.streak(), 2);
        // 成功清零
        g.record_success();
        assert_eq!(g.streak(), 0);
    }

    // ---- guardian_compile_key：同一 stderr 稳定，不同 stderr 不同 ----
    #[test]
    fn guardian_compile_key_stable_for_same_error() {
        let stderr = "src/main.cpp:12:5: error: ‘x’ was not declared\n";
        let k1 = guardian_compile_key(stderr);
        let k2 = guardian_compile_key(stderr);
        assert_eq!(k1, k2);
        // 同一处错误仅行号列号/消息不同 → 键不同
        let other = "src/main.cpp:20:3: error: ‘y’ was not declared\n";
        assert_ne!(k1, guardian_compile_key(other));
        // 无结构化 error: 行 → 回退 clean_stderr（仍非空、稳定）
        let bare = "g++ 启动失败：No such file\n";
        assert_eq!(guardian_compile_key(bare), guardian_compile_key(bare));
    }

    // ---- extract_compile_errors：GCC/MinGW 三种格式 ----
    #[test]
    fn extract_compile_errors_parses_gcc_formats() {
        let stderr = "src/main.cpp:12:5: error: ‘x’ was not declared in this scope\n\
                      src/main.cpp:10: error: expected ‘;’ before ‘}’\n\
                      src/main.cpp: error: missing include\n";
        let errors = extract_compile_errors(stderr);
        assert_eq!(errors.len(), 3);
        assert_eq!(errors[0].file, "src/main.cpp");
        assert_eq!(errors[0].line, Some(12));
        assert_eq!(errors[0].column, Some(5));
        assert!(errors[0].message.contains("was not declared"));
        assert_eq!(errors[1].line, Some(10));
        assert_eq!(errors[1].column, None);
        assert!(errors[1].message.contains("expected"));
        assert_eq!(errors[2].line, None);
        assert!(errors[2].message.contains("missing include"));
    }

    // ---- execute_agent_action：write_file 落盘 ----
    #[test]
    fn execute_agent_write_file_lands_and_reports() {
        let dir = tmp_dir("agent-write");
        let json = r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main() { return 0; }"}"#;
        let r = execute_agent_action(&dir, json).unwrap();
        assert!(r.ok);
        assert_eq!(r.kind, "write_file");
        assert_eq!(r.path.as_deref(), Some("src/main.cpp"));
        assert!(dir.join("src/main.cpp").is_file());
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- execute_agent_action：apply_patch 唯一命中 → 替换成功 ----
    #[test]
    fn execute_agent_apply_patch_unique_hit() {
        let dir = tmp_dir("agent-patch");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/main.cpp"), "int main() {\n    int x = 1;\n    return 0;\n}\n").unwrap();
        // 主脑 search 用不同缩进（2 空格）→ 模糊匹配唯一命中 → 替换
        let json = r#"{"action": "apply_patch", "path": "src/main.cpp", "search": "  int x = 1;", "replace": "  int x = 42;"}"#;
        let r = execute_agent_action(&dir, json).unwrap();
        assert!(r.ok, "应命中并替换：{:?}", r.error);
        assert_eq!(r.kind, "apply_patch");
        let after = std::fs::read_to_string(dir.join("src/main.cpp")).unwrap();
        assert!(after.contains("int x = 42;"));
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- execute_agent_action：apply_patch 不唯一 → 返回错误详情（不抛错）----
    #[test]
    fn execute_agent_apply_patch_ambiguous_returns_detail() {
        let dir = tmp_dir("agent-ambig");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        // 同一片段出现两次 → 去除空白后命中 2 处 → AMBIGUOUS
        std::fs::write(dir.join("src/main.cpp"), "int a = 1;\nint a = 1;\n").unwrap();
        let json = r#"{"action": "apply_patch", "path": "src/main.cpp", "search": "int a = 1;", "replace": "int a = 2;"}"#;
        let r = execute_agent_action(&dir, json).unwrap();
        assert!(!r.ok, "应返回失败结果而非抛错");
        let err = r.error.expect("失败应带 error 详情");
        assert_eq!(err.code, "AMBIGUOUS");
        assert!(err.detail.contains("命中 2 处"), "详情应含命中次数：{}", err.detail);
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- execute_agent_action：finish 返回消息 ----
    #[test]
    fn execute_agent_finish_returns_message() {
        let dir = tmp_dir("agent-finish");
        let json = r#"{"action": "finish", "message": "任务已完成"}"#;
        let r = execute_agent_action(&dir, json).unwrap();
        assert!(r.ok);
        assert_eq!(r.kind, "finish");
        assert_eq!(r.message.as_deref(), Some("任务已完成"));
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- execute_agent_action：坏 JSON → Err（AI_PROTOCOL_ERROR 语义）----
    #[test]
    fn execute_agent_bad_json_errors() {
        let dir = tmp_dir("agent-badjson");
        let err = execute_agent_action(&dir, "{action: write_file, path: x}").unwrap_err();
        assert!(matches!(err, OrchestratorError::JsonParse(_) | OrchestratorError::NoJson));
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- finish 动作直接结束 ----
    #[test]
    fn run_loop_finish_immediately() {
        let dir = tmp_dir("loop-finish");
        let text = r#"{"action": "finish", "message": "任务已完成"}"#;
        let compiler = ok_compiler();
        let mut model = |_fb: &str| -> Result<String, String> { unreachable!("finish 不应再调主脑") };
        let outcome = run_loop(&dir, text, DEFAULT_MAX_TURNS, &compiler, &mut model).unwrap();
        assert!(outcome.finished);
        assert_eq!(outcome.message, "任务已完成");
        assert_eq!(outcome.actions.len(), 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- clean_stderr：只留 error: 行，去掉 note ----
    #[test]
    fn clean_stderr_keeps_errors_drops_notes() {
        let raw = "main.cpp:1:1: error: expected ‘;’\n main.cpp:1:1: note: something\nmain.cpp:2:2: error: undeclared\n";
        let cleaned = clean_stderr(raw);
        assert!(cleaned.contains("error: expected ‘;’"));
        assert!(cleaned.contains("error: undeclared"));
        assert!(!cleaned.contains("note:"));
    }

    // ---- 循环内轮次计数递增 ----
    #[test]
    fn run_loop_turn_counter_increments() {
        let dir = tmp_dir("loop-count");
        let first = r#"{"action": "write_file", "path": "src/main.cpp", "content": "x"}"#;
        let patch = r#"{"action": "apply_patch", "path": "src/main.cpp", "search": "x", "replace": "y"}"#;
        let counter = AtomicUsize::new(0);
        let compiler = |_r: &Path| {
            let n = counter.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                CompileOutcome::new(false, "error: e1")
            } else {
                CompileOutcome::new(true, "")
            }
        };
        let mut model = |_fb: &str| -> Result<String, String> { Ok(patch.to_string()) };
        let outcome = run_loop(&dir, first, DEFAULT_MAX_TURNS, &compiler, &mut model).unwrap();
        assert_eq!(outcome.turns_used, 2);
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- 真实案例：解析用户提供的标准 write_file JSON ----
    #[test]
    fn parse_real_case_include_iostream() {
        // 与用户提供的真实主脑返回一致：path=src/main.cpp，content 含 #include <iostream>
        let text = r##"{"action": "write_file", "path": "src/main.cpp", "content": "#include <iostream>\nint main() { std::cout << \"主脑协议成功\" << std::endl; return 0; }\n"}"##;
        let action = parse_action(text).unwrap();
        match action {
            BrainAction::WriteFile { path, content } => {
                assert_eq!(path, "src/main.cpp");
                assert!(content.contains("#include <iostream>"));
                assert!(content.contains("int main()"));
            }
            other => panic!("应为 WriteFile，实际 {other:?}"),
        }
    }

    // ---- 真实案例集成：写入 src/main.cpp → 真实 g++ 编译 → 产出 exe ----
    // 这是「主脑架构彻底成功」的验收点：只要本机有 g++，就必须跑通。
    // 工具链缺失时跳过（CI / 无 MinGW 环境不阻塞 cargo test）。
    #[test]
    fn brain_build_real_case_compiles_exe() {
        let Some(_gpp) = find_gpp() else {
            eprintln!("[skip] 本机无 g++，跳过真实编译集成测试");
            return;
        };
        let dir = tmp_dir("realcase");
        let text = r##"{"action": "write_file", "path": "src/main.cpp", "content": "#include <iostream>\nint main() { std::cout << \"主脑协议成功\" << std::endl; return 0; }\n"}"##;
        let mut model = |_fb: &str| -> Result<String, String> {
            unreachable!("编译通过不应再调主脑")
        };
        let result = brain_build(&dir, text, DEFAULT_MAX_TURNS, &mut model)
            .expect("真实案例应构建成功");
        assert!(result.compile_ok);
        // 源码已写入
        let written = std::fs::read_to_string(dir.join("src/main.cpp")).unwrap();
        assert!(written.contains("#include <iostream>"));
        assert!(written.contains("主脑协议成功"));
        // exe 已产出
        let exe = result
            .exe_path
            .clone()
            .expect("编译通过应产出 exe");
        assert!(exe.is_file(), "exe 应存在：{}", exe.display());
        // 日志含 [编译] 成功
        assert!(
            result.log.iter().any(|l| l.contains("[编译] 成功")),
            "日志应含 [编译] 成功：{:?}",
            result.log
        );
        // 产物命名符合 product_name 约定
        let name = crate::builder::product_name(&dir);
        assert_eq!(exe.file_name().unwrap().to_string_lossy(), format!("{name}.exe"));
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- 真实 e2e：task_root（.wte-tasks/<uuid>，无 meta.json）+ 项目根有中文 title ----
    // 主脑流程产物名必须以**项目根** meta.title 为准（中文需求名），而非 task_root 目录名（UUID）。
    // 这是「产物列表全是英文数字」修复的最终验收点。
    #[test]
    fn gpp_build_uses_project_root_meta_title() {
        let Some(_gpp) = find_gpp() else {
            eprintln!("[skip] 本机无 g++，跳过真实编译集成测试");
            return;
        };
        let base = std::env::temp_dir().join(format!(
            "wte_meta_title_e2e_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        // 项目根：.wte/meta.json 带中文需求 title（含自动时间戳后缀，应剥离）
        let proj = base.join("proj_1794555456");
        std::fs::create_dir_all(proj.join(".wte")).unwrap();
        std::fs::write(
            proj.join(".wte/meta.json"),
            r#"{"projectId":"t","name":"数字看板","title":"数字看板_20261112_1544","dir":"proj_1794555456","template":"cpp","version":"v0.1.0","createdAt":0,"entryFile":"main.cpp","root":""}"#,
        )
        .unwrap();
        // task_root = 项目根/.wte-tasks/<uuid>，无 .wte/meta.json
        let task_root = proj
            .join(".wte-tasks")
            .join("8388a617-b3bd-44ad-8107-9f25fabb5afe");
        std::fs::create_dir_all(task_root.join("src")).unwrap();
        std::fs::write(
            task_root.join("src/main.cpp"),
            "#include <iostream>\nint main() { std::cout << \"hi\" << std::endl; return 0; }\n",
        )
        .unwrap();

        let outcome = gpp_build(&task_root);
        assert!(outcome.ok, "真实 g++ 编译应成功：{}", outcome.stderr);
        let exe = outcome.exe_path.expect("编译通过应产出 exe");
        // 产物名 = 项目根中文 title（剥离 _20261112_1544 时间戳），而非 UUID/task_root 目录名
        assert_eq!(
            exe.file_name().unwrap().to_string_lossy(),
            "数字看板.exe",
            "产物名应为项目根中文需求名，实际：{}",
            exe.file_name().unwrap().to_string_lossy()
        );
        assert!(exe.is_file());
        let _ = std::fs::remove_dir_all(&base);
    }

    // ---- 真实失败案例：坏 JSON 不崩溃，统一映射 AI_PROTOCOL_ERROR ----
    #[test]
    fn malformed_json_maps_to_protocol_error() {
        // 少括号：无法解析 → 不应 panic，而应带码返回
        let err = parse_action(r#"{"action": "write_file", "path": "src/main.cpp", "content": "int x = 1;"#)
            .unwrap_err();
        let app_err = AppError::from(err);
        assert_eq!(app_err.code, "AI_PROTOCOL_ERROR");
    }

    // ---- 畸形输入：```json 代码块 + 中文引号 + 尾随逗号 → 仍能解析 ----
    #[test]
    fn sanitize_recovers_markdown_and_curly_quotes() {
        // 主脑偶发输出：```json 围栏 + 中文引号 + 对象末尾多余逗号
        let text = "好的：\n```json\n{\u{201C}action\u{201D}: \"write_file\", \"path\": \"src/main.cpp\", \"content\": \"int main(){return 0;}\",}\n```\n请查收。";
        let action = parse_action(text).unwrap();
        assert!(matches!(action, BrainAction::WriteFile { .. }));
    }

    // ---- build_brain_user_prompt：首轮无反馈 / 后续带 stderr ----
    #[test]
    fn brain_user_prompt_first_round_and_feedback() {
        let first = build_brain_user_prompt("写一个贪吃蛇", None);
        assert!(first.contains("写一个贪吃蛇"));
        assert!(first.contains("write_file"));
        let second = build_brain_user_prompt("写一个贪吃蛇", Some("main.cpp:3:5: error: ‘x’ was not declared"));
        assert!(second.contains("g++ 编译失败"));
        assert!(second.contains("error: ‘x’"));
    }
}
