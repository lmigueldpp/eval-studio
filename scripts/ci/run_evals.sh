#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

TARGET_BUNDLE="node_modules/.cache/eval-studio-eval-target.cjs"
DEV_REPORT="evals/baseline_dev.json"
HOLDOUT_REPORT="evals/baseline_holdout.json"

mkdir -p "$(dirname "$TARGET_BUNDLE")"

echo "[1/4] Bundling eval target with esbuild..."
./node_modules/.bin/esbuild scripts/ci/eval-target.ts \
  --bundle \
  --platform=node \
  --format=cjs \
  --alias:@=./src \
  --external:better-sqlite3 \
  --external:next \
  --outfile="$TARGET_BUNDLE"

echo "[2/4] Verifying locked holdout SHA-256 and suite integrity lock..."
python3 scripts/ci/split_dataset.py --output-dir evals --verify-holdout
python3 scripts/ci/split_dataset.py --verify-lock evals/suite.sha256

echo "[3/4] Running dev & redacted holdout evaluations..."
python3 scripts/ci/eval_runner.py \
  --config evals/eval_config.json \
  --split dev \
  --verify-suite-lock evals/suite.sha256 \
  --redact-judge-reasoning \
  --min-pass-rate 1.0 \
  --output "$DEV_REPORT"

python3 scripts/ci/eval_runner.py \
  --config evals/eval_config.json \
  --split holdout \
  --verify-holdout evals/holdout.sha256 \
  --verify-suite-lock evals/suite.sha256 \
  --redact-cases \
  --redact-judge-reasoning \
  --min-pass-rate 1.0 \
  --output "$HOLDOUT_REPORT"

python3 - "$DEV_REPORT" "$HOLDOUT_REPORT" <<'PY'
import json
import sys

for label, path in [("dev", sys.argv[1]), ("holdout", sys.argv[2])]:
    with open(path, "r", encoding="utf-8") as fh:
        report = json.load(fh)
    summary = report.get("summary", {})
    pass_rate = float(summary.get("pass_rate", 0.0))
    errors = int(summary.get("errors", 1))
    passed = int(summary.get("passed", 0))
    total = int(summary.get("total", 0))
    if pass_rate < 1.0 or errors > 0 or passed != total or total == 0:
        print(
            f"FAIL: {label} split did not reach 100% pass_rate (passed={passed}/{total}, pass_rate={pass_rate}, errors={errors})",
            file=sys.stderr,
        )
        sys.exit(1)
print("Verified 100% pass_rate across dev and redacted holdout splits.")
PY

echo "[4/4] Enforcing harden-before-ship 100% GREEN ship gate..."
python3 scripts/ci/check_eval_sheet.py evals/ship-eval.csv
