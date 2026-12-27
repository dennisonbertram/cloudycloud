#!/bin/bash
# sheet.sh shape scale times cols
cd "$(dirname "$0")"; rm -rf st; node shoot.mjs stills $1 $2 $3 2>&1 | grep -v ms; cd st && ffmpeg -v error -y -pattern_type glob -i "$1-*.jpg" -vf "scale=${5:-640}:-1,tile=$4" ../sheet.jpg
