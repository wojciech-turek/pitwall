#!/usr/bin/env bash
# Prepares a fresh Ubuntu server for Pitwall Remote. Run once, as root, on the server:
#   bash setup.sh remote.example.com
# It installs Node and Caddy (HTTPS, with a certificate Caddy gets and renews itself), opens only ports 22, 80 and
# 443, turns on automatic security updates, turns off SSH password login, and adds a service that runs the server
# as its own user. Then copy the built server over (deploy.sh) and it starts.
set -euo pipefail
DOMAIN="${1:?usage: setup.sh <domain name of the website>}"
export DEBIAN_FRONTEND=noninteractive

apt-get update -qq
apt-get install -y -qq nodejs caddy ufw unattended-upgrades rsync >/dev/null

# Automatic security updates.
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF

# A small machine: swap keeps a burst from killing the service.
if ! swapon --show | grep -q .; then
  fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# SSH by key only.
cat > /etc/ssh/sshd_config.d/10-pitwall-remote.conf <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
CONF
sshd -t && systemctl reload ssh

ufw allow 22/tcp >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null

id pitwall-remote >/dev/null 2>&1 || useradd --system --home /var/lib/pitwall-remote --shell /usr/sbin/nologin pitwall-remote
install -d -o root -g root -m 755 /opt/pitwall-remote
install -d -o pitwall-remote -g pitwall-remote -m 700 /var/lib/pitwall-remote

cat > /etc/systemd/system/pitwall-remote.service <<UNIT
[Unit]
Description=Pitwall Remote
After=network-online.target
Wants=network-online.target

[Service]
User=pitwall-remote
Group=pitwall-remote
WorkingDirectory=/opt/pitwall-remote
Environment=NODE_ENV=production
Environment=PITWALL_REMOTE_ORIGIN=https://${DOMAIN}
Environment=PITWALL_REMOTE_DATA=/var/lib/pitwall-remote
Environment=PITWALL_REMOTE_PORT=8787
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning /opt/pitwall-remote/server.js
Restart=always
RestartSec=2
# The service can write only its own data folder.
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictSUIDSGID=true
ReadWritePaths=/var/lib/pitwall-remote
MemoryMax=400M

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/caddy/Caddyfile <<CADDY
${DOMAIN} {
	encode zstd gzip
	reverse_proxy 127.0.0.1:8787
}
CADDY

systemctl daemon-reload
systemctl enable pitwall-remote >/dev/null 2>&1
systemctl restart caddy
echo "Ready. Now run deploy.sh from your computer."
