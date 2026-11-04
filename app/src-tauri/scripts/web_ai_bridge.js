// WebToExe 网页桥接脚本（多站点注入）
// 职责：
// 1) 按当前域名读取 window.__WTE_ADAPTERS__ 中的站点规则，观察回复容器的文本；
// 2) 容器文本静默 3 秒判定本轮生成结束，用 innerText + 代码围栏正则提取完整代码块；
// 3) 通过 Tauri 事件 web-ai-code / web-ai-status 回传主窗口（依赖 capabilities/web-chat.json）；
// 4) 暴露 __WTE_BRIDGE__.sendPrompt / sendPromptParts / sendPromptWithFile 供 Rust eval 调用。
;(function () {
  "use strict";
  if (window.__WTE_BRIDGE__) return;

  const QUIET_MS = /(^|\.)doubao\.com$/i.test(location.hostname || "") ? 5000 : 3000;
  const BASELINE_MS = 3000;   // 页面历史渲染完成后建立基线，避免把旧代码当成新输出
  const MAX_PART_CHARS = 2000; // 分段发送时每段的最大字符数（保守值：输入框字数限制通常在 2000 上下）
  const PART_WAIT_MS = 30000;  // 分段发送后等待网页开始响应/完成的上限
  const TICK_MIN_MS = 150;     // tick 最小间隔，避免 MutationObserver 高频回调重复读取 innerText
  const MAX_INCOMPLETE_RETRY = 10; // 静默后代码仍不配平时，最多再等 10 个 3 秒周期
  const MAX_EMPTY_STREAK = 3;      // 连续 3 次静默都没抓到代码块 → 熔断，不再死循环重试
  const PREVIEW_CHARS = 30;        // 日志里附带的抓取内容预览长度

  /** 当前站点输入框可安全承载的字符数；站点未配置时退到全局保守值 */
  function inputCap() {
    return SITE && SITE.max_input_chars > 0 ? SITE.max_input_chars : MAX_PART_CHARS;
  }

  /** 每段正文的上限：给「第 i/n 段」前缀留出余量，避免正文+前缀一起超限 */
  const PART_PREFIX_RESERVE = 100;
  const MIN_PART_CHARS = 200;
  function partChunkSize() {
    const base = Math.max(MIN_PART_CHARS, inputCap() - PART_PREFIX_RESERVE);
    // 检测到输入框截断后会增大 splitDepth，按 1/2、1/4 缩小每段长度重试
    const depth = Math.max(0, Math.min(splitDepth, 2));
    return Math.max(MIN_PART_CHARS, Math.floor(base / (1 << depth)));
  }

  // ---------- 站点适配器 ----------

  const ADAPTERS = (window.__WTE_ADAPTERS__ && window.__WTE_ADAPTERS__.sites) || [];

  /** 按当前域名匹配站点；找不到时退回配置中的第一个站点 */
  function resolveSite() {
    const host = String(location.hostname || "").toLowerCase();
    const matched = ADAPTERS.filter(function (s) {
      return (s.hosts || []).some(function (h) {
        const v = String(h).toLowerCase();
        return host === v || host.endsWith("." + v);
      });
    })[0];
    return matched || ADAPTERS[0] || null;
  }

  const SITE = resolveSite();

  function siteName() {
    return SITE && SITE.name ? SITE.name : "网页";
  }

  function selectAll(selector) {
    if (!selector) return [];
    try {
      return Array.from(document.querySelectorAll(selector));
    } catch (e) {
      return [];
    }
  }

  /**
   * 按逗号分组依次尝试选择器，返回第一组有可见结果的元素。
   * adapters.json 中越具体的规则越靠前，通配的 textarea 放最后。
   */
  function bySelector(selector, extraFilter) {
    const groups = String(selector || "")
      .split(",")
      .map(function (s) { return s.trim(); })
      .filter(Boolean);
    for (let i = 0; i < groups.length; i++) {
      const list = selectAll(groups[i]).filter(visible);
      const picked = extraFilter ? list.filter(extraFilter) : list;
      if (picked.length) return picked;
    }
    return [];
  }

  /** 回复区域选择器失效时只告警一次（站点改版换类名是常态，不算故障） */
  let selectorWarned = false;
  /** reply_selector 首次未命中的时间戳；0=还没试过或已命中过 */
  let replySelectorMissingAt = 0;
  /** reply_selector 连续未命中计数；达到 3 次才真正打印一条警告（静默轮询前 3 次） */
  let replySelectorStreak = 0;
  /** 本轮是否已报过「未检测到 AI 回复」，避免每次轮询刷屏 */
  let replyErrorReported = false;
  /** 提问后超过该时长仍没有任何回复容器 → 判定 AI 没回复，直接报错 */
  const REPLY_TIMEOUT_MS = 15000;
  const BODY_TAIL_CHARS = 2000;

  /**
   * 选择器全部失效时的锚点兜底：取最后一个可见 <pre> 的最近 div 容器。
   * 代码生成场景下 <pre> 几乎必然存在，比猜站点类名可靠；而且只覆盖代码块本身，
   * 绝不会把整页历史对话（body.innerText）抓进来当「回复」。
   */
  function codeAnchorRoot() {
    const pres = selectAll("pre").filter(visible);
    if (!pres.length) return null;
    const last = pres[pres.length - 1];
    return (last.closest && last.closest("div")) || last;
  }

  /** 回复区域：适配器容器 → 代码块锚点 → 空（严禁退回整页正文） */
  function replyRoots() {
    const roots = bySelector(SITE && SITE.reply_selector);
    if (roots.length) {
      if (replySelectorMissingAt || replySelectorStreak > 0) {
        if (selectorWarned) status("reply-selector-recovered", "已重新匹配到回复容器，恢复正常扫描");
        replySelectorMissingAt = 0;
        replySelectorStreak = 0;
        selectorWarned = false; // 重置：下一次 miss 又能重新累计 streak
      }
      return roots;
    }
    const anchor = codeAnchorRoot();
    if (anchor) {
      replySelectorMissingAt = 0;
      replySelectorStreak = 0; // 兜底锚点成功后也重置，避免下一轮继续累积
      return [anchor];
    }
    const now = Date.now();
    if (replySelectorMissingAt === 0) {
      replySelectorMissingAt = now;
      replySelectorStreak = 0;
    }
    replySelectorStreak += 1;
    // 静默轮询前 3 次（大约 1.5s），避免网页还没加载完就刷屏；
    // 第 4 次仍然找不到才真正打印一条警告；恢复后也只报一次
    if (replySelectorStreak >= 4 && !selectorWarned) {
      selectorWarned = true;
      status(
        "reply-selector-missing",
        "[WARN] 等待网页加载超时，未找到回复选择器 "
          + (SITE && SITE.reply_selector ? SITE.reply_selector : "(未配置)")
          + "；已改用代码块锚点兜底。请检查网页登录状态。",
      );
    }
    // 已经发过提问、等了 15 秒还是没有任何回复容器/代码块 → AI 根本没回，
    // 直接报错并熔断本轮，不要再去抓 body 的整页废话。
    if (!replyErrorReported && lastPromptAt > 0 && now - lastPromptAt >= REPLY_TIMEOUT_MS) {
      replyErrorReported = true;
      abortedSeq = promptSeq;
      status("reply-timeout", "[ERROR] 未检测到 AI 回复，请检查网页登录状态或网络");
    }
    return [];
  }

  // ---------- 状态 ----------

  let baselineDone = false;
  let lastReplyText = "";     // 最近一次观察到的回复容器全文（提取代码用）
  let lastReplyLen = 0;
  let lastWatchText = "";     // 静默判定用的观察文本（body 兜底时为整页文本）
  let lastWatchLen = 0;       // 观察文本的上一长度（用于判断增长）
  let lastGrowthAt = 0;       // 文本最后一次发生变化的时间
  let lastCode = "";          // 最近一次回传/快照的代码，避免重复回传
  let lastPromptAt = 0;
  let capturedSeq = 0;        // 已成功回传代码的提问序号
  let lastTickAt = 0;
  let firstTokenSent = false; // 本轮是否已回报「网页开始输出」（只打一次，防刷屏）
  let promptSeq = 0;          // 提问序号：用户手动提问与平台代发都会自增
  let quietTimer = null;      // 3 秒防抖定时器：只在它触发时才允许提取
  let retryTimer = null;      // 代码不配平时的 3 秒重试定时器
  let retryCount = 0;         // 连续重试次数（文本再次变化时清零）
  let emptyStreak = 0;        // 连续「静默结束但没抓到代码」的次数（熔断用）
  let abortedSeq = 0;         // 已熔断的提问序号：该轮不再抓取，也不自动重试
  let lastUserText = "";
  let lastUserAt = 0;
  let suppressUser = false;   // 平台自动发送期间抑制「用户手动提问」检测
  let suppressTimer = null;
  let tickTimer = null;

  // 分段发送队列（长文本防断层）
  let parts = [];
  let partIndex = 0;
  let partsActive = false;
  let partGrew = false;       // 当前段发送后网页是否已经开始输出
  let partSentAt = 0;
  let splitDepth = 0;         // 检测到输入框截断后的降级层级（0=正常，1=半长，2=再减半）

  // ---------- Tauri IPC ----------

  function invokeTauri(cmd, args) {
    const t = window.__TAURI_INTERNALS__;
    if (!t || typeof t.invoke !== "function") return Promise.reject(new Error("no tauri ipc"));
    return t.invoke(cmd, args);
  }

  function emit(event, payload) {
    invokeTauri("plugin:event|emit", { event: event, payload: payload }).catch(function () {
      // 远程 IPC 未授权或页面已关闭时静默失败，不打扰网页
    });
  }

  function status(stage, message) {
    emit("web-ai-status", { stage: stage, message: message || "", ts: Date.now(), seq: promptSeq });
  }

  // ---------- 用户手动提问检测 ----------

  function isComposer(el) {
    if (!el) return false;
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return true;
    return el.isContentEditable === true;
  }

  /** 网页当前回复区域的全文（优先取最后一个非空回复容器；匹配不到时为空，不抓整页） */
  function replyText() {
    const roots = replyRoots();
    for (let i = roots.length - 1; i >= 0; i--) {
      const t = plainText(roots[i]);
      if (t.trim()) return t;
    }
    return "";
  }

  /** 静默判定用的观察文本：与 replyText 同源，避免用整页文本造成「假增长」 */
  function watchText() {
    return replyText();
  }

  /** body 兜底时只保留最后一段代码：最后一个围栏块，或最后一个 #include 到最后一个 } */
  function lastCodeSection(text) {
    const blocks = fencedBlocks(text);
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (looksLikeCode(blocks[i].code)) {
        return "```\n" + blocks[i].code + "\n```";
      }
    }
    const at = text.lastIndexOf("#include");
    if (at >= 0) {
      const seg = text.slice(at);
      const end = seg.lastIndexOf("}");
      return end > 0 ? seg.slice(0, end + 1) : seg;
    }
    return text.length > BODY_TAIL_CHARS ? text.slice(-BODY_TAIL_CHARS) : text;
  }

  /** 重新建立快照：后续只回传这条提问之后新出现的代码 */
  function snapshot() {
    lastReplyText = replyText();
    lastReplyLen = lastReplyText.length;
    lastWatchText = watchText();
    lastWatchLen = lastWatchText.length;
    lastCode = extractCode(lastReplyText);
    lastGrowthAt = Date.now();
    retryCount = 0;
    emptyStreak = 0; // 新一轮提问：空抓计数与熔断状态清零
    abortedSeq = 0;
    replyErrorReported = false; // 新一轮提问：允许再报「未检测到 AI 回复」
  }

  function userPrompt(text) {
    const t = String(text == null ? "" : text).trim();
    if (t.length < 4) return; // 过短的内容（单个数字、确认等）不视为新需求
    const now = Date.now();
    if (t === lastUserText && now - lastUserAt < 3000) return; // 回车+点击发送造成的重复
    lastUserText = t;
    lastUserAt = now;
    lastPromptAt = now;
    promptSeq += 1;
    // 用户提问早于基线建立时：先把当前页面已有代码当历史快照，再启用扫描
    if (!baselineDone) {
      baselineDone = true;
      status("ready", "网页桥接已就绪（用户提问触发）");
    }
    snapshot();
    emit("web-ai-user-prompt", { text: t.slice(0, 500), ts: now, seq: promptSeq });
    status("user-prompt", "检测到网页内手动提问");
  }

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    if (suppressUser || !isComposer(e.target)) return;
    // 只认主输入框：搜索框、重命名会话等其它输入控件的回车不能触发托管
    if (e.target !== findInput()) return;
    const v = valueOf(e.target).trim();
    if (v) userPrompt(v);
  }, true);

  document.addEventListener("click", function (e) {
    if (suppressUser) return;
    const target = e.target && e.target.closest
      ? e.target.closest('button, [role="button"], [aria-label]')
      : null;
    if (!target) return;
    if (isDisabled(target)) return;
    const el = findInput();
    if (!el) return;
    const sendBtn = findSendButton(el);
    const isSend = /(发送|send)/.test(labelOf(target)) ||
      target === sendBtn || (sendBtn && sendBtn.contains(target));
    if (!isSend) return;
    const v = valueOf(el).trim();
    if (v) userPrompt(v);
  }, true);

  // ---------- DOM 工具 ----------

  function visible(el) {
    // 不能用 offsetParent：position:fixed 的容器 offsetParent 恒为 null，
    // DeepSeek 等站点把消息列表放在固定层里，会被误判成「选择器未找到」。
    if (!el || !el.getClientRects || !el.getClientRects().length) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  /**
   * 取元素的纯文本：innerText 保留换行（行级高亮/span 场景才不会把代码拼成一行），
   * innerText 为空（元素不可见等）时退回 textContent，两种情况都清掉 &nbsp;。
   */
  function plainText(el) {
    if (!el) return "";
    const rendered = String(el.innerText || "");
    const raw = String(el.textContent || "");
    const text = rendered.trim() ? rendered : raw;
    return text.replace(/\u00a0/g, " ");
  }

  /** 从 root 里找最底部的代码块：优先含 #include/int main 的 pre，其次任意像代码的 pre */
  function latestCodeIn(root) {
    const pres = Array.from(root.querySelectorAll ? root.querySelectorAll("pre") : []);
    let fallback = "";
    for (let i = pres.length - 1; i >= 0; i--) {
      const pre = pres[i];
      if (!visible(pre)) continue;
      const codeEl = pre.querySelector("code") || pre;
      const cleaned = plainText(codeEl).trim();
      if (cleaned.length < 20) continue;
      // 高亮标签只影响 DOM，不影响纯文本判定；只要有 #include / int main / python 特征就直接认
      if (looksLikeCode(cleaned)) return cleaned;
      if (!fallback && /[\n;{}]/.test(cleaned)) fallback = cleaned;
    }
    return fallback;
  }

  function latestCodeFromDom() {
    const roots = replyRoots();
    for (let i = roots.length - 1; i >= 0; i--) {
      const found = latestCodeIn(roots[i]);
      if (found) return found;
    }
    // 适配器容器没覆盖到代码块时，退回整页兜底（仅当确实匹配到了回复容器）
    if (roots.length) return latestCodeIn(document);
    return "";
  }

  function looksLikeCpp(text) {
    return /(^|\n)\s*#include\s*[<"]/.test(text) ||
      /\bint\s+main\s*(\(|$)/.test(text) ||
      /\bstd::|\busing\s+namespace\b|cout\s*<<|printf\s*\(/.test(text) ||
      /[\n]{1,}\s*(return|for|while|if)\s*\(/.test(text);
  }

  /** Python 脚本特征（含 pyinstaller 打包场景的常见写法） */
  function looksLikePython(text) {
    return /(^|\n)\s*(def\s+\w+\s*\(|import\s+\w+|from\s+\w+\s+import|class\s+\w+|print\s*\(|if\s+__name__)/.test(text) ||
      /(^|\n)\s*(if|for|while|elif|else|try|except|with)\b.*:\s*$/m.test(text);
  }

  /** Diff 补丁特征（SEARCH/REPLACE 协议，模块二） */
  function looksLikeDiff(text) {
    return /<<<<<<< SEARCH/.test(text) && />>>>>>> REPLACE/.test(text);
  }

  /** 任意受支持语言的代码（C++ / Python / Diff 补丁） */
  function looksLikeCode(text) {
    return looksLikeDiff(text) || looksLikeCpp(text) || looksLikePython(text);
  }

  /** 大括号配平（忽略字符串与注释），用于判断代码块是否仍在流式输出 */
  function bracesBalanced(s) {
    let depth = 0;
    let quote = null;
    let lineComment = false;
    let blockComment = false;
    let escape = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      const n = s[i + 1];
      if (lineComment) { if (c === "\n") lineComment = false; continue; }
      if (blockComment) { if (c === "*" && n === "/") { blockComment = false; i++; } continue; }
      if (quote) {
        if (escape) { escape = false; continue; }
        if (c === "\\") { escape = true; continue; }
        if (c === quote) quote = null;
        continue;
      }
      if (c === "/" && n === "/") { lineComment = true; i++; continue; }
      if (c === "/" && n === "*") { blockComment = true; i++; continue; }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === "{") depth++;
      else if (c === "}") { depth--; if (depth < 0) return false; }
    }
    return depth === 0;
  }

  /** 代码围栏：C++ / Python / Diff 补丁 / 无语言 */
  const CODE_LANG = /^(cpp|c\+\+|cxx|cc|c|python|python3|py|diff|patch|)$/;

  function fencedBlocks(text) {
    const out = [];
    // 必须闭合反引号才匹配：([\s\S]*?) 非贪婪 + 结尾的 ``` 强制出现
    const re = /```([^\n`]*)\n([\s\S]*?)```/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      out.push({
        lang: String(m[1] || "").trim().toLowerCase(),
        code: String(m[2] || "").replace(/\u00a0/g, " ").trim(),
      });
    }
    return out;
  }

  /** 文本里所有 ```cpp 开头的围栏，是否都有对应的闭合反引号 */
  function allFencesClosed(text) {
    let count = 0;
    const lines = String(text || "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t.startsWith("```")) {
        count++;
      }
    }
    // 奇数个 = 有一个没闭合
    return count % 2 === 0;
  }

  /**
   * 从容器 innerText 提取代码：
   * 1) 优先取最后一个 ```cpp / ```c++ / 无语言 且看起来像 C++ 的围栏块；
   * 2) 其次取任意看起来像 C++ 的围栏块；
   * 3) 只有当**所有围栏都已闭合**时，才允许退回 DOM 兜底（pre > code）。
   *    如果还有围栏没闭合，说明 AI 还在流式输出，直接返回空让上层等下一轮静默。
   */
  function extractCode(text) {
    const blocks = fencedBlocks(text);
    if (blocks.length) {
      // Diff 补丁优先：增量修改时 AI 只输出 SEARCH/REPLACE，不能和全量代码混淆
      const diffs = blocks.filter(function (b) { return looksLikeDiff(b.code); });
      if (diffs.length) {
        return diffs.map(function (b) { return b.code; }).join("\n\n");
      }
      const typed = blocks.filter(function (b) { return CODE_LANG.test(b.lang) && looksLikeCode(b.code); });
      const any = blocks.filter(function (b) { return looksLikeCode(b.code); });
      const list = typed.length ? typed : any;
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].code) return list[i].code;
      }
    }
    // 围栏块没闭合就绝对不抓 DOM：AI 还在流式吐代码，半截 pre 绝对不能送进 Rust
    if (!allFencesClosed(text)) {
      return "";
    }
    return latestCodeFromDom();
  }

  // ---------- 输出监听：MutationObserver + 3 秒防抖 ----------
  //
  // 提取只允许发生在「安静定时器」触发时：
  //   MutationObserver / 低频轮询只负责发现文本变化 → 每次变化都重置 3000ms 定时器；
  //   整整 3 秒没有任何新字，才判定 AI 输出结束，此时才允许提取 innerText。

  function scheduleQuiet() {
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = setTimeout(function () {
      quietTimer = null;
      onQuiet();
    }, QUIET_MS);
  }

  function tick() {
    const now = Date.now();
    if (now - lastTickAt < TICK_MIN_MS) return;
    lastTickAt = now;

    const watched = watchText();
    if (watched === lastWatchText) return;

    const grew = watched.length > lastWatchLen;
    lastWatchText = watched;
    lastWatchLen = watched.length;
    lastGrowthAt = now;
    retryCount = 0; // 文本又变了：重新开始静默计时，也重置不完整重试计数
    emptyStreak = 0; // AI 还在写：之前的空抓不计入熔断
    if (partsActive && grew) partGrew = true;
    // 平台发出提示词后，回复文本第一次增长 = 首字到达，只打一次"生成中"提示，防刷屏
    if (grew && !firstTokenSent && lastPromptAt > 0) {
      firstTokenSent = true;
      status("first-token", "[RPA] 检测到网页正在生成，请稍后…");
    }
    // 关键：任何一次文本变化都重置 3 秒防抖定时器
    scheduleQuiet();
  }

  /** 3 秒静默到点：此时才允许提取代码 */
  function onQuiet() {
    if (!baselineDone) {
      baselineDone = true;
      snapshot();
      return;
    }
    // 静默期间文本居然又变了（极少数渲染延迟）：继续等下一轮静默
    const watched = watchText();
    if (watched !== lastWatchText) {
      lastWatchText = watched;
      lastWatchLen = watched.length;
      lastGrowthAt = Date.now();
      scheduleQuiet();
      return;
    }
    lastWatchLen = watched.length;

    // 本轮已熔断：不再提取，也不再重试
    if (abortedSeq >= promptSeq) return;

    // 分段发送：当前段输出完毕，继续发下一段
    if (partsActive) {
      pumpNextPart();
      return;
    }
    // 没有待抓取的提问，或本轮已回传过代码：静默不做任何事
    if (lastPromptAt === 0 || capturedSeq >= promptSeq) return;
    // 网页还没在这条提问之后输出过任何新字：AI 可能仍在思考，不能抓旧内容
    if (lastGrowthAt <= lastPromptAt) return;

    status("rpa-quiet", "[RPA] 网页输出结束，正在提取代码…");
    tryCapture();
  }

  /** 抓取内容预览：日志带上前 30 个字符，一眼就能看出是不是抓到了 AI 的解释/废话 */
  function headPreview(text) {
    const one = String(text || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
    return one.length > PREVIEW_CHARS ? one.slice(0, PREVIEW_CHARS) + "…" : one;
  }

  /** 静默结束后的提取 + 大括号配平校验；不完整就 3 秒后重试 */
  function tryCapture() {
    if (abortedSeq >= promptSeq) return; // 本轮已熔断，不再提取
    try {
      const full = replyText();
      if (!full.trim()) {
        reportEmpty(full, "回复区域为空");
        return;
      }

      const code = extractCode(full);
      if (!code) {
        reportEmpty(full, "未找到代码块");
        return;
      }
      // 还是提问前的旧快照：说明新回复还没写出代码，继续等
      if (lastCode && code === lastCode) {
        reportEmpty(full, "尚未检测到新代码");
        return;
      }

      const check = validateCode(code);
      if (!check.ok) {
        // AI 把 HTML 塞进 C++ 字符串：直接熔断本轮（幻觉重试没用），让用户重新发需求
        if (check.reason.includes("C++") && check.reason.includes("HTML")) {
          abortedSeq = promptSeq;
          if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
          status(
            "cpp-wrapped-html",
            "[RPA] AI 把 HTML 网页代码塞进了 C++ 字符串（" + check.reason + "），已拒绝编译。请重新发送需求（平台会强制要求纯 HTML 输出）。",
          );
          return;
        }
        status(
          "code-incomplete",
          "[RPA] 检测到代码不完整，继续等待网页输出…（" + check.reason + "）",
        );
        scheduleRetry();
        return;
      }
      sendCode(code, "webview");
    } catch (e) {
      // 页面结构异常（Markdown 标签 / 编码问题）不能把监听线程打断
      status("capture-error", "提取代码异常：" + (e && e.message ? e.message : String(e)));
    }
  }

  /**
   * 没抓到代码：累加空抓次数，日志附带内容预览。
   * 连续 MAX_EMPTY_STREAK 次仍未抓到 → 熔断（发 capture-aborted），
   * 由前端切到 FAILED，彻底停止这一轮的抓取与重试，避免无限套娃。
   */
  function reportEmpty(full, why) {
    emptyStreak += 1;
    const preview = headPreview(full) || "(空)";
    if (emptyStreak >= MAX_EMPTY_STREAK) {
      abortedSeq = promptSeq;
      if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      status(
        "capture-aborted",
        "[ERROR] 连续 " + MAX_EMPTY_STREAK + " 次未能从网页提取到代码（" + why + "），已中止。"
          + "当前抓取内容预览：“" + preview + "”",
      );
      return;
    }
    status(
      "capture-empty",
      "[RPA] " + why + "，继续等待网页输出…（" + emptyStreak + "/" + MAX_EMPTY_STREAK + "）"
        + " 当前抓取内容截断预览：“" + preview + "”",
    );
    scheduleRetry();
  }

  /** 不完整时 3 秒后再次提取；文本若继续增长，定时器会自然重置 */
  function scheduleRetry() {
    if (abortedSeq >= promptSeq) return; // 已熔断
    if (retryCount >= MAX_INCOMPLETE_RETRY) {
      status(
        "capture-empty",
        "[RPA] 代码持续不完整，已暂停自动提取；可等网页写完后点「强制扫描网页」",
      );
      return;
    }
    retryCount += 1;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(function () {
      retryTimer = null;
      if (lastPromptAt === 0 || capturedSeq >= promptSeq) return;
      if (Date.now() - lastGrowthAt < QUIET_MS) return; // 文本还在变化，交给安静定时器
      tryCapture();
    }, QUIET_MS);
  }

  /**
   * 抓取前的物理防御：大括号必须配平，且必须真的出现过函数体。
   * 只数括号不够——流式输出可能只写到 `#include` + 变量声明就停了（0 个括号也会“配平”）。
   */
  /**
   * 检测 AI 的「C++ 包装 HTML」幻觉：
   * AI 有时会输出 #include <iostream> + R"HTML(<html>...</html>)" 这种 C++ 包装的 HTML，
   * 这对 WebToExe 来说是致命错误——我们需要的是单文件 index.html，不是 C++ 程序。
   * 检测到后直接拒绝发送，不要无限重试（AI 幻觉重试没用）。
   */
  function isCppWrappingHtml(code) {
    // 必须同时满足：
    // 1) 看起来像 C++（有 #include / int main / std::）
    // 2) 包含 HTML 特征（<!DOCTYPE / <html / R"HTML( / <head>）
    if (!looksLikeCpp(code)) return false;
    const lower = String(code || "").toLowerCase();
    const hasCppShell =
      lower.includes("#include") ||
      lower.includes("int main") ||
      lower.includes("std::") ||
      lower.includes("using namespace");
    const hasHtmlContent =
      lower.includes("<!doctype html") ||
      lower.includes("<html") ||
      lower.includes("<!html>") ||
      lower.includes('r"html(') ||
      lower.includes("<head>") ||
      lower.includes("<meta charset");
    return hasCppShell && hasHtmlContent;
  }

  /** 这段代码看起来是不是一个完整网页（决定是否走 HTML 完整度体检） */
  function looksLikeHtmlPage(code) {
    const lower = String(code || "").toLowerCase();
    return lower.indexOf("<!doctype") >= 0 || lower.indexOf("<html") >= 0 || lower.indexOf("<body") >= 0;
  }

  /**
   * HTML 完整度判定：截断就返回原因，由上层「继续等待」而不是草率落盘。
   *
   * 只靠静默几秒是不可靠的 —— AI 输出中途卡顿时，静默计时会先到点，
   * 抓到的是半截页面：CSS 能渲染（看着 UI 正常），但末尾 <script> 没闭合，
   * 表现就是「按钮点了没反应」。所以必须按标签闭合情况判定。
   */
  function htmlIncompleteReason(code) {
    const lower = String(code || "").toLowerCase();
    const count = (needle) => lower.split(needle).length - 1;
    if (count("<script") > count("</script>")) return "HTML 被截断：<script> 未闭合";
    if (count("<style") > count("</style>")) return "HTML 被截断：<style> 未闭合";
    if (lower.indexOf("</html>") < 0) return "HTML 被截断：缺少 </html>";
    const t = lower.replace(/\s+$/, "");
    if (t && t.charAt(t.length - 1) !== ">") return "HTML 被截断：代码在标签中途结束";
    return "";
  }

  function validateCode(code) {
    if (!code || !code.trim()) return { ok: false, reason: "空代码" };
    // Diff 补丁：只校验 SEARCH/REPLACE 三段结构，内容交给 Rust 精确匹配
    if (looksLikeDiff(code)) {
      if (code.indexOf("=======") < 0) {
        return { ok: false, reason: "Diff 缺少 ======= 分隔符" };
      }
      return { ok: true, reason: "" };
    }
    // AI 把 HTML 塞进 C++ 字符串 → 直接拒绝
    if (isCppWrappingHtml(code)) {
      return { ok: false, reason: "AI 把 HTML 塞进了 C++ 字符串里（R\"HTML(...)\"）——请直接输出纯 HTML/CSS/JS，严禁用 C++ 包装" };
    }
    // HTML：必须闭合完整才允许落盘，否则继续等待网页写完
    if (looksLikeHtmlPage(code)) {
      const bad = htmlIncompleteReason(code);
      if (bad) return { ok: false, reason: bad };
      return { ok: true, reason: "" };
    }
    // Python：不做大括号校验，只确认看起来像完整脚本（有 import/def/print/main）
    if (looksLikePython(code)) {
      return { ok: true, reason: "" };
    }
    if (!looksLikeCpp(code)) return { ok: false, reason: "未识别为 C++/Python/Diff" };
    if (code.indexOf("{") < 0 || code.indexOf("}") < 0) {
      return { ok: false, reason: "缺少函数体" };
    }
    if (!bracesBalanced(code)) return { ok: false, reason: "大括号未配平" };
    return { ok: true, reason: "" };
  }

  /**
   * 清洗 AI 偶发混入的 HTTP 响应头 / 协议报文：
   * AI 有时会把 HTTP/1.1 状态行、Content-Type、Content-Length 等头部当代码输出，
   * 这些脏数据会写进 src/index.html 导致乱码或构建失败。
   *
   * 判定条件：开头 10 行里出现 HTTP/1.x 状态行，或 2+ 行标准 HTTP 头部 + 空行 + <tag
   * 命中则截掉头部与分隔空行，从第一个看起来像代码的行开始返回。
   */
  function stripHttpHeaders(text) {
    const t = String(text || "");
    // HTTP 头部行：Key: Value，Key 是 token 字符（无空格、无冒号）
    const HEADER_RE = /^[A-Za-z][A-Za-z0-9\-]*:\s*.+$/;
    const lines = t.split(/\r?\n/);
    let firstHttp = -1;
    let headerLines = 0;
    let hasStatusLine = false;
    for (let i = 0; i < Math.min(lines.length, 15); i++) {
      const raw = lines[i];
      const trimmed = raw.trim();
      if (!trimmed) {
        // 空行：头部段结束，检查后面是不是 HTML 标签
        if (headerLines >= 2 || hasStatusLine) {
          // 找下一个非空行，如果以 < 开头就确认是 HTTP 头污染
          for (let j = i + 1; j < lines.length; j++) {
            const t2 = lines[j].trim();
            if (!t2) continue;
            if (/^[<!?]/.test(t2) || /^[\w:]+\s*\(/.test(t2)) {
              // HTML 标签 或 C/Python 代码特征 → 命中！
              return lines.slice(j).join("\n");
            }
            break; // 非空但不像代码 → 放弃清洗
          }
        }
        break;
      }
      if (/^HTTP\/\d+\.\d+\s+\d{3}/i.test(trimmed)) {
        hasStatusLine = true;
        if (firstHttp < 0) firstHttp = i;
        continue;
      }
      if (HEADER_RE.test(trimmed)) {
        headerLines++;
        if (firstHttp < 0) firstHttp = i;
        continue;
      }
      // 不是头部也不是空行 → 结束扫描
      break;
    }
    return t;
  }

  /** 校验通过后回传代码并日志（内建 HTTP 头污染清洗） */
  function sendCode(rawCode, source) {
    const code = stripHttpHeaders(rawCode);
    if (code !== rawCode) {
      status(
        "http-heads-stripped",
        "[RPA] 检测到 HTTP 响应头污染，已自动剥离后再回传（剩余 " + code.length + " 字）",
      );
    }
    lastCode = code;
    capturedSeq = promptSeq;
    emptyStreak = 0;
    emit("web-ai-code", {
      code: code,
      bytes: code.length,
      source: source,
      afterPrompt: lastPromptAt > 0,
      seq: promptSeq,
      ts: Date.now(),
    });
    const msg = source === "forced"
      ? "[RPA] 强制提取校验通过（" + code.length + " 字），已回传平台。"
      : "[RPA] 代码校验通过，开始编译。（" + code.length + " 字）";
    status("captured", msg);
    return true;
  }

  /**
   * 强制提取：直接全页扫描 <pre>/<pre><code>，从最底部往上找代码块。
   * 手动按钮走这里，是整套 RPA 的终极兜底（同样要过大括号校验）。
   */
  function scanPageCode() {
    const pres = Array.from(document.querySelectorAll("pre"));
    for (let i = pres.length - 1; i >= 0; i--) {
      const pre = pres[i];
      if (!visible(pre)) continue;
      const codeEl = pre.querySelector("code") || pre;
      const text = plainText(codeEl).trim();
      if (text.length >= 10 && (looksLikeCode(text) || text.indexOf("#include") >= 0)) return text;
    }
    // 不是标准 C++ 也认：最后一个有换行/花括号的 pre（AI 可能写了别的写法）
    for (let i = pres.length - 1; i >= 0; i--) {
      const pre = pres[i];
      if (!visible(pre)) continue;
      const text = plainText(pre.querySelector("code") || pre).trim();
      if (text.length >= 20 && /[\n;{}]/.test(text)) return text;
    }
    // 整页文本兜底：围栏块，或从最后一个 #include 截到最后一个 }
    const body = plainText(document.body || document.documentElement);
    const fenced = extractCode(body);
    if (fenced) return fenced;
    const at = body.lastIndexOf("#include");
    if (at >= 0) {
      const seg = body.slice(at);
      const end = seg.lastIndexOf("}");
      if (end > 0) return seg.slice(0, end + 1).trim();
    }
    return "";
  }

  function forceExtract(reason) {
    try {
      baselineDone = true;
      const code = scanPageCode();
      if (!code) {
        status("capture-empty", "强制提取未找到代码块（" + (reason || "手动") + "）");
        return false;
      }
      const check = validateCode(code);
      if (!check.ok) {
        status(
          "code-incomplete",
          "[RPA] 强制提取到的代码不完整（" + check.reason + "），请等网页写完后重试",
        );
        return false;
      }
      sendCode(code, "forced");
      return true;
    } catch (e) {
      status("capture-error", "强制提取异常：" + (e && e.message ? e.message : String(e)));
      return false;
    }
  }

  // MutationObserver 只盯回复容器本身（不监听它的父/兄弟节点），
  // 避免光标闪烁、工具栏状态等无关变化不断刷新 lastGrowthAt。
  let mo = null;
  let observedRoot = null;

  function observationRoot() {
    const roots = replyRoots();
    const last = roots.length ? roots[roots.length - 1] : null;
    if (!last || last === document) return document.body || document.documentElement;
    return last;
  }

  function bindObserver() {
    const target = observationRoot();
    if (!target || target === observedRoot) return;
    if (mo) mo.disconnect();
    mo = new MutationObserver(function () { tick(); });
    mo.observe(target, { subtree: true, childList: true, characterData: true });
    observedRoot = target;
  }

  function bootObserver() {
    if (!document.documentElement) { setTimeout(bootObserver, 200); return; }
    bindObserver();
    // 回复容器被替换（新消息/站点改版）后 1 秒内重新绑定
    setInterval(bindObserver, 1000);
    // MutationObserver 覆盖不到的滚动加载/重排，用低频轮询兜底
    if (!tickTimer) tickTimer = setInterval(tick, 500);
  }

  // ---------- 发送提示词（Rust eval 调用） ----------

  function area(el) {
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return r ? r.width * r.height : 0;
  }

  function valueOf(el) {
    if (!el) return "";
    return el.tagName === "TEXTAREA" ? el.value : (el.innerText || el.textContent || "");
  }

  function describeEl(el) {
    if (!el) return "-";
    const label = el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || "";
    const cls = String(el.getAttribute("class") || "").split(/\s+/).filter(Boolean).slice(0, 2).join(".");
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
    return el.tagName.toLowerCase() +
      (label ? "[" + String(label).slice(0, 20) + "]" : "") +
      (cls ? "." + cls : "") +
      " " + Math.round(r.width) + "x" + Math.round(r.height);
  }

  /** 输入框的 aria-label/placeholder 通常包含「发送/消息/输入」等文案，优先按文案匹配 */
  const INPUT_HINT = /(发送|消息|输入|提问|message|prompt|ask|chat|deepseek|kimi|通义|千问)/i;

  function findInput() {
    // 优先使用 adapters.json 为该站点配置的选择器（越具体的规则越靠前）
    const configured = bySelector(SITE && SITE.input_selector, isComposer);
    if (configured.length) {
      configured.sort(function (a, b) { return area(b) - area(a); });
      return configured[0];
    }

    // 选择器全部失效时，用通用启发式兜底（适配网页改版）
    const tas = Array.from(document.querySelectorAll("textarea")).filter(visible);
    const hinted = tas.filter(function (t) {
      return INPUT_HINT.test(
        (t.getAttribute("aria-label") || "") + " " +
        (t.getAttribute("placeholder") || "") + " " + (t.id || ""),
      );
    });
    if (hinted.length) {
      hinted.sort(function (a, b) { return area(b) - area(a); });
      return hinted[0];
    }
    if (tas.length) {
      tas.sort(function (a, b) { return area(b) - area(a); });
      return tas[0];
    }
    const editables = Array.from(document.querySelectorAll('[contenteditable="true"]')).filter(visible);
    return editables[0] || null;
  }

  /** 绕过 React 装在实例上的 value 追踪器，让它认为值确实变了（否则 onChange 不触发）。
   *  contenteditable 节点不能只设 textContent（不会触发 React 的 mutation observer），必须用 innerText。 */
  function nativeSet(el, text) {
    if (!el) return;
    if (el.tagName === "TEXTAREA") {
      try {
        const desc = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value");
        if (desc && typeof desc.set === "function") {
          desc.set.call(el, text);
        } else {
          el.value = text;
        }
      } catch (e) { el.value = text; }
    } else if (el.tagName === "INPUT") {
      try {
        const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
        if (desc && typeof desc.set === "function") {
          desc.set.call(el, text);
        } else {
          el.value = text;
        }
      } catch (e) { el.value = text; }
    } else {
      // contenteditable：必须用 innerText（或 textContent + React mutation hack），
      // 直接赋 textContent 不会让 React 受控组件感知到变化。
      el.innerText = text;
    }
  }

  /** 派发 input / beforeinput 事件让 React 感知值变化（受控组件追踪器会据此更新 state） */
  function dispatchInputEvents(el, text) {
    if (!el) return;
    // beforeinput：某些 React 富文本编辑器（如 Draft.js/ProseMirror）优先监听这个
    try {
      el.dispatchEvent(new InputEvent("beforeinput", {
        bubbles: true, cancelable: true, inputType: "insertText", data: text || "",
      }));
    } catch (e) { /* 某些浏览器不支持 beforeinput，忽略 */ }
    // input：React 受控组件的标准事件
    try {
      el.dispatchEvent(new InputEvent("input", {
        bubbles: true, cancelable: false, inputType: "insertText", data: text || "",
      }));
    } catch (e) { el.dispatchEvent(new Event("input", { bubbles: true })); }
    // change：表单提交时用
    try { el.dispatchEvent(new Event("change", { bubbles: true })); } catch (e) { /* ignore */ }
  }

  function fill(el, text) {
    if (!el) return false;
    el.focus();
    const isTextarea = el.tagName === "TEXTAREA" || el.tagName === "INPUT";
    const isEditable = !isTextarea && el.isContentEditable === true;
    console.log("[WTE] fill type=" + (isTextarea ? "textarea" : isEditable ? "contenteditable" : "unknown") +
      " tag=" + el.tagName + " textLen=" + text.length);

    // 1. 先清空选区再填值
    try {
      if (isTextarea) {
        el.select();
      } else if (isEditable) {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch (e) { /* 忽略选区错误 */ }

    // 2. 先试 execCommand（对 ProseMirror/Draft.js 这类富文本编辑器最友好）
    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text) === true;
    } catch (e) { inserted = false; }

    // 3. execCommand 没成功或值不一致 → 用原生 Setter / innerText 硬塞
    const current = String(valueOf(el) || "").trim();
    if (!inserted || current !== text.trim()) {
      nativeSet(el, text);
    }

    // 4. 派发事件让 React 感知变化
    dispatchInputEvents(el, text);

    const finalVal = String(valueOf(el) || "").trim();
    const matched = finalVal === text.trim();
    console.log("[WTE] fill done matched=" + matched + " finalLen=" + finalVal.length);
    return matched;
  }

  /** 输入框被清空 = 网页接受了这条消息（DeepSeek 发送后立即清空） */
  function cleared(el) {
    const target = el && el.isConnected ? el : findInput();
    if (!target) return true;
    return String(valueOf(target) || "").trim() === "";
  }

  // Chromium 不接受构造函数里的 keyCode/which，需要用 defineProperty 覆盖实例值，
  // 否则 React 侧依赖 e.keyCode === 13 的发送逻辑不会触发。
  function keyEvent(type) {
    const ev = new KeyboardEvent(type, {
      key: "Enter", code: "Enter",
      bubbles: true, cancelable: true, composed: true,
    });
    const define = function (name, value) {
      try { Object.defineProperty(ev, name, { get: function () { return value; } }); } catch (e) { /* 忽略 */ }
    };
    define("keyCode", 13);
    define("which", 13);
    define("charCode", type === "keypress" ? 13 : 0);
    return ev;
  }

  function pressEnter(el) {
    try { el.focus(); } catch (e) { /* 忽略 */ }
    const targets = [el];
    // 富文本编辑器（ProseMirror/Lexical）有时只在 activeElement 上响应回车
    const active = document.activeElement;
    if (active && active !== el) targets.push(active);
    targets.forEach(function (target) {
      target.dispatchEvent(keyEvent("keydown"));
      target.dispatchEvent(keyEvent("keypress"));
      target.dispatchEvent(keyEvent("keyup"));
    });
  }

  /** 鼠标三连（部分框架只在 pointerdown/up 上绑定发送） */
  function activate(el) {
    el.click();
    ["pointerdown", "mousedown", "pointerup", "mouseup"].forEach(function (type) {
      try {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      } catch (e) { /* 忽略 */ }
    });
  }

  const NEGATIVE_LABEL = /(附件|attach|上传|upload|搜索|search|深度|think|思考|r1|联网|voice|麦克|音频|更多|more|文件|file|工具|tool|图片|image|相机|camera|表情|emoji|设置|setting|历史|history|清空|clear|新建|new chat)/i;

  function labelOf(b) {
    return ((b.getAttribute("aria-label") || "") + " " +
      (b.getAttribute("title") || "") + " " + (b.getAttribute("data-testid") || "") + " " +
      (b.textContent || "")).toLowerCase();
  }

  function isDisabled(b) {
    return b.disabled === true || b.getAttribute("aria-disabled") === "true";
  }

  function nearClickables(el) {
    const r = el.getBoundingClientRect();
    return Array.from(document.querySelectorAll(
      'button, [role="button"], [aria-label], [data-testid*="send"], [class*="send" i]'
    ))
      .filter(function (b) {
        if (!visible(b)) return false;
        const q = b.getBoundingClientRect();
        if (q.width < 12 || q.height < 12) return false;
        // 发送键可能在多行输入框内部的右下角，也可能在输入框下方工具栏，
        // 因此向上放宽到输入框顶部，向下放宽到 +240px，横向覆盖输入框右侧。
        return q.top >= r.top - 40 && q.top <= r.bottom + 240 &&
          q.right >= r.left - 8 && q.left <= r.right + 240;
      });
  }

  function findSendButton(el) {
    // 多级降级选择器（严格按优先级）
    const multiSelectors = [
      'button[class*="send"]',
      'button[class*="Send"]',
      '[class*="send-button"]',
      '[class*="SendButton"]',
      '.message-input-right-button-send',
      'button[aria-label*="发送"]',
      'button[aria-label*="Send"]',
      'button[data-testid*="send"]',
      'button[data-testid*="Send"]',
    ];
    // 1. 先尝试 adapters.json 为该站点配置的选择器
    const configured = bySelector(SITE && SITE.send_selector);
    if (configured.length) {
      const near = nearClickables(el);
      const local = configured.filter(function (b) { return near.indexOf(b) >= 0; });
      const pool = local.length ? local : configured;
      // 优先找未禁用的；没有就退最后一个（即便禁用）
      const enabled = pool.filter(function (b) { return !isDisabled(b); });
      if (enabled.length) return enabled[enabled.length - 1];
      return pool[pool.length - 1];
    }

    // 2. 用多级降级选择器依次尝试
    for (let i = 0; i < multiSelectors.length; i++) {
      const list = selectAll(multiSelectors[i]).filter(visible);
      if (list.length) {
        const near = nearClickables(el);
        const local = list.filter(function (b) { return near.indexOf(b) >= 0; });
        const pool = local.length ? local : list;
        const enabled = pool.filter(function (b) { return !isDisabled(b); });
        if (enabled.length) return enabled[enabled.length - 1];
        return pool[pool.length - 1]; // 找不到未禁用的，把禁用的也返回（上层会判断并等待）
      }
    }

    // 3. 通用启发式：标签含"发送/send"
    const near = nearClickables(el);
    const byLabel = near.filter(function (b) { return /(发送|send)/i.test(labelOf(b)); });
    if (byLabel.length) {
      const enabled = byLabel.filter(function (b) { return !isDisabled(b); });
      if (enabled.length) return enabled[enabled.length - 1];
      return byLabel[byLabel.length - 1];
    }
    // 4. 通用启发式：icon + class 含 send
    const icons = near.filter(function (b) {
      if (NEGATIVE_LABEL.test(labelOf(b))) return false;
      const q = b.getBoundingClientRect();
      if (q.width > 140 || q.height > 140) return false;
      return b.tagName === "BUTTON" || b.getAttribute("role") === "button" ||
        !!b.querySelector("svg") ||
        /send/i.test(String(b.getAttribute("class") || "") + (b.getAttribute("data-testid") || ""));
    });
    icons.sort(function (a, b) { return a.getBoundingClientRect().right - b.getBoundingClientRect().right; });
    if (icons.length) return icons[icons.length - 1];
    // 5. 最终兜底：输入框父容器里最后一个 button / role=button
    let parent = el;
    for (let i = 0; i < 5 && parent; i++) parent = parent.parentElement;
    if (parent) {
      const lastBtn = Array.from(parent.querySelectorAll('button, [role="button"]'))
        .filter(visible).pop();
      if (lastBtn) return lastBtn;
    }
    return null;
  }

  function describeButtons(el) {
    const list = nearClickables(el).slice(0, 12);
    const text = list.map(function (b) {
      const label = b.getAttribute("aria-label") || b.getAttribute("title") || (b.textContent || "").trim().slice(0, 12) || "-";
      return b.tagName.toLowerCase() + "[" + label + "]" + (isDisabled(b) ? "(禁用)" : "");
    }).join(" ");
    return text || "(输入框附近没有可点击按钮)";
  }

  function markPlatformSend() {
    lastPromptAt = Date.now();
    firstTokenSent = false;
    // 平台代发期间不把这次输入当成「用户手动提问」
    suppressUser = true;
    if (suppressTimer) clearTimeout(suppressTimer);
    suppressTimer = setTimeout(function () { suppressUser = false; }, 15000);
  }

  /** 真正执行「填入 + 发送」；发送成功后输入框被清空，文本开始增长 */
  function deliver(payload) {
    const text = String(payload == null ? "" : payload);
    if (!text.trim()) return;
    markPlatformSend();
    console.log("[WTE] deliver", text.length, "chars");

    let tries = 0;
    const tried = [];

    const reportFail = function (el) {
      const detail = "已试 " + (tried.join("+") || "-") + " | " + describeEl(el) + " | " + describeButtons(el);
      console.log("[WTE] send-failed", detail);
      status("send-failed", "已填入内容，但未能自动发送，请手动发送 | " + detail);
    };

    const verify = function (el, label, attempts, onFail) {
      let n = 0;
      const tickFn = function () {
        if (cleared(el)) {
          suppressUser = false;
          if (suppressTimer) {
            clearTimeout(suppressTimer);
            suppressTimer = null;
          }
          console.log("[WTE] sent via", label);
          status("sent", "已发送提示词");
          return;
        }
        if (++n >= attempts) {
          tried.push(label);
          onFail();
          return;
        }
        setTimeout(tickFn, 400);
      };
      setTimeout(tickFn, 400);
    };

    // 最后兜底：轮流点击输入框附近最像发送键的 3 个控件（防止站点改版导致按钮识别失败）
    const forceSend = function (el) {
      const near = nearClickables(el).filter(function (b) {
        return !isDisabled(b) && !NEGATIVE_LABEL.test(labelOf(b));
      });
      near.sort(function (a, b) { return b.getBoundingClientRect().right - a.getBoundingClientRect().right; });
      const list = near.slice(0, 3);
      let i = 0;
      const step = function () {
        if (i >= list.length || cleared(el)) return;
        console.log("[WTE] force click", describeEl(list[i]));
        activate(list[i]);
        i += 1;
        setTimeout(step, 700);
      };
      step();
      verify(el, "force", 10, function () { reportFail(el); });
    };

    const attemptSubmit = function (el) {
      try {
        if (el.form && el.form.requestSubmit) {
          console.log("[WTE] try form.requestSubmit");
          el.form.requestSubmit();
        }
      } catch (e) {
        console.log("[WTE] requestSubmit failed", e);
      }
      const btn = findSendButton(el);
      if (btn) activate(btn);
      status("press-enter", "发送仍未生效，已尝试表单提交 + 再次点击");
      verify(el, "submit", 8, function () { forceSend(el); });
    };

    const attemptEnter = function (el) {
      console.log("[WTE] retry with Enter");
      pressEnter(el);
      status("press-enter", "发送按钮未生效，改用回车重试");
      verify(el, "enter", 6, function () { attemptSubmit(el); });
    };

    const attempt = function () {
      const el = findInput();
      if (!el) {
        if (++tries <= 20) {
          status("waiting-input", "等待网页输入框…");
          setTimeout(attempt, 1000);
          return;
        }
        status("input-missing", "未找到网页输入框，请确认已登录并停留在对话页");
        return;
      }

      const ok = fill(el, text);
      // 网页输入框存在 maxlength 等硬限制时会静默截断超长内容：
      // 清空后按更小粒度重新分段，绝不把半截需求发出去
      const got = String(valueOf(el) || "").trim();
      const want = text.trim();
      if (want.length > 0 && got.length > 0 && got.length < want.length * 0.95) {
        if (splitDepth < 2) {
          fill(el, "");
          splitDepth += 1;
          status("input-truncated",
            "网页输入框约限 " + got.length + " 字，已清空并按更小分段重发");
          const rest = partsActive && partIndex >= 1
            ? parts.slice(partIndex - 1).join("")
            : want;
          sendPromptParts(splitText(rest, partChunkSize()));
        } else {
          status("input-truncated",
            "网页输入框字数限制过严（约 " + got.length + " 字），已停止自动发送，请手动检查后发送");
        }
        return;
      }
      // 快照页面里已有的代码块：只回传这条提示词之后新出现的代码
      lastCode = extractCode(replyText());
      lastReplyText = replyText();
      lastReplyLen = lastReplyText.length;
      console.log("[WTE] composer", describeEl(el), "filled:", ok, "len:", valueOf(el).length);
      status(ok ? "filled" : "fill-mismatch",
        (ok ? "已填入提示词" : "填入后文本不一致") + "（" + describeEl(el) + "）");

      // 填入完成后，检查发送按钮状态：
      // 如果按钮还禁用 → 重新派发事件让 React state 同步 → 等按钮变亮再点
      const waitForButton = function (retryLeft) {
        const btn = findSendButton(el);
        if (!btn) {
          console.log("[WTE] send button not found, falling back to Enter");
          pressEnter(el);
          status("press-enter", "未找到发送按钮，已改用回车");
          verify(el, "enter", 6, function () { attemptSubmit(el); });
          return;
        }
        console.log("[WTE] send btn disabled=" + isDisabled(btn) +
          " desc=" + describeEl(btn) +
          " label=" + labelOf(btn).slice(0, 20) +
          " retryLeft=" + retryLeft);
        if (!isDisabled(btn)) {
          // 按钮已变亮 → 点击发送
          activate(btn);
          status("click-send", "已点击发送按钮，等待网页接收…");
          verify(el, "click", 6, function () { attemptEnter(el); });
          return;
        }
        if (retryLeft > 0) {
          // 按钮仍然禁用 → 重新派发事件让 React 受控组件同步状态
          const currentText = String(valueOf(el) || "");
          nativeSet(el, currentText); // 再用原生 Setter 硬塞一次
          dispatchInputEvents(el, currentText);
          // 再试一下 execCommand（某些富文本编辑器只认这个）
          try { document.execCommand("insertText", false, ""); } catch (e) { /* ignore */ }
          setTimeout(function () { waitForButton(retryLeft - 1); }, 180);
        } else {
          // 重试耗尽 → 强行点一下按钮 / 用 Enter 兜底
          console.log("[WTE] btn still disabled after retries, forcing click anyway");
          activate(btn);
          pressEnter(el);
          status("press-enter", "发送按钮仍禁用，已强制点击 + 回车");
          verify(el, "force", 8, function () { attemptSubmit(el); });
        }
      };

      setTimeout(function () { waitForButton(6); }, 300);
    };
    attempt();
  }

  /** 单条发送：提问序号 +1，代码事件使用该序号 */
  function sendPrompt(text) {
    const payload = String(text == null ? "" : text);
    if (!payload.trim()) return;
    splitDepth = 0; // 每条新提问都从标准分段长度开始
    // 超过站点输入上限时不直发，改为分段，避免被输入框截断后只发出半截
    if (payload.length > partChunkSize()) {
      status("long-prompt", "提示词超过站点输入上限，改为分段发送");
      sendPromptParts([payload]);
      return;
    }
    promptSeq += 1;
    snapshot();
    deliver(payload);
  }

  /** 按行切分为不超过 max 字符的片段（JS 兜底，正常由 Rust 切好传入） */
  function splitText(text, max) {
    // 无论调用方给多大，都不能超过站点输入上限（并留出分段前缀）
    const want = max > 0 ? max : inputCap();
    const cap = Math.max(MIN_PART_CHARS, Math.min(want, partChunkSize()));
    const out = [];
    let cur = "";
    const flush = function () {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    };
    String(text || "").split(/\r?\n/).forEach(function (line) {
      let rest = line + "\n";
      // 单行超长时按字符硬切，避免某段超过输入框上限被截断
      if (rest.length > cap) {
        flush();
        while (rest.length > cap) {
          out.push(rest.slice(0, cap));
          rest = rest.slice(cap);
        }
      }
      if (!rest) return;
      if (cur.length + rest.length > cap) flush();
      cur += rest;
    });
    flush();
    return out.length ? out : [String(text || "")];
  }

  /** 分段发送：每段发送后等待网页静默 3 秒再发下一段，最后一段结束后才回传代码 */
  function sendPromptParts(list) {
    const arr = (Array.isArray(list) ? list : []).map(function (s) {
      return String(s == null ? "" : s);
    }).filter(function (s) { return s.trim().length > 0; });
    if (!arr.length) return;
    // 站点设置了输入上限时，每段再按该上限拆一遍，防止发出去的段落超限被截断
    const size = partChunkSize();
    const finalParts = [];
    arr.forEach(function (seg) {
      splitText(seg, size).forEach(function (piece) { finalParts.push(piece); });
    });
    parts = finalParts;
    partIndex = 0;
    partsActive = true;
    partGrew = false;
    promptSeq += 1;
    snapshot();
    pumpNextPart();
  }

  function pumpNextPart() {
    if (!partsActive) return;
    if (partIndex >= parts.length) {
      partsActive = false;
      splitDepth = 0;
      status("generation-done", "分段发送完毕，等待网页输出最终代码");
      // 最后一段的静默已经到点：再走一轮 3 秒防抖后进入正常提取
      scheduleQuiet();
      return;
    }
    const total = parts.length;
    const i = partIndex + 1;
    partIndex += 1;
    partGrew = false;
    partSentAt = Date.now();
    lastGrowthAt = Date.now();
    status("sending-part", "正在发送第 " + i + "/" + total + " 段…");
    deliver(
      "【第 " + i + "/" + total + " 段】请先阅读全部片段，收到最后一段后再统一处理，并输出完整代码。\n\n"
      + parts[i - 1],
    );
    // 即使这段网页没有输出，3 秒后也继续发下一段，避免整条队列卡住
    scheduleQuiet();
  }

  /**
   * 长文本优先走「临时文件 + 网页文件输入框」：
   * Rust 已把完整文本写入临时文件，这里用文本内容构造同名 File 注入 input[type=file]，
   * 成功则只发一句短指令让 AI 阅读附件；找不到文件入口或注入失败时退回分段发送。
   */
  function sendPromptWithFile(instruction, fileName, content, fallbackParts) {
    const text = String(content == null ? "" : content);
    const list = (Array.isArray(fallbackParts) && fallbackParts.length)
      ? fallbackParts
      : splitText(text, MAX_PART_CHARS);
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    const target = inputs.filter(function (x) { return !x.disabled; })[0] || null;
    if (!target) {
      status("upload-unavailable", "网页没有文件入口，改为分段发送（共 " + list.length + " 段）");
      sendPromptParts(list);
      return false;
    }
    try {
      const dt = new DataTransfer();
      dt.items.add(new File([text], String(fileName || "webtoexe-prompt.txt"), { type: "text/plain" }));
      target.files = dt.files;
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      if (!target.files || target.files.length === 0) {
        status("upload-failed", "文件未进入网页附件框，改为分段发送（共 " + list.length + " 段）");
        sendPromptParts(list);
        return false;
      }
      status("file-attached", "已附加长文本文件：" + String(fileName || "webtoexe-prompt.txt"));
      setTimeout(function () {
        sendPrompt(String(instruction || "请阅读附件后按要求重新输出完整的源码。"));
      }, 1200);
      return true;
    } catch (e) {
      status("upload-failed", "附加文件失败，改为分段发送（共 " + list.length + " 段）");
      sendPromptParts(list);
      return false;
    }
  }

  /**
   * 截图转代码：把本地图片（base64）构造为 File 注入网页的 input[type=file]，
   * 附件进入网页后自动发送一句指令，让多模态 AI 参考图片写程序。
   */
  function sendImagePrompt(base64, mime, fileName, prompt) {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    const target = inputs.filter(function (x) { return !x.disabled; })[0] || null;
    if (!target) {
      status("upload-unavailable", "网页没有文件入口，图片未能附加（该站点可能不支持图片上传）");
      return false;
    }
    try {
      const bin = atob(String(base64 || ""));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], String(fileName || "screenshot.png"), { type: mime || "image/png" }));
      target.files = dt.files;
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      if (!target.files || target.files.length === 0) {
        status("upload-failed", "图片未进入网页附件框");
        return false;
      }
      status("file-attached", "已附加图片：" + String(fileName || "screenshot.png"));
      setTimeout(function () {
        sendPrompt(String(prompt || "请参考这张图片，帮我写出对应的程序。"));
      }, 1200);
      return true;
    } catch (e) {
      status("upload-failed", "附加图片失败：" + (e && e.message ? e.message : e));
      return false;
    }
  }

  // ---------- 启动 ----------

  // ---------- 副脑 RPA 问答（三级降级第 1 级） ----------
  let brainBusy = false;

  /** askBrain(prompt, timeoutMs)：代发副脑问题，收集纯文本新回复。
   *  结果经 web-ai-brain-reply 事件回传 { ok, text?, reason? }；前端配 30s 超时降级。 */
  function askBrain(prompt, timeoutMs) {
    if (brainBusy) {
      emit("web-ai-brain-reply", { ok: false, reason: "busy" });
      return;
    }
    const text = String(prompt == null ? "" : prompt).trim();
    if (!text) {
      emit("web-ai-brain-reply", { ok: false, reason: "empty" });
      return;
    }
    brainBusy = true;
    const deadline = Date.now() + (timeoutMs || 30000);
    const baseline = replyText();
    let candidate = "";
    let stableAt = 0;
    let timer = null;
    function finish(ok, value, reason) {
      if (!brainBusy) return;
      brainBusy = false;
      if (timer) clearInterval(timer);
      if (ok) {
        emit("web-ai-brain-reply", { ok: true, text: String(value || "").slice(0, 8000) });
      } else {
        emit("web-ai-brain-reply", { ok: false, reason: reason || "failed" });
      }
    }
    try {
      sendPrompt(text);
    } catch (e) {
      brainBusy = false;
      emit("web-ai-brain-reply", { ok: false, reason: "send:" + (e && e.message ? e.message : e) });
      return;
    }
    timer = setInterval(function () {
      if (Date.now() > deadline) {
        finish(false, null, "timeout");
        return;
      }
      const t = replyText();
      if (!t) { candidate = ""; stableAt = 0; return; }
      // 新回复：同容器追加则取增量，新容器则取整段
      let fresh = "";
      if (baseline && t.indexOf(baseline) === 0 && t.length > baseline.length + 4) {
        fresh = t.slice(baseline.length);
      } else if (t !== baseline && t.trim().length >= 4) {
        fresh = t;
      }
      if (!fresh) { candidate = ""; stableAt = 0; return; }
      if (fresh === candidate) {
        if (!stableAt) stableAt = Date.now();
        // 静默 1.5 秒视为输出结束
        if (Date.now() - stableAt >= 1500) finish(true, fresh.trim());
        return;
      }
      candidate = fresh;
      stableAt = 0;
    }, 500);
  }

  // ---------- 自愈：精简 DOM 提取（过滤脚本样式，≤5000 字符） ----------
  function extractDom() {
    const MAX = 5000;
    const KEEP = ["id", "class", "placeholder", "type", "role", "aria-label", "contenteditable"];
    const SKIP = { script: 1, style: 1, svg: 1, noscript: 1, link: 1, meta: 1 };
    const out = [];
    let size = 0;
    function walk(el, depth) {
      if (size > MAX || depth > 6 || !el || el.nodeType !== 1) return;
      const tag = el.tagName.toLowerCase();
      if (SKIP[tag]) return;
      let attrs = "";
      for (const a of KEEP) {
        const v = el.getAttribute && el.getAttribute(a);
        if (v) attrs += " " + a + '="' + String(v).slice(0, 60) + '"';
      }
      const pad = "  ".repeat(depth);
      const kids = el.children ? Array.prototype.slice.call(el.children) : [];
      if (!kids.length) {
        const txt = String(el.innerText || "").trim().slice(0, 40);
        const line = pad + "<" + tag + attrs + ">" + txt + "</" + tag + ">";
        out.push(line); size += line.length;
        return;
      }
      const open = pad + "<" + tag + attrs + ">";
      out.push(open); size += open.length;
      for (const k of kids) walk(k, depth + 1);
      const close = pad + "</" + tag + ">";
      out.push(close); size += close.length;
    }
    walk(document.body || document.documentElement, 0);
    let s = out.join("\n");
    if (s.length > MAX) s = s.slice(0, MAX) + "\n<!-- truncated -->";
    return s;
  }

  /** reportDom()：提取精简 DOM 并经 web-ai-dom 事件回传（eval 无法回传值，走事件）。 */
  function reportDom() {
    let dom = "";
    try { dom = extractDom(); } catch (e) { /* ignore */ }
    emit("web-ai-dom", { dom: dom });
  }

  window.__WTE_BRIDGE__ = {
    version: 4,
    sendPrompt: sendPrompt,
    sendPromptParts: sendPromptParts,
    sendPromptWithFile: sendPromptWithFile,
    /** 截图转代码：图片附件注入 + 自动发送指令 */
    sendImagePrompt: sendImagePrompt,
    /** 副脑 RPA 问答：代发问题并回传纯文本回复（web-ai-brain-reply 事件） */
    askBrain: askBrain,
    /** 自愈：提取精简 DOM 并回传（web-ai-dom 事件） */
    reportDom: reportDom,
    /** 手动/超时兜底：立即全页扫描代码块并回传（web-ai-code 事件） */
    forceExtract: forceExtract,
    emit: emit,
  };

  function boot() {
    bootObserver();
    // 历史对话可能已含代码块：先建立基线，之后只回传“新出现”的代码
    setTimeout(function () {
      if (!baselineDone) {
        baselineDone = true;
        snapshot();
      }
      status("ready", siteName() + " 网页桥接已就绪");
      watchLogin();
    }, BASELINE_MS);

    // ---------- 登录态检测 ----------
    let loginState = null; // null=未知 true=已登录 false=需要登录
    function watchLogin() {
      const check = function () {
        const ok = !!findInput();
        if (ok === loginState) return;
        loginState = ok;
        if (ok) {
          status("login-ok", "已检测到输入框，登录状态正常");
        } else {
          status("login-required", "未检测到输入框：请先登录 " + siteName() + "（或会话已过期，请刷新/重新登录）");
        }
      };
      check();
      setInterval(check, 8000);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }

  status("boot", siteName() + " 网页桥接已注入");
})();
