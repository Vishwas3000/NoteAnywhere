#!/bin/sh
# Updates app/Localizable.xcstrings, the String Catalog the Mac and iPhone apps share, from the text the compiler finds
# in both apps (Text("…"), Button("…"), String(localized: "…"), …). Run it after adding or changing UI text, then
# translate what's new (Xcode lists it per language). Text neither app uses any more is marked stale.
# Text shown from a plain String isn't found: give it to the UI as a literal or through String(localized:).
set -eu
cd "$(dirname "$0")/.."
strings=$(mktemp -d)

EMIT_STRINGS="$strings/mac" swift build --quiet  # the Mac app (Package.swift)

(cd ios && xcodegen generate --quiet)
ios() { xcodebuild -project ios/MemoryNotes.xcodeproj -scheme MemoryNotes -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO "$@"; }
ios -quiet build  # emits .stringsdata (SWIFT_EMIT_LOC_STRINGS in project.yml)
objects=$(ios -showBuildSettings 2>/dev/null | sed -n 's/^ *OBJROOT = //p' | head -1)
# The app and its Share and Safari extensions, not the packages they use. Numbered: both apps have a CalendarView.swift.
mkdir "$strings/ios"
find "$objects/MemoryNotes.build" -name '*.stringsdata' | awk '{ print NR, $0 }' |
  while read -r n file; do cp "$file" "$strings/ios/$n.stringsdata"; done

xcrun xcstringstool sync app/Localizable.xcstrings --stringsdata "$strings"/mac/*.stringsdata "$strings"/ios/*.stringsdata
rm -rf "$strings"
echo "Updated app/Localizable.xcstrings"
