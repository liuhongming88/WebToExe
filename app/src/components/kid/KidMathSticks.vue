<script setup lang="ts">
// 🧮 小棒讲解（儿童面板技能按钮）
//
// 场景：孩子答错进位加法 / 退位减法后，不弹「错误」，而是让小棒动起来：
// 满十捆成一捆（进位）、拆一捆变十根（退位），一步一步看到数字怎么变。
// 纯前端、无外部资源；步骤模型在 mathSticks.ts，可被单测覆盖。
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { buildStickPlan, STICK_PRESETS, type StickOp } from "./mathSticks";

const props = defineProps<{ visible: boolean }>();
const emit = defineEmits<{ close: [] }>();

const a = ref(8);
const b = ref(7);
const op = ref<StickOp>("add");
const stepIndex = ref(0);
/** 输入框草稿：避免孩子打字过程中被强制回写 */
const draftA = ref("8");
const draftB = ref("7");

const plan = computed(() => buildStickPlan(a.value, b.value, op.value));
const steps = computed(() => plan.value.steps);
const step = computed(() => steps.value[Math.min(stepIndex.value, steps.value.length - 1)]);
const last = computed(() => stepIndex.value >= steps.value.length - 1);

/** 单根小棒的颜色（彩色，孩子一眼能数清） */
const STICK_COLORS = ["#ff6b6b", "#ffa94d", "#ffd43b", "#69db7c", "#4dabf7", "#9775fa", "#f783ac"];
const stickColor = (i: number) => STICK_COLORS[i % STICK_COLORS.length];

/** 整捆：每捆固定 10 根，颜色统一用暖黄，和散根区分 */
const bundles = computed(() => Array.from({ length: step.value.tens }, (_, i) => i));
const singles = computed(() => Array.from({ length: step.value.ones }, (_, i) => i));

function applyPreset(p: (typeof STICK_PRESETS)[number]) {
  a.value = p.a;
  b.value = p.b;
  op.value = p.op;
  draftA.value = String(p.a);
  draftB.value = String(p.b);
  stepIndex.value = 0;
}

/** 自定义题目：只接受 0~99 的整数；减法自动保证被减数不小于减数 */
function applyCustom() {
  const na = Math.max(0, Math.min(99, Math.floor(Number(draftA.value) || 0)));
  const nb = Math.max(0, Math.min(99, Math.floor(Number(draftB.value) || 0)));
  const nextA = op.value === "sub" ? Math.max(na, nb) : na;
  const nextB = op.value === "sub" ? Math.min(na, nb) : nb;
  a.value = nextA;
  b.value = nextB;
  draftA.value = String(nextA);
  draftB.value = String(nextB);
  stepIndex.value = 0;
}

function switchOp(next: StickOp) {
  op.value = next;
  applyCustom();
}

function next() {
  if (!last.value) stepIndex.value += 1;
}
function prev() {
  if (stepIndex.value > 0) stepIndex.value -= 1;
}
function replay() {
  stepIndex.value = 0;
}

function onKey(e: KeyboardEvent) {
  if (!props.visible) return;
  if (e.key === "Escape") emit("close");
  if (e.key === "ArrowRight") next();
  if (e.key === "ArrowLeft") prev();
}

watch(
  () => props.visible,
  (v) => {
    if (v) {
      stepIndex.value = 0;
      draftA.value = String(a.value);
      draftB.value = String(b.value);
    }
  },
);

onMounted(() => window.addEventListener("keydown", onKey));
onBeforeUnmount(() => window.removeEventListener("keydown", onKey));
</script>

<template>
  <Teleport to="body">
    <div v-if="visible" class="sticks-mask" @click.self="emit('close')">
      <section class="sticks-card" role="dialog" aria-modal="true" aria-label="小棒讲解">
        <header class="sticks-head">
          <div class="sticks-title">🧮 小棒讲解</div>
          <button class="sticks-x" aria-label="关闭" @click="emit('close')">✕</button>
        </header>

        <p class="sticks-tip">看小棒怎么动：满十捆成一捆是<b>进位</b>，拆一捆变十根是<b>退位</b>。</p>

        <!-- 例题快捷键 -->
        <div class="sticks-presets">
          <button
            v-for="p in STICK_PRESETS"
            :key="p.label"
            class="sticks-chip"
            :class="{ on: p.a === plan.a && p.b === plan.b && p.op === plan.op }"
            @click="applyPreset(p)"
          >
            {{ p.label }}
          </button>
        </div>

        <!-- 自己出题 -->
        <div class="sticks-custom">
          <button class="op-btn" :class="{ on: op === 'add' }" @click="switchOp('add')">＋ 加法</button>
          <button class="op-btn" :class="{ on: op === 'sub' }" @click="switchOp('sub')">－ 减法</button>
          <input v-model="draftA" class="numbox" inputmode="numeric" maxlength="2" aria-label="第一个数" />
          <span class="op-sign">{{ op === "add" ? "+" : "−" }}</span>
          <input v-model="draftB" class="numbox" inputmode="numeric" maxlength="2" aria-label="第二个数" />
          <button class="sticks-go" @click="applyCustom">出题</button>
        </div>

        <!-- 讲解卡 -->
        <div class="sticks-stage">
          <div class="stage-title">{{ step.title }}</div>
          <p class="stage-desc">{{ step.desc }}</p>

          <div class="sticks-wrap" :class="`focus-${step.focus}`">
            <!-- 十位：一捆 10 根 -->
            <div class="tens-zone">
              <div class="zone-label">十位</div>
              <div class="tens-row">
                <div v-for="t in bundles" :key="`t${t}`" class="bundle" :title="'1 捆 = 10 根'">
                  <i v-for="n in 10" :key="n" class="bundle-stick"></i>
                  <span class="bundle-tie"></span>
                </div>
                <div v-if="!bundles.length" class="zone-empty">还没有整捆</div>
              </div>
            </div>

            <!-- 个位：散根 -->
            <div class="ones-zone">
              <div class="zone-label">个位</div>
              <div class="ones-row">
                <i
                  v-for="s in singles"
                  :key="`s${s}`"
                  class="single-stick"
                  :style="{ background: stickColor(s) }"
                ></i>
                <div v-if="!singles.length" class="zone-empty">单根都拿走啦</div>
              </div>
            </div>
          </div>

          <div class="sticks-eq">
            {{ plan.a }} {{ plan.op === "add" ? "+" : "−" }} {{ plan.b }} =
            <b v-if="last">{{ plan.answer }}</b>
            <span v-else class="eq-hidden">? </span>
            <span v-if="step.tens || step.ones" class="eq-count">
              （{{ step.tens }} 捆 + {{ step.ones }} 根）
            </span>
          </div>
        </div>

        <!-- 步骤控制 -->
        <div class="sticks-controls">
          <button class="ctl ghost" :disabled="stepIndex === 0" @click="prev">← 上一步</button>
          <div class="dots">
            <i v-for="(s, i) in steps" :key="i" :class="{ on: i === stepIndex }"></i>
          </div>
          <button v-if="!last" class="ctl primary" @click="next">下一步 →</button>
          <button v-else class="ctl primary" @click="replay">🔄 再讲一次</button>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.sticks-mask {
  position: fixed; inset: 0; z-index: 3600;
  display: flex; align-items: center; justify-content: center;
  padding: 16px;
  background: rgba(18, 12, 40, 0.55);
  backdrop-filter: blur(4px);
}
.sticks-card {
  width: min(720px, 96vw);
  max-height: 92vh; overflow: auto;
  padding: 16px 18px 18px;
  border-radius: 24px;
  border: 3px solid #ffd43b;
  background: linear-gradient(180deg, #fffdf5 0%, #fff6e6 100%);
  color: #3b2f1e;
  box-shadow: 0 18px 50px rgba(61, 39, 0, 0.35);
  font-family: "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
}
.sticks-head { display: flex; align-items: center; justify-content: space-between; }
.sticks-title { font-size: 19px; font-weight: 800; color: #e8590c; }
.sticks-x {
  border: none; background: transparent; font-size: 18px;
  color: #b08968; cursor: pointer; padding: 4px 8px; border-radius: 8px;
}
.sticks-x:hover { background: #ffe8cc; color: #e8590c; }
.sticks-tip { margin: 6px 0 10px; font-size: 13px; line-height: 1.6; color: #8a6d3b; }
.sticks-tip b { color: #e8590c; }

.sticks-presets { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
.sticks-chip {
  padding: 6px 12px; border-radius: 999px; cursor: pointer;
  border: 2px solid #ffd8a8; background: #fff;
  font-size: 13px; font-weight: 700; color: #a0522d;
}
.sticks-chip:hover { border-color: #ffa94d; }
.sticks-chip.on { background: #ffd43b; border-color: #f59f00; color: #6b3d00; }

.sticks-custom {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  padding: 8px 10px; margin-bottom: 12px;
  border-radius: 14px; background: #fff3bf;
}
.op-btn {
  padding: 5px 10px; border-radius: 999px; cursor: pointer;
  border: 2px solid #ffe066; background: #fff; font-size: 12.5px; font-weight: 700; color: #a0522d;
}
.op-btn.on { background: #ffa94d; border-color: #f76707; color: #fff; }
.numbox {
  width: 54px; padding: 5px 6px; text-align: center;
  border-radius: 10px; border: 2px solid #ffd8a8; background: #fff;
  font-size: 16px; font-weight: 800; color: #5f3a10; outline: none;
}
.numbox:focus { border-color: #ff922b; }
.op-sign { font-size: 17px; font-weight: 800; color: #e8590c; }
.sticks-go {
  margin-left: auto; padding: 6px 14px; border: none; border-radius: 999px;
  background: #69db7c; color: #10461c; font-weight: 800; font-size: 13px; cursor: pointer;
}
.sticks-go:hover { filter: brightness(1.05); }

.sticks-stage {
  border-radius: 18px; border: 2px dashed #ffc078;
  background: #fffdf8; padding: 12px 14px 10px;
}
.stage-title { font-size: 15.5px; font-weight: 800; color: #d9480f; }
.stage-desc { margin: 4px 0 10px; font-size: 13.5px; line-height: 1.65; color: #6b4f2a; }

.sticks-wrap { display: flex; flex-direction: column; gap: 10px; }
.tens-zone, .ones-zone {
  padding: 8px 10px; border-radius: 14px;
  background: rgba(255, 224, 130, 0.14);
  transition: box-shadow 0.25s ease, background 0.25s ease;
}
.zone-label { font-size: 12px; font-weight: 800; color: #b08968; margin-bottom: 6px; letter-spacing: 1px; }
.tens-row { display: flex; flex-wrap: wrap; gap: 8px; min-height: 52px; align-items: center; }
.bundle {
  position: relative; display: flex; align-items: flex-end; gap: 1px;
  padding: 5px 4px 7px; border-radius: 8px;
  background: rgba(255, 212, 59, 0.25);
  border: 1.5px solid #f59f00;
  transition: transform 0.35s ease;
}
.bundle-stick {
  display: block; width: 3px; height: 38px; border-radius: 2px;
  background: linear-gradient(180deg, #ffd43b, #f59f00);
}
.bundle-tie {
  position: absolute; left: 3px; right: 3px; top: 16px; height: 4px;
  border-radius: 2px; background: #e8590c; opacity: 0.85;
}
.ones-row { display: flex; flex-wrap: wrap; gap: 5px; min-height: 52px; align-items: flex-end; }
.single-stick {
  display: block; width: 7px; height: 46px; border-radius: 4px;
  box-shadow: inset 0 -4px 0 rgba(0, 0, 0, 0.08);
  animation: stick-pop 0.28s ease both;
}
@keyframes stick-pop {
  from { transform: translateY(-8px) scale(0.6); opacity: 0; }
  to { transform: translateY(0) scale(1); opacity: 1; }
}
.zone-empty { font-size: 12px; color: #c8a97a; }
/* 聚焦：当前这一步该看哪儿，就轻轻亮一下 */
.focus-ones .ones-zone { background: rgba(77, 171, 247, 0.12); box-shadow: 0 0 0 2px rgba(77, 171, 247, 0.35); }
.focus-bundle .tens-zone { background: rgba(255, 146, 43, 0.14); box-shadow: 0 0 0 2px rgba(255, 146, 43, 0.4); }
.focus-bundle .bundle:last-child { animation: bundle-pulse 0.8s ease; }
.focus-tens .tens-zone { background: rgba(105, 219, 124, 0.14); box-shadow: 0 0 0 2px rgba(105, 219, 124, 0.4); }
.focus-result .tens-zone,
.focus-result .ones-zone { box-shadow: 0 0 0 2px rgba(255, 212, 59, 0.55); }
@keyframes bundle-pulse {
  0% { transform: scale(0.7); }
  60% { transform: scale(1.12); }
  100% { transform: scale(1); }
}

.sticks-eq {
  margin-top: 10px; text-align: center;
  font-size: 20px; font-weight: 800; color: #5f3a10;
}
.sticks-eq b { color: #2b8a3e; font-size: 24px; }
.eq-count { font-size: 12px; color: #a0522d; font-weight: 700; margin-left: 6px; }
.eq-hidden { color: #f59f00; }

.sticks-controls { display: flex; align-items: center; gap: 10px; margin-top: 12px; }
.ctl {
  padding: 9px 16px; border-radius: 999px; font-size: 13.5px; font-weight: 800; cursor: pointer;
  border: 2px solid transparent;
}
.ctl.ghost { background: #fff; border-color: #ffd8a8; color: #a0522d; }
.ctl.ghost:disabled { opacity: 0.45; cursor: not-allowed; }
.ctl.primary { background: #ff922b; color: #fff; border-color: #f76707; }
.ctl.primary:hover { filter: brightness(1.06); }
.dots { flex: 1; display: flex; justify-content: center; gap: 6px; }
.dots i {
  width: 7px; height: 7px; border-radius: 50%; background: #ffe0b2; transition: all 0.2s ease;
}
.dots i.on { width: 18px; border-radius: 999px; background: #ff922b; }

@media (max-width: 520px) {
  .sticks-card { padding: 12px; border-radius: 18px; }
  .single-stick { width: 6px; height: 38px; }
  .bundle-stick { height: 30px; }
}
</style>
