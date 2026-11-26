<script setup lang="ts">
// ＋ 添加快捷指令：把一句常用指令绑成「更多」菜单里的一键发送项。
// 弹窗打开时隐藏原生子 Webview（它是 HWND，永远盖在 HTML 之上，不隐藏会挡住弹窗）。
import { nextTick, ref, watch } from "vue";
import { MACRO_LABEL_MIN, useMacrosStore } from "../../stores/macros";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "close"): void }>();

const macros = useMacrosStore();
const toast = useToastStore();
const webchat = useWebchatStore();

const label = ref("");
const prompt = ref("");
const err = ref("");
const labelEl = ref<HTMLInputElement | null>(null);

watch(
  () => props.open,
  async (on) => {
    // 原生 Webview 图层永远在 HTML 之上：弹窗期间必须隐藏，否则右栏会盖住弹窗
    webchat.setOverlay(on);
    if (!on) return;
    label.value = "";
    prompt.value = "";
    err.value = "";
    await nextTick();
    labelEl.value?.focus();
  },
);

function save() {
  const msg = macros.add(label.value, prompt.value);
  if (msg) {
    err.value = msg;
    return;
  }
  toast.push("✅ 快捷指令已添加，在控制坞「更多」菜单里点击即可直接发送");
  emit("close");
}

function close() {
  emit("close");
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="mask" @click.self="close">
      <div class="modal">
        <div class="head">
          <h3>＋ 添加快捷指令</h3>
          <button class="x" title="关闭" @click="close">✕</button>
        </div>
        <p class="hint">把常用指令绑成快捷项，点一下就把整段 Prompt 直接发送给网页 AI。</p>

        <label class="field">
          <span>按钮名称（至少 {{ MACRO_LABEL_MIN }} 个字）</span>
          <input
            ref="labelEl"
            v-model="label"
            class="input"
            maxlength="20"
            placeholder="例如：写个贪吃蛇"
            spellcheck="false"
            @keydown.enter.prevent="save"
          />
        </label>

        <label class="field">
          <span>预设 Prompt</span>
          <textarea
            v-model="prompt"
            class="input area"
            rows="5"
            placeholder="例如：用 Win32 窗口写一个贪吃蛇游戏，方向键控制……"
            spellcheck="false"
            @keydown.ctrl.enter.prevent="save"
          />
        </label>

        <p v-if="err" class="err">{{ err }}</p>

        <div class="actions">
          <button class="btn" @click="close">取消</button>
          <button class="btn primary" @click="save">保存快捷指令</button>
        </div>

        <div v-if="macros.items.length" class="existing">
          <h4>已添加的快捷指令（{{ macros.items.length }}）</h4>
          <div v-for="m in macros.items" :key="m.id" class="item">
            <span class="item-label">{{ m.label }}</span>
            <span class="item-prompt" :title="m.prompt">{{ m.prompt }}</span>
            <button class="del" title="删除" @click="macros.remove(m.id)">✕</button>
          </div>
        </div>

        <p class="foot">指令保存在本地（localStorage），不上传服务器。快捷键提示：Ctrl + Enter 保存。</p>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.mask {
  position: fixed; inset: 0; z-index: 1000;
  display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.45);
}
.modal {
  width: min(520px, calc(92vw / var(--ui-scale, 1))); max-height: calc(84vh / var(--ui-scale, 1)); overflow: auto;
  background: var(--bg-base); border: 1px solid var(--border-color);
  border-radius: 12px; padding: 16px 18px 14px;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.32);
  animation: wte-pop-in 0.2s ease;
}
.head { display: flex; align-items: center; justify-content: space-between; }
.head h3 { margin: 0; font-size: 15px; font-weight: 700; color: var(--text-main); }
.x {
  width: 26px; height: 26px; border: none; border-radius: 6px; cursor: pointer;
  background: transparent; color: var(--text-muted); font-size: 13px;
}
.x:hover { background: var(--bg-elevated); color: var(--text-main); }
.hint { margin: 6px 0 14px; font-size: 12px; color: var(--text-muted); line-height: 1.6; }

.field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
.field > span { font-size: 12px; color: var(--text-muted); }
.input {
  width: 100%; box-sizing: border-box; padding: 8px 10px;
  background: var(--bg-panel); border: 1px solid var(--border-color);
  border-radius: 8px; color: var(--text-main); font-size: 13px; outline: none;
  font-family: inherit;
}
.input:focus { border-color: var(--accent); }
.area { resize: vertical; min-height: 96px; line-height: 1.6; font-family: Consolas, monospace; }
.err { margin: 0 0 10px; font-size: 12px; color: #e5534b; }

.actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 4px; }
.btn {
  padding: 7px 16px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-panel);
  color: var(--text-main); font-size: 13px;
}
.btn:hover { border-color: var(--accent); color: var(--accent); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn.primary:hover { color: #fff; opacity: 0.88; }

.existing { margin-top: 16px; border-top: 1px solid var(--border-color); padding-top: 12px; }
.existing h4 { margin: 0 0 8px; font-size: 12px; font-weight: 650; color: var(--text-muted); }
.item {
  display: flex; align-items: center; gap: 8px; padding: 6px 8px; margin-bottom: 4px;
  border-radius: 6px; background: var(--bg-panel);
}
.item-label { font-size: var(--fs-13); font-weight: 650; color: var(--text-main); flex-shrink: 0; }
.item-prompt {
  flex: 1; min-width: 0; font-size: var(--fs-12); color: var(--text-muted);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.del {
  width: 22px; height: 22px; flex-shrink: 0; border: none; border-radius: 5px;
  background: transparent; color: var(--text-muted); cursor: pointer; font-size: var(--fs-12);
}
.del:hover { background: #e5534b; color: #fff; }

.foot { margin: 14px 0 0; font-size: var(--fs-12); color: var(--text-muted); line-height: 1.6; }
</style>
