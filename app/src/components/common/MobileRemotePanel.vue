<script setup lang="ts">
/**
 * 📱 手机遥控 · 标准手机样式卡片（简化版）
 *
 * 一屏只干一件事：手机扫这个二维码（或输配对码）→ 连上电脑 → 远程指挥电脑
 *（如发 @Coder 写个 Hello World 自动编译）。
 *
 * 二维码：前端用 qrcode 库本地渲染（编码手机配对页 URL），
 * 不把网关返回的 HTML 当图片；手机相机 / 微信扫即可，无需打开系统浏览器。
 * 远程可达地址：Tailscale 在线用其 100.x 固定地址（两端都登录才能 4G/5G 跨网），
 * 否则用本机局域网 IP（同 WiFi）。全页只留 二维码 + 配对码 + 刷新 + 一键生成直连 APK。
 */
import { computed, onBeforeUnmount, onMounted, ref, watchEffect } from "vue";
import QRCode from "qrcode";
import { api } from "../../api/invoke";
import { useToastStore } from "../../stores/toast";

const emit = defineEmits<{ close: [] }>();
/**
 * embedded=true：内嵌到【扩展中心 → 📱 手机遥控】Tab（无全屏遮罩，由外层给尺寸）；
 * false：独立全屏浮层（带遮罩，点空白 / Esc 关闭）。
 */
const props = withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false });

const toast = useToastStore();
const busy = ref(false);
const err = ref("");
/** 一键生成直连 APK：正在打包 / 结果提示 / 产物路径 */
const apkBusy = ref(false);
const apkMsg = ref("");
const apkPath = ref("");
/** 8 位一次性配对码（120s 有效，过期需刷新） */
const pairCode = ref("");
const pairLeft = ref(0);
const pairExpired = ref(false);
let pairTicker: number | null = null;
/** 二维码指向的「远程可达地址」host[:port]（隧道域名 / Tailscale 100.x / 局域网 IP） */
const remoteAddr = ref("");
const remoteNote = ref("");
/** 手机配对页地址（网关按 host 生成，含一次性配对码） */
const pairUrl = ref("");
/** 本地渲染的二维码 data URL（不依赖网关出图，避免把 HTML 当图片） */
const qrDataUrl = ref("");

/** 4G/5G 公网通道（Cloudflare Quick Tunnel，免装任何 App） */
interface TunnelInfo { url: string; host: string; port: number; pairPage: string }
const tunnel = ref<TunnelInfo | null>(null);
const tunnelBusy = ref(false);
const tunnelMsg = ref("");
/** 「允许公网访问」开关状态（与后端 remote_access.json 同步） */
const allowRemote = ref(false);
/** 当前是否走 https/wss（隧道开启时为 true，APK 与配对页都要带 tls=1） */
const secure = computed(() => !!tunnel.value);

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
      pairExpired.value = true;
      stopPairTicker();
    }
  };
  tick();
  if (pairLeft.value > 0) pairTicker = window.setInterval(tick, 1000);
}

/** 隧道存活轮询：cloudflared 中途崩溃时，后端 remote_tunnel_info 会返回 null，
 *  但面板不会自己知道——仍显示「已开启」+ 已失效的域名/二维码，误导用户。
 *  开启期间每 10s 探一次，失活即自动回落并提示。仅在 tunnel 已开时轮询，开销极小。 */
let tunnelPoll: number | null = null;
function stopTunnelPoll() {
  if (tunnelPoll !== null) {
    window.clearInterval(tunnelPoll);
    tunnelPoll = null;
  }
}
function startTunnelPoll() {
  stopTunnelPoll();
  tunnelPoll = window.setInterval(async () => {
    if (!tunnel.value) { stopTunnelPoll(); return; }
    try {
      const t = await api.remoteTunnelInfo();
      if (!t) {
        tunnel.value = null;
        stopTunnelPoll();
        tunnelMsg.value = "远程通道已断开（cloudflared 进程退出），二维码已回落到局域网地址";
        await refresh();
        toast.push("⚠ 4G/5G 远程通道已断开");
      }
    } catch { /* 单次查询失败忽略，下轮再试 */ }
  }, 10000);
}

/** 网关实际端口（探测结果优先，8787 被占会顺延到 8788/8789） */
const gatewayPort = ref(8787);

/** 配对页地址变化即重画二维码；异步结果按当前 URL 校验，避免旧结果覆盖新码 */
watchEffect(async () => {
  const url = pairUrl.value;
  if (!url) {
    qrDataUrl.value = "";
    return;
  }
  try {
    const png = await QRCode.toDataURL(url, { width: 320, margin: 1, errorCorrectionLevel: "M" });
    if (pairUrl.value === url) qrDataUrl.value = png;
  } catch {
    if (pairUrl.value === url) qrDataUrl.value = "";
  }
});

/**
 * 拉「远程可达地址」：优先恢复已在运行的公网隧道（4G/5G 免装），
 * 其次 Tailscale（100.x），最后局域网 IP（同 WiFi）。
 * 失败不阻断：回退 127.0.0.1，二维码退化为本地配对页。
 */
async function loadRemoteAddr() {
  // 隧道仍在运行：直接复用其域名，重开面板不会把二维码退化回局域网
  try {
    const t = await api.remoteTunnelInfo();
    if (t) {
      tunnel.value = t;
      gatewayPort.value = t.port || gatewayPort.value;
      remoteAddr.value = t.host;
      remoteNote.value = "公网通道 · 4G/5G/任意网络可用（免装 Tailscale）";
      return;
    }
  } catch { /* 隧道查询失败不阻断，继续按局域网/Tailscale 探测 */ }
  tunnel.value = null;
  try {
    const p = await api.remoteProbe();
    gatewayPort.value = p.gatewayPort || gatewayPort.value;
    if (p.tailscale.online && p.tailscale.ip) {
      remoteAddr.value = p.tailscale.ip;
      remoteNote.value = "远程可达 · Tailscale 100.x（4G/5G 跨网直连）";
    } else if (p.lanIp) {
      remoteAddr.value = p.lanIp;
      remoteNote.value = "局域网 · 需手机与电脑同一 WiFi";
    } else {
      remoteAddr.value = "127.0.0.1";
      remoteNote.value = "未取到网络地址 · 仅本机可用";
    }
  } catch {
    remoteAddr.value = remoteAddr.value || "127.0.0.1";
    remoteNote.value = "地址探测失败 · 二维码指向本机";
  }
}

/** fresh=刷新新码；拉本机一次性配对码（网关 /v1/multimodal/pair，含 120s 倒计时） */
async function loadPair(fresh = false) {
  busy.value = true;
  err.value = "";
  pairCode.value = "";
  pairExpired.value = false;
  stopPairTicker();
  try {
    const qs = `?_=${Date.now()}${fresh ? "&fresh=1" : ""}${
      remoteAddr.value ? `&host=${encodeURIComponent(remoteAddr.value)}` : ""
    }${secure.value ? "&tls=1" : ""}`;
    const r = await api.proxyGatewayGet(`/v1/multimodal/pair${qs}`, { accept: "application/json" });
    if (r.status < 200 || r.status >= 300) throw new Error(`网关 ${r.status}`);
    const j = JSON.parse(r.body || "{}") as { token?: string; expiresAt?: number; url?: string };
    pairCode.value = j.token || "";
    pairUrl.value = j.url || "";
  } catch (e) {
    err.value = `无法获取配对码：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    busy.value = false;
  }
}

function copyCode() {
  if (!pairCode.value) return;
  void navigator.clipboard.writeText(pairCode.value).then(
    () => toast.push("配对码已复制"),
    () => toast.push("复制失败，请手动记录"),
  );
}

/**
 * 一键生成「手机直连 APK」：
 * 把当前远程可达地址（隧道域名 > Tailscale 100.x > 局域网 IP）+ 端口烘进内置 H5，
 * 隧道模式下 secure=true（wss://域名:443），套平台内置 WebView 壳打包（无需 Android SDK），
 * 产物直接复制到桌面，发微信/数据线装到手机即可。
 */
async function makeApk() {
  if (apkBusy.value) return;
  apkBusy.value = true;
  apkMsg.value = "";
  apkPath.value = "";
  try {
    const r = await api.buildMobileApk({
      // 127.0.0.1 不能烘进 APK（手机会把自己当服务器）；留给后端重新探测局域网 IP
      host: remoteAddr.value && remoteAddr.value !== "127.0.0.1" ? remoteAddr.value : undefined,
      // 隧道域名对外就是 443；局域网/Tailscale 用网关真实端口
      port: secure.value ? 443 : gatewayPort.value,
      secure: secure.value,
    });
    apkPath.value = r.apkPath || "";
    apkMsg.value = r.ok ? `✅ ${r.note}` : `生成失败：${r.note}`;
    if (r.ok) toast.push("APK 已生成到桌面");
  } catch (e) {
    apkMsg.value = `生成失败：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    apkBusy.value = false;
  }
}

/** 在资源管理器中定位刚生成的 APK */
function revealApk() {
  if (apkPath.value) void api.revealLocalPath(apkPath.value);
}

/** 复制公网通道地址（微信里手动粘贴也能用） */
function copyTunnelLink() {
  const link = tunnel.value?.url;
  if (!link) return;
  void navigator.clipboard.writeText(link).then(
    () => toast.push("通道地址已复制"),
    () => toast.push("复制失败，请手动记录"),
  );
}

/**
 * 开启 4G/5G 远程（免装 App）：
 * 1. 打开「允许公网访问」安全闸门（否则隧道请求会被网关 403）；
 * 2. 拉起 Cloudflare Quick Tunnel，拿到 https 域名后刷新二维码（https/wss）。
 * 失败时回滚闸门开关（这次没开成功就别把网关对公网敞着）。
 */
async function startTunnel() {
  if (tunnelBusy.value) return;
  tunnelBusy.value = true;
  tunnelMsg.value = "";
  const prev = allowRemote.value;
  try {
    if (!prev) {
      const r = await api.remoteAccessSet(true);
      allowRemote.value = !!r.allowRemote;
    }
    const t = await api.remoteTunnelStart();
    tunnel.value = t;
    gatewayPort.value = t.port || gatewayPort.value;
    remoteAddr.value = t.host;
    remoteNote.value = "公网通道 · 4G/5G/任意网络可用（免装 Tailscale）";
    await loadPair(true);
    startTunnelPoll();
    toast.push("4G/5G 远程通道已开启，手机任意网络可连");
  } catch (e) {
    tunnelMsg.value = e instanceof Error ? e.message : String(e);
    if (!prev) {
      try {
        await api.remoteAccessSet(false);
        allowRemote.value = false;
      } catch { /* 回滚失败不影响报错展示 */ }
    }
  } finally {
    tunnelBusy.value = false;
  }
}

/** 关闭 4G/5G 远程：停隧道 + 关闸门，二维码回落到 Tailscale/局域网地址 */
async function stopTunnel() {
  if (tunnelBusy.value) return;
  tunnelBusy.value = true;
  tunnelMsg.value = "";
  try {
    await api.remoteTunnelStop();
    await api.remoteAccessSet(false);
    allowRemote.value = false;
    tunnel.value = null;
    stopTunnelPoll();
    await refresh();
    toast.push("远程通道已关闭");
  } catch (e) {
    tunnelMsg.value = e instanceof Error ? e.message : String(e);
  } finally {
    tunnelBusy.value = false;
  }
}

function close() {
  if (!props.embedded) emit("close");
}

/** 刷新：换新码 + 重新探测远程地址（先取地址，配对页 URL 才会带上正确 host） */
async function refresh() {
  await loadRemoteAddr();
  await loadPair(true);
}

onMounted(async () => {
  // 同步闸门真实状态（用户可能在别的页面开过）
  try {
    const r = await api.remoteAccessGet();
    allowRemote.value = !!r.allowRemote;
  } catch { /* 读取失败按关闭处理 */ }
  await refresh();
  // 隧道已在运行（别的页面开的 / 重开面板）：恢复存活轮询，避免进程崩溃后面板显示失效域名
  if (tunnel.value) startTunnelPoll();
});
onBeforeUnmount(() => {
  stopPairTicker();
  stopTunnelPoll();
});
</script>

<template>
  <div
   
    :class="embedded ? 'mm-mask mm-mask-embedded' : 'mm-mask'"
    @click.self="!embedded ? close() : undefined"
    @keydown.esc="!embedded ? close() : undefined"
  >
    <div
      :class="embedded ? 'mm-card mm-card-embedded' : 'mm-card'"
      role="dialog"
      aria-modal="true"
      aria-label="手机遥控 · 扫码连接电脑"
    >
      <div class="mm-head">
        <span class="mm-title">📱 手机遥控</span>
        <button class="mm-x" aria-label="关闭" @click="!embedded && close()">✕</button>
      </div>

      <div class="mm-body">
        <p class="mm-tip">
          手机 <b>相机 / 微信</b> 扫下面二维码（或输配对码），连上后即可远程指挥电脑，
          例如发 <b>@Coder 写个 Hello World</b> 自动编译。
        </p>

        <div v-if="busy" class="mm-loading">正在生成配对码与二维码…</div>

        <div v-else-if="err" class="mm-err">⚠ {{ err }}</div>

        <template v-else>
          <!-- 真实二维码（内嵌 img，手机直接扫） -->
          <div class="mm-qr-wrap">
            <img
              v-if="qrDataUrl"
              :src="qrDataUrl"
              class="mm-qr"
              alt="手机遥控二维码"
            />
            <div v-else class="mm-qr mm-qr-fallback">二维码暂不可用</div>
            <div v-if="remoteNote" class="mm-qr-note">{{ remoteNote }}</div>
          </div>

          <!-- 配对码（APK 手填用） -->
          <div class="mm-code-row">
            <span class="mm-code-label">
              配对码（120 秒有效）
              <template v-if="pairExpired">· <b class="mm-expired">已失效，点刷新</b></template>
              <template v-else-if="pairLeft > 0">· 剩余 {{ pairLeft }} 秒</template>
            </span>
            <button class="mm-copy" title="复制配对码" @click="copyCode">复制</button>
          </div>
          <div class="mm-code" :class="{ expired: pairExpired }">{{ pairCode || "——" }}</div>

          <!-- 操作：刷新（唯一主按钮）+ 一键生成直连 APK -->
          <div class="mm-actions">
            <button class="mm-btn primary" :disabled="busy" @click="refresh">
              🔄 刷新配对码与二维码
            </button>
          </div>

          <!-- 一键直连 APK：把当前可达地址/端口烘进内置页面，装到手机即可用 -->
          <div class="mm-actions mm-actions-apk">
            <button class="mm-btn apk" :disabled="apkBusy || busy" @click="makeApk">
              {{ apkBusy ? "⏳ 正在打包 APK…" : "📦 一键生成手机直连 APK" }}
            </button>
            <button
              v-if="apkPath"
              class="mm-btn ghost"
              title="在资源管理器中定位 APK"
              @click="revealApk"
            >
              📂 定位
            </button>
          </div>
          <p v-if="apkMsg" class="mm-apk-msg">{{ apkMsg }}</p>

          <!-- 4G/5G 远程：免装 App 的公网通道（Cloudflare Quick Tunnel） -->
          <div class="mm-remote">
            <div class="mm-remote-head">
              <span class="mm-remote-title">🌐 4G/5G 远程（免装 App）</span>
              <span class="mm-remote-state" :class="tunnel ? 'on' : 'off'">
                {{ tunnel ? "已开启" : "未开启" }}
              </span>
            </div>
            <template v-if="tunnel">
              <div class="mm-remote-url" :title="tunnel.url">{{ tunnel.url }}</div>
              <div class="mm-remote-actions">
                <button class="mm-btn ghost-sm" @click="copyTunnelLink">📋 复制地址</button>
                <button class="mm-btn ghost-sm danger" :disabled="tunnelBusy" @click="stopTunnel">
                  {{ tunnelBusy ? "关闭中…" : "⏹ 关闭远程" }}
                </button>
              </div>
            </template>
            <template v-else>
              <p class="mm-remote-desc">
                手机不在同一 WiFi（用流量/别的网络）时点下方按钮，自动生成 https 公网地址，
                扫上方二维码即可连接，手机和电脑都<b>不用装任何 App</b>。
              </p>
              <button class="mm-btn tunnel" :disabled="tunnelBusy" @click="startTunnel">
                {{ tunnelBusy ? "⏳ 正在建立通道（首次约 10~30 秒）…" : "🚀 开启 4G/5G 远程" }}
              </button>
            </template>
            <p v-if="tunnelMsg" class="mm-remote-err">⚠ {{ tunnelMsg }}</p>
          </div>

          <p class="mm-net-note">
            同一 WiFi 可直接连接；<b>4G/5G 远程</b>点上方「开启 4G/5G 远程」即可（免装 App），
            也可以电脑与手机都登录 <b>Tailscale</b>（二维码会用 100.x 地址）。
          </p>
          <p class="mm-hint">
            二维码请用<b>手机系统相机 / 微信</b>扫（页内摄像头在 HTTP 与 APK 里被系统禁用）；
            若微信里提示「连接已断开」，点右上角「…」→<b>在系统浏览器打开</b>（微信内置浏览器可能拦截 WebSocket）。
          </p>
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
/* 内嵌形态：撑满外层 Tab，去掉遮罩与浮层视觉，居中 */
.mm-mask.mm-mask-embedded {
  position: static;
  inset: auto;
  z-index: auto;
  background: transparent;
  backdrop-filter: none;
  display: flex;
  justify-content: center;
}
.mm-card {
  width: min(420px, calc(90vw / var(--ui-scale, 1)));
  border-radius: 14px;
  border: 1px solid rgba(35, 213, 213, 0.4);
  background: var(--bg-card, #121a2c);
  color: var(--text-main, #e6f1ff);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
}
.mm-card.mm-card-embedded {
  width: min(420px, 100%);
  max-width: 420px;
  margin: 12px auto;
}
.mm-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 16px; border-bottom: 1px solid var(--border-color, rgba(255,255,255,0.08));
}
.mm-title { font-size: 15px; font-weight: 700; color: var(--accent); }
.mm-x {
  border: none; background: transparent; color: var(--text-muted, var(--t2));
  font-size: 14px; cursor: pointer;
}
.mm-x:hover { color: #fff; }
.mm-body { padding: 14px 16px 18px; }
.mm-tip { font-size: var(--fs-13); line-height: 1.6; color: var(--text-muted, var(--t2)); margin: 0 0 12px; }
.mm-tip b { color: var(--text-main, #e6f1ff); }
.mm-loading { font-size: 13px; color: var(--accent); padding: 22px 0; text-align: center; }
.mm-err { font-size: var(--fs-13); color: #ff8f8f; padding: 12px 0; }
/* 二维码居中 */
.mm-qr-wrap { display: flex; flex-direction: column; align-items: center; gap: 8px; margin-bottom: 12px; }
.mm-qr {
  width: 216px; height: 216px; object-fit: contain;
  border-radius: 10px; background: #fff; padding: 8px;
  box-shadow: 0 0 0 1px rgba(35, 213, 213, 0.25);
}
.mm-qr-fallback {
  display: flex; align-items: center; justify-content: center;
  color: var(--text-muted); font-size: 12px; background: var(--bg-elevated, rgba(10,15,30,.7));
}
.mm-qr-note { font-size: var(--fs-12); color: var(--accent); }
.mm-code-row { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.mm-code-label { font-size: 12px; color: var(--text-muted, var(--t2)); }
.mm-copy {
  font-size: var(--fs-12); padding: 3px 8px; border-radius: 4px;
  border: 1px solid var(--border-color, rgba(255,255,255,0.15));
  background: transparent; color: var(--text-muted, var(--t2)); cursor: pointer;
}
.mm-copy:hover { color: var(--text-main, #e6f1ff); border-color: var(--accent); }
.mm-code {
  font-family: Consolas, monospace; font-size: 30px; letter-spacing: 6px;
  text-align: center; padding: 12px; margin-bottom: 12px;
  border: 1px dashed var(--accent); border-radius: 10px;
  background: rgba(10, 15, 30, 0.7); color: #fff;
}
.mm-code.expired { border-color: var(--c-alert); color: #ff9a9a; text-decoration: line-through; }
.mm-expired { color: #ff9a9a; font-weight: 600; }
.mm-actions { display: flex; gap: 8px; }
.mm-actions-apk { margin-top: 8px; }
.mm-btn {
  flex: 1; padding: 10px 0; font-size: var(--fs-13); border-radius: 8px; cursor: pointer;
  border: 1px solid transparent; font-weight: 600;
}
.mm-btn.primary { background: var(--accent); color: #04252a; }
.mm-btn.primary:disabled { opacity: 0.4; cursor: not-allowed; }
/* 一键直连 APK：紫蓝渐变，和刷新按钮区分 */
.mm-btn.apk {
  background: linear-gradient(90deg, var(--accent), var(--accent));
  color: #fff;
}
.mm-btn.apk:disabled { opacity: 0.45; cursor: not-allowed; }
.mm-btn.ghost {
  flex: 0 0 84px;
  background: transparent;
  color: #a5b4fc;
  border-color: rgba(139, 92, 246, 0.5);
}
.mm-apk-msg {
  margin: 8px 0 0;
  font-size: var(--fs-12);
  line-height: 1.5;
  color: var(--accent);
  word-break: break-all;
}
/* 4G/5G 远程通道区块 */
.mm-remote {
  margin-top: 10px;
  padding: 10px 11px;
  border-radius: 10px;
  border: 1px solid rgba(99, 102, 241, 0.35);
  background: rgba(99, 102, 241, 0.07);
}
.mm-remote-head {
  display: flex; align-items: center; justify-content: space-between;
  margin-bottom: 6px;
}
.mm-remote-title { font-size: var(--fs-13); font-weight: 700; color: #a5b4fc; }
.mm-remote-state {
  font-size: var(--fs-12); padding: 1px 8px; border-radius: 999px;
}
.mm-remote-state.on { color: #34d399; background: rgba(52, 211, 153, 0.12); }
.mm-remote-state.off { color: var(--text-muted, var(--t2)); background: rgba(255,255,255,0.06); }
.mm-remote-desc {
  margin: 0 0 8px; font-size: var(--fs-12); line-height: 1.55;
  color: var(--text-muted, var(--t2));
}
.mm-remote-desc b { color: #a5b4fc; }
.mm-remote-url {
  font-family: Consolas, monospace; font-size: var(--fs-12);
  color: #34d399; word-break: break-all;
  padding: 6px 8px; margin-bottom: 8px;
  border-radius: 6px; background: rgba(10, 15, 30, 0.7);
}
.mm-remote-actions { display: flex; gap: 8px; }
.mm-btn.tunnel {
  /* 占满整行，文字不再挤出按钮（原来按内容自适应宽度，标题一长就溢出） */
  display: block; width: 100%; white-space: nowrap;
  background: linear-gradient(90deg, #0ea5e9, var(--accent));
  color: #fff;
}
.mm-btn.tunnel:disabled { opacity: 0.5; cursor: not-allowed; }
.mm-btn.ghost-sm {
  flex: 1; padding: 7px 0; font-size: 12px; border-radius: 7px;
  background: transparent; cursor: pointer; font-weight: 600;
  color: #a5b4fc; border: 1px solid rgba(139, 92, 246, 0.5);
}
.mm-btn.ghost-sm.danger { color: var(--c-alert); border-color: rgba(248, 113, 113, 0.45); }
.mm-btn.ghost-sm:disabled { opacity: 0.45; cursor: not-allowed; }
.mm-remote-err {
  margin: 8px 0 0; font-size: var(--fs-12); line-height: 1.55; color: #ff9a9a;
}
.mm-net-note {
  margin: 10px 0 0;
  padding: 7px 9px;
  border-radius: 8px;
  font-size: var(--fs-12);
  line-height: 1.55;
  color: #9fb3d1;
  background: rgba(35, 213, 213, 0.07);
  border: 1px solid rgba(35, 213, 213, 0.22);
}
.mm-net-note b { color: var(--accent); }
.mm-hint { font-size: var(--fs-12); line-height: 1.5; color: var(--text-muted, var(--t2)); margin: 12px 0 0; }
</style>
