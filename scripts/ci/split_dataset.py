#!/usr/bin/env python3
"""Deterministic JSONL dataset splitter with SHA-256 holdout locking."""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import random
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
    parser.add_argument("--output-dir", "-o", type=Path, default=Path("."), help="Directory for dev/holdout/lockfile")
    parser.add_argument("--dev-out", type=Path, help="Explicit output path for dev.jsonl")
    parser.add_argument("--holdout-out", type=Path, help="Explicit output path for holdout.jsonl")
    parser.add_argument("--lockfile", type=Path, help="Explicit path for holdout.sha256 lockfile")
    parser.add_argument("--holdout-ratio", type=float, default=0.2, help="Fraction of cases for holdout (default: 0.2)")
    parser.add_argument("--seed", type=int, default=42, help="PRNG seed for deterministic split (default: 42)")
    parser.add_argument("--stratify-key", type=str, default=None, help="Optional JSON field (supports dot-path) to stratify")
    parser.add_argument("--force", action="store_true", help="Overwrite existing dev/holdout/lockfile outputs")
    parser.add_argument("--verify-holdout", action="store_true", help="Verify holdout.jsonl against holdout.sha256 and exit")

    args = parser.parse_args(argv)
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
    if strata_stats:
        summary["strata"] = strata_stats
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
