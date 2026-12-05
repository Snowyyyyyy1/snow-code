#!/usr/bin/env bash
# Runs the module's Kotlin pin registry and forwarder on the JVM. Needs JDK 17 and Gradle
# (set GRADLE to use another Gradle); Gradle options are forwarded.
set -euo pipefail
tests_dir=$(cd "$(dirname "$0")" && pwd)
"${GRADLE:-gradle}" --project-dir "$tests_dir/android" test "$@"
