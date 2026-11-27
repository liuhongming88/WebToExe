// 3D 助手渲染引擎（WebToExeLhm）
//
// 双形态一体的助手形象：
//   helper（助手形态）—— KayKit Knight，待机 / 思考 / 应答
//   mech  （重活形态）—— KayKit Mage，执行编译、批量重构、长任务
// 两者共用 KayKit Rig_Medium 骨架（41 骨骼 / 同名动画），过场切换不会骨架错位。
//
// 形态切换采用「过场遮蔽」：能量罩在两帧之内膨胀到全屏不透明，
// 在峰值帧完成模型显隐交换与动画切换，随后淡出。用户看不到硬跳帧。
//
// 本文件只依赖 three，不含任何 Vue / Tauri 逻辑，可被预览页直接复用。
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";
import { pickClipName } from "./clipMatch";

/** 四态语义（与 taskStore.status 对齐，外加 success） */
export type AssistantPhase = "idle" | "thinking" | "working" | "error" | "success";

/** 两种形体 */
export type AssistantForm = "helper" | "mech";

/** 一次完整过场：进入遮蔽 0.22s + 遮蔽退场 0.38s */
const SWAP_IN = 0.22;
const SWAP_OUT = 0.38;

interface FormSpec {
  url: string;
  /** 归一化后的世界高度（米） */
  height: number;
  /** 朝向修正（弧度），让模型正面朝相机 */
  yaw: number;
  /** 遮蔽罩颜色 */
  veil: number;
}

/** 每个状态 → 形体 + 动画候选（按优先级）+ 是否循环 */
interface PhasePlan {
  form: AssistantForm;
  clips: string[];
  loop: boolean;
}

const PHASE_PLAN: Record<AssistantPhase, PhasePlan> = {
  // 待机：站定呼吸（KayKit Idle 优先，旧资产名兜底）
  idle: { form: "helper", clips: ["Idle", "Unarmed_Idle", "2H_Melee_Idle", "Standing"], loop: true },
  // 思考：抬手交互（Interact / Use_Item 像在操作面板），无则退回待机
  thinking: { form: "helper", clips: ["Interact", "Use_Item", "Wave", "ThumbsUp", "Idle"], loop: true },
  // 执行重活：切重载形态，持续施法表示在跑长任务
  working: {
    form: "mech",
    clips: ["Spellcasting", "Spellcast_Long", "Use_Item", "Running_A", "Attack", "Punch", "Running", "Walking"],
    loop: true,
  },
  // 报错：重载形态，受击后仰（一次性；不用 Death，避免助手当场阵亡的观感）
  error: { form: "mech", clips: ["Hit_A", "Hit_B", "headshake", "No"], loop: false },
  // 完成：助手形态，欢呼（一次性）
  success: { form: "helper", clips: ["Cheer", "ThumbsUp", "Yes"], loop: false },
};

/** 手持道具识别（KayKit 的装备节点以此命名，如 1H_Sword / Round_Shield / 2H_Sword） */
const PROP_NAME_PATTERN = /(sword|shield|axe|bow|staff|wand|dagger|arrow|quiver|crossbow|mug|spellbook|smokebomb|holy|orb)/i;

interface LoadedForm {
  group: THREE.Group;
  mixer: THREE.AnimationMixer;
  clips: Map<string, THREE.AnimationClip>;
  clipNames: string[];
  action: THREE.AnimationAction | null;
  currentClip: string | null;
  /** 由助手形体派生而来：共用同一批动画 clip，只有材质与体型不同 */
  derived?: boolean;
}

/** 名字匹配逻辑见 ./clipMatch（纯函数，已单独覆盖单测） */

export class Assistant3DRig {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private veil!: THREE.Mesh;
  private veilMat!: THREE.MeshBasicMaterial;
  private ring!: THREE.Mesh;
  private clock = new THREE.Clock();
  private forms: Partial<Record<AssistantForm, LoadedForm>> = {};
  private specs = new Map<AssistantForm, FormSpec>();
  private activeForm: AssistantForm | null = null;
  private phase: AssistantPhase = "idle";
  private rafId = 0;
  private disposed = false;
  private swapStartAt = -1;
  private mechDerived = false;
  private pendingForm: AssistantForm | null = null;
  private pendingClips: string[] = [];
  private pendingLoop = true;
  private lastFrameAt = 0;
  /** 目标帧率上限，桌面挂件无需跑满 60fps，省电省 GPU */
  private maxFps = 30;

  /** 已加载完成的回调（用于外部关掉 loading 骨架） */
  onReady?: () => void;
  /** 加载失败回调 */
  onError?: (message: string) => void;

  constructor(canvas: HTMLCanvasElement, opts?: { maxFps?: number }) {
    if (opts?.maxFps) this.maxFps = opts.maxFps;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;

    this.camera = new THREE.PerspectiveCamera(32, 1, 0.1, 100);
    this.camera.position.set(0, 1.18, 4.9);
    this.camera.lookAt(0, 0.84, 0);

    this.buildLights();
    this.buildStage();
    this.veil = this.buildVeil();
    this.ring = this.buildRing();

    this.specs.set("helper", {
      url: "",
      height: 1.62,
      yaw: 0,
      veil: 0x5fe7ff,
    });
    this.specs.set("mech", {
      url: "",
      height: 1.78,
      yaw: 0,
      veil: 0xff9a3c,
    });
  }

  /** 环境光：不用 HDR 贴图，纯灯光保证离线可用、无外部资源依赖 */
  private buildLights(): void {
    this.scene.add(new THREE.HemisphereLight(0xcfe4ff, 0x141b28, 1.25));

    const key = new THREE.DirectionalLight(0xffffff, 2.1);
    key.position.set(2.6, 4.2, 3.2);
    this.scene.add(key);

    const rim = new THREE.DirectionalLight(0x7ea8ff, 1.15);
    rim.position.set(-3, 2.4, -2.6);
    this.scene.add(rim);

    const warm = new THREE.PointLight(0xffc078, 0.55, 12);
    warm.position.set(-1.4, 0.9, 2.2);
    this.scene.add(warm);
  }

  /** 地台：径向渐变光斑，代替实时阴影，几乎零开销 */
  private buildStage(): void {
    const size = 256;
    const cvs = document.createElement("canvas");
    cvs.width = cvs.height = size;
    const ctx = cvs.getContext("2d");
    if (ctx) {
      const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
      g.addColorStop(0, "rgba(120, 210, 255, 0.55)");
      g.addColorStop(0.45, "rgba(90, 160, 255, 0.18)");
      g.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, size, size);
    }
    const tex = new THREE.CanvasTexture(cvs);
    tex.colorSpace = THREE.SRGBColorSpace;

    const pad = new THREE.Mesh(
      new THREE.CircleGeometry(1.35, 48),
      new THREE.MeshBasicMaterial({
        map: tex,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    pad.rotation.x = -Math.PI / 2;
    pad.position.y = 0.001;
    this.scene.add(pad);
  }

  /** 过场遮蔽罩：球面能量罩，切换瞬间膨胀遮住形体交换 */
  private buildVeil(): THREE.Mesh {
    this.veilMat = new THREE.MeshBasicMaterial({
      color: 0x5fe7ff,
      transparent: true,
      opacity: 0,
      side: THREE.BackSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), this.veilMat);
    mesh.position.y = 0.95;
    mesh.scale.setScalar(0.2);
    mesh.visible = false;
    mesh.renderOrder = 10;
    this.scene.add(mesh);
    return mesh;
  }

  /** 能量环：切换时向外扩散的一圈细环，强化"形态演进"观感 */
  private buildRing(): THREE.Mesh {
    const mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const mesh = new THREE.Mesh(new THREE.TorusGeometry(0.62, 0.02, 8, 64), mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = 0.02;
    mesh.visible = false;
    mesh.renderOrder = 11;
    this.scene.add(mesh);
    return mesh;
  }

  /** 加载形体：助手形态必需；机械形态优先用独立资产，缺失时从助手形体派生「重载形态」 */
  async load(helperUrl: string, mechUrl?: string | null): Promise<void> {
    const loader = new GLTFLoader();
    const reasonText = (reason: unknown): string => {
      if (reason instanceof Error) return reason.message;
      if (typeof reason === "string") return reason;
      if (reason && typeof reason === "object" && "message" in reason) {
        return String((reason as { message?: unknown }).message ?? reason);
      }
      return String(reason ?? "unknown");
    };
    const loadOne = (url: string, spec: FormSpec): Promise<LoadedForm> =>
      new Promise((resolve, reject) => {
        loader.load(
          url,
          (gltf) => {
            const root = gltf.scene;
            this.stripProps(root);
            this.normalize(root, spec);
            const group = new THREE.Group();
            group.add(root);
            group.visible = false;
            this.scene.add(group);

            const clipMap = new Map<string, THREE.AnimationClip>();
            for (const clip of gltf.animations) clipMap.set(clip.name, clip);

            resolve({
              group,
              mixer: new THREE.AnimationMixer(root),
              clips: clipMap,
              clipNames: [...clipMap.keys()],
              action: null,
              currentClip: null,
            });
          },
          undefined,
          (err) => reject(err instanceof Error ? err : new Error(reasonText(err))),
        );
      });

    const helperSpec = this.specs.get("helper") as FormSpec;
    const mechSpec = this.specs.get("mech") as FormSpec;

    const helperRes = (await Promise.allSettled([loadOne(helperUrl, helperSpec)]))[0];
    if (helperRes.status === "fulfilled") {
      this.forms.helper = helperRes.value;
    } else {
      this.onError?.(`助手形态加载失败：${reasonText(helperRes.reason)}`);
      return;
    }

    let note = "";
    if (mechUrl) {
      const mechRes = (await Promise.allSettled([loadOne(mechUrl, mechSpec)]))[0];
      if (mechRes.status === "fulfilled") {
        this.forms.mech = mechRes.value;
      } else {
        note = `独立机械形体加载失败（${reasonText(mechRes.reason)}），改用派生重载形态`;
      }
    }

    if (!this.forms.mech) {
      const derived = this.deriveMechFrom(this.forms.helper);
      if (derived) {
        this.forms.mech = derived;
        this.mechDerived = true;
      } else if (!note) {
        note = "机械形态派生失败，降级为单形态";
      }
    }
    if (note) this.onError?.(note);

    // 首帧直接上助手形态，不做过场
    const first: AssistantForm = this.forms.helper ? "helper" : "mech";
    this.activate(first, this.planClipsFor(this.phase), true);
    this.onReady?.();
    this.start();
  }

  /**
   * 派生重载形态：克隆助手骨架，压暗并金属化材质，抬到更高体型。
   * 好处是与助手共用骨架与动画，切换零故障；缺点是轮廓不变，
   * 因此保留「将来接入独立资产（如 Rusty Mech）即自动替换」的能力。
   */
  private deriveMechFrom(helper: LoadedForm): LoadedForm | null {
    const src = helper.group.children[0];
    if (!src) return null;
    const cloned = cloneSkinned(src);
    cloned.position.set(0, 0, 0);
    cloned.scale.set(1, 1, 1);
    cloned.rotation.set(0, 0, 0);

    const mechSpec = this.specs.get("mech") as FormSpec;
    this.normalize(cloned, mechSpec);

    cloned.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!(mesh as unknown as { isMesh?: boolean }).isMesh) return;
      const convert = (mat: THREE.Material): THREE.Material => {
        const std = mat as THREE.MeshStandardMaterial;
        const next = std.clone();
        if ("metalness" in next) {
          next.metalness = 0.72;
          next.roughness = 0.34;
          next.color.multiplyScalar(0.72);
          next.emissive = new THREE.Color(0x24586e);
          next.emissiveIntensity = 0.85;
        }
        return next;
      };
      const mat = mesh.material;
      mesh.material = Array.isArray(mat) ? mat.map(convert) : convert(mat);
    });

    const group = new THREE.Group();
    group.add(cloned);
    group.visible = false;
    this.scene.add(group);

    const clipMap = new Map<string, THREE.AnimationClip>();
    for (const [k, v] of helper.clips) clipMap.set(k, v);

    return {
      group,
      mixer: new THREE.AnimationMixer(cloned),
      clips: clipMap,
      clipNames: [...clipMap.keys()],
      action: null,
      currentClip: null,
      derived: true,
    };
  }

  /**
   * 测网格真实包围盒。
   * three 的 Box3.setFromObject 对 SkinnedMesh 会退化（绑定姿态未烘焙时返回 0/Infinity），
   * 直接拿去归一化会把角色放大数倍并沉到地面以下。这里改为逐网格用几何体包围盒
   * 乘以世界矩阵求并集，蒙皮模型也能得到稳定尺寸。
   */
  /**
   * 测网格真实包围盒。
   * 蒙皮角色必须用 Box3.setFromObject：它走骨骼包围球，能拿到动画姿态的真实范围；
   * 逐网格拿 geometry.boundingBox 会漏掉骨骼缩放（实测偏小 30%，导致角色被放大 1.5 倍）。
   */
  private measureBounds(root: THREE.Object3D): THREE.Box3 {
    root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(root);
    const h = box.max.y - box.min.y;
    if (box.isEmpty() || !Number.isFinite(h) || h <= 1e-4) {
      return new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1));
    }
    return box;
  }

  /**
   * 摘掉手持道具（剑/盾/法杖/弓/药瓶等）。
   * KayKit 角色上前 9 个网格是武器与盾牌，会把包围盒横向撑到 2.6m 以上，
   * 归一化后整屏被装备占满、人物反而被挤出画面；桌面助手也不需要握着武器。
   * 只处理 Mesh：骨骼里有 elbowIK 之类名字，按名字删会打断 IK。
   */
  private stripProps(root: THREE.Object3D): void {
    const targets: THREE.Object3D[] = [];
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !obj.name) return;
      if (PROP_NAME_PATTERN.test(obj.name)) targets.push(obj);
    });
    for (const t of targets) t.removeFromParent();
  }

  /** 包围盒归一化：统一高度、底面贴地、水平居中、修正朝向 */
  private normalize(root: THREE.Object3D, spec: FormSpec): void {
    root.updateMatrixWorld(true);
    const box = this.measureBounds(root);
    const size = new THREE.Vector3();
    box.getSize(size);
    const rawHeight = Number.isFinite(size.y) && size.y > 1e-4 ? size.y : 1;
    const scale = spec.height / rawHeight;
    root.scale.multiplyScalar(scale);

    root.updateMatrixWorld(true);
    const box2 = this.measureBounds(root);
    const center = new THREE.Vector3();
    box2.getCenter(center);
    root.position.x -= center.x;
    root.position.z -= center.z;
    root.position.y -= box2.min.y;
    root.rotation.y += spec.yaw;
  }

  /** 取当前状态该播的候选 clip 列表 */
  private planClipsFor(phase: AssistantPhase): string[] {
    const plan = PHASE_PLAN[phase];
    // 派生重载形态：与助手共用动画库，改用助手侧的动作名
    if (plan.form === "mech" && this.forms.mech?.derived) {
      return phase === "working"
        ? ["Spellcasting", "Use_Item", "Running_A", "Idle"]
        : ["Hit_A", "Hit_B", "No", "Idle"];
    }
    // 单形态降级：需要重载形态但只有助手时，用助手自己的"忙"动作顶上
    if (plan.form === "mech" && !this.forms.mech) {
      return phase === "working" ? ["Use_Item", "Walking_A", "Running_A", "Idle"] : ["Hit_A", "No", "Idle"];
    }
    if (plan.form === "helper" && !this.forms.helper) {
      return phase === "success" ? ["Cheer", "agree", "ThumbsUp", "Yes", "Idle"] : ["Idle", "idle"];
    }
    return plan.clips;
  }

  /** 立即激活某形体并播动画（不做过场） */
  private activate(form: AssistantForm, clips: string[], loop: boolean): void {
    for (const key of ["helper", "mech"] as AssistantForm[]) {
      const rec = this.forms[key];
      if (rec) rec.group.visible = key === form;
    }
    this.activeForm = form;
    this.playClips(form, clips, loop);
  }

  private playClips(form: AssistantForm, clips: string[], loop: boolean): void {
    const rec = this.forms[form];
    if (!rec) return;
    const name = pickClipName(rec.clipNames, clips);
    if (!name) return; // 资产无对应动作：保持当前姿态，不重置
    if (rec.currentClip === name && rec.action) {
      if (loop) return;
      // 一次性动作重复触发时重播
      rec.action.reset().play();
      return;
    }
    const clip = rec.clips.get(name);
    if (!clip) return;

    const next = rec.mixer.clipAction(clip);
    next.reset();
    next.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
    next.clampWhenFinished = !loop;
    next.timeScale = 1;
    next.fadeIn(0.25).play();
    if (rec.action && rec.action !== next) rec.action.fadeOut(0.25);
    rec.action = next;
    rec.currentClip = name;
  }

  /** 外部状态入口：孵化形态切换 / 换动作 */
  setPhase(phase: AssistantPhase): void {
    if (this.phase === phase) return;
    this.phase = phase;
    const plan = PHASE_PLAN[phase];
    const clips = this.planClipsFor(phase);
    const targetForm: AssistantForm =
      plan.form === "mech" && this.forms.mech
        ? "mech"
        : plan.form === "helper" && this.forms.helper
          ? "helper"
          : this.activeForm || "helper";

    if (targetForm === this.activeForm) {
      // 同形体：直接换动作，不需要过场
      this.playClips(targetForm, clips, plan.loop);
      return;
    }
    this.startSwap(targetForm, clips, plan.loop);
  }

  /** 过场遮蔽切换 */
  private startSwap(form: AssistantForm, clips: string[], loop: boolean): void {
    const spec = this.specs.get(form);
    if (spec) this.veilMat.color.setHex(spec.veil);
    const ringMat = this.ring.material as THREE.MeshBasicMaterial;
    ringMat.color.setHex(spec?.veil ?? 0xffffff);

    this.pendingForm = form;
    this.pendingClips = clips;
    this.pendingLoop = loop;
    this.swapStartAt = this.clock.getElapsedTime();
    this.veil.visible = true;
    this.ring.visible = true;
    this.veil.scale.setScalar(0.2);
    this.veilMat.opacity = 0;
    this.ring.scale.setScalar(0.35);
    ringMat.opacity = 0.9;
  }

  private tickSwap(now: number): void {
    if (this.swapStartAt < 0) return;
    const elapsed = now - this.swapStartAt;
    const ringMat = this.ring.material as THREE.MeshBasicMaterial;

    if (elapsed < SWAP_IN) {
      const k = elapsed / SWAP_IN;
      const ease = k * k;
      this.veil.scale.setScalar(0.2 + 5.6 * ease);
      this.veilMat.opacity = Math.min(1, ease * 1.15);
      this.ring.scale.setScalar(0.35 + 3.2 * k);
      ringMat.opacity = 0.9 * (1 - k);
      return;
    }

    // 峰值帧：完成显隐交换，此后只做淡出，保证跳变被完全挡住
    if (this.pendingForm) {
      this.activate(this.pendingForm, this.pendingClips, this.pendingLoop);
      this.pendingForm = null;
    }
    this.ring.visible = false;

    const rest = elapsed - SWAP_IN;
    if (rest < SWAP_OUT) {
      const k = rest / SWAP_OUT;
      this.veil.scale.setScalar(5.8 + 6.2 * k);
      this.veilMat.opacity = Math.max(0, 1 - k * k);
      return;
    }
    this.veil.visible = false;
    this.veilMat.opacity = 0;
    this.swapStartAt = -1;
  }

  /** 手动触发一次"形态演示"（预览页用） */
  toggleForm(): void {
    const target: AssistantForm = this.activeForm === "mech" ? "helper" : "mech";
    if (!this.forms[target]) return;
    this.startSwap(target, this.planClipsFor(target === "mech" ? "working" : "idle"), true);
  }

  /** 预览 / 排障用：列出两个形体实际携带的动画名 */
  debugClips(): Record<AssistantForm, string[]> {
    const out: Record<AssistantForm, string[]> = { helper: [], mech: [] };
    for (const key of ["helper", "mech"] as AssistantForm[]) {
      const rec = this.forms[key];
      if (rec) out[key] = [...rec.clipNames];
    }
    return out;
  }

  resize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    this.camera.aspect = width / height;
    // 按「需要看到的竖直高度」反推机位距离。
    // KayKit 角色是 chibi 头身比（头约占身高 1/3），视野高度取 3.4m 才能全身入画、
    // 头顶不顶边；窄高容器与宽扁容器都仍能完整容纳模型。
    const viewH = 3.1;
    const vFov = (this.camera.fov * Math.PI) / 180;
    const halfTan = Math.tan(vFov / 2);
    const distV = viewH / 2 / halfTan;
    const distH = 1.9 / 2 / (halfTan * Math.max(this.camera.aspect, 0.35));
    this.camera.position.set(0, 1.25, Math.max(4.6, distV, distH));
    this.camera.lookAt(0, 0.82, 0);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  private start(): void {
    if (this.rafId) return;
    const loop = (time: number) => {
      if (this.disposed) return;
      this.rafId = requestAnimationFrame(loop);
      const interval = 1000 / this.maxFps;
      if (this.lastFrameAt && time - this.lastFrameAt < interval) return;
      this.lastFrameAt = time;

      const dt = Math.min(this.clock.getDelta(), 0.1);
      const now = this.clock.getElapsedTime();

      this.tickSwap(now);
      for (const key of ["helper", "mech"] as AssistantForm[]) {
        const rec = this.forms[key];
        if (rec && rec.group.visible) rec.mixer.update(dt);
      }
      // 缓慢自转，让静态待机也有生命感
      if (this.activeForm) {
        const rec = this.forms[this.activeForm];
        if (rec) rec.group.rotation.y += dt * 0.12;
      }
      this.renderer.render(this.scene, this.camera);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  dispose(): void {
    this.disposed = true;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    this.scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else mat?.dispose();
    });
    this.renderer.dispose();
    this.renderer.forceContextLoss?.();
  }
}
