<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { RouterLink } from "vue-router";
import { useToolchainStore } from "../stores/toolchain";
import { useSkillsStore } from "../stores/skills";
import { api, errMsg, type StorageUsage } from "../api/invoke";
import ToolchainCard from "../components/ToolchainCard.vue";
import BrainCard from "../components/BrainCard.vue";
import ModelLeaderboard from "../components/ModelLeaderboard.vue";

const toolchain = useToolchainStore();
const skills = useSkillsStore();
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
const appInfo = ref<{ version: string; platform: string } | null>(null);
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
      <p class="dir">WebToExe v{{ appInfo.version }}（{{ appInfo.platform }}）</p>
      <ul class="about-list">
        <li>核心引擎：Tauri 2 + Rust</li>
        <li>编译架构：MinGW-w64 / PyInstaller 多语言分支</li>
        <li>大模型联动：DeepSeek / Kimi / 豆包 / 千问 动态路由</li>
        <li>极客技能：RPA 渲染树提取、Diff 增量补丁、多智能体辩论</li>
      </ul>
    </section>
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
</style>
