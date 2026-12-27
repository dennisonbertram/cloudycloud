#!/bin/bash
# mux.sh shape music -> <shape>.mp4 at -14 LUFS
cd "$(dirname "$0")"; ffmpeg -v error -y -i "$1-silent.mp4" -i "$2" -c:v copy -af "loudnorm=I=-15:TP=-1.2:LRA=14" -ar 48000 -c:a aac -b:a 256k -shortest -movflags +faststart "$1.mp4"
