<script setup lang="ts">
/**
 * 多端协同 · 手机遥控入口面板（V8.0）
 * 桌面端点击【📱 手机遥控】弹出：实时从本机网关拉取一次性配对码 + 局域网二维码页。
 * 手机（同一 WiFi）扫码或输码 → 连上后即可远程指挥电脑（@Coder 写代码/编译）。
 * 数据源：本机网关 http://127.0.0.1:{port}/v1/multimodal（HTML 配对页，含配对码+二维码）。
 * 复用 api.openUrl 打开系统浏览器（无需新 Tauri command）。
 */
import { onBeforeUnmount, onMounted, ref } from "vue";
import { api } from "../../api/invoke";
import { useToastStore } from "../../stores/toast";

const emit = defineEmits<{ close: [] }>();

/**
 * embedded=true：以「内嵌面板」形态渲染（供【扩展中心 → 📱 手机遥控】Tab 使用），
 * 去掉全屏遮罩与浮层阴影，由外层容器给尺寸。
 */
const props = withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false });

const toast = useToastStore();
const open = ref(true);
const busy = ref(false);
const pairUrl = ref("");
const pairCode = ref("");
const err = ref("");
const GATEWAY_PORT = 8787; // 网关默认端口（与 gateway::DEFAULT_PORT 对齐）
/** 一键生成 APK 的进度与结果提示 */
const apkBusy = ref(false);
const apkMsg = ref("");

/** 一键生成手机端 APK：内置 H5 + 平台内置壳模板（无需 Android SDK），产物直接落桌面 */
async function makeApk() {
  if (apkBusy.value) return;
  apkBusy.value = true;
  apkMsg.value = "";
  try {
    const r = await api.buildMobileApk();
    apkMsg.value = r.ok ? `✅ ${r.note}` : `生成失败：${r.note}`;
  } catch (e) {
    apkMsg.value = `生成失败：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    apkBusy.value = false;
  }
}

/** 一键放行防火墙：弹 UAC 添加 8787 入站规则（手机配对连不上时最常见的原因） */
async function allowFirewall() {
  try {
    await api.openFirewallPort();
    apkMsg.value = "已请求管理员权限：请在 UAC 弹窗点「是」完成放行（点「否」则不会生效）";
  } catch (e) {
    apkMsg.value = `放行失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

/** 拉取本机配对页地址（V8.0 根治 Failed to fetch：前端不再直连 8787，
 *  改经 invoke('proxy_gateway_get') 由 Rust 底层请求，8787 不通自动扫 8788/8789） */
/** 配对码剩余有效秒数（D5：界面必须能看出旧码已失效） */
const pairLeft = ref(0);
const pairExpired = ref(false);
let pairTicker: number | null = null;

function stopPairTicker() {
  if (pairTicker !== null) {
    window.clearInterval(pairTicker);
    pairTicker = null;
  }
}

function startPairTicker(expiresAt: number) {
  stopPairTicker();
  const tick = () => {
    const left = Math.max(0, Math.round(expiresAt - Date.now() / 1000));
    pairLeft.value = left;
    if (left <= 0) {
      // 过期即失效：停在明确状态提示上，由用户点「刷新」换新码（不自动循环请求）
      pairExpired.value = true;
      stopPairTicker();
    }
  };
  tick();
  if (pairLeft.value > 0) pairTicker = window.setInterval(tick, 1000);
}

/**
 * fresh=true 时向网关申请「新码」：服务端先作废旧码（fresh=1），
 * 真机 11-20 事故：点「刷新」码不变，已消费的 8207E151 仍显示。
 */
async function loadPair(fresh = false) {
  busy.value = true;
  err.value = "";
  pairUrl.value = "";
  pairCode.value = "";
  pairExpired.value = false;
  stopPairTicker();
  try {
    // 网关 /v1/multimodal/pair 返回 JSON { token, expiresAt, url, ws, hint }
    // _=Date.now() 破坏任何中间层缓存，保证拿到的不是上一枚旧码
    const qs = `?_=${Date.now()}${fresh ? "&fresh=1" : ""}`;
    const r = await api.proxyGatewayGet(`/v1/multimodal/pair${qs}`, { accept: "application/json" });
    if (r.status < 200 || r.status >= 300) throw new Error(`网关 ${r.status}`);
    const j = JSON.parse(r.body || "{}") as {
      token?: string;
      expiresAt?: number;
      url?: string;
      ws?: string;
    };
    pairCode.value = j.token || "";
    pairUrl.value = j.url || "";
    if (j.expiresAt) startPairTicker(j.expiresAt);
  } catch (e) {
    err.value = `无法获取配对码：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    busy.value = false;
  }
}

/** 打开系统浏览器到配对页（自带二维码+配对码，手机扫码即可） */
function openPairPage() {
  const url = pairUrl.value || `http://127.0.0.1:${GATEWAY_PORT}/v1/multimodal`;
  void api.openUrl(url).then(
    () => {},
    (e) => {
      err.value = `打开配对页失败：${e instanceof Error ? e.message : String(e)}`;
    },
  );
}

function close() {
  open.value = false;
  emit("close");
}

function copyCode() {
  if (!pairCode.value) return;
  void navigator.clipboard.writeText(pairCode.value).then(
    () => toast.push("配对码已复制"),
    () => toast.push("复制失败，请手动记录"),
  );
}

// ---------- 跨网远程（4G/5G 场景：虚拟局域网 / 公网域名，满足极客用户） ----------

/** Tab：lan=局域网直连（现状），mesh=跨网远程（Tailscale 虚拟局域网 / 公网域名 / 未来云端中转） */
const pairTab = ref<"lan" | "mesh">("lan");
const meshHost = ref("");
const meshLink = ref("");
/** 跨网地址（host:port），用于在电脑本机打开「带该地址的二维码配对页」 */
const meshAddr = ref("");
const meshBusy = ref(false);
const copiedMesh = ref(false);

/** Rust 侧跨网探测结果（自动识别局域网 IP 与 Tailscale 虚拟 IP，免得用户手填） */
type ProbeInfo = {
  gatewayPort: number;
  lanIp: string | null;
  tailscale: {
    installed: boolean;
    online: boolean;
    ip: string | null;
    dnsName: string | null;
    exe: string | null;
  };
  cloudflared: boolean;
  recommend: string;
};
const probeInfo = ref<ProbeInfo | null>(null);
const probeBusy = ref(false);

/** 「允许公网访问」开关（默认关；关闭时仅本机/局域网/Tailscale 100.64/10 可用） */
const allowRemote = ref(false);
const allowBusy = ref(false);

/** 零安装临时通道（Cloudflare Quick Tunnel）：手机不装软件、不同 WiFi 也能扫码连 */
const tunnelUrl = ref("");
const tunnelPairPage = ref("");
const tunnelOn = ref(false);
const tunnelBusy = ref(false);

async function loadAccess() {
  try {
    const r = await api.remoteAccessGet();
    allowRemote.value = !!r.allowRemote;
  } catch {
    // 读取失败按「关闭」处理，不阻断面板
    allowRemote.value = false;
  }
}

async function setAllowRemote(next: boolean) {
  allowBusy.value = true;
  try {
    const r = await api.remoteAccessSet(next);
    allowRemote.value = !!r.allowRemote;
    toast.push(
      next
        ? "已允许公网访问：非局域网来源可访问网关（建议配合临时通道使用）"
        : "已拒绝公网访问：仅本机 / 局域网 / Tailscale 可访问网关",
    );
  } catch (e) {
    err.value = `切换公网访问失败：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    allowBusy.value = false;
  }
}

function toggleAllowRemote() {
  void setAllowRemote(!allowRemote.value);
}

async function startTunnel() {
  tunnelBusy.value = true;
  err.value = "";
  try {
    // 隧道会让公网来源进来，开关没开时先自动开启（否则网关会 403）
    if (!allowRemote.value) {
      const r = await api.remoteAccessSet(true);
      allowRemote.value = !!r.allowRemote;
      // 静默改安全开关容易让用户以为"什么都没发生"，明确告知一声
      toast.push("已自动打开「允许公网访问」（不开的话网关会 403 拒绝公网请求）");
    }
    const info = await api.remoteTunnelStart();
    tunnelUrl.value = info.url;
    tunnelPairPage.value = info.pairPage;
    tunnelOn.value = true;
    watchTunnel();
    toast.push("零安装临时通道已开启：手机扫码即可连（地址仅本次会话有效）");
  } catch (e) {
    err.value = `开启临时通道失败：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    tunnelBusy.value = false;
  }
}

/**
 * 通道进程存活轮询：cloudflared 被杀 / 自己崩掉时，UI 必须复位。
 * 历史 bug：后端有 remote_tunnel_status，前端从没调用过，于是进程早就退了、
 * 面板还挂着"停止通道"和一个已经失效的域名，用户拿着旧地址怎么连都不通。
 */
let tunnelWatch: ReturnType<typeof setInterval> | null = null;
function watchTunnel() {
  if (tunnelWatch) return;
  tunnelWatch = setInterval(() => {
    if (!tunnelOn.value) return;
    void api.remoteTunnelStatus().then(
      (alive) => {
        if (alive) return;
        tunnelOn.value = false;
        tunnelUrl.value = "";
        tunnelPairPage.value = "";
        toast.push("临时通道已断开（cloudflared 进程已退出），需要时请重新开启");
      },
      () => {
        /* 轮询本身失败不打扰用户，下一轮再试 */
      },
    );
  }, 5000);
}
function unwatchTunnel() {
  if (tunnelWatch) {
    clearInterval(tunnelWatch);
    tunnelWatch = null;
  }
}

async function stopTunnel() {
  tunnelBusy.value = true;
  try {
    await api.remoteTunnelStop();
    tunnelOn.value = false;
    tunnelUrl.value = "";
    tunnelPairPage.value = "";
    unwatchTunnel();
    toast.push("临时通道已关闭，公网域名立即失效");
  } catch (e) {
    err.value = `关闭临时通道失败：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    tunnelBusy.value = false;
  }
}

function openTunnelQr() {
  if (!tunnelPairPage.value) return;
  void api.openUrl(tunnelPairPage.value).then(
    () => {},
    (e) => {
      err.value = `打开隧道配对页失败：${e instanceof Error ? e.message : String(e)}`;
    },
  );
}

function copyTunnelUrl() {
  if (!tunnelUrl.value) return;
  void navigator.clipboard.writeText(tunnelUrl.value).then(
    () => toast.push("隧道地址已复制"),
    () => toast.push("复制失败，请手动记录"),
  );
}

/** 探测本机跨网能力；成功时把可用的虚拟 IP 自动填进输入框（用户仍可手改）。 */
async function loadProbe() {
  probeBusy.value = true;
  try {
    const p = await api.remoteProbe();
    probeInfo.value = p;
    if (!meshHost.value.trim()) {
      meshHost.value = p.tailscale.online && p.tailscale.ip ? p.tailscale.ip : (p.lanIp || "");
    }
  } catch {
    // 探测失败不阻断面板：退化为手动填写（老行为）
    probeInfo.value = null;
  } finally {
    probeBusy.value = false;
  }
}

/** 从 pairUrl 解析网关端口（http://ip:port/… → port）；探测结果优先（8787 被占会顺延） */
function gatewayPort(): string {
  if (probeInfo.value?.gatewayPort) return String(probeInfo.value.gatewayPort);
  const m = pairUrl.value.match(/^https?:\/\/[^/]+:(\d+)(?:\/|$)/);
  return m ? m[1] : String(GATEWAY_PORT);
}

/** 规范化用户输入：去协议前缀与尾斜杠，缺端口补网关端口 */
function normalizeAddr(): string {
  const host = meshHost.value
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/^wss?:\/\//i, "")
    .replace(/\/+$/, "");
  if (!host) return "";
  return /:\d+$/.test(host) ? host : `${host}:${gatewayPort()}`;
}

/**
 * 生成跨网配对链接：只替换 host[:port]，/v1/mobile 路径与 ?pair=token 原样保留。
 * 手机浏览器打开该链接 = 同源页面自动用该 host 建 WS（Tailscale IP 同样成立）。
 */
async function genMeshLink() {
  const addr = normalizeAddr();
  if (!addr) {
    toast.push("请先填写电脑的虚拟 IP 或公网域名");
    return;
  }
  meshBusy.value = true;
  try {
    if (!pairUrl.value) await loadPair(); // 配对码过期/未拉取时先刷新
    const m = pairUrl.value.match(/^https?:\/\/[^/]+(\/v1\/.+)$/);
    const path = m ? m[1] : "/v1/mobile/index.html";
    meshAddr.value = addr;
    meshLink.value = `http://${addr}${path}`;
    toast.push("跨网配对链接已生成，手机浏览器打开即可带码配对");
  } finally {
    meshBusy.value = false;
  }
}

/**
 * 在电脑本机浏览器打开「跨网二维码配对页」：由网关按 host= 渲染二维码，
 * 这样手机 4G 扫码即可直连虚拟 IP，用户不用记 IP、也不用自己拼链接。
 */
async function openMeshQrPage() {
  const addr = normalizeAddr();
  if (!addr) {
    toast.push("请先填写电脑的虚拟 IP 或公网域名");
    return;
  }
  if (!meshAddr.value) await genMeshLink();
  const qrPage = `http://127.0.0.1:${gatewayPort()}/v1/multimodal?host=${encodeURIComponent(addr)}`;
  void api.openUrl(qrPage).then(
    () => {},
    (e) => {
      err.value = `打开跨网配对页失败：${e instanceof Error ? e.message : String(e)}`;
    },
  );
}

function copyMeshLink() {
  if (!meshLink.value) return;
  void navigator.clipboard.writeText(meshLink.value).then(
    () => {
      copiedMesh.value = true;
      setTimeout(() => (copiedMesh.value = false), 1500);
      toast.push("跨网链接已复制");
    },
    () => toast.push("复制失败，请手动记录"),
  );
}

function openMeshLink() {
  if (!meshLink.value) return;
  void api.openUrl(meshLink.value).then(
    () => {},
    (e) => {
      err.value = `打开链接失败：${e instanceof Error ? e.message : String(e)}`;
    },
  );
}

function openTailscale() {
  void api.openUrl("https://tailscale.com/download").then(() => {}, () => {});
}

onMounted(() => {
  void loadPair();
  void loadProbe();
  void loadAccess();
  watchTunnel(); // 面板打开时若通道本就在跑（或已死），先对齐一次真实状态
});
onBeforeUnmount(() => {
  unwatchTunnel();
  stopPairTicker();
  open.value = false;
});
</script>

<template>
  <div
    v-if="open"
    :class="props.embedded ? 'mm-mask mm-mask-embedded' : 'mm-mask'"
    @click.self="props.embedded ? undefined : close()"
    @keydown.esc="props.embedded ? undefined : close()"
  >
    <div
      :class="props.embedded ? 'mm-card mm-card-embedded' : 'mm-card'"
      role="dialog"
      aria-modal="true"
      aria-label="多端协同 · 手机遥控"
    >
      <div class="mm-head">
        <span class="mm-title">📱 多端协同 · 手机遥控</span>
        <button class="mm-x" aria-label="关闭" @click="close">✕</button>
      </div>

      <div class="mm-body">
        <p class="mm-tip">
          手机与电脑连<b>同一 WiFi</b>（局域网直连）或加入<b>同一虚拟局域网</b>（跨网远程），
          扫二维码或输入配对码，即可在手机上远程指挥电脑（如发 <b>@Coder 写个 Hello World</b> 自动编译）。
        </p>

        <div v-if="busy" class="mm-loading">正在生成一次性配对码…</div>

        <div v-else-if="err" class="mm-err">⚠ {{ err }}</div>

        <template v-else>
          <!-- Tab 切换：局域网直连 / 跨网远程 -->
          <div class="mm-tabs">
            <button :class="['mm-tab', { active: pairTab === 'lan' }]" @click="pairTab = 'lan'">
              🏠 局域网直连
            </button>
            <button :class="['mm-tab', { active: pairTab === 'mesh' }]" @click="pairTab = 'mesh'">
              🌍 跨网远程
            </button>
          </div>

          <!-- 局域网页（保持现状）：配对码 + 二维码配对页入口 -->
          <template v-if="pairTab === 'lan'">
            <div class="mm-code-row">
              <span class="mm-code-label">
                一次性配对码（120 秒有效）
                <template v-if="pairExpired">· <b class="mm-expired">已失效，请点刷新</b></template>
                <template v-else-if="pairLeft > 0">· 剩余 {{ pairLeft }} 秒</template>
              </span>
              <button class="mm-copy" title="复制配对码" @click="copyCode">复制</button>
            </div>
            <div class="mm-code" :class="{ expired: pairExpired }">{{ pairCode || "——" }}</div>

            <div class="mm-actions">
              <button class="mm-btn primary" :disabled="!pairUrl || pairExpired" @click="openPairPage">
                🔗 打开配对页（含二维码）
              </button>
              <button class="mm-btn ghost" @click="loadPair(true)">🔄 刷新</button>
            </div>
            <div class="mm-actions">
              <button class="mm-btn" :disabled="apkBusy" @click="makeApk">
                {{ apkBusy ? "正在生成…" : "📦 一键生成手机端 APK（存桌面）" }}
              </button>
              <button class="mm-btn ghost" @click="allowFirewall">🛡 一键放行防火墙</button>
            </div>
            <p v-if="apkMsg" class="mm-hint">{{ apkMsg }}</p>
            <p class="mm-hint">
              打开配对页后，手机相机扫码即可跳转手机端页面；或手机浏览器直接访问配对页里的
              URL 手动输码。连不上时先点「一键放行防火墙」。
            </p>
          </template>

          <!-- 跨网页：虚拟局域网指引 + 手填 IP 生成配对链接 + 云端中转占位 -->
          <template v-else>
            <!-- 安全闸门：默认只放行本机/局域网/Tailscale，公网需显式开启 -->
            <div class="mm-sec">
              <div class="mm-sec-row">
                <span class="mm-sec-label">
                  允许公网访问
                  <small class="mm-sec-sub">关闭时仅本机 / 局域网 / Tailscale 可用</small>
                </span>
                <button
                  :class="['mm-switch', { on: allowRemote }]"
                  :disabled="allowBusy"
                  @click="toggleAllowRemote"
                >
                  {{ allowRemote ? "已开启" : "已关闭" }}
                </button>
              </div>
              <p class="mm-hint">
                配对接口已限流（同 IP 每分钟 5 次），配对码为一次性 8 位、120 秒失效。
                不用跨网时可保持关闭。
              </p>
            </div>

            <!-- 零安装临时通道：手机不装任何 App、也不同 WiFi -->
            <div class="mm-sec mm-tunnel">
              <div class="mm-sec-row">
                <span class="mm-sec-label">
                  ☁️ 零安装临时通道
                  <small class="mm-sec-sub">Cloudflare 临时隧道 · 手机扫码即用，无需装 Tailscale</small>
                </span>
              </div>
              <div class="mm-actions">
                <button
                  v-if="!tunnelOn"
                  class="mm-btn primary"
                  :disabled="tunnelBusy"
                  @click="startTunnel"
                >
                  {{ tunnelBusy ? "正在建立通道…" : "🚀 开启零安装临时通道" }}
                </button>
                <template v-else>
                  <button class="mm-btn primary" @click="openTunnelQr">🔳 打开隧道二维码</button>
                  <button class="mm-btn ghost" :disabled="tunnelBusy" @click="stopTunnel">
                    停止通道
                  </button>
                </template>
              </div>
              <div v-if="tunnelUrl" class="mm-mesh-link">{{ tunnelUrl }}</div>
              <div v-if="tunnelUrl" class="mm-actions">
                <button class="mm-btn ghost" @click="copyTunnelUrl">复制地址</button>
              </div>
              <p v-if="tunnelBusy && !tunnelOn" class="mm-hint">
                首次使用会先下载 cloudflared（约 60MB），随后建立通道，通常 10~30 秒。
              </p>
            </div>

            <div class="mm-mesh-tip">
              <b>要跨网遥控</b>，手机和电脑需在同一个虚拟局域网。推荐免费工具
              <a href="https://tailscale.com/download" @click.prevent="openTailscale">Tailscale</a>：
              两端登录同一账号即各得 100.x 虚拟 IP，手机走 4G/5G 也能直连本机。
              本页会<b>自动识别</b>虚拟 IP，无需你手动查地址。
            </div>

            <!-- 自动探测结果：把「已装/未装/未登录」讲清楚，而不是丢给用户自己猜 -->
            <p class="mm-hint">
              <span v-if="probeBusy">正在检测本机跨网能力…</span>
              <span v-else-if="probeInfo">{{ probeInfo.recommend }}</span>
              <span v-else>探测不可用，可按下方提示手动填写地址。</span>
            </p>

            <div class="mm-code-row">
              <span class="mm-code-label">电脑的虚拟 IP / 公网域名（已自动填入，可改）</span>
              <button class="mm-copy" title="重新检测" @click="loadProbe">重测</button>
            </div>
            <input
              v-model="meshHost"
              class="mm-mesh-input"
              placeholder="如 100.64.12.34 或 mypc.ts.net:8787"
              spellcheck="false"
              @keyup.enter="genMeshLink"
            />

            <div class="mm-actions" style="margin-top: 10px">
              <button class="mm-btn primary" :disabled="meshBusy" @click="openMeshQrPage">
                {{ meshBusy ? "生成中…" : "🔳 生成跨网二维码（手机扫码直连）" }}
              </button>
            </div>
            <div class="mm-actions" style="margin-top: 8px">
              <button class="mm-btn ghost" :disabled="meshBusy" @click="genMeshLink">
                🔗 仅生成跨网配对链接
              </button>
            </div>
            <div v-if="meshLink" class="mm-mesh-link">{{ meshLink }}</div>
            <div v-if="meshLink" class="mm-actions">
              <button class="mm-btn ghost" @click="openMeshLink">🌐 浏览器打开</button>
              <button class="mm-btn ghost" @click="copyMeshLink">{{ copiedMesh ? "✓ 已复制" : "复制链接" }}</button>
            </div>

            <div class="mm-code-row" style="margin-top: 14px">
              <span class="mm-code-label">配对码（APK 手填用，120 秒有效）</span>
              <button class="mm-copy" title="复制配对码" @click="copyCode">复制</button>
            </div>
            <div class="mm-code mm-code-sm">{{ pairCode || "——" }}</div>

            <div class="mm-actions">
              <button class="mm-btn" :disabled="apkBusy" @click="makeApk">
                {{ apkBusy ? "正在生成…" : "📦 一键生成手机端 APK（存桌面）" }}
              </button>
            </div>
            <p v-if="apkMsg" class="mm-hint">{{ apkMsg }}</p>

            <div class="mm-relay">
              <button class="mm-btn ghost" disabled title="自建 WebSocket 中转服务器上线后开放">
                ☁️ 一键登录云端中转（即将上线）
              </button>
              <span class="mm-relay-note">
                未来自建 WebSocket 中转服务器上线后，无需任何组网工具，登录即跨网。
              </span>
            </div>
            <p class="mm-hint">
              极客路径：手机 APK 在「服务器地址」手填上面的虚拟 IP/域名（支持 host:port 或整段
              ws:// 中转 URL），再填配对码连接。
            </p>
          </template>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mm-mask {
  position: fixed; inset: 0; z-index: 3300;
  display: flex; align-items: center; justify-content: center;
  background: rgba(5, 8, 16, 0.62);
  backdrop-filter: blur(3px);
}
/* 内嵌形态：撑满外层 Tab，去掉遮罩与浮层视觉。
   用双类选择器提高优先级，确保覆盖下方 .mm-mask / .mm-card 基础样式
   （曾因同单类优先级、基础样式后写，导致 embedded 宽度被 .mm-card 的
   width:min(460px,calc(92vw / var(--ui-scale, 1))) 压回固定值 → 手机遥控面板只占左边一小块）。 */
.mm-mask.mm-mask-embedded {
  position: static;
  inset: auto;
  z-index: auto;
  background: transparent;
  backdrop-filter: none;
  display: block;
}
.mm-card.mm-card-embedded {
  width: 100%;
  max-width: none;
  height: 100%;
  border: none;
  border-radius: 0;
  box-shadow: none;
  background: transparent;
}
.mm-card {
  width: min(460px, calc(92vw / var(--ui-scale, 1)));
  border-radius: 14px;
  border: 1px solid rgba(35, 213, 213, 0.4);
  background: var(--bg-card, #121a2c);
  color: var(--text-main, #e6f1ff);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
}
.mm-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 16px; border-bottom: 1px solid var(--border-color, rgba(255,255,255,0.08));
}
.mm-title { font-size: 15px; font-weight: 700; color: #23d5d5; }
.mm-x {
  border: none; background: transparent; color: var(--text-muted, #8aa0c0);
  font-size: 14px; cursor: pointer;
}
.mm-x:hover { color: #fff; }
.mm-body { padding: 14px 16px 16px; }
.mm-tip { font-size: 12.5px; line-height: 1.6; color: var(--text-muted, #8aa0c0); margin: 0 0 12px; }
.mm-tip b { color: var(--text-main, #e6f1ff); }
.mm-loading { font-size: 13px; color: #23d5d5; padding: 18px 0; text-align: center; }
.mm-err { font-size: 12.5px; color: #ff8f8f; padding: 12px 0; }
.mm-code-row { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.mm-code-label { font-size: 12px; color: var(--text-muted, #8aa0c0); }
.mm-copy {
  font-size: 11px; padding: 3px 8px; border-radius: 4px;
  border: 1px solid var(--border-color, rgba(255,255,255,0.15));
  background: transparent; color: var(--text-muted, #8aa0c0); cursor: pointer;
}
.mm-copy:hover { color: var(--text-main, #e6f1ff); border-color: #23d5d5; }
.mm-code {
  font-family: Consolas, monospace; font-size: 30px; letter-spacing: 6px;
  text-align: center; padding: 12px; margin-bottom: 12px;
  border: 1px dashed #23d5d5; border-radius: 10px;
  background: rgba(10, 15, 30, 0.7); color: #fff;
}
/* D5：过期态必须一眼可见（旧码被消费后仍显示是本次实测缺陷） */
.mm-code.expired { border-color: #ff6b6b; color: #ff9a9a; text-decoration: line-through; }
.mm-expired { color: #ff9a9a; font-weight: 600; }
.mm-actions { display: flex; gap: 8px; }
.mm-btn {
  flex: 1; padding: 9px 0; font-size: 13px; border-radius: 8px; cursor: pointer;
  border: 1px solid transparent;
}
.mm-btn.primary {
  background: #23d5d5; color: #04252a; font-weight: 700;
}
.mm-btn.primary:disabled { opacity: 0.4; cursor: not-allowed; }
.mm-btn.ghost {
  border-color: var(--border-color, rgba(255,255,255,0.15));
  background: transparent; color: var(--text-main, #e6f1ff);
}
.mm-btn.ghost:hover { border-color: #23d5d5; }
.mm-hint { font-size: 11.5px; line-height: 1.5; color: var(--text-muted, #8aa0c0); margin: 12px 0 0; }
/* Tab 切换：局域网直连 / 跨网远程 */
.mm-tabs { display: flex; gap: 8px; margin-bottom: 12px; }
.mm-tab {
  flex: 1; padding: 8px 0; font-size: 13px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--border-color, rgba(255, 255, 255, 0.15));
  background: transparent; color: var(--text-muted, #8aa0c0);
}
.mm-tab:hover { color: var(--text-main, #e6f1ff); }
.mm-tab.active {
  background: rgba(35, 213, 213, 0.12); border-color: #23d5d5;
  color: #23d5d5; font-weight: 700;
}
/* 跨网远程页 */
.mm-mesh-tip {
  font-size: 12px; line-height: 1.65; color: var(--text-muted, #8aa0c0);
  background: rgba(35, 213, 213, 0.06); border: 1px solid rgba(35, 213, 213, 0.25);
  border-radius: 10px; padding: 10px 12px; margin-bottom: 12px;
}
.mm-mesh-tip b { color: var(--text-main, #e6f1ff); }
.mm-mesh-tip a { color: #23d5d5; cursor: pointer; text-decoration: underline; }
.mm-mesh-input {
  width: 100%; box-sizing: border-box; padding: 9px 10px; font-size: 13px;
  border-radius: 8px; border: 1px solid var(--border-color, rgba(255, 255, 255, 0.15));
  background: rgba(10, 15, 30, 0.7); color: var(--text-main, #e6f1ff);
  font-family: Consolas, monospace;
}
.mm-mesh-input:focus { outline: none; border-color: #23d5d5; }
.mm-mesh-link {
  word-break: break-all; font-size: 12px; font-family: Consolas, monospace;
  background: rgba(10, 15, 30, 0.7); border: 1px dashed rgba(35, 213, 213, 0.4);
  border-radius: 8px; padding: 9px 10px; margin-top: 10px; color: #9fd7d7;
}
.mm-code-sm { font-size: 22px; letter-spacing: 4px; padding: 9px; }
.mm-relay { margin-top: 14px; display: flex; flex-direction: column; gap: 6px; }
.mm-relay-note { font-size: 11px; color: var(--text-muted, #8aa0c0); }
.mm-btn:disabled { opacity: 0.45; cursor: not-allowed; }
/* 安全闸门与零安装通道（V8.2 跨网加固） */
.mm-sec {
  border: 1px solid rgba(35, 213, 213, 0.28); border-radius: 10px;
  padding: 10px 12px; margin-bottom: 12px; background: rgba(17, 26, 46, 0.55);
}
.mm-sec-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.mm-sec-label { font-size: 13px; color: #e6f1ff; display: flex; flex-direction: column; gap: 2px; }
.mm-sec-sub { font-size: 11px; color: #8aa0c0; }
.mm-switch {
  border: 1px solid rgba(35, 213, 213, 0.5); border-radius: 999px;
  background: rgba(10, 15, 30, 0.8); color: #8aa0c0; padding: 6px 14px;
  font-size: 12px; cursor: pointer; white-space: nowrap;
}
.mm-switch.on { background: rgba(35, 213, 213, 0.18); color: #23d5d5; border-color: #23d5d5; }
.mm-switch:disabled { opacity: 0.5; cursor: not-allowed; }
.mm-tunnel { border-style: dashed; }
</style>
