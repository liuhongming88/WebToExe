// 用户画像 store（首次安装 Onboarding 问答采集）。
// 画像 4 字段：age / role / usage / platform，落盘 %APPDATA%/WebToExeLhm/profile.json（Rust 命令持久化）。
// 提供 getters：isKid / isDev / isStudent / recommendedMode / recommendedSkills / detectItems。
import { defineStore } from "pinia";
import { api, type UserProfile } from "../api/invoke";

/** 默认空画像（首次安装还没填） */
const EMPTY: UserProfile = {
  age: null,
  role: null,
  usage: null,
  platform: null,
  createdAt: null,
  done: false,
};

/** 画像年龄段 → 是否儿童（0-9 岁或 10-17 岁且 usage=play → 儿童模式） */
function isKidProfile(p: UserProfile): boolean {
  if (p.usage === "play") return true;
  if (p.age === "0-9") return true;
  if (p.age === "10-17" && p.role === "student") return true;
  return false;
}

/** 画像身份 → 是否开发者（developer / coding / game_dev / software_dev） */
function isDevProfile(p: UserProfile): boolean {
  if (p.role === "developer") return true;
  if (p.usage === "coding" || p.usage === "game_dev" || p.usage === "software_dev") return true;
  return false;
}

/** 画像身份 → 是否学生（student / learn / 10-17 岁） */
function isStudentProfile(p: UserProfile): boolean {
  if (p.role === "student") return true;
  if (p.usage === "learn") return true;
  if (p.age === "10-17" || p.age === "18-30") return true;
  return false;
}

/** 推荐模式：kid / professional / guide */
export function recommendedMode(p: UserProfile): "kid" | "professional" | "guide" {
  if (isKidProfile(p)) return "kid";
  if (isDevProfile(p)) return "professional";
  return "guide";
}

/** 推荐技能包（按画像匹配内置技能） */
export function recommendedSkills(p: UserProfile): string[] {
  const skills: string[] = [];
  if (isKidProfile(p)) {
    skills.push("kid_game_ui");
  }
  if (isDevProfile(p)) {
    skills.push("cpp_console", "python");
    if (p.usage === "game_dev") skills.push("kid_game_ui");
    if (p.usage === "software_dev") skills.push("mobile_web");
  }
  if (isStudentProfile(p)) {
    skills.push("python", "mobile_web");
  }
  // 默认推荐：网页/数据
  skills.push("bigdata_dashboard");
  // 去重
  return [...new Set(skills)];
}

/** 针对性检测项（按画像决定 3-5 项） */
export function detectItems(p: UserProfile): string[] {
  const items: string[] = [];
  if (isDevProfile(p) || p.usage === "software_dev") {
    items.push("toolchain"); // Node / Python / MinGW
    items.push("gateway"); // 本地网关
    items.push("browser"); // 浏览器
  } else if (isStudentProfile(p)) {
    items.push("toolchain"); // Python / Node
    items.push("browser");
  } else if (isKidProfile(p)) {
    items.push("browser"); // H5 游戏性能
    items.push("memory"); // 内存（WebView2 性能）
  } else {
    items.push("browser");
    items.push("disk"); // 磁盘空间
  }
  // 去重
  return [...new Set(items)];
}

export const useProfileStore = defineStore("profile", {
  state: () => ({
    profile: EMPTY,
    loaded: false,
    busy: false,
  }),
  getters: {
    /** 是否已完成画像 */
    isDone: (state): boolean => state.profile.done,
    /** 是否儿童画像 */
    isKid: (state): boolean => isKidProfile(state.profile),
    /** 是否开发者画像 */
    isDev: (state): boolean => isDevProfile(state.profile),
    /** 是否学生画像 */
    isStudent: (state): boolean => isStudentProfile(state.profile),
    /** 推荐模式（kid / professional / guide） */
    mode(): "kid" | "professional" | "guide" {
      return recommendedMode(this.profile);
    },
    /** 推荐技能包 */
    skills(): string[] {
      return recommendedSkills(this.profile);
    },
    /** 针对性检测项 */
    detect(): string[] {
      return detectItems(this.profile);
    },
  },
  actions: {
    /** 从 Rust 加载画像（启动时调用一次） */
    async load() {
      if (this.loaded) return;
      try {
        const p = await api.profileLoad();
        this.profile = { ...EMPTY, ...p };
      } catch {
        this.profile = { ...EMPTY };
      }
      this.loaded = true;
    },
    /** 保存画像到 Rust（Onboarding 完成时调用） */
    async save() {
      if (this.busy) return;
      this.busy = true;
      try {
        const p = { ...this.profile };
        if (p.done && !p.createdAt) {
          p.createdAt = new Date().toISOString();
        }
        await api.profileSave(p);
        this.profile = p;
      } finally {
        this.busy = false;
      }
    },
    /** 更新单个画像字段（Onboarding 答题时调用） */
    update(partial: Partial<UserProfile>) {
      Object.assign(this.profile, partial);
    },
    /** 标记画像完成 */
    markDone() {
      this.profile.done = true;
      if (!this.profile.createdAt) {
        this.profile.createdAt = new Date().toISOString();
      }
    },
    /** 重置画像（设置页「恢复默认」按钮） */
    reset() {
      this.profile = { ...EMPTY };
      this.loaded = false;
    },
  },
});
