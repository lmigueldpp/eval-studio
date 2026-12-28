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
import tempfile
import threading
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


_SUITE_LOCK_LINE_RE = re.compile(r"^([0-9a-fA-F]{64})\s+\*?(.+)$")


def _verify_suite_lock(lock_path: Path) -> None:
    if not lock_path.is_file():
        raise ValueError(f"Suite lockfile not found: {lock_path}")
    raw_lines = lock_path.read_text(encoding="utf-8").splitlines()
    entries = [
        (ln_no, ln.strip())
        for ln_no, ln in enumerate(raw_lines, start=1)
        if ln.strip() and not ln.strip().startswith("#")
    ]
    if not entries:
        raise ValueError(f"Suite lockfile is empty: {lock_path}")

    lock_dir = lock_path.resolve().parent
    failures: list[str] = []
    for ln_no, line in entries:
        match = _SUITE_LOCK_LINE_RE.match(line)
        if not match:
            failures.append(f"malformed line {ln_no}: {line!r}")
            continue
        expected = match.group(1).lower()
        raw_path = match.group(2).strip()
        cand = Path(raw_path)
        if cand.is_absolute():
            target = cand
        else:
            rel_to_lock = lock_dir / cand
            rel_to_cwd = Path.cwd() / cand
            target = rel_to_lock if rel_to_lock.is_file() else rel_to_cwd

        if not target.is_file():
            failures.append(f"missing file: {raw_path}")
            continue

        h = hashlib.sha256()
        with target.open("rb") as fh:
            for chunk in iter(lambda: fh.read(65536), b""):
                h.update(chunk)
        actual = h.hexdigest()
        if not hmac.compare_digest(actual, expected):
            failures.append(f"SHA-256 mismatch for {raw_path}: expected {expected}, got {actual}")

    if failures:
        raise ValueError("Suite lock verification failed: " + "; ".join(failures))


def _is_num(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool)


def _extract_tokens_from_mapping(mapping: dict[str, Any]) -> int:
    total = mapping.get("total_tokens")
    if _is_num(total):
        return int(total)
    acc = 0
    for key in ("input_tokens", "prompt_tokens", "output_tokens", "completion_tokens"):
        val = mapping.get(key)
        if _is_num(val):
            acc += int(val)
    return acc


def _extract_cost_tokens(obj: Any) -> tuple[float, int]:
    if not isinstance(obj, dict):
        return 0.0, 0
    cost = 0.0
    tokens = 0
    raw_cost = obj.get("cost_usd")
    if _is_num(raw_cost):
        cost = float(raw_cost)
    raw_tokens = obj.get("tokens")
    if _is_num(raw_tokens):
        tokens = int(raw_tokens)
    elif isinstance(raw_tokens, dict):
        tokens = _extract_tokens_from_mapping(raw_tokens)

    usage = obj.get("usage")
    if isinstance(usage, dict):
        if cost == 0.0 and _is_num(usage.get("cost_usd")):
            cost = float(usage["cost_usd"])
        if tokens == 0:
            tokens = _extract_tokens_from_mapping(usage)
    elif tokens == 0 and _is_num(usage):
        tokens = int(usage)
    return cost, tokens


class JudgeCache:
    """Thread-safe JSON cache for judge_command grader verdicts."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.lock = threading.Lock()
        self.hits = 0
        self.misses = 0
        self.data: dict[str, dict[str, Any]] = {}
        if path.is_file():
            raw = path.read_text(encoding="utf-8").strip()
            if raw:
                loaded = json.loads(raw)
                if not isinstance(loaded, dict):
                    raise ValueError(f"Judge cache must be a JSON object: {path}")
                self.data = loaded

    @staticmethod
    def make_key(grader: dict[str, Any], case: dict[str, Any], output: Any) -> str:
        cmd_val = grader.get("command") if "command" in grader else grader.get("cmd")
        rubric = grader.get("rubric", case.get("rubric", ""))
        case_input = case.get("input", case)
        payload = {
            "version": grader.get("version", "v1"),
            "command": cmd_val,
            "rubric": rubric,
            "input": case_input,
            "output": output,
        }
        serialized = json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str)
        return hashlib.sha256(serialized.encode("utf-8")).hexdigest()

    def get(self, key: str) -> dict[str, Any] | None:
        with self.lock:
            entry = self.data.get(key)
            if entry is not None:
                self.hits += 1
                return dict(entry)
            self.misses += 1
            return None

    def set(self, key: str, passed: bool, score: float, reason: str) -> None:
        with self.lock:
            self.data[key] = {
                "passed": bool(passed),
                "score": float(score),
                "reason": str(reason),
            }

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.lock:
            serialized = json.dumps(self.data, indent=2, sort_keys=True, ensure_ascii=False)
        fd, tmp_name = tempfile.mkstemp(prefix=".judge_cache_", suffix=".tmp", dir=str(self.path.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(serialized)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_name, self.path)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise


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
) -> tuple[Any, str | None, tuple[float, int]]:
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
        return None, f"Command exited {proc.returncode}: {err[:400]}", (0.0, 0)

    raw_out = proc.stdout
    if target.get("strip_output", True) and isinstance(raw_out, str):
        raw_out = raw_out.strip()

    if target.get("output_format", "text") == "json":
        ok, parsed, err = _parse_json_output(raw_out)
        if not ok:
            return raw_out, err, (0.0, 0)
        meta = _extract_cost_tokens(parsed)
        field = target.get("output_field")
        if field:
            found, val = _get_nested(parsed, field)
            if not found:
                return parsed, f"Missing output_field {field!r} in JSON response", meta
            return val, None, meta
        return parsed, None, meta
    return raw_out, None, (0.0, 0)


def _run_http_target(target: dict[str, Any], case: dict[str, Any]) -> tuple[Any, str | None, tuple[float, int]]:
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
        return None, f"HTTP {exc.code}: {detail}", (0.0, 0)
    except urllib.error.URLError as exc:
        return None, f"HTTP request failed: {exc.reason}", (0.0, 0)

    if target.get("response_format", "text") == "json":
        ok, parsed, err = _parse_json_output(raw_body)
        if not ok:
            return raw_body, err, (0.0, 0)
        meta = _extract_cost_tokens(parsed)
        field = target.get("response_field")
        if field:
            found, val = _get_nested(parsed, field)
            if not found:
                return parsed, f"Missing response_field {field!r}", meta
            return val, None, meta
        return parsed, None, meta
    return (raw_body.strip() if target.get("strip_output", True) else raw_body), None, (0.0, 0)


def _run_python_target(
    target: dict[str, Any], case: dict[str, Any], base_dir: Path
) -> tuple[Any, str | None, tuple[float, int]]:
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
    meta = _extract_cost_tokens(result)
    return result, None, meta


def _invoke_target(
    target: dict[str, Any], case: dict[str, Any], base_dir: Path
) -> tuple[Any, float, str | None, tuple[float, int]]:
    ttype = target.get("type", "command")
    t0 = time.perf_counter()
    try:
        if ttype == "command":
            output, err, meta = _run_command_target(target, case, base_dir)
        elif ttype == "http":
            output, err, meta = _run_http_target(target, case)
        elif ttype == "python":
            output, err, meta = _run_python_target(target, case, base_dir)
        else:
            raise ValueError(f"Unsupported target type: {ttype!r}")
    except subprocess.TimeoutExpired:
        elapsed = (time.perf_counter() - t0) * 1000.0
        return None, elapsed, f"Target timed out after {target.get('timeout_ms', 30000)} ms", (0.0, 0)
    except Exception as exc:
        elapsed = (time.perf_counter() - t0) * 1000.0
        return None, elapsed, f"Target exception: {exc}", (0.0, 0)
    elapsed = (time.perf_counter() - t0) * 1000.0
    return output, elapsed, err, meta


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
) -> tuple[bool, float, str, tuple[float, int]]:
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
        return raw, 1.0 if raw else 0.0, "passed" if raw else "failed", (0.0, 0)
    if isinstance(raw, (int, float)):
        score = max(0.0, min(1.0, float(raw)))
        return score >= threshold, score, f"score={score:.3f}", (0.0, 0)
    if isinstance(raw, dict):
        score = float(raw.get("score", 1.0 if raw.get("passed") else 0.0))
        passed = bool(raw.get("passed", score >= threshold))
        return passed, max(0.0, min(1.0, score)), str(raw.get("reason", "")), _extract_cost_tokens(raw)
    raise TypeError(f"python grader returned unsupported type: {type(raw).__name__}")


def _grade_judge_command(
    grader: dict[str, Any],
    output: Any,
    case: dict[str, Any],
    base_dir: Path,
    judge_cache: JudgeCache | None = None,
) -> tuple[bool, float, str, tuple[float, int]]:
    raw_cmd = grader.get("cmd") or grader.get("command")
    if not raw_cmd:
        raise ValueError("judge_command grader requires 'cmd'")

    cache_key: str | None = None
    if judge_cache is not None:
        cache_key = JudgeCache.make_key(grader, case, output)
        cached = judge_cache.get(cache_key)
        if cached is not None:
            return bool(cached["passed"]), float(cached["score"]), str(cached.get("reason", "")), (0.0, 0)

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
        return False, 0.0, f"judge command failed ({proc.returncode}): {err}", (0.0, 0)
    ok, parsed, err = _parse_json_output(proc.stdout.strip())
    if not ok or not isinstance(parsed, dict):
        return False, 0.0, f"judge output must be JSON object: {err}", (0.0, 0)
    threshold = float(grader.get("pass_threshold", 0.7))
    score = float(parsed.get("score", 1.0 if parsed.get("passed") else 0.0))
    score = max(0.0, min(1.0, score))
    passed = bool(parsed.get("passed", score >= threshold))
    raw_reason = parsed.get("reason")
    if raw_reason is None:
        raw_reason = parsed.get("reasoning", "")
    reason = str(raw_reason)
    meta = _extract_cost_tokens(parsed)
    if judge_cache is not None and cache_key is not None:
        judge_cache.set(cache_key, passed, score, reason)
    return passed, score, reason, meta


def _evaluate_grader(
    grader: dict[str, Any],
    output: Any,
    latency_ms: float,
    case: dict[str, Any],
    base_dir: Path,
    judge_cache: JudgeCache | None = None,
    redact_judge_reasoning: bool = False,
) -> tuple[dict[str, Any], tuple[float, int]]:
    gtype = grader.get("type")
    name = grader.get("name") or str(gtype)
    weight = float(grader.get("weight", 1.0))
    meta = (0.0, 0)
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
            passed, score, reason, meta = _grade_python(grader, output, case, base_dir)
        elif gtype == "judge_command":
            passed, score, reason, meta = _grade_judge_command(
                grader, output, case, base_dir, judge_cache=judge_cache
            )
        else:
            raise ValueError(f"Unsupported grader type: {gtype!r}")
    except Exception as exc:
        passed, score, reason = False, 0.0, f"grader error: {exc}"

    if redact_judge_reasoning and gtype == "judge_command":
        reason = "[redacted]"

    return {
        "name": name,
        "type": gtype,
        "passed": bool(passed),
        "score": round(float(score), 4),
        "weight": weight,
        "required": bool(grader.get("required", True)),
        "reason": reason,
    }, meta


def _evaluate_single_case(
    case: dict[str, Any],
    config: dict[str, Any],
    base_dir: Path,
    judge_cache: JudgeCache | None = None,
    redact_judge_reasoning: bool = False,
) -> tuple[dict[str, Any], tuple[float, int]]:
    target = config.get("target") or {}
    output, latency_ms, target_err, target_meta = _invoke_target(target, case, base_dir)
    total_cost, total_tokens = target_meta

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
        }, (total_cost, total_tokens)

    grader_results: list[dict[str, Any]] = []
    for g in graders:
        res, g_meta = _evaluate_grader(
            g,
            output,
            latency_ms,
            case,
            base_dir,
            judge_cache=judge_cache,
            redact_judge_reasoning=redact_judge_reasoning,
        )
        grader_results.append(res)
        total_cost += g_meta[0]
        total_tokens += g_meta[1]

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
    }, (total_cost, total_tokens)


def _evaluate_case(
    case: dict[str, Any],
    config: dict[str, Any],
    base_dir: Path,
    repeats: int = 1,
    judge_cache: JudgeCache | None = None,
    redact_judge_reasoning: bool = False,
) -> dict[str, Any]:
    if repeats <= 1:
        res, (cost, tokens) = _evaluate_single_case(
            case,
            config,
            base_dir,
            judge_cache=judge_cache,
            redact_judge_reasoning=redact_judge_reasoning,
        )
        if cost > 0:
            res["_cost_usd"] = cost
        if tokens > 0:
            res["_tokens"] = tokens
        return res

    runs: list[dict[str, Any]] = []
    total_cost = 0.0
    total_tokens = 0
    for _ in range(repeats):
        res, (cost, tokens) = _evaluate_single_case(
            case,
            config,
            base_dir,
            judge_cache=judge_cache,
            redact_judge_reasoning=redact_judge_reasoning,
        )
        runs.append(res)
        total_cost += cost
        total_tokens += tokens

    pass_count = sum(1 for r in runs if r["passed"])
    majority_passed = pass_count > (repeats / 2.0)
    agree_count = sum(1 for r in runs if r["passed"] == majority_passed)
    representative = next((r for r in runs if r["passed"] == majority_passed), runs[0])

    merged: dict[str, Any] = {
        "id": representative["id"],
        "tags": representative["tags"],
        "passed": bool(majority_passed),
        "score": round(statistics.mean(r["score"] for r in runs), 4),
        "latency_ms": round(statistics.mean(r["latency_ms"] for r in runs), 2),
        "repeat_agreement": round(agree_count / repeats, 4),
        "error": representative["error"],
        "output_preview": representative["output_preview"],
        "graders": representative["graders"],
    }
    if total_cost > 0:
        merged["_cost_usd"] = total_cost
    if total_tokens > 0:
        merged["_tokens"] = total_tokens
    return merged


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
    results: list[dict[str, Any]],
    dataset_path: Path,
    redact_cases: bool,
    repeats: int = 1,
    judge_cache: JudgeCache | None = None,
) -> dict[str, Any]:
    total = len(results)
    passed = sum(1 for r in results if r["passed"])
    errors = sum(1 for r in results if r["error"] is not None)
    failed = total - passed
    avg_score = statistics.mean(r["score"] for r in results) if total else 0.0

    total_cost_usd = sum(float(r.pop("_cost_usd", 0.0)) for r in results)
    total_tokens = sum(int(r.pop("_tokens", 0)) for r in results)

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

    summary_block: dict[str, Any] = {
        "total": total,
        "passed": passed,
        "failed": failed,
        "errors": errors,
        "pass_rate": round(passed / total, 4) if total else 0.0,
        "avg_score": round(avg_score, 4),
    }
    if repeats > 1:
        summary_block["repeats"] = repeats
        summary_block["mean_repeat_agreement"] = (
            round(statistics.mean(r["repeat_agreement"] for r in results), 4) if results else 1.0
        )
    if judge_cache is not None:
        summary_block["cache_hits"] = judge_cache.hits
        summary_block["cache_misses"] = judge_cache.misses
    if total_cost_usd > 0:
        summary_block["total_cost_usd"] = round(total_cost_usd, 6)
    if total_tokens > 0:
        summary_block["total_tokens"] = total_tokens

    report: dict[str, Any] = {
        "dataset": str(dataset_path) if not redact_cases else dataset_path.name,
        "redacted": redact_cases,
        "timestamp": dt.datetime.now(dt.timezone.utc).isoformat(),
        "summary": summary_block,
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
    parser.add_argument("--verify-suite-lock", type=Path, default=None, help="Verify multi-file suite lockfile before running (exit 2 on mismatch)")
    parser.add_argument("--redact-cases", action="store_true", help="Omit individual case details from stdout and --output")
    parser.add_argument("--redact-judge-reasoning", action="store_true", help="Replace judge_command reason fields with '[redacted]'")
    parser.add_argument("--repeats", type=int, default=1, help="Run each case N times and take majority vote (default: 1)")
    parser.add_argument("--cache-file", type=Path, default=None, help="JSON cache file for judge_command grader results")
    parser.add_argument("--min-pass-rate", type=float, default=None, help="Optional CI threshold (0.0-1.0); exit 1 if pass_rate < threshold")
    parser.add_argument("--output", "-o", type=Path, default=None, help="Write JSON report to path")
    parser.add_argument("--concurrency", type=int, default=None, help="Parallel worker count (overrides config)")
    parser.add_argument("--limit", type=int, default=None, help="Evaluate only the first N cases")

    args = parser.parse_args(argv)

    if args.verify_suite_lock is not None:
        try:
            _verify_suite_lock(args.verify_suite_lock)
        except Exception as exc:
            print(f"Suite lock verification failed: {exc}", file=sys.stderr)
            return 2

    try:
        if args.repeats < 1:
            raise ValueError(f"--repeats must be >= 1, got {args.repeats}")
        if args.min_pass_rate is not None and not (0.0 <= args.min_pass_rate <= 1.0):
            raise ValueError(f"--min-pass-rate must be between 0.0 and 1.0, got {args.min_pass_rate}")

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

        judge_cache = JudgeCache(args.cache_file) if args.cache_file is not None else None
    except Exception as exc:
        print(f"Eval setup failed: {exc}", file=sys.stderr)
        return 1

    workers = max(1, int(args.concurrency or config.get("concurrency") or 1))
    if workers == 1 or len(cases) <= 1:
        results = [
            _evaluate_case(
                c,
                config,
                base_dir,
                repeats=args.repeats,
                judge_cache=judge_cache,
                redact_judge_reasoning=args.redact_judge_reasoning,
            )
            for c in cases
        ]
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            results = list(
                pool.map(
                    lambda c: _evaluate_case(
                        c,
                        config,
                        base_dir,
                        repeats=args.repeats,
                        judge_cache=judge_cache,
                        redact_judge_reasoning=args.redact_judge_reasoning,
                    ),
                    cases,
                )
            )

    if judge_cache is not None:
        judge_cache.save()

    report = _aggregate(
        results,
        dataset_path,
        redact_cases=args.redact_cases,
        repeats=args.repeats,
        judge_cache=judge_cache,
    )
    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2), encoding="utf-8")

    s = report["summary"]
    lat = report["latency_ms"]
    extra_parts: list[str] = []
    if args.repeats > 1:
        extra_parts.append(f"repeats={args.repeats} agreement={s['mean_repeat_agreement']:.4f}")
    if judge_cache is not None:
        extra_parts.append(f"cache_hits={s['cache_hits']} cache_misses={s['cache_misses']}")
    if "total_cost_usd" in s:
        extra_parts.append(f"cost=${s['total_cost_usd']:.4f}")
    if "total_tokens" in s:
        extra_parts.append(f"tokens={s['total_tokens']}")
    extra_str = (", " + ", ".join(extra_parts)) if extra_parts else ""

    print(
        f"Eval ({report['dataset']}, redacted={report['redacted']}): "
        f"{s['passed']}/{s['total']} passed ({s['pass_rate'] * 100:.1f}%), "
        f"avg_score={s['avg_score']:.4f}, errors={s['errors']}, "
        f"latency_ms p50={lat['p50']:.1f} p95={lat['p95']:.1f}{extra_str}"
    )
    if not args.redact_cases:
        failed_cases = [r for r in results if not r["passed"]]
        for fc in failed_cases[:10]:
            bad_graders = [f"{g['name']}: {g['reason']}" for g in fc["graders"] if not g["passed"]]
            detail = fc["error"] or "; ".join(bad_graders) or "failed"
            print(f"  FAIL {fc['id']} (score={fc['score']:.3f}): {detail}")
        if len(failed_cases) > 10:
            print(f"  ... and {len(failed_cases) - 10} more failing case(s)")

    if args.min_pass_rate is not None and s["pass_rate"] < args.min_pass_rate:
        print(
            f"Pass rate {s['pass_rate']:.4f} is below --min-pass-rate {args.min_pass_rate:.4f}",
            file=sys.stderr,
        )
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
