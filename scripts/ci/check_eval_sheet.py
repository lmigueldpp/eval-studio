#!/usr/bin/env python3
"""Pre-ship behavior & eval sheet gate checker for harden-before-ship."""

from __future__ import annotations

import argparse
import csv
import json
import re
import sys
from pathlib import Path
from typing import Any

REQUIRED_COLUMNS = (
    "behavior",
    "input/prompt",
    "expected output",
    "launch-blocking bar",
    "good-enough bar",
    "status",
)

ALLOWED_STATUSES = ("GREEN", "YELLOW", "RED", "PENDING")

_SEPARATOR_CELL_RE = re.compile(r"^:?-{3,}:?$")


class SchemaError(Exception):
    """Raised when the eval sheet fails schema, format, or row-count validation."""


def normalize_col(name: str) -> str:
    return " ".join(name.strip().lower().split())


def normalize_status(raw: str) -> str:
    cleaned = raw.strip()
    # Strip optional leading emoji/symbols/punctuation before the status token.
    cleaned = re.sub(r"^[^\w]+", "", cleaned, flags=re.UNICODE).strip().upper()
    if cleaned not in ALLOWED_STATUSES:
        raise SchemaError(
            f"Invalid status {raw!r}; expected one of {', '.join(ALLOWED_STATUSES)}"
        )
    return cleaned


def _split_md_row(line: str) -> list[str]:
    """Split a GFM Markdown table row into cells, handling escaped pipes."""
    text = line.strip()
    if text.startswith("|"):
        text = text[1:]
    if text.endswith("|") and not text.endswith("\\|"):
        text = text[:-1]

    cells: list[str] = []
    current: list[str] = []
    i = 0
    while i < len(text):
        ch = text[i]
        if ch == "\\" and i + 1 < len(text) and text[i + 1] == "|":
            current.append("|")
            i += 2
            continue
        if ch == "|":
            cells.append("".join(current).strip())
            current = []
            i += 1
            continue
        current.append(ch)
        i += 1
    cells.append("".join(current).strip())
    return cells


def _is_md_separator_row(cells: list[str]) -> bool:
    if not cells:
        return False
    return all(bool(_SEPARATOR_CELL_RE.match(c.replace(" ", ""))) for c in cells)


def _strip_trailing_blank_rows(rows: list[dict[str, str]]) -> list[dict[str, str]]:
    trimmed = list(rows)
    while trimmed and all(not (v or "").strip() for v in trimmed[-1].values()):
        trimmed.pop()
    return trimmed


def _validate_and_normalize_headers(raw_headers: list[str]) -> list[str]:
    normalized = [normalize_col(h) for h in raw_headers]
    if len(set(normalized)) != len(normalized):
        raise SchemaError(f"Duplicate column names after normalization: {raw_headers}")
    missing = [col for col in REQUIRED_COLUMNS if col not in normalized]
    if missing:
        raise SchemaError(
            f"Missing required column(s): {', '.join(missing)}. "
            f"Required: {', '.join(REQUIRED_COLUMNS)}"
        )
    return normalized


def parse_csv_sheet(path: Path) -> list[dict[str, str]]:
    try:
        content = path.read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise SchemaError(f"Could not read file {path}: {exc}") from exc

    lines = content.splitlines()
    if not lines:
        raise SchemaError("CSV file is empty.")

    reader = csv.DictReader(lines)
    if reader.fieldnames is None:
        raise SchemaError("CSV file is missing a header row.")

    norm_fields = _validate_and_normalize_headers(list(reader.fieldnames))
    raw_to_norm = dict(zip(reader.fieldnames, norm_fields))

    rows: list[dict[str, str]] = []
    for raw_row in reader:
        if None in raw_row:
            raise SchemaError(
                "CSV row has more columns than the header row; check quoting."
            )
        norm_row: dict[str, str] = {}
        for orig_k, val in raw_row.items():
            if orig_k is None:
                continue
            norm_k = raw_to_norm[orig_k]
            norm_row[norm_k] = (val or "").strip()
        rows.append(norm_row)

    return _strip_trailing_blank_rows(rows)


def parse_md_sheet(path: Path) -> list[dict[str, str]]:
    try:
        lines = path.read_text(encoding="utf-8-sig").splitlines()
    except OSError as exc:
        raise SchemaError(f"Could not read file {path}: {exc}") from exc

    n = len(lines)
    i = 0
    while i < n - 1:
        line = lines[i].strip()
        next_line = lines[i + 1].strip()
        if "|" in line and "|" in next_line:
            header_cells = _split_md_row(line)
            sep_cells = _split_md_row(next_line)
            if len(header_cells) >= len(REQUIRED_COLUMNS) and len(sep_cells) == len(header_cells) and _is_md_separator_row(sep_cells):
                norm_headers = [normalize_col(h) for h in header_cells]
                if all(col in norm_headers for col in REQUIRED_COLUMNS):
                    _validate_and_normalize_headers(header_cells)
                    rows: list[dict[str, str]] = []
                    j = i + 2
                    while j < n:
                        row_line = lines[j].strip()
                        if not row_line or "|" not in row_line:
                            break
                        cells = _split_md_row(row_line)
                        if len(cells) != len(norm_headers):
                            raise SchemaError(
                                f"Markdown table row at line {j + 1} has {len(cells)} cells, expected {len(norm_headers)}."
                            )
                        rows.append(dict(zip(norm_headers, cells)))
                        j += 1
                    return _strip_trailing_blank_rows(rows)
        i += 1

    raise SchemaError(
        "No GFM Markdown table containing all required columns "
        f"({', '.join(REQUIRED_COLUMNS)}) was found."
    )


def evaluate_sheet(
    path: Path,
    mode: str,
    min_rows: int,
    max_rows: int,
    red_fail_pct: float,
) -> tuple[int, dict[str, Any]]:
    if not path.exists():
        raise SchemaError(f"Eval sheet not found: {path}")
    if not path.is_file():
        raise SchemaError(f"Eval sheet path is not a file: {path}")

    suffix = path.suffix.lower()
    if suffix == ".csv":
        raw_rows = parse_csv_sheet(path)
    elif suffix in (".md", ".markdown"):
        raw_rows = parse_md_sheet(path)
    else:
        raise SchemaError(
            f"Unsupported file extension {path.suffix!r}; expected .csv or .md."
        )

    total = len(raw_rows)
    if total < min_rows or total > max_rows:
        raise SchemaError(
            f"Row count {total} is outside allowed range [{min_rows}, {max_rows}]."
        )

    counts = {status: 0 for status in ALLOWED_STATUSES}
    non_green_rows: list[dict[str, Any]] = []
    parsed_rows: list[dict[str, Any]] = []

    for idx, row in enumerate(raw_rows, start=1):
        for col in REQUIRED_COLUMNS:
            if not row.get(col, "").strip():
                raise SchemaError(
                    f"Row {idx} has blank required cell {col!r}."
                )
        status = normalize_status(row["status"])
        counts[status] += 1
        entry = {
            "row": idx,
            "behavior": row["behavior"].strip(),
            "status": status,
        }
        parsed_rows.append(entry)
        if status != "GREEN":
            non_green_rows.append(entry)

    percentages = {
        status: round((counts[status] / total) * 100.0, 2)
        for status in ALLOWED_STATUSES
    }
    red_pct = (counts["RED"] / total) * 100.0

    warnings: list[str] = []
    if red_pct >= red_fail_pct:
        verdict = "CHECKPOINT_FAILED"
        exit_code = 2
        message = (
            f"Checkpoint failed: {counts['RED']}/{total} rows ({red_pct:.1f}%) are RED "
            f"(>= {red_fail_pct:.1f}% threshold)."
        )
    elif counts["GREEN"] == total:
        verdict = "PASS"
        exit_code = 0
        message = f"All {total}/{total} rows (100.0%) are GREEN."
    elif mode == "checkpoint":
        verdict = "PASS"
        exit_code = 0
        message = (
            f"Checkpoint passed with warnings: {counts['RED']}/{total} ({red_pct:.1f}%) RED "
            f"(< {red_fail_pct:.1f}%), {counts['GREEN']}/{total} GREEN."
        )
        warnings.append(
            f"{len(non_green_rows)} non-GREEN row(s) still block shipping in ship mode."
        )
    else:
        verdict = "SHIP_BLOCKED"
        exit_code = 1
        message = (
            f"Ship blocked: {counts['GREEN']}/{total} rows GREEN; "
            f"{len(non_green_rows)} row(s) are not GREEN (100% GREEN required)."
        )

    report: dict[str, Any] = {
        "verdict": verdict,
        "exit_code": exit_code,
        "mode": mode,
        "sheet_path": str(path),
        "total_rows": total,
        "min_rows": min_rows,
        "max_rows": max_rows,
        "red_fail_pct": red_fail_pct,
        "counts": counts,
        "percentages": percentages,
        "non_green_rows": non_green_rows,
        "warnings": warnings,
        "message": message,
    }
    return exit_code, report


def format_human_report(report: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append(f"[{report['verdict']}] {report['message']}")
    lines.append(f"Sheet: {report['sheet_path']} (mode={report['mode']}, rows={report['total_rows']})")

    counts = report["counts"]
    pcts = report["percentages"]
    summary_parts = [
        f"{status}: {counts[status]} ({pcts[status]:.1f}%)"
        for status in ALLOWED_STATUSES
    ]
    lines.append("Breakdown: " + " | ".join(summary_parts))

    for warning in report.get("warnings", []):
        lines.append(f"Warning: {warning}")

    non_green = report.get("non_green_rows", [])
    if non_green:
        lines.append("Non-GREEN rows:")
        for item in non_green:
            lines.append(
                f"  - Row {item['row']} [{item['status']}]: {item['behavior']}"
            )
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Validate and enforce harden-before-ship pre-ship eval sheets (.csv or .md)."
    )
    parser.add_argument(
        "sheet_path",
        help="Path to the .csv or .md eval sheet.",
    )
    parser.add_argument(
        "--mode",
        choices=("ship", "checkpoint"),
        default="ship",
        help="Gate mode: 'ship' requires 100%% GREEN (default); 'checkpoint' fails only if >= red-fail-pct%% RED.",
    )
    parser.add_argument(
        "--min-rows",
        type=int,
        default=5,
        help="Minimum allowed behavior rows (default: 5).",
    )
    parser.add_argument(
        "--max-rows",
        type=int,
        default=10,
        help="Maximum allowed behavior rows (default: 10).",
    )
    parser.add_argument(
        "--red-fail-pct",
        type=float,
        default=20.0,
        help="Checkpoint RED percentage threshold that triggers exit code 2 (default: 20.0).",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="emit_json",
        help="Emit structured JSON summary to stdout.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    sheet_path = Path(args.sheet_path)

    if args.min_rows < 1 or args.max_rows < args.min_rows:
        err_msg = (
            f"Invalid row bounds: min_rows={args.min_rows}, max_rows={args.max_rows}."
        )
        if args.emit_json:
            print(
                json.dumps(
                    {
                        "verdict": "SCHEMA_ERROR",
                        "exit_code": 2,
                        "mode": args.mode,
                        "sheet_path": str(sheet_path),
                        "message": err_msg,
                    },
                    indent=2,
                )
            )
        else:
            print(f"[SCHEMA_ERROR] {err_msg}", file=sys.stderr)
        return 2

    try:
        exit_code, report = evaluate_sheet(
            path=sheet_path,
            mode=args.mode,
            min_rows=args.min_rows,
            max_rows=args.max_rows,
            red_fail_pct=args.red_fail_pct,
        )
    except SchemaError as exc:
        if args.emit_json:
            print(
                json.dumps(
                    {
                        "verdict": "SCHEMA_ERROR",
                        "exit_code": 2,
                        "mode": args.mode,
                        "sheet_path": str(sheet_path),
                        "message": str(exc),
                    },
                    indent=2,
                )
            )
        else:
            print(f"[SCHEMA_ERROR] {exc}", file=sys.stderr)
        return 2

    if args.emit_json:
        print(json.dumps(report, indent=2))
    else:
        print(format_human_report(report))
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
