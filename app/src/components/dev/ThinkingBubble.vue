<script setup lang="ts">
/**
 * 思考折叠条（深空指挥舱 · 时间脊柱上的「思考」节点）。
 *
 * 模型的 reasoning 默认折成一条：不看就不占地方，想看点一下展开。
 * 展开状态由父组件持有（DevTerminal 的 expandedReasons），这里只负责外观，
 * 这样「哪些思考被展开」在流式追加、行列表重排时不会丢。
 *
 * 外观口径（用户 2026-11-26 拍板）：不做底色板块包裹、不要金边。
 * 收起来就是「电灯 + 思考 + 字数」一行；点电灯展开后，思考内容亮蓝色极细边，
 * 文字也是思考蓝，和系统白 / 代码绿三者区分开。
 */
defineProps<{
  /** 是否展开 */
  open: boolean;
  /** 思考字数：折叠时显示在标题旁，让人知道里面有多少货 */
  chars?: number;
}>();
const emit = defineEmits<{ toggle: [] }>();
</script>

<template>
  <div class="think" :class="{ open }">
    <button
      type="button"
      class="think-head"
      :title="open ? '点击收起思考' : '点击展开思考'"
      :aria-expanded="open"
      @click="emit('toggle')"
    >
      <svg class="think-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M9 18h6M10 21h4" />
        <path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1.1 2.1h4.8c.1-.9.5-1.6 1.1-2.1A6 6 0 0 0 12 3z" />
      </svg>
      <span class="think-label">思考</span>
      <span v-if="!open && chars" class="think-len">{{ chars }} 字</span>
      <svg class="think-caret" :class="{ open }" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m9 6 6 6-6 6" />
      </svg>
    </button>
    <pre v-if="open" class="think-text"><slot /></pre>
  </div>
</template>

<style scoped>
/* 收起态：无边框、无底色，就是一行可点的文字，别把消息包成板块 */
.think {
  border: none;
  border-radius: 0;
  background: transparent;
}
.think-head {
  display: flex; align-items: center; gap: 8px; width: 100%;
  height: 30px; padding: 0;
  border: none; background: transparent; cursor: pointer; user-select: none;
  font-family: var(--font-mono); text-align: left;
}
/* 电灯图标与「思考」标题：思考蓝（与系统白、代码绿三分） */
.think-ico { flex-shrink: 0; color: #79c0ff; }
.think-label { font-size: 12px; color: #79c0ff; }
.think-head:hover .think-label { filter: brightness(1.15); }
.think-len { font-size: 12px; color: var(--t3); font-variant-numeric: tabular-nums; }
.think-caret { margin-left: auto; color: #79c0ff; transition: transform var(--dur) ease; }
.think-caret.open { transform: rotate(90deg); }
/* 展开的思考内容：亮蓝色极细边 + 思考蓝文字，不加底色 */
.think-text {
  margin: 0; padding: 4px 0 8px 10px;
  border-left: 1px solid rgba(121, 192, 255, 0.45);
  font-family: var(--font-mono); font-size: 13px; line-height: 1.65;
  color: #79c0ff; white-space: pre-wrap; word-break: break-word;
}
</style>
