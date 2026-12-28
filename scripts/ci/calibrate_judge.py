#!/usr/bin/env python3
"""Judge calibration toolkit: 3-way stratified split, TPR/TNR metrics, Cohen's kappa, and Rogan-Gladen correction."""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any


_POS_STRINGS = frozenset({"pass", "yes", "true", "1"})
_NEG_STRINGS = frozenset({"fail", "no", "false", "0"})


def parse_label(val: Any) -> bool:
    """Parse flexible binary label representations into True (PASS) or False (FAIL)."""
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        if val == 1 or val == 1.0:
            return True
        if val == 0 or val == 0.0:
            return False
        raise ValueError(f"Unsupported numeric binary label: {val!r} (expected 1 or 0)")
    if isinstance(val, str):
        norm = val.strip().lower()
        if norm in _POS_STRINGS:
            return True
        if norm in _NEG_STRINGS:
            return False
        raise ValueError(f"Unsupported string binary label: {val!r}")
    raise ValueError(f"Unsupported binary label type {type(val).__name__}: {val!r}")


def _get_nested(obj: dict[str, Any], dotted_key: str) -> tuple[bool, Any]:
    cur: Any = obj
    for part in dotted_key.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return False, None
    return True, cur


def _load_jsonl(path: Path) -> list[tuple[str, dict[str, Any]]]:
    if not path.is_file():
        raise FileNotFoundError(f"JSONL file not found: {path}")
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
    if not records:
        raise ValueError(f"JSONL file is empty: {path}")
    return records


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _largest_remainder_counts(weights: dict[str, int], target_total: int) -> dict[str, int]:
    total_items = sum(weights.values())
    if total_items == 0 or target_total == 0:
        return {k: 0 for k in weights}
    counts: dict[str, int] = {}
    remainders: list[tuple[float, str]] = []
    for key in sorted(weights.keys()):
        size = weights[key]
        quota = (size * target_total) / total_items
        base = min(size, int(quota))
        counts[key] = base
        remainders.append((quota - base, key))

    shortfall = target_total - sum(counts.values())
    remainders.sort(key=lambda item: (item[0], item[1]), reverse=True)
    for _, key in remainders:
        if shortfall <= 0:
            break
        if counts[key] < weights[key]:
            counts[key] += 1
            shortfall -= 1
    return counts


def _allocate_three_way_totals(total: int, ratios: tuple[float, float, float]) -> tuple[int, int, int]:
    if total < 3:
        raise ValueError(f"Need at least 3 records for a 3-way train/dev/test split, got {total}")
    quotas = [total * r for r in ratios]
    counts = [int(q) for q in quotas]
    shortfall = total - sum(counts)
    order = sorted(range(3), key=lambda idx: (quotas[idx] - counts[idx], -idx), reverse=True)
    for idx in order:
        if shortfall <= 0:
            break
        counts[idx] += 1
        shortfall -= 1
    # Ensure non-empty splits whenever total >= 3
    for idx in range(3):
        if counts[idx] == 0:
            donor = max(range(3), key=lambda j: counts[j])
            counts[donor] -= 1
            counts[idx] += 1
    return counts[0], counts[1], counts[2]


def _count_pass_fail(items: list[tuple[str, bool]]) -> dict[str, Any]:
    total = len(items)
    passed = sum(1 for _, lbl in items if lbl)
    failed = total - passed
    return {
        "count": total,
        "pass": passed,
        "fail": failed,
        "pass_rate": round(passed / total, 4) if total else 0.0,
    }


def _cmd_split(args: argparse.Namespace) -> int:
    ratios = (args.train_ratio, args.dev_ratio, args.test_ratio)
    if any(r <= 0.0 for r in ratios):
        raise ValueError(f"Split ratios must all be > 0, got {ratios}")
    if abs(sum(ratios) - 1.0) > 1e-6:
        raise ValueError(f"Split ratios must sum to 1.0, got {sum(ratios):.6f}")

    out_dir: Path = args.out_dir
    train_path = out_dir / "train.jsonl"
    dev_path = out_dir / "dev.jsonl"
    test_path = out_dir / "test.jsonl"
    lock_path = out_dir / "test.sha256"

    if not args.force:
        existing = [p for p in (train_path, dev_path, test_path, lock_path) if p.exists()]
        if existing:
            joined = ", ".join(str(p) for p in existing)
            print(
                f"Refusing to overwrite existing file(s): {joined}. Pass --force to overwrite.",
                file=sys.stderr,
            )
            return 1

    records = _load_jsonl(args.input)
    groups: dict[str, list[tuple[str, bool]]] = defaultdict(list)
    for idx, (raw_line, obj) in enumerate(records, start=1):
        found, raw_label = _get_nested(obj, args.label_key)
        if not found:
            raise ValueError(f"Missing label key {args.label_key!r} in record #{idx}")
        label_bool = parse_label(raw_label)
        label_tag = "PASS" if label_bool else "FAIL"
        if args.stratify_key:
            _, extra_val = _get_nested(obj, args.stratify_key)
            extra_tag = "__missing__" if extra_val is None else str(extra_val)
            stratum = f"{label_tag}|{extra_tag}"
        else:
            stratum = label_tag
        groups[stratum].append((raw_line, label_bool))

    n_train, n_dev, n_test = _allocate_three_way_totals(len(records), ratios)
    rng = random.Random(args.seed)

    # Shuffle each stratum once, then allocate train, dev, and test proportionally.
    shuffled: dict[str, list[tuple[str, bool]]] = {}
    for key in sorted(groups.keys()):
        bucket = list(groups[key])
        rng.shuffle(bucket)
        shuffled[key] = bucket

    train_alloc = _largest_remainder_counts({k: len(v) for k, v in shuffled.items()}, n_train)
    train_items: list[tuple[str, bool]] = []
    remaining: dict[str, list[tuple[str, bool]]] = {}
    for key in sorted(shuffled.keys()):
        k = train_alloc[key]
        train_items.extend(shuffled[key][:k])
        remaining[key] = shuffled[key][k:]

    dev_alloc = _largest_remainder_counts({k: len(v) for k, v in remaining.items()}, n_dev)
    dev_items: list[tuple[str, bool]] = []
    test_items: list[tuple[str, bool]] = []
    for key in sorted(remaining.keys()):
        k = dev_alloc[key]
        dev_items.extend(remaining[key][:k])
        test_items.extend(remaining[key][k:])

    rng.shuffle(train_items)
    rng.shuffle(dev_items)
    rng.shuffle(test_items)

    out_dir.mkdir(parents=True, exist_ok=True)
    for path, items in ((train_path, train_items), (dev_path, dev_items), (test_path, test_items)):
        with path.open("w", encoding="utf-8") as fh:
            for line, _ in items:
                fh.write(line)
                fh.write("\n")

    test_digest = _sha256_file(test_path)
    lock_path.write_text(f"{test_digest}  {test_path.name}\n", encoding="utf-8")

    summary = {
        "total": len(records),
        "seed": args.seed,
        "label_key": args.label_key,
        "stratify_key": args.stratify_key,
        "splits": {
            "train": {**_count_pass_fail(train_items), "path": str(train_path)},
            "dev": {**_count_pass_fail(dev_items), "path": str(dev_path)},
            "test": {**_count_pass_fail(test_items), "path": str(test_path)},
        },
        "test_sha256": test_digest,
        "lockfile": str(lock_path),
    }
    if args.json:
        print(json.dumps(summary, indent=2))
    else:
        print(f"Stratified 3-way split complete (total={len(records)}, seed={args.seed}):")
        for name in ("train", "dev", "test"):
            s = summary["splits"][name]
            print(
                f"  {name:5s}: {s['count']:4d} (PASS={s['pass']}, FAIL={s['fail']}, "
                f"pass_rate={s['pass_rate'] * 100:.1f}%) -> {s['path']}"
            )
        print(f"  test.sha256: {test_digest} -> {lock_path}")
    return 0


def _load_paired_labels(
    *,
    input_path: Path | None,
    labels_path: Path | None,
    preds_path: Path | None,
    id_key: str,
    label_key: str,
    pred_key: str,
) -> list[tuple[bool, bool]]:
    if input_path is not None:
        if labels_path is not None or preds_path is not None:
            raise ValueError("Pass either --input OR (--labels and --preds), not both")
        records = _load_jsonl(input_path)
        pairs: list[tuple[bool, bool]] = []
        for idx, (_, obj) in enumerate(records, start=1):
            found_l, raw_l = _get_nested(obj, label_key)
            found_p, raw_p = _get_nested(obj, pred_key)
            if not found_l:
                raise ValueError(f"Missing label key {label_key!r} at record #{idx} in {input_path}")
            if not found_p:
                raise ValueError(f"Missing pred key {pred_key!r} at record #{idx} in {input_path}")
            pairs.append((parse_label(raw_l), parse_label(raw_p)))
        return pairs

    if labels_path is None or preds_path is None:
        raise ValueError("Provide either --input <jsonl> OR both --labels <jsonl> and --preds <jsonl>")

    label_rows = _load_jsonl(labels_path)
    pred_rows = _load_jsonl(preds_path)

    labels_by_id: dict[str, bool] = {}
    for idx, (_, obj) in enumerate(label_rows, start=1):
        found_id, raw_id = _get_nested(obj, id_key)
        if not found_id or raw_id is None:
            raise ValueError(f"Missing id key {id_key!r} at record #{idx} in {labels_path}")
        sid = str(raw_id)
        if sid in labels_by_id:
            raise ValueError(f"Duplicate id {sid!r} in {labels_path}")
        found_l, raw_l = _get_nested(obj, label_key)
        if not found_l:
            raise ValueError(f"Missing label key {label_key!r} for id {sid!r} in {labels_path}")
        labels_by_id[sid] = parse_label(raw_l)

    preds_by_id: dict[str, bool] = {}
    for idx, (_, obj) in enumerate(pred_rows, start=1):
        found_id, raw_id = _get_nested(obj, id_key)
        if not found_id or raw_id is None:
            raise ValueError(f"Missing id key {id_key!r} at record #{idx} in {preds_path}")
        sid = str(raw_id)
        if sid in preds_by_id:
            raise ValueError(f"Duplicate id {sid!r} in {preds_path}")
        found_p, raw_p = _get_nested(obj, pred_key)
        if not found_p:
            raise ValueError(f"Missing pred key {pred_key!r} for id {sid!r} in {preds_path}")
        preds_by_id[sid] = parse_label(raw_p)

    missing_in_preds = sorted(set(labels_by_id) - set(preds_by_id))
    missing_in_labels = sorted(set(preds_by_id) - set(labels_by_id))
    if missing_in_preds or missing_in_labels:
        raise ValueError(
            f"ID mismatch between {labels_path} and {preds_path}: "
            f"missing_in_preds={missing_in_preds[:5]}, missing_in_labels={missing_in_labels[:5]}"
        )

    return [(labels_by_id[sid], preds_by_id[sid]) for sid in labels_by_id]


def _compute_confusion(pairs: list[tuple[bool, bool]]) -> dict[str, Any]:
    tp = sum(1 for lbl, pred in pairs if lbl and pred)
    fp = sum(1 for lbl, pred in pairs if not lbl and pred)
    tn = sum(1 for lbl, pred in pairs if not lbl and not pred)
    fn = sum(1 for lbl, pred in pairs if lbl and not pred)
    total = len(pairs)
    tpr = tp / (tp + fn) if (tp + fn) > 0 else 0.0
    tnr = tn / (tn + fp) if (tn + fp) > 0 else 0.0
    balanced_accuracy = (tpr + tnr) / 2.0
    raw_accuracy = (tp + tn) / total if total > 0 else 0.0
    return {
        "total": total,
        "tp": tp,
        "fp": fp,
        "tn": tn,
        "fn": fn,
        "tpr": tpr,
        "tnr": tnr,
        "balanced_accuracy": balanced_accuracy,
        "raw_accuracy": raw_accuracy,
    }


def _cmd_metrics(args: argparse.Namespace) -> int:
    pairs = _load_paired_labels(
        input_path=args.input,
        labels_path=args.labels,
        preds_path=args.preds,
        id_key=args.id_key,
        label_key=args.label_key,
        pred_key=args.pred_key,
    )
    m = _compute_confusion(pairs)
    tpr = m["tpr"]
    tnr = m["tnr"]
    min_tpr = args.min_tpr
    min_tnr = args.min_tnr

    if tpr >= max(0.90, min_tpr) and tnr >= max(0.90, min_tnr):
        status = "GREAT"
    elif tpr >= min_tpr and tnr >= min_tnr:
        status = "GOOD"
    else:
        status = "FAIL"

    payload = {
        "total": m["total"],
        "tp": m["tp"],
        "fp": m["fp"],
        "tn": m["tn"],
        "fn": m["fn"],
        "tpr": round(tpr, 4),
        "tnr": round(tnr, 4),
        "balanced_accuracy": round(m["balanced_accuracy"], 4),
        "raw_accuracy": round(m["raw_accuracy"], 4),
        "raw_accuracy_note": "Informational only; check TPR and TNR separately for class imbalance.",
        "min_tpr": min_tpr,
        "min_tnr": min_tnr,
        "status": status,
    }

    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(
            f"Judge Metrics (n={m['total']}): status={status} "
            f"[targets: TPR>={min_tpr * 100:.1f}%, TNR>={min_tnr * 100:.1f}%]"
        )
        print(f"  Confusion: TP={m['tp']} FP={m['fp']} TN={m['tn']} FN={m['fn']}")
        print(
            f"  TPR={tpr * 100:.1f}%  TNR={tnr * 100:.1f}%  "
            f"Balanced Acc={m['balanced_accuracy'] * 100:.1f}%"
        )
        print(
            f"  Raw Acc (informational only)={m['raw_accuracy'] * 100:.1f}%"
        )

    if args.fail_below_target and status == "FAIL":
        return 1
    return 0


def _cmd_kappa(args: argparse.Namespace) -> int:
    if args.input is not None:
        if args.file_a is not None or args.file_b is not None:
            raise ValueError("Pass either --input OR (--file-a and --file-b), not both")
        if not args.annotator_a or not args.annotator_b:
            raise ValueError("--annotator-a and --annotator-b are required with --input")
        pairs = _load_paired_labels(
            input_path=args.input,
            labels_path=None,
            preds_path=None,
            id_key=args.id_key,
            label_key=args.annotator_a,
            pred_key=args.annotator_b,
        )
    else:
        if args.file_a is None or args.file_b is None:
            raise ValueError("Provide either --input with --annotator-a/--annotator-b OR --file-a and --file-b")
        pairs = _load_paired_labels(
            input_path=None,
            labels_path=args.file_a,
            preds_path=args.file_b,
            id_key=args.id_key,
            label_key=args.label_key,
            pred_key=args.label_key,
        )

    n = len(pairs)
    pp = sum(1 for a, b in pairs if a and b)
    pf = sum(1 for a, b in pairs if a and not b)
    fp = sum(1 for a, b in pairs if not a and b)
    ff = sum(1 for a, b in pairs if not a and not b)

    p_o = (pp + ff) / n
    p_a_pos = (pp + pf) / n
    p_b_pos = (pp + fp) / n
    p_a_neg = (fp + ff) / n
    p_b_neg = (pf + ff) / n
    p_e = (p_a_pos * p_b_pos) + (p_a_neg * p_b_neg)

    degenerate_pe = abs(1.0 - p_e) < 1e-12
    if degenerate_pe:
        kappa = 1.0 if p_o == 1.0 else 0.0
    else:
        kappa = (p_o - p_e) / (1.0 - p_e)

    if kappa > 0.8:
        verdict = "CLEAR"
    elif kappa >= 0.6:
        verdict = "USABLE_CLARIFY"
    else:
        verdict = "REWRITE_CRITERIA"

    payload: dict[str, Any] = {
        "n": n,
        "matrix": {"both_pass": pp, "a_pass_b_fail": pf, "a_fail_b_pass": fp, "both_fail": ff},
        "raw_agreement": round(p_o, 4),
        "raw_agreement_pct": round(p_o * 100.0, 2),
        "expected_agreement": round(p_e, 4),
        "kappa": round(kappa, 4),
        "verdict": verdict,
    }
    if degenerate_pe:
        payload["note"] = "Expected chance agreement p_e == 1.0 (zero label variance); kappa clamped."

    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(
            f"Inter-Annotator Agreement (n={n}): kappa={kappa:.4f} ({verdict}), "
            f"raw_agreement={p_o * 100:.1f}%, p_e={p_e:.4f}"
        )
        print(f"  Matrix: ++={pp}, +-={pf}, -+={fp}, --={ff}")
        if degenerate_pe:
            print(f"  Note: {payload['note']}")
    return 0


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    idx = (len(sorted_vals) - 1) * pct
    lo = int(idx)
    hi = min(len(sorted_vals) - 1, lo + 1)
    frac = idx - lo
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * frac


def _clip(val: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return max(lo, min(hi, val))


def _rogan_gladen(p_obs: float, tpr: float, tnr: float) -> float | None:
    denom = tpr + tnr - 1.0
    if denom <= 1e-9:
        return None
    return _clip((p_obs + tnr - 1.0) / denom, 0.0, 1.0)


def _cmd_correct(args: argparse.Namespace) -> int:
    if args.bootstrap < 1:
        raise ValueError(f"--bootstrap must be >= 1, got {args.bootstrap}")

    test_pairs = _load_paired_labels(
        input_path=args.test,
        labels_path=None,
        preds_path=None,
        id_key="id",
        label_key=args.label_key,
        pred_key=args.pred_key,
    )
    unlabeled_rows = _load_jsonl(args.unlabeled)
    unlabeled_preds: list[bool] = []
    for idx, (_, obj) in enumerate(unlabeled_rows, start=1):
        found_p, raw_p = _get_nested(obj, args.pred_key)
        if not found_p:
            raise ValueError(f"Missing pred key {args.pred_key!r} at record #{idx} in {args.unlabeled}")
        unlabeled_preds.append(parse_label(raw_p))

    cm = _compute_confusion(test_pairs)
    tpr = cm["tpr"]
    tnr = cm["tnr"]
    p_obs = sum(1 for p in unlabeled_preds if p) / len(unlabeled_preds)

    has_pos = (cm["tp"] + cm["fn"]) > 0
    has_neg = (cm["tn"] + cm["fp"]) > 0
    denom = tpr + tnr - 1.0
    theta_hat = _rogan_gladen(p_obs, tpr, tnr) if (has_pos and has_neg) else None
    valid = theta_hat is not None

    warning: str | None = None
    ci_low: float | None = None
    ci_high: float | None = None

    if not valid:
        if not has_pos or not has_neg:
            warning = (
                "Degenerate test set: missing positive or negative ground-truth examples; "
                "cannot estimate both TPR and TNR."
            )
        else:
            warning = (
                f"Invalid Rogan-Gladen correction: TPR + TNR = {tpr + tnr:.4f} <= 1.0 "
                f"(denominator={denom:.4f} is <= 0 or near zero; judge is no better than random/inverted)."
            )
    else:
        rng = random.Random(args.seed)
        n_test = len(test_pairs)
        n_unlabeled = len(unlabeled_preds)
        boot_thetas: list[float] = []
        for _ in range(args.bootstrap):
            b_test = rng.choices(test_pairs, k=n_test)
            b_unlab = rng.choices(unlabeled_preds, k=n_unlabeled)
            b_cm = _compute_confusion(b_test)
            if (b_cm["tp"] + b_cm["fn"]) == 0 or (b_cm["tn"] + b_cm["fp"]) == 0:
                continue
            b_p_obs = sum(1 for p in b_unlab if p) / n_unlabeled
            b_theta = _rogan_gladen(b_p_obs, b_cm["tpr"], b_cm["tnr"])
            if b_theta is not None:
                boot_thetas.append(b_theta)

        if boot_thetas:
            boot_thetas.sort()
            ci_low = round(_percentile(boot_thetas, 0.025), 4)
            ci_high = round(_percentile(boot_thetas, 0.975), 4)
        else:
            valid = False
            warning = "All bootstrap resamples produced degenerate TPR + TNR <= 1.0."

    payload: dict[str, Any] = {
        "valid": valid,
        "test_count": len(test_pairs),
        "unlabeled_count": len(unlabeled_preds),
        "tpr": round(tpr, 4),
        "tnr": round(tnr, 4),
        "p_obs": round(p_obs, 4),
        "theta_hat": round(theta_hat, 4) if theta_hat is not None else None,
        "ci_95": [ci_low, ci_high] if (ci_low is not None and ci_high is not None) else None,
        "ci_low": ci_low,
        "ci_high": ci_high,
        "bootstrap": args.bootstrap,
        "seed": args.seed,
    }
    if warning:
        payload["warning"] = warning

    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(
            f"Rogan-Gladen Bias Correction (test={len(test_pairs)}, unlabeled={len(unlabeled_preds)}): "
            f"TPR={tpr * 100:.1f}%, TNR={tnr * 100:.1f}%, p_obs={p_obs * 100:.1f}%"
        )
        if valid and theta_hat is not None:
            print(
                f"  theta_hat={theta_hat * 100:.2f}% "
                f"(95% CI: [{ci_low * 100:.2f}%, {ci_high * 100:.2f}%])"
            )
        else:
            print(f"  WARNING (valid=false): {warning}", file=sys.stderr)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="LLM-judge calibration toolkit (split, metrics, kappa, Rogan-Gladen correction)."
    )
    sub = parser.add_subparsers(dest="subcommand", required=True)

    p_split = sub.add_parser("split", help="Stratified 3-way train/dev/test split with test.sha256 lockfile.")
    p_split.add_argument("--input", "-i", type=Path, required=True, help="Source labeled JSONL path")
    p_split.add_argument("--out-dir", "-o", type=Path, required=True, help="Output directory")
    p_split.add_argument("--label-key", type=str, default="label", help="Label field (supports dot-path)")
    p_split.add_argument("--stratify-key", type=str, default=None, help="Optional secondary stratify field")
    p_split.add_argument("--seed", type=int, default=42, help="Random seed (default: 42)")
    p_split.add_argument("--train-ratio", type=float, default=0.15, help="Train split fraction (default: 0.15)")
    p_split.add_argument("--dev-ratio", type=float, default=0.40, help="Dev split fraction (default: 0.40)")
    p_split.add_argument("--test-ratio", type=float, default=0.45, help="Test split fraction (default: 0.45)")
    p_split.add_argument("--force", action="store_true", help="Overwrite existing output files")
    p_split.add_argument("--json", action="store_true", help="Output JSON summary")

    p_metrics = sub.add_parser("metrics", help="Compute judge TPR, TNR, balanced accuracy, and pass/fail status.")
    p_metrics.add_argument("--input", "-i", type=Path, default=None, help="Single JSONL with labels and preds")
    p_metrics.add_argument("--labels", type=Path, default=None, help="Ground-truth JSONL (with --preds)")
    p_metrics.add_argument("--preds", type=Path, default=None, help="Judge predictions JSONL (with --labels)")
    p_metrics.add_argument("--id-key", type=str, default="id", help="Join key for --labels/--preds (default: id)")
    p_metrics.add_argument("--label-key", type=str, default="label", help="Label field (default: label)")
    p_metrics.add_argument("--pred-key", type=str, default="pred", help="Prediction field (default: pred)")
    p_metrics.add_argument("--min-tpr", type=float, default=0.80, help="Target minimum TPR (default: 0.80)")
    p_metrics.add_argument("--min-tnr", type=float, default=0.80, help="Target minimum TNR (default: 0.80)")
    p_metrics.add_argument("--fail-below-target", action="store_true", help="Exit 1 if status is FAIL")
    p_metrics.add_argument("--json", action="store_true", help="Output JSON")

    p_kappa = sub.add_parser("kappa", help="Compute Cohen's kappa inter-annotator agreement.")
    p_kappa.add_argument("--input", "-i", type=Path, default=None, help="Single JSONL with two annotator fields")
    p_kappa.add_argument("--annotator-a", type=str, default=None, help="First annotator field in --input")
    p_kappa.add_argument("--annotator-b", type=str, default=None, help="Second annotator field in --input")
    p_kappa.add_argument("--file-a", type=Path, default=None, help="Annotator A JSONL file")
    p_kappa.add_argument("--file-b", type=Path, default=None, help="Annotator B JSONL file")
    p_kappa.add_argument("--label-key", type=str, default="label", help="Label field for --file-a/--file-b")
    p_kappa.add_argument("--id-key", type=str, default="id", help="Join key for --file-a/--file-b")
    p_kappa.add_argument("--json", action="store_true", help="Output JSON")

    p_corr = sub.add_parser("correct", help="Rogan-Gladen (judgy-style) bias-corrected pass rate and bootstrap CI.")
    p_corr.add_argument("--test", type=Path, required=True, help="Labeled test JSONL with judge predictions")
    p_corr.add_argument("--unlabeled", type=Path, required=True, help="Unlabeled production JSONL with predictions")
    p_corr.add_argument("--label-key", type=str, default="label", help="Ground-truth label field in --test")
    p_corr.add_argument("--pred-key", type=str, default="pred", help="Prediction field in --test and --unlabeled")
    p_corr.add_argument("--bootstrap", type=int, default=2000, help="Bootstrap resamples (default: 2000)")
    p_corr.add_argument("--seed", type=int, default=42, help="Random seed (default: 42)")
    p_corr.add_argument("--json", action="store_true", help="Output JSON")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.subcommand == "split":
            return _cmd_split(args)
        if args.subcommand == "metrics":
            return _cmd_metrics(args)
        if args.subcommand == "kappa":
            return _cmd_kappa(args)
        if args.subcommand == "correct":
            return _cmd_correct(args)
        parser.error(f"Unknown subcommand: {args.subcommand}")
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
