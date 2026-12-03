<script setup lang="ts">
// 🌐 网页 AI 站点管理面板：切换 / 添加 / 删除 / 恢复内置站点。
// 独立成组件的原因：这套能力原先被埋在控制坞的「⋯」菜单中段，用户以为删网页的功能没了。
// 现在坞上有一颗常驻的 🌐 直接打开它，「⋯」里只保留一条指路项，两处复用同一个面板。
import { computed, ref } from "vue";
import { useAgentStore } from "../../stores/agent";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";

// picked：成功切到某个站点 / 加完网址后额外通知外层（标题栏 💬 入口据此决定要不要进网页对话）。
const emit = defineEmits<{ close: []; picked: [] }>();

const webchat = useWebchatStore();
const agent = useAgentStore();
const toast = useToastStore();

const addSiteUrl = ref("");
const addSiteBusy = ref(false);
const deleteBusy = ref<string | null>(null);

/** 当前列表里可见的站点（内置 + 自定义） */
const sites = computed(() => webchat.sites);

async function pickSite(siteId: string) {
  agent.pinSite(siteId);
  if (!siteId) {
    emit("close");
    return;
  }
  const err = await webchat.switchSite(siteId);
  if (err) {
    toast.push(`切换站点失败：${err}`);
    return;
  }
  emit("picked");
  emit("close");
}

/** 一键添加网页：输入网址 → 注册自定义站点 → 自动挂到中栏并设为当前模型 */
async function addSite() {
  if (addSiteBusy.value) return;
  const url = addSiteUrl.value.trim();
  if (!url) {
    toast.push("请先输入网页网址");
    return;
  }
  addSiteBusy.value = true;
  try {
    const err = await webchat.addSite(url);
    if (err) {
      toast.push(`添加网页失败：${err}`);
      return;
    }
    addSiteUrl.value = "";
    agent.pinSite(webchat.currentSite);
    toast.push(`已添加并切换到 ${webchat.currentSiteName}`);
    emit("picked");
    emit("close");
  } finally {
    addSiteBusy.value = false;
  }
}

/** 删除站点：自定义站点真删除；内置站点（DeepSeek/豆包/通义）本地隐藏，可一键恢复 */
async function doDelete(s: { id: string; name: string; isCustom?: boolean }) {
  const tip = s.isCustom
    ? `确定删除自定义站点「${s.name}」吗？`
    : `确定删除内置站点「${s.name}」吗？\n删除后不再出现在模型列表，可随时点「恢复已隐藏站点」。`;
  if (!confirm(tip)) return;
  deleteBusy.value = s.id;
  try {
    const err = await webchat.hideSite(s.id);
    if (err) {
      toast.push(`删除失败：${err}`);
      return;
    }
    if (agent.pinnedSite === s.id) agent.pinSite("");
    toast.push(`已删除 ${s.name}`);
  } finally {
    deleteBusy.value = null;
  }
}

async function restoreSites() {
  await webchat.restoreHiddenSites();
  toast.push("已恢复被隐藏的内置站点");
}

/** 设为默认网页 AI：之后未手动指定站点时都用它 */
function setDefault(s: { id: string; name: string }) {
  if (webchat.defaultSite === s.id) return;
  webchat.setDefaultSite(s.id);
  toast.push(`已设为默认网页 AI：${s.name}`);
}
</script>

<template>
  <div class="site-pop" @click.stop>
    <div class="sp-head">
      <span class="sp-title">🌐 网页 AI 站点</span>
      <button class="sp-close" title="关闭" @click="emit('close')">✕</button>
    </div>
    <div class="sp-note">
      不用豆包也能用：这里可以自己加任意网页 AI（如 DeepSeek / Kimi / 通义），也能删掉不想看的。
    </div>

    <button class="sp-item" :class="{ active: !agent.pinnedSite }" @click="pickSite('')">
      <span class="sp-name">Auto（智能路由）</span>
    </button>
    <div v-for="s in sites" :key="s.id" class="sp-row">
      <button
        class="sp-item"
        :class="{ active: webchat.currentSite === s.id, custom: s.isCustom }"
        @click="pickSite(s.id)"
      >
        <span class="sp-name">{{ s.name }}</span>
        <span v-if="webchat.defaultSite === s.id" class="sp-def">默认</span>
        <span v-if="s.isCustom" class="sp-tag">自定义</span>
      </button>
      <button
        class="sp-star"
        :class="{ on: webchat.defaultSite === s.id }"
        :title="webchat.defaultSite === s.id ? `已是默认网页 AI：${s.name}` : `设为默认网页 AI：${s.name}`"
        @click.stop="setDefault(s)"
      >
        {{ webchat.defaultSite === s.id ? "★" : "☆" }}
      </button>
      <button
        class="sp-del"
        :title="`删除站点：${s.name}`"
        :disabled="deleteBusy === s.id"
        @click.stop="doDelete(s)"
      >
        {{ deleteBusy === s.id ? "..." : "✕" }}
      </button>
    </div>

    <button v-if="webchat.hiddenSites.length" class="sp-item" @click="restoreSites">
      ♻️ 恢复已隐藏的内置站点（{{ webchat.hiddenSites.length }}）
    </button>

    <div class="sp-sep"></div>
    <div class="sp-head-sub">一键添加网页</div>
    <div class="sp-add">
      <input
        v-model="addSiteUrl"
        class="sp-input"
        type="text"
        placeholder="粘贴网址，如 chat.moonshot.cn"
        :disabled="addSiteBusy"
        @keydown.enter.prevent="addSite"
      />
      <button class="sp-add-btn" :disabled="addSiteBusy" @click="addSite">
        {{ addSiteBusy ? "添加中…" : "＋ 添加" }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.site-pop {
  position: absolute;
  bottom: calc(100% + 10px);
  right: 0;
  z-index: 80;
  width: 300px;
  max-height: 420px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 6px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
}
.sp-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 6px 6px;
}
.sp-title { flex: 1; font-size: var(--fs-13); font-weight: 600; color: var(--text-main); }
.sp-close {
  width: 22px; height: 22px; flex-shrink: 0;
  border: 1px solid var(--border-color); border-radius: 5px;
  background: transparent; color: var(--text-muted); cursor: pointer;
}
.sp-close:hover { color: var(--text-main); border-color: var(--accent); }
.sp-note {
  padding: 0 6px 8px;
  font-size: var(--fs-12);
  line-height: 1.5;
  color: var(--text-muted);
}
.sp-head-sub {
  padding: 4px 6px 6px;
  font-size: var(--fs-12);
  color: var(--text-muted);
}
.sp-row { display: flex; align-items: center; gap: 2px; }
.sp-item {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-main);
  font-size: var(--fs-13);
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
}
.sp-item:hover { background: var(--bg-panel); }
.sp-item.active { background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent); }
.sp-item.custom { background: color-mix(in srgb, var(--accent) 5%, transparent); }
.sp-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.sp-tag {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 8px;
  font-size: var(--fs-12);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
}
.sp-def {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 8px;
  font-size: var(--fs-12);
  background: color-mix(in srgb, var(--c-ok, #22c55e) 16%, transparent);
  color: var(--c-ok, #22c55e);
}
.sp-star {
  flex-shrink: 0;
  width: 24px; height: 24px;
  display: flex; align-items: center; justify-content: center;
  border: none; border-radius: 4px;
  background: transparent;
  color: #9a9a9a;
  font-size: 15px;
  cursor: pointer;
  transition: all 0.15s;
}
.sp-star:hover { background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent); }
.sp-star.on { color: var(--c-warn, #f59e0b); }
.sp-del {
  flex-shrink: 0;
  width: 22px; height: 22px;
  display: flex; align-items: center; justify-content: center;
  border: none; border-radius: 4px;
  background: transparent;
  color: #9a9a9a;
  font-size: 13px;
  cursor: pointer;
  transition: all 0.15s;
}
.sp-del:hover:not(:disabled) { background: rgba(255, 80, 80, 0.2); color: var(--c-alert); }
.sp-del:disabled { opacity: 0.4; cursor: not-allowed; }
.sp-sep { height: 1px; margin: 4px 2px; background: var(--border-color); }
.sp-add { display: flex; gap: 6px; padding: 2px 4px 4px; }
.sp-input {
  flex: 1; min-width: 0;
  padding: 6px 8px;
  border: 1px solid var(--border-color);
  border-radius: 5px;
  background: var(--bg-panel);
  color: var(--text-main);
  font-size: 12px;
  outline: none;
}
.sp-input:focus { border-color: var(--accent); }
.sp-input:disabled { opacity: 0.6; }
.sp-add-btn {
  flex-shrink: 0;
  padding: 6px 10px;
  border: 1px solid var(--border-color);
  border-radius: 5px;
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent);
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}
.sp-add-btn:hover:not(:disabled) { border-color: var(--accent); }
.sp-add-btn:disabled { opacity: 0.6; cursor: default; }
</style>
