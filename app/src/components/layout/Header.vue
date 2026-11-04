<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { RouterLink } from "vue-router";
import { api, errMsg, type RecentProject } from "../../api/invoke";
import { useAgentStore } from "../../stores/agent";
import { useBuildStore } from "../../stores/build";
import { useKidmodeStore } from "../../stores/kidmode";
import { useLogStore } from "../../stores/log";
import { usePreviewStore } from "../../stores/preview";
import { useProjectStore } from "../../stores/project";
import { useSkillsStore } from "../../stores/skills";
import { useThemeStore } from "../../stores/theme";
import { useWebchatStore } from "../../stores/webchat";
import SiteSwitcherModal from "../workbench/SiteSwitcherModal.vue";

const project = useProjectStore();
const agent = useAgentStore();
const build = useBuildStore();
const log = useLogStore();
const theme = useThemeStore();
const webchat = useWebchatStore();
const skills = useSkillsStore();
const preview = usePreviewStore();
const kid = useKidmodeStore();
const saving = ref(false);
const showSites = ref(false);
/** 「⋯ 更多」弹窗：低频操作收进菜单，顶栏主按钮行保持极简 */
const moreOpen = ref(false);
/** 「🕘 历史」最近项目下拉 */
const recentOpen = ref(false);
const recent = ref<RecentProject[]>([]);
/** 「🎓 技能」下拉 */
const skillOpen = ref(false);
const importing = ref(false);

function runMenu(fn: () => void | Promise<void>) {
  moreOpen.value = false;
  void fn();
}
function onDocClick() {
  if (moreOpen.value) moreOpen.value = false;
  if (recentOpen.value) recentOpen.value = false;
  if (skillOpen.value) skillOpen.value = false;
}

async function toggleRecent() {
  recentOpen.value = !recentOpen.value;
  if (!recentOpen.value) return;
  try {
    recent.value = await api.getRecentProjects();
  } catch {
    recent.value = [];
  }
}

function baseName(p: string): string {
  const seg = p.split(/[\\/]/).filter(Boolean);
  return seg[seg.length - 1] ?? p;
}
function skillLabel(skill: string): string {
  const s = skill.toLowerCase();
  if (s.includes("python")) return "Python";
  if (s.includes("mobile") || s.includes("html")) return "H5";
  return "C++";
}
function fmtRecentTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 切回历史项目：恢复目录 + 技能 + 中栏代码预览，并刷新工作区记忆 */
async function openRecent(p: RecentProject) {
  recentOpen.value = false;
  if (p.path === project.root) return;
  if (agent.auto) {
    agent.pause();
    log.push("SYS", "切换项目前已暂停自动托管", "warn");
  }
  const state = await project.open(p.path);
  if (state === "unusable") {
    log.push("SYS", `历史项目目录不可用：${project.errors[0] ?? p.path}`, "err");
    return;
  }
  // 恢复当时使用的技能（决定 C++/Python 流水线）
  if (p.skill && p.skill !== skills.current && skills.list.some((s) => s.name === p.skill)) {
    const err = await skills.select(p.skill);
    if (!err) log.push("SYS", `已恢复技能：${skills.currentTitle}`, "ok");
  }
  // 恢复中栏代码预览（产物列表由 CodePreview 的 root watch 自动刷新）
  try {
    const bundle = await api.readProjectSources(p.path);
    const main =
      bundle.files.find((f) => /(^|\/)main\.(cpp|cc|cxx|py)$/.test(f.path)) ?? bundle.files[0];
    if (main) preview.set(main.code, `历史项目 · ${main.path}`);
  } catch {
    // 源码不可读不阻断切换
  }
  log.push("SYS", `已切回历史项目：${p.path}${p.note ? `（上次状态：${p.note}）` : ""}`, "ok");
}

onMounted(() => {
  document.addEventListener("click", onDocClick);
  void webchat.ensureSites();
  void skills.ensure();
});

onUnmounted(() => document.removeEventListener("click", onDocClick));

/** 切换技能：内容预热失败只提示，不打断 */
async function chooseSkill(name: string) {
  skillOpen.value = false;
  if (name === skills.current && !skills.isAuto) return;
  const err = await skills.select(name);
  if (err) log.push("SYS", `切换技能失败：${err}`, "err");
  else log.push("SYS", `已挂载技能：${skills.currentTitle}（约束将拼接到 Prompt 最前方）`, "ok");
}

/** 切回自动识别模式：发送需求时按关键词自动挂载技能 */
function chooseAuto() {
  skillOpen.value = false;
  if (skills.isAuto) return;
  skills.selectAuto();
  log.push("SYS", "已切换到 ✨ 自动识别：发送需求时按关键词自动挂载最合适的技能", "ok");
}

/** 导入技能包：选 zip → Rust 解压到 skills/<id>/ → 自动挂载 */
async function importSkill() {
  skillOpen.value = false;
  if (importing.value) return;
  importing.value = true;
  try {
    const err = await skills.importPackage();
    if (err) log.push("SYS", `导入技能包失败：${err}`, "err");
    else if (skills.current) {
      log.push("SYS", `✅ 技能包已安装并挂载：${skills.currentTitle}`, "ok");
    }
  } finally {
    importing.value = false;
  }
}

/** 弹窗是 HTML 图层，子 Webview 是原生图层：打开弹窗时必须先隐藏网页，否则会被网页挡住 */
function openSites() {
  showSites.value = true;
  void webchat.setOverlay(true);
}

function closeSites() {
  showSites.value = false;
  void webchat.setOverlay(false);
}

async function selectSite(siteId: string) {
  showSites.value = false;
  void webchat.setOverlay(false);
  if (agent.auto) {
    agent.pause();
    log.push("SYS", "切换模型前已暂停自动托管", "warn");
  }
  // 旧站点的桥接连接状态不再适用，等新站点注入后重新上报
  agent.webReady = false;
  agent.webMessage = "正在切换网页站点…";
  const err = await webchat.switchSite(siteId);
  if (err) log.push("WEB", `切换模型失败：${err}`, "err");
  else {
    log.push("WEB", `已切换模型：${webchat.currentSiteName}（${webchat.currentSiteInfo?.category || ""}）`, "ok");
    if (webchat.currentSiteInfo?.voicePreferred) {
      log.push(
        "SYS",
        "已连接豆包：可直接在右侧网页使用语音输入需求，平台会自动接管编译。",
        "ok",
      );
    }
  }
}

/** 当前站点是否是语音首选（豆包）：顶栏展示语音提示 */
const voiceSite = computed(() => webchat.currentSiteInfo?.voicePreferred === true);

const validText = computed(() => {
  if (!project.root) return "";
  if (project.valid === null) return "待校验";
  if (!project.valid) return "校验失败";
  return project.entryFiles.length ? `有效 · ${project.entryFiles.length} 个源文件` : "有效 · 待写入代码";
});

const canSave = computed(() => Boolean(build.done?.ok && build.done.outputPath));

async function saveAs() {
  const path = build.done?.outputPath;
  if (!path || saving.value) return;
  saving.value = true;
  try {
    const r = await api.saveOutputAs(path);
    if (r.saved) log.push("BUILD", `📁 已另存为：${r.path}`, "ok");
    else log.push("SYS", "已取消另存为");
  } catch (e) {
    log.push("SYS", `另存为失败：${errMsg(e)}`, "err");
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <header class="header">
    <div class="brand">
      <span class="logo">WebToExe</span>
      <span v-if="kid.enabled" class="tag">儿童游戏工厂</span>
    </div>

    <div v-if="!kid.enabled" class="project">
      <span class="label">当前项目</span>
      <span class="path" :title="project.root || ''">{{ project.root || "未选择" }}</span>
      <span v-if="validText" class="chip" :class="project.valid === false ? 'bad' : project.valid ? 'ok' : ''">
        {{ validText }}
      </span>
      <button class="btn" @click="project.pick()">选择目录</button>
      <span class="more-wrap">
        <button
          class="btn more"
          :class="{ open: recentOpen }"
          :aria-expanded="recentOpen"
          aria-haspopup="menu"
          title="最近项目：快速切回历史工作区（含技能与最后状态）"
          @click.stop="toggleRecent"
        >
          🕘
        </button>
        <div v-if="recentOpen" class="menu recent-menu" role="menu" @click.stop>
          <div v-if="!recent.length" class="recent-empty">暂无历史项目</div>
          <button
            v-for="p in recent"
            :key="p.path"
            class="menu-item recent-item"
            role="menuitem"
            :title="p.path"
            @click="openRecent(p)"
          >
            <span class="rp-top">
              <span class="rp-name">{{ baseName(p.path) }}</span>
              <span class="rp-skill" :class="{ py: skillLabel(p.skill) === 'Python' }">
                {{ skillLabel(p.skill) }}
              </span>
              <span class="rp-time">{{ fmtRecentTime(p.ts) }}</span>
            </span>
            <span class="rp-path">{{ p.path }}</span>
            <span v-if="p.note" class="rp-note">{{ p.note }}</span>
          </button>
        </div>
      </span>
      <span class="more-wrap">
        <button
          class="btn more"
          :class="{ open: moreOpen }"
          :aria-expanded="moreOpen"
          aria-haspopup="menu"
          title="更多项目操作"
          @click.stop="moreOpen = !moreOpen"
        >
          ⋯
        </button>
        <div v-if="moreOpen" class="menu" role="menu" @click.stop>
          <button
            class="menu-item"
            role="menuitem"
            :disabled="!canSave || saving"
            :title="canSave ? '把编译好的 exe 复制到你选择的位置' : '构建成功后才能另存为'"
            @click="runMenu(saveAs)"
          >
            {{ saving ? "📁 另存中…" : "📁 另存为 exe" }}
          </button>
        </div>
      </span>
    </div>

    <div class="actions">
      <button
        class="btn kid-toggle"
        :class="{ on: kid.enabled }"
        :title="kid.enabled ? '退出儿童模式，回到专业工作台' : '进入儿童模式：极简界面，一句话变出游戏'"
        @click="kid.toggle()"
      >
        👦 儿童模式
      </button>
      <template v-if="!kid.enabled">
      <span class="more-wrap">
        <button
          class="btn skill-btn"
          :class="{ open: skillOpen, auto: skills.isAuto }"
          :aria-expanded="skillOpen"
          aria-haspopup="menu"
          :title="
            skills.isAuto
              ? '自动识别：发送需求时按关键词自动挂载最合适的技能（点此可手动指定）'
              : '当前技能：选中技能的约束会拼接到系统 Prompt 最前方（技能库位于 %APPDATA%/WebToExe/skills/）'
          "
          @click.stop="skillOpen = !skillOpen"
        >
          {{ skills.isAuto ? "✨ 自动识别" : `🎓 ${skills.currentTitle}` }}
        </button>
        <div v-if="skillOpen" class="menu skill-menu" role="menu" @click.stop>
          <button
            class="menu-item skill-item"
            role="menuitem"
            :class="{ active: skills.isAuto }"
            title="默认模式：按需求关键词自动识别技能（网页/H5/3D → H5，窗口/界面 → C++ GUI，Qt → Qt6，Python/脚本 → Python，其它 → C++ 控制台）"
            @click="chooseAuto"
          >
            <span class="sk-check">{{ skills.isAuto ? "✓" : "" }}</span>
            <span class="sk-title">✨ 自动识别 (Auto)</span>
            <span class="rp-skill">Auto</span>
          </button>
          <div class="menu-sep"></div>
          <div v-if="!skills.list.length" class="recent-empty">无可用技能</div>
          <button
            v-for="s in skills.list"
            :key="s.name"
            class="menu-item skill-item"
            role="menuitem"
            :class="{ active: !skills.isAuto && s.name === skills.current }"
            :title="s.description || s.name"
            @click="chooseSkill(s.name)"
          >
            <span class="sk-check">{{ !skills.isAuto && s.name === skills.current ? "✓" : "" }}</span>
            <span class="sk-title">{{ s.title }}</span>
            <span class="rp-skill" :class="{ py: s.language === 'python' }">
              {{ s.language === "python" ? "Python" : s.language === "html" ? "H5" : "C++" }}
            </span>
          </button>
          <div class="menu-sep"></div>
          <button
            class="menu-item"
            role="menuitem"
            :disabled="importing"
            title="导入 zip 技能包（manifest.json + prompt.md），解压到 %APPDATA%/WebToExe/skills/<id>/"
            @click="importSkill"
          >
            {{ importing ? "⏳ 导入中…" : "➕ 导入技能包" }}
          </button>
        </div>
      </span>
      <span
        v-if="skills.isAuto && skills.autoTarget"
        class="auto-chip"
        :title="`自动识别结果：${skills.autoTarget}（发送需求时会再次按关键词判断）`"
      >
        ✨ 自动 → {{ skills.autoTarget }}
      </span>
      <button class="btn site" title="选择右侧网页使用的 AI 站点" @click="openSites">
        🧩 切换模型 · {{ webchat.currentSiteName }}
      </button>
      <span
        v-if="voiceSite"
        class="bridge-chip voice"
        title="已连接豆包，您可以直接在右侧网页使用语音输入需求，平台会自动接管编译。"
      >
        🎙️ 豆包语音 · 自动接管编译
      </span>
      <button
        v-if="agent.auto"
        class="btn pause"
        title="立刻切断自动延时与发送任务，恢复手动操作"
        @click="agent.pause()"
      >
        ⏸ 暂停并接管
      </button>
      <span v-if="agent.phase !== 'idle'" class="agent-chip" :class="agent.phase">{{ agent.phaseText }}</span>
      <span v-if="agent.webReady" class="bridge-chip" title="网页注入脚本已连接，可自动回传代码">🌐 网页已连接</span>
      </template>
      <button
        class="icon-btn theme"
        :title="theme.toggleTitle"
        :aria-label="theme.toggleTitle"
        @click="theme.toggle()"
      >
        {{ theme.toggleIcon }}
      </button>
      <RouterLink to="/settings" class="gear" title="设置">⚙</RouterLink>
    </div>

    <SiteSwitcherModal :open="showSites" @close="closeSites" @select="selectSite" />
  </header>
</template>

<style scoped>
.header {
  flex-shrink: 0;
  display: flex; align-items: center; gap: 12px;
  /* 宽窗口强制单行；只有缩到 1200px 以下才允许折行（见下方 @media） */
  flex-wrap: nowrap;
  min-height: 48px; height: auto;
  padding: 6px 16px;
  background: var(--bg-header);
  border-bottom: 1px solid var(--border-color);
}
.brand { display: flex; align-items: baseline; gap: 8px; flex-shrink: 0; }
.logo { font-weight: 700; font-size: 15px; color: var(--text-main); letter-spacing: 0.4px; }
.tag { font-size: 11px; color: var(--text-muted); }
.project {
  flex: 1; display: flex; align-items: center; gap: 10px;
  flex-wrap: wrap; font-size: 12px; min-width: 0;
}
.label { color: var(--text-muted); flex-shrink: 0; }
.path {
  color: var(--text-main); max-width: 380px; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap;
  font-family: Consolas, monospace;
  /* 路径永远留出可辨认的宽度，窗口变窄时由其它按钮换行让位，而不是把路径挤成「未.」 */
  min-width: 120px; flex-shrink: 1;
}
.chip { font-size: 11px; padding: 2px 8px; border-radius: 10px; background: var(--bg-elevated); color: var(--text-muted); flex-shrink: 0; }
.chip.ok { background: rgba(76, 175, 80, 0.16); color: var(--success); }
.chip.bad { background: rgba(244, 67, 54, 0.16); color: var(--error); }
.btn {
  background: transparent; border: 1px solid var(--border-color);
  color: var(--text-main); padding: 7px 14px; border-radius: 5px;
  cursor: pointer; font-size: 13px; flex-shrink: 0;
}
.btn:hover:not(:disabled) { border-color: var(--accent); color: #fff; }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
/* 「⋯」更多操作：低频按钮收进弹窗，窄窗口下顶栏保持单行 */
.more-wrap { position: relative; display: inline-flex; flex-shrink: 0; }
.btn.more { font-size: 15px; line-height: 1; padding: 3px 11px; letter-spacing: 1px; }
.btn.more.open { border-color: var(--accent); color: #fff; }
.menu {
  position: absolute; top: calc(100% + 6px); right: 0; z-index: 60;
  min-width: 168px; display: flex; flex-direction: column; gap: 1px; padding: 4px;
  background: var(--bg-elevated); border: 1px solid var(--border-color); border-radius: 6px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}
.menu-item {
  text-align: left; white-space: nowrap; font-size: 12.5px; padding: 8px 10px;
  border: none; border-radius: 4px; background: transparent; color: var(--text-main); cursor: pointer;
}
.menu-item:hover:not(:disabled) { background: var(--bg-panel); color: #fff; }
.menu-item:disabled { opacity: 0.45; cursor: not-allowed; }
/* 最近项目下拉：双行卡片（名称行 + 路径行 + 状态行） */
.recent-menu { left: 0; right: auto; min-width: 280px; max-width: 360px; }
.recent-empty { padding: 10px 12px; font-size: 12px; color: var(--text-muted); }
.recent-item { display: flex; flex-direction: column; align-items: stretch; gap: 2px; white-space: normal; }
.rp-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.rp-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rp-skill {
  font-size: 10px; padding: 0 6px; border-radius: 8px; flex-shrink: 0;
  background: rgba(110, 168, 254, 0.16); color: #6ea8fe;
}
.rp-skill.py { background: rgba(34, 197, 94, 0.16); color: #86efac; }
.rp-time { margin-left: auto; font-size: 10px; color: var(--text-muted); flex-shrink: 0; }
.rp-path {
  font-size: 10.5px; color: var(--text-muted); font-family: Consolas, monospace;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.rp-note { font-size: 10.5px; color: var(--success); }
.actions {
  display: flex; align-items: center; gap: 8px;
  flex-wrap: wrap; flex-shrink: 0; margin-left: auto;
}
/* 🎓 技能下拉：按钮 + 菜单（当前项 ✓ 高亮，底部固定「导入技能包」） */
.skill-btn {
  max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.skill-btn.open { border-color: var(--accent); }
/* 自动识别模式：按钮紫蓝高亮，右侧小标签实时展示识别结果 */
.skill-btn.auto { border-color: #6d5cff; color: #c8c2ff; }
.auto-chip {
  font-size: 10.5px; padding: 2px 8px; border-radius: 9px; flex-shrink: 0;
  background: rgba(109, 92, 255, 0.18); color: #b9b0ff; white-space: nowrap;
}
.skill-menu { right: 0; min-width: 240px; max-width: 320px; }
.skill-item { display: flex; align-items: center; gap: 8px; }
.skill-item.active { background: rgba(110, 168, 254, 0.12); }
.sk-check { width: 14px; flex-shrink: 0; color: var(--accent); font-weight: 700; }
.sk-title { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.menu-sep { height: 1px; margin: 3px 2px; background: var(--border-color); flex-shrink: 0; }
.btn.site { border-color: #3c4f8f; color: #aebaff; max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.btn.site:hover { border-color: var(--accent); color: #fff; }
.btn.pause {
  background: #7a2430; border-color: #7a2430; color: #fff; font-weight: 600;
}
.btn.pause:hover { background: #94303e; border-color: #94303e; }
/* 👦 儿童模式开关：亮粉色胶囊，开启时高亮 */
.kid-toggle {
  border-radius: 999px; font-weight: 700;
  border-color: #ff8fb5; color: #e64980;
}
.kid-toggle:hover:not(:disabled) { border-color: #ff6b9d; color: #ff6b9d !important; }
.kid-toggle.on {
  background: linear-gradient(135deg, #ff8fb5, #ff6b9d);
  border-color: transparent; color: #fff;
}
.kid-toggle.on:hover { color: #fff !important; }
.agent-chip {
  font-size: 11px; padding: 2px 8px; border-radius: 10px;
  background: rgba(0, 122, 204, 0.18); color: #6ea8fe;
}
.agent-chip.cooldown { background: rgba(232, 179, 75, 0.16); color: #e8b34b; }
.agent-chip.success { background: rgba(76, 175, 80, 0.16); color: var(--success); }
.agent-chip.failed { background: rgba(244, 67, 54, 0.16); color: var(--error); }
.bridge-chip {
  font-size: 11px; padding: 2px 8px; border-radius: 10px;
  background: rgba(76, 175, 80, 0.14); color: var(--success);
}
.bridge-chip.voice {
  background: rgba(255, 193, 79, 0.16);
  color: #ffd479;
  cursor: default;
}
.gear { text-decoration: none; font-size: 16px; color: var(--text-muted); }
.gear:hover { color: #fff; }
.icon-btn {
  width: 28px; height: 28px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 15px; line-height: 1;
  border: 1px solid transparent; border-radius: 4px;
  background: transparent; color: var(--text-main); cursor: pointer;
}
.icon-btn:hover { border-color: var(--border-color); background: var(--bg-elevated); }

/* 窄窗口：先丢装饰性文案，再收窄长按钮，保证核心按钮（儿童模式/项目路径）始终完整 */
@media (max-width: 1200px) {
  .header { flex-wrap: wrap; }
  .label { display: none; }
  .path { max-width: 240px; }
  .skill-btn { max-width: 150px; }
  .btn.site { max-width: 150px; }
}
@media (max-width: 900px) {
  .tag { display: none; }
  .path { max-width: 180px; min-width: 90px; }
}
</style>
