// 程序化「连帽衫极客小人」3D 形象（零外部 glb，完全离线，代码控制）。
//
// 自带 Three.js 渲染循环（挂到指定 canvas，rAF 驱动，30fps 上限省电）。
// 结构（自底向上）：脚 → 裤腿 → 连帽衫身体(+帽领/拉链) → 头(护目镜/嘴/耳机) → 双臂 →
//   胸前悬浮全息代码屏(滚动代码) → 脚下能量环 → 聆听/说话波纹。
//
// 动作（按 phase 插值 pose 参数，不依赖骨骼动画）：
//   idle 微呼吸 | thinking 抬手+头倾+波纹 | working 挥臂+代码高速滚 |
//   error 后仰+护目镜变红 | success 欢呼+代码闪烁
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

  // —— 材质 ——
  const hoodMat = track(new THREE.MeshStandardMaterial({ color: 0x1d2433, roughness: 0.7, metalness: 0.15 }));
  const hoodRim = track(new THREE.MeshStandardMaterial({ color: 0x2b3550, roughness: 0.6, metalness: 0.2 }));
  const pantsMat = track(new THREE.MeshStandardMaterial({ color: 0x141a26, roughness: 0.85, metalness: 0.05 }));
  const headMat = track(new THREE.MeshStandardMaterial({ color: 0x243047, roughness: 0.55, metalness: 0.1 }));
  const visorMat = track(
    new THREE.MeshStandardMaterial({ color: 0x0a1420, emissive: 0x39d6ff, emissiveIntensity: 1.1, roughness: 0.25, metalness: 0.3 }),
  );
  const headphoneMat = track(new THREE.MeshStandardMaterial({ color: 0x0f1622, roughness: 0.4, metalness: 0.6 }));
  const glowMat = track(
    new THREE.MeshBasicMaterial({ color: 0x39d6ff, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending }),
  );

  // —— 脚 ——
  const footGeo = track(new THREE.SphereGeometry(0.16, 16, 12));
  const footL = new THREE.Mesh(footGeo, pantsMat);
  footL.scale.set(1, 0.55, 1.4);
  footL.position.set(-0.13, 0.07, 0.05);
  const footR = footL.clone();
  footR.position.set(0.13, 0.07, 0.05);
  group.add(footL, footR);

  // —— 裤腿 ——
  const legGeo = track(new THREE.CapsuleGeometry(0.12, 0.45, 4, 10));
  const legL = new THREE.Mesh(legGeo, pantsMat);
  legL.position.set(-0.14, 0.34, 0);
  const legR = new THREE.Mesh(legGeo, pantsMat);
  legR.position.set(0.14, 0.34, 0);
  group.add(legL, legR);

  // —— 身体 ——
  const bodyGeo = track(new THREE.CapsuleGeometry(0.42, 0.6, 8, 16));
  const body = new THREE.Mesh(bodyGeo, hoodMat);
  body.position.set(0, 0.95, 0);
  body.scale.set(1.15, 1, 0.82);
  group.add(body);

  const collarGeo = track(new THREE.TorusGeometry(0.34, 0.09, 10, 24));
  const collar = new THREE.Mesh(collarGeo, hoodRim);
  collar.rotation.x = Math.PI / 2;
  collar.position.set(0, 1.42, 0.02);
  collar.scale.set(1.1, 0.9, 0.82);
  group.add(collar);

  const zipGeo = track(new THREE.BoxGeometry(0.03, 0.5, 0.02));
  const zip = new THREE.Mesh(zipGeo, glowMat);
  zip.position.set(0, 1.0, 0.34);
  group.add(zip);

  // —— 头 ——
  const headGeo = track(new THREE.SphereGeometry(0.3, 24, 18));
  const head = new THREE.Mesh(headGeo, headMat);
  head.position.set(0, 1.62, 0);
  head.scale.set(1, 0.92, 0.95);
  group.add(head);

  const visorGeo = track(new THREE.BoxGeometry(0.44, 0.12, 0.06));
  const visor = new THREE.Mesh(visorGeo, visorMat);
  visor.position.set(0, 1.64, 0.24);
  group.add(visor);

  const mouthGeo = track(new THREE.BoxGeometry(0.18, 0.04, 0.02));
  const mouthMat = track(new THREE.MeshBasicMaterial({ color: 0x6fd3ff, transparent: true, opacity: 0.9 }));
  const mouth = new THREE.Mesh(mouthGeo, mouthMat);
  mouth.position.set(0, 1.5, 0.26);
  group.add(mouth);

  const cupGeo = track(new THREE.CylinderGeometry(0.1, 0.1, 0.08, 14));
  const cupL = new THREE.Mesh(cupGeo, headphoneMat);
  cupL.rotation.z = Math.PI / 2;
  cupL.position.set(-0.31, 1.62, 0);
  const cupR = cupL.clone();
  cupR.position.set(0.31, 1.62, 0);
  const bandGeo = track(new THREE.TorusGeometry(0.31, 0.035, 8, 20, Math.PI));
  const band = new THREE.Mesh(bandGeo, headphoneMat);
  band.position.set(0, 1.62, 0);
  group.add(cupL, cupR, band);

  // —— 双臂 ——
  const armGeo = track(new THREE.CapsuleGeometry(0.09, 0.5, 4, 10));
  const armL = new THREE.Mesh(armGeo, hoodMat);
  armL.position.set(-0.46, 1.05, 0);
  armL.rotation.z = 0.12;
  const armR = armL.clone();
  armR.position.set(0.46, 1.05, 0);
  armR.rotation.z = -0.12;
  group.add(armL, armR);

  // —— 代码屏 ——
  const screen = makeCodeScreen();
  screen.position.set(0, 1.0, 0.5);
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

  // —— 动作状态 ——
  const target = { armL: 0.12, armR: -0.12, headTilt: 0, visor: 1.1, visorColor: 0x39d6ff, codeSpeed: 1.0 };
  const state = { armL: 0.12, armR: -0.12, headTilt: 0, visor: 1.1, visorColor: 0x39d6ff, codeSpeed: 1.0 };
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
    if (p === "idle") Object.assign(target, { armL: 0.12, armR: -0.12, headTilt: 0, visor: 1.1, visorColor: 0x39d6ff, codeSpeed: 1.0 });
    else if (p === "thinking") Object.assign(target, { armL: -0.5, armR: 0.5, headTilt: 0.15, visor: 1.4, visorColor: 0x7ea8ff, codeSpeed: 1.6 });
    else if (p === "working") Object.assign(target, { armL: -0.9, armR: 0.9, headTilt: -0.05, visor: 1.2, visorColor: 0xffab4a, codeSpeed: 3.0 });
    else if (p === "error") Object.assign(target, { armL: 0.4, armR: -0.4, headTilt: -0.25, visor: 1.8, visorColor: 0xff6b6b, codeSpeed: 0.4 });
    else Object.assign(target, { armL: -1.9, armR: 1.9, headTilt: 0.1, visor: 1.6, visorColor: 0x4ade80, codeSpeed: 2.2 });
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
    state.armL += (target.armL - state.armL) * k;
    state.armR += (target.armR - state.armR) * k;
    state.headTilt += (target.headTilt - state.headTilt) * k;
    state.visor += (target.visor - state.visor) * k;
    state.visorColor = target.visorColor;
    state.codeSpeed += (target.codeSpeed - state.codeSpeed) * k;

    const breath = phase === "working" ? Math.sin(t * 6) * 0.02 : Math.sin(t * 1.6) * 0.03;
    body.position.y = 0.95 + breath;
    collar.position.y = 1.42 + breath;
    zip.position.y = 1.0 + breath;
    screen.position.y = 1.0 + breath;
    head.position.y = 1.62 + breath * 0.5 + Math.sin(t * (phase === "working" ? 4 : 1.6)) * 0.015;
    visor.position.y = head.position.y + 0.02;
    mouth.position.y = head.position.y - 0.12;
    head.rotation.z = state.headTilt * 0.5;
    head.rotation.x = Math.sin(t * 1.2) * 0.03 + (phase === "error" ? -0.15 : 0);

    const swing = phase === "working" ? Math.sin(t * 8) * 0.5 : phase === "success" ? Math.sin(t * 12) * 0.15 : 0;
    armL.rotation.z = state.armL + swing;
    armR.rotation.z = state.armR - swing;
    armL.position.y = 1.05 + breath;
    armR.position.y = 1.05 + breath;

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

    group.rotation.y += dt * 0.12;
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
