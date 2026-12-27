#!/bin/sh
# Turns a fresh Ubuntu or Debian server into a host for sandboxes. Runs as root, over SSH, from standard input. Safe to run again.
# Arguments: SLOTS PACKAGE. Prints "step NAME" after each step, "error MESSAGE" on failure, and "code JSON" at the end.
set -eu
SLOTS=$1 PACKAGE=$2
NODE_VERSION=v24.24.0
NODE_SHA=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
MSB_VERSION=v0.8.7 # the version Cloudy Cloud is tested with
USER_NAME=cloudycloud
HOME_DIR=/home/$USER_NAME
export DEBIAN_FRONTEND=noninteractive
LOG=$(mktemp -d)
trap 'rm -rf "$LOG"' EXIT
chmod 755 "$LOG"
fail() { echo "error $1"; exit 1; }
end_of() { tail -c 300 "$LOG/$1" 2>/dev/null | tr '\n' ' '; }
as_user() { runuser -u "$USER_NAME" -- env -i HOME="$HOME_DIR" PATH="/opt/cloudycloud/bin:$HOME_DIR/.local/bin:/usr/bin:/bin" "$@"; }

[ "$(id -u)" = 0 ] || fail "the setup needs root"
[ "$(uname -m)" = x86_64 ] || fail "this server is $(uname -m), and only x86_64 is supported"
command -v apt-get >/dev/null || fail "this server does not run Ubuntu or Debian"
modprobe kvm_intel 2>/dev/null || modprobe kvm_amd 2>/dev/null || true
[ -c /dev/kvm ] || fail "this server has no /dev/kvm, so it cannot run isolated sandboxes"
echo "step check"

# A fresh server may still be running its own first update. Every command that could read standard input gets /dev/null, because
# standard input is this script.
apt() { apt-get -o DPkg::Lock::Timeout=600 -yq "$@" </dev/null >"$LOG/apt" 2>&1 || fail "apt-get failed: $(end_of apt)"; }
missing=
for c in curl:curl tar:tar sha256sum:coreutils ufw:ufw; do command -v "${c%%:*}" >/dev/null || missing="$missing ${c#*:}"; done
[ -z "$missing" ] || { apt update; apt install $missing ca-certificates; }
getent group kvm >/dev/null || groupadd --system kvm
id "$USER_NAME" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$USER_NAME"
usermod -aG kvm "$USER_NAME"
chgrp kvm /dev/kvm
chmod 660 /dev/kvm
echo 'KERNEL=="kvm", GROUP="kvm", MODE="0660"' >/etc/udev/rules.d/60-cloudycloud-kvm.rules
echo "step system"

if [ "$(/opt/cloudycloud/bin/node --version 2>/dev/null)" != "$NODE_VERSION" ]; then
  curl -fsSL --retry 5 -o "$LOG/node.tgz" "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.gz" || fail "Node.js could not be downloaded"
  echo "$NODE_SHA  $LOG/node.tgz" | sha256sum -c - >/dev/null 2>&1 || fail "the Node.js download is damaged"
  mkdir -p /opt/cloudycloud
  tar -xzf "$LOG/node.tgz" -C /opt/cloudycloud --strip-components=1 --no-same-owner
fi
PATH="/opt/cloudycloud/bin:$PATH" npm install -g --prefix /opt/cloudycloud --no-audit --no-fund --loglevel=error "$PACKAGE" </dev/null >"$LOG/npm" 2>&1 || fail "cloudycloud could not be installed: $(end_of npm)"
if [ "$(as_user msb --version 2>/dev/null)" != "msb ${MSB_VERSION#v}" ]; then
  curl -fsSL --retry 5 -o "$LOG/msb.sh" https://install.microsandbox.dev || fail "microsandbox could not be downloaded"
  chmod 644 "$LOG/msb.sh"
  (cd "$HOME_DIR" && as_user env MSB_INSTALL_VERSION="$MSB_VERSION" sh "$LOG/msb.sh") </dev/null >"$LOG/msb" 2>&1 || fail "microsandbox could not be installed: $(end_of msb)"
fi
echo "step programs"

# The host service listens on 127.0.0.1 only. The firewall covers anything else on this server. SSH is allowed first.
for port in $(sshd -T 2>/dev/null | awk '$1 == "port" { print $2 }') 22; do ufw allow "$port/tcp" >/dev/null; done
ufw --force enable >/dev/null || fail "the firewall could not be turned on"
echo "step firewall"

cd "$HOME_DIR"
as_user cloudycloud host start --slots "$SLOTS" </dev/null >"$LOG/start" 2>&1 || fail "the test sandbox did not run: $(end_of start)"
echo "step sandbox"

cat >/etc/systemd/system/cloudycloud-host.service <<UNIT
[Unit]
Description=Cloudy Cloud host
After=network-online.target
Wants=network-online.target
[Service]
User=$USER_NAME
Environment=HOME=$HOME_DIR
Environment=PATH=/opt/cloudycloud/bin:$HOME_DIR/.local/bin:/usr/bin:/bin
WorkingDirectory=$HOME_DIR
ExecStart=/opt/cloudycloud/bin/cloudycloud host serve
Restart=always
RestartSec=2
# The sandboxes are children of this service. They must keep running when only the service restarts.
KillMode=process
LimitNOFILE=65536
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable cloudycloud-host >/dev/null 2>&1
systemctl restart cloudycloud-host || fail "the host service did not start"
n=0
until code=$(as_user cloudycloud host code --json </dev/null 2>/dev/null); do
  n=$((n + 1))
  [ "$n" -lt 40 ] || fail "the host service did not answer"
  sleep 1
done
echo "step service"
echo "code $code"
