#!/usr/bin/env bash
set -euo pipefail
APK_FILE="$1"
ARTIFACTS_DIR="$2"
ARTIFACT_PREFIX="$3"
APP_ENV="$4"
ARCHITECTURES="$5"
BUILD_TYPE="$6"

artifact_safe_tag() {
    printf '%s' "$1" \
        | tr '[:upper:]' '[:lower:]' \
        | sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//'
}

artifact_arch_tag() {
    if [ "$ARCHITECTURES" = "arm64-v8a" ]; then
        printf 'arm64'
    else
        artifact_safe_tag "$ARCHITECTURES"
    fi
}

TIMESTAMP=$(date +%Y%m%d-%H%M)
ARCH_TAG=$(artifact_arch_tag)
ARTIFACT_BASENAME="${ARTIFACT_PREFIX}-${APP_ENV}-${ARCH_TAG}"
if [ "$BUILD_TYPE" != "release" ]; then
    ARTIFACT_BASENAME="${ARTIFACT_BASENAME}-${BUILD_TYPE}"
fi
ARCHIVED_APK="$ARTIFACTS_DIR/${ARTIFACT_BASENAME}-${TIMESTAMP}.apk"
LATEST_APK="$ARTIFACTS_DIR/${ARTIFACT_BASENAME}-latest.apk"

mkdir -p "$ARTIFACTS_DIR"
cp "$APK_FILE" "$ARCHIVED_APK"
cp "$APK_FILE" "$LATEST_APK"
printf '已归档到 %s\n已刷新 latest %s\n' "$ARCHIVED_APK" "$LATEST_APK"
