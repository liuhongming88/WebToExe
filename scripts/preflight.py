#!/usr/bin/env python3
r"""开工前体检（wte-compile 技能 §1 的入口）。

八项检查，任何 FAIL → 不许开编译；WARN 可继续但必须写进交付说明。

用法:
    python scripts/preflight.py --repo "D:\WebToExe 工业级多智能体工作台"
    python scripts/preflight.py --repo . --json

退出码: 0 = 无 FAIL, 1 = 有 FAIL
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

PASS, WARN, FAIL = "PASS", "WARN", "FAIL"

# 本仓库的平台标识（最新安装包命名）
SETUP_GLOB = "WebToExeLhm_*_x64-setup.exe"


class Report:
    def __init__(self) -> None:
        self.rows: list[dict] = []

    def add(self, item: str, status: str, detail: str, fix: str = "") -> None:
        self.rows.append({"item": item, "status": status, "detail": detail, "fix": fix})

    @property
    def failed(self) -> bool:
        return any(r["status"] == FAIL for r in self.rows)


def run(cmd: list[str], cwd: Path | None = None) -> tuple[int, str]:
    """跑外部命令，返回 (退出码, 合并输出)。命令不存在时返回 (127, 原因)。"""
    try:
        p = subprocess.run(
            cmd,
            cwd=str(cwd) if cwd else None,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
        )
        return p.returncode, (p.stdout or "") + (p.stderr or "")
    except FileNotFoundError:
        return 127, f"命令不存在: {cmd[0]}"
    except subprocess.TimeoutExpired:
        return 124, f"超时: {' '.join(cmd)}"
    except Exception as e:  # noqa: BLE001 - 体检脚本不许自己崩
        return 1, f"执行异常: {e}"


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def check_versions(repo: Path, rep: Report) -> None:
    """1. 版本三连：package.json / Cargo.toml / tauri.conf.json 必须一致。"""
    pkg = repo / "app" / "package.json"
    cargo = repo / "app" / "src-tauri" / "Cargo.toml"
    conf = repo / "app" / "src-tauri" / "tauri.conf.json"
    missing = [str(p.relative_to(repo)) for p in (pkg, cargo, conf) if not p.exists()]
    if missing:
        rep.add("1 版本三连", FAIL, f"缺文件: {', '.join(missing)}", "确认仓库结构与 --repo 路径")
        return

    v_pkg = str(json.loads(read_text(pkg)).get("version", "")).strip()
    m = re.search(r'(?m)^\s*version\s*=\s*"([^"]+)"', read_text(cargo))
    v_cargo = m.group(1) if m else ""
    v_conf = str(json.loads(read_text(conf)).get("version", "")).strip()

    got = {"package.json": v_pkg, "Cargo.toml": v_cargo, "tauri.conf.json": v_conf}
    if not all(got.values()):
        rep.add("1 版本三连", FAIL, f"版本号读不出: {got}", "手工核对三处 version 字段")
    elif len(set(got.values())) == 1:
        rep.add("1 版本三连", PASS, f"三处一致 = {v_pkg}")
    else:
        rep.add(
            "1 版本三连", FAIL, f"不一致: {got}", "把三处 version 改成同一个值再编译"
        )


def find_latest_json(repo: Path) -> list[Path]:
    """仓库内所有 latest.json（跳过 node_modules / target）。"""
    hits: list[Path] = []
    for p in repo.rglob("latest.json"):
        parts = {s.lower() for s in p.parts}
        if "node_modules" in parts or "target" in parts:
            continue
        hits.append(p)
    return sorted(hits)


def check_latest_json(repo: Path, rep: Report, current_version: str) -> None:
    """2. 各份 latest.json 必须同签（signature 一致），且版本跟得上。"""
    files = find_latest_json(repo)
    if not files:
        rep.add("2 latest.json", FAIL, "仓库内找不到任何 latest.json", "发版链路缺清单文件")
        return

    sigs: dict[str, str] = {}
    vers: dict[str, str] = {}
    bad: list[str] = []
    for f in files:
        rel = str(f.relative_to(repo))
        try:
            data = json.loads(read_text(f))
        except Exception as e:  # noqa: BLE001
            bad.append(f"{rel} 解析失败: {e}")
            continue
        sigs[rel] = str(data.get("platforms", {}).get("windows-x86_64", {}).get("signature", ""))
        vers[rel] = str(data.get("version", ""))

    if bad:
        rep.add("2 latest.json", FAIL, "; ".join(bad), "修 JSON 语法")
        return

    uniq_sig = {s for s in sigs.values() if s}
    lag = [f"{Path(r).name}={v}" for r, v in vers.items() if current_version and v != current_version]
    if len(uniq_sig) > 1:
        rep.add(
            "2 latest.json",
            FAIL,
            f"{len(files)} 份 signature 不一致（{len(uniq_sig)} 种）",
            "换包四步：以最新 .sig 内容统一刷新所有份",
        )
    elif not uniq_sig:
        rep.add("2 latest.json", FAIL, f"{len(files)} 份都缺 windows-x86_64.signature", "填 signature")
    elif lag:
        # 强制拦截（刘总指令 2026-11-29）：清单版本 ≠ 当前版本 = "未统一版本"，
        # 漏刷任意一份都会让线上更新失败。跑 `npm run update:latest -- --version <v> --sig <file>` 一键全刷。
        rep.add(
            "2 latest.json",
            FAIL,
            f"{len(files)} 份同签，但清单版本落后于当前 {current_version}: {', '.join(lag)}",
            "npm run update:latest -- --version <当前版本> --sig <最新 .sig>（改一次全刷四处）",
        )
    else:
        rep.add("2 latest.json", PASS, f"{len(files)} 份同签且版本 = {current_version}")


def check_bundle(repo: Path, rep: Report, current_version: str) -> None:
    """3. bundle 残留：旧版本安装包 / .sig 缺失。"""
    nsis = repo / "app" / "src-tauri" / "target" / "release" / "bundle" / "nsis"
    if not nsis.exists():
        rep.add("3 bundle", WARN, "尚未打过包（bundle/nsis 不存在）", "首次打包可忽略")
        return
    setups = sorted(nsis.glob(SETUP_GLOB))
    if not setups:
        rep.add("3 bundle", WARN, "bundle/nsis 内没有安装包", "确认打包是否成功")
        return

    stale = [p.name for p in setups if current_version and f"_{current_version}_" not in p.name]
    newest = setups[-1]
    sig = Path(str(newest) + ".sig")
    size_mb = newest.stat().st_size / 1024 / 1024
    if not sig.exists():
        rep.add(
            "3 bundle",
            FAIL,
            f"{newest.name}（{size_mb:.2f} MiB）缺同名 .sig",
            "签名产物缺失，装上去会被 updater 拒签",
        )
    elif stale:
        rep.add(
            "3 bundle",
            WARN,
            f"{newest.name}（{size_mb:.2f} MiB）+ .sig {sig.stat().st_size} B；但留有 {len(stale)} 个非当前版本旧包",
            "发版时确认附件传的是当前版本，别传旧包",
        )
    else:
        rep.add(
            "3 bundle",
            PASS,
            f"{newest.name}（{size_mb:.2f} MiB）+ .sig {sig.stat().st_size} B，仅当前版本",
        )


def check_signing_key(rep: Report) -> None:
    """4. 签名私钥存在且是 minisign 私钥（Tauri 传的是 base64 内容，不含 PEM 头）。"""
    key = Path(os.path.expanduser("~")) / ".tauri" / "webtoexe-nopass.key"
    if not key.exists():
        rep.add("4 签名私钥", FAIL, f"缺 {key}", "生成/找回私钥后再打包，否则无法签 .sig")
        return
    body = read_text(key).strip()
    # Tauri v2 的 TAURI_SIGNING_PRIVATE_KEY 是 base64 编码的 minisign 私钥（约 300-500 字符），
    # 不带 "BEGIN PRIVATE KEY" 之类 PEM 头 —— 所以只校验「够长 + 纯 base64 字符集」。
    looks_b64 = bool(body) and len(body) >= 200 and re.fullmatch(r"[A-Za-z0-9+/=\s]+", body) is not None
    if not looks_b64:
        rep.add(
            "4 签名私钥",
            FAIL,
            f"{key} 内容不像 minisign 私钥（{len(body)} 字符，非纯 base64）",
            "确认文件内容没被替换成路径/密码",
        )
    else:
        rep.add("4 签名私钥", PASS, f"{key} ({len(body)} 字符 base64)")


def check_mobile_resources(repo: Path, rep: Report) -> None:
    """5. resources/mobile 必须在 tauri.conf.json 里显式声明（resources/* 不递归）。"""
    conf_p = repo / "app" / "src-tauri" / "tauri.conf.json"
    if not conf_p.exists():
        rep.add("5 mobile 声明", FAIL, "缺 tauri.conf.json", "确认仓库结构")
        return
    conf = json.loads(read_text(conf_p))
    res = conf.get("bundle", {}).get("resources", [])
    if isinstance(res, dict):
        entries = list(res.keys())
    elif isinstance(res, list):
        entries = [str(x) for x in res]
    else:
        entries = []
    has_mobile = any("resources/mobile" in e for e in entries)
    mobile_dir = repo / "app" / "src-tauri" / "resources" / "mobile"
    files = sorted(p.name for p in mobile_dir.glob("*")) if mobile_dir.exists() else []
    if not has_mobile:
        rep.add(
            "5 mobile 声明",
            FAIL,
            f"resources 未显式列 resources/mobile/*（现有 {len(files)} 个文件不会进包）",
            '在 tauri.conf.json bundle.resources 里加 "resources/mobile/*"',
        )
    else:
        rep.add("5 mobile 声明", PASS, f"已显式声明，目录内 {len(files)} 个文件: {', '.join(files[:6])}")


FAKE_PLACEHOLDERS = (b"{{BUNDLE", b"__BUNDLE_TYPE__", b"%BUNDLETYPE%", b"{{BUNDLE_TYPE}}")


def check_exe_placeholder(repo: Path, rep: Report) -> None:
    """6. 已构建 exe 内不得残留假 bundle-type 占位符。"""
    nsis = repo / "app" / "src-tauri" / "target" / "release" / "bundle" / "nsis"
    setups = sorted(nsis.glob(SETUP_GLOB)) if nsis.exists() else []
    if not setups:
        rep.add("6 exe 占位符", WARN, "无已构建安装包，跳过扫描", "打包后重跑本项")
        return
    newest = setups[-1]
    try:
        blob = newest.read_bytes()
    except Exception as e:  # noqa: BLE001
        rep.add("6 exe 占位符", WARN, f"读取失败: {e}", "跳过")
        return
    hit = [ph.decode("utf-8", "replace") for ph in FAKE_PLACEHOLDERS if ph in blob]
    if hit:
        rep.add("6 exe 占位符", FAIL, f"{newest.name} 内残留假占位符: {hit}", "确认 beforeBundleCommand 是否正确替换")
    else:
        rep.add("6 exe 占位符", PASS, f"{newest.name} 未发现假占位符")


def check_parallel_build(rep: Report, repo: Path) -> None:
    """7. 并行编译活动：有活动 cargo/rustc 时禁止再起构建。"""
    active: list[str] = []
    for exe in ("cargo.exe", "rustc.exe"):
        code, out = run(["tasklist", "/FI", f"IMAGENAME eq {exe}", "/NH"])
        if code == 0 and exe.lower() in out.lower():
            found = len(re.findall(rf"{re.escape(exe)}", out, re.I))
            active.append(f"{exe}×{found}")
    # 也看 target 目录锁（cargo 会建 .cargo-lock）
    lock = repo / "app" / "src-tauri" / "target" / ".cargo-lock"
    if lock.exists():
        active.append("target/.cargo-lock 存在")
    if active:
        rep.add(
            "7 并行编译",
            WARN,
            f"有活动编译: {', '.join(active)}（本机多会话共用一个工作树）",
            "等对方编译结束再起构建，否则锁竞争会把 5 分钟拖成十几分钟",
        )
    else:
        rep.add("7 并行编译", PASS, "无活动 cargo/rustc")


def check_git_dirty(repo: Path, rep: Report) -> None:
    """8. git 未提交量 —— 硬门禁（FAIL）。

    2026-11-22 刘总指令："只要工作区脏，脚本直接报错，打不出包。"
    理由：打包产物会把并行会话的半成品一起编进安装包，导致"真机测的到底是哪版"无从追溯。
    脏了就两条路：commit，或加进 .gitignore（后者只对确属产物的路径成立）。
    """
    code, out = run(["git", "-C", str(repo), "status", "--porcelain"])
    if code != 0:
        rep.add("8 git 未提交", WARN, f"git status 失败: {out.strip()[:200]}", "确认 git 可用")
        return
    lines = [l for l in out.splitlines() if l.strip()]
    if not lines:
        rep.add("8 git 未提交", PASS, "工作树干净")
        return
    modified = [l for l in lines if not l.startswith("??")]
    untracked = [l for l in lines if l.startswith("??")]
    rep.add(
        "8 git 未提交",
        FAIL,
        f"工作树不干净：已跟踪改动 {len(modified)} 个，未跟踪 {len(untracked)} 个",
        "先 commit（或把确实属于产物的路径写进 .gitignore）再打包；脏树打出来的包无法回溯版本",
    )
    for l in lines[:12]:
        print(f"      {l}")


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8")  # Windows 控制台中文
    except Exception:  # noqa: BLE001
        pass

    ap = argparse.ArgumentParser(description="WebToExeLhm 开工前体检（八项）")
    ap.add_argument("--repo", default=".", help="仓库根目录")
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    args = ap.parse_args()

    repo = Path(args.repo).expanduser().resolve()
    if not (repo / "app").exists():
        print(f"[FAIL] 不是 WebToExeLhm 仓库根（缺 app/）: {repo}")
        return 1

    rep = Report()
    check_versions(repo, rep)
    current = next((r["detail"].split("=")[-1].strip() for r in rep.rows if r["item"] == "1 版本三连" and r["status"] == PASS), "")
    check_latest_json(repo, rep, current)
    check_bundle(repo, rep, current)
    check_signing_key(rep)
    check_mobile_resources(repo, rep)
    check_exe_placeholder(repo, rep)
    check_parallel_build(rep, repo)
    check_git_dirty(repo, rep)

    if args.json:
        print(json.dumps({"repo": str(repo), "rows": rep.rows, "failed": rep.failed}, ensure_ascii=False, indent=2))
    else:
        print(f"仓库: {repo}\n")
        for r in rep.rows:
            tag = {"PASS": "[PASS]", "WARN": "[WARN]", "FAIL": "[FAIL]"}[r["status"]]
            print(f"{tag} {r['item']}: {r['detail']}")
            if r["status"] != PASS and r.get("fix"):
                print(f"       → {r['fix']}")
        n_fail = sum(1 for r in rep.rows if r["status"] == FAIL)
        n_warn = sum(1 for r in rep.rows if r["status"] == WARN)
        print(f"\n结论: {len(rep.rows)} 项检查，FAIL {n_fail}，WARN {n_warn}")
        print("门禁: " + ("禁止开编译（先修 FAIL）" if rep.failed else "可以开编译（WARN 需写进交付说明）"))

    return 1 if rep.failed else 0


if __name__ == "__main__":
    sys.exit(main())
