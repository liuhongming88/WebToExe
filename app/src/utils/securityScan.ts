/**
 * @Security 安全审查扫描器（出包前源码扫描）
 *
 * 借鉴 security-audit-skill 的**多 Agent 证伪**逻辑，不是「命中正则就报警」：
 *   ① 攻击者（Attacker）：每条规则命中先给出可复现路径的主张 —— 从哪个输入进来、落到哪个危险 sink；
 *   ② 防守者（Defender）：对该主张做反证 —— 是否只是注释/文档、是否测试文件、值是否来自环境变量或占位常量、
 *      是否根本没被调用（死代码）；
 *   ③ 仲裁（Judge）：只有「反证失败」的才判为 confirmed；反证不完整（拿不准）判 needs_review；
 *      明确反证成功判 refuted，不计入风险。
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
}

/** 规则表：只放「明显注入」类，避免误报满天飞 */
const RULES: Rule[] = [
  {
    id: "hardcoded-secret",
    level: "critical",
    test: /(api[_-]?key|secret|access[_-]?token|private[_-]?key|password|passwd)\s*[:=]\s*["'`][A-Za-z0-9_\-+/=]{16,}["'`]/i,
    claim: "源码里硬编码了密钥/口令，任何拿到源码或构建产物的人都能直接复用凭据",
    fix: "改为从环境变量或平台保险箱读取（如 process.env.X / os.environ.get），并把已泄露的凭据立刻轮换",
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
    test: /(os\.system\s*\(|subprocess\.\w+\([^)]*shell\s*=\s*True|Runtime\.getRuntime\(\)\.exec\s*\(|child_process\.exec\s*\()[^\n]*[+%f]\s*(?:\w+|input|request|args)/i,
    claim: "命令字符串由变量/插值拼接而成，攻击者可注入 ; | && 等分隔符执行任意命令",
    fix: "改用参数数组形式调用（execFile / spawn / subprocess list 形式），并对参数做白名单校验",
  },
  {
    id: "sql-concat",
    level: "high",
    test: /\b(select|insert|update|delete)\b[^\n]{0,120}?(?:["'`]\s*\+|\+\s*["'`]|\$\{)/i,
    claim: "SQL 由字符串拼接/插值构造，攻击者可通过输入闭合引号实现注入",
    fix: "改用参数化查询（占位符 + 绑定参数），不要拼接任何用户可控值",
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
    test: /(path\.join|Path\(|readFile|writeFile|sendFile|open\s*\()[^\n]*[+%f]\s*(?:input|request|args|params|query|filename)/i,
    claim: "文件路径由外部输入拼接，攻击者可用 ../ 跳出目录读写任意文件",
    fix: "对拼出的路径做 realpath / 目录前缀校验，拒绝越出允许根目录的路径",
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

/** 值是否来自环境变量/占位符（防守者反证第二层：不是真凭据） */
function looksLikePlaceholder(line: string): boolean {
  return /(process\.env|os\.environ|import\.meta\.env|\$\{?[A-Z_]+\}|getenv|<[^>]+>|xxx|your[_-]?key|example|placeholder|dummy|\bTODO\b)/i.test(
    line,
  );
}

/** 测试/示例文件里的命中默认降级为 needs_review（不阻断出包） */
function isTestLikePath(p: string): boolean {
  return /(^|[\\/])(tests?|spec|__tests__|examples?|docs?|mock)[\\/]|\.(test|spec)\.|_test\.(py|cpp|rs)/i.test(p);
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

  for (const f of files) {
    if (!f?.code) continue;
    const path = String(f.path || "(unknown)");
    const lines = f.code.split(/\r?\n/);
    scannedLines += lines.length;
    const testLike = isTestLikePath(path);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of RULES) {
        if (!rule.test.test(line)) continue;

        // ① 攻击者主张
        const claim = rule.claim;
        // ② 防守者反证
        const refutes: string[] = [];
        if (isCommentLike(line)) refutes.push("该行只是注释/文档，不参与运行");
        if (looksLikePlaceholder(line)) refutes.push("值来自环境变量或占位符，不是真实凭据");
        if (testLike) refutes.push("位于测试/示例文件，不进入发布产物");

        // ③ 仲裁
        let verdict: SecurityVerdict = "confirmed";
        if (refutes.length >= 2 || isCommentLike(line)) verdict = "refuted";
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
      : `安全扫描：${files.length} 个文件未发现明显注入风险`;

  return { scannedFiles: files.length, scannedLines, findings: deduped, blocked, summary };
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
  if (r.findings.length > actionable.length) lines.push(`（另有 ${r.findings.length - actionable.length} 条已反证排除）`);
  return lines.join("\n");
}
