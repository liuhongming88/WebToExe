// 代码摄入 store：所有「把一段代码写入项目并编译」的入口都收敛到这里。
// 对话代码块、剪贴板监听、以及未来的内嵌网页注入，都调用 apply()。
// 模块二 · 支持两种输入：SEARCH/REPLACE 补丁文本 → Rust 精准替换；纯代码 → 老整份重写路径。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
// P0：编译失败 → 结构化诊断 → 读取报错行上下文 → 定点修复 Prompt
import { diagnoseFailure } from "./agentloop";
import { hasSearchReplace } from "./patchProtocol";
// 运行时才调用的循环引用（agent ↔ ingest）：仅函数体内使用 useAgentStore，模块顶层无依赖
import { useAgentStore } from "./agent";
import { useBuildStore } from "./build";
import { useLogStore } from "./log";
import { usePreviewStore } from "./preview";
import { useProblemsStore } from "./problems";
import { useProjectStore } from "./project";
import { useSkillsStore } from "./skills";

export type CodeSource = "chat" | "clipboard" | "webview";

export interface PendingCode {
  code: string;
  bytes: number;
  source: CodeSource;
}

export const useIngestStore = defineStore("ingest", {
  state: () => ({
    /** 待用户确认的代码（目前由剪贴板监听触发） */
    pending: null as PendingCode | null,
    applying: false,
  }),
  actions: {
    offer(code: string, source: CodeSource) {
      this.pending = { code, bytes: code.length, source };
    },
    dismiss() {
      this.pending = null;
    },
    /** 写入 <root>/src/main.cpp 并开始构建；label 用于版本历史（如「第 2 轮」）；返回给用户看的提示文案 */
    async apply(code: string, label?: string): Promise<string> {
      const project = useProjectStore();
      const build = useBuildStore();
      // 全自动兜底：没有目录时静默建项目，绝不再让用户去选目录后卡死
      if (!project.root) {
        const ok = await project.ensureAuto("");
        if (!ok) return "自动创建项目目录失败，请点左侧「切换项目」手动选择目录";
      }
      const root = project.root;
      if (!root) return "项目目录不可用：请点左侧「切换项目」手动选择目录";
      if (build.busy) return "构建进行中，请等当前任务结束后再试";

      this.applying = true;
      try {
        // 顶栏可能还是「待校验」：目录不存在就先拦下，别把代码写到不存在的路径
        if ((await project.validate()) === "unusable") {
          return `项目目录不可用：${project.errors[0] ?? "请重新选择项目目录"}`;
        }
        // 写入前自动备份当前 src/ 到历史版本（一键回滚的数据源）；
        // 首次写入项目为空时后端返回 HISTORY_EMPTY，静默跳过即可
        try {
          await api.saveCodeHistory(root, `写入前备份 · ${label ?? "手动"}`);
        } catch {
          // 无源码可备份：新项目首轮写入，不阻断
        }
        // 写入前技能已由「前置意图路由」（routeSkill）在发送需求时定好，这里绝不事后切换。
        // 历史教训：此前 ingest 用 adoptForCode 按代码内容嗅探技能，会把大屏/看板 HTML
        // 误判成 mobile_web → 错误打包成安卓 APK。技能必须在落盘前定好（见 agent.routeSkill）。
        const skills = useSkillsStore();
        // 物理绝缘：先清掉 src/ 里其它语言的残留源码（原文件备份到 .wte-backup/），
        // 否则会让 g++ 去编 Python 项目。dist/ 的历史产物不再清空（D8：绝不误删用户旧 exe）。
        const prep = await api.prepareProjectSrc(root, skills.language);
        if (prep.removed > 0) {
          useLogStore().push(
            "SYS",
            `已清理 ${prep.removed} 个旧语言残留源码（已备份到 .wte-backup/），本项目只保留「${skills.currentTitle}」`,
            "warn",
          );
        }
        // 挂载 python.md 技能时写入 src/main.py，否则写入 src/main.cpp
        const r = await api.writeCode(root, code, skills.language);
        // 【硬性时序】落盘必须先成功，才允许触发编译：
        // 后端没有返回任何源码文件 → 立即报错返回，绝不调用 build.start（否则必然 PROJECT_NO_SOURCE）
        if (!r.entryPath || !r.files?.length) {
          return "写入失败：后端未返回任何源码文件，已取消编译";
        }
        // 落盘前的本地物理兜底（如 MinGW 宽字符 L"" 自动去 L）：全程无 AI、无手动操作
        if (r.fixes?.length) {
          for (const msg of r.fixes) {
            // tag 已渲染为 [SYS]，正文不再重复前缀
            useLogStore().push("SYS", `已自动修复 MinGW 宽字符兼容问题：${msg}`, "ok");
          }
        }
        if (r.diff) {
          // Diff 增量：预览展示打补丁后的完整源码，REPLACE 行做绿色高亮
          usePreviewStore().setPatched(r.diff.newCode, label, {
            applied: r.diff.applied,
            addedLines: r.diff.addedLines,
          });
        } else {
          usePreviewStore().set(code, label);
        }
        await project.validate(); // 写入后刷新顶栏 chip（空 src/ → 有效）
        // 语言错配门禁：技能声明 C++，网页 AI 却吐了 Python → 后端按内容嗅探落成了 main.py，
        // 旧逻辑继续按 C++ 校验 src/，必然 0 个 .cpp → 反复「写入后仍未检测到 C++ 源码」死循环，
        // 而且打回语没点明「你输出的是 Python」，网页 AI 每轮照旧给 Python。这里直接点名纠正。
        const writtenLower = r.entryPath.toLowerCase();
        const wrotePy = writtenLower.endsWith(".py");
        const wroteCpp = /\.(cpp|cc|cxx|c)$/.test(writtenLower);
        if (skills.language !== "python" && skills.language !== "html" && wrotePy && !wroteCpp) {
          const agent = useAgentStore();
          await agent.rejectToWeb(
            [
              "【语言错配】你输出的是 Python 代码，本项目按 C++ 技能构建，已落盘为 src/main.py，g++ 无法编译。",
              "请立刻改为输出完整可编译的 C++17 源码：只给一个 ```cpp 代码块，必须含 #include 与 int main()，",
              "纯 Win32 控制台 / Win32 API（禁止 Qt、禁止第三方库），全局用 char*/printf 或 std::cout，不要用 Python 语法。",
            ].join("\n"),
            "语言错配打回",
          );
          return "AI 返回了 Python 代码（与 C++ 技能不匹配），已打回 AI 重写为 C++";
        }
        if (r.selfUpdate) {
          // 自举写入：目标就是平台自身源码，不崩溃；提示生效方式
          useLogStore().push(
            "SYS",
            "已写入平台自身源码目录：前端改动会热重载，Rust 端改动需重启平台（结束 dev 后重新执行 npx tauri dev）",
            "warn",
          );
        }
        // 二次确认：src/ 下必须真的能看到源码文件（C++ 项目），
        // 防止「接口报告写成功、实际磁盘没有源码」→ 编译端报 PROJECT_NO_SOURCE
        if (skills.language !== "python" && skills.language !== "html") {
          const check = await api.validateCppProject(root);
          if (!check.entry_files.length) {
            return "写入后 src/ 下仍未检测到 C++ 源码文件，已取消编译（避免 PROJECT_NO_SOURCE）";
          }
          // M2 语法预检门禁：g++ -fsyntax-only 快检（<1s），确定语法错误直接打回网页 AI 重写，
          // 绝不浪费一整轮全量构建（finish 后强制验证的门禁哲学）。
          // 工具链异常/超时一律放行（checked=0），门禁自身绝不卡死编译流水线。
          try {
            const gate = await api.syntaxCheck(root);
            if (gate.checked > 0 && !gate.ok) {
              const bad = gate.files.filter((f) => !f.ok);
              useLogStore().push(
                "AGENT",
                `⛔ 语法预检未过（${gate.checked} 个文件，${gate.duration_ms}ms）：${bad
                  .map((f) => f.file)
                  .join("、")} 存在确定语法错误，跳过全量构建直接打回 AI 重写`,
                "warn",
              );
              // 把语法错误打回给网页 AI（复用 agent 的打回通道，带熔断保护）
              const agent = useAgentStore();
              const detail = bad
                .map((f) => `【${f.file}】\n${f.errors.join("\n")}`)
                .join("\n\n");
              // P0：错误结构化。把每文件错误行拼成统一 stderr 交给诊断器，
              // 读到出错行上下文后生成「分类 + 行列 + 定点规则」的修复指令；
              // 解析失败（无结构化诊断）时自动回退到原始错误明细。
              const rawError = bad
                .flatMap((f) =>
                  f.errors.length
                    ? f.errors.map((e) => (e.includes(f.file) ? e : `${f.file}: ${e}`))
                    : [`${f.file}: error: 语法检查未通过（无详细 stderr）`],
                )
                .join("\n");
              // P0-2 诊断面板：语法预检失败也同步进问题列表（可点击定位）
              useProblemsStore().setFromText(root, rawError);
              const diagnosis = await diagnoseFailure({
                errorText: rawError,
                ctx: { root, language: "cpp" },
                language: "cpp",
                previousFingerprints: agent.diagFingerprints,
              });
              // 语法门禁与编译失败共用一份指纹历史：同一错误再次出现时，下一轮 Prompt 会强制换路径。
              if (diagnosis.fingerprint && diagnosis.fingerprint !== "unknown") {
                agent.diagFingerprints = [...agent.diagFingerprints.slice(-3), diagnosis.fingerprint];
              }
              await agent.rejectToWeb(
                [
                  "【编译失败（语法预检）】以下文件存在确定语法错误，未进入编译流程：",
                  diagnosis.repairPrompt || detail,
                  "请按上述定点规则修正后，重新输出完整代码块。",
                ].join("\n"),
                "语法预检门禁",
              );
              return "语法预检未通过，已打回 AI 重写（未消耗全量构建）";
            }
            if (gate.checked > 0) {
              useLogStore().push(
                "AGENT",
                `✓ 语法预检通过（${gate.checked} 个文件，${gate.duration_ms}ms）`,
                "ok",
              );
            }
          } catch {
            // 门禁自身故障绝不阻塞主流程：直接放行进入全量构建
          }
        }
        await build.start(root);
        if (build.startError) return build.startError;
        const totalBytes = r.files.reduce((a, f) => a + f.bytes, 0);
        const fileList = r.files.map((f) => f.path.split(/[\\/]/).pop()).join(", ");
        const entry = r.entryPath.split(/[\\/]/).pop();
        const header = r.diff
          ? `已应用补丁 ${r.diff.applied} 处（${entry}），已开始构建`
          : r.files.length > 1
            ? `已写入 ${r.files.length} 个文件（共 ${(totalBytes / 1024).toFixed(1)} KB）：${fileList}，入口 ${entry}`
            : `已写入 ${r.entryPath}（${totalBytes} B），已开始构建`;
        const bak = r.backup
          ? `；旧版入口文件已备份为 ${r.backup.split(/[\\/]/).pop()}`
          : "";
        return header + bak;
      } catch (e) {
        // Diff 补丁没命中本地文件：带上固定前缀，让 agent 自动降级为「输出完整代码」
        if ((e as { code?: string } | null)?.code === "DIFF_FALLBACK_FULL") {
          return `补丁未能应用：${errMsg(e)}`;
        }
        // 【D1 语言一致性闭环】技能声明的语言与抓到代码的内容语言不一致时，后端拒绝落盘
        // （LANG_MISMATCH）。这里直接把定点纠错打回网页 AI：点明「输出/落盘的文件名和语言
        // 不匹配 + 必须保存为哪个入口」，而不是让 C++ 门禁在 src/ 没有 .cpp 上空转 3 次熔断。
        if ((e as { code?: string } | null)?.code === "LANG_MISMATCH") {
          const msg = errMsg(e);
          const detail = String((e as { detail?: string } | null)?.detail ?? "");
          const detected =
            /detected=([a-z]+)/.exec(detail)?.[1] ?? /内容是\s*([a-z]+)/.exec(msg)?.[1] ?? "其它语言";
          const wantFile =
            /want=([^;\s]+)/.exec(detail)?.[1] ??
            (/入口\s*(src\/[A-Za-z0-9_.-]+)/.exec(msg)?.[1] || "");
          const sk = useSkillsStore();
          const langName =
            sk.language === "python" ? "纯 Python" : sk.language === "html" ? "纯 HTML" : "纯 C++";
          const fence = sk.language === "python" ? "python" : sk.language === "html" ? "html" : "cpp";
          const entry =
            wantFile ||
            (sk.language === "python"
              ? "src/main.py"
              : sk.language === "html"
                ? "src/index.html"
                : "src/main.cpp");
          const prompt = [
            `【语言错配】你刚才输出/落盘的文件名和语言不匹配：本轮要求 ${langName}（入口 ${entry}），实际抓到的内容是 ${detected}。`,
            `请必须输出纯 ${langName === "纯 C++" ? "C++" : langName.replace("纯 ", "")} 代码，只给一个 \`\`\`${fence} 代码块，保存为 ${entry}；`,
            "不要输出 HTML 文档、不要复用上一轮残留的代码、不要解释、不要省略。",
          ].join("\n");
          try {
            // 复用统一的打回通道（含熔断计数 + 网页输入框残留自愈）
            await useAgentStore().rejectToWeb(prompt, "语言错配打回");
          } catch {
            /* 打回通道异常不阻断：下方返回文案仍会提示用户手动重发 */
          }
          return `语言错配已拦截（抓到的不是 ${langName}），未写盘、未编译，已打回网页 AI 要求重写为 ${entry}`;
        }
        return errMsg(e);
      } finally {
        this.applying = false;
      }
    },
  },
});
