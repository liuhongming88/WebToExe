// 👦 儿童模式（极简模式）：把平台变成「自然语言版 Scratch」。
// 开启后隐藏执行日志 / 代码预览等硬核面板，主界面只剩大输入框 + 游戏大厅。
// 同时自动锁定 Win32 GUI 技能：孩子做出来的东西必须是图形窗口，绝不弹控制台黑框。
import { defineStore } from "pinia";
import { api } from "../api/invoke";
import { useSkillsStore } from "./skills";

const LS_KEY = "webtoexe.kidmode.enabled";
/** 进入儿童模式前的大人技能，退出时还原 */
const LS_PREV_SKILL = "webtoexe.kidmode.prevSkill";
/** 儿童模式强制使用的 GUI 技能（内置技能，必定存在） */
const KID_SKILL = "cpp_gui";

export const useKidmodeStore = defineStore("kidmode", {
  state: () => ({
    enabled: localStorage.getItem(LS_KEY) === "1",
  }),
  actions: {
    async toggle(): Promise<void> {
      await this.set(!this.enabled);
    },
    async set(on: boolean): Promise<void> {
      this.enabled = on;
      localStorage.setItem(LS_KEY, on ? "1" : "0");
      // 窗口 / 任务栏图标跟着切换：儿童模式 = 粉紫魔法猫，正常模式 = 蓝色 W
      void api.setAppIcon(on);
      const skills = useSkillsStore();
      await skills.ensure();
      if (on) {
        // 锁定 GUI 技能并记住之前的技能；本来就在用 GUI 技能时无需记忆
        if (skills.current !== KID_SKILL && skills.list.some((s) => s.name === KID_SKILL)) {
          localStorage.setItem(LS_PREV_SKILL, skills.current);
        } else {
          // 已在 GUI 技能：清掉上次遗留的记忆，避免退出时还原成上一个会话的旧技能
          localStorage.removeItem(LS_PREV_SKILL);
        }
        // select 会切到手动模式：儿童模式绝不走自动识别，避免孩子做出控制台黑框
        if (skills.list.some((s) => s.name === KID_SKILL)) await skills.select(KID_SKILL);
      } else {
        const prev = localStorage.getItem(LS_PREV_SKILL);
        localStorage.removeItem(LS_PREV_SKILL);
        if (prev && prev !== skills.current && skills.list.some((s) => s.name === prev)) {
          await skills.select(prev);
        } else {
          // 没有需要还原的技能：退回默认的「✨ 自动识别」
          skills.selectAuto();
        }
      }
    },
  },
});
