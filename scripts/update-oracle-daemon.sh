#!/bin/bash
# =================================================================
# 🚀 Multibagger Live — 1-Click Oracle Server Code Updater
# Pulls latest code from main, updates dependencies, and reloads PM2.
# =================================================================

set -e

echo "================================================================"
echo "🔄 Updating Multibagger Live Daemon on Oracle Server..."
echo "================================================================"

# Absolute path of this script, taken before the cd below (needed to restart it after a pull)
SCRIPT_PATH="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"

# Navigate to project directory
cd "$(dirname "$0")/.."

# 1. Pull latest code from GitHub
echo "Pulling latest code from origin main..."
PREV_COMMIT=$(git rev-parse HEAD 2>/dev/null || echo "initial")
git pull origin main
NEW_COMMIT=$(git rev-parse HEAD 2>/dev/null || echo "updated")

# 1a. If the pull changed THIS script, run the new version instead. bash keeps executing the copy it opened before the pull,
# so without this a changed schedule or job only took effect on a second run (2026-12-01: the old cron line ran again).
# UPDATER_RESTARTED stops a loop: the restarted run pulls nothing new and carries on.
if [ -z "${UPDATER_RESTARTED:-}" ] && [ "$PREV_COMMIT" != "$NEW_COMMIT" ] && \
   git diff --name-only "$PREV_COMMIT" "$NEW_COMMIT" 2>/dev/null | grep -qx 'scripts/update-oracle-daemon.sh'; then
  echo "This update script changed in the pull; restarting with the new version..."
  exec env UPDATER_RESTARTED=1 UPDATER_PREV_COMMIT="$PREV_COMMIT" bash "$SCRIPT_PATH" "$@"
fi
# the restarted run still needs the original starting commit, or a package.json change in the same pull would be missed
if [ -n "${UPDATER_PREV_COMMIT:-}" ]; then PREV_COMMIT="$UPDATER_PREV_COMMIT"; fi

# 1b. Ensure system dependencies (ffmpeg) are installed automatically
if ! command -v ffmpeg &> /dev/null; then
  echo "Installing ffmpeg for audio processing..."
  sudo apt-get update -y && sudo apt-get install -y ffmpeg
fi

# 1c. Ensure GEMINI_API_KEY is set in .env.local
if [ -f .env.local ]; then
  if ! grep -q "GEMINI_API_KEY" .env.local; then
    echo "GEMINI_API_KEY is missing from .env.local."
    read -sp "Enter GEMINI_API_KEY: " INPUT_GEMINI_KEY
    echo ""
    echo "GEMINI_API_KEY=${INPUT_GEMINI_KEY}" >> .env.local
    echo "Added GEMINI_API_KEY to .env.local successfully!"
  fi
fi

if [ "$PREV_COMMIT" != "$NEW_COMMIT" ] && git diff --name-only "$PREV_COMMIT" "$NEW_COMMIT" | grep -qE '^package(-lock)?\.json$'; then
  echo "Dependencies changed in package.json. Installing updated production packages..."
  npm install --omit=dev --no-audit --no-fund --prefer-offline
else
  echo "No package.json changes detected. Skipping npm install (fast & zero RAM overhead)."
fi

# 3. Restart PM2 daemon with updated schedule
# PM2 evaluates the cron in the SERVER's timezone. The Oracle box runs in UTC, where "8-23" is 13:30-05:30 IST and the whole
# morning market session (05:30-13:30 IST) was never scanned. The window must be 08:00-23:55 IST whatever the server clock is.
SERVER_TZ=$(date +%Z)
case "$SERVER_TZ" in
  UTC|GMT) SCAN_CRON="*/5 2-18 * * *" ;;   # 02:00-18:55 UTC = 07:30-00:25 IST
  IST)     SCAN_CRON="*/5 8-23 * * *" ;;
  *) echo "❌ Server timezone is '$SERVER_TZ'; set SCAN_CRON for it in this script (window: 08:00-23:55 IST). Aborting."; exit 1 ;;
esac
echo "Restarting PM2 daemon (server timezone $SERVER_TZ, cron '$SCAN_CRON' = about 08:00-23:55 IST)..."
pm2 delete multibagger-scanner || true
pm2 start backend/scripts/scan-announcements-action.js \
  --name "multibagger-scanner" \
  --node-args="--max-old-space-size=512" \
  --cron "$SCAN_CRON" \
  --no-autorestart

# 3b. Guidance history job (2-year guidance trajectory + management delivery; new shares are onboarded automatically).
# Runs every 30 min ONLY in 00:00-07:30 IST so it never competes with the scanner's daytime AI quota; each run is bounded
# (25 min, 12 AI documents = about 150 a night, stops at the first rate-limit) and resumes from guidance_history_documents.
# The cap keeps Gemini's daily free quota (resets ~13:30 IST) for the morning scanner. Never sends Telegram.
case "$SERVER_TZ" in
  # PM2's cron parser rejects a step mixed with a comma list ("*/30 19-23,0-1"): write every value out
  UTC|GMT) HISTORY_CRON="0,30 19,20,21,22,23,0,1 * * *" ;;   # 19:00-01:30 UTC = 00:30-07:00 IST
  IST)     HISTORY_CRON="0,30 0,1,2,3,4,5,6 * * *" ;;
esac
pm2 delete guidance-history || true
# guidance-history-job.js, not guidance-history-backfill.js: under PM2 the latter's "executed directly" check never fires
pm2 start backend/scripts/guidance-history-job.js \
  --name "guidance-history" \
  --node-args="--max-old-space-size=512" \
  --cron "$HISTORY_CRON" \
  --no-autorestart \
  -- --apply --night --minutes=25 --max-llm-docs=12

# 4. Save PM2 state
pm2 save

echo "================================================================"
echo "✅ Multibagger Live Daemon successfully updated!"
echo "   Monitor logs with: pm2 logs multibagger-scanner"
echo "================================================================"
