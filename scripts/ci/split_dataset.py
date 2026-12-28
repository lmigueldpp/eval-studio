#!/usr/bin/env python3
"""Deterministic JSONL dataset splitter with SHA-256 holdout locking."""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import random
import re
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any


def _get_nested(obj: dict[str, Any], dotted_key: str) -> Any:
    cur: Any = obj
    for part in dotted_key.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return None
    return cur


def _load_jsonl(path: Path) -> list[tuple[str, dict[str, Any]]]:
    if not path.is_file():
        raise FileNotFoundError(f"Input dataset not found: {path}")
    records: list[tuple[str, dict[str, Any]]] = []
    with path.open("r", encoding="utf-8") as fh:
        for lineno, raw_line in enumerate(fh, start=1):
            stripped = raw_line.strip()
            if not stripped:
                continue
            try:
                parsed = json.loads(stripped)
            except json.JSONDecodeError as exc:
                raise ValueError(f"Invalid JSON at {path}:{lineno}: {exc}") from exc
            if not isinstance(parsed, dict):
                raise ValueError(f"Expected JSON object at {path}:{lineno}, got {type(parsed).__name__}")
            records.append((stripped, parsed))
    return records


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _parse_lockfile(lock_path: Path) -> str:
    if not lock_path.is_file():
        raise FileNotFoundError(f"Holdout lockfile not found: {lock_path}")
    content = lock_path.read_text(encoding="utf-8").strip()
    if not content:
        raise ValueError(f"Holdout lockfile is empty: {lock_path}")
    first_line = content.splitlines()[0].strip()
    token = first_line.split()[0].lower()
    if len(token) != 64 or any(c not in "0123456789abcdef" for c in token):
        raise ValueError(f"Malformed SHA-256 digest in lockfile {lock_path}: {first_line!r}")
    return token


_LOCK_LINE_RE = re.compile(r"^([0-9a-fA-F]{64})\s+\*?(.+)$")


def _format_lock_path(file_path: Path, lock_path: Path) -> str:
    resolved_file = file_path.resolve()
    resolved_lock_dir = lock_path.resolve().parent
    try:
        return resolved_file.relative_to(resolved_lock_dir).as_posix()
    except ValueError:
        if file_path.is_absolute():
            return str(file_path)
        return os.path.relpath(resolved_file, resolved_lock_dir)


def create_lockfile(lock_path: Path, files: list[Path]) -> dict[str, Any]:
    """Compute SHA-256 for every listed file and write '<hex>  <path>' lines to lock_path."""
    if not files:
        raise ValueError("At least one file path is required to create a lockfile")
    entries: list[dict[str, str]] = []
    lines: list[str] = []
    seen: set[Path] = set()
    for path in files:
        resolved = path.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        if not path.is_file():
            raise FileNotFoundError(f"File to lock not found: {path}")
        digest = _sha256_file(path)
        rel_str = _format_lock_path(path, lock_path)
        lines.append(f"{digest}  {rel_str}")
        entries.append({"path": rel_str, "sha256": digest})

    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return {
        "lockfile_path": str(lock_path),
        "file_count": len(entries),
        "files": entries,
    }


def verify_lockfile(lock_path: Path) -> dict[str, Any]:
    """Verify every '<hex>  <path>' line in lock_path using hmac.compare_digest."""
    if not lock_path.is_file():
        raise FileNotFoundError(f"Lockfile not found: {lock_path}")
    raw_lines = lock_path.read_text(encoding="utf-8").splitlines()
    entries = [(ln_no, ln.strip()) for ln_no, ln in enumerate(raw_lines, start=1) if ln.strip() and not ln.strip().startswith("#")]
    if not entries:
        raise ValueError(f"Lockfile is empty: {lock_path}")

    lock_dir = lock_path.resolve().parent
    missing: list[str] = []
    mismatched: list[dict[str, str]] = []
    malformed: list[str] = []
    verified_files: list[str] = []

    for ln_no, line in entries:
        match = _LOCK_LINE_RE.match(line)
        if not match:
            malformed.append(f"line {ln_no}: {line!r}")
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
            missing.append(raw_path)
            continue

        actual = _sha256_file(target)
        if hmac.compare_digest(actual, expected):
            verified_files.append(raw_path)
        else:
            mismatched.append({"path": raw_path, "expected_sha256": expected, "actual_sha256": actual})

    ok = not missing and not mismatched and not malformed
    return {
        "verified": ok,
        "lockfile_path": str(lock_path),
        "checked_count": len(entries),
        "verified_files": verified_files,
        "missing_files": missing,
        "mismatched_files": mismatched,
        "malformed_lines": malformed,
    }


def verify_holdout(holdout_path: Path, lock_path: Path) -> dict[str, Any]:
    """Verify holdout JSONL matches the SHA-256 lockfile."""
    if not holdout_path.is_file():
        raise FileNotFoundError(f"Holdout dataset not found: {holdout_path}")
    expected = _parse_lockfile(lock_path)
    actual = _sha256_file(holdout_path)
    matched = hmac.compare_digest(actual, expected)
    return {
        "verified": matched,
        "holdout_path": str(holdout_path),
        "lockfile_path": str(lock_path),
        "expected_sha256": expected,
        "actual_sha256": actual,
    }


def _allocate_stratified_counts(
    groups: dict[str, list[tuple[str, dict[str, Any]]]],
    target_total: int,
) -> dict[str, int]:
    total_items = sum(len(v) for v in groups.values())
    counts: dict[str, int] = {}
    remainders: list[tuple[float, str]] = []
    for key in sorted(groups.keys()):
        size = len(groups[key])
        quota = (size * target_total) / total_items
        base = min(size, int(quota))
        counts[key] = base
        remainders.append((quota - base, key))

    shortfall = target_total - sum(counts.values())
    remainders.sort(key=lambda item: (item[0], item[1]), reverse=True)
    for _, key in remainders:
        if shortfall <= 0:
            break
        if counts[key] < len(groups[key]):
            counts[key] += 1
            shortfall -= 1
    return counts


def split_records(
    records: list[tuple[str, dict[str, Any]]],
    holdout_ratio: float,
    seed: int,
    stratify_key: str | None,
) -> tuple[list[str], list[str], dict[str, dict[str, int]]]:
    """Deterministically split JSONL lines into (dev_lines, holdout_lines, strata_stats)."""
    total = len(records)
    if total < 2:
        raise ValueError(f"Need at least 2 records to split into dev and holdout, got {total}")
    if not (0.0 < holdout_ratio < 1.0):
        raise ValueError(f"--holdout-ratio must be strictly between 0 and 1, got {holdout_ratio}")

    rng = random.Random(seed)
    target_holdout = max(1, min(total - 1, round(total * holdout_ratio)))

    if not stratify_key:
        pool = [line for line, _ in records]
        rng.shuffle(pool)
        holdout_lines = pool[:target_holdout]
        dev_lines = pool[target_holdout:]
        return dev_lines, holdout_lines, {}

    groups: dict[str, list[tuple[str, dict[str, Any]]]] = defaultdict(list)
    for raw_line, obj in records:
        val = _get_nested(obj, stratify_key)
        stratum = "__missing__" if val is None else str(val)
        groups[stratum].append((raw_line, obj))

    alloc = _allocate_stratified_counts(groups, target_holdout)
    dev_lines: list[str] = []
    holdout_lines: list[str] = []
    strata_stats: dict[str, dict[str, int]] = {}

    for key in sorted(groups.keys()):
        bucket = [line for line, _ in groups[key]]
        rng.shuffle(bucket)
        k = alloc[key]
        h_part = bucket[:k]
        d_part = bucket[k:]
        holdout_lines.extend(h_part)
        dev_lines.extend(d_part)
        strata_stats[key] = {"total": len(bucket), "dev": len(d_part), "holdout": len(h_part)}

    rng.shuffle(dev_lines)
    rng.shuffle(holdout_lines)
    return dev_lines, holdout_lines, strata_stats


def _write_lines(path: Path, lines: list[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fh:
        for line in lines:
            fh.write(line)
            fh.write("\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Split a JSONL eval dataset into deterministic dev/holdout files with SHA-256 locking."
    )
    parser.add_argument("--input", "-i", type=Path, help="Path to source JSONL dataset")
    parser.add_argument(
        "--output-dir", "--out-dir", "-o", dest="output_dir", type=Path, default=Path("."),
        help="Directory for dev/holdout/lockfile",
    )
    parser.add_argument("--dev-out", type=Path, help="Explicit output path for dev.jsonl")
    parser.add_argument("--holdout-out", type=Path, help="Explicit output path for holdout.jsonl")
    parser.add_argument("--lockfile", type=Path, help="Explicit path for holdout.sha256 lockfile")
    parser.add_argument("--holdout-ratio", type=float, default=0.2, help="Fraction of cases for holdout (default: 0.2)")
    parser.add_argument("--seed", type=int, default=42, help="PRNG seed for deterministic split (default: 42)")
    parser.add_argument("--stratify-key", type=str, default=None, help="Optional JSON field (supports dot-path) to stratify")
    parser.add_argument("--force", action="store_true", help="Overwrite existing dev/holdout/lockfile outputs")
    parser.add_argument("--verify-holdout", action="store_true", help="Verify holdout.jsonl against holdout.sha256 and exit")
    parser.add_argument("--create-lock", type=Path, default=None, help="Create multi-file SHA-256 lockfile at PATH")
    parser.add_argument("--files", type=Path, nargs="+", default=None, help="Files to lock when using --create-lock")
    parser.add_argument("--verify-lock", type=Path, default=None, help="Verify multi-file SHA-256 lockfile at PATH")
    parser.add_argument(
        "--lock-extra", type=Path, nargs="+", default=None,
        help="Extra files to include with holdout.jsonl in suite.sha256 during split",
    )

    args = parser.parse_args(argv)

    if args.create_lock is not None:
        if not args.files:
            parser.error("--files is required with --create-lock")
        try:
            result = create_lockfile(args.create_lock, args.files)
        except Exception as exc:
            print(f"Error creating lockfile: {exc}", file=sys.stderr)
            return 1
        print(json.dumps(result, indent=2))
        return 0

    if args.verify_lock is not None:
        try:
            result = verify_lockfile(args.verify_lock)
        except Exception as exc:
            print(json.dumps({"verified": False, "error": str(exc)}, indent=2), file=sys.stderr)
            return 1
        if not result["verified"]:
            parts: list[str] = []
            if result["missing_files"]:
                parts.append(f"missing: {', '.join(result['missing_files'])}")
            if result["mismatched_files"]:
                parts.append(
                    "mismatched: "
                    + ", ".join(m["path"] for m in result["mismatched_files"])
                )
            if result["malformed_lines"]:
                parts.append(f"malformed: {', '.join(result['malformed_lines'])}")
            print(f"Lock verification FAILED ({args.verify_lock}): {'; '.join(parts)}", file=sys.stderr)
            print(json.dumps(result, indent=2), file=sys.stderr)
            return 1
        print(json.dumps(result, indent=2))
        return 0

    holdout_path = args.holdout_out or (args.output_dir / "holdout.jsonl")
    lock_path = args.lockfile or (args.output_dir / "holdout.sha256")

    if args.verify_holdout:
        try:
            result = verify_holdout(holdout_path, lock_path)
        except Exception as exc:
            print(json.dumps({"verified": False, "error": str(exc)}, indent=2), file=sys.stderr)
            return 1
        print(json.dumps(result, indent=2))
        return 0 if result["verified"] else 1

    if args.input is None:
        parser.error("--input is required unless --verify-holdout is specified")

    dev_path = args.dev_out or (args.output_dir / "dev.jsonl")
    if not args.force:
        existing = [p for p in (dev_path, holdout_path, lock_path) if p.exists()]
        if existing:
            joined = ", ".join(str(p) for p in existing)
            print(
                f"Refusing to overwrite existing locked dataset file(s): {joined}. Pass --force to re-split.",
                file=sys.stderr,
            )
            return 1

    try:
        records = _load_jsonl(args.input)
        dev_lines, holdout_lines, strata_stats = split_records(
            records=records,
            holdout_ratio=args.holdout_ratio,
            seed=args.seed,
            stratify_key=args.stratify_key,
        )
    except Exception as exc:
        print(f"Error splitting dataset: {exc}", file=sys.stderr)
        return 1

    _write_lines(dev_path, dev_lines)
    _write_lines(holdout_path, holdout_lines)
    digest = _sha256_file(holdout_path)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path.write_text(f"{digest}  {holdout_path.name}\n", encoding="utf-8")

    suite_lock_info: dict[str, Any] | None = None
    if args.lock_extra:
        suite_lock_path = args.output_dir / "suite.sha256"
        try:
            suite_lock_info = create_lockfile(suite_lock_path, [holdout_path, *args.lock_extra])
        except Exception as exc:
            print(f"Error creating suite lockfile: {exc}", file=sys.stderr)
            return 1

    summary: dict[str, Any] = {
        "total": len(records),
        "dev_count": len(dev_lines),
        "holdout_count": len(holdout_lines),
        "holdout_ratio_actual": round(len(holdout_lines) / len(records), 4),
        "seed": args.seed,
        "stratify_key": args.stratify_key,
        "dev_path": str(dev_path),
        "holdout_path": str(holdout_path),
        "lockfile_path": str(lock_path),
        "holdout_sha256": digest,
    }
    if suite_lock_info is not None:
        summary["suite_lockfile_path"] = suite_lock_info["lockfile_path"]
        summary["suite_lock_files"] = suite_lock_info["files"]
    if strata_stats:
        summary["strata"] = strata_stats
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
