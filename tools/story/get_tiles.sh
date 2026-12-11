#!/bin/bash
# המשבצות המוכנות (tiles.tgz מה-release "tiles") – לתיקייה מחוץ לרפו, פעם אחת לסשן
set -e
DIR=${1:-$(cd "$(dirname "$0")/../../.." && pwd)/tiles-cache}
mkdir -p "$DIR" && cd "$DIR"
[ -d tiles ] && { echo "$DIR/tiles exists"; exit 0; }
gh release download tiles -R SpaceSlinky/Shvilim -p tiles.tgz --clobber
tar xzf tiles.tgz && rm tiles.tgz && echo "$DIR/tiles: $(ls tiles | wc -l) files"
