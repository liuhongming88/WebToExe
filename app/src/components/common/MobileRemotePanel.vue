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
async function loadPair() {
  busy.value = true;
  err.value = "";
  pairUrl.value = "";
  pairCode.value = "";
  try {
    // 网关 /v1/multimodal/pair 返回 JSON { token, url, ws, hint }
    const r = await api.proxyGatewayGet("/v1/multimodal/pair", { accept: "application/json" });
    if (r.status < 200 || r.status >= 300) throw new Error(`网关 ${r.status}`);
    const j = JSON.parse(r.body || "{}") as { token?: string; url?: string; ws?: string };
    pairCode.value = j.token || "";
    pairUrl.value = j.url || "";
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

onMounted(() => void loadPair());
onBeforeUnmount(() => {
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
          手机与电脑连<b>同一 WiFi</b>，扫二维码或输入配对码，即可在手机上远程指挥电脑
          （如发 <b>@Coder 写个 Hello World</b> 自动编译）。
        </p>

        <div v-if="busy" class="mm-loading">正在生成一次性配对码…</div>

        <div v-else-if="err" class="mm-err">⚠ {{ err }}</div>

        <template v-else>
          <div class="mm-code-row">
            <span class="mm-code-label">一次性配对码（120 秒有效）</span>
            <button class="mm-copy" title="复制配对码" @click="copyCode">复制</button>
          </div>
          <div class="mm-code">{{ pairCode || "——" }}</div>

          <div class="mm-actions">
            <button class="mm-btn primary" :disabled="!pairUrl" @click="openPairPage">
              🔗 打开配对页（含二维码）
            </button>
            <button class="mm-btn ghost" @click="loadPair">🔄 刷新</button>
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
            URL 手动输码。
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
/* 内嵌形态：撑满外层 Tab，去掉遮罩与浮层视觉。
   用双类选择器提高优先级，确保覆盖下方 .mm-mask / .mm-card 基础样式
   （曾因同单类优先级、基础样式后写，导致 embedded 宽度被 .mm-card 的
   width:min(460px,92vw) 压回固定值 → 手机遥控面板只占左边一小块）。 */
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
  width: min(460px, 92vw);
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
</style>
