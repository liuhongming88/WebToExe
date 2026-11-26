<!-- 全局键鼠动作审批弹窗（V8.0 安全底线）：
     主脑要调 click_at / type_text / key_press / mouse_scroll（键鼠）或
     desktop_click_ref / desktop_type_ref（V8.3 UIA 按 ref 操作）时，Rust 后端挂起并发
     security://approval 事件；本组件弹窗，用户点【允许】才回传一次性 Token，
     底层才真正执行动作。拒绝 / 超时一律不执行——绝不裸放键鼠动作机。 -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useWebchatStore } from "../../stores/webchat";
import { api, errMsg } from "../../api/invoke";

interface SecurityRequest {
  /** 后端 emit 的 payload 为 serde_json 原样（snake_case，不自动转 camelCase） */
  op_id: string;
  kind: string;
  desc: string;
  token: string;
}

const webchat = useWebchatStore();
/** 待审批队列（FIFO）：一次只显示队首；后端 MAX_PENDING=64，超限拒绝新请求 */
const queue = ref<SecurityRequest[]>([]);
const current = computed(() => queue.value[0] ?? null);
const busy = ref(false);

/** 动作类别 → 中文名（L7：删除 / 进程 / 注册表等后台高危操作同样走本弹窗） */
const KIND_LABEL: Record<string, string> = {
  click_at: "鼠标点击",
  type_text: "文本输入",
  key_press: "按下按键",
  mouse_scroll: "鼠标滚动",
  drag: "鼠标拖拽（自动过滑块验证）",
  desktop_click_ref: "点击窗口元素",
  desktop_type_ref: "向窗口输入文本",
  delete_entry: "删除文件/目录（高危）",
  os_delete_entry: "删除文件/目录（高危）",
  ps_kill: "终止进程（高危）",
  reg_write: "写入注册表（高危）",
  clipboard_write: "写入剪贴板",
  clipboard: "写入剪贴板",
  foreground_window: "前置窗口",
};
const kindLabel = computed(() =>
  current.value ? (KIND_LABEL[current.value.kind] ?? current.value.kind) : "",
);
/** 删除类：额外强调不可撤销 */
const isDelete = computed(() => current.value?.kind.includes("delete") ?? false);

let unlisten: UnlistenFn | null = null;

onMounted(async () => {
  unlisten = await listen<SecurityRequest>("security://approval", (event) => {
    const p = event?.payload;
    if (!p?.op_id) return;
    queue.value.push({
      op_id: p.op_id,
      kind: p.kind ?? "",
      desc: p.desc ?? "",
      token: p.token ?? "",
    });
  });
});
onBeforeUnmount(() => {
  unlisten?.();
  unlisten = null;
});

// 弹窗打开期间临时隐藏原生网页（它是 HWND，永远盖住 HTML 弹窗）
watch(
  current,
  (c) => {
    void webchat.setOverlay(!!c);
  },
  { immediate: true },
);

/** 用户点击【允许 / 拒绝】：回传一次性 Token，底层据此执行 / 不执行 */
async function resolve(approve: boolean) {
  const c = current.value;
  if (!c || busy.value) return;
  busy.value = true;
  try {
    await api.securityResolve(c.op_id, approve, c.token);
  } catch (e) {
    // 令牌已失效 / 请求已超时 / 通道已关：仍出队，避免卡住后续请求
    console.warn("security_resolve failed:", errMsg(e));
  } finally {
    busy.value = false;
    queue.value.shift();
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="current" class="sg-mask" @keydown.esc="resolve(false)">
      <div class="sg-card" role="alertdialog" aria-modal="true" aria-label="高危操作安全确认">
        <div class="sg-head">
          <span class="sg-icon" aria-hidden="true">!</span>
          <div class="sg-titles">
            <div class="sg-title">安全确认 · {{ kindLabel }}</div>
            <div class="sg-sub">主脑正在请求执行高危操作，需要你亲自确认</div>
          </div>
        </div>

        <div class="sg-body">
          <div class="sg-desc">
            <span class="sg-desc-label">即将执行</span>
            <span class="sg-desc-text">{{ current.desc }}</span>
          </div>
          <div class="sg-tip">
            · 只有点击【允许】才会真正执行；【拒绝】或超时都会取消操作。<br />
            · 确认令牌为一次性：用完即失效，无法被主脑重放。<br />
            <template v-if="isDelete">· 删除不可撤销，请务必核对路径无误后再允许。<br /></template>
            · 提示：如非你本意，请立即【拒绝】并检查主脑指令来源。
          </div>
        </div>

        <div class="sg-foot">
          <button class="sg-btn deny" :disabled="busy" @click="resolve(false)">拒绝</button>
          <button class="sg-btn allow" :disabled="busy" @click="resolve(true)">
            {{ busy ? "处理中…" : "允许执行" }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.sg-mask {
  position: fixed; inset: 0; z-index: 3300;
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
  background: rgba(4, 6, 10, 0.62);
  backdrop-filter: blur(3px);
  animation: sgFade 0.16s ease;
}
@keyframes sgFade { from { opacity: 0; } to { opacity: 1; } }
.sg-card {
  width: min(500px, calc(94vw / var(--ui-scale, 1)));
  max-height: calc(86vh / var(--ui-scale, 1)); overflow: auto;
  padding: 18px 20px 14px;
  border-radius: 14px;
  border: 1px solid color-mix(in srgb, var(--accent) 55%, transparent);
  border-left: 4px solid var(--accent);
  background: #14161c;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.6);
  animation: sgPop 0.2s cubic-bezier(0.22, 1, 0.36, 1);
}
@keyframes sgPop { from { transform: scale(0.94) translateY(6px); opacity: 0; } to { transform: none; opacity: 1; } }
:global(:root[data-theme="light"]) .sg-card { background: #fff; box-shadow: 0 20px 50px rgba(16, 24, 40, 0.24); }

.sg-head { display: flex; align-items: flex-start; gap: 10px; }
.sg-icon {
  flex-shrink: 0; width: 22px; height: 22px; border-radius: 50%;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 14px; font-weight: 800; line-height: 1;
  color: #fff; background: #ff4d4f;
}
.sg-titles { min-width: 0; }
.sg-title { font-size: 15px; font-weight: 700; color: var(--text-main); }
.sg-sub { margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--text-muted); }

.sg-body { margin-top: 12px; }
.sg-desc {
  display: flex; flex-direction: column; gap: 4px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--accent) 28%, transparent);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
}
.sg-desc-label { font-size: var(--fs-12); font-weight: 700; color: var(--accent); letter-spacing: 0.4px; }
.sg-desc-text { font-size: 13px; line-height: 1.6; color: var(--text-main); word-break: break-word; }

.sg-tip {
  margin-top: 10px; padding: 0 2px;
  font-size: var(--fs-12); line-height: 1.7; color: var(--text-muted); opacity: 0.9;
}

.sg-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.sg-btn {
  padding: 7px 18px; border-radius: 8px;
  font-size: var(--fs-13); font-weight: 600; cursor: pointer;
  border: 1px solid var(--border-color); background: transparent; color: var(--text-main);
  transition: background 0.15s, border-color 0.15s, opacity 0.15s;
}
.sg-btn.deny:hover { border-color: #ff4d4f; background: rgba(255, 77, 79, 0.1); }
.sg-btn.allow {
  border-color: color-mix(in srgb, var(--accent) 65%, transparent);
  background: color-mix(in srgb, var(--accent) 20%, transparent);
  color: #cfe0ff;
}
.sg-btn.allow:hover:not(:disabled) { filter: brightness(1.15); }
.sg-btn:disabled { opacity: 0.45; cursor: not-allowed; }
</style>
