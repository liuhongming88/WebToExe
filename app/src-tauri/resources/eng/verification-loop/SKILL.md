---
name: verification-loop
description: Run a six-phase verification of a session's work - build, type check, lint, tests with coverage, security grep, and diff review - then produce a PASS/FAIL verification report. Use when verifying work after completing a feature or refactor, before packaging a release, or when quality gates must pass.
license: MIT
metadata:
  origin: ECC
---
# Verification Loop Skill
A comprehensive verification system for code sessions.
## When to Use
Invoke this skill:
- After completing a feature or significant code change
- Before packaging a release
- When you want to ensure quality gates pass
- After refactoring
## Verification Phases
### Phase 1: Build Verification
Report the build's real exit status, not the exit status of `tail`.
```powershell
# PowerShell
pwsh -NoProfile -File .\scripts\build-release.ps1 *> build.log
"EXIT=$LASTEXITCODE"; Get-Content .\build.log -Tail 20
```
```bash
set -o pipefail  # report the build's exit status, not tail's
npm run build 2>&1 | tail -20
```
If build fails, STOP and fix before continuing.
### Phase 2: Type Check
```bash
npx --no-install tsc --noEmit 2>&1 | sed -n '1,30p'
cargo check 2>&1 | tail -30
```
Report all type errors. Fix critical ones before continuing.
### Phase 3: Lint Check
```bash
npm run lint 2>&1 | sed -n '1,30p'
cargo clippy 2>&1 | tail -30
```
### Phase 4: Test Suite
```bash
npm run test -- --coverage 2>&1 | tail -50
cargo test --lib 2>&1 | Select-String "test result:"
```
Report: total tests, passed, failed, coverage.
### Phase 5: Security Scan
```bash
grep -rn "sk-" --include="*.ts" --include="*.js" . 2>/dev/null | head -10
grep -rn "api_key" --include="*.ts" --include="*.js" . 2>/dev/null | head -10
```
### Phase 6: Diff Review
```bash
git diff --stat
git diff HEAD~1 --name-only
```
Review each changed file for unintended changes, missing error handling, edge cases.
## Target Acceptance
Report target-environment verification separately from local checks. Record the environment,
installed version, evidence, and the next permitted check. Passing local checks, review,
merge, or release does not establish target acceptance. Report VERIFIED or FAILED for an
executed target check, with its evidence. For local-only tasks, mark it not applicable.
## Output Format
```
VERIFICATION REPORT
==================
Build:     [PASS/FAIL]
Types:     [PASS/FAIL] (X errors)
Lint:      [PASS/FAIL] (X warnings)
Tests:     [PASS/FAIL] (X/Y passed, Z% coverage)
Security:  [PASS/FAIL] (X issues)
Diff:      [X files changed]
Overall:   [READY/NOT READY]
Target:    [VERIFIED/FAILED/NOT PERFORMED/NOT APPLICABLE] (environment/version, evidence)
Next permitted step: [check or access dependency; none if complete/not applicable]
Issues to Fix:
1. ...
```
## Continuous Mode
Run verification after each component, before moving to the next task, and before declaring
any release ready.
