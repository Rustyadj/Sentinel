#!/usr/bin/env bash
# Install or update the autopilot on the production host from this checkout. Run as root.
# The timer runs an installed copy, so a branch checked out in APP_DIR never changes the controller mid-flight.
set -Eeuo pipefail
here="$(cd "$(dirname "$0")/../.." && pwd)"
install -d -m 755 /usr/local/lib/sentinel-autopilot
install -m 755 "$here/scripts/deploy/autopilot.sh" /usr/local/lib/sentinel-autopilot/autopilot.sh
install -m 644 "$here/deploy/autopilot/sentinel-autopilot.service" /etc/systemd/system/
install -m 644 "$here/deploy/autopilot/sentinel-autopilot.timer" /etc/systemd/system/
[ -e /etc/sentinel-autopilot.env ] || install -m 600 "$here/deploy/autopilot/sentinel-autopilot.env.example" /etc/sentinel-autopilot.env
gh auth status >/dev/null 2>&1 || { echo "root has no gh login; run: gh auth login" >&2; exit 1; }
systemctl daemon-reload
systemctl enable --now sentinel-autopilot.timer
systemctl list-timers sentinel-autopilot.timer --no-pager
