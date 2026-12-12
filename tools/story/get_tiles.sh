#!/bin/bash
# המשבצות המוכנות (tiles.tgz מה-release "tiles") – לתיקייה מחוץ לרפו, פעם אחת לסשן
set -e
DIR=${1:-$(cd "$(dirname "$0")/../../.." && pwd)/tiles-cache}
mkdir -p "$DIR" && cd "$DIR"
[ -d tiles ] && { echo "$DIR/tiles exists"; exit 0; }
# REST בלבד (gh release download משתמש ב-GraphQL – חסום בסביבת הפיתוח)
AID=$(gh api repos/SpaceSlinky/Shvilim/releases/tags/tiles --jq '.assets[]|select(.name=="tiles.tgz")|.id')
gh api -H "Accept: application/octet-stream" repos/SpaceSlinky/Shvilim/releases/assets/$AID > tiles.tgz
tar xzf tiles.tgz && rm tiles.tgz && echo "$DIR/tiles: $(ls tiles | wc -l) files"
