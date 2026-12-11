#!/usr/bin/env bash
# Signs the unsigned iOS IPA that CI and `release:native` build. Usage:
#   scripts/snow-ios-resign.sh <unsigned.ipa> <signed.ipa> <identity> <profiles-dir>
# The app and each app extension take the profile whose application-identifier is
# exactly <team>.<bundle id>. Entitlements come from that profile, with the wildcard
# values an Xcode-managed profile carries narrowed to the bundle.
set -euo pipefail

if [ "$#" -ne 4 ]; then
  echo "usage: $0 <unsigned.ipa> <signed.ipa> <identity> <profiles-dir>" >&2
  exit 2
fi
in_ipa="$1"
out_ipa="$2"
identity="$3"
profiles_dir="$4"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

in_ipa_abs="$(cd "$(dirname "$in_ipa")" && pwd)/$(basename "$in_ipa")"
mkdir -p "$(dirname "$out_ipa")"
out_ipa_abs="$(cd "$(dirname "$out_ipa")" && pwd)/$(basename "$out_ipa")"

unzip -q "$in_ipa_abs" -d "$work/ipa"
app="$(ls -d "$work/ipa"/Payload/*.app | head -1)"

# Decode every profile once: profile.N.plist holds the profile, so a lookup is a plain read.
index=0
for profile in "$profiles_dir"/*.mobileprovision; do
  [ -e "$profile" ] || { echo "no .mobileprovision in $profiles_dir" >&2; exit 1; }
  index=$((index + 1))
  security cms -D -i "$profile" > "$work/profile.$index.plist"
  cp "$profile" "$work/profile.$index.mobileprovision"
done

sign_bundle() {
  local bundle="$1" bundle_id found="" team ent
  bundle_id="$(plutil -extract CFBundleIdentifier raw "$bundle/Info.plist")"
  for decoded in "$work"/profile.*.plist; do
    team="$(plutil -extract TeamIdentifier.0 raw "$decoded")"
    if [ "$(plutil -extract Entitlements.application-identifier raw "$decoded")" = "$team.$bundle_id" ]; then
      found="${decoded%.plist}"
      break
    fi
  done
  [ -n "$found" ] || { echo "no provisioning profile for $bundle_id in $profiles_dir" >&2; exit 1; }
  ent="$work/entitlements.$bundle_id.plist"
  plutil -extract Entitlements xml1 -o "$ent" "$found.plist"
  plutil -replace keychain-access-groups -json "[\"$team.$bundle_id\"]" "$ent"
  # PlistBuddy reads the dots in this key as part of its name; plutil would split them into a path.
  if /usr/libexec/PlistBuddy -c "Print :com.apple.developer.associated-domains" "$ent" >/dev/null 2>&1; then
    /usr/libexec/PlistBuddy -c "Delete :com.apple.developer.associated-domains" -c "Add :com.apple.developer.associated-domains array" "$ent"
  fi
  cp "$found.mobileprovision" "$bundle/embedded.mobileprovision"
  codesign --force --sign "$identity" --timestamp=none --entitlements "$ent" "$bundle"
  echo "signed $bundle_id with $(plutil -extract Name raw "$found.plist")"
}

# -depth signs nested code before the bundle that contains it.
while IFS= read -r nested; do
  codesign --force --sign "$identity" --timestamp=none "$nested"
done < <(find "$app" -depth \( -name '*.framework' -o -name '*.dylib' \))

for appex in "$app"/PlugIns/*.appex; do
  [ -d "$appex" ] && sign_bundle "$appex"
done
sign_bundle "$app"

codesign --verify --deep --strict "$app"
rm -f "$out_ipa_abs"
(cd "$work/ipa" && zip -qry "$out_ipa_abs" Payload)
echo "wrote $out_ipa_abs"
