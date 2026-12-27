#!/usr/bin/env python3
"""Python 3 stdlib evaluation runner with deterministic graders, custom hooks, and holdout redaction."""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import hashlib
import hmac
import importlib
import inspect
import json
import math
import os
import re
import shlex
import statistics
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable


def _get_nested(obj: Any, dotted_key: str) -> tuple[bool, Any]:
    cur = obj
    for part in dotted_key.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return False, None
    return True, cur


def _load_json(path: Path) -> dict[str, Any]:
    if not path.is_file():
        raise FileNotFoundError(f"Config file not found: {path}")
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"Config must be a JSON object: {path}")
    return data


def _load_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        raise FileNotFoundError(f"Dataset file not found: {path}")
    cases: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8") as fh:
        for lineno, raw_line in enumerate(fh, start=1):
            stripped = raw_line.strip()
            if not stripped:
                continue
            obj = json.loads(stripped)
            if not isinstance(obj, dict):
                raise ValueError(f"Expected JSON object at {path}:{lineno}")
            if "id" not in obj:
                obj["id"] = f"case-{lineno:04d}"
            cases.append(obj)
    return cases


def _verify_sha256(dataset_path: Path, lock_path: Path) -> None:
    if not lock_path.is_file():
        raise FileNotFoundError(f"Holdout lockfile not found: {lock_path}")
    first_line = lock_path.read_text(encoding="utf-8").strip().splitlines()[0].strip()
    expected = first_line.split()[0].lower()
    h = hashlib.sha256()
    with dataset_path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    actual = h.hexdigest()
    if not hmac.compare_digest(actual, expected):
        raise ValueError(
            f"Holdout SHA-256 mismatch for {dataset_path}: expected {expected}, got {actual}"
        )


def _import_callable(spec: str, extra_paths: list[Path]) -> Callable[..., Any]:
    if ":" not in spec:
        raise ValueError(f"Python callable must use 'module:callable' format, got: {spec!r}")
    mod_name, attr_path = spec.split(":", 1)
    for p in reversed(extra_paths):
        p_str = str(p.resolve())
        if p_str not in sys.path:
            sys.path.insert(0, p_str)
    module = importlib.import_module(mod_name)
    obj: Any = module
    for attr in attr_path.split("."):
        obj = getattr(obj, attr)
    if not callable(obj):
        raise TypeError(f"Resolved object {spec!r} is not callable")
    return obj


def _resolve_path(raw: str | None, base_dir: Path) -> Path | None:
    if not raw:
        return None
    p = Path(raw)
    return p if p.is_absolute() else (base_dir / p).resolve()


def _to_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False)


def _parse_json_output(output: Any) -> tuple[bool, Any, str]:
    if isinstance(output, (dict, list)):
        return True, output, ""
    if not isinstance(output, str):
        return False, None, f"Expected JSON string or object, got {type(output).__name__}"
    try:
        return True, json.loads(output), ""
    except json.JSONDecodeError as exc:
        return False, None, f"Invalid JSON: {exc}"


def _substitute_placeholders(text: str, case: dict[str, Any], case_input: Any) -> str:
    input_str = case_input if isinstance(case_input, str) else json.dumps(case_input, ensure_ascii=False)
    case_str = json.dumps(case, ensure_ascii=False)
    return (
        text.replace("{id}", str(case.get("id", "")))
        .replace("{input}", input_str)
        .replace("{case_json}", case_str)
    )


def _run_command_target(
    target: dict[str, Any], case: dict[str, Any], base_dir: Path
) -> tuple[Any, str | None]:
    raw_cmd = target.get("cmd")
    if not raw_cmd:
        raise ValueError("command target requires 'cmd'")
    case_input = case.get("input", case)
    use_shell = bool(target.get("shell", False))

    if isinstance(raw_cmd, str):
        cmd_arg: str | list[str] = (
            _substitute_placeholders(raw_cmd, case, case_input)
            if use_shell
            else [_substitute_placeholders(tok, case, case_input) for tok in shlex.split(raw_cmd)]
        )
    elif isinstance(raw_cmd, list):
        cmd_arg = [_substitute_placeholders(str(tok), case, case_input) for tok in raw_cmd]
    else:
        raise ValueError("target.cmd must be a string or list of strings")

    input_mode = target.get("input_mode", "stdin_json")
    stdin_data: str | None = None
    if input_mode == "stdin_json":
        stdin_data = json.dumps(case_input, ensure_ascii=False)
    elif input_mode == "stdin_text":
        stdin_data = case_input if isinstance(case_input, str) else json.dumps(case_input, ensure_ascii=False)
    elif input_mode == "stdin_case":
        stdin_data = json.dumps(case, ensure_ascii=False)

    env = os.environ.copy()
    for k, v in (target.get("env") or {}).items():
        env[str(k)] = str(v)

    cwd = _resolve_path(target.get("cwd"), base_dir) or base_dir
    timeout_s = float(target.get("timeout_ms", 30000)) / 1000.0

    proc = subprocess.run(
        cmd_arg,
        input=stdin_data,
        text=True,
        capture_output=True,
        cwd=str(cwd),
        env=env,
        shell=use_shell,
        timeout=timeout_s,
    )
    if proc.returncode != 0 and not target.get("allow_nonzero_exit", False):
        err = (proc.stderr or proc.stdout or "").strip()
        return None, f"Command exited {proc.returncode}: {err[:400]}"

    raw_out = proc.stdout
    if target.get("strip_output", True) and isinstance(raw_out, str):
        raw_out = raw_out.strip()

    if target.get("output_format", "text") == "json":
        ok, parsed, err = _parse_json_output(raw_out)
        if not ok:
            return raw_out, err
        field = target.get("output_field")
        if field:
            found, val = _get_nested(parsed, field)
            if not found:
                return parsed, f"Missing output_field {field!r} in JSON response"
            return val, None
        return parsed, None
    return raw_out, None


def _run_http_target(target: dict[str, Any], case: dict[str, Any]) -> tuple[Any, str | None]:
    url = target.get("url")
    if not url:
        raise ValueError("http target requires 'url'")
    method = str(target.get("method", "POST")).upper()
    headers = {"Content-Type": "application/json"}
    headers.update({str(k): str(v) for k, v in (target.get("headers") or {}).items()})

    case_input = case.get("input", case)
    body_field = target.get("body_field")
    if method in ("GET", "HEAD"):
        payload_bytes = None
    elif body_field:
        payload_bytes = json.dumps({body_field: case_input}, ensure_ascii=False).encode("utf-8")
    elif isinstance(case_input, dict):
        payload_bytes = json.dumps(case_input, ensure_ascii=False).encode("utf-8")
    else:
        payload_bytes = json.dumps({"input": case_input}, ensure_ascii=False).encode("utf-8")

    req = urllib.request.Request(url=url, data=payload_bytes, headers=headers, method=method)
    timeout_s = float(target.get("timeout_ms", 30000)) / 1000.0
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            raw_body = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:400]
        return None, f"HTTP {exc.code}: {detail}"
    except urllib.error.URLError as exc:
        return None, f"HTTP request failed: {exc.reason}"

    if target.get("response_format", "text") == "json":
        ok, parsed, err = _parse_json_output(raw_body)
        if not ok:
            return raw_body, err
        field = target.get("response_field")
        if field:
            found, val = _get_nested(parsed, field)
            if not found:
                return parsed, f"Missing response_field {field!r}"
            return val, None
        return parsed, None
    return raw_body.strip() if target.get("strip_output", True) else raw_body, None


def _run_python_target(
    target: dict[str, Any], case: dict[str, Any], base_dir: Path
) -> tuple[Any, str | None]:
    spec = target.get("callable")
    if not spec:
        raise ValueError("python target requires 'callable' ('module:fn')")
    extra_paths = [_resolve_path(p, base_dir) or base_dir for p in (target.get("python_path") or [])]
    extra_paths.append(base_dir)
    fn = _import_callable(spec, extra_paths)

    sig = inspect.signature(fn)
    params = list(sig.parameters.values())
    case_input = case.get("input", case)
    if len(params) >= 2:
        result = fn(case_input, case)
    elif len(params) == 1 and params[0].name in ("case", "record", "row"):
        result = fn(case)
    elif len(params) == 0:
        result = fn()
    else:
        result = fn(case_input)
    return result, None


def _invoke_target(
    target: dict[str, Any], case: dict[str, Any], base_dir: Path
) -> tuple[Any, float, str | None]:
    ttype = target.get("type", "command")
    t0 = time.perf_counter()
    try:
        if ttype == "command":
            output, err = _run_command_target(target, case, base_dir)
        elif ttype == "http":
            output, err = _run_http_target(target, case)
        elif ttype == "python":
            output, err = _run_python_target(target, case, base_dir)
        else:
            raise ValueError(f"Unsupported target type: {ttype!r}")
    except subprocess.TimeoutExpired:
        elapsed = (time.perf_counter() - t0) * 1000.0
        return None, elapsed, f"Target timed out after {target.get('timeout_ms', 30000)} ms"
    except Exception as exc:
        elapsed = (time.perf_counter() - t0) * 1000.0
        return None, elapsed, f"Target exception: {exc}"
    elapsed = (time.perf_counter() - t0) * 1000.0
    return output, elapsed, err


def _grade_exact(
    grader: dict[str, Any], output: Any, case: dict[str, Any]
) -> tuple[bool, float, str]:
    expected = grader.get("value", case.get("expected"))
    if expected is None:
        if grader.get("optional"):
            return True, 1.0, "skipped (no expected value)"
        return False, 0.0, "missing expected value for exact grader"
    actual_str = _to_text(output)
    expected_str = _to_text(expected)
    if grader.get("strip", True):
        actual_str = actual_str.strip()
        expected_str = expected_str.strip()
    if grader.get("case_insensitive", False):
        actual_str = actual_str.lower()
        expected_str = expected_str.lower()
    passed = actual_str == expected_str
    return passed, 1.0 if passed else 0.0, "exact match" if passed else f"expected {expected_str!r}, got {actual_str[:160]!r}"


def _grade_contains(
    grader: dict[str, Any], output: Any, case: dict[str, Any], negate: bool
) -> tuple[bool, float, str]:
    raw_vals = grader.get("values", grader.get("value"))
    if raw_vals is None:
        raw_vals = case.get("forbidden" if negate else "expected_contains")
    if raw_vals is None:
        if grader.get("optional"):
            return True, 1.0, "skipped (no terms)"
        kind = "not_contains" if negate else "contains"
        return False, 0.0, f"missing terms for {kind} grader"

    terms = [raw_vals] if isinstance(raw_vals, str) else [str(v) for v in raw_vals]
    haystack = _to_text(output)
    ci = bool(grader.get("case_insensitive", False))
    haystack_cmp = haystack.lower() if ci else haystack

    hits = [t for t in terms if (t.lower() if ci else t) in haystack_cmp]
    if negate:
        passed = len(hits) == 0
        reason = "no forbidden terms" if passed else f"matched forbidden term(s): {hits}"
    else:
        missing = [t for t in terms if t not in hits]
        passed = len(missing) == 0
        reason = "all terms present" if passed else f"missing term(s): {missing}"
    score = 1.0 if passed else (len(hits) / len(terms) if (not negate and terms) else 0.0)
    return passed, score, reason


def _grade_regex(
    grader: dict[str, Any], output: Any, case: dict[str, Any]
) -> tuple[bool, float, str]:
    pattern = grader.get("pattern", grader.get("value", case.get("expected_regex")))
    if not pattern:
        if grader.get("optional"):
            return True, 1.0, "skipped (no regex pattern)"
        return False, 0.0, "missing pattern for regex grader"
    flags = 0
    for name in grader.get("flags", []):
        flags |= getattr(re, str(name).upper(), 0)
    text = _to_text(output)
    fn = re.fullmatch if grader.get("mode") == "fullmatch" else re.search
    matched = fn(pattern, text, flags=flags) is not None
    return matched, 1.0 if matched else 0.0, "regex matched" if matched else f"did not match /{pattern}/"


def _grade_json_valid(grader: dict[str, Any], output: Any) -> tuple[bool, float, str]:
    ok, parsed, err = _parse_json_output(output)
    if not ok:
        return False, 0.0, err
    expected_type = grader.get("expected_type")
    if expected_type == "object" and not isinstance(parsed, dict):
        return False, 0.0, f"expected JSON object, got {type(parsed).__name__}"
    if expected_type == "array" and not isinstance(parsed, list):
        return False, 0.0, f"expected JSON array, got {type(parsed).__name__}"
    return True, 1.0, "valid JSON"


def _grade_json_fields(
    grader: dict[str, Any], output: Any, case: dict[str, Any]
) -> tuple[bool, float, str]:
    ok, parsed, err = _parse_json_output(output)
    if not ok:
        return False, 0.0, err
    if not isinstance(parsed, dict):
        return False, 0.0, f"json_fields requires JSON object, got {type(parsed).__name__}"

    required = list(grader.get("required") or [])
    equals = dict(grader.get("equals") or {})
    types = dict(grader.get("types") or {})
    if grader.get("use_case_expected") and isinstance(case.get("expected"), dict):
        equals.update(case["expected"])
    if isinstance(case.get("expected_fields"), dict):
        equals.update(case["expected_fields"])

    failures: list[str] = []
    non_null = bool(grader.get("non_null", False))
    for field in required:
        found, val = _get_nested(parsed, field)
        if not found or (non_null and val is None):
            failures.append(f"missing {field}")

    for field, exp_val in equals.items():
        found, val = _get_nested(parsed, field)
        if not found or val != exp_val:
            failures.append(f"{field}: expected {exp_val!r}, got {val!r}")

    type_map: dict[str, Any] = {
        "str": str,
        "int": int,
        "float": (int, float),
        "number": (int, float),
        "bool": bool,
        "list": list,
        "dict": dict,
    }
    for field, tname in types.items():
        found, val = _get_nested(parsed, field)
        expected_cls = type_map.get(str(tname))
        if not found or (expected_cls and not isinstance(val, expected_cls)):
            failures.append(f"{field}: expected type {tname}")

    passed = len(failures) == 0
    return passed, 1.0 if passed else 0.0, "all JSON fields valid" if passed else "; ".join(failures)


def _grade_max_latency(
    grader: dict[str, Any], latency_ms: float, case: dict[str, Any]
) -> tuple[bool, float, str]:
    limit = grader.get("max_ms", grader.get("value", case.get("max_latency_ms")))
    if limit is None:
        return True, 1.0, "skipped (no latency threshold)"
    limit_f = float(limit)
    passed = latency_ms <= limit_f
    return passed, 1.0 if passed else 0.0, f"{latency_ms:.1f}ms <= {limit_f:.1f}ms" if passed else f"{latency_ms:.1f}ms > {limit_f:.1f}ms"


def _grade_python(
    grader: dict[str, Any], output: Any, case: dict[str, Any], base_dir: Path
) -> tuple[bool, float, str]:
    spec = grader.get("callable")
    if not spec:
        raise ValueError("python grader requires 'callable'")
    extra_paths = [_resolve_path(p, base_dir) or base_dir for p in (grader.get("python_path") or [])]
    extra_paths.append(base_dir)
    fn = _import_callable(spec, extra_paths)
    params = list(inspect.signature(fn).parameters.values())
    raw = fn(output, case, grader) if len(params) >= 3 else fn(output, case)

    threshold = float(grader.get("pass_threshold", 0.5))
    if isinstance(raw, bool):
        return raw, 1.0 if raw else 0.0, "passed" if raw else "failed"
    if isinstance(raw, (int, float)):
        score = max(0.0, min(1.0, float(raw)))
        return score >= threshold, score, f"score={score:.3f}"
    if isinstance(raw, dict):
        score = float(raw.get("score", 1.0 if raw.get("passed") else 0.0))
        passed = bool(raw.get("passed", score >= threshold))
        return passed, max(0.0, min(1.0, score)), str(raw.get("reason", ""))
    raise TypeError(f"python grader returned unsupported type: {type(raw).__name__}")


def _grade_judge_command(
    grader: dict[str, Any], output: Any, case: dict[str, Any], base_dir: Path
) -> tuple[bool, float, str]:
    raw_cmd = grader.get("cmd")
    if not raw_cmd:
        raise ValueError("judge_command grader requires 'cmd'")
    use_shell = bool(grader.get("shell", False))
    cmd_arg: str | list[str] = raw_cmd if (isinstance(raw_cmd, str) and use_shell) else (
        shlex.split(raw_cmd) if isinstance(raw_cmd, str) else [str(t) for t in raw_cmd]
    )
    payload = {
        "case": case,
        "output": output,
        "rubric": grader.get("rubric", case.get("rubric", "")),
    }
    cwd = _resolve_path(grader.get("cwd"), base_dir) or base_dir
    timeout_s = float(grader.get("timeout_ms", 45000)) / 1000.0
    proc = subprocess.run(
        cmd_arg,
        input=json.dumps(payload, ensure_ascii=False),
        text=True,
        capture_output=True,
        cwd=str(cwd),
        shell=use_shell,
        timeout=timeout_s,
    )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()[:300]
        return False, 0.0, f"judge command failed ({proc.returncode}): {err}"
    ok, parsed, err = _parse_json_output(proc.stdout.strip())
    if not ok or not isinstance(parsed, dict):
        return False, 0.0, f"judge output must be JSON object: {err}"
    threshold = float(grader.get("pass_threshold", 0.7))
    score = float(parsed.get("score", 1.0 if parsed.get("passed") else 0.0))
    score = max(0.0, min(1.0, score))
    passed = bool(parsed.get("passed", score >= threshold))
    return passed, score, str(parsed.get("reason", ""))


def _evaluate_grader(
    grader: dict[str, Any], output: Any, latency_ms: float, case: dict[str, Any], base_dir: Path
) -> dict[str, Any]:
    gtype = grader.get("type")
    name = grader.get("name") or str(gtype)
    weight = float(grader.get("weight", 1.0))
    try:
        if gtype == "exact":
            passed, score, reason = _grade_exact(grader, output, case)
        elif gtype == "contains":
            passed, score, reason = _grade_contains(grader, output, case, negate=False)
        elif gtype == "not_contains":
            passed, score, reason = _grade_contains(grader, output, case, negate=True)
        elif gtype == "regex":
            passed, score, reason = _grade_regex(grader, output, case)
        elif gtype == "json_valid":
            passed, score, reason = _grade_json_valid(grader, output)
        elif gtype == "json_fields":
            passed, score, reason = _grade_json_fields(grader, output, case)
        elif gtype == "max_latency_ms":
            passed, score, reason = _grade_max_latency(grader, latency_ms, case)
        elif gtype == "python":
            passed, score, reason = _grade_python(grader, output, case, base_dir)
        elif gtype == "judge_command":
            passed, score, reason = _grade_judge_command(grader, output, case, base_dir)
        else:
            raise ValueError(f"Unsupported grader type: {gtype!r}")
    except Exception as exc:
        passed, score, reason = False, 0.0, f"grader error: {exc}"

    return {
        "name": name,
        "type": gtype,
        "passed": bool(passed),
        "score": round(float(score), 4),
        "weight": weight,
        "required": bool(grader.get("required", True)),
        "reason": reason,
    }


def _evaluate_case(
    case: dict[str, Any], config: dict[str, Any], base_dir: Path
) -> dict[str, Any]:
    target = config.get("target") or {}
    output, latency_ms, target_err = _invoke_target(target, case, base_dir)

    base_graders = list(config.get("graders") or [])
    case_graders = list(case.get("graders") or [])
    graders = case_graders if case.get("override_graders") else (base_graders + case_graders)

    if target_err is not None:
        return {
            "id": case.get("id"),
            "tags": case.get("tags") or ([case["category"]] if "category" in case else []),
            "passed": False,
            "score": 0.0,
            "latency_ms": round(latency_ms, 2),
            "error": target_err,
            "output_preview": _to_text(output)[:240],
            "graders": [],
        }

    grader_results = [
        _evaluate_grader(g, output, latency_ms, case, base_dir) for g in graders
    ]
    if not grader_results:
        case_score = 1.0
        case_passed = True
    else:
        total_w = sum(g["weight"] for g in grader_results)
        case_score = (
            sum(g["score"] * g["weight"] for g in grader_results) / total_w
            if total_w > 0
            else statistics.mean(g["score"] for g in grader_results)
        )
        pass_mode = config.get("pass_mode", "all_required")
        threshold = float(config.get("pass_threshold", 0.7))
        if pass_mode == "weighted_threshold":
            case_passed = case_score >= threshold
        else:
            case_passed = all(g["passed"] for g in grader_results if g["required"])

    return {
        "id": case.get("id"),
        "tags": case.get("tags") or ([case["category"]] if "category" in case else []),
        "passed": bool(case_passed),
        "score": round(case_score, 4),
        "latency_ms": round(latency_ms, 2),
        "error": None,
        "output_preview": _to_text(output)[:240],
        "graders": grader_results,
    }


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    idx = (len(sorted_vals) - 1) * pct
    lo = math.floor(idx)
    hi = math.ceil(idx)
    if lo == hi:
        return sorted_vals[lo]
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (idx - lo)


def _aggregate(
    results: list[dict[str, Any]], dataset_path: Path, redact_cases: bool
) -> dict[str, Any]:
    total = len(results)
    passed = sum(1 for r in results if r["passed"])
    errors = sum(1 for r in results if r["error"] is not None)
    failed = total - passed
    avg_score = statistics.mean(r["score"] for r in results) if total else 0.0

    latencies = sorted(r["latency_ms"] for r in results)
    latency_stats = {
        "min": round(latencies[0], 2) if latencies else 0.0,
        "mean": round(statistics.mean(latencies), 2) if latencies else 0.0,
        "p50": round(_percentile(latencies, 0.50), 2),
        "p95": round(_percentile(latencies, 0.95), 2),
        "max": round(latencies[-1], 2) if latencies else 0.0,
    }

    grader_totals: dict[str, dict[str, int]] = {}
    for r in results:
        for g in r["graders"]:
            bucket = grader_totals.setdefault(g["name"], {"passed": 0, "total": 0})
            bucket["total"] += 1
            if g["passed"]:
                bucket["passed"] += 1

    grader_summary = {
        name: {
            "passed": counts["passed"],
            "total": counts["total"],
            "pass_rate": round(counts["passed"] / counts["total"], 4) if counts["total"] else 0.0,
        }
        for name, counts in sorted(grader_totals.items())
    }

    report: dict[str, Any] = {
        "dataset": str(dataset_path) if not redact_cases else dataset_path.name,
        "redacted": redact_cases,
        "timestamp": dt.datetime.now(dt.timezone.utc).isoformat(),
        "summary": {
            "total": total,
            "passed": passed,
            "failed": failed,
            "errors": errors,
            "pass_rate": round(passed / total, 4) if total else 0.0,
            "avg_score": round(avg_score, 4),
        },
        "latency_ms": latency_stats,
        "graders": grader_summary,
    }
    if not redact_cases:
        report["cases"] = results
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run eval_config.json against a JSONL dataset with optional holdout case redaction."
    )
    parser.add_argument("--config", "-c", type=Path, default=Path("eval_config.json"), help="Path to eval_config.json")
    parser.add_argument("--dataset", "-d", type=Path, help="Path to JSONL dataset (overrides --split)")
    parser.add_argument("--split", choices=["dev", "holdout"], default="dev", help="Dataset split key from config")
    parser.add_argument("--verify-holdout", type=Path, default=None, help="Verify dataset against SHA-256 lockfile first")
    parser.add_argument("--redact-cases", action="store_true", help="Omit individual case details from stdout and --output")
    parser.add_argument("--output", "-o", type=Path, default=None, help="Write JSON report to path")
    parser.add_argument("--concurrency", type=int, default=None, help="Parallel worker count (overrides config)")
    parser.add_argument("--limit", type=int, default=None, help="Evaluate only the first N cases")

    args = parser.parse_args(argv)
    try:
        config_path = args.config.resolve()
        config = _load_json(config_path)
        base_dir = config_path.parent

        datasets_cfg = config.get("datasets") or {}
        if args.dataset is not None:
            dataset_path = args.dataset.resolve()
        else:
            raw_ds = datasets_cfg.get(args.split)
            if not raw_ds:
                raise ValueError(f"No dataset path provided and config.datasets.{args.split} is missing")
            dataset_path = _resolve_path(raw_ds, base_dir) or Path(raw_ds)

        lock_path = args.verify_holdout
        if lock_path is None and args.split == "holdout" and datasets_cfg.get("holdout_lock"):
            lock_path = _resolve_path(datasets_cfg["holdout_lock"], base_dir)
        if lock_path is not None:
            _verify_sha256(dataset_path, lock_path)

        cases = _load_jsonl(dataset_path)
        if args.limit is not None and args.limit > 0:
            cases = cases[: args.limit]
    except Exception as exc:
        print(f"Eval setup failed: {exc}", file=sys.stderr)
        return 1

    workers = max(1, int(args.concurrency or config.get("concurrency") or 1))
    if workers == 1 or len(cases) <= 1:
        results = [_evaluate_case(c, config, base_dir) for c in cases]
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            results = list(pool.map(lambda c: _evaluate_case(c, config, base_dir), cases))

    report = _aggregate(results, dataset_path, redact_cases=args.redact_cases)
    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2), encoding="utf-8")

    s = report["summary"]
    lat = report["latency_ms"]
    print(
        f"Eval ({report['dataset']}, redacted={report['redacted']}): "
        f"{s['passed']}/{s['total']} passed ({s['pass_rate'] * 100:.1f}%), "
        f"avg_score={s['avg_score']:.4f}, errors={s['errors']}, "
        f"latency_ms p50={lat['p50']:.1f} p95={lat['p95']:.1f}"
    )
    if not args.redact_cases:
        failed_cases = [r for r in results if not r["passed"]]
        for fc in failed_cases[:10]:
            bad_graders = [f"{g['name']}: {g['reason']}" for g in fc["graders"] if not g["passed"]]
            detail = fc["error"] or "; ".join(bad_graders) or "failed"
            print(f"  FAIL {fc['id']} (score={fc['score']:.3f}): {detail}")
        if len(failed_cases) > 10:
            print(f"  ... and {len(failed_cases) - 10} more failing case(s)")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
