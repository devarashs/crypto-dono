#!/bin/sh
# Updates the running service to the latest main, safely. Run by the GitHub
# Actions deploy job through a restricted SSH key (see deploy/README.md), or by
# hand: sh deploy/update.sh
#
#   1. Back up the database (an update may carry a migration).
#   2. Fast-forward to origin/main; refuse if the server's checkout has diverged.
#   3. Fetch current base images, rebuild and restart, Caddy included.
#   4. Wait for the app to answer its health check.
#   5. If it does not, save the logs in the home folder, return to the previous
#      commit and rebuild that, then fail loudly so the GitHub run shows red.
#
# Migrations only move forward, so a rollback runs the old code against the
# migrated database. Columns added by new migrations are ignored by old code;
# for anything worse, restore the backup taken in step 1 from ~/backups.
set -eu

# This file is replaced by step 2 while it runs, and a shell reading a changed
# script can execute garbage. Run from a private copy instead.
if [ -z "${CRYPTO_DONO_UPDATE_COPY:-}" ]; then
  project_dir="$(cd "$(dirname "$0")/.." && pwd)"
  copy="$(mktemp)"
  cp "$0" "$copy"
  CRYPTO_DONO_UPDATE_COPY="$copy" CRYPTO_DONO_PROJECT_DIR="$project_dir" exec sh "$copy" "$@"
fi
trap 'rm -f "$CRYPTO_DONO_UPDATE_COPY"' EXIT
cd "$CRYPTO_DONO_PROJECT_DIR"

log() { echo "$(date -u +%FT%TZ) $*"; }

# One update at a time, whoever starts it.
exec 9>"$HOME/.crypto-dono-update.lock"
if ! flock -n 9; then
  log "Another update is running; not starting a second one."
  exit 1
fi

previous="$(git rev-parse HEAD)"
git fetch --quiet origin main
target="$(git rev-parse origin/main)"
if [ "$previous" = "$target" ]; then
  log "Already at $(git log -1 --format='%h %s')."
  exit 0
fi

# Caddy is only there with deploy/compose.production.yml.
has_caddy() { docker compose config --services | grep -qx caddy; }

# Which images this version runs, to remove the ones the update replaces.
previous_images="$(docker compose config --images)"

log "Updating $(git rev-parse --short "$previous") -> $(git rev-parse --short "$target")"
sh deploy/backup.sh

if ! git merge --quiet --ff-only "$target"; then
  log "The server checkout has diverged from origin/main; nothing was changed."
  exit 1
fi

# Asks a throwaway Caddy to read the new Caddyfile, before the running one has to.
caddyfile_is_valid() {
  has_caddy || return 0
  docker compose run --rm --no-deps -T caddy \
    caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile && return 0
  log "The new Caddyfile is not valid."
  return 1
}

# The Caddyfile is mounted as a single file, so a running Caddy keeps the old one
# until it restarts. Compares both ways round, so it serves the rollback too.
apply_caddyfile() {
  if has_caddy && ! git diff --quiet "$previous" "$target" -- deploy/Caddyfile; then
    docker compose restart caddy
  fi
}

# Caddy's admin API answers only inside its container, once its config has loaded.
caddy_is_running() {
  ! has_caddy || docker compose exec -T caddy wget -q -O /dev/null http://127.0.0.1:2019/config/ >/dev/null 2>&1
}

# Removes image tags that only the previous version ran, or every Caddy update
# would leave one behind. Docker refuses to remove an image that any container
# uses, including another project's, and that is fine. The images built here keep
# their tags; what they were built on is in Docker's build cache, which limits
# itself.
remove_replaced_images() {
  current_images="$(docker compose config --images)"
  printf '%s\n' "$previous_images" | grep -Fxv -e "$current_images" | while read -r image; do
    docker image rm "$image" >/dev/null 2>&1 || true
  done
}

# Polls the app inside its container until /healthz answers, for up to ~90 s.
wait_until_healthy() {
  attempt=0
  while [ "$attempt" -lt 45 ]; do
    if docker compose exec -T crypto-dono node -e \
      "fetch('http://127.0.0.1:3000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" \
      >/dev/null 2>&1 && caddy_is_running; then
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 2
  done
  return 1
}

# Docker reuses the images it already has unless told to look for newer ones.
# The rollback below does not look: it should work even if the registry is down.
if docker compose pull --ignore-buildable && docker compose build --pull && caddyfile_is_valid &&
  docker compose up -d --remove-orphans && apply_caddyfile && wait_until_healthy; then
  # Old images pile up with every build; the disk is small.
  docker image prune -f >/dev/null
  remove_replaced_images
  log "Deployed $(git log -1 --format='%h %s')."
  exit 0
fi

# Saved here rather than printed: this output becomes the GitHub run's log.
failure_log="crypto-dono-failed-deploy-$(date -u +%Y-%m-%dT%H%M%SZ).log"
(umask 077 && docker compose logs --tail 200 --no-color >"$HOME/$failure_log" 2>&1) || true
log "The new version did not become healthy. The logs are on the server: ~/$failure_log"
log "Rolling back to $(git rev-parse --short "$previous")."
git reset --quiet --hard "$previous"
if docker compose up -d --build --remove-orphans && apply_caddyfile && wait_until_healthy; then
  log "Rolled back; the previous version is running again."
else
  log "Rollback did not come up healthy either. Investigate on the server: docker compose logs"
fi
exit 1
