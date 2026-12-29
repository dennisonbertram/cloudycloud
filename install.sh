#!/usr/bin/env bash
# Sets up cloudy-cloud: checks tools, links the command, and asks for the keys the first agent run needs (--more adds the rest).
# Run it from a clone, in a terminal: ./install.sh
# Secrets are handled with shell builtins only (read, printf) and never appear in argv.

API=https://api.instabox.sh
DASH=https://dashboard.instabox.sh/dashboard/api-keys

# ---- how it looks -------------------------------------------------------------------------
# Colours, marks, spinner and boxes appear only on a colour terminal. Piped output, NO_COLOR,
# CLICOLOR=0 and TERM=dumb give plain text with ASCII marks. Messages are the same either way.
ui_init() {
  UI=0; UTF=0; WIDE=0; COLS=80; SPIN_PID=""; SPIN_T=""; SPIN_T0=0; HIDDEN=0; INTRO_TTY=""; SPIN_TTY=""
  if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != dumb ] && [ "${CLICOLOR:-}" != 0 ]; then UI=1; fi
  case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in *[Uu][Tt][Ff]-8*|*[Uu][Tt][Ff]8*) UTF=1 ;; esac
  COLS=$(tput cols 2>/dev/null) || COLS=${COLUMNS:-80}
  case $COLS in ''|*[!0-9]*) COLS=80 ;; esac
  [ "$COLS" -ge 20 ] || COLS=80
  C_ACC=""; C_DIM=""; C_OK=""; C_WARN=""; C_ERR=""; C_B=""; C_X=""
  M_OK="[ok]"; M_BAD="[x]"; M_WARN="!"; M_HINT=">"
  if [ "$UI" = 1 ]; then
    C_B=$'\e[1m'; C_X=$'\e[0m'
    if [ "$(tput colors 2>/dev/null || echo 8)" -ge 256 ]; then
      WIDE=1
      C_ACC=$'\e[38;5;75m'; C_DIM=$'\e[38;5;245m'; C_OK=$'\e[38;5;42m'; C_WARN=$'\e[38;5;214m'; C_ERR=$'\e[38;5;203m'
    else
      C_ACC=$'\e[36m'; C_DIM=$'\e[2m'; C_OK=$'\e[32m'; C_WARN=$'\e[33m'; C_ERR=$'\e[31m'
    fi
    [ "$UTF" = 0 ] || { M_OK="✔"; M_BAD="✖"; M_WARN="▲"; M_HINT="›"; }
  fi
}
ui_init

# Status lines: ok / bad / warn TEXT [DETAIL], hint TEXT. Callers add >&2 where the old message went to stderr.
ui_line() { printf '  %s%s%s %s' "$1" "$2" "$C_X" "$3"; [ -z "${4:-}" ] || printf '  %s%s%s' "$C_DIM" "$4" "$C_X"; printf '\n'; }
ok() { ui_line "$C_OK" "$M_OK" "$@"; }
bad() { ui_line "$C_ERR" "$M_BAD" "$@"; }
warn() { ui_line "$C_WARN" "$M_WARN" "$@"; }
hint() { printf '  %s%s %s%s\n' "$C_DIM" "$M_HINT" "$1" "$C_X"; }

# step N TITLE: a section line with progress, for example "●━━○━━○━━○  Tools" (plain: "[1/4] Tools").
step() {
  local i bar=""
  echo
  if [ "$UI" = 1 ] && [ "$UTF" = 1 ]; then
    for i in 1 2 3 4; do
      [ -z "$bar" ] || { if [ "$i" -le "$1" ]; then bar="$bar${C_ACC}━━"; else bar="$bar${C_DIM}━━"; fi; }
      if [ "$i" -le "$1" ]; then bar="$bar${C_ACC}●"; else bar="$bar${C_DIM}○"; fi
    done
    printf '  %s%s  %s%s%s\n' "$bar" "$C_X" "$C_B" "$2" "$C_X"
  else
    printf '[%s/4] %s\n' "$1" "$2"
  fi
}

# ask QUESTION [HINT...]: the heading of a question that is answered on the next line, one dim line per hint.
ask() { printf '  %s?%s %s%s%s\n' "$C_ACC" "$C_X" "$C_B" "$1" "$C_X"; shift; while [ $# -gt 0 ]; do printf '    %s%s%s\n' "$C_DIM" "$1" "$C_X"; shift; done; }
# ask_line PROMPT: the line the answer is typed on.
ask_line() { printf '  %s%s%s %s ' "$C_ACC" "$M_HINT" "$C_X" "$1"; }

# Spinner for a wait. Use spin_start before and spin_stop after, never while a prompt is open.
spin_start() { # spin_start TEXT
  SPIN_T=""; SPIN_T0=$SECONDS
  if [ "$UI" != 1 ]; then hint "$1..."; return; fi
  SPIN_MSG=$1
  stty -echo </dev/tty 2>/dev/null && SPIN_TTY=1
  printf '\e[?25l' >&2; HIDDEN=1
  (
    local f i=0 t
    if [ "$UTF" = 1 ]; then f=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏); else f=('|' '/' '-' '\'); fi
    while :; do
      t=$((SECONDS - SPIN_T0))
      printf '\r\e[K  %s%s%s %s  %s%ss%s' "$C_ACC" "${f[i % ${#f[@]}]}" "$C_X" "${SPIN_MSG:0:$((COLS - 14))}" "$C_DIM" "$t" "$C_X"
      i=$((i + 1)); sleep 0.08
    done
  ) >&2 &
  SPIN_PID=$!
}
spin_stop() {
  local t=$((SECONDS - SPIN_T0))
  if [ -n "$SPIN_PID" ]; then
    { kill "$SPIN_PID"; wait "$SPIN_PID"; } 2>/dev/null
    SPIN_PID=""
    printf '\r\e[K\e[?25h' >&2; HIDDEN=0
    [ -z "$SPIN_TTY" ] || stty echo </dev/tty 2>/dev/null
    SPIN_TTY=""
    [ "$t" -lt 1 ] || SPIN_T="${t}s"
  fi
}

# Restores the terminal: spinner, input mode, cursor and colours. Safe to call twice.
ui_cleanup() {
  spin_stop
  [ -z "$INTRO_TTY" ] || { stty "$INTRO_TTY" </dev/tty 2>/dev/null; INTRO_TTY=""; }
  if [ "$UI" = 1 ]; then
    [ "$HIDDEN" = 0 ] || printf '\e[?25h'
    printf '\e[0m'
  fi
  HIDDEN=0
}

# Boxes. box_open TITLE; box_row COLOR MARK LABEL VALUE; box_text TEXT [COLOR]; box_close. Plain mode: a heading and indented lines.
box_open() {
  BOX_TITLE=$1; BW=$COLS; [ "$BW" -le 78 ] || BW=78
  BOX_ASCII=0; [ "$UTF" = 1 ] || BOX_ASCII=1
  if [ "$UI" != 1 ]; then printf '\n%s\n' "$1"; return; fi
  local fill n=$((BW - 5 - ${#1}))
  printf -v fill '%*s' "$n" ''
  if [ "$UTF" = 1 ]; then printf '\n  %s╭─ %s%s%s%s %s╮%s\n' "$C_DIM" "$C_X$C_B" "$1" "$C_X" "$C_DIM" "${fill// /─}" "$C_X"
  else printf '\n  %s+- %s%s%s%s %s+%s\n' "$C_DIM" "$C_X$C_B" "$1" "$C_X" "$C_DIM" "${fill// /-}" "$C_X"; fi
}
box_pad() { # box_pad STYLED PLAIN_LENGTH
  local pad=$((BW - 4 - $2)) sp=""
  [ "$pad" -lt 0 ] && pad=0
  printf -v sp '%*s' "$pad" ''
  if [ "$UTF" = 1 ]; then printf '  %s│%s %s%s %s│%s\n' "$C_DIM" "$C_X" "$1" "$sp" "$C_DIM" "$C_X"
  else printf '  %s|%s %s%s %s|%s\n' "$C_DIM" "$C_X" "$1" "$sp" "$C_DIM" "$C_X"; fi
}
box_fit() { # box_fit TEXT: TEXT cut to the inner width
  local max=$((BW - 4))
  if [ "${#1}" -le "$max" ]; then printf '%s' "$1"; else printf '%s…' "${1:0:$((max - 1))}"; fi
}
box_row() {
  local color=$1 mark=$2 label=$3 value=$4 lab room
  if [ "$UI" != 1 ]; then printf '  %-15s %s\n' "$label" "$value"; return; fi
  printf -v lab '%-15s' "$label"
  room=$((BW - 4 - ${#mark} - 2 - 15))
  [ "${#value}" -le "$room" ] || value="${value:0:$((room - 1))}…"
  box_pad "$color$mark$C_X  $lab $C_DIM$value$C_X" $((${#mark} + 2 + 15 + 1 + ${#value}))
}
box_text() {
  local t
  if [ "$UI" != 1 ]; then printf '  %s\n' "$1"; return; fi
  t=$(box_fit "$1")
  box_pad "${2:-}$t$C_X" "${#t}"
}
box_close() {
  [ "$UI" = 1 ] || return 0
  local fill
  printf -v fill '%*s' "$((BW - 2))" ''
  if [ "$UTF" = 1 ]; then printf '  %s╰%s╯%s\n' "$C_DIM" "${fill// /─}" "$C_X"; else printf '  %s+%s+%s\n' "$C_DIM" "${fill// /-}" "$C_X"; fi
}

# The banner: three rows of ASCII clouds that drift in and settle, a blank row, then the wordmark (6 rows).
# Cloud art is CLk_ROW; CX is each cloud's final column, CD how far it starts away (the sign is the direction).
CL0_0='   .-.   '; CL0_1=' .(   ). '; CL0_2='(___.___)'
CL1_0='      .---.      '; CL1_1='  .-(      ).-.  '; CL1_2=' (___.___)_____) '
CL2_0='    .--.   '; CL2_1=' .-(    ).'; CL2_2='(___.__)__)'
CX=(4 21 46); CD=(-16 22 -24); CC=(far near far)
WORD0='█▀▀ █   █▀█ █ █ █▀▄ █▄█   █▀▀ █   █▀█ █ █ █▀▄'
WORD1='█▄▄ █▄▄ █▄█ █▄█ █▄▀  █    █▄▄ █▄▄ █▄█ █▄█ █▄▀'
BANNER_ROWS=6; BANNER_LAST=13
# banner_frame N: draws the banner for frame N; any N >= BANNER_LAST is the final picture. Every row is cleared to its end.
banner_frame() {
  local n=$1 r k i x v art c line prev left near far edge
  local buf col shades=(33 33 39 39 45 45 81 81 87 87 123 123)
  [ "$n" -le "$BANNER_LAST" ] || n=$BANNER_LAST
  left=$(( (BANNER_LAST - n) * (BANNER_LAST - n) )) # 169 at the start, 0 at the end: clouds slow down as they settle
  near=$C_X; far=$C_DIM; [ "$WIDE" = 0 ] || { near=$'\e[38;5;255m'; far=$'\e[38;5;244m'; }
  for r in 0 1 2; do
    buf=(); col=()
    for ((i = 0; i < 58; i++)); do buf[i]=" "; col[i]=""; done
    for k in 0 1 2; do
      v=CL${k}_$r; art=${!v}; x=$(( CX[k] + CD[k] * left / 169 ))
      for ((i = 0; i < ${#art}; i++)); do
        c=${art:i:1}
        [ "$c" != " " ] && [ "$((x + i))" -ge 0 ] && [ "$((x + i))" -lt 58 ] || continue
        buf[x + i]=$c; if [ "${CC[k]}" = near ]; then col[x + i]=$near; else col[x + i]=$far; fi
      done
    done
    line="  "; prev=""
    for ((i = 0; i < 58; i++)); do
      [ "${buf[i]}" = " " ] || [ "${col[i]}" = "$prev" ] || { line="$line${col[i]}"; prev=${col[i]}; }
      line="$line${buf[i]}"
    done
    printf '%s%s\e[K\n' "$line" "$C_X"
  done
  printf '\e[K\n'
  edge=$((n * 4)) # the wordmark is revealed from the left, 4 columns per frame
  for r in 0 1; do
    v=WORD$r; art=${!v}; line="  "; prev=""
    for ((i = 0; i < ${#art}; i++)); do
      c=${art:i:1}
      if [ "$c" = " " ] || [ "$i" -ge "$edge" ]; then line="$line "; continue; fi
      if [ "$WIDE" = 1 ]; then v=$'\e[38;5;'"${shades[i * 12 / ${#art}]}m"; else v=$C_ACC; fi
      [ "$v" = "$prev" ] || { line="$line$v"; prev=$v; }
      line="$line$c"
    done
    printf '%s%s\e[K\n' "$line" "$C_X"
  done
}

DESCRIPTION="Checks your tools, links the command and saves your keys."
# banner: the animated logo on a real terminal; a one-line title otherwise. Any key skips the animation.
banner() {
  if [ "$UI" != 1 ]; then printf 'Cloudy Cloud setup\n%s\n' "$DESCRIPTION"; return; fi
  if [ "$UTF" != 1 ] || [ "$COLS" -lt 60 ]; then
    printf '\n  %s%s%s %scloudy-cloud%s  setup\n  %s%s%s\n' "$C_ACC" "$([ "$UTF" = 1 ] && echo ◆ || echo '*')" "$C_X" "$C_B" "$C_X" "$C_DIM" "$DESCRIPTION" "$C_X"
    return
  fi
  echo
  if [ -n "${CI:-}" ] || [ "${CLOUDY_CLOUD_NO_ANIMATION:-}" = 1 ] || ! { : </dev/tty; } 2>/dev/null; then
    banner_frame 99
  else
    local s n
    INTRO_TTY=$(stty -g </dev/tty 2>/dev/null) || INTRO_TTY=""
    stty -echo -icanon min 0 time 1 </dev/tty 2>/dev/null
    printf '\e[?25l'; HIDDEN=1
    for s in 0 1 2 3 4 5 6 7 8 9 10 11 12 13; do
      [ "$s" = 0 ] || printf '\e[%sA' "$BANNER_ROWS"
      banner_frame "$s"
      # Waits up to 0.1 s for a key: that is both the frame delay and the skip check.
      n=$(dd bs=1 count=1 </dev/tty 2>/dev/null | wc -c)
      if [ "$((n))" -gt 0 ]; then printf '\e[%sA' "$BANNER_ROWS"; banner_frame 99; break; fi
    done
    drain_tty # while echo is still off and input is unbuffered, so a leftover key is neither shown nor kept
    [ -z "$INTRO_TTY" ] || stty "$INTRO_TTY" </dev/tty 2>/dev/null
    INTRO_TTY=""
    printf '\e[?25h'; HIDDEN=0
  fi
  printf '  %s%s%s\n' "$C_DIM" "$DESCRIPTION" "$C_X"
}

cfg() { printf '%s' "${CLOUDY_CLOUD_CONFIG:-$HOME/.config/cloudy-cloud/env}"; }

# The ChatGPT login file, resolved like codexAuth in src/harness-codex.mjs: CLOUDY_CLOUD_CODEX_AUTH first, then the config folder.
codex_auth_file() { printf '%s' "${CLOUDY_CLOUD_CODEX_AUTH:-$(dirname "$(cfg)")/codex-auth.json}"; }

valid_ibk() { [[ $1 =~ ^ibk_[a-z2-7]{52}$ ]]; }
valid_claude() { [[ $1 == sk-ant-oat01-* ]]; }
mask() { printf '%s…%s' "$1" "${2: -4}"; } # mask PREFIX VALUE

# Writes NAME=value into the config: private temp file in the same folder, then rename.
write_env() {
  local name=$1 value=$2 file dir
  file=$(cfg); dir=${file%/*}
  (
    umask 077
    [ -d "$dir" ] || { mkdir -p "$dir" && chmod 700 "$dir"; } || exit 1
    t="$file.tmp.$$"
    { [ -f "$file" ] && grep -v "^$name=" "$file"; true; } > "$t"
    printf '%s=%s\n' "$name" "$value" >> "$t"
    mv "$t" "$file" || { rm -f "$t"; exit 1; }
  )
}

get_saved() { # prints the saved value of NAME, or nothing
  local line
  line=$(grep "^$1=" "$(cfg)" 2>/dev/null | tail -n 1) || true
  printf '%s' "${line#*=}"
}

# Prints the HTTP status of GET /v1/machines for a key. The key goes to curl on stdin.
http_code() {
  local code
  code=$(printf 'header = "X-API-Key: %s"\n' "$1" |
    curl -sS -o /dev/null -w '%{http_code}' --max-time 15 -K - "$API/v1/machines" 2>/dev/null) || true
  printf '%s' "${code:-000}"
}

# Prints the HTTP status of GET /sandboxes?label=purpose%3Dcloudy-cloud&limit=1 on boat for a
# key. The key is a bearer token piped to curl on stdin (-K -), so it never sits in the
# command's argv; the fixed URL means it can never be redirected, and the label filter means
# the check reads only our own sandboxes.
boat_http_code() {
  local code
  code=$(printf 'header = "Authorization: Bearer %s"\n' "$1" |
    curl -sS -o /dev/null -w '%{http_code}' --max-time 15 -K - "https://boat.dev/api/v1/sandboxes?label=purpose%3Dcloudy-cloud&limit=1" 2>/dev/null) || true
  printf '%s' "${code:-000}"
}

api_get() { printf 'header = "X-API-Key: %s"\n' "$1" | curl -sS --max-time 15 -K - "$API$2" 2>/dev/null; }

# e2b_code KEY: the HTTP status of one read-only GET /v2/sandboxes for the key (the key goes to curl on stdin).
e2b_code() {
  local code
  code=$(printf 'header = "X-API-Key: %s"\n' "$1" |
    curl -sS -o /dev/null -w '%{http_code}' --max-time 15 -K - "https://api.e2b.app/v2/sandboxes" 2>/dev/null) || true
  printf '%s' "${code:-000}"
}

# Discards anything waiting on the terminal, so a leftover fragment cannot answer a question.
drain_tty() {
  { : </dev/tty; } 2>/dev/null || return 0
  if command -v perl >/dev/null; then
    perl -e 'use Fcntl; open(T,"</dev/tty") or exit; fcntl(T,F_SETFL,O_NONBLOCK); 1 while sysread(T,$b,4096)' 2>/dev/null || true
  else
    while IFS= read -rs -t 1 -n 1000 _ </dev/tty; do :; done # read -t takes whole seconds on macOS bash 3.2
  fi
}

yn() { # yn QUESTION: default no
  local a
  drain_tty
  printf '  %s?%s %s%s%s %s[y/N]%s ' "$C_ACC" "$C_X" "$C_B" "$1" "$C_X" "$C_DIM" "$C_X" >&2
  IFS= read -r a </dev/tty || a=""
  [[ $a == [yY]* ]]
}

yn_strict() { # yn_strict QUESTION: default no; only exactly y or yes (any case, trimmed) counts
  local a
  drain_tty
  printf '  %s?%s %s%s%s %s[y/N]%s ' "$C_ACC" "$C_X" "$C_B" "$1" "$C_X" "$C_DIM" "$C_X" >&2
  IFS= read -r a </dev/tty || a=""
  a=${a#"${a%%[![:space:]]*}"}; a=${a%"${a##*[![:space:]]}"}
  case $a in [yY]|[yY][eE][sS]) return 0 ;; *) return 1 ;; esac
}

EXPRESS=0 # 1 after a yes to the plan of a first setup: the steps it listed run without asking again
yn_yes() { # yn_yes QUESTION: default yes
  local a
  [ "$EXPRESS" = 0 ] || return 0
  drain_tty
  printf '  %s?%s %s%s%s %s[Y/n]%s ' "$C_ACC" "$C_X" "$C_B" "$1" "$C_X" "$C_DIM" "$C_X" >&2
  IFS= read -r a </dev/tty || a=""
  [[ $a != [nN]* ]]
}

# ---- Instabox proxy secrets: a key stored this way never reaches a worker machine, only a placeholder ----
# secret_hosts NAME: the hosts a key may be sent to (from the proxy spike, #63). Fails for any other name.
secret_hosts() {
  case $1 in
    CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN_[2-9]|ANTHROPIC_API_KEY) echo api.anthropic.com ;;
    PARTICLE_API_KEY) echo api.particle.ai ;;
    OPENROUTER_API_KEY) echo openrouter.ai ;;
    OPENAI_API_KEY) echo api.openai.com ;;
    CLOUDY_CLOUD_INSTABOX_API_KEY) echo api.instabox.sh ;;
    *) return 1 ;;
  esac
}

# eff NAME: the value the runtime uses (loadEnv): the shell's when set, else the saved one.
eff() { printf '%s' "${!1:-$(get_saved "$1")}"; }

# msb_bin: the microsandbox CLI — CLOUDY_CLOUD_MSB_BIN (shell, then saved) wins, then an executable
# ~/.local/bin/msb, then msb on PATH. Prints nothing when none is found.
msb_bin() {
  local b; b=$(eff CLOUDY_CLOUD_MSB_BIN)
  if [ -z "$b" ]; then
    if [ -x "$HOME/.local/bin/msb" ]; then b=$HOME/.local/bin/msb
    elif command -v msb >/dev/null 2>&1; then b=$(command -v msb); fi
  fi
  printf '%s' "$b"
}

is_proxied() { case ",$(get_saved CLOUDY_CLOUD_PROXY_SECRETS)," in *",$1,"*) return 0 ;; esac; return 1; }

# ibx_npx ARGS: the instabox CLI through npx, run from a trusted directory with only PATH, HOME, the proxy/CA
# variables. INSTABOX_API_KEY stays out: these commands need your sign-in, and env's arguments are visible to other
# processes. npm reads the checkout's .npmrc (registry, scripts) and every npm_config_* the
# caller exported, so run from the temp directory, not the repository, and pass nothing else of the environment.
IBX_BIN="" # the program npx downloaded, once known: starting it directly takes half the time
ibx_npx() {
  if [ -x "$IBX_BIN" ]; then ibx_env "$IBX_BIN" "$@"; else ibx_env npx --yes instabox@latest "$@"; fi
}
ibx_env() { # ibx_env COMMAND ARGS: runs it with that environment
  local e=(PATH="$PATH" HOME="$HOME") v
  for v in TERM LANG LC_ALL USER TMPDIR HTTPS_PROXY https_proxy HTTP_PROXY http_proxy NO_PROXY no_proxy NODE_EXTRA_CA_CERTS; do
    [ -n "${!v:-}" ] && e+=("$v=${!v}")
  done
  ( cd "${TMPDIR:-/tmp}" 2>/dev/null || cd /tmp || return
    env -i "${e[@]}" "$@" )
}

# ibx_signin: signs in to the Instabox CLI if needed, and checks only once per run.
IBX_SIGNED_IN=0
ibx_signin() {
  [ "$IBX_SIGNED_IN" = 1 ] || ibx_npx whoami >/dev/null 2>&1 || ibx_npx login </dev/tty >&2 || return 1
  IBX_SIGNED_IN=1
}
# store_secret NAME VALUE: stores VALUE as an Instabox secret limited to NAME's hosts (the value goes on stdin, never argv),
# records NAME in CLOUDY_CLOUD_PROXY_SECRETS and removes any NAME= line from the config. Needs your instabox login session.
store_secret() {
  local name=$1 h cur args=()
  for h in $(secret_hosts "$name") ; do args+=(--host "$h"); done
  [ "${#args[@]}" -gt 0 ] || return 1
  ibx_signin || return 1
  h=$(ibx_org); [ -n "$h" ] || { no_org; return 1; }
  args+=(--org "$h")
  printf '%s' "$2" | ibx_npx secrets set "$name" "${args[@]}" >/dev/null || return 1
  # The runtime reads secrets in the org of INSTABOX_API_KEY. Keep the env line unless that org shows the secret.
  secret_visible "$name" || { warn "$name is not visible to your Instabox API key (your login may use another org or workspace), so it is not treated as stored" "check with: npx --yes instabox@latest whoami" >&2; return 1; }
  if ! is_proxied "$name"; then cur=$(get_saved CLOUDY_CLOUD_PROXY_SECRETS); write_env CLOUDY_CLOUD_PROXY_SECRETS "${cur:+$cur,}$name" || return 1; fi
  del_env "$name" || { warn "Stored $name, but could not remove its line from $(cfg)" "delete the $name= line yourself" >&2; return 1; }
}

# secret_visible NAME: the org of the saved Instabox API key lists NAME with all of its hosts.
secret_visible() {
  secrets_list | node -e '
    const [name,...hosts]=process.argv.slice(1);let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);
    const a=Array.isArray(j)?j:(j.items||j.data||j.secrets||[]);
    process.exit(a.some(x=>x&&x.name===name&&hosts.every(h=>(x.hosts||[]).includes(h)))?0:1)}catch{process.exit(1)}})' "$1" $(secret_hosts "$1")
}

# secret_named NAME: that org has a secret called NAME, whatever its hosts.
secret_named() {
  secrets_list | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);
    process.exit((Array.isArray(j)?j:(j.items||j.data||j.secrets||[])).some(x=>x&&x.name===process.argv[1])?0:1)}catch{process.exit(1)}})' "$1"
}

# keep_key NAME VALUE: on Instabox, stores the key as a secret; if that fails (or on your own machine), saves it in the config instead.
keep_key() {
  if [ "${PROVIDER:-}" = instabox ] && secret_hosts "$1" >/dev/null; then
    if store_secret "$1" "$2"; then return 0; fi
    warn "Could not store $1 as an Instabox secret, so it is saved in $(cfg) instead" "run $(rerun_cmd)$(more_key "$1" && printf ' --more') again to retry" >&2
  fi
  write_env "$1" "$2" || { bad "Could not write $(cfg)." >&2; exit 1; }
}

# migrate_key NAME: asks to move a key that sits in the config file into an Instabox secret. A no changes nothing.
migrate_key() {
  local v
  [ "${PROVIDER:-}" = instabox ] || return 1
  v=$(get_saved "$1"); [ -n "$v" ] || return 1
  yn_yes "Move $1 into an Instabox secret (host $(secret_hosts "$1"))?" || { hint "Kept $1 in $(cfg). On Instabox, workers that need it are refused until it is stored as a secret."; return 1; }
  if store_secret "$1" "$v"; then ok "Moved $1 into an Instabox secret" "workers see a placeholder"
  else warn "Could not store $1 as an Instabox secret; it stays in $(cfg)" "run $(rerun_cmd)$(more_key "$1" && printf ' --more') again to retry"; return 1; fi
}

# check_proxy_secrets: every name in CLOUDY_CLOUD_PROXY_SECRETS must exist in the org, with the hosts of the profiles that use it.
check_proxy_secrets() { # optional $1: the Instabox key
  local names n pairs=() root rc
  names=$(eff CLOUDY_CLOUD_PROXY_SECRETS); [ -n "$names" ] || return 0
  root=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  for n in ${names//,/ }; do pairs+=("$n=$(secret_hosts "$n" 2>/dev/null)"); done
  secrets_list "${1:-}" | node --input-type=module -e '
    const root=process.argv[1];let s="";process.stdin.on("data",d=>s+=d).on("end",async()=>{
    let list;try{const j=JSON.parse(s);list=Array.isArray(j)?j:(j.items||j.data||j.secrets||[])}catch{console.log("  Could not read your Instabox secrets.\n  Check: npx --yes instabox@latest secrets ls");process.exit(2)}
    let profiles={};try{profiles=(await import(root+"/src/profiles.mjs")).loadProfiles()}catch{}
    let bad=0;
    const show=(cmd)=>{const [base,...hosts]=cmd.split(" --host ");let line="  "+base;
      for(const h of hosts){const seg=" --host "+h;if(line.length+seg.length>78){console.log(line+" \\");line="    "+seg}else line+=seg}
      console.log(line)};
    for(const pair of process.argv.slice(2)){
      const [name,fixed]=[pair.slice(0,pair.indexOf("=")),pair.slice(pair.indexOf("=")+1)];
      const need=new Set(fixed?[fixed]:[]);
      for(const p of Object.values(profiles))if(p&&p.keyName===name){try{need.add(new URL(p.baseUrl).host)}catch{}}
      const cmd="npx --yes instabox@latest secrets set "+name+[...need].map(h=>" --host "+h).join("");
      const have=list.find(x=>x&&x.name===name);
      if(!have){bad=1;console.log("  "+name+" is not an Instabox secret. Fix:");show(cmd);continue}
      const miss=[...need].filter(h=>!(have.hosts||[]).includes(h));
      if(miss.length){bad=1;console.log("  "+name+" is missing host "+miss.join(", ")+".");console.log("  Paste the key again:");show(cmd)}
      else console.log("  "+name+" is stored with its hosts.")}
    process.exit(bad)})' "$root" "${pairs[@]}"
  rc=$?
  return $rc
}

MSB_DOCS=https://github.com/dennisonbertram/cloudycloud#run-on-this-computer-with-microsandbox-experimental
# Sandbox services that `cloudycloud providers add` connects (src/providers/facts.mjs; a test compares them). Boat and E2B have their own steps below.
SERVICES="vercel daytona blaxel modal cloudflare"
is_service() { case " $SERVICES " in *" ${1:--} "*) return 0 ;; esac; return 1; }
known_provider() { case $1 in instabox|self-hosted|microsandbox|host|boat|e2b) return 0 ;; esac; is_service "$1"; }
PROVIDER_CHOICES="instabox, self-hosted, microsandbox, host, boat, e2b, ${SERVICES// /, }"

# setup_service NAME ROOT: its key, a live test and its place in the provider list, asked by `providers add`.
setup_service() {
  case ",$(get_saved CLOUDY_CLOUD_PROVIDER),$(get_saved CLOUDY_CLOUD_PROVIDERS | tr -d '[:space:]')," in *",$1,"*) if ! yn "$1 is connected. Replace its key?"; then return 0; fi ;; esac
  node "$2/src/providers-cli.mjs" add "$1" || { bad "$1 is not connected, so setup cannot continue. Run $(rerun_cmd) --provider $1 again."; exit 1; }
}

# claude_saved NAME [DETAIL]: check_setup's line for the Claude credential cloud agents use. A token readable here is
# tested with one tiny request, once per run. It updates the caller's fails and setupfix.
CLAUDE_RESULT=""; CLAUDE_ACCOUNT=""
# Prints the saved account only when it is an email address, so a damaged file cannot put a key on the screen.
saved_account() { get_saved CLOUDY_CLOUD_TOKEN_ACCOUNT | grep -E '^[^[:space:]@]+@[^[:space:]@]+$' || true; }
claude_saved() {
  local token acct="" reason last who
  token=$(eff CLAUDE_CODE_OAUTH_TOKEN)
  if [ "$1" != CLAUDE_CODE_OAUTH_TOKEN ]; then ok "A Claude credential is saved" "${2:-}"; return; fi
  if [ -z "$token" ] || { [ "$provider" = instabox ] && is_proxied "$1"; }; then # agents get the stored secret
    acct=$(saved_account)
    ok "A Claude credential is saved" "${acct:+account $acct}"
    [ -n "$acct" ] || hint "Its account is not known. Setup saves it with the next token you add."
    hint "Instabox keeps the value, so it cannot be tested from this computer."
    # Job records name no account, so this never says that it ran on the account above. A job that ended for
    # another reason says nothing about the account and is passed over.
    last=$(node --input-type=module -e '
      const { createJobs } = await import(process.argv[1]);
      const said = (j) => ({ usage_limit: "warn|the account was at its usage limit", account_rejected: "warn|the account was rejected" })[j.reason] ?? (j.outcome === "done" ? "ok" : "");
      const j = createJobs().list().filter((j) => j.agent === "claude" && !j.profile && j.ended && said(j)).sort((a, b) => b.ended - a.ended)[0];
      if (j) {
        const min = Math.max(1, Math.floor((Date.now() - j.ended) / 60000)), [n, unit] = min < 60 ? [min, "minute"] : min < 1440 ? [Math.floor(min / 60), "hour"] : [Math.floor(min / 1440), "day"];
        const [status, why] = said(j).split("|"), ago = `${n} ${unit}${n === 1 ? "" : "s"} ago`;
        console.log(why ? `${status}|A Claude job stopped ${ago}: ${why}` : `ok|A Claude job completed ${ago}`);
      }' "file://$root/src/jobs.mjs" 2>/dev/null) || last=""
    [ -z "$last" ] || "${last%%|*}" "${last#*|}"
    return
  fi
  if ! command -v claude >/dev/null 2>&1; then
    [ "$token" != "$(get_saved CLAUDE_CODE_OAUTH_TOKEN)" ] || acct=$(saved_account)
    warn "A Claude credential is saved" "${acct:+account $acct}"
    hint "It could not be checked: claude is not installed on this computer."
    return
  fi
  if [ -z "$CLAUDE_RESULT" ]; then
    [ "$UI" != 1 ] || spin_start "Checking the Claude token" # no line when piped: doctor --json reads these
    CLAUDE_RESULT=$(claude_check "$token")
    CLAUDE_ACCOUNT=$(claude_account "$token")
    spin_stop
  fi
  acct=$CLAUDE_ACCOUNT
  # The saved account describes the saved token, not a different one exported in the shell.
  if [ -z "$acct" ] && [ "$token" = "$(get_saved CLAUDE_CODE_OAUTH_TOKEN)" ]; then acct=$(saved_account); fi
  who=${acct:+account $acct}; reason=${CLAUDE_RESULT#* }
  case $CLAUDE_RESULT in
    ok) ok "The Claude token works" "$who" ;;
    limit*) warn "The Claude account is at its usage limit" "$who"
      hint "$reason"
      hint "Cloud agents cannot run on it until the limit resets." ;;
    fail*) bad "Claude rejected the token" "$who"; fails=1
      hint "$reason"
      if [ "$token" != "$(get_saved "$1")" ]; then
        hint "The token comes from $1 in your shell, not from"
        hint "$(cfg). Unset it, then run cloudycloud doctor again."
      elif [ "$provider" = microsandbox ] || [ "$provider" = host ]; then
        hint "Sign in with another account: run claude setup-token, then"
        hint "replace $1 in $(cfg)."
      else setupfix=1; hint "Run setup again and sign in with another account."; fi ;;
    *) warn "A Claude credential is saved" "$who"
      hint "It could not be checked: $reason" ;;
  esac
}

# check_setup: setup --check-only. Runs every check without asking or changing anything, and ends with a verdict.
# Exit status is 1 when something needs fixing; warnings (a check that could not run) do not fail it.
check_setup_provider() {
  local fails=0 more= setupfix= coord_hint= cps code state host provider key st org pct pset ov cap prov="" root msb v egerr egv l rc=0
  root=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  [ -z "${PREREQ_FAIL:-}" ] || { fails=1; setupfix=1; }
  provider=${1:-$(eff CLOUDY_CLOUD_PROVIDER)}; provider=${provider:-instabox} # unset means the default
  [ "$provider" = instabox ] || prov=" --provider $provider"
  step 2 "Provider"
  if [ "$provider" = microsandbox ]; then
    msb=$(msb_bin)
    if [ -z "$msb" ]; then
      bad "The microsandbox CLI (msb) was not found"; fails=1
      hint "Install it: curl -fsSL https://install.microsandbox.dev | sh"
      hint "or add CLOUDY_CLOUD_MSB_BIN=<its full path> to $(cfg)."
    elif ! MSB_BACKEND=local "$msb" --version >/dev/null 2>&1; then
      bad "The microsandbox CLI does not run" "$msb"; fails=1
    elif ! MSB_BACKEND=local "$msb" ls >/dev/null 2>&1; then
      bad "The microsandbox backend does not answer" "see why: $msb ls"; fails=1
    else
      ok "The microsandbox CLI works" "$msb"
      v=$(sed -n 's/^  "version": *"\([^"]*\)".*/\1/p' "$root/package.json")
      if [ -n "$v" ] && MSB_BACKEND=local "$msb" image inspect "cloudy-cloud-worker:$v" >/dev/null 2>&1; then
        ok "The worker image cloudy-cloud-worker:$v is loaded"
      else
        bad "The worker image cloudy-cloud-worker:${v:-?} is not loaded"; fails=1
        hint "Build and load it (needs Docker):"
        hint "$MSB_DOCS"
      fi
    fi
  elif [ "$provider" = boat ]; then
    key=$(eff BOAT_API_KEY)
    if [ -z "$key" ]; then bad "No Boat API key is saved"; fails=1; setupfix=1
      hint "Create a key at https://boat.dev (Settings -> API keys), then"
      hint "add BOAT_API_KEY=<the key> to $(cfg)."
    else
      code=$(boat_http_code "$key")
      case $code in
        200) ok "Boat API key works" ;;
        401|403) bad "Boat rejected the saved key (HTTP $code)"; fails=1; setupfix=1 ;;
        *) warn "Could not check the Boat key" "no answer from the Boat API" ;;
      esac
    fi
    if [ "$(eff CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX)" != yes ]; then
      bad "Credential values are not allowed on boat sandboxes"; fails=1; setupfix=1
      hint "boat has no proxy secrets, so tokens are written"
      hint "onto the sandbox. To allow that, add"
      hint "CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX=yes to $(cfg)."
    else ok "Credential values are allowed on boat sandboxes"; fi
  elif [ "$provider" = host ]; then
    if [ -n "$(eff CLOUDY_CLOUD_HOSTS)" ]; then ok "Your hosts are registered" "see if they are online: cloudycloud host ls"
    else bad "No host is registered"; fails=1; hint "On the computer that runs the sandboxes: cloudycloud host start"; fi
  elif [ "$provider" = self-hosted ]; then
    host=$(eff CLOUDY_CLOUD_SSH_HOST)
    if [ -n "$host" ]; then ok "Your own machine is set to $host"; else bad "No SSH host is saved for your own machine"; fails=1; setupfix=1; fi
  elif [ "$provider" = e2b ]; then
    key=$(eff E2B_API_KEY)
    if [ -z "$key" ]; then bad "No E2B API key is saved (E2B_API_KEY)"; fails=1; setupfix=1
    else
      code=$(e2b_code "$key")
      case $code in
        200) ok "E2B key works" ;;
        401|403) bad "E2B rejected the saved key (HTTP $code)"; fails=1; setupfix=1 ;;
        *) warn "Could not check the E2B key" "no answer from the E2B API" ;;
      esac
    fi
    if [ "$(eff CLOUDY_CLOUD_E2B_KEYS_AT_PROXY)" = yes ]; then
      ok "Keys stay off E2B sandboxes" "CLOUDY_CLOUD_E2B_KEYS_AT_PROXY=yes: E2B's network proxy adds them"
    elif [ "$(eff CLOUDY_CLOUD_E2B_TOKEN_ON_BOX)" = yes ]; then
      ok "Credential values may go into E2B sandboxes" "CLOUDY_CLOUD_E2B_TOKEN_ON_BOX=yes"
    else
      bad "CLOUDY_CLOUD_E2B_TOKEN_ON_BOX is not yes, so no sandbox can be created"; fails=1; setupfix=1
      hint "This adapter writes worker credentials into each sandbox's"
      hint "own environment. Allow it with"
      hint "CLOUDY_CLOUD_E2B_TOKEN_ON_BOX=yes in $(cfg)."
      hint "Or keep keys off the sandbox: E2B's network proxy adds them with"
      hint "CLOUDY_CLOUD_E2B_KEYS_AT_PROXY=yes."
    fi
  elif is_service "$provider"; then
    while IFS=$'\t' read -r state v l; do
      case $state in ok) ok "$v" ;; warn) warn "$v" "$l" ;; *) bad "$v"; hint "$l"; fails=1; setupfix=1 ;; esac
    done < <(CLOUDY_CLOUD_CONFIG="$(cfg)" node "$root/src/provider-check.mjs" "$provider" || printf 'bad\tThe check could not run\tcloudycloud providers test %s\n' "$provider")
  else
    key=$(eff INSTABOX_API_KEY)
    if [ -z "$key" ]; then bad "No Instabox key is saved"; fails=1; setupfix=1
    else
      code=$(http_code "$key")
      case $code in
        200) ok "Instabox key works"
          read -r st org pct pset ov cap <<<"$(alerts_state "$key")"
          alerts_report "$st" "$org" "$pct" "$ov" "$cap" || {
            warn "Instabox usage alert emails are off"
            hint "(usage alert: $([ "$pset" = yes ] && echo "$pct%" || echo off), overage alert: $ov, spend cap: $([ "$cap" = none ] && echo none || echo "\$$cap"))"
            hint "Turn them on in setup --more."
            hint "Or: ${ALERTS_FIX/ORG/$org}"
          } ;;
        401|403) bad "Instabox rejected the saved key (HTTP $code)"; fails=1; setupfix=1 ;;
        *) warn "Could not check the Instabox key" "no answer from the Instabox API" ;;
      esac
    fi
  fi
  step 3 "Claude token"
  local n name="" lit="" cname="" any=""
  if [ "$provider" = microsandbox ] || [ "$provider" = host ]; then
    # Every credential is a local value: microsandbox swaps it into matching requests itself, so no proxy secrets.
    for n in CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY; do [ -z "$cname" ] && [ -n "$(eff $n)" ] && cname=$n; done
    for n in OPENAI_API_KEY PARTICLE_API_KEY OPENROUTER_API_KEY; do [ -n "$(eff $n)" ] && any=1; done
    if agents_has claude; then
      if [ -n "$cname" ]; then claude_saved "$cname" "the value stays on this computer"
      else bad "No Claude token is saved, so cloud agents cannot sign in"; fails=1
        hint "Add CLAUDE_CODE_OAUTH_TOKEN=<your Claude token> to $(cfg);"
        hint "it is put only into requests to api.anthropic.com."
      fi
    elif [ -n "$cname" ] || [ -n "$any" ]; then ok "A worker credential is saved" "the value stays on this computer"
    elif [ -f "$(codex_auth_file)" ]; then ok "A Codex sign-in is saved" "it is copied onto each machine"
    else bad "No worker credential is saved, so cloud_agent has no profile it can use"; fails=1
      hint "Add a key to $(cfg): OPENAI_API_KEY, PARTICLE_API_KEY or"
      hint "OPENROUTER_API_KEY (or a Claude token)."
    fi
  elif [ "$provider" = boat ]; then
    # boat has no proxy secrets: with the consent every credential is written onto the sandbox as a value.
    for n in CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY; do [ -z "$cname" ] && [ -n "$(eff $n)" ] && cname=$n; done
    for n in OPENAI_API_KEY PARTICLE_API_KEY OPENROUTER_API_KEY; do [ -n "$(eff $n)" ] && any=1; done
    if agents_has claude; then
      if [ -n "$cname" ]; then claude_saved "$cname" "the value is written onto each sandbox"
      else bad "No Claude token is saved, so cloud agents cannot sign in"; fails=1
        hint "Add CLAUDE_CODE_OAUTH_TOKEN=<your Claude token> to $(cfg)."
      fi
    elif [ -n "$cname" ] || [ -n "$any" ]; then ok "A worker credential is saved" "the value is written onto each sandbox"
    elif [ -f "$(codex_auth_file)" ]; then ok "A Codex sign-in is saved" "it is copied onto each sandbox"
    else bad "No worker credential is saved, so cloud_agent has no profile it can use"; fails=1
      hint "Add a key to $(cfg): OPENAI_API_KEY, PARTICLE_API_KEY or"
      hint "OPENROUTER_API_KEY (or a Claude token)."
    fi
  elif ! agents_has claude; then
    ok "No Claude token is needed" "agents: $AGENTS"
    # Without a Claude token every worker needs a profile, and a profile needs one of these credentials.
    local usable="" plain=""
    for n in OPENAI_API_KEY PARTICLE_API_KEY OPENROUTER_API_KEY; do
      # e2b and self-hosted write the literal value onto the box; a proxy-secret name stored in
      # Instabox is usable only on instabox, where a plain value is refused instead.
      if [ "$provider" = instabox ]; then
        if is_proxied $n; then usable=1; elif [ -n "$(eff $n)" ]; then plain=${plain:-$n}; fi
      elif [ -n "$(eff $n)" ]; then usable=1; fi
    done
    [ -f "$(codex_auth_file)" ] && usable=1
    for n in CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY; do # an unprofiled Claude worker uses the first Claude credential with a value or a proxy secret, as the runtime does
      [ -n "$(eff $n)" ] || { [ "$provider" = instabox ] && is_proxied $n; } || continue
      if [ "$provider" != instabox ] || is_proxied $n; then usable=1; else plain=${plain:-$n}; fi
      break
    done
    if [ -n "$usable" ]; then ok "A worker credential is saved"
    elif [ -n "$plain" ]; then
      bad "$plain is a plain value, not a proxy secret"; fails=1
      hint "Instabox refuses to copy a real key to a machine."
      if more_key "$plain"; then
        more=1 setupfix=1
        hint "Store it as a proxy secret in setup --more."
      else
        hint "claude is not in your agents, so setup skips this key. Store it:"
        hint "printf %s \"\$$plain\" |"
        hint "npx --yes instabox@latest secrets set \\"
        hint "  $plain --host $(secret_hosts "$plain")"
        hint "then add it to CLOUDY_CLOUD_PROXY_SECRETS and delete the"
        hint "plain $plain= line in the env file."
      fi
    else
      bad "No worker credential is saved, so cloud_agent has no profile it can use"; fails=1 more=1 setupfix=1
      hint "Save a key in setup --more: OPENAI_API_KEY, PARTICLE_API_KEY or"
      hint "OPENROUTER_API_KEY. Or copy the Codex login file by hand:"
      hint "install -m 600 ~/.codex/auth.json \\"
      hint "  $(codex_auth_file)"
    fi
  else
  for n in CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY; do # the runtime uses the first one that has a value or (on instabox) a proxy secret
    # e2b and self-hosted write the credential VALUE onto the box, so a proxy-secret name alone does not count there.
    if [ -z "$name" ] && { [ -n "$(eff $n)" ] || { [ "$provider" = instabox ] && is_proxied $n; }; }; then name=$n; [ -z "$(eff $n)" ] || lit=1; fi
  done
  if [ -z "$name" ]; then bad "No Claude token is saved, so cloud agents cannot sign in"; fails=1; setupfix=1
  elif [ "$provider" != self-hosted ] && [ "$provider" != e2b ] && ! is_service "$provider" && [ -n "$lit" ] && ! is_proxied "$name"; then
    bad "$name is a plain value, not a proxy secret"; fails=1; setupfix=1
    hint "Instabox refuses to copy a real key to a machine."
    hint "Rerun setup to store it as a proxy secret."
  else claude_saved "$name"; fi
  fi
  step 4 "GitHub token, secrets and coordinators"
  if [ "$provider" = microsandbox ] || [ "$provider" = host ]; then
    if [ -z "$(eff GH_TOKEN)" ]; then
      bad "GH_TOKEN is not saved, so cloud agents cannot push"; fails=1
      hint "Add GH_TOKEN=<a token with write access> to $(cfg);"
      hint "it is put only into requests to github.com."
    else ok "GH_TOKEN is saved" "the value stays on this computer"; fi
    if [ -n "$(eff CLOUDY_CLOUD_EGRESS_ALLOW)" ] || grep -q '^CLOUDY_CLOUD_EGRESS_ALLOW=' "$(cfg)" 2>/dev/null; then
      # off|none (any case, optionally quoted) means no policy on purpose — the same opt-out the parser has.
      egv=$(eff CLOUDY_CLOUD_EGRESS_ALLOW | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
      case $egv in \"*\") egv=${egv#\"}; egv=${egv%\"} ;; \'*\') egv=${egv#\'}; egv=${egv%\'} ;; esac
      case $(printf '%s' "$egv" | tr 'A-Z' 'a-z') in
      off|none) ok "No egress allow list (turned off)" ;;
      *)
        if ! command -v node >/dev/null 2>&1; then warn "Could not check CLOUDY_CLOUD_EGRESS_ALLOW" "node is missing"
        else
          # Parse with src/config.mjs, then check each host with the provider's own rule (egressOk): a bare
          # IP literal parses as a host but upstream treats it as a bypass rule, so it is refused here too.
          egerr=$(CLOUDY_CLOUD_EGRESS_CHECK=$(eff CLOUDY_CLOUD_EGRESS_ALLOW) node --input-type=module -e '
            const { egressAllow } = await import(process.argv[1]);
            const { egressOk } = await import(process.argv[2]);
            const r = egressAllow({ CLOUDY_CLOUD_EGRESS_ALLOW: process.env.CLOUDY_CLOUD_EGRESS_CHECK });
            if (r.error) { console.log(r.error); process.exit(3); }
            const i = r.list.findIndex((h) => !egressOk(h));
            if (i !== -1) { console.log(`entry ${i + 1} is not a host microsandbox accepts (host names only — no IP literals or ports)`); process.exit(4); }' "file://$root/src/config.mjs" "file://$root/src/providers/microsandbox.mjs") && rc=0 || rc=$?
          if [ -n "$egerr" ]; then
            if [ "$rc" = 4 ]; then bad "CLOUDY_CLOUD_EGRESS_ALLOW names a host microsandbox cannot enforce"; else bad "CLOUDY_CLOUD_EGRESS_ALLOW does not parse"; fi
            fails=1
            while IFS= read -r l; do hint "$l"; done <<<"$egerr"
          elif [ "$rc" != 0 ]; then warn "Could not check CLOUDY_CLOUD_EGRESS_ALLOW" "node failed"
          else ok "The egress allow list parses" "microsandbox enforces it"; fi
        fi ;;
      esac
    else ok "No egress allow list is set" "workers get microsandbox's default network policy"; fi
  elif [ "$provider" = boat ]; then
    if [ -z "$(eff GH_TOKEN)" ]; then bad "GH_TOKEN is not saved, so cloud agents cannot push"; fails=1
      hint "Add GH_TOKEN=<a token with write access> to $(cfg)."
    elif [ "$(eff CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX)" != yes ]; then
      bad "GH_TOKEN is not allowed on boat sandboxes, so cloud agents cannot push"; fails=1
      hint "Add CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX=yes to $(cfg)."
    else ok "GH_TOKEN is saved and allowed on boat sandboxes"; fi
    # boat has no egress policy, so a configured allow list is a refusal, not a warning: the runtime
    # refuses every worker while it is set, and this check must say the same. It resolves the value with
    # the same loadEnv + egressAllow precedence as the runtime, so an exported empty override counts too.
    if ! command -v node >/dev/null 2>&1; then warn "Could not check CLOUDY_CLOUD_EGRESS_ALLOW" "node is missing"
    else
      egres=$(CLOUDY_CLOUD_CONFIG="$(cfg)" node --input-type=module -e '
        const { loadEnv, egressAllow } = await import(process.argv[1]);
        const env = loadEnv(process.env);
        const r = egressAllow(env);
        if (r.error) { console.log(r.short ?? "CLOUDY_CLOUD_EGRESS_ALLOW does not parse"); console.log(r.error); process.exit(3); }
        if (r.list.length) process.exit(4);
        process.exit(env.CLOUDY_CLOUD_EGRESS_ALLOW === undefined ? 0 : 5);' "file://$root/src/config.mjs") && rc=0 || rc=$?
      case $rc in
        0) ok "No egress allow list is set" "boat does not support one" ;;
        5) ok "No egress allow list (turned off)" ;;
        4) bad "CLOUDY_CLOUD_EGRESS_ALLOW is set, but boat cannot limit where a sandbox connects"; fails=1
          hint "cloud_agent refuses every worker while it is set. Remove it"
          hint "from $(cfg) — or set it to off — or use"
          hint "CLOUDY_CLOUD_PROVIDER=microsandbox, which enforces it." ;;
        3) bad "$(printf '%s\n' "$egres" | sed -n '1p')"; fails=1
          printf '%s\n' "$egres" | sed '1d' | while IFS= read -r l; do hint "$l"; done ;;
        *) warn "Could not check CLOUDY_CLOUD_EGRESS_ALLOW" "node failed" ;;
      esac
    fi
  elif [ "$provider" = self-hosted ]; then
    if [ -z "$(eff GH_TOKEN)" ]; then bad "GH_TOKEN is not saved, so cloud agents cannot push"; fails=1; setupfix=1
    elif [ "$(eff CLOUDY_CLOUD_SELF_HOSTED_TOKEN_ON_BOX)" != yes ]; then
      bad "GH_TOKEN is not allowed on your own machine, so cloud agents cannot push"; fails=1; setupfix=1
      hint "Set CLOUDY_CLOUD_SELF_HOSTED_TOKEN_ON_BOX=yes to allow it"
    else ok "GH_TOKEN is saved and allowed on your own machine"; fi
  elif [ "$provider" = e2b ]; then
    if [ -z "$(eff GH_TOKEN)" ]; then bad "GH_TOKEN is not saved, so cloud agents cannot push"; fails=1; setupfix=1
      hint "Add GH_TOKEN=<a token with write access> to $(cfg);"
      if [ "$(eff CLOUDY_CLOUD_E2B_KEYS_AT_PROXY)" = yes ]; then hint "E2B's network proxy adds it to GitHub requests."
      else hint "it is written into each sandbox you consented to."; fi
    elif [ "$(eff CLOUDY_CLOUD_E2B_KEYS_AT_PROXY)" = yes ]; then ok "GH_TOKEN is saved" "sent to E2B's network proxy, not into the sandbox"
    elif [ "$(eff CLOUDY_CLOUD_E2B_TOKEN_ON_BOX)" != yes ]; then
      bad "GH_TOKEN is not allowed in an E2B sandbox"; fails=1; setupfix=1
      hint "Set CLOUDY_CLOUD_E2B_TOKEN_ON_BOX=yes to allow it"
    else ok "GH_TOKEN is saved" "the value goes into each sandbox"; fi
  elif is_service "$provider"; then
    if [ -n "$(eff GH_TOKEN)" ]; then ok "GH_TOKEN is saved"; else bad "GH_TOKEN is not saved, so cloud agents cannot push"; fails=1; setupfix=1; fi
  else
    state=$(gh_secret_state "$key")
    case $state in
      yes) ok "GH_TOKEN is stored in Instabox" ;;
      no) bad "GH_TOKEN is not stored in Instabox, so cloud agents cannot push"; fails=1; setupfix=1 ;;
      *) if [ -z "$(eff INSTABOX_API_KEY)" ]; then warn "GH_TOKEN was not checked" "that needs the Instabox key"
        else warn "Could not confirm GH_TOKEN" "check with: npx --yes instabox@latest secrets ls"; fi ;;
    esac
    if [ -n "$(eff CLOUDY_CLOUD_COORDINATOR_SNAPSHOT)" ]; then ok "Coordinator image is saved"
    elif coordinators_offered; then hint "No coordinator image is set up (optional)."; coord_hint=1; fi
    cps=$(check_proxy_secrets "$key") || fails=1
    [ -z "$cps" ] || printf '%s\n' "$cps"
    while IFS= read -r l; do
      case $l in
        *"is not an Instabox secret"*|*"is missing host"*)
          l=${l#"${l%%[![:space:]]*}"}; n=${l%% *}
          case $n in
            GH_TOKEN) setupfix=1 ;;
            CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY) agents_has claude && setupfix=1 ;;
            *) more_key "$n" && { more=1; setupfix=1; } ;;
          esac ;;
      esac
    done <<<"$cps"
  fi
  echo
  if [ "$fails" = 0 ]; then ok "Check passed: nothing needs fixing"
  else
    [ "$provider" != instabox ] || hint "cloudycloud exec needs only the Instabox key. Agents need every item."
    bad "Check failed: fix the items above" "$([ -n "$setupfix" ] && printf 'run %s%s%s' "$(rerun_cmd)" "${more:+ --more}" "$prov")"
  fi
  [ -z "$coord_hint" ] || [ "$fails" != 0 ] || hint "Run: $(rerun_cmd) --more"
  return "$fails"
}

# Check every configured provider. Legacy single-provider installs keep their existing path.
check_setup() {
  local configured name rc=0 seen=' '
  configured=$(eff CLOUDY_CLOUD_PROVIDERS)
  if [ -z "$configured" ]; then check_setup_provider "$(eff CLOUDY_CLOUD_PROVIDER)"; return $?; fi
  configured=${configured//,/ }
  for name in $configured; do
    if ! known_provider "$name"; then bad "Unknown provider \"$name\"" "remove it from CLOUDY_CLOUD_PROVIDERS"; rc=1; continue; fi
    case $seen in *" $name "*) continue ;; esac
    seen="$seen$name "
    check_setup_provider "$name" || rc=1
  done
  [ "$seen" != ' ' ] || { bad "CLOUDY_CLOUD_PROVIDERS is empty" "set at least one provider name"; rc=1; }
  return "$rc"
}

# clean_paste TEXT: prints TEXT without whitespace, control characters and terminal escape sequences
# (including the bracketed-paste markers ESC[200~ and ESC[201~).
clean_paste() {
  local v=$1 re
  re=$'\e'"\\[[0-9;?]*[A-Za-z~]"
  while [[ $v =~ $re ]]; do v=${v/"${BASH_REMATCH[0]}"/}; done
  v=${v//\[200~/}; v=${v//\[201~/} # markers whose ESC byte was already dropped
  v=${v//[[:space:]]/}; v=${v//[[:cntrl:]]/}
  printf '%s' "$v"
}

# read_secret VAR: hidden input (callers run drain_tty before the prompt); reads the first line, then any further lines of the same paste.
read_secret() {
  local v more
  IFS= read -rs v </dev/tty || v=""
  echo >&2
  if [ -n "$v" ]; then # a long token can wrap onto a second line
    while :; do
      more=""
      IFS= read -rs -t 1 more </dev/tty || { v+=$more; break; } # on timeout, keep any partial line
      v+=$more
    done
  fi
  printf -v "$1" '%s' "$v"
}

stop_empty() { warn "Stopped. Run $(rerun_cmd) again to continue." >&2; exit 1; }

# AGENTS: the agents this setup is for, as a comma list (claude, codex, opencode, pi, omp, free-pi). Saved as CLOUDY_CLOUD_AGENTS.
AGENTS=""
agents_has() { case ",$AGENTS," in *",$1,"*) return 0 ;; esac; return 1; }

check_prereqs() {
  local nope=0 v major
  command -v git >/dev/null || { bad "git is missing" "Install it: https://git-scm.com/downloads"; nope=1; }
  v=none
  command -v node >/dev/null && v=$(node -v 2>/dev/null)
  major=${v#v}; major=${major%%.*}
  if ! [[ $major =~ ^[0-9]+$ ]] || [ "$major" -lt 20 ]; then
    bad "Node.js 20 or later is needed (found $v)"; hint "Install it: https://nodejs.org"; nope=1
  fi
  command -v npm >/dev/null || { bad "npm is missing"; nope=1; }
  command -v curl >/dev/null || { bad "curl is missing"; nope=1; }
  # Claude Code is needed only when claude is a chosen agent (before the question, AGENTS is empty).
  if agents_has claude; then command -v claude >/dev/null || { bad "Claude Code is missing" "Install it: https://code.claude.com"; nope=1; }; fi
  return $nope
}

warn_shell_env() {
  [ -z "${!1:-}" ] || warn "$1 is also set in your shell" "cloudycloud uses the shell value, not the saved one"
}

# from_npm ROOT: true when this copy was installed by npm or npx (it sits inside node_modules) instead of cloned.
from_npm() { case $1 in */node_modules/*) return 0 ;; *) return 1 ;; esac; }

# install_global: npm install -g cloudycloud. An older global cloudy-cloud link (from the old package name, or an
# npm link of a git clone) makes npm fail with EEXIST, so offer to replace it. A failure never stops setup.
install_global() {
  local bin target out rc fix='npm rm -g cloudy-cloud && npm install -g cloudycloud'
  bin=$(npm prefix -g 2>/dev/null)/bin/cloudy-cloud
  if [ -L "$bin" ]; then
    target=$(readlink "$bin")
    case $target in
      */node_modules/cloudycloud/*) ;;
      *)
        ask "An older cloudycloud command is already installed" "$bin points to $target" \
          "It comes from the old package name cloudy-cloud, or from npm link on a git clone." \
          "npm cannot install over it. Replacing it removes only that link and package."
        if yn "Replace it (npm rm -g cloudy-cloud, then npm install -g cloudycloud)?"; then
          spin_start "Replacing the old cloudycloud command"
          [ -e "$bin" ] || rm -f "$bin" # a link to a package that is gone: npm rm would not remove it
          out=$(npm rm -g cloudy-cloud 2>&1 >/dev/null); rc=$?
          [ "$rc" -ne 0 ] || { out=$(npm install -g cloudycloud 2>&1 >/dev/null); rc=$?; }
          spin_stop
          install_global_done "$rc" "$out" "$fix"
        else
          warn "Left the old command in place. Run it with npx cloudycloud, or replace it later: $fix"
        fi
        return ;;
    esac
  fi
  spin_start "Installing cloudycloud"
  out=$(npm install -g cloudycloud 2>&1 >/dev/null); rc=$?
  spin_stop
  install_global_done "$rc" "$out" "$fix"
}

# install_global_done RC NPM_OUTPUT FIX_COMMAND
install_global_done() {
  local line
  if [ "$1" -eq 0 ]; then
    ok "Installed the cloudycloud command"
    command -v cloudy-cloud >/dev/null ||
      warn "Add this to your shell profile" "export PATH=\"$(npm prefix -g)/bin:\$PATH\""
    return
  fi
  line=$(printf '%s\n' "$2" | grep -v 'npm error code\|A complete log\|^npm error *$' | grep -m1 '[[:alnum:]]')
  bad "npm could not install the cloudycloud command" "${line#npm error }"
  hint "To fix it yourself, run: $3"
  hint "If that fails, check what is at $(npm prefix -g 2>/dev/null)/bin/cloudy-cloud, move it away yourself, then run: npm install -g cloudycloud"
  warn "Continuing without it. Run it with npx cloudycloud"
}

# real_path FILE: FILE with symlinks resolved.
real_path() { node -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$1" 2>/dev/null || printf '%s\n' "$1"; }

# path_cloudy_cloud ROOT: the first cloudy-cloud on PATH that is not in npx's cache or ROOT's own node_modules (empty if none).
path_cloudy_cloud() {
  local c
  while IFS= read -r c; do
    case $c in */_npx/* | "${1%/node_modules/*}"/node_modules/*) continue ;; esac
    printf '%s\n' "$c"; return
  done < <(type -ap cloudy-cloud 2>/dev/null)
}

# is_npm_global_copy FILE: true when FILE resolves into the npm global modules folder's cloudycloud package.
is_npm_global_copy() {
  local mods
  mods=$(npm prefix -g 2>/dev/null)/lib/node_modules
  mods=$(cd "$mods" 2>/dev/null && pwd -P || printf '%s' "$mods")
  case $(real_path "$1") in "$mods/cloudycloud/"*) return 0 ;; *) return 1 ;; esac
}

link_command() { # link_command ROOT
  local root=$1 cur other old oldpkg
  if from_npm "$root"; then
    # An npx copy is a temporary cache folder, so the lasting command comes from a global npm install, never npm link.
    # npx puts its own temporary .bin first on PATH; a command found there (or inside this package's node_modules) is not installed.
    # Keep searching the rest of PATH, so a stale copy behind it is still found.
    cur=$(path_cloudy_cloud "$root")
    if [ -n "$cur" ]; then
      if ! is_npm_global_copy "$cur"; then
        if yn "cloudycloud on your PATH runs from $(dirname "$(real_path "$cur")" | sed 's|/bin$||'). Replace it with the npm global install?"; then
          install_global
          cur=$(path_cloudy_cloud "$root")
          if [ -n "$cur" ] && ! is_npm_global_copy "$cur"; then
            warn "cloudycloud on your PATH is still the old copy" "$cur"
            hint "Remove it ($cur), or put $(npm prefix -g 2>/dev/null)/bin first on your PATH"
          fi
        else
          warn "Left it in place. Replace it later: npm install -g cloudycloud"
        fi
      else
        ok "cloudycloud is already on your PATH" "$cur"
      fi
      return
    fi
    if yn_yes "Install the cloudycloud command globally (npm install -g cloudycloud)?"; then
      install_global
    else
      warn "Skipped. Run it with npx cloudycloud, or install later: npm install -g cloudycloud"
    fi
    return
  fi
  cur=$(command -v cloudy-cloud) || cur=""
  # npm link made a claude-cloud link that now dangles (this folder no longer has bin/claude-cloud). Remove only a broken link.
  old=$(npm prefix -g 2>/dev/null)/bin/claude-cloud
  if [ -L "$old" ] && [ ! -e "$old" ]; then
    rm -f "$old" && ok "Removed the old claude-cloud command link"
  fi
  # The npm package used to be named cloudy-cloud; drop that old global link so only the cloudycloud one remains.
  oldpkg=$(npm root -g 2>/dev/null)/cloudy-cloud
  [ -L "$oldpkg" ] && rm -f "$oldpkg"
  if [ -z "$cur" ]; then
    (cd "$root" && npm link >/dev/null) || { bad "npm link failed" >&2; exit 1; }
    ok "Linked the cloudycloud command"
    command -v cloudy-cloud >/dev/null ||
      warn "Add this to your shell profile" "export PATH=\"$(npm prefix -g)/bin:\$PATH\""
    return
  fi
  other=$(node -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$cur")
  if [ "$other" = "$root/bin/cloudy-cloud" ]; then
    ok "cloudycloud already runs from this folder"
  else
    other=${other%/bin/cloudy-cloud}
    if yn "cloudycloud on your PATH runs from $other. Point it at this folder instead?"; then
      (cd "$root" && npm link >/dev/null) || { bad "npm link failed" >&2; exit 1; }
      ok "Linked the cloudycloud command to this folder"
    fi
  fi
}

KEYLEN=56   # length of an Instabox key: ibk_ plus 52 characters
TOKLEN=108  # usual length of a token from claude setup-token
STATUS_INSTABOX="not set up"; STATUS_CLAUDE="not set up"; STATUS_GH="not checked"; STATUS_COORD="not set up"; STATUS_BOAT="not set up"; STATUS_BOAT_CONSENT="not set up"; STATUS_E2B="not set up"
INCOMPLETE=""
LOCAL_ACCOUNT=""

# rerun_cmd: the command that runs setup again.
rerun_cmd() {
  if command -v cloudy-cloud >/dev/null 2>&1; then printf 'cloudycloud setup'
  elif from_npm "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; then printf 'npx cloudycloud setup'
  else printf './install.sh'; fi
}

# more_key NAME: true when NAME is a credential only setup --more asks for.
more_key() { case $1 in PARTICLE_API_KEY|OPENROUTER_API_KEY|OPENAI_API_KEY|CLOUDY_CLOUD_INSTABOX_API_KEY) return 0 ;; esac; return 1; }

# coordinators_offered: false where a local coordinator image cannot run here: self-hosted has its own
# coordinator flow, microsandbox has no coordinator support, and local coordinators use docker, not podman.
coordinators_offered() {
  case ${PROVIDER:-$(eff CLOUDY_CLOUD_PROVIDER)} in self-hosted|microsandbox|host|boat|e2b) return 1 ;; esac
  ! is_service "${PROVIDER:-$(eff CLOUDY_CLOUD_PROVIDER)}" || return 1
  [ "$(eff CLOUDY_CLOUD_CONTAINER_RUNTIME)" != podman ] || return 1
  command -v docker >/dev/null 2>&1 || ! command -v podman >/dev/null 2>&1
}

# strip_escapes TEXT: prints TEXT without terminal escape sequences and carriage returns.
strip_escapes() {
  local v=$1 re
  re=$'\e'"\\[[0-9;?]*[A-Za-z~]"
  while [[ $v =~ $re ]]; do v=${v/"${BASH_REMATCH[0]}"/}; done
  v=${v//$'\r'/}
  printf '%s' "$v"
}

del_env() { # del_env NAME: removes NAME from the config file, if present. Returns non-zero, leaving the file as it was, on any failure.
  local file t
  file=$(cfg); [ -f "$file" ] || return 0
  t="$file.tmp.$$"
  # grep exits 1 when no line is left, which is fine; 2 or more is an error.
  ( umask 077; grep -v "^$1=" "$file" > "$t"; [ $? -le 1 ] && [ -f "$t" ] && mv "$t" "$file" ) || { rm -f "$t"; return 1; }
}

# preview VALUE: first 8 and last 4 characters only, and only for values long enough to hide the middle.
preview() { [ "${#1}" -gt 16 ] && printf '%s…%s' "${1:0:8}" "${1: -4}"; true; }

# parse_ibk RAW: sets PARSED to the key found in what was pasted, or prints why not and returns 1.
parse_ibk() {
  local raw c n
  PARSED=""
  raw=$(clean_paste "$1")
  if [[ $raw =~ ibk_[A-Za-z0-9_-]* ]]; then
    c=${BASH_REMATCH[0]}; n=${#c}
    if valid_ibk "$c"; then PARSED=$c; return 0; fi
    if [[ $c =~ ^ibk_[a-z2-7]*$ ]] && [ "$n" -lt "$KEYLEN" ]; then
      bad "Got $n of $KEYLEN characters, so it looks cut off." "Copy the whole key again; it may wrap onto two lines, which is fine to paste."
    else
      bad "That starts like an Instabox key${c:+ ($(preview "$c"))} but is not one." "It should be ibk_ followed by 52 letters a-z and digits 2-7."
    fi
  else
    bad "That does not look like an Instabox API key." "It should start with ibk_. Create one at $DASH."
  fi
  hint "The dashboard shows a key only once, when you create it. If you lost it, create a new one at $DASH."
  return 1
}

# parse_boat RAW: sets PARSED to the boat key found in what was pasted, or prints why not and returns 1.
# Boat keys start with boat_ (older keys with box_ still work, per the docs); the rest is opaque.
parse_boat() {
  local raw
  PARSED=""
  raw=$(clean_paste "$1")
  if [[ $raw =~ (boat|box)_[A-Za-z0-9_-]{8,} ]]; then PARSED=${BASH_REMATCH[0]}; return 0; fi
  bad "That does not look like a Boat API key." "It should start with boat_. Create one at https://boat.dev (Settings -> API keys), or run: boat api-key create cloudycloud --preset ci"
  hint "The dashboard shows a key only once, when you create it. If you lost it, create a new one."
  return 1
}

# parse_claude RAW: sets PARSED to the token found in what was pasted, or prints why not and returns 1.
parse_claude() {
  local raw n
  PARSED=""
  raw=$(clean_paste "$1")
  if [[ $raw =~ sk-ant-oat01-[A-Za-z0-9_-]* ]]; then
    PARSED=${BASH_REMATCH[0]}; n=${#PARSED}
    if [ "$n" -lt "$TOKLEN" ]; then
      bad "Got $n of $TOKLEN characters, so it looks cut off." "Copy the whole token again; it may wrap onto two lines, which is fine to paste."
      PARSED=""; return 1
    fi
    return 0
  fi
  bad "That does not look like a token from claude setup-token." "It should start with sk-ant-oat01-. In another terminal run: claude setup-token"
  return 1
}

# as_token TOKEN COMMAND...: runs COMMAND signed in with TOKEN only. Claude Code prefers the unset ones over the token. Call it in a subshell.
as_token() {
  unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY
  export CLAUDE_CODE_OAUTH_TOKEN="$1"; shift
  exec "$@"
}

# claude_account [TOKEN]: prints the email of the Claude account (the local login, or the one the token belongs to).
claude_account() {
  local run='
    const r=require("child_process").spawnSync("claude",["auth","status"],{encoding:"utf8",stdio:["ignore","pipe","ignore"],timeout:15000,killSignal:"SIGKILL"});
    try{const j=JSON.parse(r.stdout);
    const e=j.email||(j.account&&j.account.email)||j.emailAddress||"";console.log(/^[^\s@]+@[^\s@]+$/.test(e)?e:"")}catch{console.log("")}'
  if [ -n "${1:-}" ]; then (as_token "$1" node -e "$run") 2>/dev/null || true
  else node -e "$run" 2>/dev/null || true; fi
}

# claude_check TOKEN: one tiny request. Prints "ok", "limit REASON", "fail REASON" or "unrun REASON". The token goes in the environment only.
claude_check() {
  local f rc pid wd out reason secs=${CLOUDY_CLOUD_CHECK_SECONDS:-60}
  f=$(mktemp) || { echo "unrun could not create a temporary file"; return; }
  trap 'rm -f "${f:-}"' EXIT # runs in $(...), so an interrupted check leaves no file
  ( as_token "$1" claude -p --model haiku --no-session-persistence --settings '{"disableAllHooks":true}' "Reply with ok" ) </dev/null >"$f" 2>&1 &
  pid=$!
  ( sleep "$secs" & sp=$!; trap 'kill $sp 2>/dev/null; exit 0' TERM; wait $sp; kill "$pid" 2>/dev/null; sleep 2; kill -9 "$pid" 2>/dev/null ) >/dev/null 2>&1 &
  wd=$!
  wait "$pid" 2>/dev/null; rc=$?
  kill "$wd" 2>/dev/null; wait "$wd" 2>/dev/null
  out=$(<"$f"); rm -f "$f"
  out=${out//$'\r'/}; out=${out//"$1"/}
  reason=$(printf '%s' "$out" | grep -v '^[[:space:]]*$' | tail -n 1 | cut -c1-120)
  if [ "$rc" -eq 0 ]; then echo ok
  elif [ "$rc" -eq 143 ] || [ "$rc" -eq 137 ]; then echo "unrun it took longer than $secs seconds"
  elif printf '%s' "$out" | grep -qiE "(hit|reached) your [a-z0-9 -]*limit|usage limit|api error: 429"; then echo "limit ${reason:-usage limit reached}"
  elif printf '%s' "$out" | grep -qE '(^|[^0-9])40[13]([^0-9]|$)'; then echo "fail ${reason:-the token was rejected}"
  elif printf '%s' "$out" | grep -qiE 'enotfound|econn|etimedout|network|fetch failed|timed out|offline|could not resolve|unable to connect|overloaded|api error: 5[0-9][0-9]'; then echo "unrun ${reason:-no network}"
  elif printf '%s' "$out" | grep -qiE 'authenticat|invalid (api key|bearer|token)|expired|unauthori|log ?in|oauth|revoked'; then echo "fail ${reason:-the token was rejected}"
  else echo "unrun ${reason:-claude exited with code $rc}"; fi
}

CAPTURE_FILE=""; CAPTURE_TTY=""; PREFETCH_PID=""; PREFETCH_FILE=""
cleanup_capture() {
  [ -z "$CAPTURE_FILE" ] || rm -f "$CAPTURE_FILE"
  CAPTURE_FILE=""
  [ -z "$PREFETCH_FILE" ] || rm -f "$PREFETCH_FILE"
  if [ -n "$CAPTURE_TTY" ]; then stty $CAPTURE_TTY </dev/tty 2>/dev/null || true; CAPTURE_TTY=""; fi
}

# run_setup_token FILE: runs claude setup-token in a pty and records the output in FILE.
run_setup_token() {
  if [ "$(uname)" = Darwin ]; then script -q "$1" claude setup-token </dev/tty | mask_token
  else script -qc "claude setup-token" "$1" </dev/tty | mask_token; fi
}

# Shows claude setup-token's sign-in link and prompts as they arrive, with the token itself hidden.
# It works on chunks, not lines, so a prompt with no newline still appears. A token split across chunks is held back.
mask_token() {
  command -v perl >/dev/null 2>&1 || { sed -l 's/sk-ant-oat01-[A-Za-z0-9_-]*/sk-ant-oat01-(hidden)/g' 2>/dev/null || cat >/dev/null; return 0; }
  perl -e '
    $| = 1; my $b = ""; my $t = qr/sk-ant-oat01-[A-Za-z0-9_-]+/;
    while (sysread(STDIN, my $c, 4096)) {
      $b .= $c; my $h = "";
      if ($b =~ s/(sk-ant-oat01-[A-Za-z0-9_-]*|s(?:k(?:-(?:a(?:n(?:t(?:-(?:o(?:a(?:t(?:0(?:1)?)?)?)?)?)?)?)?)?)?)?)\z//) { $h = $1 }
      $b =~ s/$t/sk-ant-oat01-(hidden)/g; print $b; $b = $h;
    }
    $b =~ s/$t/sk-ant-oat01-(hidden)/g; print $b;'
}

# Installs the bundled skills for the coding agents on this computer (src/skills.mjs says where and what is kept).
link_skill() {
  local a agents="" line out
  for a in claude codex opencode pi omp; do ! command -v "$a" >/dev/null 2>&1 || agents="$agents $a"; done
  # shellcheck disable=SC2086 # a list of agent names
  if ! out=$(node "$1/src/skills.mjs" ${agents:-claude} 2>/dev/null); then
    warn "The skills could not be installed" "check that you can write to your home folder, then run: cloudycloud on"
    return 0
  fi
  while IFS= read -r line; do
    case $line in Kept*) warn "$line" ;; *) ok "$line" ;; esac
  done <<<"$out"
}

# capture_token: gets a token from claude setup-token without copying. Prints the token, or a reason on stderr and returns 1.
capture_token() {
  local out tok size
  # Callers run this in $(...), where their own traps do not reach the recording of the sign-in.
  if [ "${BASH_SUBSHELL:-0}" -gt 0 ]; then trap cleanup_capture EXIT; trap 'exit 130' INT TERM; fi
  CAPTURE_FILE=$(umask 077; mktemp) || { bad "Could not create a temporary file." >&2; return 1; }
  size=$(stty size </dev/tty 2>/dev/null) || size=""
  if [ -n "$size" ]; then CAPTURE_TTY="rows ${size% *} cols ${size#* }"; stty cols 500 </dev/tty 2>/dev/null || true; fi
  run_setup_token "$CAPTURE_FILE" >&2 || true
  out=$(strip_escapes "$(cat "$CAPTURE_FILE" 2>/dev/null)")
  cleanup_capture
  if [[ $out =~ sk-ant-oat01-[A-Za-z0-9_-]* ]]; then
    tok=${BASH_REMATCH[0]}
    if [ "${#tok}" -ge "$TOKLEN" ]; then printf '%s' "$tok"; return 0; fi
    bad "The sign-in gave only ${#tok} of $TOKLEN characters of the token, so it looks cut off." >&2
  else
    bad "Could not find a token in what the sign-in printed." >&2
  fi
  return 1
}

# create_ibk: signs in to Instabox in the browser when needed and prints a new API key (never on the screen: callers capture it).
create_ibk() (
  ibx_signin || exit 1
  out=$(ibx_npx keys create --name cloudy-cloud --json \
    --scope machines:read,machines:write,machines:delete,images:read,images:write,images:delete 2>/dev/null) || exit 1
  key=$(printf '%s' "$out" | grep -oE 'ibk_[A-Za-z0-9_-]+' | head -n 1)
  valid_ibk "$key" || exit 1
  case $(http_code "$key") in 401|403) exit 1 ;; esac
  printf '%s' "$key"
)
setup_instabox() {
  local saved code key tries=0
  saved=$(get_saved INSTABOX_API_KEY)
  if [ -n "$saved" ]; then
    spin_start "Checking the saved Instabox key"
    code=$(http_code "$saved")
    spin_stop
    if [ "$code" = 200 ]; then
      STATUS_INSTABOX="OK ($(mask ibk_ "$saved"))"
      ok "Instabox key saved and working" "$(mask ibk_ "$saved")${SPIN_T:+, $SPIN_T}"
      yn "Replace it?" || return 0
    else
      warn "Instabox key saved ($(mask ibk_ "$saved")) but the check failed" "HTTP $code"
    fi
  fi
  key=${INSTABOX_API_KEY:-}
  if [ -z "$saved" ] && valid_ibk "$key" && [ "$(http_code "$key")" = 200 ]; then
    write_env INSTABOX_API_KEY "$key" || { bad "Could not write $(cfg)." >&2; exit 1; }
    STATUS_INSTABOX="OK ($(mask ibk_ "$key"))"; INSTABOX_KEY_CHANGED=1
    ok "Saved the working Instabox key from your shell" "$(mask ibk_ "$key")"
    return
  fi
  [ "$EXPRESS" = 1 ] || ask "Instabox account" "Your cloud machines run there. Setup can sign you in with your browser" "and create the API key, or you can paste a key you already have."
  if [ -n "$PREFETCH_PID" ]; then
    if wait "$PREFETCH_PID" 2>/dev/null; then IBX_BIN=$(cat "$PREFETCH_FILE" 2>/dev/null); fi # else npx again
    PREFETCH_PID=""; rm -f "$PREFETCH_FILE"; PREFETCH_FILE=""
  fi
  if yn_yes "Sign in and create the key?"; then
    hint "Sign in to Instabox if your browser opens; your cloud machines run there."
    if key=$(create_ibk); then
      IBX_SIGNED_IN=1 # create_ibk ran in a subshell
      write_env INSTABOX_API_KEY "$key" || { bad "Could not write $(cfg)." >&2; exit 1; }
      STATUS_INSTABOX="OK ($(mask ibk_ "$key"))"
      ok "Created and saved an Instabox key" "$(mask ibk_ "$key")"
      INSTABOX_KEY_CHANGED=1
      return
    fi
    warn "Could not create a key that way, so paste one instead"
  fi
  while [ "$tries" -lt 3 ]; do
    drain_tty
    ask "Instabox API key" "Create one at $DASH" "It starts with ibk_."
    ask_line "Paste it (nothing shows as you paste${saved:+; Enter keeps the saved key}):"
    read_secret key
    if [ -z "$key" ]; then
      [ -n "$saved" ] || stop_empty
      ok "Kept the saved key"; return 0
    fi
    if ! parse_ibk "$key"; then tries=$((tries + 1)); continue; fi
    key=$PARSED
    spin_start "Checking the key with Instabox"
    code=$(http_code "$key")
    spin_stop
    case $code in
      200) ok "Instabox key works" "$SPIN_T" ;;
      401|403) bad "Instabox rejected this key." "Create a new one at $DASH"; tries=$((tries + 1)); continue ;;
      *) yn "Could not check the key (HTTP $code). Save it anyway?" || { tries=$((tries + 1)); continue; } ;;
    esac
    write_env INSTABOX_API_KEY "$key" || { bad "Could not write $(cfg)." >&2; exit 1; }
    STATUS_INSTABOX="OK ($(mask ibk_ "$key"))"
    ok "Saved the Instabox key" "$(mask ibk_ "$key")"
    INSTABOX_KEY_CHANGED=1
    return
  done
  if [ -n "$saved" ]; then warn "Stopped the Instabox step after 3 tries. Your saved key is unchanged. Run $(rerun_cmd) again to retry."
  else warn "Stopped the Instabox step after 3 tries. Nothing is saved. Run $(rerun_cmd) again to retry."; fi
}

# setup_boat: the boat API key, checked once against GET /sandboxes?limit=1 (a read-only call).
setup_boat() {
  local saved code key tries=0
  saved=$(get_saved BOAT_API_KEY)
  if [ -n "$saved" ]; then
    spin_start "Checking the saved Boat key"
    code=$(boat_http_code "$saved")
    spin_stop
    if [ "$code" = 200 ]; then
      STATUS_BOAT="OK ($(mask boat_ "$saved"))"
      ok "Boat key saved and working" "$(mask boat_ "$saved")${SPIN_T:+, $SPIN_T}"
      yn "Replace it?" || return 0
    else
      warn "Boat key saved ($(mask boat_ "$saved")) but the check failed" "HTTP $code"
    fi
  fi
  while [ "$tries" -lt 3 ]; do
    drain_tty
    ask "Boat API key" "Create one at https://boat.dev (Settings -> API keys), or run: boat api-key create cloudycloud --preset ci" "It starts with boat_."
    ask_line "Paste it (nothing shows as you paste${saved:+; Enter keeps the saved key}):"
    read_secret key
    if [ -z "$key" ]; then
      [ -n "$saved" ] || stop_empty
      ok "Kept the saved key"; return 0
    fi
    if ! parse_boat "$key"; then tries=$((tries + 1)); continue; fi
    key=$PARSED
    spin_start "Checking the key with Boat"
    code=$(boat_http_code "$key")
    spin_stop
    case $code in
      200) ok "Boat key works" "$SPIN_T" ;;
      401|403) bad "Boat rejected this key." "Create a new one at https://boat.dev (Settings -> API keys)"; tries=$((tries + 1)); continue ;;
      *) yn "Could not check the key (HTTP $code). Save it anyway?" || { tries=$((tries + 1)); continue; } ;;
    esac
    write_env BOAT_API_KEY "$key" || { bad "Could not write $(cfg)." >&2; exit 1; }
    STATUS_BOAT="OK ($(mask boat_ "$key"))"
    ok "Saved the Boat key" "$(mask boat_ "$key")"
    return
  done
  if [ -n "$saved" ]; then warn "Stopped the Boat step after 3 tries. Your saved key is unchanged. Run $(rerun_cmd) again to retry."
  else warn "Stopped the Boat step after 3 tries. Nothing is saved. Run $(rerun_cmd) again to retry."; fi
}

# setup_boat_consent: boat has no proxy secrets, so every credential a worker needs is written onto the
# sandbox as a real value. That needs an explicit yes; a saved yes is reported and kept as is.
setup_boat_consent() {
  if [ "$(get_saved CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX)" = yes ]; then
    STATUS_BOAT_CONSENT="OK (CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX=yes)"
    ok "Credential values are allowed on boat sandboxes" "delete the CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX line in $(cfg) to revoke"
    return 0
  fi
  ask "Credential values on boat sandboxes" \
    "boat has no proxy secrets, so a real credential value (the Claude token, GH_TOKEN" \
    "and any other model key) is written onto each worker sandbox that needs it," \
    "where anything running on the sandbox could read it." \
    "Saying no means cloud_agent refuses every boat worker."
  if yn_strict "Allow credential values on boat sandboxes?"; then
    write_env CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX yes || { bad "Could not write $(cfg)." >&2; exit 1; }
    STATUS_BOAT_CONSENT="OK (CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX=yes)"
    ok "Credential values are allowed on boat sandboxes"
  else
    del_env CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX
    STATUS_BOAT_CONSENT="declined"
    warn "Not allowed: cloud_agent refuses every boat worker until it is" "add CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX=yes to $(cfg), or rerun $(rerun_cmd)"
    return 1
  fi
}

# setup_github_boat: GH_TOKEN goes into the env file as a plain value (the consent just given covers it
# landing on each worker), not into a provider secret store — boat has none.
setup_github_boat() {
  local saved key
  saved=$(get_saved GH_TOKEN)
  if [ -n "$saved" ]; then
    GH_RESULT="OK (GH_TOKEN saved)"
    ok "GitHub token saved" "$(preview "$saved")"
    yn "Replace it?" || return 0
  fi
  drain_tty
  ask "GitHub token" "Cloud agents push their branches with it. Boat has no proxy secrets," \
    "so the value is written onto each worker sandbox (the consent above covers it)." \
    "Create a fine-grained token at https://github.com/settings/personal-access-tokens/new" \
    "Repository access: only the repos you will use with cloudy-cloud." "Permissions: Contents, Pull requests and Workflows read and write; Actions read." \
    "(Workflows lets a cloud agent push .github/workflows; Actions lets it see CI.)" \
    "Nothing shows as you paste. Enter skips — cloud agents cannot push without it."
  ask_line "Paste it:"
  read_secret key
  key=$(clean_paste "$key")
  if [ -z "$key" ]; then GH_RESULT="not confirmed"; hint "Skipped. Add GH_TOKEN=<a token with write access> to $(cfg) later."; return 0; fi
  write_env GH_TOKEN "$key" || { bad "Could not write $(cfg)." >&2; exit 1; }
  GH_RESULT="OK (GH_TOKEN saved)"
  ok "Saved the GitHub token" "$(preview "$key")"
  hint "With CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX=yes the value is written onto each worker sandbox."
}

# The E2B consent: this adapter writes credential VALUES into each sandbox's environment, which
# needs an explicit yes. Saved as CLOUDY_CLOUD_E2B_TOKEN_ON_BOX=yes; a no removes any saved yes.
# With CLOUDY_CLOUD_E2B_KEYS_AT_PROXY=yes no value goes into a sandbox, so there is nothing to ask.
e2b_consent() {
  if [ "$(get_saved CLOUDY_CLOUD_E2B_KEYS_AT_PROXY)" = yes ]; then
    ok "Keys stay off E2B sandboxes" "CLOUDY_CLOUD_E2B_KEYS_AT_PROXY=yes: E2B's network proxy adds them"
    return 0
  fi
  if [ "$(get_saved CLOUDY_CLOUD_E2B_TOKEN_ON_BOX)" = yes ]; then
    ok "Credential values may go into E2B sandboxes" "CLOUDY_CLOUD_E2B_TOKEN_ON_BOX=yes"
    return 0
  fi
  ask "Credential values inside each E2B sandbox" \
    "This adapter writes every worker credential (GH_TOKEN, the Claude" \
    "token, profile keys) into each sandbox's own environment, where" \
    "anything running inside the sandbox could read it. Sandboxes run in your" \
    "E2B team and are deleted when their timeout ends."
  if yn_strict "Allow credential values inside E2B sandboxes?"; then
    write_env CLOUDY_CLOUD_E2B_TOKEN_ON_BOX yes || { bad "Could not write $(cfg)." >&2; exit 1; }
    ok "Consent saved" "CLOUDY_CLOUD_E2B_TOKEN_ON_BOX=yes"
  else
    del_env CLOUDY_CLOUD_E2B_TOKEN_ON_BOX || true
    warn "Not allowed: cloud_agent refuses to create E2B sandboxes" "add CLOUDY_CLOUD_E2B_TOKEN_ON_BOX=yes to $(cfg) to allow it"
    incomplete "the E2B credential consent was declined"
  fi
}

setup_e2b() {
  local saved code key tries=0
  saved=$(get_saved E2B_API_KEY)
  if [ -n "$saved" ]; then
    spin_start "Checking the saved E2B key"
    code=$(e2b_code "$saved")
    spin_stop
    if [ "$code" = 200 ]; then
      STATUS_E2B="OK ($(mask e2b_ "$saved"))"
      ok "E2B key saved and working" "$(mask e2b_ "$saved")${SPIN_T:+, $SPIN_T}"
      yn "Replace it?" || { e2b_consent; return 0; }
    else
      warn "E2B key saved ($(mask e2b_ "$saved")) but the check failed" "HTTP $code"
    fi
  fi
  while [ "$tries" -lt 3 ]; do
    drain_tty
    ask "E2B API key" "Create one at https://e2b.dev (dashboard, then API Keys)" "It starts with e2b_."
    ask_line "Paste it (nothing shows as you paste${saved:+; Enter keeps the saved key}):"
    read_secret key
    if [ -z "$key" ]; then
      [ -n "$saved" ] || stop_empty
      ok "Kept the saved key"; e2b_consent; return 0
    fi
    key=$(clean_paste "$key")
    case $key in e2b_*) ;; *)
      bad "That does not look like an E2B API key." "It should start with e2b_. Create one at https://e2b.dev."
      tries=$((tries + 1)); continue ;;
    esac
    spin_start "Checking the key with E2B"
    code=$(e2b_code "$key")
    spin_stop
    case $code in
      200) ok "E2B key works" "$SPIN_T" ;;
      401|403) bad "E2B rejected this key." "Create a new one at https://e2b.dev"; tries=$((tries + 1)); continue ;;
      *) yn "Could not check the key (HTTP $code). Save it anyway?" || { tries=$((tries + 1)); continue; } ;;
    esac
    write_env E2B_API_KEY "$key" || { bad "Could not write $(cfg)." >&2; exit 1; }
    STATUS_E2B="OK ($(mask e2b_ "$key"))"
    ok "Saved the E2B key" "$(mask e2b_ "$key")"
    break
  done
  [ -n "$(get_saved E2B_API_KEY)" ] || return 1
  e2b_consent
}

# GH_TOKEN for a provider whose sandboxes hold real values (e2b): a plain prompt, saved like the other keys.
setup_gh_on_box() {
  local saved key
  saved=$(get_saved GH_TOKEN)
  if [ -n "$saved" ]; then
    GH_RESULT="OK (saved in the env file)"
    ok "GitHub token saved" "$(mask "" "$saved")"
    yn "Replace it?" || return 0
  fi
  drain_tty
  local where="It is written into each E2B sandbox, which you allowed above."
  ! is_service "$PROVIDER" || where="It is saved on this computer."
  ask "GitHub token" "Cloud agents push their branches with it." "$where" \
    "Create a fine-grained token at" \
    "https://github.com/settings/personal-access-tokens/new" \
    "Repository access: only the repos you will use with cloudy-cloud." \
    "Permissions: Contents, Pull requests and Workflows read and write; Actions read."
  ask_line "Paste it (nothing shows as you paste; Enter to skip):"
  read_secret key
  if [ -z "$key" ]; then
    warn "Skipped GH_TOKEN; cloud agents cannot push without it." "run $(rerun_cmd) again to add it"
    GH_RESULT="not saved"; return
  fi
  key=$(clean_paste "$key")
  write_env GH_TOKEN "$key" || { bad "Could not write $(cfg)." >&2; exit 1; }
  GH_RESULT="OK (saved in the env file)"
  ok "Saved the GitHub token" "$(mask "" "$key")"
}

# forget_limit NAME EMAIL: a new token starts without the remembered limit or refusal of that account's old one (src/claude-accounts.mjs).
forget_limit() {
  node -e 'const fs=require("fs"),[f,...ks]=process.argv.slice(1);try{const j=JSON.parse(fs.readFileSync(f,"utf8"));for(const k of ks)delete j[k];fs.writeFileSync(f,JSON.stringify(j),{mode:0o600})}catch{}' \
    "$(dirname "$(cfg)")/claude-limits.json" "$@"
}

setup_claude() {
  local saved key tries=0 auto=1 acct marker result reason shown fresh captured="" again=0 rejected
  migrate_key CLAUDE_CODE_OAUTH_TOKEN || true
  migrate_key ANTHROPIC_API_KEY || true
  saved=$(get_saved CLAUDE_CODE_OAUTH_TOKEN)
  marker=$(get_saved CLOUDY_CLOUD_TOKEN_ACCOUNT)
  # A proxy-secret NAME resolves only on Instabox; boat writes a real value onto the sandbox, so
  # the bare name is no credential there and a local token must be asked for instead.
  if [ -n "$saved" ] || { [ "${PROVIDER:-}" = instabox ] && is_proxied CLAUDE_CODE_OAUTH_TOKEN; }; then
    if [ -n "$saved" ]; then shown=$(mask sk-ant-oat01- "$saved"); else shown="stored in Instabox"; fi
    STATUS_CLAUDE="OK ($shown${marker:+, $marker})"
    if [ -n "$marker" ] && [ -n "$LOCAL_ACCOUNT" ] && [ "$marker" != "$LOCAL_ACCOUNT" ]; then
      warn "The saved Claude token is for $marker, but your local Claude is $LOCAL_ACCOUNT."
    else
      ok "Claude token saved" "$shown${marker:+, account $marker}"
    fi
    yn "Replace it?" || return 0
  elif [ -n "$(get_saved ANTHROPIC_API_KEY)" ] || { [ "${PROVIDER:-}" = instabox ] && is_proxied ANTHROPIC_API_KEY; }; then
    warn "Cloud agents use a saved ANTHROPIC_API_KEY" "billed per use"
    yn "Replace it with a setup-token?" || return 0
  elif [ "${PROVIDER:-}" = instabox ] && secret_named CLAUDE_CODE_OAUTH_TOKEN; then
    ok "Your Instabox workspace already has a Claude token"
    hint "Everyone in the workspace shares it, so a new one replaces it for all of them."
    if ! yn "Replace it with a new sign-in?"; then
      if secret_visible CLAUDE_CODE_OAUTH_TOKEN; then
        saved=$(get_saved CLOUDY_CLOUD_PROXY_SECRETS)
        write_env CLOUDY_CLOUD_PROXY_SECRETS "${saved:+$saved,}CLAUDE_CODE_OAUTH_TOKEN" || { bad "Could not write $(cfg)." >&2; exit 1; }
        STATUS_CLAUDE="OK (stored in Instabox)"
        hint "Setup cannot read it to test it. If cloud agents report a rejected sign-in, run $(rerun_cmd) and replace it."
      else warn "That token is not allowed to reach api.anthropic.com, so cloud agents cannot use it" "run $(rerun_cmd) again to replace it"; fi
      return 0
    fi
  fi
  while [ "$tries" -lt 3 ]; do
    drain_tty
    if [ "$auto" = 1 ] && { [ "$EXPRESS" = 1 ] || [ "$again" = 1 ]; }; then :
    elif [ "$auto" = 1 ]; then
      ask "Claude token for cloud agents" "Press Enter to sign in now (a browser opens), or paste a token." "Cloud agents use the account you sign in with. Your own claude login is not changed."
      ask_line "Enter, or paste a token (nothing shows as you paste):"
    else
      ask_line "Paste the token (starts with sk-ant-oat01-; nothing shows as you paste${saved:+; Enter keeps the saved token}):"
    fi
    if [ "$auto" = 1 ] && { [ "$EXPRESS" = 1 ] || [ "$again" = 1 ]; }; then again=0; key=""; else read_secret key; fi
    if [ -z "$key" ]; then
      if [ "$auto" = 1 ]; then
        auto=0
        hint "Starting claude setup-token; follow the browser sign-in (nothing to copy)."
        if key=$(capture_token); then captured=1; else
          hint "Paste a token instead: in another terminal run claude setup-token, then copy it here."; continue
        fi
      else
        [ -n "$saved" ] || stop_empty
        ok "Kept the saved token"; return 0
      fi
    else
      auto=0
    fi
    fresh=0; [ -z "${captured:-}" ] || { fresh=1; captured=""; }
    if ! parse_claude "$key"; then tries=$((tries + 1)); continue; fi
    key=$PARSED
    [ "${#key}" -eq "$TOKLEN" ] || warn "This token is ${#key} characters; tokens from claude setup-token are usually $TOKLEN" "the check below decides"
    hint "One tiny Claude request; this uses a very small amount of Claude usage."
    spin_start "Checking the token"
    result=$(claude_check "$key"); reason=${result#* }
    spin_stop
    rejected=0
    case $result in
      ok) ok "Claude token works" "$SPIN_T" ;;
      limit*) warn "That Claude account is at its usage limit: $reason"
        yn "Save it anyway? Cloud agents cannot run on it until the limit resets." || rejected=1 ;;
      fail*) bad "Claude rejected this token: $reason"; rejected=1 ;;
      *) if [ "$fresh" = 1 ]; then warn "Could not check the token ($reason)" "saving it, since Claude issued it a moment ago"
        else yn "Could not check the token ($reason). Save it anyway?" || { tries=$((tries + 1)); continue; }; fi ;;
    esac
    if [ "$rejected" = 1 ]; then
      tries=$((tries + 1))
      if [ "$fresh" = 0 ]; then hint "Make a fresh one with claude setup-token (another Claude account if this one cannot be used) and try again."; continue; fi
      [ "$tries" -lt 3 ] || continue
      hint "Sign in with another Claude account: first switch accounts on claude.ai in your browser."
      if yn "Sign in again?"; then auto=1; again=1; continue; fi
      [ -z "$saved" ] || ok "Kept the saved token"
      return 0
    fi
    keep_key CLAUDE_CODE_OAUTH_TOKEN "$key"
    acct=$(claude_account "$key"); forget_limit CLAUDE_CODE_OAUTH_TOKEN "$acct"
    if [ -n "$acct" ]; then write_env CLOUDY_CLOUD_TOKEN_ACCOUNT "$acct"; else del_env CLOUDY_CLOUD_TOKEN_ACCOUNT; fi
    STATUS_CLAUDE="OK ($(mask sk-ant-oat01- "$key")${acct:+, $acct})"
    ok "Saved the Claude token" "$(mask sk-ant-oat01- "$key")"
    hint "Cloud agents use the Claude account the token was made with${acct:+ ($acct)}."
    return
  done
  if [ -n "$saved" ]; then STATUS_CLAUDE="OK ($(mask sk-ant-oat01- "$saved"), unchanged)"; warn "Stopped the Claude step after 3 tries. Your saved token is unchanged. Run $(rerun_cmd) again to retry."
  else warn "Stopped the Claude step after 3 tries. No token is saved. Run $(rerun_cmd) again to retry."; fi
}

# claude_provider: sets PROVIDER to the one in use, the first of the list as in src/config.mjs.
claude_provider() {
  PROVIDER=$(eff CLOUDY_CLOUD_PROVIDERS | tr ',' ' ' | awk 'NF { print $1; exit }'); PROVIDER=${PROVIDER:-$(eff CLOUDY_CLOUD_PROVIDER)}; PROVIDER=${PROVIDER:-instabox}
}

# import_accounts: the Claude accounts that Claw Router (cr) knows and that are not saved here yet, one sign-in each. Its own
# sign-ins are not copied: they renew themselves, and a renewed copy signs the other one out.
import_accounts() {
  local list email n saved="" todo="" total i=0 missed=0
  claude_provider
  if ! have_tty; then add_account; return 1; fi # says that a person has to run it
  command -v cr >/dev/null 2>&1 || { bad "Claw Router (cr) is not installed on this computer" "to add an account without it: cloudycloud accounts add" >&2; return 1; }
  list=$(cr --provider claude status --json 2>/dev/null </dev/null | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const e=JSON.parse(s).accounts.filter(a=>a.provider==="claude"&&a.kind==="subscription"&&a.enabled!==false&&/^[A-Za-z0-9._%+\x27-]+@[A-Za-z0-9.-]+$/.test(a.email)).map(a=>a.email.toLowerCase());
    console.log([...new Set(e)].join("\n"))}catch{process.exit(1)}})') || { bad "Could not read the accounts of Claw Router" "check: cr status" >&2; return 1; }
  [ -n "$list" ] || { bad "Claw Router has no Claude subscription that is turned on and has an email" "check: cr list" >&2; return 1; }
  for n in "" _2 _3 _4 _5 _6 _7 _8 _9; do
    # Only a token that agents can use counts: on Instabox a stored secret, elsewhere a saved value.
    if if [ "$PROVIDER" = instabox ]; then is_proxied "CLAUDE_CODE_OAUTH_TOKEN$n"; else [ -n "$(eff "CLAUDE_CODE_OAUTH_TOKEN$n")" ]; fi; then
      saved="$saved$(get_saved "CLOUDY_CLOUD_TOKEN_ACCOUNT$n")"$'\n'
    fi
  done
  for email in $list; do
    if printf '%s' "$saved" | grep -qixF -- "$email"; then ok "Already saved: $email"; else todo="$todo $email"; fi
  done
  [ -n "$todo" ] || { ok "Every Claude subscription that is turned on in Claw Router is saved for cloud agents"; return 0; }
  total=$(printf '%s\n' $todo | wc -l | tr -d ' ')
  hint "Each account needs one sign-in in the browser. It lasts a year and does not change the sign-in that Claw Router uses."
  for email in $todo; do
    i=$((i + 1))
    printf '\n  %s%s of %s: %s%s\n' "$C_B" "$i" "$total" "$email" "$C_X"
    add_account "$email" || missed=$((missed + 1))
  done
  [ "$missed" = 0 ] || { bad "$missed of $total accounts were not saved" "run again for the rest: cloudycloud accounts import" >&2; return 1; }
}

# add_account [EMAIL]: one more Claude account for cloud agents (cloudycloud accounts add). The same account again replaces its
# token. EMAIL is the account that import_accounts asks for.
add_account() {
  local n name="" free="" email acct key result email_var want=${1:-}
  if ! have_tty; then
    cat >&2 <<EOT
This opens a browser to sign in to Claude, so a person has to run it in a terminal: cloudycloud accounts add
Nothing was changed.
EOT
    return 1
  fi
  command -v claude >/dev/null 2>&1 || { bad "Claude Code is missing" "Install it: https://code.claude.com" >&2; return 1; }
  claude_provider
  if [ -z "$(eff CLAUDE_CODE_OAUTH_TOKEN)" ] && ! is_proxied CLAUDE_CODE_OAUTH_TOKEN; then
    bad "No first Claude account is saved yet" "run: cloudycloud setup" >&2; return 1
  fi
  if [ "$PROVIDER" = instabox ] && [ -z "$(secrets_list 2>/dev/null)" ]; then
    bad "Could not read the secrets of your Instabox workspace, so nothing was changed." "check your sign-in: cloudycloud doctor" >&2; return 1
  fi
  trap 'cleanup_capture; ui_cleanup; stty echo 2>/dev/null' EXIT
  hint "First switch to ${want:-the account you want to add} on claude.ai in your browser."
  if ! yn_yes "Sign in to ${want:-that account} now?"; then [ -z "$want" ]; return; fi
  key=$(capture_token) || return 1
  parse_claude "$key" || return 1
  key=$PARSED
  spin_start "Checking the token"; result=$(claude_check "$key"); acct=$(claude_account "$key"); spin_stop
  case $result in
    ok) ok "Claude token works" ;;
    limit*) warn "That account is at its usage limit now" "agents use it after the reset" ;;
    fail*) bad "Claude rejected this token: ${result#* }" >&2; return 1 ;;
    *) warn "Could not check the token (${result#* })" "saving it, since Claude issued it a moment ago" ;;
  esac
  if [ -n "$want" ]; then
    # Checked before anything is saved: a token under the wrong email would hide the missing account for good.
    if [ -z "$acct" ]; then
      yn_strict "The browser showed the account you signed in with. Was it $want?" || { warn "Nothing was saved, so $want is still missing"; return 1; }
    elif [ "$(printf '%s' "$acct" | tr '[:upper:]' '[:lower:]')" != "$want" ]; then
      warn "That sign-in was for $acct, so nothing was saved and $want is still missing"; return 1
    fi
    acct=$want
  fi
  if [ -z "$acct" ]; then
    ask_line "Email of that Claude account (it names the account in results):"
    IFS= read -r acct </dev/tty || acct=""
    acct=$(printf '%s' "$acct" | tr -d '[:space:]')
    [[ $acct =~ ^[^@,=]+@[^@,=]+$ ]] || { bad "That is not an email address, so nothing was saved." "run again: cloudycloud accounts add" >&2; return 1; }
  fi
  for n in "" _2 _3 _4 _5 _6 _7 _8 _9; do
    email_var=CLOUDY_CLOUD_TOKEN_ACCOUNT$n; email=$(get_saved "$email_var")
    if [ -n "$(eff "CLAUDE_CODE_OAUTH_TOKEN$n")" ] || is_proxied "CLAUDE_CODE_OAUTH_TOKEN$n"; then
      if [ "$(printf '%s' "$email" | tr '[:upper:]' '[:lower:]')" = "$(printf '%s' "$acct" | tr '[:upper:]' '[:lower:]')" ]; then name=CLAUDE_CODE_OAUTH_TOKEN$n; break; fi
    elif [ -z "$free" ] &&
      ! { [ "$PROVIDER" = instabox ] && secret_named "CLAUDE_CODE_OAUTH_TOKEN$n"; }; then # a secret we did not make is someone else's in the workspace
      free=CLAUDE_CODE_OAUTH_TOKEN$n; fi
  done
  name=${name:-$free}
  [ -n "$name" ] || { bad "Nine Claude accounts are saved, which is the most." "remove one from $(cfg)" >&2; return 1; }
  keep_key "$name" "$key"
  write_env "CLOUDY_CLOUD_TOKEN_ACCOUNT${name#CLAUDE_CODE_OAUTH_TOKEN}" "$acct" || { bad "Could not write $(cfg)." >&2; return 1; }
  forget_limit "$name" "$acct"
  ok "Saved the Claude account $acct"
  if [ -n "$want" ]; then
    return 0
  fi
  hint "Agents started from now on can use it. An agent that reaches the limit of one account goes on with the next."
  hint "See all accounts: cloudycloud accounts ls"
}

# Cloud coordinators start workers, so their machine needs the Instabox key. Instabox reserves the INSTABOX_ prefix, so the
# coordinator's copy is the secret CLOUDY_CLOUD_INSTABOX_API_KEY (host api.instabox.sh): an extra copy of your key's value.
# Your laptop keeps using the real INSTABOX_API_KEY. The value goes on stdin, never on a command line.
store_coordinator_key() {
  local name=CLOUDY_CLOUD_INSTABOX_API_KEY key
  # A key saved in this run (INSTABOX_KEY_CHANGED) replaces the stored copy, so rotating the key does not leave the old one.
  [ -z "${INSTABOX_KEY_CHANGED:-}" ] && is_proxied "$name" && secret_visible "$name" && return 0
  key=$(get_saved INSTABOX_API_KEY)
  if [ -n "$key" ] && store_secret "$name" "$key"; then ok "Stored $name as an Instabox secret" "coordinators see a placeholder"
  else warn "Could not store $name, so coordinator start will refuse to run" "run $(rerun_cmd) --more again to retry"; return 1; fi
}

# have_tty: true when setup can show a question and read the answer (tests replace it).
have_tty() { [ -t 0 ] && [ -t 1 ]; }

# Optional (setup --more): cloud coordinators. "coordinator image" builds and saves the image itself,
# so it runs with the terminal attached and nothing captured. The image carries no Claude sign-in:
# each coordinator signs in for itself at `coordinator start` (finished with `coordinator login`).
setup_coordinators() {
  local root=$1 snap
  snap=$(get_saved CLOUDY_CLOUD_COORDINATOR_SNAPSHOT)
  if ! have_tty; then hint "Set up coordinators later on a terminal: $(rerun_cmd) --more"; return 0; fi
  if [ -n "$snap" ]; then
    STATUS_COORD="ready"
    yn "Cloud coordinators already have an image. Rebuild it now? This takes 10 to 20 minutes." || return 0
  else
    yn "Build the optional cloud-coordinator image now? Coordinators work without it; the image only carries the tools preinstalled (no sign-in: each coordinator signs in at start). This takes 10 to 20 minutes." || { STATUS_COORD=declined; return 0; }
  fi
  # Ready only when the saved image changed: a command that exits 0 without saving one (no terminal) is not a success.
  if "$root/bin/cloudy-cloud" coordinator image && [ -n "$(get_saved CLOUDY_CLOUD_COORDINATOR_SNAPSHOT)" ] && [ "$(get_saved CLOUDY_CLOUD_COORDINATOR_SNAPSHOT)" != "$snap" ]; then
    STATUS_COORD="ready"
  else
    bad "Coordinator setup did not finish. Run $(rerun_cmd) --more again to retry." >&2
    STATUS_COORD="failed (run $(rerun_cmd) --more again)"
  fi
}

# Cloud coordinators are for Instabox only. They work from a clone or an npm install alike.
offer_coordinators() { case $PROVIDER in self-hosted|boat) return 0 ;; esac; setup_coordinators "$1"; }

# Prints the JSON list of the org's secrets (nothing if the org lookup fails).
# Never store a secret without knowing the org: the sign-in's default may be a shared one.
no_org() { warn "Could not find the Instabox workspace of your API key, so nothing was stored there" "check your connection, then run $(rerun_cmd) again" >&2; }
# ibx_org: the org an Instabox key belongs to. Secrets are written there and read there, whatever org your sign-in defaults to.
IBX_ORG=""; IBX_ORG_KEY="" # the last answer, set once in main: most callers run in subshells
ibx_org() { # optional $1: the key to use (default: the saved one)
  local key id path
  key=${1:-$(get_saved INSTABOX_API_KEY)}
  if [ -n "$IBX_ORG" ] && [ "$key" = "$IBX_ORG_KEY" ]; then printf '%s' "$IBX_ORG"; return 0; fi
  for path in /v1/me /v1/orgs; do
    id=$(api_get "$key" "$path" | node -e '
      let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);
      const a=j.org?[j.org]:Array.isArray(j)?j:(j.items||j.data||j.orgs||[]);const o=a.find(x=>x&&x.personal)||a[0];console.log(o&&o.id||"")}catch{console.log("")}})') || true
    if [[ $id =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]]; then printf '%s' "$id"; return 0; fi
  done
}
secrets_list() { # optional $1: the key to use (default: the saved one)
  local key id
  key=${1:-$(get_saved INSTABOX_API_KEY)}
  id=$(ibx_org "$key"); [ -n "$id" ] || return 0
  api_get "$key" "/v1/orgs/$id/secrets" || true
}

# Prints yes, no, or unknown (the org lookup failed or has an unexpected shape). With $2 = named, a GH_TOKEN that lacks a host is "named", not no.
gh_secret_state() { # optional $1: the Instabox key
  secrets_list "${1:-}" | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);
    const a=Array.isArray(j)?j:(j.items||j.data||j.secrets||[]);
    console.log(a.some(x=>x.name==="GH_TOKEN"&&["github.com","api.github.com"].every(h=>(x.hosts||[]).includes(h)))?"yes":process.argv[1]&&a.some(x=>x.name==="GH_TOKEN")?"named":"no")}catch{console.log("unknown")}})' "${2:-}"
}

# alerts_state KEY: prints one line "STATE ORG PERCENT PCTSET OVERAGE CAP" about the usage alert emails of the key's org (GET /v1/me, then GET /v1/orgs/ID).
# STATE is on, off (the percent is 0 or the overage email is off), none (no paid-plan fields: the free tier) or unknown (a request failed or did not parse).
# OVERAGE is on or off. CAP is the spend cap in dollars, or none. Nothing is written.
alerts_state() {
  local me id body
  me=$(api_get "$1" /v1/me) || true
  id=$(printf '%s' "$me" | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log((JSON.parse(s).org||{}).id||"")}catch{console.log("")}})') || true
  [[ $id =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] || { echo "unknown - 0 no off none"; return 0; }
  body=$(api_get "$1" "/v1/orgs/$id") || true
  printf '%s' "$body" | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const id=process.argv[1];try{const l=JSON.parse(s).limits;
    if(!l||typeof l!=="object")throw 0;
    const cap=typeof l.spendCapUSD==="number"?String(l.spendCapUSD):"none";
    if(typeof l.usageAlertPercent!=="number")return console.log("none "+id+" 0 no off "+cap);
    const p=l.usageAlertPercent,o=l.overageAlert===true;
    console.log((p>0&&o?"on":"off")+" "+id+" "+p+" "+(p>0?"yes":"no")+" "+(o?"on":"off")+" "+cap)}catch{console.log("unknown "+id+" 0 no off none")}})' -- "$id"
}

# alerts_report STATE ORG PERCENT OVERAGE CAP: prints the line for a state that needs no question (on, none, unknown) and returns 0; returns 1 for off.
alerts_report() {
  local cap=none
  [ "$5" = none ] || cap="\$$5"
  case $1 in
    on) ok "Instabox emails you at $3% of included usage and beyond it"
        hint "(pay as you go; spend cap: $cap)"
        hint "Instabox can stop machines at a monthly spend cap. Set one:"
        hint "npx --yes instabox@latest workspace spend-cap $2 <usd>" ;;
    none) hint "Usage alert emails apply to paid Instabox plans only." ;;
    unknown) warn "Could not read your Instabox usage alerts"
        hint "check with: npx --yes instabox@latest workspace alerts ${2:-<org-id>}" ;;
    *) return 1 ;;
  esac
}

ALERTS_FIX='npx --yes instabox@latest workspace alerts ORG --usage 80 --overage on'

# Shows the Instabox usage alert emails and, when one is off, asks once whether to turn them on through your instabox login.
setup_alerts() {
  local st org pct pset ov cap flags=() fix
  spin_start "Reading your Instabox usage alerts"
  read -r st org pct pset ov cap <<<"$(alerts_state "$(get_saved INSTABOX_API_KEY)")"
  spin_stop
  alerts_report "$st" "$org" "$pct" "$ov" "$cap" && return 0
  fix=${ALERTS_FIX/ORG/$org}
  ask "Instabox usage alert emails" \
    "Instabox can email the workspace's owner and admins at 80% of what the month includes," \
    "and again when usage goes beyond it (pay as you go). Yours: usage alert $([ "$pset" = yes ] && echo "$pct%" || echo off), overage alert $ov, spend cap $([ "$cap" = none ] && echo none || echo "\$$cap")." \
    "Saying yes changes your Instabox account through your instabox login."
  yn_strict "Turn them on now?" || { hint "Left as they are. Change them any time: $fix"; return 0; }
  [ "$pset" = yes ] || flags+=(--usage 80)
  [ "$ov" = on ] || flags+=(--overage on)
  if ibx_signin; then
    ibx_npx workspace alerts "$org" "${flags[@]}" </dev/tty || true
  fi
  spin_start "Confirming"
  read -r st org pct pset ov cap <<<"$(alerts_state "$(get_saved INSTABOX_API_KEY)")"
  spin_stop
  if [ "$st" = on ]; then ok "Instabox will email you at $pct% of included usage and when usage goes beyond it"
  else warn "Could not change the alerts (your login may not be the workspace's owner or admin, or may point at another account)" "check with npx instabox@latest whoami, or set them at https://instabox.sh Billing, or: $fix"; fi
}

# gh prefers an exported token, which may be short-lived, over its own sign-in; setup wants the sign-in.
gh_token() { env -u GH_TOKEN -u GITHUB_TOKEN gh auth token --hostname github.com 2>/dev/null; }
gh_signed_in() { command -v gh >/dev/null && gh_token >/dev/null; }
# set_gh_token: GH_TOKEN for the key's org; the value comes from stdin or, on a terminal, from the CLI's hidden prompt.
set_gh_token() {
  local org a=(--host github.com --host api.github.com)
  org=$(ibx_org </dev/null); [ -n "$org" ] || { no_org; return 1; }
  a+=(--org "$org")
  ibx_npx secrets set GH_TOKEN "${a[@]}"
}
# GitHub fills in the token page from this link; only the repos are left to choose.
GH_NEW="https://github.com/settings/personal-access-tokens/new"
GH_FORM="$GH_NEW?name=cloudy-cloud&expires_in=366&contents=write&pull_requests=write&workflows=write&actions=read&statuses=read"
open_url() { # opens a page when there is a browser; the caller has printed the address
  if [ "$(uname)" = Darwin ]; then open "$1"; else xdg-open "$1" & fi >/dev/null 2>&1 </dev/null || true # xdg-open can last as long as the browser
}
# setup_github_gh: offers the GitHub CLI's own sign-in as GH_TOKEN. Succeeds only when Instabox confirms the secret.
setup_github_gh() {
  gh_signed_in || return 1
  [ "$EXPRESS" = 1 ] || ask "GitHub access" "Cloud agents push their branches with a GitHub token. Instabox stores it;" "agent machines only see a placeholder." \
    "You are signed in to the GitHub CLI (gh), so setup can use that sign-in now." "It lets cloud agents reach every repo you can. To limit them to chosen repos," "answer n and create a token for those repos instead."
  [ "$EXPRESS" = 1 ] || yn "Use your gh sign-in?" || return 1
  ibx_signin || return 1
  gh_token | tr -d '\r\n' | set_gh_token >/dev/null || { warn "Could not store the gh sign-in, so create a token instead"; return 1; }
  [ "$(gh_secret_state)" = yes ] || { warn "GH_TOKEN is not visible to your Instabox API key, so create a token instead" "check the account with: npx --yes instabox@latest whoami"; return 1; }
  GH_RESULT="OK (GH_TOKEN stored in Instabox)"; ok "GitHub access is stored" "from your gh sign-in"
  case $(env -u GH_TOKEN -u GITHUB_TOKEN gh api -i user 2>/dev/null | tr -d '\r' | grep -i '^x-oauth-scopes:') in
    ''|*workflow*) ;;
    *) warn "Cloud agents cannot push changes to .github/workflows with this sign-in" "to allow it, run env -u GH_TOKEN -u GITHUB_TOKEN gh auth refresh -h github.com -s workflow, then $(rerun_cmd) and replace the token" ;;
  esac
}
setup_github() {
  local state
  spin_start "Looking for GH_TOKEN in Instabox"
  state=$(gh_secret_state "" named)
  spin_stop
  if [ "$state" = unknown ]; then
    warn "Could not confirm GH_TOKEN (could not read your Instabox orgs)" "check with: npx --yes instabox@latest secrets ls"
    GH_RESULT="not confirmed"; return
  fi
  if [ "$state" = yes ]; then
    GH_RESULT="OK (GH_TOKEN stored in Instabox)"
    ok "GitHub token stored in Instabox" "as GH_TOKEN"
    yn "Replace it?" || return 0
  fi
  if [ "$state" = named ]; then
    warn "Your Instabox workspace has a GH_TOKEN that is not allowed to reach both github.com and api.github.com"
    yn "Replace it?" || { GH_RESULT="not confirmed"; hint "Kept it. Cloud agents may not be able to push."; return 0; }
  fi
  if setup_github_gh; then return; fi
  ask "GitHub token" "Cloud agents push their branches with it. Instabox stores it;" "agent machines only see a placeholder." \
    "GitHub's token page opens with the permissions filled in. Choose the repos" "you will use, click Generate token, then copy it and paste it below." \
    "Nothing shows as you paste. If no page opens, use this link:"
  printf '    %s\n' "$GH_FORM"
  open_url "$GH_FORM"
  # The token goes from the terminal straight to the Instabox CLI; this script never sees it.
  ibx_signin
  set_gh_token </dev/tty
  spin_start "Confirming GH_TOKEN"
  state=$(gh_secret_state)
  spin_stop
  if [ "$state" = no ]; then
    bad "GH_TOKEN is not visible to your Instabox API key." >&2
    hint "The Instabox CLI may be signed in to a different account or workspace: check with npx instabox@latest whoami, then run $(rerun_cmd) again." >&2
    exit 1
  fi
  if [ "$state" = yes ]; then GH_RESULT="OK (GH_TOKEN stored in Instabox)"; ok "GH_TOKEN is stored"
  else GH_RESULT="not confirmed"; warn "Could not confirm GH_TOKEN (could not read your Instabox orgs)" "check with: npx --yes instabox@latest secrets ls"; fi
}

# Optional: a provider key for open-model workers (profiles glm, deepseek, particle, openrouter).
setup_provider() { # setup_provider NAME LABEL WHERE [WORKERS [EXTRA HINT]]
  local name=$1 label=$2 where=$3 workers=${4:-open-model workers} saved key
  migrate_key "$name" || true
  saved=$(get_saved "$name")
  # A proxy-secret name resolves only on Instabox — everywhere else it is a name, not a value.
  if [ -n "$saved" ] || { [ "${PROVIDER:-}" = instabox ] && is_proxied "$name"; }; then
    if [ -n "$saved" ]; then ok "$label key saved" "$(mask "" "$saved")"; else ok "$label key stored in Instabox" "as $name"; fi
    yn "Replace it?" || return 0
  fi
  drain_tty
  ask "$label key for $workers (optional)" "Get one at $where" ${5:+"$5"}
  ask_line "Paste it (nothing shows as you paste; Enter to skip):"
  read_secret key
  key=$(clean_paste "$key")
  [ -n "$key" ] || { hint "Skipped $label."; return 0; }
  keep_key "$name" "$key"
  ok "Saved the $label key" "$(mask "" "$key")"
  if [ "${PROVIDER:-}" = instabox ] && is_proxied "$name"; then hint "Stored as an Instabox secret: worker machines see a placeholder, not the key."
  elif [ "${PROVIDER:-}" = instabox ]; then hint "Not stored as a secret: workers that need this key are refused until you store it (run $(rerun_cmd) --more again)."
  else hint "Unlike GH_TOKEN, this key is stored on the worker machines that use it."; fi
}

# summary_row LABEL STATUS: a green check for OK and ready, a yellow triangle for anything else.
summary_row() {
  local v=$2
  case $v in
    OK\ \(*\)) [ "$UI" != 1 ] || { v=${v#OK \(}; v=${v%\)}; }; box_row "$C_OK" "$M_OK" "$1" "$v" ;;
    ready*) box_row "$C_OK" "$M_OK" "$1" "$v" ;;
    *) box_row "$C_WARN" "$M_WARN" "$1" "$v" ;;
  esac
}

# choose_provider [NAME [DEFAULT]]: sets PROVIDER to instabox, self-hosted, boat, e2b or a service, asking unless NAME is given. Enter means DEFAULT (instabox).
# Nothing is saved here; a changed provider is written once its own step has what it needs.
choose_provider() {
  local a def=${2:-instabox} d1="" d2="" d3="" d4="" defnum=1
  if is_service "${1:-}"; then PROVIDER=$1; return 0; fi
  if [ -z "${1:-}" ] && is_service "$def"; then PROVIDER=$def; return 0; fi # a connected service stays; --provider switches
  case ${1:-} in
    instabox|self-hosted|boat|e2b) PROVIDER=$1; return 0 ;;
    "") ;;
    *) bad "Unknown provider \"$1\"" "use --provider NAME, one of: $PROVIDER_CHOICES" >&2; exit 1 ;;
  esac
  case $def in self-hosted) d2=" (saved, Enter keeps it)"; defnum=2 ;; boat) d3=" (saved, Enter keeps it)"; defnum=3 ;; e2b) d4=" (saved, Enter keeps it)"; defnum=4 ;; *) d1=" (default)" ;; esac
  drain_tty
  ask "Where should cloud agents run?" "1  Instabox cloud$d1" "2  your own machine over SSH (a Mac or Linux box you control)$d2" "3  boat.dev cloud (a persistent Ubuntu VM)$d3" "4  E2B cloud (a Firecracker microVM)$d4"
  ask_line "Type 1, 2, 3 or 4 (Enter for $defnum):"
  IFS= read -r a </dev/tty || a=""
  case $a in 1) PROVIDER=instabox ;; 2) PROVIDER=self-hosted ;; 3) PROVIDER=boat ;; 4) PROVIDER=e2b ;; *) PROVIDER=$def ;; esac
}

# choose_agents: sets AGENTS without asking when it can: the saved choice, else claude if found, else the agents found on PATH.
# It asks only when none is found, or in setup --more (MORE=1), where Enter keeps the current list (claude when none is saved).
choose_agents() {
  local a c det="" input tries=0 unknown parts list saved def
  for a in claude codex opencode pi omp free-pi; do
    c=$a; [ "$a" != free-pi ] || c=free-pi-cli
    ! command -v "$c" >/dev/null || det="${det:+$det,}$a"
  done
  saved=$(get_saved CLOUDY_CLOUD_AGENTS)
  # Claude is the default agent and needs nothing saved, so finding claude means claude; other agents are saved when they are all that is found.
  AGENTS=${saved:-$det}
  [ -n "$saved" ] || ! agents_has claude || AGENTS=claude
  if [ -z "$AGENTS" ] || [ "${MORE:-0}" = 1 ]; then
    def=${AGENTS:-claude}; AGENTS=""
    while [ "$tries" -lt 3 ]; do
      drain_tty
      ask "Which agents do you run locally?" "Choose from: claude, codex, opencode, pi, omp, free-pi (several, separated by spaces)." "${saved:+Saved: $saved. }Found on this computer: ${det:-none}. Only what these agents need is asked for."
      ask_line "Enter for $def, or type your choice:"
      IFS= read -r input </dev/tty || input=""
      input=${input//,/ }
      [ -n "${input//[[:space:]]/}" ] || input=${def//,/ }
      read -ra parts <<<"$input"
      unknown=""; list=""
      for a in "${parts[@]}"; do
        case $a in
          claude|codex|opencode|pi|omp|free-pi) case ",$list," in *",$a,"*) ;; *) list="${list:+$list,}$a" ;; esac ;;
          *) unknown=$a ;;
        esac
      done
      if [ -n "$unknown" ]; then bad "Unknown agent \"$unknown\"" "choose from claude, codex, opencode, pi, omp, free-pi"; tries=$((tries + 1)); continue; fi
      AGENTS=$list; break
    done
    [ -n "$AGENTS" ] || stop_empty
    if ! agents_has claude && yn "Also run Claude Code workers in the cloud? (needs a Claude token)"; then AGENTS="$AGENTS,claude"; fi
  fi
  # Claude alone is the default when nothing is saved, so an existing Claude user's config stays as it was.
  if [ "$AGENTS" != "$saved" ] && { [ "$AGENTS" != claude ] || [ -n "$saved" ]; }; then
    write_env CLOUDY_CLOUD_AGENTS "$AGENTS" || { bad "Could not write $(cfg)." >&2; exit 1; }
  fi
  ok "Agents: $AGENTS"
  if agents_has claude && ! command -v claude >/dev/null; then
    bad "Claude Code is missing" "Install it: https://code.claude.com, or run $(rerun_cmd) --more and remove claude from your agents"; exit 1
  fi
}

# setup_self_hosted ROOT: the self-hosted questions live in src/self-hosted-setup.mjs.
setup_self_hosted() {
  if node "$1/src/self-hosted-setup.mjs" setup; then STATUS_SH="OK ($(get_saved CLOUDY_CLOUD_SSH_HOST), $(get_saved CLOUDY_CLOUD_SELF_HOSTED_SLOTS) at once)"
  else bad "Self-hosted setup did not finish. Run $(rerun_cmd) again." >&2; exit 1; fi
}

# worker_usable: some credential can start a first worker on this provider (Instabox needs a proxy secret; a self-hosted box or boat sandbox takes a saved value).
worker_usable() {
  local n
  # A boat or e2b worker writes credentials onto the sandbox, so without the consent nothing is usable.
  if [ "$PROVIDER" = boat ] && [ "$(get_saved CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX)" != yes ]; then return 1; fi
  if [ "$PROVIDER" = e2b ] && [ "$(get_saved CLOUDY_CLOUD_E2B_KEYS_AT_PROXY)" != yes ] && [ "$(get_saved CLOUDY_CLOUD_E2B_TOKEN_ON_BOX)" != yes ]; then return 1; fi
  # With claude among the agents, the Claude step above already handled the Claude credential (saved, or declined by you).
  if agents_has claude; then
    for n in CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY; do { [ -n "$(get_saved $n)" ] || { [ "$PROVIDER" = instabox ] && is_proxied $n; }; } && return 0; done
  fi
  for n in CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY OPENAI_API_KEY PARTICLE_API_KEY OPENROUTER_API_KEY; do
    # A proxy-secret name resolves only on Instabox: boat, e2b and self-hosted write real values and
    # have nothing to substitute a bare name with, so only a saved value counts for them.
    [ "$PROVIDER" = instabox ] && is_proxied $n && return 0
    if [ "$PROVIDER" != instabox ] && [ -n "$(get_saved $n)" ]; then return 0; fi
  done
  [ -f "$(codex_auth_file)" ]
}

# incomplete WHAT: records a step that did not finish. Setup then ends with "Setup incomplete" and exit status 1.
incomplete() { INCOMPLETE="${INCOMPLETE:+$INCOMPLETE; }$1"; }
# next_setup_cmd: the rerun command an incomplete setup prints; --more only when a reason needs it (today: the coordinator image).
next_setup_cmd() {
  local c; c=$(rerun_cmd)
  case $INCOMPLETE in *"coordinator image"*) c="$c --more" ;; esac
  case ${PROVIDER:-instabox} in instabox) ;; *) c="$c --provider $PROVIDER" ;; esac
  printf '%s' "$c"
}

# ask_worker_keys: the keys an agent needs (OpenAI for codex; Particle.ai and OpenRouter for the others).
ask_worker_keys() {
  ! agents_has codex || setup_provider OPENAI_API_KEY OpenAI https://platform.openai.com/api-keys "Codex workers" "Or use your ChatGPT login instead: codex login, then: install -m 600 ~/.codex/auth.json ~/.config/cloudy-cloud/codex-auth.json"
  setup_provider PARTICLE_API_KEY Particle.ai https://platform.particle.ai
  setup_provider OPENROUTER_API_KEY OpenRouter https://openrouter.ai/keys
}

# list_hint NAME: setup --provider saves NAME's key and leaves a saved provider list alone. When that list has
# several entries and lacks NAME, say how to add it.
list_hint() {
  local list names cc
  list=$(get_saved CLOUDY_CLOUD_PROVIDERS)
  list=${list//[,[:space:]]/ }
  read -ra names <<<"$list"
  [ "${#names[@]}" -gt 1 ] || return 0
  case " ${names[*]} " in *" $1 "*) return 0 ;; esac
  cc=$(rerun_cmd)
  case $cc in *" setup") cc=${cc% setup} ;; *) cc=./bin/cloudy-cloud ;; esac
  hint "$1 is not in your provider list, which is unchanged. To add it, run:"
  hint "$cc providers add $1"
}

usage() { echo "Usage: cloudycloud setup [--more] [--provider NAME] [--default-profile NAME] [--check-only]" >&2; }

# offer_always_on ROOT: cloud agents in plain `claude`, `codex`, `opencode`, `pi` and `omp` sessions, so nobody has to remember a separate command.
ALWAYS_ON=0
offer_always_on() {
  local a names="" found
  # Every installed agent, or only the ones you chose when claude is not among them. free-pi has its own command only.
  if ! agents_has claude; then
    for a in ${AGENTS//,/ }; do [ "$a" = free-pi ] || names="$names $a"; done
    [ -n "$names" ] || return 0
  fi
  # npm's global folder may not be on PATH yet; the full path of the command is what gets registered.
  local PATH="$PATH:$(npm prefix -g 2>/dev/null)/bin"
  # shellcheck disable=SC2086 # a list of agent names
  found=$(node "$1/src/always-on.mjs" found $names)
  [ -n "$found" ] || return 0
  # shellcheck disable=SC2086
  if ! node "$1/src/always-on.mjs" state $names; then
    [ "$EXPRESS" = 1 ] || ask "Use cloud agents in every session of $found" "You then start them as usual, with no separate command to remember." \
      "This adds one MCP server and permission for its tools to the user settings" "of each. Undo it any time with: cloudycloud off"
    # shellcheck disable=SC2086
    if yn_yes "Turn it on?"; then
      found=$(node "$1/src/always-on.mjs" on $names) || warn "Cloud agents are not on in every agent (see above)" "fix that, then run: cloudycloud on"
      printf '%s\n' "$found" | sed '/: cloud agents/!d;s/^/  /'
    fi
  fi
  a=${AGENTS%%,*}; ! agents_has claude || a=claude
  [ "$a" = free-pi ] || ! node "$1/src/always-on.mjs" state "$a" || ALWAYS_ON=1
}
# offer_express: a first setup with the defaults needs one yes. Anything already chosen or saved keeps the step-by-step flow.
offer_express() { # offer_express PROVIDER_ARG SAVED_PROVIDER ROOT
  local n
  [ "$MORE" = 0 ] && command -v claude >/dev/null || return 0
  case ${1:-instabox},${2:-instabox} in instabox,instabox) ;; *) return 0 ;; esac
  [ -z "${INSTABOX_API_KEY:-}$(get_saved CLOUDY_CLOUD_AGENTS)" ] || return 0
  for n in INSTABOX_API_KEY CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY OPENAI_API_KEY PARTICLE_API_KEY OPENROUTER_API_KEY; do [ -z "$(get_saved $n)" ] || return 0; done
  # Downloads the Instabox CLI while you read, and notes where it is.
  if PREFETCH_FILE=$(mktemp); then
    ibx_env npx --yes --package instabox@latest -- sh -c 'command -v instabox' >"$PREFETCH_FILE" 2>/dev/null </dev/null & PREFETCH_PID=$!
  fi
  local gh="create a token on a page that opens filled in, then paste it here"
  ! gh_signed_in || gh="use your gh sign-in, so cloud agents can reach every repo you can"
  ask "Setup will do this now" \
    "1. Install the cloudycloud command and its skills" \
    "2. Instabox: sign in with your browser and save a key" \
    "3. Claude: sign in with your browser to make a token for cloud agents" \
    "4. GitHub: $gh" \
    "5. Turn on cloud agents in every session (undo: cloudycloud off) of:" "   $(PATH="$PATH:$(npm prefix -g 2>/dev/null)/bin" node "$3/src/always-on.mjs" found)" \
    "Answer n to choose each step yourself."
  if yn_yes "Do all of this now?"; then EXPRESS=1; fi
}
main() {
  local provider_arg="" provider_explicit=0 default_profile_arg="" host acct more=0 check_only=0 saved_provider tools_out root
  while [ $# -gt 0 ]; do
    case $1 in
      --provider) [ $# -ge 2 ] || { usage; exit 2; }; provider_arg=$2; provider_explicit=1; shift 2 ;;
      --default-profile) [ $# -ge 2 ] || { usage; exit 2; }; default_profile_arg=$2; shift 2 ;;
      --more) more=1; shift ;;
      --check-only) check_only=1; shift ;;
      --add-account) add_account; exit $? ;;
      --import-accounts) import_accounts; exit $? ;;
      *) usage; exit 2 ;;
    esac
  done
  provider_arg=${provider_arg:-${CLOUDY_CLOUD_PROVIDER:-}} # an exported name resolves like the flag, so the launcher's setup offer follows the shell's provider
  if [ -n "$provider_arg" ] && ! known_provider "$provider_arg"; then bad "Unknown provider \"$provider_arg\"" "use --provider NAME, one of: $PROVIDER_CHOICES" >&2; exit 2; fi
  if [ -n "$default_profile_arg" ]; then
    if [ "$default_profile_arg" != claude ] && ! [[ $default_profile_arg =~ ^[A-Za-z][A-Za-z0-9_-]{0,31}$ ]]; then bad "Invalid default profile name" "use claude or a profile name from profiles.json" >&2; exit 2; fi
  fi
  MORE=$more
  [ -z "$provider_arg" ] || export CLOUDY_CLOUD_PROVIDER=$provider_arg # --check-only checks the provider you name
  if [ "$check_only" = 1 ] && [ "$provider_explicit" = 1 ]; then export CLOUDY_CLOUD_PROVIDERS=$provider_arg; fi
  root=$(cd "$(dirname "$0")" && pwd)
  # The saved provider is read only after the legacy-name migration (which --check-only skips: it changes nothing).
  [ "$check_only" = 1 ] || { . "$root/bin/migrate-config.sh"; migrate_config; }
  saved_provider=$(get_saved CLOUDY_CLOUD_PROVIDER)
  # microsandbox keeps every credential on this computer in the env file, so setup has nothing to ask or save.
  # --provider beats an exported CLOUDY_CLOUD_PROVIDER, which beats the saved line.
  if [ "$check_only" = 0 ] && [ "${provider_arg:-${CLOUDY_CLOUD_PROVIDER:-$saved_provider}}" = host ]; then
    if [ -n "$default_profile_arg" ]; then
      write_env CLOUDY_CLOUD_DEFAULT_PROFILE "$default_profile_arg" || { bad "Could not update $(cfg)." >&2; exit 1; }
    fi
    ok "Your jobs run on your own hosts" "they have their own commands"
    hint "On the computer that runs the sandboxes: cloudycloud host start"
    hint "Here: cloudycloud host ls, cloudycloud host keys"
    exit 0
  fi
  if [ "$check_only" = 0 ] && [ "${provider_arg:-${CLOUDY_CLOUD_PROVIDER:-$saved_provider}}" = microsandbox ]; then
    if [ -n "$default_profile_arg" ]; then
      write_env CLOUDY_CLOUD_DEFAULT_PROFILE "$default_profile_arg" || { bad "Could not update $(cfg)." >&2; exit 1; }
    fi
    ok "The provider is microsandbox" "setup does not configure it"
    hint "Keys stay on this computer in the env file:"
    hint "$(cfg)"
    hint "How to set it up: $MSB_DOCS"
    hint "Check that setup: $(rerun_cmd) --check-only"
    exit 0
  fi
  if [ "$check_only" = 0 ] && [ ! -t 0 ]; then
    local again; again=$(rerun_cmd); [ "$again" != ./install.sh ] || again="$root/install.sh"
    local how="It asks for each key it needs."
    [ "${provider_arg:-${saved_provider:-instabox}}" != instabox ] || how="It opens your browser to sign in to Instabox (https://instabox.sh, which runs the cloud machines) and to Claude, creates the keys, and uses your GitHub CLI sign-in (gh auth login) for GitHub."
    [ -z "$provider_arg" ] || again="$again --provider $provider_arg"
    local check="$again --check-only"
    [ "$more" != 1 ] || again="$again --more"
    [ -z "$default_profile_arg" ] || again="$again --default-profile $default_profile_arg"
    cat >&2 <<EOT
Setup signs in and saves keys, so a person has to run it in a terminal: $again
Nothing was changed.
Next step: to see what is missing, run: $check
Tell the user: run $again in your own terminal. $how
EOT
    exit 1
  fi
  if [ -n "$default_profile_arg" ] && [ "$check_only" = 0 ]; then
    write_env CLOUDY_CLOUD_DEFAULT_PROFILE "$default_profile_arg" || { bad "Could not update $(cfg)." >&2; exit 1; }
  fi
  trap 'cleanup_capture; ui_cleanup; stty echo 2>/dev/null' EXIT
  trap 'exit 130' INT TERM
  [ "$check_only" = 1 ] || banner
  if [ "$check_only" = 1 ]; then
    AGENTS=$(eff CLOUDY_CLOUD_AGENTS); [ -n "$AGENTS" ] || AGENTS=claude
    tools_out=$(check_prereqs) || PREREQ_FAIL=1
    step 1 Tools
    if [ -n "$tools_out" ]; then printf '%s\n' "$tools_out"; else ok "git, node, npm and curl are installed"; fi
    check_setup; exit $?
  fi
  step 1 Tools
  check_prereqs || exit 1
  ok "git, node, npm and curl are installed"
  offer_express "$provider_arg" "$saved_provider" "$root"

  local branch sha log
  log=$(mktemp)
  if from_npm "$root"; then
    ok "Dependencies came with the npm package"
  else
    spin_start "Installing dependencies"
    (cd "$root" && npm install --silent --no-audit --no-fund) >"$log" 2>&1 || { spin_stop; cat "$log" >&2; rm -f "$log"; bad "npm install failed." >&2; exit 1; }
    spin_stop
    ok "Dependencies installed" "$SPIN_T"
  fi
  rm -f "$log"
  link_command "$root"
  link_skill "$root"

  # Instabox is the default; the question appears only when a non-default choice is saved and neither --provider nor an exported name resolved one. Enter keeps the saved one.
  case $saved_provider in self-hosted|boat|e2b) ;; *) [ -n "$provider_arg" ] || is_service "$saved_provider" || provider_arg=instabox ;; esac
  choose_provider "$provider_arg" "$saved_provider"
  choose_agents
  if agents_has claude; then
    LOCAL_ACCOUNT=$(claude_account)
    [ -z "$LOCAL_ACCOUNT" ] || ok "Your local Claude" "$LOCAL_ACCOUNT"
    warn_shell_env CLAUDE_CODE_OAUTH_TOKEN
  fi
  warn_shell_env INSTABOX_API_KEY
  warn_shell_env BOAT_API_KEY
  warn_shell_env E2B_API_KEY
  if [ "$PROVIDER" = self-hosted ]; then
    step 2 "Your own machine"
    setup_self_hosted "$root"
  elif [ "$PROVIDER" = boat ]; then
    step 2 "Boat key"
    setup_boat
    [ -n "$(get_saved BOAT_API_KEY)" ] || { bad "No Boat key is saved, so setup cannot continue. Run $(rerun_cmd) --provider boat again."; exit 1; }
    setup_boat_consent || true # a no is recorded by the missing line; the check and the summary report it
    # Unlike Instabox (the default), boat must save the provider line or the launcher falls back to instabox.
    [ "$saved_provider" = boat ] || write_env CLOUDY_CLOUD_PROVIDER boat || { bad "Could not write $(cfg)." >&2; exit 1; }
  elif [ "$PROVIDER" = e2b ]; then
    step 2 "E2B key"
    setup_e2b
    [ -n "$(get_saved E2B_API_KEY)" ] || { bad "No E2B key is saved, so setup cannot continue. Run $(rerun_cmd) --provider e2b again."; exit 1; }
    # Unlike Instabox (the default), e2b must save the provider line or the launcher falls back to instabox.
    [ "$saved_provider" = e2b ] || write_env CLOUDY_CLOUD_PROVIDER e2b || { bad "Could not write $(cfg)." >&2; exit 1; }
  elif is_service "$PROVIDER"; then
    step 2 "$PROVIDER"
    setup_service "$PROVIDER" "$root"
  else
    step 2 "Instabox key"
    setup_instabox
    [ -n "$(get_saved INSTABOX_API_KEY)" ] || { bad "No Instabox key is saved, so setup cannot continue. Run $(rerun_cmd) again."; exit 1; }
    IBX_ORG_KEY=$(get_saved INSTABOX_API_KEY); IBX_ORG=$(ibx_org "$IBX_ORG_KEY")
    # save the switch only when setup moved off a provider that was saved (a fresh install leaves the line out)
    [ -z "$saved_provider" ] || [ "$saved_provider" = instabox ] || write_env CLOUDY_CLOUD_PROVIDER instabox
  fi
  if agents_has claude; then
    step 3 "Claude token"; setup_claude
    case $STATUS_CLAUDE in OK*) ;; *) incomplete "no Claude token is saved" ;; esac
  else step 3 "Worker keys"; hint "No Claude token is needed for $AGENTS."; fi
  if [ "$PROVIDER" = self-hosted ]; then step 4 "Optional keys"; elif [ "$PROVIDER" = boat ]; then step 4 "GitHub token"; setup_github_boat; elif [ "$PROVIDER" = e2b ] || is_service "$PROVIDER"; then step 4 "GitHub token"; setup_gh_on_box; else step 4 "GitHub token"; setup_github; fi
  STATUS_GH=${GH_RESULT:-"not confirmed"}
  # A boat or e2b worker cannot push without GH_TOKEN — like Instabox it is required, not optional.
  case $PROVIDER in self-hosted) ;; *) case $STATUS_GH in OK*) ;; *) incomplete "the GitHub token is not confirmed" ;; esac ;; esac
  [ "$PROVIDER" != boat ] || [ "$(get_saved CLOUDY_CLOUD_BOAT_TOKEN_ON_BOX)" = yes ] || incomplete "credentials are not allowed on boat sandboxes"
  [ "$PROVIDER" != e2b ] || [ "$(get_saved CLOUDY_CLOUD_E2B_KEYS_AT_PROXY)" = yes ] || [ "$(get_saved CLOUDY_CLOUD_E2B_TOKEN_ON_BOX)" = yes ] || incomplete "credentials are not allowed on E2B sandboxes"
  if [ "$more" = 1 ]; then
    [ "$PROVIDER" != instabox ] || setup_alerts
    # The OpenAI key is offered when codex is chosen or installed, even if claude was chosen too.
    if ! agents_has codex && command -v codex >/dev/null; then
      setup_provider OPENAI_API_KEY OpenAI https://platform.openai.com/api-keys "Codex workers" "Or use your ChatGPT login instead: codex login, then: install -m 600 ~/.codex/auth.json ~/.config/cloudy-cloud/codex-auth.json"
    fi
    ask_worker_keys
    if [ "$PROVIDER" = instabox ]; then
      store_coordinator_key || true # the coordinator copy of your Instabox key; nested coordinators need it even if you build no image now
      offer_coordinators "$root"
    fi
    case $STATUS_COORD in failed*) incomplete "the coordinator image was not saved" ;; esac
  elif ! worker_usable; then
    # A first worker needs some credential. Ask for the keys the chosen agents use.
    hint "No worker credential is saved yet, so a first worker cannot start."
    ask_worker_keys
  fi
  worker_usable || incomplete "no worker credential (a Claude token or a provider key)"
  # A saved image counts as ready on a plain run too.
  if [ "$STATUS_COORD" = "not set up" ] && [ -n "$(get_saved CLOUDY_CLOUD_COORDINATOR_SNAPSHOT)" ]; then
    STATUS_COORD="ready"
  fi

  branch=$(git -C "$root" rev-parse --abbrev-ref HEAD 2>/dev/null)
  sha=$(git -C "$root" rev-parse --short HEAD 2>/dev/null)
  if [ "$EXPRESS" = 0 ] || [ -n "$INCOMPLETE" ]; then
  box_open Summary
  if [ "$PROVIDER" = self-hosted ]; then
    summary_row "Your machine" "$STATUS_SH"
    ! agents_has claude || summary_row "Claude token" "$STATUS_CLAUDE"
  elif [ "$PROVIDER" = boat ]; then
    summary_row "Boat key" "$STATUS_BOAT"
    summary_row "Values on sandboxes" "$STATUS_BOAT_CONSENT"
    ! agents_has claude || summary_row "Claude token" "$STATUS_CLAUDE"
    summary_row "GitHub token" "$STATUS_GH"
  elif [ "$PROVIDER" = e2b ]; then
    summary_row "E2B key" "$STATUS_E2B"
    ! agents_has claude || summary_row "Claude token" "$STATUS_CLAUDE"
    summary_row "GitHub token" "$STATUS_GH"
  elif is_service "$PROVIDER"; then
    summary_row "$PROVIDER" "OK (connected and tested)"
    ! agents_has claude || summary_row "Claude token" "$STATUS_CLAUDE"
    summary_row "GitHub token" "$STATUS_GH"
  else
    summary_row "Instabox key" "$STATUS_INSTABOX"
    ! agents_has claude || summary_row "Claude token" "$STATUS_CLAUDE"
    summary_row "GitHub token" "$STATUS_GH"
    [ "$more" = 0 ] && [ "$STATUS_COORD" = "not set up" ] || summary_row "Coordinators" "$STATUS_COORD"
  fi
  box_close
  echo
  if from_npm "$root"; then
    hint "To update, run: npm install -g cloudycloud@latest"
  else
    hint "cloudycloud runs from $root"
    hint "It is on branch $branch at $sha."
    hint "To update, run this in that folder: git pull && npm install"
  fi
  local prov=""; [ "$PROVIDER" = instabox ] || prov=" --provider $PROVIDER"
  hint "To change a key later, run: $(rerun_cmd)$prov"
  hint "Restart any open cloudycloud session to use the new keys."
  list_hint "$PROVIDER"
  fi
  if [ -n "$INCOMPLETE" ]; then
    echo
    printf '  %s\n' "Setup incomplete:"
    local IFS=';' r
    for r in $INCOMPLETE; do printf '    - %s\n' "${r# }"; done
    printf '  %s\n' "Next: $(next_setup_cmd)"
    exit 1
  fi
  offer_always_on "$root"
  box_open Next
  box_text "In a repo with a github.com origin, run:"
  host=${AGENTS%%,*}; ! agents_has claude || host=""
  if [ "$ALWAYS_ON" = 1 ]; then box_text "  ${host:-claude}" "$C_B$C_ACC"
  else box_text "  cloudycloud${host:+ $host}" "$C_B$C_ACC"; fi
  box_text "then type:"
  box_text "  use a cloud agent to run hostname, write it to proof.txt," "$C_ACC"
  box_text "  commit and push, and tell me the result" "$C_ACC"
  box_close
  hint "Recommended: block direct pushes to your main branch. In a repo, run: cloudycloud protect"
  echo
  printf '  %s\n' "Setup complete."
  if [ "$PROVIDER" != instabox ]; then
    printf '  %s\n' "Other model keys: $(rerun_cmd) --more --provider $PROVIDER."
  else
    case $STATUS_COORD in ready*|declined) ;; *) coordinators_offered && printf '  %s\n' "Coordinators: $(rerun_cmd) --more." ;; esac
    printf '  %s\n' "Usage alerts and other model keys: $(rerun_cmd) --more."
  fi
}

[ "${BASH_SOURCE[0]}" = "$0" ] && main "$@"
