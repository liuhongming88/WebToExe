/**
 * @Security 安全审查扫描器（出包前源码扫描）
 *
 * **行级启发式证伪**逻辑（注意：无跨文件调用点/数据流分析，不做死代码反证）：
 *   ① 攻击者（Attacker）：规则表逐行匹配，命中给出该类风险的固定主张（claim 是规则级文案，非真实路径追踪）；
 *   ② 防守者（Defender）：三个行级谓词反证 —— 是否只是注释/文档、是否测试/示例文件、
 *      hardcoded-secret 命中的「值片段」是否为占位符（只对值判，不看整行其它内容）；
 *   ③ 仲裁（Judge）：无反证 → confirmed；一条弱反证 → needs_review；注释或两条以上反证 → refuted。
 * 只有 critical 且 confirmed 的才置 blocked=true（出包前拦截）。
 *
 * 纯函数、零依赖，便于单测与在任意链路（写盘后 / 编译前 / 打包前）调用。
 */

export type SecurityLevel = "critical" | "high" | "medium";
export type SecurityVerdict = "confirmed" | "needs_review" | "refuted";

export interface SecurityFinding {
  rule: string;
  level: SecurityLevel;
  file: string;
  line: number;
  /** 命中的一行源码（已截断） */
  snippet: string;
  /** 攻击者主张：可复现的攻击路径 */
  claim: string;
  /** 防守者反证：为什么可能不是真漏洞 */
  refute: string;
  verdict: SecurityVerdict;
  /** 最小修复建议 */
  fix: string;
}

export interface SecurityScanResult {
  /** 实际扫描的文件数 */
  scannedFiles: number;
  /** 扫描的源码总行数 */
  scannedLines: number;
  findings: SecurityFinding[];
  /** 是否存在 critical 且 confirmed 的漏洞（出包前应拦截） */
  blocked: boolean;
  /** 给日志/模型看的一句话摘要 */
  summary: string;
}

interface Rule {
  id: string;
  level: SecurityLevel;
  /** 行级匹配 */
  test: RegExp;
  claim: string;
  fix: string;
  /** 若该规则能从命中里捕获「被怀疑的值」（捕获组序号），占位符反证只对该值片段判定 */
  valueGroup?: number;
  /**
   * 跨行窗口匹配（P2-6，仅拼接/插值类规则启用）：增强补报，不替换行级。
   * 同一表达式的「危险调用」与「拼接/插值特征」分处多行时，行级正则抓不到；
   * 用本正则跨行补报，且仅当锚点行调用未闭合时才报（防误报无关后续行的 `+`）。
   */
  multilineTest?: RegExp;
  /** 定位跨行命中行号用的锚点（危险调用 / 危险关键字前缀） */
  anchor?: RegExp;
}

/** 拼接/格式化/插值特征：字符串 `+` 拼接、Python `%`/f-string、JS 模板字符串 `${}` */
const CONCAT_OR_INTERP = String.raw`(?:\+\s*(?:["'\x60]|\w)|["'\x60]\s*\+|%\s*(?:\w|\()|%[sdf]|f["']|\bf["']|\$\{)`;

/** 规则表：只放「明显注入」类，避免误报满天飞 */
const RULES: Rule[] = [
  {
    id: "hardcoded-secret",
    level: "critical",
    // 值字符集补 `.`（JWT / 带点 base64 凭据，P2-5）；捕获组 2 = 被怀疑的值，供占位符反证精确判定
    test: /(api[_-]?key|secret|access[_-]?token|private[_-]?key|password|passwd)\s*[:=]\s*["'`]([A-Za-z0-9_\-+/=.]{16,})["'`]/i,
    claim: "源码里硬编码了密钥/口令，任何拿到源码或构建产物的人都能直接复用凭据",
    fix: "改为从环境变量或平台保险箱读取（如 process.env.X / os.environ.get），并把已泄露的凭据立刻轮换",
    valueGroup: 2,
  },
  {
    id: "dynamic-eval",
    level: "critical",
    test: /\b(eval|new\s+Function)\s*\(|\bexec\s*\(\s*(?:input|request|args|payload|req\.)/i,
    claim: "把外部输入交给 eval/exec 执行，攻击者可构造任意代码在宿主环境执行",
    fix: "禁止对不可信输入求值；改为白名单映射表或解析成结构化数据后按类型分派",
  },
  {
    id: "shell-injection",
    level: "critical",
    // 旧写法 [+%f] 是字符类（+ / % / 字母 f），漏掉模板字符串 ${} 与 f-string；改为明确的拼接/格式化/插值特征
    test: new RegExp(String.raw`(os\.system\s*\(|subprocess\.\w+\([^)]*shell\s*=\s*True|Runtime\.getRuntime\(\)\.exec\s*\(|child_process\.exec\s*\()[^\n]*` + CONCAT_OR_INTERP, "i"),
    claim: "命令字符串由变量/插值拼接而成，攻击者可注入 ; | && 等分隔符执行任意命令",
    fix: "改用参数数组形式调用（execFile / spawn / subprocess list 形式），并对参数做白名单校验",
    multilineTest: new RegExp(
      String.raw`(os\.system\s*\(|subprocess\.\w+\([^)]*shell\s*=\s*True|Runtime\.getRuntime\(\)\.exec\s*\(|child_process\.exec\s*\()[\s\S]{0,240}?` + CONCAT_OR_INTERP,
      "i",
    ),
    anchor: /(os\.system\s*\(|subprocess\.\w+\(|Runtime\.getRuntime\(\)\.exec\s*\(|child_process\.exec\s*\()/i,
  },
  {
    id: "sql-concat",
    level: "high",
    test: /\b(select|insert|update|delete)\b[^\n]{0,120}?(?:["'`]\s*\+|\+\s*["'`]|\$\{)/i,
    claim: "SQL 由字符串拼接/插值构造，攻击者可通过输入闭合引号实现注入",
    fix: "改用参数化查询（占位符 + 绑定参数），不要拼接任何用户可控值",
    multilineTest: new RegExp(String.raw`\b(select|insert|update|delete)\b[\s\S]{0,240}?(?:["'\x60]\s*\+|\+\s*["'\x60]|\$\{)`, "i"),
    anchor: /\b(select|insert|update|delete)\b/i,
  },
  {
    id: "xss-innerhtml",
    level: "high",
    test: /\.innerHTML\s*=|\bv-html\s*=|\bdangerouslySetInnerHTML\b|document\.write\s*\(/,
    claim: "把动态内容写进 innerHTML / v-html，攻击者可注入脚本执行（存储型或反射型 XSS）",
    fix: "改用 textContent / 属性绑定；确需 HTML 时先做白名单过滤（如 DOMPurify）",
  },
  {
    id: "path-traversal",
    level: "high",
    test: new RegExp(String.raw`(path\.join|Path\(|readFile|writeFile|sendFile|open\s*\()[^\n]*` + CONCAT_OR_INTERP + String.raw`[^\n]{0,40}(?:input|request|args|params|query|filename)`, "i"),
    claim: "文件路径由外部输入拼接，攻击者可用 ../ 跳出目录读写任意文件",
    fix: "对拼出的路径做 realpath / 目录前缀校验，拒绝越出允许根目录的路径",
    multilineTest: new RegExp(
      String.raw`(path\.join|Path\(|readFile|writeFile|sendFile|open\s*\()[\s\S]{0,240}?` + CONCAT_OR_INTERP + String.raw`[\s\S]{0,80}(?:input|request|args|params|query|filename)`,
      "i",
    ),
    anchor: /(path\.join|Path\(|readFile|writeFile|sendFile|open\s*\()/i,
  },
  {
    id: "unsafe-deserialize",
    level: "high",
    test: /\bpickle\.loads\s*\(|\byaml\.load\s*\((?![^\n]*SafeLoader)|\bunserialize\s*\(/,
    claim: "对不可信数据做反序列化，攻击者可构造恶意对象触发任意代码执行",
    fix: "改用 JSON 等安全格式；yaml 必须 SafeLoader；pickle 只处理自己产出且校验过签名的数据",
  },
  {
    id: "insecure-http",
    level: "medium",
    test: /http:\/\/[^\s"'`]*\b(?:token|auth|login|password|secret)|\bverify\s*=\s*False\b|rejectUnauthorized\s*:\s*false/i,
    claim: "敏感信息走明文 http 或关闭证书校验，可被中间人窃取/篡改",
    fix: "改用 https 并保持证书校验；自签场景改用固定指纹校验",
  },
];

/** 该行是否只是注释/文档（防守者反证第一层） */
function isCommentLike(line: string): boolean {
  const t = line.trim();
  return (
    t.startsWith("//") ||
    t.startsWith("#") ||
    t.startsWith("/*") ||
    t.startsWith("*") ||
    t.startsWith("<!--") ||
    t.startsWith("--")
  );
}

/**
 * 命中的「值片段」是否为占位符（防守者反证第二层：不是真凭据）。
 * 根因修复（P1-1）：只对 valueGroup 捕获到的值判定，不看整行其它内容。
 * 旧实现对整行 test()，同行出现 process.env / <div> / ${...} / TODO 就把真密钥洗白；
 * 而 JSX、模板插值、环境变量引用恰恰是危险代码常见形态，本不该当反证。
 */
function looksLikePlaceholderValue(value: string): boolean {
  if (!value) return false;
  return /(your[_-]?(?:key|api|token|secret|password)|placeholder|dummy|changeme|redacted|sample|example|xxx+|\bTODO\b)/i.test(
    value,
  );
}

/** 测试/示例文件里的命中默认降级为 needs_review（不阻断出包） */
function isTestLikePath(p: string): boolean {
  return /(^|[\\/])(tests?|spec|__tests__|examples?|docs?|mock)[\\/]|\.(test|spec)\.|_test\.(py|cpp|rs)/i.test(p);
}

/**
 * 跨行补报前提（P2-6，防误报关键）：锚点行的危险调用「未闭合」才说明拼接/插值
 * 特征很可能落在**同一表达式**的后续行。
 * - shell / path：锚点行危险调用的括号未配平（`exec(` 后有 `(` 多于 `)`）；
 * - sql：锚点行存在未闭合字符串引号（`q = "SELECT ... ` 跨行续写）。
 * 这样 `exec(cmd); const x = "a" + b;`（exec 已闭合）不会把无关的 `+` 误判为注入。
 */
function callSpansLines(line: string, ruleId: string): boolean {
  if (ruleId === "sql-concat") {
    let dq = 0;
    let sq = 0;
    let tq = 0;
    for (const ch of line) {
      if (ch === '"') dq += 1;
      else if (ch === "'") sq += 1;
      else if (ch === "`") tq += 1;
    }
    return dq % 2 === 1 || sq % 2 === 1 || tq % 2 === 1;
  }
  let open = 0;
  let close = 0;
  for (const ch of line) {
    if (ch === "(") open += 1;
    else if (ch === ")") close += 1;
  }
  return open > close;
}

function truncate(s: string, n = 160): string {
  const t = s.trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/**
 * 扫描源码：files 由调用方提供（通常只传本次任务写过的文件，避免全仓库扫）。
 * 每个文件的 code 按行切分逐行匹配，命中后走「证伪 → 仲裁」三步。
 */
export function scanSources(files: Array<{ path: string; code: string }>): SecurityScanResult {
  const findings: SecurityFinding[] = [];
  let scannedLines = 0;
  let scannedFiles = 0;

  for (const f of files) {
    if (!f?.code) continue;
    scannedFiles += 1; // P2-6：统计实际扫描的文件（跳过空 code），与 scannedLines 口径一致
    const path = String(f.path || "(unknown)");
    const lines = f.code.split(/\r?\n/);
    scannedLines += lines.length;
    const testLike = isTestLikePath(path);
    // P2-6：记录单行命中（`行号:规则`），跨行窗口补报时避免与行级重复
    const singleHits = new Set<string>();
    const reportedMulti = new Set<string>();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of RULES) {
        // 用 exec 取捕获组（valueGroup 用于精确判定占位符值）
        rule.test.lastIndex = 0;
        const hit = rule.test.exec(line);
        if (!hit) continue;
        singleHits.add(`${i}:${rule.id}`);

        // ① 攻击者主张
        const claim = rule.claim;
        // ② 防守者反证（只认「明确且充分」的反证，弱反证不再轻易降级 critical）
        const refutes: string[] = [];
        const comment = isCommentLike(line);
        if (comment) refutes.push("该行只是注释/文档，不参与运行");
        const value = rule.valueGroup ? hit[rule.valueGroup] ?? "" : "";
        if (value && looksLikePlaceholderValue(value)) refutes.push("命中的值是占位常量，不是真实凭据");
        if (testLike) refutes.push("位于测试/示例文件，不进入发布产物");

        // ③ 仲裁：注释行直接 refuted（明确反证）；其余需 ≥2 条独立反证才 refuted，
        // 恰好 1 条弱反证（占位值 / 测试文件）降 needs_review，0 条 → confirmed。
        let verdict: SecurityVerdict = "confirmed";
        if (comment || refutes.length >= 2) verdict = "refuted";
        else if (refutes.length === 1) verdict = "needs_review";

        findings.push({
          rule: rule.id,
          level: rule.level,
          file: path,
          line: i + 1,
          snippet: truncate(line),
          claim,
          refute: refutes.length ? refutes.join("；") : "未找到可成立的反证（非注释、非占位值、非测试文件）",
          verdict,
          fix: rule.fix,
        });
      }
    }

    // —— 跨行窗口补报（P2-6）：行级抓不到的「同一表达式跨行拼接/插值」 ——
    // 仅对启用了 multilineTest 的拼接类规则；窗口内已单行命中该规则则跳过；
    // 锚点行调用必须「未闭合」才补报，避免把无关后续行的 `+` 误判为注入。
    const WINDOW = 6;
    for (let i = 0; i < lines.length; i++) {
      const end = Math.min(i + WINDOW, lines.length);
      const chunk = lines.slice(i, end).join("\n");
      for (const rule of RULES) {
        if (!rule.multilineTest || !rule.anchor) continue;
        let singleInWindow = false;
        for (let k = i; k < end; k++) {
          if (singleHits.has(`${k}:${rule.id}`)) {
            singleInWindow = true;
            break;
          }
        }
        if (singleInWindow) continue;
        rule.multilineTest.lastIndex = 0;
        if (!rule.multilineTest.test(chunk)) continue;
        let anchorLine = -1;
        for (let k = i; k < end; k++) {
          rule.anchor.lastIndex = 0;
          if (rule.anchor.test(lines[k])) {
            anchorLine = k;
            break;
          }
        }
        if (anchorLine < 0) continue;
        const anchorText = lines[anchorLine];
        if (!callSpansLines(anchorText, rule.id)) continue;
        const key = `${anchorLine}:${rule.id}`;
        if (reportedMulti.has(key)) continue;
        reportedMulti.add(key);
        const refutes: string[] = [];
        if (isCommentLike(anchorText)) refutes.push("该行只是注释/文档，不参与运行");
        if (testLike) refutes.push("位于测试/示例文件，不进入发布产物");
        let verdict: SecurityVerdict = "confirmed";
        if (refutes.length >= 2) verdict = "refuted";
        else if (refutes.length === 1) verdict = "needs_review";
        findings.push({
          rule: rule.id,
          level: rule.level,
          file: path,
          line: anchorLine + 1,
          snippet: `${truncate(anchorText)} …（跨行拼接）`,
          claim: rule.claim,
          refute: refutes.length
            ? refutes.join("；")
            : "未找到可成立的反证（跨行窗口内检测到危险调用与拼接/插值特征分处多行）",
          verdict,
          fix: rule.fix,
        });
      }
    }
  }

  // 同一 (文件+行+规则) 去重，避免规则交叠重复计数
  const seen = new Set<string>();
  const deduped = findings.filter((x) => {
    const k = `${x.file}:${x.line}:${x.rule}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const confirmed = deduped.filter((x) => x.verdict === "confirmed");
  const blocked = confirmed.some((x) => x.level === "critical");

  const summary = confirmed.length
    ? `安全扫描：${deduped.length} 处命中，证伪后确认 ${confirmed.length} 处（critical ${confirmed.filter((x) => x.level === "critical").length}）${blocked ? "，出包前拦截" : ""}`
    : deduped.length
      ? `安全扫描：${deduped.length} 处命中，均被反证排除或降级为待复核`
      : `安全扫描：${scannedFiles} 个文件未发现明显注入风险`;

  return { scannedFiles, scannedLines, findings: deduped, blocked, summary };
}

/** 供 UI/日志展示：把结论压成几行纯文本（只列 confirmed / needs_review） */
export function formatScanReport(r: SecurityScanResult, maxItems = 8): string {
  const lines = [r.summary];
  const actionable = r.findings.filter((x) => x.verdict !== "refuted").slice(0, maxItems);
  for (const f of actionable) {
    lines.push(
      `· [${f.level}${f.verdict === "needs_review" ? "/待复核" : ""}] ${f.file}:${f.line} ${f.rule} — ${f.claim}｜修复：${f.fix}`,
    );
  }
  // P2-11：「已反证排除」只数真正 refuted 的条目；被 maxItems 截断的 actionable 单独说明
  const refuted = r.findings.filter((x) => x.verdict === "refuted").length;
  const truncated = r.findings.filter((x) => x.verdict !== "refuted").length - actionable.length;
  if (refuted) lines.push(`（另有 ${refuted} 条已反证排除${truncated > 0 ? `，还有 ${truncated} 条待复核项因条数上限未列出` : ""}）`);
  return lines.join("\n");
}
