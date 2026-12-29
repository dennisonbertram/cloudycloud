#!/bin/bash
# On a machine that several agents share (shared.mjs).
#   run DIR CWD COMMAND   one command of the agent whose folder is DIR, in a Verso sandbox that can write only there
#   run --free            CC_FREE=DIR: end every process of that agent and delete its folder
D=$HOME/.cc-shared
if [ "$1" = --free ]; then
  for _ in 1 2 3 4 5; do
    found=
    for p in /proc/[0-9]*; do
      if tr '\0' '\n' 2>/dev/null < "$p/environ" | grep -qxF "CC_PLACE=$CC_FREE" || tr '\0' '\n' 2>/dev/null < "$p/cmdline" | grep -qxF -- "$CC_FREE"; then
        found=1; kill -9 "${p#/proc/}" 2>/dev/null
      fi
    done 2>/dev/null
    [ -n "$found" ] || break
  done
  rm -rf -- "${CC_FREE:?}" "$CC_FREE.env"
  exit
fi
S=$1
set -a; . "$S.env"; set +a
vars=() reads=()
# Variables go in by name (-E), so no value shows in the process list.
while IFS= read -r -d '' e; do
  k=${e%%=*}
  case $k in
    HOME|PWD|OLDPWD|SHLVL|_|TMPDIR|PATH|*_PROXY|*_proxy|*[!A-Za-z0-9_]*) ;;
    *) vars+=(-E "$k") ;;
  esac
done < <(env -0)
IFS=: read -r -a dirs <<< "$PATH"
claude=$(readlink -f "$(command -v claude)")
for d in "${dirs[@]}" "${claude%/*}" "${NODE_EXTRA_CA_CERTS%/*}" "${SSL_CERT_FILE%/*}"; do
  case $d in
    ''|.|/|/bin|/sbin|/usr/*|/etc/*|"$HOME") ;;
    *) [ ! -d "$d" ] || reads+=(--allow-ro "$d") ;;
  esac
done
exec "$D/bin/verso" run --stream --allow-rw "$S" "${reads[@]}" --allow-domain '*' -t 24h --cpu-secs 0 -m 0 --max-pids 4096 "${vars[@]}" \
  -e HOME="$S" -e TMPDIR="$S/tmp" -e CLAUDE_CODE_TMPDIR="$S/tmp" -e PATH="$S/.local/bin:$PATH" -e NODE_USE_ENV_PROXY=1 -e CC_PLACE="$S" \
  -- /bin/bash -c 'cd "$0" || exit 1; eval "$1"' "$2" "$3"
