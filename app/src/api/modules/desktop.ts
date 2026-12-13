// desktop 域 IPC（由 invoke.ts 聚合为统一的 api 对象）。
import { invoke } from "@tauri-apps/api/core";
import type { BookExtractResult, ChordResult, ClickResult, ClipboardResult, DesktopActDto, DesktopFindDto, DesktopLookDto, DesktopSnapshotDto, DragResult, EverythingResult, ForegroundResult, KeyResult, PointResult, SizeResult, SnapshotFileContent, TailscaleStatus, UpscaleResult, WindowPixels } from "../types";
export const desktopApi = {
/** V8.0 Agent Reach · 更新/设置已安装 API 插件的密钥（DPAPI 加密落盘，幂等） */
  apiKeySet: (pluginId: string, apiKey: string) =>
    invoke<{ ok: boolean }>("api_key_set", { pluginId, apiKey }),
/** V8.0 Agent Reach · 清除已安装 API 插件的密钥（卸载时调用，幂等） */
  apiKeyClear: (pluginId: string) =>
    invoke<{ ok: boolean }>("api_key_clear", { pluginId }),
/**
   * OS 级移动/重命名（跨盘符）。全路径拦截：系统目录 / 项目骨架一律拒绝。
   * projectRoot 为空时仅允许在用户目录与临时目录内操作。
   */
  osMoveFile: (src: string, dst: string, projectRoot?: string) =>
    invoke<{ ok: boolean; src: string; dst: string }>("os_move_file", {
      src,
      dst,
      projectRoot: projectRoot ?? null,
    }),
/** 检查点（M1-D）：列出每轮 AI 重写前的自动快照（旧→新） */
  listSnapshots: (root: string) =>
    invoke<Array<{ round: number; tsMs: number; files: string[] }>>("list_snapshots", { root }),
/** 回到第 N 轮：还原该轮快照的文件并删除该轮及更新轮的快照 */
  rollbackSnapshot: (root: string, round: number) =>
    invoke<string[]>("rollback_snapshot", { root, round }),
/** Diff 审阅：读取某轮快照里的单个文件内容（present=false 表示该轮还没有此文件） */
  readSnapshotFile: (root: string, round: number, path: string) =>
    invoke<SnapshotFileContent>("read_snapshot_file", { root, round, path }),
/** 构建成功后清理全部检查点快照 */
  clearSnapshots: (root: string) => invoke<boolean>("clear_snapshots", { root }),
/** 模块四 · 独立窗口像素探针：给一个 pid 抓一次窗口，判定空白/黑屏/白屏 */
  captureWindowPixels: (pid: number) => invoke<WindowPixels>("capture_window_pixels", { pid }),
/** 【系统排查 · ps/reg 打通】进程列表（只读，不审批；返回 ToolHelp32 快照） */
  psList: () =>
    invoke<{
      ok: boolean;
      count: number;
      items: Array<{ pid: number; ppid: number; name: string; threads: number; memory: number }>;
    }>("ps_list"),
/** 【系统排查】终止进程（走安全审批网关；PID+镜像名由 psList 提供，后端比对防 PID 复用误杀） */
  psKill: (pid: number, name?: string) =>
    invoke<{ ok: boolean; pid: number; name?: string | null; killed: boolean }>("ps_kill", {
      pid,
      name: name ?? null,
    }),
/** 【系统排查】读取注册表键值（只读，不审批；path 如 "HKCU\\Software\\...\\Value"） */
  regRead: (path: string) =>
    invoke<{
      ok: boolean;
      path: string;
      values: Array<{ name: string; type: number; value: string }>;
    }>("reg_read", { path }),
/** 查系统是否已安装指定软件（注册表 Uninstall 键遍历，只读、不审批）——「操作桌面软件」可靠第一步 */
  softwareFind: (name: string) =>
    invoke<{
      found: boolean;
      matches: Array<{
        displayName: string;
        displayVersion: string;
        installLocation: string;
        publisher: string;
        uninstallKey: string;
      }>;
    }>("software_find", { name }),
/** 枚举本机所有已安装软件（query 空=全部；非空=模糊匹配）——「一键列出已装软件 + 勾选」用，只读、不审批 */
  softwareList: (query?: string, limit?: number) =>
    invoke<{
      found: boolean;
      matches: Array<{
        displayName: string;
        displayVersion: string;
        installLocation: string;
        publisher: string;
        uninstallKey: string;
      }>;
    }>("software_list", { query: query ?? null, limit: limit ?? null }),
/** 列用户已知目录（Desktop/Pictures/Documents/Downloads）文件——素材定位用（只读、白名单限定，不受项目根沙箱限制） */
  listUserDir: (dir?: string, pattern?: string, limit?: number) =>
    invoke<{
      dir: string;
      path: string;
      entries: Array<{ name: string; path: string; size: number; isDir: boolean }>;
      truncated: boolean;
    }>("list_user_dir", { dir, pattern, limit }),
/** G02 桌面动作验证：动作前后截图按区域比对像素变化（rect = [x,y,w,h]） */
  verifyDesktopAction: (
    before: string,
    after: string,
    rect?: number[] | null,
    tolerance?: number,
  ) =>
    invoke<{ changed: boolean; ratio: number; reason: string }>("verify_desktop_action", {
      before,
      after,
      rect: rect ?? null,
      tolerance: tolerance ?? null,
    }),
/** V8.3 眼 · UIA 语义快照：读窗口无障碍树，返回带 ref 的语义节点（只读）。
   * V9.4：windowId 钉窗口消歧（多命中必报 AMBIGUOUS_TARGET）；rootRef 只取该 ref 子树（区域钻取）。 */
  desktopSnapshot: (app?: string, skeleton?: boolean, windowId?: number, rootRef?: string) =>
    invoke<DesktopSnapshotDto>("desktop_snapshot", {
      app: app ?? null,
      skeleton: skeleton ?? false,
      windowId: windowId ?? null,
      rootRef: rootRef ?? null,
    }),
/** V8.3 眼 · 按名称查找语义节点（只读） */
  desktopFind: (name: string, app?: string) =>
    invoke<DesktopFindDto>("desktop_find", { name, app: app ?? null }),
/** V8.3 手 · 按 ref 点击（底层；P2 接安全门后由工具层调用）。V9.4：waitMs 动作后等待观察界面变化 */
  desktopClickRef: (reference: string, waitMs?: number) =>
    invoke<DesktopActDto>("desktop_click_ref", { reference, waitMs: waitMs ?? null }),
/** V8.3 手 · 按 ref 输入文本（底层；P2 接安全门后由工具层调用）。V9.4：waitMs 动作后等待 */
  desktopTypeRef: (reference: string, text: string, waitMs?: number) =>
    invoke<DesktopActDto>("desktop_type_ref", { reference, text, waitMs: waitMs ?? null }),
/** V9.4 手 · 按 ref 模式动作：toggle/expand/collapse/select（复选框/树节点/列表项），走安全门 */
  desktopActRef: (reference: string, action: string, waitMs?: number) =>
    invoke<DesktopActDto>("desktop_act_ref", { reference, action, waitMs: waitMs ?? null }),
/** V8.6 眼 · 看图：截图（或指定图片）→ 视觉模型 → 界面文字 + 控件坐标 */
  desktopLook: (imagePath?: string, question?: string) =>
    invoke<DesktopLookDto>("desktop_look", {
      imagePath: imagePath ?? null,
      question: question ?? null,
    }),
/** 在右栏矩形内挂载（或切换站点）子 Webview；physical=true 时 x/y/width/height 为窗口客户区**物理像素**；visible=启动屏/弹窗闸门（false 时原生层直接隐藏创建） */
  mountWebChat: (
    siteId: string | undefined,
    x: number,
    y: number,
    width: number,
    height: number,
    themeMode?: "dark" | "light" | "kid" | "off",
    visible?: boolean,
    physical?: boolean,
  ) =>
    invoke<{ ok: boolean; existed: boolean; siteId: string; url: string }>("mount_web_chat", {
      siteId: siteId ?? null,
      x,
      y,
      width,
      height,
      themeMode: themeMode ?? null,
      visible: visible ?? null,
      physical: physical ?? null,
    }),
/** 仅更新子 Webview 矩形（右栏缩放时调用）；physical=true 时入参为物理像素；返回回读的**实际**矩形（含位置，同口径），用于判断是否真正落地 */
  setWebChatBounds: (x: number, y: number, width: number, height: number, physical?: boolean) =>
    invoke<{
      ok: boolean;
      mounted: boolean;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
    }>("set_web_chat_bounds", {
      x,
      y,
      width,
      height,
      physical: physical ?? null,
    }),
/** 显示/隐藏子 Webview（打开弹窗或离开工作台时隐藏，页面状态保留） */
  setWebChatVisible: (visible: boolean) =>
    invoke<{ ok: boolean; mounted: boolean; visible?: boolean }>("set_web_chat_visible", { visible }),
/** 刷新右侧 AI 网页（内容空白/半截时手动重载） */
  reloadWebChat: () => invoke<{ ok: boolean; mounted: boolean }>("reload_web_chat"),
/** 强制重新注入网页桥接脚本（不清空对话），RPA 选择器失效时一键救场 */
  reinjectWebBridge: () => invoke<{ ok: boolean; mounted: boolean; error?: string }>("reinject_web_bridge"),
/** 降级切站前清空网页输入框（防止上一个站点的残留文本） */
  clearWebInput: () => invoke<{ ok: boolean; mounted: boolean; error?: string }>("clear_web_input"),
/**
   * 网页输入框接管开关：开启后，用户在网页 AI 输入框手动发送会先被拦下，
   * 由平台完成需求分析/技能挂载后再把「协议 + 原话」统一发出。
   * 专业模式挂载时开启；开发者模式 / 未挂载时关闭。
   */
  setWebTakeover: (enabled: boolean) =>
    invoke<{ ok: boolean; mounted: boolean; enabled?: boolean; error?: string }>(
      "set_web_takeover",
      { enabled },
    ),
/** 平台处理结束（发送 / 不发送 / 失败）后释放网页输入框的等待锁，允许发下一条 */
  releaseWebSubmitHold: () =>
    invoke<{ ok: boolean; mounted: boolean; error?: string }>("release_web_submit_hold"),
/** OS 级鼠标拖拽（拟人轨迹）：用于滑块验证码，仍走安全审批 */
  computerDrag: (x1: number, y1: number, x2: number, y2: number, durationMs?: number) =>
    invoke<DragResult>("computer_drag", {
      x1,
      y1,
      x2,
      y2,
      durationMs: durationMs ?? null,
    }),
/** OS 级点击（SendInput 物理点击）：Rust 先弹安全审批，允许后才执行 */
  computerClick: (x: number, y: number, button: "left" | "right" | "middle" = "left") =>
    invoke<ClickResult>("computer_click", { x, y, button }),
/** OS 级文本输入（SendInput Unicode，不依赖剪贴板）：走安全审批 */
  computerTypeText: (text: string) => invoke<KeyResult>("computer_type_text", { text }),
/** OS 级单键按下（enter / tab / esc / f5 …）：走安全审批 */
  computerKeyPress: (key: string) => invoke<KeyResult>("computer_key_press", { key }),
/** OS 级组合键（["ctrl","shift","t"]）：走安全审批 */
  computerKeyChord: (keys: string[]) => invoke<ChordResult>("computer_key_chord", { keys }),
/** OS 级滚轮（dx 横向 / dy 纵向）：走安全审批 */
  computerMouseScroll: (dx: number, dy: number) =>
    invoke<KeyResult>("computer_mouse_scroll", { dx, dy }),
/** OS 级窗口前置（按标题子串匹配）：走安全审批 */
  computerForegroundWindow: (titleContains: string) =>
    invoke<ForegroundResult>("computer_foreground_window", { titleContains }),
/** OS 级剪贴板写入（Rust 原生 API，不受焦点/CSP 影响）：走安全审批 */
  computerClipboardWrite: (text: string) =>
    invoke<ClipboardResult>("computer_clipboard_write", { text }),
/** 只读：当前鼠标位置（主屏物理像素） */
  computerMouseLocation: () => invoke<PointResult>("computer_mouse_location"),
/** 只读：主屏分辨率（主屏物理像素） */
  computerMainDisplaySize: () => invoke<SizeResult>("computer_main_display_size"),
/** Craft 像素裁图：把前端 canvas 裁切得到的 PNG（base64 data URI）弹「另存为」写盘 */
  savePixelPng: (dataUri: string, defaultName?: string) =>
    invoke<{ saved: boolean; path?: string }>("save_pixel_png", {
      dataUri,
      defaultName: defaultName ?? null,
    }),
/** 截图转代码：把本地图片经 RPA 注入网页附件框并自动发送指令 */
  sendWebImage: (imagePath: string, prompt?: string) =>
    invoke<{ ok: boolean; fileName: string; bytes: number }>("send_web_image", {
      imagePath,
      prompt: prompt ?? null,
    }),
/** 🧩 儿童物品拆解：直连识图模型（走 API 通道，不进网页），返回说明 + SVG 图解文本 */
  kidDisassemble: (imagePath: string, prompt?: string) =>
    invoke<string>("kid_disassemble", {
      imagePath,
      prompt: prompt ?? null,
    }),
/** 自愈：提取网页精简 DOM（web-ai-dom 事件回传） */
  extractWebDom: () => invoke<{ ok: boolean }>("extract_web_dom"),
/** 自愈：关闭右侧网页 webview（下次挂载按新选择器重建） */
  closeWebChat: () => invoke<{ ok: boolean }>("close_web_chat"),
/** 手动兜底：读取系统剪贴板并提取 C++ 代码（中栏「从剪贴板读取代码」） */
  readClipboardCode: () => invoke<{ code: string; bytes: number }>("read_clipboard_code"),
/** 剪贴板侦测开关（V9 功能③）：默认关；打开后后端才启动序列号侦测线程 */
  clipboardWatchSet: (enabled: boolean) => invoke<boolean>("clipboard_watch_set", { enabled }),
/** 剪贴板侦测范围（V9.0）：off / code / code_url / all */
  clipboardModeGet: () => invoke<string>("clipboard_mode_get"),
/** 设置侦测范围并落盘（只影响识别类型，不改总开关） */
  clipboardModeSet: (mode: string) => invoke<string>("clipboard_mode_set", { mode }),
/**
   * 手动/自动兜底：让网页桥接立即全页扫描代码块并通过 web-ai-code 回传。
   * @param skipValidate true = 跳过桥接的完整性校验（已知代码被截断时用，否则桥接会拒收，
   *   自动兜底永远抓不到东西）；false/缺省 = 保留校验（不确定是否完整时用）。
   */
  forceExtractWebCode: (skipValidate = false) =>
    invoke<{ ok: boolean }>("force_extract_web_code", { skipValidate }),
/** book-to-skill 抽取：PDF/EPUB/DOCX/HTML/TXT → 章节文件，返回章节索引，供按需读取。 */
  bookExtract: (path: string, outDir?: string) =>
    invoke<BookExtractResult>("book_extract", { path, outDir: outDir ?? null }),
/** Everything 文件名/路径搜索（需要 es.exe；毫秒级、只读）。 */
  everythingSearch: (query: string, limit?: number) =>
    invoke<EverythingResult>("everything_search", { query, limit: limit ?? null }),
/** Upscayl 本地 AI 放大（调用 realesrgan-ncnn-vulkan，图片不出本机）。 */
  upscaleImage: (input: string, output?: string, scale?: number, model?: string) =>
    invoke<UpscaleResult>("upscale_image", {
      input,
      output: output ?? null,
      scale: scale ?? null,
      model: model ?? null,
    }),
/** Tailscale 只读状态（BackendState / 本机 IP / 节点在线数）。 */
  tailscaleStatus: () => invoke<TailscaleStatus>("tailscale_status"),
/** 读取当前网页聊天 Webview 的真实 URL（Scrapling 兜底抓「当前页」用；未挂载返回空串） */
  getWebChatUrl: () => invoke<string>("get_web_chat_url"),
/** 记忆管理 Agent：删除一条用户偏好，返回剩余条数 */
  memoryRemovePref: (key: string) => invoke<number>("memory_remove_pref", { key }),
/** 记忆管理 Agent：删除一条踩坑修复，返回剩余条数 */
  memoryRemoveFix: (error: string) => invoke<number>("memory_remove_fix", { error }),
/** 记忆管理 Agent：删除一条环境经验（按库名），返回剩余条数 */
  memoryRemoveEnv: (lib: string) => invoke<number>("memory_remove_env", { lib }),
};
