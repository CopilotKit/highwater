#!/bin/sh
# Run the built bundle the way a host does: as a file, with a clean environment.
set -e
# The check runs as an if condition so set -e does not exit before the diagnostic prints.
if ! out=$(env -i PATH="$PATH" HIGHWATER_CONFIG=dist/highwater.example.yaml node dist/highwater.mjs config check --no-env 2>&1); then
    echo "smoke: config check failed: $out"
    exit 1
fi
echo "$out" | grep -q "config ok" || { echo "smoke: config check failed: $out"; exit 1; }
echo "smoke: $out"
set +e
env -i PATH="$PATH" HIGHWATER_CONFIG=dist/highwater.example.yaml node dist/highwater.mjs collect > /dev/null 2>&1
code=$?
set -e
[ "$code" -eq 1 ] || { echo "smoke: collect without a database should exit 1, got $code"; exit 1; }
echo "smoke: collect refuses to run without DATABASE_URL (exit 1)"
