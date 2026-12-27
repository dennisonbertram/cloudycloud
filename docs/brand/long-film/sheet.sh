#!/bin/bash
set -e -o pipefail
# sheet.sh shape scale times cols
cd "$(dirname "$0")"; rm -f st/"$1"-*.jpg; node shoot.mjs stills "$1" "$2" "$3" >/dev/null; cd st && ffmpeg -v error -y -pattern_type glob -i "$1-*.jpg" -vf "scale=${5:-640}:-1,tile=$4" ../sheet.jpg
