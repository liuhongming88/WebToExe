// 技能选择器共用口径（控制坞 / 指令控制台两个宿主都用这一份，避免两处筛选规则分叉）。
//
// 为什么要有：技能库已经不止十几个——内置散装 md + 安装的技能包 + 外部只读技能目录，
// 一旦把 dev-expert-pro 这类多文件包装进来，下拉要滚好几屏才能看到目标；
// 而技能卡片真正有用的第二字段是版本号，列表里不显示就得右键才能知道装的是哪一版。
import { computed, ref, type Ref } from "vue";
import type { SkillMeta } from "../api/invoke";

/** 关键词切词：空格分隔、去空、统一小写（"鸿蒙 ArkUI" 两个词都要命中）。 */
function tokens(keyword: string): string[] {
  return keyword.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** 单条技能的匹配面：标题 / id / 描述（描述留在里面是为了 "鸿蒙" 这种只写在描述里的能搜到）。 */
function haystack(s: SkillMeta): string {
  return `${s.title}\n${s.name}\n${s.description ?? ""}`.toLowerCase();
}

/** 纯函数：关键词为空返回全量（保持原顺序）；否则每个词都命中才算（AND 语义）。 */
export function filterSkills(list: SkillMeta[], keyword: string): SkillMeta[] {
  const ks = tokens(keyword);
  if (!ks.length) return list.slice();
  return list.filter((s) => {
    const hay = haystack(s);
    return ks.every((k) => hay.includes(k));
  });
}

/** 列表右侧版本标签：内置散装 md 没有版本概念（packaged=false），返回空串不占位。 */
export function skillVersionLabel(s: SkillMeta): string {
  if (!s.packaged) return "";
  return s.version ? `v${s.version}` : "";
}

/** 宿主共用的响应式壳子：一个关键词 ref + 一个过滤后的列表。 */
export function useSkillPicker(list: Ref<SkillMeta[]>) {
  const keyword = ref("");
  const filtered = computed(() => filterSkills(list.value, keyword.value));
  return { keyword, filtered };
}
