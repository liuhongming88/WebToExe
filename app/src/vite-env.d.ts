/// <reference types="vite/client" />

// monaco-editor 的按需 side-effect 模块：包内只有 js、没有配套 .d.ts，
// 动态 import() 时需要显式声明才能让 vue-tsc 通过（仅类型占位，无运行时影响）。
declare module "monaco-editor/editor/contrib/find/browser/findController";
declare module "monaco-editor/languages/definitions/cpp/register";
declare module "monaco-editor/languages/definitions/python/register";

// three@0.169 未随包提供 examples/jsm 的 .d.ts，GLTFLoader 需本地补一份最小类型声明。
declare module "three/examples/jsm/loaders/GLTFLoader.js" {
  import { Loader, LoadingManager } from "three";
  export interface GLTF {
    animations: import("three").AnimationClip[];
    scenes: import("three").Group[];
    scene: import("three").Group;
    cameras: import("three").Camera[];
    asset: unknown;
  }
  export class GLTFLoader extends Loader {
    constructor(manager?: LoadingManager);
    load(
      url: string,
      onLoad?: (gltf: GLTF) => void,
      onProgress?: (event: ProgressEvent) => void,
      onError?: (err: unknown) => void,
    ): void;
    parse(data: ArrayBuffer | string, path: string, onLoad?: (gltf: GLTF) => void, onError?: (err: unknown) => void): void;
  }
}

// 3D 助手模型以 ?url 方式导入，运行时得到打包后的资源地址。
declare module "*.glb?url" {
  const src: string;
  export default src;
}
