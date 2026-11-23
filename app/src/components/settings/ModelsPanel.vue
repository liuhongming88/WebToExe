<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api, errMsg, type BrainConfig } from "../../api/invoke";
import { useToastStore } from "../../stores/toast";
import ModelGatewayPanel from "../ModelGatewayPanel.vue";
import ModelLeaderboard from "../ModelLeaderboard.vue";

const toast = useToastStore();

// ---------- 外部 MCP 预设（远程托管）：只登记配置，不代管账号、不拉起进程 ----------
/** Uizze 托管 MCP 的标准客户端配置（http 传输，官方文档口径） */
const UIZZE_MCP_ENDPOINT = "https://uizze.com/mcp";
const UIZZE_MCP_CONFIG = JSON.stringify(
  { mcpServers: { uizze: { type: "http", url: UIZZE_MCP_ENDPOINT } } },
  null,
  2,
);

/** 复制 MCP 配置：复制失败时把配置露出来让用户手抄，不假装成功 */
async function copyUizzeMcp() {
  try {
    await navigator.clipboard.writeText(UIZZE_MCP_CONFIG);
    toast.push("已复制 Uizze MCP 配置（粘贴到支持 http 传输的客户端即可）", 4000);
  } catch {
    toast.push(`复制失败，请手动填写：${UIZZE_MCP_ENDPOINT}`, 6000);
  }
}

/** 打开 Uizze 授权页（新窗口；浏览器打不开就提示手动访问） */
function openUizzeMcp() {
  const w = window.open(UIZZE_MCP_ENDPOINT, "_blank");
  if (!w) toast.push(`浏览器拦截了新窗口，请手动访问 ${UIZZE_MCP_ENDPOINT}`, 5000);
}

// ---------- 副大脑：极简模式 + 高级设置折叠 ----------
/** 副脑配置（默认免费模式网页修复 + 本地 8787 内置免费池兜底，免 Key） */
const brain = ref<BrainConfig>({
  enabled: false,
  engine: "rpa",
  baseUrl: "http://127.0.0.1:8787/v1",
  model: "auto",
  apiKey: "sk-not-needed",
  crossReview: false,
  timeoutMs: 60000,
  apiFallback: {
    enabled: true,
    baseUrl: "http://127.0.0.1:8787/v1",
    model: "auto",
    apiKey: "sk-not-needed",
    timeoutMs: 60000,
  },
  debate: { enabled: false, reviewerModel: "", maxRounds: 2 },
  providers: [],
  activeProviderId: "",
});
const brainLoading = ref(true);
/** 本地 8787 网关状态：null=检测中，true=已连接，false=未检测到 */
const gatewayOnline = ref<boolean | null>(null);

/** 探测本地网关：只要网关有 HTTP 响应就算已连接，仅连接层失败才判为未启动 */
async function probeLocalGateway() {
  try {
    const r = await api.testBrainConnection({
      ...brain.value,
      enabled: true,
      engine: "api",
      providers: [],
      activeProviderId: "",
      baseUrl: "http://127.0.0.1:8787/v1",
      model: "auto",
      apiKey: "sk-not-needed",
      timeoutMs: 2500,
    });
    gatewayOnline.value =
      r.ok ||
      !/无法建立连接|本地网关未启动|请求超时|timed out|connection refused|10061|拒绝连接/i.test(r.message);
  } catch {
    gatewayOnline.value = false;
  }
}

/** 副脑总开关：只改 enabled，通道沿用上方「模型网关」的配置 */
const repairSaving = ref(false);
async function toggleRepair(e: Event) {
  const on = (e.target as HTMLInputElement).checked;
  repairSaving.value = true;
  try {
    // 先读最新配置，避免用页面挂载时的旧快照覆盖刚保存的网关设置
    const cur = await api.getBrainConfig();
    const saved = await api.saveBrainConfig({ ...cur, enabled: on });
    brain.value = saved;
    toast.push(on ? "已开启 AI 报错自动修复" : "已关闭 AI 报错自动修复");
  } catch (err) {
    brain.value = { ...brain.value, enabled: !on };
    toast.push(`保存失败：${errMsg(err)}`);
  } finally {
    repairSaving.value = false;
  }
}

onMounted(() => {
  api
    .getBrainConfig()
    .then((c) => (brain.value = c))
    .catch(() => {})
    .finally(() => (brainLoading.value = false));
  void probeLocalGateway();
});
</script>

<template>
  <div class="settings-panel-group">
    <!-- 极客保险箱第一栏：模型网关（一个开关：免费 / API 直连） -->
    <details class="panel" open>
      <summary class="panel-head">
        <span class="caret">▸</span>
        模型网关 · 免费 / API 直连
      </summary>
      <p class="note">
        默认走 <strong>免费网关</strong>：免 Key 免费模型池 + 免费 Token 额度。
        打开开关后才使用你填写的 <strong>API 通道</strong>（平台地址 / Key / 模型），保存即生效，关掉即回到免费网关。
      </p>
      <ModelGatewayPanel />
    </details>

    <!-- 极客保险箱补栏：外部设计资源库（MCP 预设）——远程托管，平台不拉起进程、不代管账号 -->
    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        外部设计资源库 · MCP 预设
      </summary>
      <p class="note">
        这里登记的是<strong>远程托管</strong>的 MCP 服务，平台不负责拉起进程，也不替你保管账号与授权。
        免费技能 <strong>uizze-ui</strong> 已内置：H5 / 大屏 / 网页任务会<strong>自动挂载</strong>它的审阅铁律，不接 MCP 也能用；
        只有需要「真实界面参考图 / 授权字体图标 / 交互资源」时，再考虑付费接入。
      </p>
      <div class="mcp-preset-list">
        <div class="mcp-preset-item">
          <div class="mp-head">
            <strong>Uizze 设计资源库（MCP）</strong>
            <span class="mp-tag">远程 · 需付费账号</span>
          </div>
          <div class="mp-sub">
            端点 <code>https://uizze.com/mcp</code>｜提供 find_ui_references / find_ui_materials（每次 1–3 条真实界面参考、字体、图标）
          </div>
          <div class="mp-actions">
            <button class="mp-btn" @click="copyUizzeMcp">复制 MCP 配置</button>
            <button class="mp-btn" @click="openUizzeMcp">打开 uizze.com 授权</button>
          </div>
        </div>
        <div class="mcp-preset-item">
          <div class="mp-head">
            <strong>本地 Claude 代理（Anthropic 协议）</strong>
            <span class="mp-tag">本地 · 已内置预设</span>
          </div>
          <div class="mp-sub">
            端点 <code>http://127.0.0.1:8080/v1/messages</code>｜在「API 平台模型手动配置」里选同名预设即可直连，不走本地网关。
          </div>
        </div>
      </div>
    </details>

    <!-- 副脑只留一个开关：修复通道跟随上方「模型网关」，不再单独配 API -->
    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        AI 报错自动修复
      </summary>
      <div class="repair-row">
        <div class="repair-info">
          <div class="repair-title">
            <b>编译出错时自动修复</b>
            <span class="gw-state" :class="{ on: gatewayOnline === true }">
              {{
                gatewayOnline === null
                  ? "⚪ 检测本地网关中…"
                  : gatewayOnline
                    ? "✅ 本地网关已连接"
                    : "⚪ 未检测到本地网关"
              }}
            </span>
            <span class="bc-state" :class="{ on: brain.enabled }">
              {{ brainLoading ? "读取中…" : brain.enabled ? "已开启" : "未开启" }}
            </span>
          </div>
          <p class="repair-desc">
            不用自己看懂报错，AI 自动帮你修。修复通道跟随上方「模型网关」：
            默认走免费网关，切到 API 就跟着走 API，无需在这里重复配置。
          </p>
        </div>
        <label class="repair-switch" :class="{ disabled: brainLoading || repairSaving }">
          <input
            type="checkbox"
            :checked="brain.enabled"
            :disabled="brainLoading || repairSaving"
            @change="toggleRepair"
          />
          <span>{{ repairSaving ? "保存中…" : "启用自动修复" }}</span>
        </label>
      </div>
    </details>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        模型战绩
      </summary>
      <ModelLeaderboard />
    </details>
  </div>
</template>
