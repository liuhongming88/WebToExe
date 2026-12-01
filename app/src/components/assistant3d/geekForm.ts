// 程序化「3D 机器人头 🤖」形象（零外部 glb，完全离线，代码控制）。
//
// 自带 Three.js 渲染循环（挂到指定 canvas，rAF 驱动，30fps 上限省电）。
// 结构：单个放大的机器人头（头 / 面罩 LED / 嘴 / 耳机）+ 头下方悬浮全息代码屏 + 脚下能量环/波纹。
//   正面朝用户，不再搭身体/四肢，也不整圈自转（仅轻微朝向摆动，LED 屏始终面向用户）。
//
// 动作（按 phase 插值 pose 参数，不依赖骨骼动画）：
//   idle 微呼吸 | thinking 抬头倾+面罩增亮+波纹 | working 头轻晃+代码高速滚 |
//   error 后仰+面罩变红 | success 面罩变绿+代码闪烁
//
// 导出 buildGeekAssistant(canvas)：{ setPhase, setPulse, dispose }
//   - setPulse(0..1)：外部喂 TTS 音量，驱动嘴/胸屏/波纹。

import * as THREE from "three";

export type GeekPhase = "idle" | "thinking" | "working" | "error" | "success";

export interface GeekAssistant {
  setPhase(p: GeekPhase): void;
  /** 外部喂声波强度（0..1），TTS 播报时随音量喂 */
  setPulse(v: number): void;
  /** 宿主尺寸变化时重设相机/渲染尺寸 */
  resize(): void;
  dispose(): void;
}

const CODE_LINES = [
  "> git push origin main",
  "$ cargo build --release",
  "fn main() { ok(); }",
  "0x4F5A · compiling…",
  "[ok] test/2507 passed",
  "const brain = new AI()",
  "▸ intent → game",
  "λ x. x + 1",
  "// ship it 🚀",
  "01001000 01101001",
  "while(!done) iterate()",
  "✓ artifact.exe 18MiB",
];

function makeCodeScreen(w = 1.4, h = 0.85): THREE.Mesh {
  const cvs = document.createElement("canvas");
  cvs.width = 512;
  cvs.height = 300;
  const ctx = cvs.getContext("2d");
  const tex = new THREE.CanvasTexture(cvs);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    opacity: 0.92,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
  mesh.renderOrder = 5;
  return mesh;
}

export function buildGeekAssistant(canvas: HTMLCanvasElement, host: HTMLElement): GeekAssistant {
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 100);
  camera.position.set(0, 1.18, 4.9);
  camera.lookAt(0, 0.84, 0);

  // 灯光（纯灯光，离线）
  scene.add(new THREE.HemisphereLight(0xcfe4ff, 0x141b28, 1.25));
  const key = new THREE.DirectionalLight(0xffffff, 2.1);
  key.position.set(2.6, 4.2, 3.2);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0x7ea8ff, 1.15);
  rim.position.set(-3, 2.4, -2.6);
  scene.add(rim);

  // 角色组
  const group = new THREE.Group();
  scene.add(group);

  const disposables: Array<{ dispose(): void }> = [];
  const track = <T extends { dispose(): void }>(d: T): T => {
    disposables.push(d);
    return d;
  };

  // —— 材质（机器人头只需：头 / 面罩 / 耳机 / 嘴）——
  const headMat = track(new THREE.MeshStandardMaterial({ color: 0x243047, roughness: 0.55, metalness: 0.1 }));
  const visorMat = track(
    new THREE.MeshStandardMaterial({ color: 0x0a1420, emissive: 0x39d6ff, emissiveIntensity: 1.1, roughness: 0.25, metalness: 0.3 }),
  );
  const headphoneMat = track(new THREE.MeshStandardMaterial({ color: 0x0f1622, roughness: 0.4, metalness: 0.6 }));

  // —— 机器人头（🤖）：只要一个头，居中、放大，正面朝用户；不再搭身体/四肢 ——
  const headGeo = track(new THREE.SphereGeometry(0.62, 32, 24));
  const head = new THREE.Mesh(headGeo, headMat);
  head.position.set(0, 0.84, 0);
  head.scale.set(1, 0.94, 0.96);
  group.add(head);

  // 面罩（LED 感：自发光，随 phase 变色）
  const visorGeo = track(new THREE.BoxGeometry(0.86, 0.22, 0.08));
  const visor = new THREE.Mesh(visorGeo, visorMat);
  visor.position.set(0, 0.9, 0.5);
  group.add(visor);

  // 嘴（随 TTS 声波开合）
  const mouthGeo = track(new THREE.BoxGeometry(0.34, 0.05, 0.04));
  const mouthMat = track(new THREE.MeshBasicMaterial({ color: 0x6fd3ff, transparent: true, opacity: 0.9 }));
  const mouth = new THREE.Mesh(mouthGeo, mouthMat);
  mouth.position.set(0, 0.68, 0.54);
  group.add(mouth);

  // 耳机（头两侧）
  const cupGeo = track(new THREE.CylinderGeometry(0.16, 0.16, 0.1, 18));
  const cupL = new THREE.Mesh(cupGeo, headphoneMat);
  cupL.rotation.z = Math.PI / 2;
  cupL.position.set(-0.62, 0.84, 0);
  const cupR = cupL.clone();
  cupR.position.set(0.62, 0.84, 0);
  const bandGeo = track(new THREE.TorusGeometry(0.62, 0.045, 8, 28, Math.PI));
  const band = new THREE.Mesh(bandGeo, headphoneMat);
  band.position.set(0, 0.84, 0);
  group.add(cupL, cupR, band);

  // —— 代码屏（悬浮全息胸屏，正面朝用户；位于头下方、头前方）——
  const screen = makeCodeScreen();
  screen.position.set(0, 0.28, 0.62);
  screen.rotation.x = -0.12;
  group.add(screen);
  const codeMat = screen.material as THREE.MeshBasicMaterial;
  const codeCtx = codeMat.map?.image instanceof HTMLCanvasElement
    ? (codeMat.map.image as HTMLCanvasElement).getContext("2d")
    : null;

  // —— 能量环 / 波纹 ——
  const ringGeo = track(new THREE.TorusGeometry(0.7, 0.03, 8, 48));
  const ringMat = track(
    new THREE.MeshBasicMaterial({ color: 0x39d6ff, transparent: true, opacity: 0.5, blending: THREE.AdditiveBlending }),
  );
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.02;
  group.add(ring);

  const waveGeo = track(new THREE.RingGeometry(0.68, 0.74, 48));
  const waveMat = track(
    new THREE.MeshBasicMaterial({ color: 0x7ea8ff, transparent: true, opacity: 0, side: THREE.DoubleSide, blending: THREE.AdditiveBlending }),
  );
  const wave = new THREE.Mesh(waveGeo, waveMat);
  wave.rotation.x = -Math.PI / 2;
  wave.position.y = 0.02;
  group.add(wave);

  // —— 动作状态（机器人头：仅头倾 / 面罩亮度 / 面罩色 / 代码滚速）——
  const target = { headTilt: 0, visor: 1.1, visorColor: 0x39d6ff, codeSpeed: 1.0 };
  const state = { headTilt: 0, visor: 1.1, visorColor: 0x39d6ff, codeSpeed: 1.0 };
  let phase: GeekPhase = "idle";
  let pulse = 0;
  let t = 0;
  let rafId = 0;
  let disposed = false;
  let lastFrame = 0;
  const maxFps = 30;
  let screenY = 0;

  function setPhase(p: GeekPhase): void {
    phase = p;
    if (p === "idle") Object.assign(target, { headTilt: 0, visor: 1.1, visorColor: 0x39d6ff, codeSpeed: 1.0 });
    else if (p === "thinking") Object.assign(target, { headTilt: 0.15, visor: 1.4, visorColor: 0x7ea8ff, codeSpeed: 1.6 });
    else if (p === "working") Object.assign(target, { headTilt: -0.05, visor: 1.2, visorColor: 0xffab4a, codeSpeed: 3.0 });
    else if (p === "error") Object.assign(target, { headTilt: -0.25, visor: 1.8, visorColor: 0xff6b6b, codeSpeed: 0.4 });
    else Object.assign(target, { headTilt: 0.1, visor: 1.6, visorColor: 0x4ade80, codeSpeed: 2.2 });
  }

  function setPulse(v: number): void {
    pulse = Math.max(0, Math.min(1, v));
  }

  function drawCode(): void {
    if (!codeCtx) return;
    const w = 512;
    const h = 300;
    const lineH = 28;
    codeCtx.clearRect(0, 0, w, h);
    codeCtx.fillStyle = `rgba(10,18,30,${0.35 + (phase === "success" ? 0.25 : 0)})`;
    codeCtx.fillRect(0, 0, w, h);
    codeCtx.font = "16px 'Cascadia Code', Consolas, monospace";
    codeCtx.textBaseline = "top";
    const n = CODE_LINES.length;
    for (let i = -1; i < h / lineH + 1; i++) {
      const idx = ((Math.floor(-screenY / lineH) + i) % n + n) % n;
      const yy = i * lineH + (-(screenY % lineH)) * -1;
      if (yy < -lineH || yy > h + lineH) continue;
      codeCtx.fillStyle = idx % 3 === 0 ? "#6fd3ff" : idx % 3 === 1 ? "#4ade80" : "#c586c0";
      codeCtx.globalAlpha = 0.7 + pulse * 0.3;
      codeCtx.fillText(CODE_LINES[idx], 20, yy + 20);
    }
    codeCtx.globalAlpha = 1;
  }

  function resize(): void {
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (w <= 0 || h <= 0) return;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  }

  function loop(time: number): void {
    if (disposed) return;
    rafId = requestAnimationFrame(loop);
    const interval = 1000 / maxFps;
    if (lastFrame && time - lastFrame < interval) return;
    lastFrame = time;
    const dt = Math.min(0.1, interval / 1000);
    t += dt;

    const k = Math.min(1, dt * 6);
    state.headTilt += (target.headTilt - state.headTilt) * k;
    state.visor += (target.visor - state.visor) * k;
    state.visorColor = target.visorColor;
    state.codeSpeed += (target.codeSpeed - state.codeSpeed) * k;

    const breath = phase === "working" ? Math.sin(t * 6) * 0.02 : Math.sin(t * 1.6) * 0.03;
    screen.position.y = 0.28 + breath;
    head.position.y = 0.84 + breath + Math.sin(t * (phase === "working" ? 4 : 1.6)) * 0.015;
    visor.position.y = head.position.y + 0.06;
    mouth.position.y = head.position.y - 0.16;
    head.rotation.z = state.headTilt * 0.5;
    head.rotation.x = Math.sin(t * 1.2) * 0.03 + (phase === "error" ? -0.15 : 0);

    visorMat.emissiveIntensity = (Math.sin(t * 2) * 0.3 + 1) * state.visor * 0.8 + pulse * 1.5;
    visorMat.emissive.lerp(new THREE.Color(target.visorColor), k);

    mouthMat.opacity = 0.5 + pulse * 0.5 + (phase === "success" ? 0.2 : 0);
    mouth.scale.y = 1 + pulse * 3 + Math.abs(Math.sin(t * 10)) * pulse * 2;

    ringMat.opacity = 0.35 + 0.2 * Math.abs(Math.sin(t * 2)) + pulse * 0.4;
    ring.scale.setScalar(1 + Math.sin(t * 1.5) * 0.04);
    const active = phase === "thinking" || phase === "working" || pulse > 0.15;
    if (active) {
      const w = (t * 0.8) % 1;
      wave.scale.setScalar(0.7 + w * 0.9);
      waveMat.opacity = (1 - w) * (0.4 + pulse * 0.5);
    } else waveMat.opacity = 0;

    screenY -= dt * 40 * state.codeSpeed;
    if (screenY < -300) screenY += 300;
    drawCode();
    ((screen.material as THREE.MeshBasicMaterial).map as THREE.CanvasTexture).needsUpdate = true;

    // 仅轻微呼吸浮动 + 一点点朝向摆动，不再整圈自转：LED 屏/机器人头始终正面朝用户
    group.rotation.y = Math.sin(t * 0.5) * 0.08;
    renderer.render(scene, camera);
  }

  function dispose(): void {
    disposed = true;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    for (const d of disposables) d.dispose();
    ((screen.material as THREE.MeshBasicMaterial).map as THREE.CanvasTexture)?.dispose();
    (screen.material as THREE.Material).dispose();
    renderer.dispose();
  }

  resize();
  rafId = requestAnimationFrame(loop);

  return { setPhase, setPulse, resize, dispose };
}
