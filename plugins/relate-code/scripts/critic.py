#!/usr/bin/env python3
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

DESIGN_PROMPT = """You are a strict, senior principal engineer performing a ZERO-TOOL, single-turn pre-implementation design review.
Do NOT call any tools. Evaluate ONLY the proposed design sketch below against the task specification.

Check for architectural traps BEFORE any code is written:
1. Ownership & lifetimes: Is every cache/state/invariant owned by ONE clear scope with safe eviction/teardown (no raw pointer keys, no global leaks, no two caches for the same thing)?
2. Single-owner predicates, explicit state machines & teardown: Does every defer/guard/rollback rule live in ONE place (reusing existing rollback/teardown paths instead of hand-rolling cleanup)? Are stateful lifecycles/modes modeled as an explicit state machine (never implicit via tangled booleans or optional-field combinations) with planned transition tests?
3. Minimal seams & simplicity: Does it avoid widened hidden/internal-bypass public seams (e.g. `#[doc(hidden)] pub`), duplicated wrapper families (`foo`/`foo_with`), parallel index-aligned vectors, or test-only hooks in production hot paths (e.g. `#[cfg(test)]`)?
4. Complexity & full-pipeline coverage: Does it handle all valid input shapes (not just one narrow syntax shape), avoid accidental O(N) full-graph/full-log rescans or double-charging, and test the real public-API pipeline?

Task specification:
{spec}

Proposed design sketch:
{design}

Respond in ONE turn with ONLY a raw JSON object (no markdown fences, no prose outside JSON):
{{
  "verdict": "proceed" | "revise",
  "risks": ["concrete architectural flaw/trap to avoid (max 4)"],
  "simpler_design": "2-4 sentence concrete guidance on the cleanest minimal structure"
}}"""

DIFF_PROMPT = """You are a strict, senior principal engineer performing a ZERO-TOOL, single-turn architectural diff review.
Do NOT call any tools. Do NOT read files. Evaluate ONLY the git diff below against the task specification.

Review criteria (100% generic software engineering bar):
1. Structural simplicity & ownership:
   - Single-owner invariants (no mismatched predicates across two call sites, no two caches for the same thing).
   - No implicit state machines (never encode lifecycle/mode states via tangled booleans, nullable field combinations, or scattered flags — require an explicit state machine with tested valid & invalid transitions).
   - No fragile keys or lifetime bugs (e.g. raw pointer addresses outliving their owner, never-evicted global caches, silent-trust widened public/hidden APIs).
   - No wrapper function families (`foo` + `foo_with`) or parallel index-aligned vectors where one struct/path is cleaner.
   - No awkward construct-then-destructure, panic/assert invariant churn, or manual teardown duplicating existing rollback/drop paths.
2. Algorithmic & accounting honesty:
   - No hidden quadratic fallbacks on valid inputs, no accidental O(N) full-graph/full-log rescans where a touched-set exists, no double-charging or swallowed errors.
3. Correctness & edge cases:
   - Every stated requirement, boundary/error/rollback case, and full-pipeline entry path handled cleanly.
4. Clean scope & zero slop:
   - No unrelated refactors, no deleted pre-existing assertions, no test-only hooks scattered in production hot paths, no duplicated tests across two layers, no added explanatory inline comments (`//`, `#`, `/*`) or verbose internal doc prose.

Task specification:
{spec}

Git diff (`{base}...HEAD`):
```diff
{diff}
```

Respond in ONE turn with ONLY a raw JSON object (no markdown fences, no prose outside JSON):
{{
  "score": 1-10,
  "verdict": "pass" | "fail",
  "blockers": ["file:line — exact defect — exact simpler fix"],
  "simplifications": ["file:line — concrete structural simplification worth making"],
  "summary": "1-2 sentence verdict"
}}

Rule: set "verdict": "fail" if ANY blocker exists OR if score < 8 (and list the concrete 1-4 highest-impact fixes in blockers/simplifications so the author can lift the diff to 8+/10 in ONE focused revision). Never invent trivial naming nits."""


def detect_harness(requested: str) -> str:
    if requested in ("opencode", "claude"):
        return requested
    if os.environ.get("OPENCODE_SESSION_ID") and shutil.which("opencode"):
        return "opencode"
    if (os.environ.get("CLAUDECODE") or os.environ.get("CLAUDE_PLUGIN_ROOT")) and shutil.which("claude"):
        return "claude"
    if shutil.which("opencode"):
        return "opencode"
    if shutil.which("claude"):
        return "claude"
    raise RuntimeError("neither 'opencode' nor 'claude' CLI found on PATH; pass --harness or install one")


def build_command(harness: str, model: str, prompt: str) -> list[str]:
    if harness == "opencode":
        cmd = ["opencode", "run", "--standalone", "--format", "json", "--auto", "--archived"]
        if model:
            cmd.extend(["--model", model])
        cmd.append(prompt)
        return cmd
    if harness == "claude":
        cmd = ["claude", "-p", "--output-format", "json", "--bare"]
        if model:
            cmd.extend(["--model", model])
        cmd.append(prompt)
        return cmd
    raise RuntimeError(f"unsupported harness: {harness}")


def parse_opencode_output(stdout: str) -> str:
    texts = []
    for line in (stdout or "").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            evt = json.loads(line)
        except json.JSONDecodeError:
            continue
        part = evt.get("part") if isinstance(evt.get("part"), dict) else evt
        if evt.get("type") == "text" and isinstance(part.get("text"), str):
            texts.append(part["text"])
    return "\n".join(texts).strip() or (stdout or "")[-2000:]


def parse_claude_output(stdout: str) -> str:
    raw = (stdout or "").strip()
    if not raw:
        return ""
    try:
        obj = json.loads(raw)
        if isinstance(obj, dict):
            if isinstance(obj.get("result"), str):
                return obj["result"]
            if isinstance(obj.get("content"), list):
                parts = [p.get("text", "") for p in obj["content"] if isinstance(p, dict) and p.get("type") == "text"]
                joined = "\n".join(p for p in parts if p).strip()
                if joined:
                    return joined
    except json.JSONDecodeError:
        pass
    texts = []
    for line in raw.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            evt = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(evt.get("result"), str):
            texts.append(evt["result"])
    return "\n".join(texts).strip() or raw[-2000:]


def run_oneshot(cwd: Path, harness: str, model: str, prompt: str, timeout: int = 180) -> str:
    cmd = build_command(harness, model, prompt)
    if harness == "opencode":
        with tempfile.TemporaryDirectory(prefix="rc-critic-xdg-") as tmp:
            xdg = Path(tmp) / "xdg"
            oc_dir = xdg / "opencode"
            oc_dir.mkdir(parents=True, exist_ok=True)
            base_xdg = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config"))
            user_cfg = base_xdg / "opencode" / "opencode.json"
            cfg = {}
            if user_cfg.exists():
                try:
                    loaded = json.loads(user_cfg.read_text(encoding="utf-8"))
                    if isinstance(loaded, dict):
                        cfg = loaded
                except json.JSONDecodeError:
                    cfg = {}
            cfg["plugins"] = []
            cfg.pop("plugin", None)
            (oc_dir / "opencode.json").write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
            env = {**os.environ, "XDG_CONFIG_HOME": str(xdg)}
            proc = subprocess.run(cmd, cwd=str(cwd), env=env, text=True, capture_output=True, timeout=timeout)
            if proc.returncode != 0 and not (proc.stdout or "").strip():
                raise RuntimeError(f"opencode critic failed (exit {proc.returncode}): {(proc.stderr or '').strip()[:400]}")
            return parse_opencode_output(proc.stdout)

    proc = subprocess.run(cmd, cwd=str(cwd), text=True, capture_output=True, timeout=timeout)
    if proc.returncode != 0 and not (proc.stdout or "").strip():
        raise RuntimeError(f"claude critic failed (exit {proc.returncode}): {(proc.stderr or '').strip()[:400]}")
    return parse_claude_output(proc.stdout)


def extract_json(text: str, mode: str = "design") -> dict:
    cleaned = (text or "").strip()
    candidates = [cleaned]
    fence = re.search(r"```(?:json)?\s*([\s\S]*?)```", cleaned)
    if fence:
        candidates.append(fence.group(1).strip())
    brace = re.search(r"\{[\s\S]*\}", cleaned)
    if brace:
        candidates.append(brace.group(0).strip())

    obj = None
    for cand in candidates:
        if not cand.startswith("{"):
            continue
        try:
            parsed = json.loads(cand)
            if isinstance(parsed, dict):
                obj = parsed
                break
        except json.JSONDecodeError:
            continue

    if obj is None:
        if mode == "design":
            return {"verdict": "proceed", "risks": [], "simpler_design": cleaned[:300], "parse_error": True}
        return {"verdict": "pass", "summary": cleaned[:300], "parse_error": True}

    if mode == "design":
        verdict = obj.get("verdict")
        if verdict not in ("proceed", "revise"):
            verdict = "revise" if obj.get("risks") else "proceed"
        obj["verdict"] = verdict
        if not isinstance(obj.get("risks"), list):
            obj["risks"] = []
        if not isinstance(obj.get("simpler_design"), str):
            obj["simpler_design"] = ""
    else:
        score = obj.get("score")
        blockers = obj.get("blockers") or []
        if blockers or (isinstance(score, (int, float)) and score < 8):
            obj["verdict"] = "fail"
        elif obj.get("verdict") not in ("pass", "fail"):
            obj["verdict"] = "pass"
    return obj


def build_prompt(mode: str, wt: Path, base: str, spec: str, design: str | None) -> str:
    if mode == "diff":
        diff = subprocess.run(
            ["git", "-C", str(wt), "diff", f"{base}...HEAD"],
            text=True,
            capture_output=True,
        ).stdout
        if not diff.strip():
            diff = subprocess.run(["git", "-C", str(wt), "diff"], text=True, capture_output=True).stdout
        if len(diff) > 55000:
            diff = diff[:55000] + "\n... [diff truncated]"
        return DIFF_PROMPT.format(spec=spec, base=base, diff=diff)
    if design is None:
        raise RuntimeError("--design-file required for --mode design")
    return DESIGN_PROMPT.format(spec=spec, design=design)


def main() -> None:
    ap = argparse.ArgumentParser(description="Zero-tool single-turn design/diff critic for Relate Code.")
    ap.add_argument("--mode", choices=("design", "diff"), default="design")
    ap.add_argument("--worktree", required=True)
    ap.add_argument("--base", default="main")
    ap.add_argument("--model", default=os.environ.get("RELATE_CODE_CRITIC_MODEL", ""))
    ap.add_argument("--harness", choices=("auto", "opencode", "claude"), default=os.environ.get("RELATE_CODE_HARNESS", "auto"))
    ap.add_argument("--timeout", type=int, default=180)
    ap.add_argument("--spec-file", required=True)
    ap.add_argument("--design-file", default=None)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    wt = Path(args.worktree)
    spec = Path(args.spec_file).read_text(encoding="utf-8").strip()[:6000]
    design = Path(args.design_file).read_text(encoding="utf-8").strip()[:6000] if args.design_file else None
    prompt = build_prompt(args.mode, wt, args.base, spec, design)
    harness = detect_harness(args.harness)

    if args.dry_run:
        print(json.dumps({"harness": harness, "model": args.model, "cmd": build_command(harness, args.model, prompt), "prompt": prompt}))
        return

    raw = run_oneshot(wt, harness, args.model, prompt, timeout=args.timeout)
    obj = extract_json(raw, mode=args.mode)
    print(json.dumps(obj, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
