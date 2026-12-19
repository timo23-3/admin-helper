#!/bin/bash
# Builds bin/calkit (EventKit calendar reader). No hardened runtime: EventKit access then works with just
# the Calendars permission, which macOS asks for once and shows as Admin Helper.
set -euo pipefail
cd "$(dirname "$0")"
clang -fobjc-arc -O2 -Wall -mmacosx-version-min=14.0 -framework Foundation -framework EventKit calkit.m -o ../bin/calkit.new
codesign --force -s - --identifier local.adminhelper.calkit ../bin/calkit.new
mv ../bin/calkit.new ../bin/calkit
echo "built $(cd ../bin && pwd)/calkit"
