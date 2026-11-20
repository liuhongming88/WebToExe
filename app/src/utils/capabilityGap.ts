// 能力缺口识别（V8.3）：把「工具报错」翻译成「该去装什么、用什么工具装」。
//
// 背景：平台已经有四条「查找 + 安装」通道——
//   ① check_env / install_env：工具链（mingw / node / python / qt）与白名单依赖库
//   ② auto_install_exe：本机已安装的 exe 封装成插件
//   ③ scavenge_skill：GitHub 搜开源 CLI → 黄卡允许 → 装 → 热重载 → 续跑
//   ④ dsh_market_search：插件市场 1200+ 条目 / MCP 一键接入
//
// 但实测里它们经常「白装」：命令报「不是内部或外部命令」后，模型直接走诚实失败，
// 不知道可以调上面四个通道。本模块只做一件事——把报错文本判成缺口类型，
// 生成一条明确的下一步指令，由 toolLoop 推给模型（推一次、同实体不重复），
// 让「意图 → 执行 → 撞墙 → 自己找 → 自己装 → 继续执行」真正闭环。
//
// 不开裸 shell：一律走既有受控工具，安装能力不越过平台的安全边界。

export type GapKind =
  | "missing_command"
  | "missing_python_module"
  | "missing_node_module"
  | "missing_toolchain"
  | "registry_not_found"
  | "none";

export interface CapabilityGap {
  kind: GapKind;
  /** 缺的实体：命令名 / 模块名 / 工具链 id */
  entity: string;
  /** 给模型的下一步指令（含具体工具名与参数形态） */
  directive: string;
  /** 建议的 install_env 目标（如 lib:qt / toolchain:mingw） */
  target?: string;
  /** 建议的搜索关键字（scavenge / auto_install_exe 用） */
  keyword?: string;
}

/** 工具链命令 → install_env 的 toolchain id（与后端 envScan 口径一致） */
const TOOLCHAIN_MAP: Record<string, string> = {
  gcc: "mingw",
  "g++": "mingw",
  "g++-14": "mingw",
  mingw32: "mingw",
  "x86_64-w64-mingw32-gcc": "mingw",
  make: "mingw",
  cmake: "mingw",
  node: "node",
  npm: "node",
  npx: "node",
  python: "python",
  python3: "python",
  pip: "python",
  pip3: "python",
  pyinstaller: "python",
};

const NONE: CapabilityGap = {
  kind: "none",
  entity: "",
  directive: "",
};

function make(
  kind: GapKind,
  entity: string,
  directive: string,
  extra: Partial<CapabilityGap> = {},
): CapabilityGap {
  return { kind, entity, directive, ...extra };
}

/**
 * 从报错文本识别能力缺口。识别不出来返回 kind="none"（调用方不得编造缺口）。
 * 只认确定性特征：宁可漏判，也不要把普通编译错误误判成「缺工具」。
 */
export function detectCapabilityGap(text: string): CapabilityGap {
  const raw = (text ?? "").trim();
  if (!raw) return NONE;

  // ① Windows：'xxx' 不是内部或外部命令
  const winCmd = raw.match(/['"`]?([^'"`\r\n]+?)['"`]?\s*不是内部或外部命令/);
  // ② cmd / powershell 英文同义
  const winEn = raw.match(/['"`]?([^'"`\r\n]+?)['"`]?\s+is not recognized as an internal or external command/i);
  // ③ POSIX：command not found（两种形态：`bash: ffmpeg: command not found` / `command not found: ffmpeg`）
  const posix =
    raw.match(/([^\s:]+):\s+command not found/i) || raw.match(/command not found:\s*([^\s,;]+)/i);
  const cmdEntity = (winCmd?.[1] ?? winEn?.[1] ?? posix?.[1] ?? "").trim().replace(/^['"`]|['"`]$/g, "");
  if (cmdEntity) {
    const base = cmdEntity.split(/[\\/]/).pop()?.replace(/\.exe$/i, "").toLowerCase() ?? cmdEntity.toLowerCase();
    const tc = TOOLCHAIN_MAP[base];
    if (tc) {
      return make(
        "missing_toolchain",
        base,
        `检测到工具链「${base}」缺失。请先调用 check_env 确认缺项，再调用 install_env({ target: "toolchain:${tc}" }) 安装；` +
          `装完重新 check_env 确认 present 后再重试原命令。不要直接放弃。`,
        { target: `toolchain:${tc}`, keyword: base },
      );
    }
    return make(
      "missing_command",
      base,
      `检测到本机没有可执行程序「${base}」。按顺序自救：` +
        `① 调 auto_install_exe({ keyword: "${base}" }) 看本机是否已装、能直接封装；` +
        `② 调 check_env 看是否属于可静默安装的工具链；` +
        `③ 都不是就调 scavenge_skill({ keyword: "${base} cli", task: "当前任务" }) 去 GitHub 找替代并请示安装。` +
        `禁止在未尝试上述三步前直接判失败。`,
      { keyword: base },
    );
  }

  // ④ Python 模块缺失（两种形态：带 ModuleNotFoundError 前缀 / 单独 No module named）
  const pyMod =
    raw.match(/ModuleNotFoundError:\s*No module named ['"]?([A-Za-z0-9_.\-]+)/) ||
    raw.match(/No module named ['"]?([A-Za-z0-9_.\-]+)/);
  if (pyMod) {
    const mod = pyMod[1].split(".")[0];
    return make(
      "missing_python_module",
      mod,
      `检测到 Python 模块「${mod}」缺失。按顺序自救：` +
        `① 调 check_env({ lib: "${mod}" }) 看是否属于内置可部署依赖；` +
        `② 属于就用 install_env({ target: "lib:${mod}" }) 静默安装；` +
        `③ 不属于就调 scavenge_skill({ keyword: "${mod} python cli" }) 找可安装替代；` +
        `④ 都不行改用不依赖该模块的实现（例如纯 C++ / 纯 HTML 方案），不要卡死。`,
      { target: `lib:${mod}`, keyword: mod },
    );
  }

  // ⑤ Node 模块缺失
  const nodeMod = raw.match(/Cannot find module ['"]([^'"]+)['"]/);
  if (nodeMod) {
    const mod = nodeMod[1];
    return make(
      "missing_node_module",
      mod,
      `检测到 Node 模块「${mod}」缺失。先调 dsh_market_search({ keyword: "${mod}" }) 看市场里是否有现成插件；` +
        `没有就调 scavenge_skill({ keyword: "${mod}" }) 找可安装替代；仍不行则改用不依赖它的实现。`,
      { keyword: mod },
    );
  }

  // ⑥ npm 404：不是缺依赖，是包名/版本写错
  if (/npm\s+ERR!.*(404|ETARGET)/i.test(raw) || /is not in this registry/i.test(raw)) {
    const cand = raw.match(/'([^']+)' is not in this registry/i) || raw.match(/No matching version found for ([^\s.]+)/i);
    const entity = (cand?.[1] ?? "该包").trim();
    return make(
      "registry_not_found",
      entity,
      `「${entity}」在 registry 里不存在（404 / 无匹配版本）：这不是环境缺失，是包名或版本写错。` +
        `请先用 dsh_market_search 或 wte_fetch 核实真实包名与版本，不要反复重试同一个不存在的名字。`,
      { keyword: entity },
    );
  }

  // ⑦ 中文泛化的「未找到 / 找不到」
  const zhMissing = raw.match(/找不到(?:程序|命令|可执行文件)?[「"']([^」"']+)[」"']/) || raw.match(/未找到[「"']([^」"']+)[」"']/);
  if (zhMissing) {
    const entity = zhMissing[1].trim();
    return make(
      "missing_command",
      entity,
      `检测到「${entity}」不可用。先 auto_install_exe({ keyword: "${entity}" }) 查本机已装程序，` +
        `再 check_env 看是否可静默安装，最后 scavenge_skill 找替代；不要直接判失败。`,
      { keyword: entity },
    );
  }

  return NONE;
}

/** 缺口 → 推给模型的一条补充指令（toolLoop 用） */
export function gapNudge(gap: CapabilityGap, opts?: { allowInstall?: boolean }): string {
  if (gap.kind === "none") return "";
  // 专业模式（平台不交互、不装插件）：不许把模型导向 dsh_market_search / scavenge_skill，
  // 否则模型会去调一个不在工具清单里的工具，白烧轮次。
  if (opts?.allowInstall === false) {
    return [
      `【能力缺口自动补位】本机缺少「${gap.entity}」相关能力（${gapLogLine(gap)}）。`,
      "当前为专业模式，平台不安装任何插件/技能，请按序自救：",
      "① 先调 check_env 查本机可静默安装的项，能装就装；",
      "② 用工程内已有依赖或纯标准库改写实现，绕开该缺口；",
      "③ 确实无法绕开时，如实说明缺的是什么，并在总结里建议「切到开发者模式安装」。",
      "禁止原地重试同一命令，禁止编造结果糊弄。",
    ].join("\n");
  }
  return [
    `【能力缺口自动补位】${gap.directive}`,
    "补位完成（工具返回 installed / ok:true）后，请立即重试刚才失败的那一步，然后继续原任务；",
    "补位被拒绝或确实无替代方案时，再按诚实失败收尾，并说明缺的是什么、已尝试哪几条路。",
    "禁止在未尝试上述补位路径前，直接判定任务失败或改用假数据糊弄。",
  ].join("\n");
}

/** 给用户的短说明（日志/终端用，避免用户以为平台在乱装东西） */
export function gapLogLine(gap: CapabilityGap): string {
  if (gap.kind === "none") return "";
  const label: Record<GapKind, string> = {
    missing_command: "缺可执行程序",
    missing_python_module: "缺 Python 模块",
    missing_node_module: "缺 Node 模块",
    missing_toolchain: "缺工具链",
    registry_not_found: "包名不存在",
    none: "",
  };
  return `能力缺口（${label[gap.kind]}）：${gap.entity}`;
}
