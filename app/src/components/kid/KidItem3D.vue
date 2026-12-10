<script setup lang="ts">
// 🧩 儿童物品 3D 构建图：内置常见物品的 Three.js 几何拼装 + 爆炸展开动画。
// 只依赖 three，无 Vue/Tauri 副作用；未命中专属模型的物品走通用兜底（核心+外壳+零件），
// 保证「拆解」始终拆成 3D 组件，不会只剩 2D 图解或纯文字。
import { onBeforeUnmount, onMounted, ref } from "vue";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

const props = defineProps<{ itemName: string }>();
const mount = ref<HTMLElement | null>(null);

/** 一个可爆炸的零件：网格 + 组装位置 + 爆炸方向（单位向量，向外） */
interface Part {
  mesh: THREE.Mesh;
  base: THREE.Vector3;
  dir: THREE.Vector3;
}

let renderer: THREE.WebGLRenderer | null = null;
let scene: THREE.Scene | null = null;
let camera: THREE.PerspectiveCamera | null = null;
let controls: OrbitControls | null = null;
let raf = 0;
let parts: Part[] = [];
const tmp = new THREE.Vector3();

function addPart(
  group: THREE.Group,
  geo: THREE.BufferGeometry,
  color: number,
  pos: [number, number, number],
  dir: [number, number, number],
  rx = 0,
): void {
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.5, metalness: 0.1 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(...pos);
  if (rx) mesh.rotation.x = rx;
  mesh.castShadow = true;
  group.add(mesh);
  parts.push({ mesh, base: new THREE.Vector3(...pos), dir: new THREE.Vector3(...dir).normalize() });
}

/** 闹钟：钟身 + 钟面 + 时针/分针 + 双铃铛 + 双腿 */
function buildClock(): THREE.Group {
  const g = new THREE.Group();
  addPart(g, new THREE.CylinderGeometry(1.2, 1.2, 0.45, 32), 0xff8c42, [0, 0, 0], [0, 0, 1]);
  addPart(g, new THREE.CylinderGeometry(1.05, 1.05, 0.06, 32), 0xffffff, [0, 0, 0.24], [0, 0, 2]);
  addPart(g, new THREE.BoxGeometry(0.1, 0.6, 0.1), 0x333333, [0, 0.18, 0.3], [0, 1, 0]);
  addPart(g, new THREE.BoxGeometry(0.65, 0.09, 0.08), 0x333333, [0.22, 0, 0.32], [1, 0, 0]);
  addPart(g, new THREE.SphereGeometry(0.28, 20, 20), 0xffd54f, [-0.7, 0.55, 0], [-1, 0.6, 0.2]);
  addPart(g, new THREE.SphereGeometry(0.28, 20, 20), 0xffd54f, [0.7, 0.55, 0], [1, 0.6, 0.2]);
  addPart(g, new THREE.BoxGeometry(0.18, 0.4, 0.18), 0x8d6e63, [-0.5, -0.55, 0], [-0.6, -1, 0]);
  addPart(g, new THREE.BoxGeometry(0.18, 0.4, 0.18), 0x8d6e63, [0.5, -0.55, 0], [0.6, -1, 0]);
  return g;
}

/** 玩具车：车身 + 驾驶室 + 车窗 + 四轮 */
function buildCar(): THREE.Group {
  const g = new THREE.Group();
  addPart(g, new THREE.BoxGeometry(2.4, 0.5, 1.1), 0xe53935, [0, 0.2, 0], [0, 0, 1]);
  addPart(g, new THREE.BoxGeometry(1.1, 0.5, 0.95), 0xe53935, [-0.15, 0.7, 0], [0, 0.8, 0]);
  addPart(g, new THREE.BoxGeometry(0.8, 0.32, 0.86), 0xb3e5fc, [-0.15, 0.82, 0], [0, 1, 0]);
  const wheelGeo = new THREE.CylinderGeometry(0.34, 0.34, 0.28, 24);
  addPart(g, wheelGeo, 0x263238, [-0.8, 0.02, 0.55], [-1, 0, 0.4], Math.PI / 2);
  addPart(g, wheelGeo, 0x263238, [0.85, 0.02, 0.55], [1, 0, 0.4], Math.PI / 2);
  addPart(g, wheelGeo, 0x263238, [-0.8, 0.02, -0.55], [-1, 0, -0.4], Math.PI / 2);
  addPart(g, wheelGeo, 0x263238, [0.85, 0.02, -0.55], [1, 0, -0.4], Math.PI / 2);
  return g;
}

/** 机器人：头 + 眼睛 + 身 + 双臂 + 双腿 */
function buildRobot(): THREE.Group {
  const g = new THREE.Group();
  addPart(g, new THREE.BoxGeometry(0.85, 0.85, 0.85), 0xb0bec5, [0, 1.5, 0], [0, 1.2, 0]);
  addPart(g, new THREE.SphereGeometry(0.13, 16, 16), 0x1e88e5, [-0.22, 1.55, 0.43], [-1, 0.4, 1]);
  addPart(g, new THREE.SphereGeometry(0.13, 16, 16), 0x1e88e5, [0.22, 1.55, 0.43], [1, 0.4, 1]);
  addPart(g, new THREE.BoxGeometry(1.15, 1.35, 0.7), 0x1e88e5, [0, 0.4, 0], [0, 0, 1]);
  addPart(g, new THREE.BoxGeometry(0.3, 1.1, 0.3), 0xb0bec5, [-0.75, 0.5, 0], [-1, 0, 0]);
  addPart(g, new THREE.BoxGeometry(0.3, 1.1, 0.3), 0xb0bec5, [0.75, 0.5, 0], [1, 0, 0]);
  addPart(g, new THREE.BoxGeometry(0.35, 0.9, 0.35), 0x455a64, [-0.32, -0.75, 0], [-0.4, -1, 0]);
  addPart(g, new THREE.BoxGeometry(0.35, 0.9, 0.35), 0x455a64, [0.32, -0.75, 0], [0.4, -1, 0]);
  return g;
}

/** 通用兜底：任意物品都拆成「核心 + 外壳 + 若干零件」的 3D 爆炸组件。
 *  按名称哈希做确定性微变化（零件数/朝向/配色），同一物品每次一致，不同物品有区分。 */
function buildGeneric(name: string): THREE.Group {
  const g = new THREE.Group();
  let seed = 0;
  for (let i = 0; i < name.length; i++) seed = (seed * 31 + name.charCodeAt(i)) >>> 0;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  // ① 核心主体（不爆炸，留在中心）
  const core = new THREE.Mesh(
    new THREE.IcosahedronGeometry(0.9, 1),
    new THREE.MeshStandardMaterial({ color: 0xff8c42, roughness: 0.45, metalness: 0.15 }),
  );
  core.castShadow = true;
  g.add(core);
  parts.push({ mesh: core, base: new THREE.Vector3(0, 0, 0), dir: new THREE.Vector3(0, 0, 0) });

  // ② 半透明外壳（模拟「外壳半透明，能看见里面零件」）
  const shell = new THREE.Mesh(
    new THREE.SphereGeometry(1.5, 24, 24),
    new THREE.MeshStandardMaterial({
      color: 0xfff0f3,
      transparent: true,
      opacity: 0.22,
      roughness: 0.1,
      metalness: 0.05,
    }),
  );
  g.add(shell);

  // ③ 若干零件从核心向外散开（可爆炸）
  const palette = [0xe53935, 0x1e88e5, 0x43a047, 0xfdd835, 0x8e24aa, 0xfb8c00];
  const count = 4 + Math.floor(rnd() * 4); // 4..7
  for (let i = 0; i < count; i++) {
    const theta = rnd() * Math.PI * 2;
    const phi = Math.acos(2 * rnd() - 1);
    const pos: [number, number, number] = [
      1.2 * Math.sin(phi) * Math.cos(theta),
      1.2 * Math.sin(phi) * Math.sin(theta),
      1.2 * Math.cos(phi),
    ];
    const dir: [number, number, number] = [pos[0], pos[1], pos[2]];
    const size = 0.16 + rnd() * 0.22;
    const geo =
      i % 3 === 0
        ? new THREE.BoxGeometry(size, size * 1.4, size * 0.8)
        : i % 3 === 1
          ? new THREE.SphereGeometry(size * 0.7, 12, 12)
          : new THREE.CylinderGeometry(size * 0.5, size * 0.5, size * 1.3, 12);
    addPart(g, geo, palette[i % palette.length], pos, dir);
  }
  return g;
}

/** 物品名 → 拼装函数：先查高频儿童物品的专属拼装，未命中用通用兜底（不再返回 null）。 */
function buildGroup(name: string): THREE.Group {
  const n = name.replace(/\s/g, "");
  if (/闹钟|钟|表/.test(n)) return buildClock();
  if (/车|汽车|小车|玩具车|卡车/.test(n)) return buildCar();
  if (/机器人|机人|机甲|机器/.test(n)) return buildRobot();
  return buildGeneric(n || "物品");
}

onMounted(() => {
  const el = mount.value;
  if (!el) return;
  const group = buildGroup(props.itemName);
  if (!group) return; // 未匹配：不渲染，父组件回退 SVG

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0xfdf2f4);

  const w = el.clientWidth || 320;
  const h = el.clientHeight || 240;
  camera = new THREE.PerspectiveCamera(45, w / h, 0.1, 100);
  camera.position.set(3.2, 2.4, 5.5);

  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  renderer.setSize(w, h);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  el.appendChild(renderer.domElement);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.target.set(0, 0.2, 0);
  controls.minDistance = 3;
  controls.maxDistance = 12;

  const hemi = new THREE.HemisphereLight(0xffffff, 0xffe0ec, 1.1);
  scene.add(hemi);
  const key = new THREE.DirectionalLight(0xffffff, 1.6);
  key.position.set(4, 6, 5);
  key.castShadow = true;
  scene.add(key);
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(30, 30),
    new THREE.MeshStandardMaterial({ color: 0xfff0f3 }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -1.6;
  ground.receiveShadow = true;
  scene.add(ground);

  group.position.set(0, 0, 0);
  scene.add(group);

  // 爆炸展开动画：组装态（base）→ 散开态（base + dir * 0.9），循环往复
  const t0 = performance.now();
  const cycle = 5200;
  function tick(now: number): void {
    raf = requestAnimationFrame(tick);
    const t = ((now - t0) % cycle) / cycle; // 0..1
    // 前 45% 展开，45%~55% 停留，后 45% 收拢
    const k = t < 0.45 ? t / 0.45 : t > 0.55 ? 1 - (t - 0.55) / 0.45 : 1;
    const ease = 1 - Math.pow(1 - k, 3); // easeOutCubic
    for (const p of parts) {
      tmp.copy(p.dir).multiplyScalar(0.9 * ease).add(p.base);
      p.mesh.position.copy(tmp);
    }
    controls?.update();
    renderer?.render(scene as THREE.Scene, camera as THREE.PerspectiveCamera);
  }
  raf = requestAnimationFrame(tick);
});

onBeforeUnmount(() => {
  cancelAnimationFrame(raf);
  controls?.dispose();
  controls = null;
  renderer?.dispose();
  renderer = null;
  scene = null;
  camera = null;
  parts = [];
});
</script>

<template>
  <div ref="mount" class="kid-item-3d" />
</template>

<style scoped>
.kid-item-3d {
  width: 100%;
  height: 100%;
  min-height: 220px;
  border-radius: 16px;
  overflow: hidden;
}
.kid-item-3d :deep(canvas) {
  display: block;
}
</style>
