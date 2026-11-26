<script setup lang="ts">
import { onBeforeUnmount, onMounted, watch } from "vue";
import { useWebchatStore } from "../../stores/webchat";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{
  (e: "close"): void;
  (e: "select", siteId: string): void;
}>();

const webchat = useWebchatStore();

// 弹窗开合：隐藏/恢复右侧原生 Webview，确保弹窗盖在网页之上
watch(
  () => props.open,
  (v) => {
    void webchat.setOverlay(v);
  },
);

function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape") emit("close");
}

onMounted(() => {
  document.addEventListener("keydown", onKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener("keydown", onKeydown);
});

async function retry() {
  webchat.sitesLoaded = false;
  webchat.error = "";
  await webchat.ensureSites();
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="mask" @click.self="emit('close')">
      <div class="modal" role="dialog" aria-modal="true" aria-label="切换模型">
        <div class="head">
          <div>
            <h2>切换模型</h2>
            <p class="sub">选一个网页作为当前生成 / 审查站点，右侧窗口会自动加载对应网址</p>
          </div>
          <button class="close" title="关闭（Esc）" @click="emit('close')">×</button>
        </div>

        <div v-if="webchat.sites.length" class="grid">
          <button
            v-for="site in webchat.sites"
            :key="site.id"
            class="card"
            :class="{ active: site.id === webchat.currentSite }"
            @click="emit('select', site.id)"
          >
            <div class="card-top">
              <span class="name">{{ site.name }}</span>
              <span class="cat">{{ site.category }}</span>
            </div>
            <span v-if="site.voicePreferred" class="voice-tag">🎙️ 语音首选</span>
            <div class="strengths">
              <span v-for="s in site.strengths" :key="s" class="strength">{{ s }}</span>
            </div>
            <p class="desc">{{ site.description }}</p>
            <span class="host">{{ site.hosts[0] }}</span>
            <span v-if="site.id === webchat.currentSite" class="current">当前</span>
          </button>
        </div>

        <div v-else class="state">
          <p v-if="webchat.error" class="err">{{ webchat.error }}</p>
          <p v-else class="muted">正在加载站点清单…</p>
          <button v-if="webchat.error" class="retry" @click="retry">重新加载</button>
        </div>

        <p class="foot">站点网址与 DOM 选择器由 <code>adapters.json</code> 统一维护，网页改版时只需更新选择器。</p>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.mask {
  position: fixed;
  inset: 0;
  z-index: 999;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.55);
  backdrop-filter: blur(2px);
}
.modal {
  width: 820px;
  max-width: calc(calc(100vw / var(--ui-scale, 1)) - 48px);
  max-height: calc(calc(100vh / var(--ui-scale, 1)) - 80px);
  overflow: auto;
  padding: 20px;
  border-radius: 10px;
  border: 1px solid #35373c;
  background: #17181b;
  color: #e8e8e6;
  box-shadow: 0 18px 60px rgba(0, 0, 0, 0.55);
}
.head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.head h2 { margin: 0; font-size: 17px; font-weight: 650; letter-spacing: 0.3px; }
.sub { margin: 6px 0 0; font-size: 12px; color: #9b9b9b; }
.close {
  width: 28px; height: 28px; border-radius: 6px; cursor: pointer;
  border: 1px solid #35373c; background: transparent; color: #9b9b9b;
  font-size: 18px; line-height: 1;
}
.close:hover { color: #fff; border-color: var(--accent); }

.grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin-top: 18px;
}
@media (max-width: 720px) {
  .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 480px) {
  .grid { grid-template-columns: 1fr; }
}
.card {
  position: relative;
  display: block;
  padding: 14px;
  text-align: left;
  border-radius: 8px;
  border: 1px solid #2e3036;
  background: #212327;
  color: #e8e8e6;
  cursor: pointer;
  /* 站点卡片是「按钮」，内部是多行说明：覆盖全局 white-space: nowrap，保持正常换行 */
  white-space: normal;
  transition: border-color 0.15s, background 0.15s, transform 0.15s;
}
.card:hover { border-color: var(--accent); background: #262a31; transform: translateY(-1px); }
.card.active { border-color: var(--accent); background: #23283a; }
.card-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.name { font-size: 14px; font-weight: 650; }
.cat {
  flex-shrink: 0;
  font-size: var(--fs-12);
  padding: 2px 8px;
  border-radius: 10px;
  color: #aebaff;
  background: color-mix(in srgb, var(--accent) 16%, transparent);
}
.desc { margin: 9px 0 8px; font-size: 12px; line-height: 1.6; color: #b4b4b4; min-height: 38px; }
.voice-tag {
  display: inline-block;
  margin-top: 8px;
  padding: 1px 8px;
  border-radius: 8px;
  font-size: var(--fs-12);
  color: #ffd479;
  background: rgba(255, 193, 79, 0.16);
  border: 1px solid rgba(255, 193, 79, 0.35);
}
.strengths { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 8px; }
.strength {
  font-size: var(--fs-12);
  padding: 1px 6px;
  border-radius: 6px;
  color: #a6c8ff;
  background: rgba(90, 145, 255, 0.12);
}
.host { font-size: var(--fs-12); color: #7f7f7f; font-family: Consolas, monospace; }
.current {
  position: absolute;
  right: 10px;
  bottom: 10px;
  font-size: var(--fs-12);
  padding: 1px 7px;
  border-radius: 8px;
  color: #9adfa5;
  background: rgba(76, 175, 80, 0.16);
}
.state { padding: 28px 0 12px; text-align: center; font-size: 12px; }
.state .err { color: #ff7b72; }
.state .muted { color: #9b9b9b; }
.retry {
  margin-top: 10px; padding: 6px 12px; border-radius: 4px; cursor: pointer;
  border: 1px solid #35373c; background: #212327; color: #e8e8e6; font-size: 12px;
}
.retry:hover { border-color: var(--accent); }
.foot { margin: 16px 0 0; font-size: var(--fs-12); line-height: 1.6; color: #757575; }
.foot code { color: #aebaff; font-family: Consolas, monospace; }
</style>
