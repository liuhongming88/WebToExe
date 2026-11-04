<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { RouterLink } from "vue-router";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { useToolchainStore } from "../stores/toolchain";
import { useSkillsStore } from "../stores/skills";
import { useEnvsStore } from "../stores/envs";
import { api, errMsg, type StorageUsage, type ExtEnvInfo } from "../api/invoke";
import ToolchainCard from "../components/ToolchainCard.vue";
import BrainCard from "../components/BrainCard.vue";
import ModelLeaderboard from "../components/ModelLeaderboard.vue";

const toolchain = useToolchainStore();
const skills = useSkillsStore();
const envs = useEnvsStore();
const skillMsg = ref("");
const skillBusy = ref("");

async function uninstallSkill(name: string) {
  if (skillBusy.value) return;
  skillBusy.value = name;
  skillMsg.value = "";
  const err = await skills.uninstall(name);
  skillMsg.value = err ? `卸载失败：${err}` : `已卸载技能：${name}`;
  skillBusy.value = "";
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

const appInfo = ref<{ version: string; platform: string } | null>(null);

// ---------- 应用内自动更新 ----------
/** idle=未检查 checking=检查中 none=已是最新 error=失败（详情见 updateErr） */
const updateState = ref<"idle" | "checking" | "none" | "error">("idle");
const updateErr = ref("");
/** 检查到新版本时的更新句柄（null 表示没有待安装更新） */
const pendingUpdate = ref<Update | null>(null);
const updateVersion = ref("");
const updateNotes = ref("");
const installing = ref(false);
const installPct = ref(0);

async function checkUpdate() {
  if (updateState.value === "checking" || installing.value) return;
  updateState.value = "checking";
  updateErr.value = "";
  try {
    const u = await check();
    if (u) {
      pendingUpdate.value = u;
      updateVersion.value = u.version;
      updateNotes.value = u.body ?? "";
      updateState.value = "idle";
    } else {
      updateState.value = "none";
    }
  } catch (e) {
    updateErr.value = errMsg(e);
    updateState.value = "error";
  }
}

/** 下载并安装：进度条实时反馈，完成后自动重启进入新版本 */
async function installUpdate() {
  const u = pendingUpdate.value;
  if (!u || installing.value) return;
  installing.value = true;
  installPct.value = 0;
  try {
    let total = 0;
    let done = 0;
    await u.downloadAndInstall((ev) => {
      if (ev.event === "Started") {
        total = ev.data.contentLength ?? 0;
      } else if (ev.event === "Progress") {
        done += ev.data.chunkLength;
        installPct.value = total > 0 ? Math.min(99, Math.round((done / total) * 100)) : 0;
      } else if (ev.event === "Finished") {
        installPct.value = 100;
      }
    });
    await relaunch();
  } catch (e) {
    updateErr.value = errMsg(e);
    updateState.value = "error";
    installing.value = false;
    pendingUpdate.value = null;
  }
}

function closeUpdate() {
  if (installing.value) return;
  pendingUpdate.value = null;
}
const cacheMsg = ref("");
const clearing = ref(false);
const usage = ref<StorageUsage | null>(null);
/** 「三步上手」引导卡片：默认展开，点击标题栏折叠；折叠状态记住到 localStorage */
const GUIDE_KEY = "webtoexe.guide.collapsed";
const guideOpen = ref(localStorage.getItem(GUIDE_KEY) !== "1");
watch(guideOpen, (open) => {
  localStorage.setItem(GUIDE_KEY, open ? "0" : "1");
});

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

// 事件监听已由 App.vue 在应用启动时注册一次，这里只刷新状态，避免重复绑定
onMounted(() => {
  toolchain.refresh();
  loadUsage();
  void skills.ensure();
  void envs.refresh();
  api.getQtEnv().then((r) => (qtEnv.value = r)).catch(() => {});
  api.getAppInfo().then((i) => (appInfo.value = i)).catch(() => {});
});

// 安装 / 卸载完成后刷新占用，无需用户手动点刷新
watch(() => toolchain.info.state, () => void loadUsage());

function openLogs() {
  api.openLogDir().catch(() => {});
}

async function clearCache() {
  clearing.value = true;
  cacheMsg.value = "";
  try {
    const r = await api.clearCache();
    const mb = (r.freedBytes / 1048576).toFixed(1);
    cacheMsg.value = `已清理，释放 ${mb} MB`;
    await toolchain.refresh();
    await loadUsage();
  } catch (e) {
    cacheMsg.value = errMsg(e);
  } finally {
    clearing.value = false;
  }
}
</script>

<template>
  <div class="settings">
    <div class="head">
      <RouterLink to="/" class="back">← 返回工作台</RouterLink>
      <h1>设置</h1>
    </div>

    <section>
      <button class="guide-head" type="button" :aria-expanded="guideOpen" @click="guideOpen = !guideOpen">
        <span class="caret" :class="{ open: guideOpen }">▸</span>
        <h2>三步上手</h2>
        <span class="guide-tip">{{ guideOpen ? "点击收起" : "展开查看" }}</span>
      </button>
      <div v-if="guideOpen" class="guide-steps">
        <div class="step">
          <span class="no">1</span>
          <div class="txt">
            <b>选择工作区</b>
            <p>点击顶栏「选择目录」，平台把代码写入这里，并在 dist/ 生成产物。</p>
          </div>
        </div>
        <div class="step">
          <span class="no">2</span>
          <div class="txt">
            <b>选择技能与模型</b>
            <p>顶栏「技能」下拉框选择 C++ 或 Python；在右侧网页登录 AI。</p>
          </div>
        </div>
        <div class="step">
          <span class="no">3</span>
          <div class="txt">
            <b>输入需求并托管</b>
            <p>底部输入框描述程序后发送；开启「自动托管」可全自动编译与修复。</p>
          </div>
        </div>
      </div>
    </section>

    <section>
      <h2>技能库</h2>
      <p class="note">
        技能约束会拼接到系统 Prompt 最前方。可通过顶栏「🎓 技能 → ➕ 导入技能包」安装 zip 技能包
        （manifest.json + prompt.md）。
      </p>
      <div class="skill-list">
        <div v-for="s in skills.list" :key="s.name" class="skill-row">
          <span class="sr-icon">{{ s.packaged ? "📦" : "📄" }}</span>
          <span class="sr-main">
            <span class="sr-name">
              {{ s.title }}
              <span class="sr-tag" :class="{ py: s.language === 'python' }">
                {{ s.language === "python" ? "Python" : "C++" }}
              </span>
              <span v-if="s.version" class="sr-ver">v{{ s.version }}</span>
              <span v-if="s.name === skills.current" class="sr-current">当前挂载</span>
            </span>
            <span v-if="s.description" class="sr-desc">{{ s.description }}</span>
          </span>
          <button
            v-if="!['cpp_console', 'cpp_gui', 'python'].includes(s.name)"
            class="btn danger"
            :disabled="skillBusy === s.name"
            :title="`卸载技能 ${s.name}（删除 ${s.packaged ? 'skills/' + s.name + '/' : 'skills/' + s.name + '.md'}）`"
            @click="uninstallSkill(s.name)"
          >
            {{ skillBusy === s.name ? "卸载中…" : "卸载" }}
          </button>
          <span v-else class="sr-builtin" title="内置技能不可卸载">内置</span>
        </div>
      </div>
      <span v-if="skillMsg" class="msg">{{ skillMsg }}</span>
    </section>

    <section>
      <h2>🧩 第三方环境引导</h2>
      <p class="note">
        编译到 Qt / OpenCV / FFmpeg 代码时会自动检测环境；也可提前在这里配置。
        所有路径保存到 <code>%APPDATA%/WebToExe/envs.json</code>（Qt 单独存 qt_env.json）。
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
      </div>
    </section>

    <section>
      <h2>工具链</h2>
      <ToolchainCard />
      <p class="note size">
        toolchains/ 占用：{{ sizeText(usage?.toolchainBytes) }}
        <span class="help" title="这是用于编译 C++ 的 MinGW 本地环境，请勿随意卸载，否则下次编译需重新下载。">[?]</span>
      </p>
    </section>

    <section>
      <h2>副大脑（轻量调度）</h2>
      <BrainCard />
    </section>

    <section>
      <h2>模型战绩</h2>
      <ModelLeaderboard />
    </section>

    <section>
      <h2>历史记录</h2>
      <p class="note">
        执行日志自动保存到 <code>%APPDATA%/WebToExe/logs</code>，按天一个文件，重启不丢失。
      </p>
      <button class="btn" @click="openLogs">打开日志目录</button>
    </section>

    <section>
      <h2>本地缓存</h2>
      <p class="note">
        下载的工具链压缩包与解压中转文件存放在 <code>%APPDATA%/WebToExe/cache</code>，
        已安装工具链不受影响。
      </p>
      <p class="note size">cache/ 占用：{{ sizeText(usage?.cacheBytes) }}</p>
      <button class="btn" :disabled="clearing" @click="clearCache">
        {{ clearing ? "清理中…" : "一键清理缓存" }}
      </button>
      <span v-if="cacheMsg" class="msg">{{ cacheMsg }}</span>
    </section>

    <section>
      <h2>安装目录</h2>
      <p class="dir">
        %APPDATA%/WebToExe/<br />
        ├─ toolchains/（已安装工具链 + installed.json）<br />
        └─ cache/（下载 / 解压临时目录）
      </p>
      <p class="note">不写系统目录、不写 PATH、不改注册表。</p>
    </section>

    <section v-if="appInfo">
      <h2>关于</h2>
      <p class="dir">WebToExe v{{ appInfo.version }}（全栈多模态版 · {{ appInfo.platform }}）</p>
      <p class="credit">由 WebToExeLhm（刘洪明）独立开发</p>
      <div class="update-row">
        <button class="btn" :disabled="updateState === 'checking'" @click="checkUpdate">
          {{ updateState === "checking" ? "🔄 检查中…" : "🔄 检查更新" }}
        </button>
        <span v-if="updateState === 'none'" class="update-ok">✅ 当前已是最新版本</span>
        <span v-if="updateState === 'error'" class="update-err" :title="updateErr">
          检查失败：{{ updateErr }}
        </span>
      </div>
      <ul class="about-list">
        <li>核心引擎：Tauri 2 + Rust</li>
        <li>编译架构：MinGW-w64 / PyInstaller / H5 套壳 APK 多语言分支</li>
        <li>大模型联动：DeepSeek / Kimi / 豆包 / 千问 动态路由</li>
        <li>极客技能：RPA 渲染树提取、Diff 增量补丁、多智能体辩论</li>
      </ul>
    </section>

    <!-- 新版本弹窗：版本号 + 更新日志 + 下载安装进度 -->
    <div v-if="pendingUpdate" class="update-mask" @click="closeUpdate">
      <div class="update-modal" @click.stop>
        <div class="um-title">🎉 发现新版本 v{{ updateVersion }}</div>
        <div v-if="updateNotes" class="um-notes">{{ updateNotes }}</div>
        <div v-else class="um-notes muted">（无更新日志）</div>
        <div v-if="installing" class="um-progress">
          <div class="um-bar"><i :style="{ width: installPct + '%' }"></i></div>
          <span class="um-pct">{{ installPct }}%（下载并安装中，完成后将自动重启…）</span>
        </div>
        <div class="um-actions">
          <button class="btn" :disabled="installing" @click="closeUpdate">稍后再说</button>
          <button class="btn primary" :disabled="installing" @click="installUpdate">
            {{ installing ? "安装中…" : "⬇ 下载并安装" }}
          </button>
        </div>
      </div>
    </div>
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

<style scoped>
.settings { max-width: 760px; margin: 0 auto; padding: 20px 24px; height: 100vh; overflow: auto; }
.head { display: flex; align-items: center; gap: 14px; margin-bottom: 18px; }
.back { color: var(--text-muted); text-decoration: none; font-size: 12px; }
.back:hover { color: var(--accent); }
h1 { font-size: 18px; margin: 0; color: var(--text-main); }
section { margin-bottom: 22px; }
h2 { font-size: 13px; color: var(--text-muted); margin: 0 0 10px; font-weight: 600; }
/* 三步上手：标题栏整行可点，内容折叠后不占用空间 */
.guide-head {
  width: 100%; display: flex; align-items: center; gap: 8px;
  padding: 0; margin: 0 0 10px; border: none; background: transparent; cursor: pointer; text-align: left;
}
.guide-head h2 { margin: 0; }
.guide-head:hover h2 { color: var(--text-main); }
.guide-head .caret { color: var(--text-muted); font-size: 11px; transition: transform 0.15s; }
.guide-head .caret.open { transform: rotate(90deg); }
.guide-tip { margin-left: auto; font-size: 11px; color: var(--text-muted); flex-shrink: 0; }
.guide-steps {
  display: flex; flex-direction: column; gap: 8px;
  background: var(--bg-panel); border: 1px solid var(--border-color); border-left: 3px solid var(--accent);
  border-radius: 6px; padding: 12px 14px;
}
.step { display: flex; align-items: flex-start; gap: 10px; }
.step .no {
  flex-shrink: 0; width: 20px; height: 20px; line-height: 20px; text-align: center;
  border-radius: 50%; font-size: 11.5px; font-weight: 600;
  color: var(--accent); border: 1px solid var(--accent);
}
.step .txt b { font-size: 12.5px; color: var(--text-main); }
.step .txt p { margin: 2px 0 0; font-size: 12px; line-height: 1.6; color: var(--text-muted); }
.dir {
  background: var(--bg-panel); border: 1px solid var(--border-color); border-radius: 6px;
  padding: 12px 14px; font-family: Consolas, monospace; font-size: 12px;
  color: var(--text-main); line-height: 1.8; margin: 0;
}
.note { font-size: 12px; color: var(--text-muted); margin: 0 0 10px; }
/* 检查更新：按钮行 + 状态提示 */
.update-row { display: flex; align-items: center; gap: 10px; margin: 10px 0 4px; }
.update-ok { font-size: 12px; color: var(--success); }
.update-err { font-size: 12px; color: #ff9c9c; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 480px; }
/* 新版本弹窗 */
.update-mask {
  position: fixed; inset: 0; z-index: 100; display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.55);
}
.update-modal {
  width: 420px; max-width: 90vw; background: var(--bg-panel); border: 1px solid var(--border-color);
  border-radius: 10px; padding: 18px 20px; display: flex; flex-direction: column; gap: 12px;
}
.um-title { font-size: 15px; font-weight: 600; color: var(--text-main); }
.um-notes {
  font-size: 12.5px; color: var(--text-main); line-height: 1.7; white-space: pre-wrap;
  max-height: 220px; overflow: auto; background: var(--bg-base);
  border: 1px solid var(--border-color); border-radius: 6px; padding: 10px 12px;
}
.um-notes.muted { color: var(--text-muted); }
.um-progress { display: flex; flex-direction: column; gap: 6px; }
.um-bar { height: 6px; border-radius: 3px; background: var(--bg-base); overflow: hidden; }
.um-bar i { display: block; height: 100%; background: var(--accent); transition: width 0.2s; }
.um-pct { font-size: 11.5px; color: var(--text-muted); }
.um-actions { display: flex; justify-content: flex-end; gap: 10px; }
.btn.primary { border-color: var(--accent); color: var(--accent); }
.btn.primary:hover:not(:disabled) { background: rgba(110, 168, 254, 0.14); }
.note.size { margin: 6px 0 10px; font-family: Consolas, monospace; color: var(--text-main); }
.help {
  display: inline-block; margin-left: 6px; padding: 0 6px; border-radius: 50%;
  font-family: inherit; font-size: 10px; line-height: 16px; cursor: help;
  color: var(--text-muted); border: 1px solid var(--border-color); background: var(--bg-panel);
  vertical-align: middle;
}
.help:hover { color: var(--accent); border-color: var(--accent); }
.note code { color: var(--accent); }
.btn {
  padding: 8px 16px; border-radius: 5px; font-size: 13px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
}
.btn:hover:not(:disabled) { border-color: var(--accent); color: #fff; }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.msg { margin-left: 10px; font-size: 12px; color: var(--success); }
/* 技能库列表：图标 + 标题/描述 + 卸载按钮 */
.skill-list { display: flex; flex-direction: column; gap: 6px; margin-bottom: 8px; }
.skill-row {
  display: flex; align-items: center; gap: 10px; padding: 8px 12px;
  background: var(--bg-panel); border: 1px solid var(--border-color); border-radius: 6px;
}
.sr-icon { flex-shrink: 0; }
.sr-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.sr-name { font-size: 12.5px; color: var(--text-main); display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sr-tag {
  font-size: 10px; padding: 0 6px; border-radius: 8px;
  background: rgba(110, 168, 254, 0.16); color: #6ea8fe;
}
.sr-tag.py { background: rgba(34, 197, 94, 0.16); color: #86efac; }
.sr-ver { font-size: 10.5px; color: var(--text-muted); font-family: Consolas, monospace; }
.sr-current { font-size: 10px; padding: 0 6px; border-radius: 8px; background: rgba(110, 168, 254, 0.2); color: var(--accent); }
.sr-desc { font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sr-builtin { font-size: 11px; color: var(--text-muted); flex-shrink: 0; }
.btn.danger { padding: 5px 12px; font-size: 12px; }
.btn.danger:hover:not(:disabled) { border-color: #e05d5d; color: #ff9c9c; }
.about-list { margin: 8px 0 0; padding-left: 18px; font-size: 12px; color: var(--text-muted); line-height: 1.9; }
.credit { margin: 6px 0 0; font-size: 12px; color: var(--text-muted); }
/* 第三方环境引导中心 */
.env-list { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
.env-row {
  display: flex; align-items: center; gap: 12px; padding: 10px 14px;
  background: var(--bg-panel); border: 1px solid var(--border-color); border-radius: 6px;
}
.er-icon { flex-shrink: 0; }
.er-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.er-name { font-size: 13px; color: var(--text-main); }
.er-desc { font-size: 11.5px; color: var(--text-muted); }
.er-path { font-size: 11px; color: var(--accent); font-family: Consolas, monospace; }
.er-status { font-size: 12px; color: var(--text-muted); flex-shrink: 0; }
.er-status.ok { color: var(--success); }
/* 配置向导弹窗 */
.env-mask {
  position: fixed; inset: 0; z-index: 100; display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.55);
}
.env-modal {
  width: 460px; max-width: 92vw; background: var(--bg-panel); border: 1px solid var(--border-color);
  border-radius: 10px; padding: 18px 20px; display: flex; flex-direction: column; gap: 12px;
}
.em-title { font-size: 14.5px; font-weight: 600; color: var(--text-main); }
.em-desc { font-size: 12.5px; color: var(--text-muted); line-height: 1.8; }
.em-actions { display: flex; }
.em-field { display: flex; flex-direction: column; gap: 6px; }
.em-label { font-size: 12px; color: var(--text-muted); }
.em-input {
  font-size: 12.5px; color: var(--text-main); background: var(--bg-base);
  border: 1px solid var(--border-color); border-radius: 6px; padding: 8px 10px;
  font-family: Consolas, monospace; outline: none;
}
.em-input:focus { border-color: var(--accent); }
.em-err { font-size: 12px; color: #ff9c9c; }
.em-tip { font-size: 12px; color: var(--success); }
.em-footer { display: flex; justify-content: flex-end; gap: 10px; }
</style>
