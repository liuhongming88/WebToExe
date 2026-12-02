/* ============================================================
   WebToExeLhm 手机远控 · 客户端逻辑
   协议 v1（P0 定稿 docs/multimodal-protocol-v1.md）：
     - 帧信封 { v, type, id, ts, payload }
     - type ∈ hello|auth|auth_result|heartbeat|task|task_ack|stream|done|error|ping|pong
     - 配对：一次性 token → auth 帧 → auth_result { ok, sessionId, expiresAt }
     - 心跳：客户端发 heartbeat{status,lastTaskId} 20s；服务端 ping→客户端回 pong；
             60s 无活动 → 断线重连
     - 指令白名单（payload.cmd）：task:start|task:status|artifact:list|artifact:get|
                    screen:capture|file:push|file:pull
   ============================================================ */
(function () {
  "use strict";

  var V = 1;                    // 协议版本
  var MIN_V = 1, MAX_V = 1;     // 版本协商窗口（hello.minV/maxV）
  var HEARTBEAT_MS = 20000;     // 20s 心跳
  var HEARTBEAT_TIMEOUT_MS = 60000; // 60s 无服务端活动 → 重连
  var CONNECT_TIMEOUT_MS = 20000;   // 20s 内没连上电脑 → 明确报错，不再无限转圈
  var INITIAL_RETRY_MAX = 2;        // 首次连不上自动重试 2 次（跨网/WiFi 抖动）
  var RECONNECT_BASE_MS = 1000; // 重连指数退避（协议 §3：1s→2s→4s→8s，上限 30s）
  var RECONNECT_MAX_MS = 30000;
  var LS_KEY = "wte_mobile_conn";

  var COMMANDS = [
    { cmd: "task:start", label: "发起任务", argHint: "任务描述（可带 @员工 前缀）" },
    { cmd: "task:status", label: "任务状态", argHint: "任务 id（可选，空=最近任务）" },
    { cmd: "artifact:list", label: "产物列表", argHint: "" },
    { cmd: "artifact:get", label: "取产物", argHint: "产物 id（列表里给的）或完整路径" },
    { cmd: "screen:capture", label: "截图", argHint: "" },
    { cmd: "file:push", label: "推送文件", argHint: "文件名（内容在下方输入）" },
    { cmd: "file:pull", label: "拉取文件", argHint: "纯文件名（不支持子目录，如 hello.exe）" }
  ];

  // ---------- DOM ----------
  var $ = function (id) { return document.getElementById(id); };
  var el = {
    screenConnect: $("screen-connect"),
    screenSession: $("screen-session"),
    connectForm: $("connect-form"),
    inpServer: $("inp-server"),
    inpPort: $("inp-port"),
    inpPair: $("inp-pair"),
    inpPath: $("inp-path"),
    btnConnect: $("btn-connect"),
    btnConnectLabel: $("btn-connect").querySelector(".btn-label"),
    btnConnectSpin: $("btn-connect").querySelector(".btn-spinner"),
    connectHint: $("connect-hint"),
    btnAdv: $("btn-adv"),
    advFields: $("adv-fields"),
    srvSummary: $("srv-summary"),
    connDot: $("conn-dot"),
    connStatus: $("conn-status"),
    connAddr: $("conn-addr"),
    btnDisconnect: $("btn-disconnect"),
    cmdChips: $("cmd-chips"),
    cmdArgbar: $("cmd-argbar"),
    cmdArg: $("cmd-arg"),
    btnCmdGo: $("btn-cmd-go"),
    btnCmdCancel: $("btn-cmd-cancel"),
    stream: $("stream"),
    composer: $("composer-text"),
    btnSend: $("btn-send"),
    btnAt: $("btn-at"),
    toast: $("toast"),
    pet: $("pet"),
    petMini: $("pet-mini"),
    petEmoji: $("pet-emoji"),
    petMiniEmoji: $("pet-mini-emoji"),
    petLabel: $("pet-label"),
    petMood: $("pet-mood"),
    petSub: $("pet-sub"),
    // 扫码相关
    btnScan: $("btn-scan"),
    btnScanClose: $("btn-scan-close"),
    btnScanFlash: $("btn-scan-flash"),
    btnScanSwitch: $("btn-scan-switch"),
    btnScanPhoto: $("btn-scan-photo"),
    scanFile: $("scan-file"),
    screenScan: $("screen-scan"),
    scanHint: $("scan-hint"),
    scanError: $("scan-error"),
    qrReader: $("qr-reader")
  };

  // ---------- 状态 ----------
  var ws = null;
  var state = "disconnected"; // disconnected|connecting|authing|connected|reconnecting
  var connCfg = null;
  var sessionId = null;        // 服务端下发的会话 id：断线重连时带上它续接（§4.3），
                               // 避免重用已消费的一次性 pair token 而必然 bad_token
  var heartbeatTimer = null;
  var heartbeatTimeoutTimer = null;
  var lastServerActivity = 0;  // 最近一次收到服务端任意帧的时间戳（§8 判定断连）
  var reconnectTimer = null;
  var connectTimer = null;
  var reconnectAttempt = 0;
  var manualClose = false;
  var msgId = 0;
  var activeCmd = null;        // 当前选中的指令 chip
  var activeStreamEl = null;   // 正在追加的 stream 气泡
  var activeStreamPre = null;  // stream 气泡内的 pre（chunk 累加点）
  var pendingArgCmd = null;
  var lastTaskId = null;
  // 扫码状态
  var qrCodeInstance = null;       // html5-qrcode Html5Qrcode 实例
  var currentCamera = "environment"; // 或 "user"
  var scanning = false;           // 扫码是否进行中

  // ============================================================
  // 工具
  // ============================================================
  function nextId() { return "m" + (++msgId) + "_" + Date.now().toString(36); }
  function ts() { return Date.now(); }
  function frame(type, payload) {
    return { v: V, type: type, id: nextId(), ts: ts(), payload: payload || {} };
  }
  function safeJson(str) {
    try { return JSON.parse(str); } catch (e) { return null; }
  }
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function nowTime() {
    var d = new Date();
    function p(n) { return n < 10 ? "0" + n : "" + n; }
    return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }
  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.toast.hidden = true; }, 2600);
  }

  // ---------- 宠物气泡状态 ----------
  var PET_STATES = ["idle", "connecting", "connected", "compiling", "done", "err"];
  var PETS = {
    idle:       { emoji: "🐣", label: "等配对码",   mood: "待命中",     sub: "连接后即可远程指挥桌面端" },
    connecting: { emoji: "👀", label: "连接中",     mood: "正在连接…",  sub: "协商版本并发送配对码" },
    connected:  { emoji: "🐥", label: "已连接",     mood: "已就位",     sub: "随时可以下发指令" },
    compiling:  { emoji: "⚙️", label: "编译中",     mood: "忙起来了…",  sub: "桌面端正在编译你的指令" },
    done:       { emoji: "🎉", label: "完成",       mood: "搞定！",     sub: "任务完成，看看成果吧" },
    err:        { emoji: "😵", label: "出错",       mood: "遇到问题",   sub: "检查网络或配对码后重试" }
  };
  function setPet(mood) {
    var p = PETS[mood] || PETS.idle;
    var state = "pet-state-" + mood;
    [el.pet, el.petMini].forEach(function (node) {
      if (!node) return;
      PET_STATES.forEach(function (s) { node.classList.remove("pet-state-" + s); });
      node.classList.add(state);
    });
    if (el.petEmoji) el.petEmoji.textContent = p.emoji;
    if (el.petMiniEmoji) el.petMiniEmoji.textContent = p.emoji;
    if (el.petLabel) el.petLabel.textContent = p.label;
    if (el.petMood) el.petMood.textContent = p.mood;
    if (el.petSub) el.petSub.textContent = p.sub;
  }

  // 同源默认 WS 地址（若本页由桌面 WS 服务托管，自动取当前 host）
  function defaultWsUrl() {
    var proto = location.protocol === "https:" ? "wss" : "ws";
    return proto + "://" + location.host + "/v1/ws";
  }
  function hostFromLocation() { return location.hostname || ""; }
  function portFromLocation() { return location.port || ""; }

  // 解析 URL 参数（?pair=&host=&port=&path= 或 #/connect?…）
  function urlParams() {
    var q = {};
    var hash = location.hash.indexOf("?") >= 0 ? location.hash.slice(location.hash.indexOf("?") + 1) : "";
    var search = (location.search || "").replace(/^\?/, "");
    [search, hash].forEach(function (s) {
      s.split("&").forEach(function (kv) {
        if (!kv) return;
        var i = kv.indexOf("=");
        if (i < 0) { q[decodeURIComponent(kv)] = ""; return; }
        var k = decodeURIComponent(kv.slice(0, i));
        var v = decodeURIComponent(kv.slice(i + 1));
        if (!(k in q)) q[k] = v;
      });
    });
    return q;
  }

  // ---------- 日志渲染 ----------
  function addMsg(cls, html) {
    var d = document.createElement("div");
    d.className = "msg " + cls;
    d.innerHTML = html;
    el.stream.appendChild(d);
    scrollToBottom();
    return d;
  }
  function addSys(text) {
    return addMsg("sys", esc(text));
  }
  function addSent(text) {
    return addMsg("sent", '<div class="tag">' + esc(text) + "</div>");
  }
  function addRecv(text, meta) {
    return addMsg("recv", '<div class="tag">桌面端 · ' + esc(nowTime()) + "</div>" + esc(text) +
      (meta ? '<div class="meta">' + esc(meta) + "</div>" : ""));
  }
  function addErr(text) {
    return addMsg("err", '⚠ ' + esc(text));
  }

  // ---------- 产物列表分页（V8.4.7） ----------
  // 桌面端 artifact:list 返回 { artifacts, total, offset, limit, hasMore }。
  // 手机只能一屏一屏看，所以按页渲染，并提供上一页 / 下一页。
  var artPage = { offset: 0, limit: 20, total: 0 };

  function requestArtifactPage(offset) {
    artPage.offset = Math.max(0, offset || 0);
    sendCommand("artifact:list", null);
  }

  function renderArtifactPage(p, meta) {
    var rows = p.artifacts || [];
    var total = typeof p.total === "number" ? p.total : rows.length;
    var limit = p.limit || artPage.limit;
    var offset = typeof p.offset === "number" ? p.offset : artPage.offset;
    artPage.total = total;
    artPage.limit = limit;
    artPage.offset = offset;

    var box = addMsg("recv", '<div class="tag">桌面端 · ' + esc(nowTime()) + "</div>" +
      esc(rows.length
        ? rows.map(function (a) {
            return "· " + (a.name || a.id) + " (" + (a.kind || "") + " " + (a.size || "") + ")";
          }).join("\n")
        : "（无产物）") +
      (meta ? '<div class="meta">' + esc(meta) + "</div>" : ""));

    if (total <= limit) return box; // 只有一页，不用分页条

    var pageNo = Math.floor(offset / limit) + 1;
    var pageMax = Math.max(1, Math.ceil(total / limit));
    var bar = document.createElement("div");
    bar.className = "pager";
    bar.innerHTML =
      '<span class="pager-info">第 ' + pageNo + " / " + pageMax + " 页 · 共 " + total + " 项</span>";

    var prev = document.createElement("button");
    prev.type = "button";
    prev.className = "btn btn-sm btn-ghost2";
    prev.textContent = "上一页";
    prev.disabled = offset <= 0;
    prev.onclick = function () { requestArtifactPage(Math.max(0, offset - limit)); };

    var next = document.createElement("button");
    next.type = "button";
    next.className = "btn btn-sm btn-primary";
    next.textContent = "下一页";
    next.disabled = offset + rows.length >= total;
    next.onclick = function () { requestArtifactPage(offset + limit); };

    bar.appendChild(prev);
    bar.appendChild(next);
    box.appendChild(bar);
    scrollToBottom();
    return box;
  }

  function scrollToBottom() {
    el.stream.scrollTop = el.stream.scrollHeight;
  }

  // 追加流式 chunk 到上一个 stream 气泡
  function appendStream(text) {
    if (!activeStreamEl || !activeStreamEl.isConnected) {
      activeStreamEl = addMsg("stream", "");
      var tag = document.createElement("div");
      tag.className = "tag";
      tag.textContent = "流式 · " + nowTime();
      activeStreamPre = document.createElement("pre");
      activeStreamEl.appendChild(tag);
      activeStreamEl.appendChild(activeStreamPre);
    }
    activeStreamPre.textContent += text;
    scrollToBottom();
  }
  function closeStream(meta) {
    if (activeStreamEl && activeStreamEl.isConnected) {
      if (meta) {
        var m = document.createElement("div");
        m.className = "meta";
        m.textContent = meta;
        activeStreamEl.appendChild(m);
      }
    }
    activeStreamEl = null;
    activeStreamPre = null;
  }

  // ============================================================
  // 状态机渲染
  // ============================================================
  function setConnUI(status, dotCls) {
    el.connStatus.textContent = status;
    el.connDot.className = "dot " + dotCls;
    // 宠物随连接状态联动
    var s = String(status || "");
    var mood = "idle";
    if (/连接中|重连|配对/.test(s)) mood = "connecting";
    else if (/已连接|已配对|就位/.test(s)) mood = "connected";
    else if (/失败|断开|不兼容/.test(s)) mood = "err";
    setPet(mood);
  }
  function setConnectBusy(busy) {
    el.btnConnect.disabled = busy;
    el.btnConnectLabel.textContent = busy ? "连接中…" : "连接并配对";
    el.btnConnectSpin.hidden = !busy;
  }
  function showScreen(screen) {
    el.screenConnect.hidden = screen !== "connect";
    el.screenSession.hidden = screen !== "session";
  }
  function showConnectHint(kind, text) {
    el.connectHint.hidden = !text;
    el.connectHint.className = "hint-line" + (kind ? " " + kind : "");
    el.connectHint.textContent = text || "";
  }

  // ============================================================
  // WS 连接 + 握手
  // ============================================================
  function buildWsUrl(cfg) {
    var proto = cfg.wss ? "wss" : "ws";
    var host = (cfg.host || "127.0.0.1");
    var port = cfg.port ? (":" + cfg.port) : "";
    var path = (cfg.path || "/v1/ws");
    if (path.charAt(0) !== "/") path = "/" + path;
    return proto + "://" + host + port + path;
  }

  function connect(cfg, opts) {
    opts = opts || {};
    clearTimers();
    manualClose = false;
    state = "connecting";
    connCfg = cfg;
    reconnectAttempt = opts.reconnect ? reconnectAttempt : 0;
    setConnUI("连接中…", "dot-connecting");
    showScreen("session");
    setConnectBusy(false);

    var url = buildWsUrl(cfg);
    el.connAddr.textContent = url;

    var socket;
    try {
      socket = new WebSocket(url);
    } catch (e) {
      onWsError(new Error("无法建立连接：" + e.message));
      return;
    }
    ws = socket;

    // 20 秒连接超时：没连上就明确报错并给诊断，不再一直「连接中…」
    clearConnectTimer();
    connectTimer = setTimeout(function () {
      if (ws !== socket || (state !== "connecting" && state !== "authing")) return;
      addSys("连接超时：20 秒内没能连上电脑");
      closeWs();
      state = "disconnected";
      setConnUI("连接超时", "dot-off");
      showScreen("connect");
      showConnectHint("err", offlineHint("20 秒超时"));
    }, CONNECT_TIMEOUT_MS);

    socket.onopen = function () {
      // 握手：先 hello（版本协商 minV/maxV + 能力声明，协议 §3），再 auth（配对）
      state = "connecting";
      addSys("已建立 WS 连接，正在协商版本…");
      sendRaw(frame("hello", {
        minV: MIN_V, maxV: MAX_V,
        client: "wte-mobile",
        capabilities: ["task", "artifact", "screen"]
      }));
    };

    socket.onmessage = function (ev) { handleFrame(ev.data); };

    socket.onclose = function (ev) {
      var wasConnected = state === "connected" || state === "authing";
      var wasReconnect = state === "reconnecting";
      ws = null;
      clearConnectTimer();
      stopHeartbeat();
      closeStream("连接已断开");
      if (manualClose) {
        state = "disconnected";
        setConnUI("已断开", "dot-off");
        addSys("已主动断开连接");
        return;
      }
      // 首次连不上也自动重试（WiFi 抖动 / Tailscale 刚切网），最多 2 次
      if (!opts.noReconnect && (wasConnected || wasReconnect || reconnectAttempt < INITIAL_RETRY_MAX)) {
        scheduleReconnect(ev.code);
      } else {
        state = "disconnected";
        setConnUI("连接断开", "dot-off");
        showScreen("connect");
        showConnectHint("err", offlineHint(ev.reason || ("code=" + ev.code)));
      }
    };

    socket.onerror = function () {
      // onclose 会跟着触发；这里只做兜底提示
      if (state !== "connected") {
        setConnUI("连接失败", "dot-off");
      }
    };
  }

  function sendRaw(obj) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(obj));
    return true;
  }

  function handleFrame(raw) {
    var f = safeJson(raw);
    if (!f) { addErr("收到无法解析的帧"); return; }

    // 协议 §8：任意服务端帧都算「活动」，刷新断连计时
    lastServerActivity = Date.now();

    // 服务端 ping（S→C）→ 客户端回 pong（C→S）。
    // 注意：断连判定用的是 lastServerActivity（任意帧都刷新），不是 pong——服务端
    // 不下发 pong，客户端 heartbeat 帧服务端也静默忽略；保活靠「服务端 ping + 任意帧刷新活动」。
    if (f.type === "ping") { sendRaw(frame("pong")); return; }

    switch (f.type) {
      case "hello":
        // 服务端 hello ack（协议 §9.1 ②：{ minV, maxV, server, pairRequired }）→ 进入 auth
        if (state === "connecting") {
          var p = f.payload || {};
          // 版本协商：服务端窗口与客户端窗口必须重叠，否则友好报错（error:bad_version）
          if (p.minV != null && p.maxV != null) {
            var overlap = Math.max(MIN_V, p.minV) <= Math.min(MAX_V, p.maxV);
            if (!overlap) {
              state = "disconnected";
              setConnUI("版本不兼容", "dot-off");
              addErr("版本不兼容：客户端 v" + MIN_V + "~v" + MAX_V + "，服务端 v" + p.minV + "~v" + p.maxV + "。请升级页面。");
              showScreen("connect");
              showConnectHint("err", "版本不兼容，请升级手机端页面后重试。");
              closeWs();
              break;
            }
          }
          state = "authing";
          setConnUI("正在配对…", "dot-connecting");
          addSys("版本协商完成（服务端 minV=" + p.minV + " maxV=" + p.maxV + "），发送配对码…");
          // 断线重连：有 sessionId 时带上它走服务端 resume_session 续接（不烧一次性 token）；
          // 首连 sessionId 为空 → 回退到 pair token。undefined 在 JSON 序列化时被丢弃。
          sendRaw(frame("auth", { token: connCfg.pair || "", sessionId: sessionId || undefined }));
        }
        break;

      case "auth_result":
        // 服务端配对确认（协议 §2 auth_result，S→C）
        if (state === "authing" || state === "connecting") {
          var ok = f.payload && f.payload.ok;
          if (ok === false || f.payload && f.payload.error) {
            onAuthFail(f.payload);
          } else {
            onConnected(f.payload);
          }
        }
        break;

      case "done":
        // 流式任务终帧（协议 §2 done，S→C）：仅 connected 态下是任务完成
        if (state === "connected") {
          onCommandDone(f);
        }
        break;

      case "auth":
        // 服务端可能主动要求 auth
        if (state === "connecting") {
          state = "authing";
          setConnUI("正在配对…", "dot-connecting");
          // 断线重连：有 sessionId 时带上它走服务端 resume_session 续接（不烧一次性 token）；
          // 首连 sessionId 为空 → 回退到 pair token。undefined 在 JSON 序列化时被丢弃。
          sendRaw(frame("auth", { token: connCfg.pair || "", sessionId: sessionId || undefined }));
        }
        break;

      case "task_ack":
        onTaskAck(f);
        break;

      case "stream":
        onStreamFrame(f);
        break;

      case "error":
        onErrorFrame(f);
        break;

      default:
        // 未知类型：宽容显示
        addRecv(JSON.stringify(f.payload || f, null, 2), "type=" + f.type);
    }
  }

  function onConnected(payload) {
    state = "connected";
    reconnectAttempt = 0;
    clearConnectTimer();
    // 存下服务端会话 id：掉线重连时 auth 帧带它续接，不重烧一次性 pair token
    if (payload && payload.sessionId) sessionId = payload.sessionId;
    setConnUI("已连接 · 已配对", "dot-on");
    addSys("✅ 配对成功，会话已建立。可以下发指令。");
    startHeartbeat();
    saveConn(connCfg);
    showConnectHint("", "");
    // 配对成功后从地址栏清掉一次性 pair token：刷新/返回/历史重开时不再自动重用
    // 已消费的 token（必然 bad_token 配对失败）。会话续接改走 sessionId。
    try {
      if (location.search && /[?&]pair=/.test(location.search)) {
        var cleaned = location.search.replace(/([?&])pair=[^&]*&?/, "$1").replace(/[?&]$/, "");
        history.replaceState(null, "", location.pathname + cleaned + location.hash);
      }
    } catch (e) {}
    // 展示会话信息
    if (payload && (payload.session || payload.device || payload.sessionId)) {
      addSys("会话：" + JSON.stringify(payload));
    }
  }

  function onAuthFail(payload) {
    state = "disconnected";
    setConnUI("配对失败", "dot-off");
    // 配对彻底失败：会话 id 已失效（或 token 被耗尽），清掉避免重连反复用过期 id
    sessionId = null;
    var msg = (payload && (payload.message || payload.error)) || "配对失败";
    addErr(msg);
    showScreen("connect");
    showConnectHint("err", "配对失败：" + msg + "。请确认配对码未过期。");
    stopHeartbeat();
    closeWs();
  }

  function onErrorFrame(f) {
    var p = f.payload || {};
    var code = p.code || "";
    var message = p.message || p.error || "未知错误";
    // 协议 §6 错误码表 → 友好提示
    var text = message;
    switch (code) {
      case "bad_version": text = "版本不兼容，请升级手机端页面"; break;
      case "bad_frame": text = "帧格式有误：" + message; break;
      case "not_authed": text = "未配对，请重新连接"; break;
      case "bad_token": text = "配对码错误或已过期"; break;
      case "not_allowed": text = "指令不在白名单内或路径越界，已拒绝"; break;
      case "rate_limited": text = "操作过于频繁，请稍后再试"; break;
      case "path_denied": text = "路径越界，已拒绝"; break;
      case "payload_too_large": text = "回传内容超限"; break;
      default:
        if (/not_allowed|not permitted|白名单/.test(String(message))) text = "指令不在白名单内，已拒绝";
        else if (/bad_token|token|配对码|auth|pair/i.test(String(message))) text = "配对失败：" + message;
        else if (/bad_version|版本/i.test(String(message))) text = "版本不兼容：" + message;
    }
    addErr(text);
    if (state === "authing" || state === "connecting") {
      state = "disconnected";
      setConnUI("配对失败", "dot-off");
      showScreen("connect");
      showConnectHint("err", "配对失败：" + message);
    }
  }

  // ---------- 心跳（协议 §8）----------
  // 客户端每 20s 发 heartbeat{status,lastTaskId}；服务端 ping→客户端回 pong；
  // 60s 无服务端活动（ping/heartbeat/任何帧）→ 主动重连。
  function startHeartbeat() {
    lastServerActivity = Date.now();
    stopHeartbeat();
    heartbeatTimer = setInterval(function () {
      sendRaw(frame("heartbeat", { status: "idle", lastTaskId: lastTaskId }));
      if (Date.now() - lastServerActivity > HEARTBEAT_TIMEOUT_MS) {
        addSys("心跳超时，正在重连…");
        forceReconnect();
      }
    }, HEARTBEAT_MS);
  }
  function stopHeartbeat() {
    clearInterval(heartbeatTimer);
    clearTimeout(heartbeatTimeoutTimer);
    heartbeatTimer = heartbeatTimeoutTimer = null;
  }

  // ---------- 重连 ----------
  function scheduleReconnect(code) {
    var delay = Math.min(RECONNECT_BASE_MS * Math.pow(2, reconnectAttempt), RECONNECT_MAX_MS);
    reconnectAttempt++;
    setConnUI("连接断开，重连中…", "dot-connecting");
    addSys("连接断开（code=" + code + "），" + Math.round(delay / 1000) + "s 后重连…");
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(function () {
      connect(connCfg, { reconnect: true });
    }, delay);
  }
  function forceReconnect() {
    closeWs();
    scheduleReconnect(1006);
  }

  // ---------- 指令（协议 §5：payload.cmd 枚举 + 各命令字段） ----------
  // UTF-8 安全 base64（file:push.dataBase64）
  function toBase64(s) {
    try { return btoa(unescape(encodeURIComponent(s))); }
    catch (e) { return btoa(String(s)); }
  }
  function sendCommand(cmd, arg) {
    var payload = { cmd: cmd };
    if (cmd === "file:push") {
      // 协议 §5：{ path, dataBase64 }；arg=文件名，内容从 composer 取
      payload.path = arg;
      payload.dataBase64 = toBase64(el.composer.value);
      el.composer.value = "";
    } else if (cmd === "task:start") {
      payload.prompt = arg;           // { prompt }
    } else if (cmd === "task:status") {
      payload.taskId = arg;           // { taskId }
    } else if (cmd === "artifact:get") {
      payload.artifactId = arg;       // { artifactId }
    } else if (cmd === "file:pull") {
      payload.path = arg;             // { path }
    } else if (cmd === "artifact:list") {
      // 分页参数：桌面端按 offset/limit 切片返回（V8.4.7）
      payload.offset = artPage.offset;
      payload.limit = artPage.limit;
    } else if (arg != null && arg !== "") {
      payload.arg = arg;              // 其它（artifact:list/screen:capture 无参）
    }
    var f = frame("task", payload);
    if (!sendRaw(f)) { addErr("未连接，发送失败"); return; }
    addSent(cmd + (arg ? " · " + arg : ""));
    // task:start 会触发桌面端编译 → 宠物进入编译状态
    if (cmd === "task:start") setPet("compiling");
    // 新指令 → 关闭上一个未闭合的 stream 气泡
    closeStream();
  }

  function onTaskAck(f) {
    var p = f.payload || {};
    if (p.taskId) lastTaskId = p.taskId;
    addRecv("任务已受理：" + (p.taskId || p.id || ""), "ack " + (p.cmd || ""));
  }
  function onStreamFrame(f) {
    var p = f.payload || {};
    var chunk = p.chunk != null ? p.chunk : (p.delta != null ? p.delta : "");
    if (chunk === "" && p.data != null) chunk = p.data;
    if (typeof chunk !== "string") {
      try { chunk = JSON.stringify(chunk); } catch (e) { chunk = String(chunk); }
    }
    appendStream(chunk);
  }
  function onCommandDone(f) {
    var p = f.payload || {};
    var ok = p.ok !== false;
    var meta = "done · " + (p.cmd || "");
    if (!ok) {
      setPet("err");
      addErr("执行失败：" + (p.message || p.error || "未知"));
      closeStream();
      return;
    }
    setPet("done");
    // 协议 §5 各命令的 done 负载结构渲染
    if (p.imageBase64) {
      // screen:capture → done { imageBase64, width, height }
      var img = document.createElement("img");
      img.src = "data:image/png;base64," + p.imageBase64;
      img.style.maxWidth = "100%";
      img.style.borderRadius = "8px";
      img.style.display = "block";
      img.style.margin = "4px 0";
      var box = addMsg("recv", '<div class="tag">截图 · ' + esc(nowTime()) + "</div>");
      box.appendChild(img);
      if (p.width || p.height) {
        var m = document.createElement("div");
        m.className = "meta";
        m.textContent = (p.width || "?") + "×" + (p.height || "?") + " PNG";
        box.appendChild(m);
      }
    } else if (Array.isArray(p.artifacts)) {
      // artifact:list → done { artifacts:[{id,name,kind,size,updatedAt}], total, offset, limit, hasMore }
      // 手机屏小：一页 20 条 + 上一页/下一页，不再把整目录一次糊在屏幕上（V8.4.7）
      renderArtifactPage(p, meta);
    } else if (p.status != null) {
      // task:status → done { status, progress }
      addRecv("状态：" + p.status + (p.progress != null ? " · " + p.progress : ""), meta);
    } else if (p.result && typeof p.result === "object") {
      addRecv(JSON.stringify(p.result, null, 2), meta);
    } else if (p.result != null) {
      addRecv(String(p.result), meta);
    } else if (p.message) {
      addRecv(p.message, meta);
    } else {
      addRecv("完成", meta);
    }
    closeStream();
  }

  // ---------- 持久化 ----------
  function saveConn(cfg) {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        host: cfg.host, port: cfg.port, path: cfg.path, wss: cfg.wss
      }));
    } catch (e) {}
  }
  function loadConn() {
    try {
      var s = localStorage.getItem(LS_KEY);
      if (!s) return null;
      var c = safeJson(s);
      return c && c.host ? c : null;
    } catch (e) { return null; }
  }

  // ============================================================
  // UI 绑定
  // ============================================================
  function fillForm(cfg) {
    if (cfg.host) el.inpServer.value = cfg.host;
    if (cfg.port) el.inpPort.value = cfg.port;
    if (cfg.path) el.inpPath.value = cfg.path;
    if (cfg.pair) el.inpPair.value = cfg.pair;
  }

  function readForm() {
    var host = (el.inpServer.value || "").trim();
    if (!host) host = hostFromLocation() || defaultsHost() || "127.0.0.1";
    var port = (el.inpPort.value || "").trim() || portFromLocation() || (defaultsCfg() && String(defaultsCfg().port || ""));
    var path = (el.inpPath.value || "").trim() || "/v1/ws";
    var pair = (el.inpPair.value || "").trim();
    // 4G/5G 远端：APK 内置的是 https/wss 地址（隧道 443）；只有用户没改 host 时才沿用
    var d = defaultsCfg();
    var wss = location.protocol === "https:" || (!!(d && d.secure) && host === d.host);
    var cfg = { host: host, port: port, path: path, pair: pair, wss: wss };
    return cfg;
  }

  function connectFromForm() {
    if (!el.inpPair.value.trim()) {
      showConnectHint("err", "请先输入配对码（在桌面端扫码页获取）");
      el.inpPair.focus();
      return;
    }
    showConnectHint("", "");
    var cfg = readForm();
    if (el.inpPair.value.trim().length < 4) {
      showConnectHint("err", "配对码过短，请确认完整 token");
      return;
    }
    saveConn(cfg);
    connect(cfg);
  }

  function disconnect() {
    manualClose = true;
    closeWs();
    state = "disconnected";
    setConnUI("已断开", "dot-off");
    setPet("idle");
    stopHeartbeat();
    closeStream();
    showScreen("connect");
  }

  function closeWs() {
    clearTimeout(reconnectTimer);
    clearConnectTimer();
    if (ws) {
      try { ws.onclose = null; ws.onmessage = null; ws.onerror = null; ws.onopen = null; } catch (e) {}
      try { ws.close(); } catch (e) {}
      ws = null;
    }
  }
  function clearConnectTimer() {
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  }
  function clearTimers() {
    clearTimeout(reconnectTimer);
    clearConnectTimer();
    stopHeartbeat();
  }
  /** 连不上电脑时的可执行诊断（同 WiFi / Tailscale / 微信浏览器限制） */
  function offlineHint(reason) {
    return "连不上电脑" + (reason ? "（" + reason + "）" : "") +
      "。请逐项确认：① 手机与电脑连同一个 WiFi；② 要跨网（4G/5G）必须电脑和手机都登录 Tailscale，并扫码用 100.x 地址；" +
      "③ 微信内置浏览器可能拦截连接，点右上角「…」→ 在系统浏览器打开再试。";
  }

  function selectCmd(cmd) {
    activeCmd = cmd;
    var chips = el.cmdChips.querySelectorAll(".chip");
    for (var i = 0; i < chips.length; i++) {
      chips[i].classList.toggle("active", chips[i].getAttribute("data-cmd") === cmd);
    }
    // 无参数指令直接发送
    var needArg = /^(task:status|artifact:get|file:pull|file:push)$/.test(cmd);
    if (!needArg) {
      el.cmdArgbar.hidden = true;
      sendCommand(cmd);
      return;
    }
    // 有参数指令展示参数栏
    var meta = COMMANDS.filter(function (c) { return c.cmd === cmd; })[0];
    el.cmdArg.value = "";
    el.cmdArg.placeholder = (meta && meta.argHint) || "参数";
    el.cmdArgbar.hidden = false;
    pendingArgCmd = cmd;
    el.cmdArg.focus();
  }

  function runPendingArgCmd() {
    var cmd = pendingArgCmd;
    if (!cmd) return;
    var arg = el.cmdArg.value.trim();
    if (cmd === "file:push" && !arg) { toast("请填写文件名"); return; }
    sendCommand(cmd, arg);
    pendingArgCmd = null;
    el.cmdArgbar.hidden = true;
    el.cmdArg.value = "";
  }

  function sendFreeText() {
    var text = el.composer.value.trim();
    if (!text) return;
    // 协议 §5/§7：task:start { prompt, employee? }；`@员工 指令` → 拆出 employee
    var payload = { cmd: "task:start" };
    var m = text.match(/^@([^\s@]+)\s*(.*)$/);
    if (m) {
      payload.employee = m[1];
      payload.prompt = m[2] || "";
    } else {
      payload.prompt = text;
    }
    if (!sendRaw(frame("task", payload))) {
      addErr("未连接，发送失败");
      return;
    }
    addSent(text);
    el.composer.value = "";
    setPet("compiling");
    closeStream();
  }

  /** APK 构建时固化的服务器（file:// 域没有 location.host，靠它免填 IP）。 */
  function defaultsCfg() {
    var d = window.__WTE_DEFAULT_SERVER__;
    return d && d.host ? d : null;
  }
  function defaultsHost() { var d = defaultsCfg(); return d ? d.host : ""; }

  function init() {
    // 自动读取 URL 参数（二维码携带）
    var q = urlParams();
    var saved = loadConn();
    var d = defaultsCfg();
    var cfg = {
      host: q.host || (saved && saved.host) || (d && d.host) || hostFromLocation(),
      port: q.port || (saved && saved.port) || (d && d.port) || portFromLocation(),
      path: q.path || (saved && saved.path) || "/v1/ws",
      pair: q.pair || ""
    };
    if (q.pair) cfg.host = q.host || (d && d.host) || hostFromLocation();
    fillForm(cfg);

    // APK 模式：内置服务器已固化 → 只露配对码，服务器/端口收进「高级」
    if (d) {
      document.body.classList.add("apk-mode");
      if (el.srvSummary) {
        el.srvSummary.textContent = "内置服务器：" + d.host + (d.port ? ":" + d.port : "");
      }
      if (el.btnAdv && el.advFields) {
        el.btnAdv.addEventListener("click", function () {
          el.advFields.hidden = !el.advFields.hidden;
          el.btnAdv.textContent = el.advFields.hidden ? "修改" : "收起";
        });
      }
    } else if (el.srvSummary) {
      var shownHost = cfg.host || "自动";
      el.srvSummary.textContent = "服务器：" + shownHost + (cfg.port ? ":" + cfg.port : "");
    }

    // 事件绑定
    el.connectForm.addEventListener("submit", function (e) { e.preventDefault(); connectFromForm(); });
    el.btnDisconnect.addEventListener("click", disconnect);

    el.cmdChips.addEventListener("click", function (e) {
      var chip = e.target.closest(".chip");
      if (chip) selectCmd(chip.getAttribute("data-cmd"));
    });
    el.btnCmdGo.addEventListener("click", runPendingArgCmd);
    el.btnCmdCancel.addEventListener("click", function () {
      pendingArgCmd = null; el.cmdArgbar.hidden = true; el.cmdArg.value = "";
      var chips = el.cmdChips.querySelectorAll(".chip");
      for (var i = 0; i < chips.length; i++) chips[i].classList.remove("active");
      activeCmd = null;
    });
    el.cmdArg.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); runPendingArgCmd(); }
    });

    el.btnSend.addEventListener("click", sendFreeText);
    el.composer.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendFreeText(); }
    });
    el.composer.addEventListener("input", function () {
      el.composer.style.height = "auto";
      el.composer.style.height = Math.min(el.composer.scrollHeight, 96) + "px";
    });
    el.btnAt.addEventListener("click", function () {
      el.composer.focus();
      var v = el.composer.value;
      el.composer.value = (v && !v.endsWith(" ") ? v + " " : v) + "@";
      el.composer.selectionStart = el.composer.selectionEnd = el.composer.value.length;
    });

    // 扫码事件绑定
    el.btnScan.addEventListener("click", startScan);
    el.btnScanClose.addEventListener("click", stopScan);
    el.btnScanSwitch.addEventListener("click", function () {
      currentCamera = currentCamera === "environment" ? "user" : "environment";
      restartScan();
    });
    // 拍照扫码兜底：HTTP 页面 / 微信内置浏览器 / 系统拒绝摄像头时仍能连上
    el.btnScanPhoto.addEventListener("click", function () {
      if (el.scanFile) el.scanFile.click();
    });
    el.scanFile.addEventListener("change", function () {
      var f = el.scanFile.files && el.scanFile.files[0];
      if (f) decodeQrFile(f);
      el.scanFile.value = ""; // 允许重复选择同一张照片
    });

    // 页面可见性变化 → 暂停/恢复扫码
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden" && scanning) stopScan();
    });

    // 二维码带码 → 自动连接
    if (q.pair) {
      setTimeout(function () {
        showConnectHint("ok", "检测到配对码，正在自动连接…");
        connectFromForm();
      }, 400);
    }
  }

  // ============================================================
  // 扫码（html5-qrcode）
  // ============================================================
  function showScanError(msg) {
    el.scanError.hidden = !msg;
    el.scanError.textContent = msg || "";
  }

  /** 摄像头为什么调不起来（给用户可执行的原因，而不是裸报错）。 */
  function cameraBlockedHint() {
    var tips = [];
    if (!window.isSecureContext) {
      tips.push("当前是 HTTP 页面，iOS/Chrome 都不允许网页直接取摄像头");
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      tips.push("当前浏览器/WebView 不支持摄像头取流");
    }
    if (/MicroMessenger/i.test(navigator.userAgent || "")) {
      tips.push("微信内置浏览器限制摄像头，请用系统浏览器打开");
    }
    return tips.join("；");
  }

  /** 拍照扫码：用 &lt;input type=file capture&gt; 拍照后在本地解码，不需要实时取流。 */
  function decodeQrFile(file) {
    if (typeof Html5Qrcode === "undefined") {
      toast("扫码库加载失败，请刷新页面重试");
      return;
    }
    showScanError("");
    el.scanHint.textContent = "正在识别照片…";
    var inst = new Html5Qrcode("qr-file-reader");
    inst.scanFile(file, false).then(function (text) {
      try { inst.clear(); } catch (e) { /* 清理失败不影响结果 */ }
      onQrCodeDecoded(text);
    }).catch(function (err) {
      try { inst.clear(); } catch (e) { /* ignore */ }
      var msg = String(err && err.message ? err.message : err);
      showScanError("照片里没识别到二维码（" + msg + "）。请对准桌面端二维码重拍，或手动填写配对码。");
      el.scanHint.textContent = "将二维码对准摄像头";
    });
  }

  function startScan() {
    // 检查 html5-qrcode 是否加载
    if (typeof Html5Qrcode === "undefined") {
      toast("扫码库加载失败，请刷新页面重试");
      return;
    }
    showScanError("");
    el.screenScan.hidden = false;
    scanning = true;
    el.scanHint.textContent = "正在启动摄像头…";

    var config = {
      fps: 10,
      qrbox: function (vw, vh) {
        var side = Math.min(vw, vh) * 0.55;
        return { width: side, height: side };
      },
      aspectRatio: 1.0
    };

    Html5Qrcode.getCameras().then(function (devices) {
      // 至少有 1 个摄像头 → 可以显示切换按钮
      if (devices.length >= 2) el.btnScanSwitch.hidden = false;
      else el.btnScanSwitch.hidden = true;

      qrCodeInstance = new Html5Qrcode("qr-reader");
      el.scanHint.textContent = "将二维码对准摄像头";

      qrCodeInstance.start(
        currentCamera === "environment" ? { facingMode: "environment" } : "user",
        config,
        onQrCodeDecoded,
        function (err) {
          // 非致命错误（还在扫描中）
        }
      ).then(function () {
        scanning = true;
      }).catch(function (err) {
        scanning = false;
        var msg = String(err && err.message ? err.message : err);
        var hint = cameraBlockedHint();
        if (/not.*allowed|denied|permission/i.test(msg)) {
          showScanError(
            "摄像头权限被拒绝" + (hint ? "（" + hint + "）" : "") +
              "。请点下方【📷 拍照扫码】，或手动填写配对码。"
          );
        } else if (/NotFoundError|no.*device|camera/i.test(msg)) {
          showScanError("没找到摄像头设备。请点【📷 拍照扫码】或手动填写配对码。");
        } else {
          showScanError("启动摄像头失败：" + msg + "。请点【📷 拍照扫码】或手动填写配对码。");
        }
        el.scanHint.textContent = "摄像头不可用 → 拍照扫码 / 手动填写";
      });
    }).catch(function (err) {
      var msg = String(err && err.message ? err.message : err);
      var hint = cameraBlockedHint();
      showScanError(
        "枚举摄像头失败：" + msg + (hint ? "（" + hint + "）" : "") +
          "。请点下方【📷 拍照扫码】，或关闭后手动填写配对码。"
      );
      el.scanHint.textContent = "摄像头不可用 → 拍照扫码 / 手动填写";
    });
  }

  function stopScan() {
    scanning = false;
    if (qrCodeInstance) {
      qrCodeInstance.stop().then(function () {
        qrCodeInstance.clear();
      }).catch(function () {});
      qrCodeInstance = null;
    }
    el.screenScan.hidden = true;
    showScanError("");
  }

  function restartScan() {
    stopScan();
    setTimeout(startScan, 250);
  }

  /** 扫码结果回调：桌面端二维码格式：
   *    https://wte.app/pair?host=192.168.1.100&port=8787&pair=xxxxxx
   *  或纯 JSON：{"host":"192.168.1.100","port":8787,"pair":"xxxxxx"}
   *  或纯 URL 参数串：?host=xxx&port=xxx&pair=xxx
   */
  function onQrCodeDecoded(raw) {
    try {
      var cfg = parseQrPayload(raw);
      if (!cfg || !cfg.pair) {
        showScanError("二维码里没找到配对码，确认是桌面端生成的？");
        return;
      }
      // 停扫码
      stopScan();
      // 填表单
      fillForm(cfg);
      toast("扫码成功，正在连接…");
      setTimeout(connectFromForm, 400);
    } catch (e) {
      showScanError("解析二维码失败：" + e.message);
    }
  }

  function parseQrPayload(raw) {
    if (!raw) return null;
    raw = String(raw).trim();

    // 1. JSON 格式 {"host":"...","port":...,"pair":"..."}
    if (raw.charAt(0) === "{" || raw.charAt(0) === "[") {
      try {
        var obj = JSON.parse(raw);
        return {
          host: obj.host || obj.ip || "",
          port: obj.port || "",
          path: obj.path || "/v1/ws",
          pair: obj.pair || obj.token || obj.code || ""
        };
      } catch (e) { /* fallthrough */ }
    }

    // 2. URL 格式（带 ? 或 #/）
    var questionIdx = raw.indexOf("?");
    var hashIdx = raw.indexOf("#");
    var startIdx = -1;
    if (questionIdx >= 0) startIdx = questionIdx + 1;
    if (hashIdx >= 0) {
      var afterHash = hashIdx + 1;
      var qInHash = raw.indexOf("?", afterHash);
      if (qInHash >= 0) startIdx = qInHash + 1;
      else if (questionIdx < 0) {
        // #/pair?host=... 这种
        var hashQ = raw.indexOf("?", hashIdx);
        if (hashQ >= 0) startIdx = hashQ + 1;
      }
    }

    // 3. 纯参数串 host=xxx&port=xxx&pair=xxx
    if (startIdx < 0 && /[&?=]/.test(raw)) {
      startIdx = 0;
    }

    var qs = startIdx >= 0 ? raw.slice(startIdx) : "";
    if (!qs) return null;

    var params = {};
    qs.split("&").forEach(function (kv) {
      var i = kv.indexOf("=");
      if (i < 0) return;
      var k = decodeURIComponent(kv.slice(0, i));
      var v = decodeURIComponent(kv.slice(i + 1));
      if (!(k in params)) params[k] = v;
    });

    return {
      host: params.host || params.ip || "",
      port: params.port || "",
      path: params.path || "/v1/ws",
      pair: params.pair || params.token || params.code || ""
    };
  }

  document.addEventListener("DOMContentLoaded", init);
})();
