// 军火库解析器 · 全量回归（冻结交付验证）
// 覆盖：真实条目 / 空 name / 列表字段 / 空输入 / 标量后跟列表 / 批量
import { parseFlatYaml, parseArmoryEntry, parseArmoryEntries } from "./parse-armory.mjs";

let pass = 0, fail = 0;
function check(label, cond, detail) {
  if (cond) { pass++; console.log("  PASS  " + label); }
  else { fail++; console.log("  FAIL  " + label + (detail ? "  → " + JSON.stringify(detail) : "")); }
}

// ---- 1. 真实条目 0 A.D. ----
const real = `name: 0 A.D.
website_url: https://play0ad.com/
description: Cross-platform real-time strategy game of ancient warfare.
licenses: [MIT, GPL-2.0, Zlib]
platforms: [C++, C, deb]
tags: [Games]
source_code_url: https://gitea.wildfiregames.com/0ad/0ad
`;
console.log("== 1. 真实条目 0 A.D. ==");
const e1 = parseArmoryEntry(real, "0-a.d..yml");
check("非空", !!e1);
check("name", e1.name === "0 A.D.", e1 && e1.name);
check("category=Games", e1.category === "Games", e1 && e1.category);
check("license 拼接", e1.license === "MIT, GPL-2.0, Zlib", e1 && e1.license);
check("tech_stack 拼接", e1.tech_stack === "C++, C, deb", e1 && e1.tech_stack);
check("source_url 优先 source_code_url", e1.source_url === "https://gitea.wildfiregames.com/0ad/0ad", e1 && e1.source_url);

// ---- 2. 空 name → null ----
console.log("== 2. 空 name ==");
const e2 = parseArmoryEntry("name:\ndescription: foo\n", "empty-name.yml");
check("无 name 返回 null", e2 === null, e2);

// ---- 3. 列表字段为标量（畸形宽容） ----
console.log("== 3. 列表字段标量 ==");
const e3 = parseArmoryEntry("name: X\ntags: Games\nlicenses: MIT\nplatforms: C\n", "scalar-list.yml");
check("tags 标量→列表", e3.category === "Games", e3 && e3.category);
check("licenses 标量→列表", e3.license === "MIT", e3 && e3.license);

// ---- 4. 空输入 ----
console.log("== 4. 空输入 ==");
const e4 = parseArmoryEntry("");
check("空文本 → null", e4 === null, e4);
check("空对象 flat 不崩", typeof parseFlatYaml("") === "object");

// ---- 5. 标量后跟列表项（宽容转数组） ----
console.log("== 5. 标量后跟列表 ==");
const e5 = parseArmoryEntry("name: Y\ntags: A\n  - B\n  - C\n", "mixed.yml");
check("name=Y", e5.name === "Y", e5 && e5.name);
check("tags 转数组 B,C", e5.category === "B, C", e5 && e5.category);

// ---- 6. 批量 ----
console.log("== 6. 批量 ==");
const batch = parseArmoryEntries([
  { file: "a.yml", text: "name: Alpha\ntags: [A]\n" },
  { file: "b.yml", text: "name: Beta\nlicenses: [X]\n" },
  { file: "bad.yml", text: "name:\n" }, // 无效 → 跳过
]);
check("批量 2 有效", batch.length === 2, batch && batch.length);
check("批量首条", batch[0] && batch[0].name === "Alpha" && batch[0].category === "A", batch[0]);
check("批量跳过无效", batch[1] && batch[1].name === "Beta", batch[1]);

// ---- 7. 注释 / URL 含 # ----
console.log("== 7. 注释处理 ==");
const e7 = parseArmoryEntry("name: Z # 注释\nwebsite_url: https://x.com/a#frag\n", "comment.yml");
check("name 去注释", e7.name === "Z", e7 && e7.name);
check("URL 保留 #fragment", e7.source_url === "https://x.com/a#frag", e7 && e7.source_url);

console.log(`\n=== 回归结果: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} 项 ===`);
process.exit(fail === 0 ? 0 : 1);
