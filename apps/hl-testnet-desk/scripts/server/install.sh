#!/usr/bin/env bash
# HL Desk — server installer / updater (Ubuntu, Debian, Oracle Linux · x86_64 or arm64)
#
#   curl -fsSL https://raw.githubusercontent.com/GeniusKimJ/visualize/ccr-c06e0c5a-hdsur5/apps/hl-testnet-desk/scripts/server/install.sh | sudo bash
#
# Re-run the same command to update: code is replaced, .env and data/ are kept.
# - installs Node.js into /opt/node (official build, matching CPU)
# - installs the app into /opt/hl-desk, runs it as user "hldesk" via systemd (auto-restart, starts on boot)
# - dashboard is bound to the Tailscale IP if Tailscale is up (never to the public IP)
set -euo pipefail

REPO="${HL_REPO:-GeniusKimJ/visualize}"
BRANCH="${HL_BRANCH:-ccr-c06e0c5a-hdsur5}"
NODE_VERSION="${NODE_VERSION:-v22.23.5}"
APP_DIR="${HL_APP_DIR:-/opt/hl-desk}"
NODE_DIR="${HL_NODE_DIR:-/opt/node}"
APP_USER="${HL_USER:-hldesk}"
NO_SYSTEMD="${HL_NO_SYSTEMD:-0}"   # 1 = skip user/systemd steps (for testing)

say() { printf '\033[1;33m[hl-desk]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[hl-desk] %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root:  curl … | sudo bash"

case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) die "unsupported CPU $(uname -m)" ;;
esac

# ---------------------------------------------------------------- packages
if ! command -v curl >/dev/null || ! command -v tar >/dev/null || ! command -v xz >/dev/null; then
  say "installing curl / tar / xz"
  if command -v apt-get >/dev/null; then apt-get update -qq && apt-get install -y -qq curl tar xz-utils ca-certificates
  elif command -v dnf >/dev/null; then dnf install -y -q curl tar xz ca-certificates
  elif command -v yum >/dev/null; then yum install -y -q curl tar xz ca-certificates
  else die "no apt/dnf/yum — install curl, tar and xz manually"; fi
fi

# ---------------------------------------------------------------- node
if [ ! -x "$NODE_DIR/bin/node" ] || [ "$("$NODE_DIR/bin/node" -v)" != "$NODE_VERSION" ]; then
  say "installing Node.js $NODE_VERSION ($ARCH) → $NODE_DIR"
  tmp="$(mktemp -d)"
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-$ARCH.tar.xz" -o "$tmp/node.tar.xz"
  rm -rf "$NODE_DIR" && mkdir -p "$NODE_DIR"
  tar -xJf "$tmp/node.tar.xz" -C "$NODE_DIR" --strip-components=1
  rm -rf "$tmp"
fi
export PATH="$NODE_DIR/bin:$PATH"
say "node $(node -v), npm $(npm -v)"

# ---------------------------------------------------------------- app code
say "downloading $REPO@$BRANCH"
tmp="$(mktemp -d)"
curl -fsSL "https://codeload.github.com/$REPO/tar.gz/refs/heads/$BRANCH" -o "$tmp/src.tgz"
tar -xzf "$tmp/src.tgz" -C "$tmp"
src="$(find "$tmp" -maxdepth 3 -type d -path '*/apps/hl-testnet-desk' | head -1)"
[ -n "$src" ] || die "apps/hl-testnet-desk not found in the archive"

mkdir -p "$APP_DIR"
if [ "$NO_SYSTEMD" != "1" ] && systemctl is-active --quiet hl-desk 2>/dev/null; then
  say "stopping running service for update"; systemctl stop hl-desk
fi
# replace code, keep .env and data/
for p in src public scripts test package.json package-lock.json README.md .env.example .gitignore; do rm -rf "${APP_DIR:?}/$p"; done
for p in src public scripts test package.json package-lock.json README.md .env.example .gitignore; do [ -e "$src/$p" ] && cp -a "$src/$p" "$APP_DIR/"; done
rm -rf "$tmp"

say "installing dependencies"
(cd "$APP_DIR" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)

# ---------------------------------------------------------------- .env
TS_IP=""
if command -v tailscale >/dev/null; then TS_IP="$(tailscale ip -4 2>/dev/null | head -1 || true)"; fi
if [ ! -f "$APP_DIR/.env" ]; then
  say "creating $APP_DIR/.env (paper mode)"
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  if [ -n "$TS_IP" ]; then
    sed -i "s/^HOST=.*/HOST=$TS_IP/; s/^REMOTE_ACCESS=.*/REMOTE_ACCESS=1/" "$APP_DIR/.env"
  else
    say "Tailscale not running — dashboard stays on 127.0.0.1 (use an SSH tunnel, or install Tailscale and re-run)"
  fi
  echo "OPEN_BROWSER=0" >> "$APP_DIR/.env"
elif [ -n "$TS_IP" ] && grep -q '^HOST=127.0.0.1' "$APP_DIR/.env"; then
  say "Tailscale is up ($TS_IP) but .env HOST is 127.0.0.1 — edit HOST / REMOTE_ACCESS in $APP_DIR/.env if you want phone access"
fi

if [ "$NO_SYSTEMD" = "1" ]; then say "HL_NO_SYSTEMD=1 → skipping user and service setup"; exit 0; fi

# ---------------------------------------------------------------- user + service
id "$APP_USER" >/dev/null 2>&1 || { say "creating user $APP_USER"; useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"; }
chown -R "$APP_USER:$APP_USER" "$APP_DIR"
chmod 600 "$APP_DIR/.env"

cat > /etc/systemd/system/hl-desk.service <<UNIT
[Unit]
Description=HL Desk (Hyperliquid paper / testnet trading desk)
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=simple
User=$APP_USER
WorkingDirectory=$APP_DIR
ExecStart=$NODE_DIR/bin/node src/main.js
Restart=always
RestartSec=10
KillSignal=SIGTERM
TimeoutStopSec=20
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$APP_DIR

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now hl-desk >/dev/null
systemctl restart hl-desk
sleep 6

PORT="$(grep -E '^PORT=' "$APP_DIR/.env" | tail -1 | cut -d= -f2)"; PORT="${PORT:-8787}"
TOKEN="$(grep -E '^DASHBOARD_TOKEN=' "$APP_DIR/.env" | tail -1 | cut -d= -f2 || true)"
echo
if systemctl is-active --quiet hl-desk; then say "✅ hl-desk is running (auto-restart, starts on boot)"; else say "❌ service is not running — see: journalctl -u hl-desk -n 50"; fi
echo "   logs      : journalctl -u hl-desk -f"
echo "   restart   : sudo systemctl restart hl-desk"
echo "   settings  : sudo nano $APP_DIR/.env   (then restart)"
echo "   update    : re-run this installer"
if [ -n "$TS_IP" ] && grep -q '^REMOTE_ACCESS=1' "$APP_DIR/.env"; then
  echo "   dashboard : http://$TS_IP:$PORT/${TOKEN:+?token=$TOKEN}"
  echo "               (open once on your phone/PC with Tailscale on; keep the token secret)"
else
  echo "   dashboard : ssh -L $PORT:127.0.0.1:$PORT <user>@<server>   then open http://127.0.0.1:$PORT"
fi
