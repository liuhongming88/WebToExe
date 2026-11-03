// 技能系统：%APPDATA%/WebToExe/skills/*.md 为可扩展技能库。
// 选中的技能内容会拼接到系统 Prompt 最前方，约束网页主脑的代码风格。
import { defineStore } from "pinia";
import { api, errMsg, type SkillMeta } from "../api/invoke";

const LS_KEY = "webtoexe.skill.current";

export const useSkillsStore = defineStore("skills", {
  state: () => ({
    list: [] as SkillMeta[],
    /** 当前挂载的技能名（md 文件名，无扩展名）；空串表示不挂载 */
    current: (localStorage.getItem(LS_KEY) ?? "cpp_console") as string,
    /** 技能内容缓存：name -> md 全文 */
    contents: {} as Record<string, string>,
    loaded: false,
  }),
  getters: {
    /** 当前技能标题（下拉框兜底显示） */
    currentTitle(): string {
      const meta = this.list.find((s) => s.name === this.current);
      return meta?.title || this.current || "未挂载技能";
    },
    /** 拼到系统 Prompt 最前方的内容（未挂载/未加载时为空串） */
    promptPrefix(): string {
      if (!this.current) return "";
      return (this.contents[this.current] ?? "").trim();
    },
    /** 当前技能的目标语言：决定 write_code 落盘文件与构建流水线（html → H5 套壳 APK） */
    language(): "cpp" | "python" | "html" {
      const meta = this.list.find((s) => s.name === this.current);
      if (meta?.language === "python") return "python";
      if (meta?.language === "html") return "html";
      return "cpp";
    },
  },
  actions: {
    /** 启动时加载技能列表，并预热当前技能内容（幂等） */
    async ensure(): Promise<void> {
      if (this.loaded) return;
      this.loaded = true;
      try {
        this.list = await api.getSkills();
      } catch {
        this.list = [];
        return;
      }
      // 持久化的技能已被用户删除时，回退到第一个可用技能
      if (this.current && !this.list.some((s) => s.name === this.current)) {
        this.current = this.list[0]?.name ?? "";
      }
      if (this.current) await this.preload(this.current);
    },
    /** 预读某个技能内容进缓存 */
    async preload(name: string): Promise<void> {
      if (!name || this.contents[name]) return;
      try {
        this.contents[name] = await api.readSkill(name);
      } catch (e) {
        console.warn(`读取技能 ${name} 失败：${errMsg(e)}`);
      }
    },
    /** 切换当前技能并持久化；返回错误信息（成功为 null） */
    async select(name: string): Promise<string | null> {
      this.current = name;
      localStorage.setItem(LS_KEY, name);
      try {
        await this.preload(name);
        return null;
      } catch (e) {
        return errMsg(e);
      }
    },
    /** 刷新技能列表（导入 / 卸载后调用），保持 current 合法 */
    async refresh(): Promise<void> {
      try {
        this.list = await api.getSkills();
      } catch {
        return;
      }
      if (this.current && !this.list.some((s) => s.name === this.current)) {
        await this.select(this.list[0]?.name ?? "");
      }
    },
    /** 弹窗选 zip → 安装技能包；返回错误信息（成功/用户取消为 null） */
    async importPackage(): Promise<string | null> {
      const zipPath = await api.pickSkillPackage();
      if (!zipPath) return null; // 用户取消
      try {
        const meta = await api.installSkillPackage(zipPath);
        await this.refresh();
        await this.select(meta.name);
        return null;
      } catch (e) {
        return errMsg(e);
      }
    },
    /** 卸载技能（内置技能由后端拒绝）；返回错误信息（成功为 null） */
    async uninstall(name: string): Promise<string | null> {
      try {
        await api.uninstallSkill(name);
      } catch (e) {
        return errMsg(e);
      }
      delete this.contents[name];
      await this.refresh();
      return null;
    },
  },
});
