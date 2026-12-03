#!/bin/sh
# delegatus-lite: whole-project type check, incremental, 8 GB heap.
cd "$(dirname "$0")/.." && NODE_OPTIONS=--max-old-space-size=8192 exec bunx tsc --noEmit --incremental --tsBuildInfoFile tsconfig.lite.tsbuildinfo -p tsconfig.json "$@"
