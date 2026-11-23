<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { api, errMsg, type StorageUsage } from "../../api/invoke";
import { useEnvsStore } from "../../stores/envs";
import { useToastStore } from "../../stores/toast";
import { useToolchainStore } from "../../stores/toolchain";
import EnvHealthPanel from "../EnvHealthPanel.vue";
import ToolchainCard from "../ToolchainCard.vue";

const envs = useEnvsStore();
const toast = useToastStore();
const toolchain = useToolchainStore();

/** 🕷️ Scrapling 外部抓取引擎状态：null=检测中，true=http_ready（就绪），false=未启动（不影响内置 RPA） */
const scraplingReady = ref<boolean | null>(null);
/** Scrapling 是否装好隐形浏览器（stealth_ready），仅就绪时辅助展示 */
const scraplingStealth = ref<boolean | null>(null);

/** 探测本地 Scrapling 兜底引擎：/health 可达且 http_ready → 绿灯；连接失败 → 灰灯 */
async function probeScrapling() {
  try {
    const h = await api.scraplingHealth();
    if (!h.reachable) {
      scraplingReady.value = false;
      scraplingStealth.value = null;
    } else {
      scraplingReady.value = !!h.http_ready;
      scraplingStealth.value = h.stealth_ready ?? null;
    }
  } catch {
    scraplingReady.value = false;
    scraplingStealth.value = null;
  }
}

// ---------- 🌐 采集引擎矩阵（10 个开源项目 + 内置引擎） ----------
type WebEngine = Awaited<ReturnType<typeof api.webCapabilities>>["engines"][number];
const webEngines = ref<WebEngine[]>([]);
const webEnginesLoading = ref(false);
const webTestUrl = ref("");
const webTestEngine = ref("auto");
const webTestBusy = ref(false);
const webTestResult = ref<{ ok: boolean; engine: string; title: string | null; content: string; notes: string[] } | null>(null);

async function probeWebCapabilities(force = false) {
  webEnginesLoading.value = true;
  try {
    const caps = await api.webCapabilities(force);
    webEngines.value = caps.engines ?? [];
  } catch {
    webEngines.value = [];
  } finally {
    webEnginesLoading.value = false;
  }
}

async function testWebAcquire() {
  const url = webTestUrl.value.trim();
  if (!/^https?:\/\//i.test(url)) {
    toast.push("请先填入 http/https 网址");
    return;
  }
  webTestBusy.value = true;
  webTestResult.value = null;
  try {
    const r = await api.webAcquire({
      url,
      engine: webTestEngine.value,
      mode: "markdown",
      timeoutSecs: 30,
    });
    webTestResult.value = {
      ok: r.ok,
      engine: r.engineName,
      title: r.title,
      content: r.content.slice(0, 1200),
      notes: r.notes,
    };
    if (!r.ok) toast.push(r.notes[0] || "采集未返回内容");
  } catch (e) {
    toast.push(errMsg(e));
  } finally {
    webTestBusy.value = false;
  }
}

// ---------- 第三方环境引导中心 ----------
const qtEnv = ref<{ qtRoot: string } | null>(null);
const envWizardOpen = ref(false);
const envWizardLib = ref<"qt" | "opencv" | "ffmpeg" | null>(null);
const envWizardPath = ref("");
const envWizardSaving = ref(false);
const envWizardErr = ref("");
const envWizardTip = ref("");

const QT_META = {
  id: "qt",
  name: "Qt6（GUI 桌面框架）",
  hint: "填 Qt 的 MinGW 工具链目录（含 bin/windeployqt.exe）",
  url: "https://www.qt.io/download-open-source",
  urlLabel: "前往 Qt 官网下载开源版",
  placeholder: "C:\\Qt\\6.5.0\\mingw_64",
};

function currentWizardMeta() {
  if (envWizardLib.value === "qt") return QT_META;
  const found = envs.list.find((x) => x.id === envWizardLib.value);
  return found
    ? {
        id: found.id,
        name: found.name,
        hint: found.hint,
        url: found.url,
        urlLabel: found.urlLabel,
        placeholder: found.id === "opencv" ? "C:\\opencv\\build" : "C:\\ffmpeg",
      }
    : null;
}

function openEnvWizard(lib: "qt" | "opencv" | "ffmpeg") {
  envWizardLib.value = lib;
  envWizardPath.value =
    lib === "qt" ? (qtEnv.value?.qtRoot ?? "") : (envs.list.find((x) => x.id === lib)?.root ?? "");
  envWizardErr.value = "";
  envWizardTip.value = "";
  envWizardOpen.value = true;
}

async function saveEnvWizard() {
  const m = currentWizardMeta();
  if (!m || envWizardSaving.value) return;
  const path = envWizardPath.value.trim();
  if (!path) {
    envWizardErr.value = `请填入 ${m.name} 的安装路径`;
    return;
  }
  envWizardSaving.value = true;
  envWizardErr.value = "";
  envWizardTip.value = "";
  try {
    if (m.id === "qt") {
      const r = await api.saveQtEnv(path);
      qtEnv.value = r;
      envWizardTip.value = `已配置：${r.qtRoot}`;
    } else {
      const r = await api.saveExtEnv(m.id, path);
      if (r.corrected) {
        envWizardTip.value = `已自动修正路径：实际生效目录为 ${r.root}`;
      } else {
        envWizardTip.value = `已配置：${r.root}`;
      }
      await envs.refresh();
    }
    setTimeout(() => (envWizardOpen.value = false), 600);
  } catch (e) {
    envWizardErr.value = errMsg(e);
  } finally {
    envWizardSaving.value = false;
  }
}

async function openEnvUrl(url: string) {
  try {
    await api.openUrl(url);
  } catch {
    // 打开失败静默
  }
}

// ---------- 占用统计（工具链 / 缓存） ----------
const usage = ref<StorageUsage | null>(null);

async function loadUsage() {
  try {
    usage.value = await api.getStorageUsage();
  } catch {
    usage.value = null;
  }
}

function sizeText(bytes?: number): string {
  if (!bytes) return "0 MB";
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${(bytes / 1024).toFixed(0)} KB`;
}

onMounted(() => {
  toolchain.refresh();
  loadUsage();
  void envs.refresh();
  api.getQtEnv().then((r) => (qtEnv.value = r)).catch(() => {});
  void probeScrapling();
  void probeWebCapabilities();
});

// 安装 / 卸载完成后刷新占用，无需用户手动点刷新
watch(() => toolchain.info.state, () => void loadUsage());
</script>

<template>
  <div class="settings-panel-group">
    <div class="cat-title"><span>环境与工具</span></div>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🧩 第三方环境引导
      </summary>
      <p class="note">
        编译到 Qt / OpenCV / FFmpeg 代码时会自动检测环境；也可提前在这里配置。
        所有路径保存到 <code>%APPDATA%/WebToExeLhm/envs.json</code>（Qt 单独存 qt_env.json）。
      </p>
      <div class="env-list">
        <div class="env-row">
          <span class="er-icon">🖼️</span>
          <span class="er-main">
            <span class="er-name">Qt6（GUI 桌面框架）</span>
            <span class="er-desc">填 Qt 的 MinGW 工具链目录（含 bin/windeployqt.exe）</span>
          </span>
          <span class="er-status" :class="{ ok: !!qtEnv }">{{ qtEnv ? "✅ 已配置" : "未配置" }}</span>
          <button class="btn" @click="openEnvWizard('qt')">{{ qtEnv ? "重新配置" : "配置" }}</button>
        </div>
        <div v-for="e in envs.list" :key="e.id" class="env-row">
          <span class="er-icon">{{ e.id === "opencv" ? "👁️" : "🎬" }}</span>
          <span class="er-main">
            <span class="er-name">{{ e.name }}</span>
            <span class="er-desc">{{ e.hint }}</span>
            <span v-if="e.root" class="er-path">{{ e.root }}</span>
          </span>
          <span class="er-status" :class="{ ok: e.configured }">{{ e.configured ? "✅ 已配置" : "未配置" }}</span>
          <button class="btn" @click="openEnvWizard(e.id as 'opencv' | 'ffmpeg')">
            {{ e.configured ? "重新配置" : "配置" }}
          </button>
        </div>
        <!-- 🕷️ Scrapling 外部抓取引擎状态灯：内置 RPA 失效时的终极兜底通道 -->
        <div class="env-row scrapling-row">
          <span class="er-icon">🕷️</span>
          <span class="er-main">
            <span class="er-name">Scrapling 外部抓取引擎</span>
            <span class="er-desc">
              本地 127.0.0.1:8888 微服务：内置 RPA 失效（改版/Cloudflare）时暴力抓取当前页，可选独立组件
            </span>
          </span>
          <span class="er-status" :class="{ ok: scraplingReady === true }">
            {{
              scraplingReady === null
                ? "⚪ 检测中…"
                : scraplingReady === true
                  ? "🟢 Scrapling 外部抓取引擎已就绪"
                  : "⚪ Scrapling 未启动（不影响内置 RPA）"
            }}
          </span>
          <button class="btn" @click="probeScrapling">重新探测</button>
        </div>
      </div>
    </details>

    <div class="cat-title"><span>联网采集</span></div>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🌐 采集引擎矩阵（10 个开源项目）
      </summary>
      <div class="panel-body">
        <p class="hint">
          平台统一走 <code>web_acquire</code>：自动在已安装/已启动的引擎里选最合适的一个。
          灰灯引擎不影响使用，按提示安装后点「重新探测」即可启用。
        </p>
        <div class="engine-grid">
          <div
            v-for="e in webEngines"
            :key="e.id"
            class="engine-chip"
            :class="{ ok: e.available }"
            :title="e.installHint"
          >
            <span class="engine-dot"></span>
            <span class="engine-name">{{ e.name }}</span>
            <span class="engine-state">{{ e.available ? "可用" : "未安装" }}</span>
            <span class="engine-line">{{ e.oneLine }}</span>
          </div>
        </div>
        <p v-if="webEnginesLoading" class="hint">正在探测本机采集引擎…</p>
        <div class="pf-row web-test-row">
          <input
            v-model="webTestUrl"
            class="pf-input"
            placeholder="https://example.com/article 或 .pdf 文档"
            spellcheck="false"
            @keyup.enter="testWebAcquire"
          />
          <select v-model="webTestEngine" class="pf-select web-engine-select">
            <option value="auto">自动选择</option>
            <option v-for="e in webEngines" :key="e.id" :value="e.id">{{ e.name }}</option>
          </select>
          <button class="btn" :disabled="webTestBusy" @click="testWebAcquire">
            {{ webTestBusy ? "采集中…" : "测试采集" }}
          </button>
          <button class="btn" @click="probeWebCapabilities(true)">重新探测</button>
        </div>
        <pre v-if="webTestResult" class="web-test-result">{{ webTestResult.ok ? `引擎：${webTestResult.engine}\n标题：${webTestResult.title || "-"}\n\n${webTestResult.content}` : `采集失败：${webTestResult.notes.join("；")}` }}</pre>
      </div>
    </details>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        环境体检
      </summary>
      <EnvHealthPanel />
    </details>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        工具链
      </summary>
      <ToolchainCard />
      <p class="note size">
        toolchains/ 占用：{{ sizeText(usage?.toolchainBytes) }}
        <span class="help" title="这是用于编译 C++ 的 MinGW 本地环境，请勿随意卸载，否则下次编译需重新下载。">[?]</span>
      </p>
    </details>

    <!-- 第三方环境配置向导 -->
    <div v-if="envWizardOpen && currentWizardMeta()" class="env-mask" @click="envWizardOpen = false">
      <div class="env-modal" @click.stop>
        <div class="em-title">🧩 配置 {{ currentWizardMeta()?.name }}</div>
        <div class="em-desc">{{ currentWizardMeta()?.hint }}</div>
        <div class="em-actions">
          <button class="btn" @click="openEnvUrl(currentWizardMeta()?.url || '')">
            {{ currentWizardMeta()?.urlLabel }}
          </button>
        </div>
        <div class="em-field">
          <label class="em-label">安装路径：</label>
          <input
            v-model="envWizardPath"
            class="em-input"
            :placeholder="currentWizardMeta()?.placeholder"
            spellcheck="false"
            @keyup.enter="saveEnvWizard"
          />
          <div v-if="envWizardErr" class="em-err">{{ envWizardErr }}</div>
          <div v-if="envWizardTip" class="em-tip">{{ envWizardTip }}</div>
        </div>
        <div class="em-footer">
          <button class="btn" :disabled="envWizardSaving" @click="envWizardOpen = false">取消</button>
          <button class="btn primary" :disabled="envWizardSaving" @click="saveEnvWizard">
            {{ envWizardSaving ? "校验中…" : "保存并校验" }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
