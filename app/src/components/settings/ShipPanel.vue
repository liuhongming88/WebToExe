<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api, errMsg, type PublishConfig } from "../../api/invoke";
import { useProjectStore } from "../../stores/project";

const project = useProjectStore();

// ---------- 资产流水线：应用图标（任意图片 → 多尺寸 ICO → 构建时注入 exe） ----------
const iconBusy = ref(false);
const iconMsg = ref("");
const iconMsgErr = ref(false);
const iconResult = ref<{ icoPath: string; bytes: number; sizes: number[] } | null>(null);
const splashBusy = ref(false);
const splashMsg = ref("");
const splashMsgErr = ref(false);
const splashResult = ref<{ pngPath: string; bytes: number } | null>(null);

// ---------- 一键发布（Gitee / GitHub Release） ----------
const publishCfg = ref<PublishConfig>({ platform: "gitee", token: "", repo: "WebToExe/WebToExe" });
const publishSaving = ref(false);
const publishMsg = ref("");
const publishMsgErr = ref(false);

/** 保存发布配置：落盘 %APPDATA%/WebToExeLhm/publish.json（Token 只存本机） */
async function savePublishCfg() {
  if (publishSaving.value) return;
  publishSaving.value = true;
  publishMsg.value = "";
  publishMsgErr.value = false;
  try {
    publishCfg.value = await api.savePublishConfig(publishCfg.value);
    publishMsg.value = "已保存发布配置";
  } catch (e) {
    publishMsg.value = errMsg(e);
    publishMsgErr.value = true;
  } finally {
    publishSaving.value = false;
  }
}

/** 选一张 PNG → 后端转多尺寸 ICO 写入 <root>/assets/app.ico，下次构建自动注入 exe */
async function pickAppIcon() {
  if (iconBusy.value) return;
  if (!project.root) {
    iconMsg.value = "请先打开一个项目目录（回主界面点「＋ 新建项目」）";
    iconMsgErr.value = true;
    return;
  }
  iconBusy.value = true;
  iconMsg.value = "";
  iconMsgErr.value = false;
  try {
    const r = await api.pickAppIcon(project.root);
    if (!r) {
      // 用户取消选图：静默返回，不提示
    } else if (r.ok) {
      iconResult.value = { icoPath: r.icoPath ?? "", bytes: r.bytes, sizes: r.sizes };
      iconMsg.value = "✅ 已生成多尺寸图标，下次构建自动注入 exe";
      iconMsgErr.value = false;
    } else {
      iconMsg.value = r.error ?? "图标处理失败";
      iconMsgErr.value = true;
    }
  } catch (e) {
    iconMsg.value = errMsg(e);
    iconMsgErr.value = true;
  } finally {
    iconBusy.value = false;
  }
}

/** 选一张 PNG → 校验后写入 <root>/assets/splash.png，下次 H5→exe 构建内嵌为启动屏 */
async function pickAppSplash() {
  if (splashBusy.value) return;
  if (!project.root) {
    splashMsg.value = "请先打开一个项目目录（回主界面点「＋ 新建项目」）";
    splashMsgErr.value = true;
    return;
  }
  splashBusy.value = true;
  splashMsg.value = "";
  splashMsgErr.value = false;
  try {
    const r = await api.pickAppSplash(project.root);
    if (!r) {
      // 用户取消选图：静默返回
    } else if (r.ok) {
      splashResult.value = { pngPath: r.pngPath ?? "", bytes: r.bytes };
      splashMsg.value = "✅ 已设置启动屏，下次构建 Web 应用自动内嵌";
      splashMsgErr.value = false;
    } else {
      splashMsg.value = r.error ?? "启动屏处理失败";
      splashMsgErr.value = true;
    }
  } catch (e) {
    splashMsg.value = errMsg(e);
    splashMsgErr.value = true;
  } finally {
    splashBusy.value = false;
  }
}

onMounted(() => {
  api.getPublishConfig().then((c) => (publishCfg.value = c)).catch(() => {});
});
</script>

<template>
  <div class="settings-panel-group">
    <div class="cat-title"><span>打包与发布</span></div>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🖼️ 资产（应用图标）
      </summary>
      <p class="note">
        选一张 PNG，自动生成 16/24/32/48/64/256 六种尺寸的 <code>app.ico</code> 写入项目
        <code>assets/</code>，下次构建经 <code>windres</code> 自动注入 exe，成为窗口 / 任务栏图标。
        非正方形图片会按比例缩放并居中，不会拉伸变形。
      </p>
      <div class="icon-row">
        <button class="btn" :disabled="iconBusy || !project.root" @click="pickAppIcon">
          {{ iconBusy ? "处理中…" : "🖼️ 选择 PNG 生成图标" }}
        </button>
        <span v-if="iconMsg" class="msg" :class="{ err: iconMsgErr }">{{ iconMsg }}</span>
      </div>
      <div v-if="iconResult" class="icon-result">
        <span class="ir-label">已写入：</span>
        <code class="ir-path">{{ iconResult.icoPath }}</code>
        <span class="ir-meta">{{ iconResult.sizes.join(" / ") }} px · {{ (iconResult.bytes / 1024).toFixed(1) }} KB</span>
      </div>
      <p v-if="!project.root" class="note icon-empty">当前未打开项目，请先回主界面选择或新建一个项目目录。</p>
    </details>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🖼️ 启动屏（Web 应用）
      </summary>
      <p class="note">
        选一张 PNG 作为 Web 桌面应用的启动屏：写入项目 <code>assets/splash.png</code>，下次
        H5→exe 构建以资源内嵌，启动器先显示约 1.2 秒再拉起浏览器，避免双击后的空白等待。
        仅对「Web 桌面应用」流水线生效；C++ 桌面程序不显示启动屏。
      </p>
      <div class="icon-row">
        <button class="btn" :disabled="splashBusy || !project.root" @click="pickAppSplash">
          {{ splashBusy ? "处理中…" : "🖼️ 选择 PNG 设为启动屏" }}
        </button>
        <span v-if="splashMsg" class="msg" :class="{ err: splashMsgErr }">{{ splashMsg }}</span>
      </div>
      <div v-if="splashResult" class="icon-result">
        <span class="ir-label">已写入：</span>
        <code class="ir-path">{{ splashResult.pngPath }}</code>
        <span class="ir-meta">{{ (splashResult.bytes / 1024).toFixed(1) }} KB</span>
      </div>
    </details>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🚀 发布配置
      </summary>
      <p class="note">
        「构建产物」里的 exe / apk 可一键发布到 Gitee / GitHub Release。
        Token 只保存在本机 <code>%APPDATA%/WebToExeLhm/publish.json</code>，不会上传任何地方。
      </p>
      <div class="pub-form">
        <div class="pf-row">
          <label class="pf-label">平台</label>
          <select v-model="publishCfg.platform" class="pf-select">
            <option value="gitee">Gitee</option>
            <option value="github">GitHub</option>
          </select>
        </div>
        <div class="pf-row">
          <label class="pf-label">Access Token</label>
          <input
            v-model="publishCfg.token"
            type="password"
            class="pf-input"
            placeholder="私人访问令牌（Gitee 私人令牌 / GitHub PAT）"
            spellcheck="false"
            autocomplete="off"
          />
        </div>
        <div class="pf-row">
          <label class="pf-label">默认仓库</label>
          <input
            v-model="publishCfg.repo"
            class="pf-input"
            placeholder="owner/name，例如 WebToExeLhm/min-gw"
            spellcheck="false"
            @keyup.enter="savePublishCfg"
          />
        </div>
        <div class="pf-foot">
          <button class="btn" :disabled="publishSaving" @click="savePublishCfg">
            {{ publishSaving ? "保存中…" : "保存发布配置" }}
          </button>
          <span v-if="publishMsg" class="msg" :class="{ err: publishMsgErr }">{{ publishMsg }}</span>
        </div>
      </div>
    </details>
  </div>
</template>
