/// <reference types="vite/client" />

// monaco-editor 的按需 side-effect 模块：包内只有 js、没有配套 .d.ts，
// 动态 import() 时需要显式声明才能让 vue-tsc 通过（仅类型占位，无运行时影响）。
declare module "monaco-editor/editor/contrib/find/browser/findController";
declare module "monaco-editor/languages/definitions/cpp/register";
declare module "monaco-editor/languages/definitions/python/register";

