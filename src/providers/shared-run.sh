#!/bin/bash
# On a machine that several agents share (shared.mjs).
#   run DIR CWD COMMAND   one command of the agent whose folder is DIR, in a Verso sandbox that can write only there
#   run --end             end every process of one command (CC_END=its CC_ID) or of one agent (CC_FREE=DIR, whose folder is deleted too)
D=$HOME/.cc-shared
if [ "$1" = --end ]; then
  mark=${CC_FREE:+CC_PLACE=$CC_FREE}
  mark=${mark:-CC_ID=$CC_END}
  for _ in 1 2 3 4 5; do
    found=
    for p in /proc/[0-9]*; do
      if tr '\0' '\n' 2>/dev/null < "$p/environ" | grep -qxF -- "$mark"; then
        found=1; kill -9 "${p#/proc/}" 2>/dev/null
      fi
    done 2>/dev/null
    [ -n "$found" ] || break
  done
  [ -z "$CC_FREE" ] || rm -rf -- "$CC_FREE" "$CC_FREE.env"
  exit
fi
S=$1
set -a; . "$S.env"; CC_PLACE=$S; set +a # CC_PLACE and CC_ID mark the processes, Verso's own included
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
exec "$D/bin/verso" run --stream --allow-rw "$S" "${reads[@]}" --allow-domain '*' -t "${CC_LEFT:-86400}s" --cpu-secs 0 -m 0 --max-pids 4096 "${vars[@]}" \
  -e HOME="$S" -e TMPDIR="$S/tmp" -e CLAUDE_CODE_TMPDIR="$S/tmp" -e PATH="$S/.local/bin:$PATH" -e NODE_USE_ENV_PROXY=1 \
  -- /bin/bash -c 'cd "$0" || exit 1; eval "$1"' "$2" "$3"
