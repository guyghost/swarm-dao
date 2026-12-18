#!/usr/bin/env bash
# Keep downloaded binaries and TLC's state graph out of the repository.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
jar="$work/tla2tools.jar"
if [[ -n ${TLA2TOOLS_JAR:-} ]]; then
  cp "$TLA2TOOLS_JAR" "$jar"
else
  curl -fsSL --retry 3 --max-time 90 https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar -o "$jar"
fi
printf '%s  %s\n' b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7 "$jar" | shasum -a 256 -c -
cd "$(dirname "$0")/../formal"
for model in Persistence Permissions Proposal; do
  echo "Checking $model"
  java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 -metadir "$work/$model" \
    -noGenerateSpecTE -config "$model.cfg" "$model.tla"
done
