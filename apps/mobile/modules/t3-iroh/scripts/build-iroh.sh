#!/usr/bin/env bash
# Builds native/iroh-direct as the library this module links:
#   ios      Vendor/T3IrohFFI.xcframework (device and Apple silicon simulator)
#   ios-device  the same, device slice only (release builds)
#   android  android/jniLibs/arm64-v8a/libt3_iroh.so (needs ANDROID_NDK_HOME)
# Outputs are ignored by git. Without them the app builds and never offers the direct route.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODULE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
CRATE_DIR="$(cd "${MODULE_DIR}/../../../../native/iroh-direct" && pwd)"
ANDROID_API="${ANDROID_API:-24}"

log() {
  printf '[t3-iroh] %s\n' "$*"
}

die() {
  printf '[t3-iroh] error: %s\n' "$*" >&2
  exit 1
}

build_staticlib() {
  IPHONEOS_DEPLOYMENT_TARGET=18.0 cargo rustc --locked --profile mobile --lib --crate-type staticlib \
    --features ffi --manifest-path "${CRATE_DIR}/Cargo.toml" --target "$1"
}

build_ios() {
  local targets=("$@") args=() headers
  headers="$(mktemp -d)"
  trap 'rm -rf "${headers}"' RETURN
  cp "${MODULE_DIR}/include/t3_iroh.h" "${MODULE_DIR}/include/module.modulemap" "${headers}/"
  for target in "${targets[@]}"; do
    log "building ${target}"
    build_staticlib "${target}"
    args+=(-library "${CRATE_DIR}/target/${target}/mobile/libt3_iroh.a" -headers "${headers}")
  done
  rm -rf "${MODULE_DIR}/Vendor/T3IrohFFI.xcframework"
  mkdir -p "${MODULE_DIR}/Vendor"
  xcodebuild -create-xcframework "${args[@]}" -output "${MODULE_DIR}/Vendor/T3IrohFFI.xcframework" >/dev/null
  log "wrote Vendor/T3IrohFFI.xcframework"
}

build_android() {
  [[ -n "${ANDROID_NDK_HOME:-}" ]] || die "set ANDROID_NDK_HOME"
  local host toolchain
  case "$(uname -s)" in
    Darwin) host=darwin-x86_64 ;;
    Linux) host=linux-x86_64 ;;
    *) die "unsupported build host $(uname -s)" ;;
  esac
  toolchain="${ANDROID_NDK_HOME}/toolchains/llvm/prebuilt/${host}/bin"
  [[ -x "${toolchain}/clang" ]] || die "no NDK toolchain at ${toolchain}"
  log "building aarch64-linux-android"
  # 16 KB pages: Google Play requires them for apps targeting Android 15 and later.
  CC_aarch64_linux_android="${toolchain}/aarch64-linux-android${ANDROID_API}-clang" \
    AR_aarch64_linux_android="${toolchain}/llvm-ar" \
    CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="${toolchain}/aarch64-linux-android${ANDROID_API}-clang" \
    CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS="-C link-arg=-Wl,-z,max-page-size=16384" \
    cargo rustc --locked --profile mobile --lib --crate-type cdylib --features ffi \
    --manifest-path "${CRATE_DIR}/Cargo.toml" --target aarch64-linux-android
  mkdir -p "${MODULE_DIR}/android/jniLibs/arm64-v8a"
  cp "${CRATE_DIR}/target/aarch64-linux-android/mobile/libt3_iroh.so" \
    "${MODULE_DIR}/android/jniLibs/arm64-v8a/"
  log "wrote android/jniLibs/arm64-v8a/libt3_iroh.so"
}

case "${1:-}" in
  ios) build_ios aarch64-apple-ios aarch64-apple-ios-sim ;;
  ios-device) build_ios aarch64-apple-ios ;;
  android) build_android ;;
  *) die "usage: $0 ios|ios-device|android" ;;
esac
