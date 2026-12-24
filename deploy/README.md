# Deploying to a small VPS

Written for AWS Lightsail (Ubuntu 24.04, the 1 GB plan); the 512 MB plan also
works thanks to the swap file. Any Ubuntu or Debian server with Docker works the
same way.

The result: Caddy on ports 80 and 443 with an automatic HTTPS certificate, the
app and (optionally) Piper behind it on a private Docker network, a swap file as
headroom for image builds, and a nightly database backup.

- Setting up a new server: start at [step 1](#1-before-you-start).
- Already have one, and it is a while ago:
  [Coming back to an older installation](#coming-back-to-an-older-installation).

The commands assume the user `ubuntu` and the folder `/home/ubuntu/crypto-dono`. With
another user, change both where they appear. Automatic deploys always sign in as
`ubuntu`.

## 1. Before you start

- **Static IP.** In Lightsail: Networking → Create static IP → attach it to the
  instance. Without it the public IP changes when the instance stops.
- **Firewall.** Instance → Networking → IPv4 firewall: allow **SSH (22)**,
  **HTTP (80)** and **HTTPS (443)**. Nothing else; port 3000 stays closed.
- **DNS.** An **A record** for your subdomain (e.g. `dono.example.com`)
  pointing at the static IP. On Cloudflare, set it to **DNS only** (grey cloud)
  until Caddy has its certificate. To turn the proxy on afterwards, first follow
  [Cloudflare's proxy in front](#cloudflares-proxy-in-front-optional).
- **Lightsail snapshots.** Instance → Snapshots → enable automatic snapshots.
  The nightly backup below lives on the same disk; snapshots protect against
  losing the whole instance.
- **A spending alert.** AWS has no hard spending cap, and traffic beyond the
  plan's monthly allowance is billed per GB. In the AWS console: Billing and
  Cost Management → Budgets → Create budget → "Zero spend budget" or a monthly
  cost budget (e.g. $10), with your email. Promotional credits can hide spend,
  so prefer a budget on **unblended cost before credits** if the console offers
  it. Lightsail's own console also shows data transfer used this month.

## 2. Prepare the server

SSH in (`ssh -i <key.pem> ubuntu@<static-ip>`), then:

```bash
# Swap: headroom for image builds and Piper; essential on the 512 MB plan.
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-swappiness.conf && sudo sysctl --system

# Docker Engine and Compose from Docker's own apt repository.
# On Debian, write debian instead of ubuntu in the two download.docker.com addresses.
sudo apt-get update && sudo apt-get install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list
sudo apt-get update && sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker ubuntu   # then log out and back in

# Security updates install themselves.
sudo apt-get install -y unattended-upgrades
```

## 3. Get the code onto the server

Copy the repository's address from the green **Code** button on GitHub. Cloning, not
copying the files, is what lets `deploy/update.sh` update it later:

```bash
cd ~
git clone <repository address> crypto-dono
cd ~/crypto-dono
cp .env.example .env
chmod 600 .env
nano .env
```

Fill in the four required settings and `ADMIN_PASSWORD`
([main README](../README.md#quick-start)). `openssl rand -hex 24` makes an overlay
token. Then set these, with your own address. `PUBLIC_BASE_URL` and `TTS_URL` are
already in the file, so change them there; add the others at the end:

```
PUBLIC_BASE_URL=https://dono.example.com
DOMAIN=dono.example.com
COMPOSE_FILE=docker-compose.yml:deploy/compose.production.yml
COMPOSE_PATH_SEPARATOR=:
COMPOSE_PROFILES=tts
TTS_URL=http://piper:5000
```

Leave `PORT` empty: Caddy expects the app on 3000. Drop `COMPOSE_PROFILES` and
`TTS_URL` if you do not want text-to-speech.

## 4. Start it

```bash
docker compose up -d --build
docker compose logs -f
```

The first build takes a few minutes on a small instance, and Piper downloads its
voice on first start. Then open `https://dono.example.com`: Caddy fetches the
certificate on the first request.

## 5. Nightly backup

```bash
mkdir -p ~/backups
crontab -e
```

Add:

```
15 4 * * * cd /home/ubuntu/crypto-dono && sh deploy/backup.sh >> /home/ubuntu/backups/backup.log 2>&1
```

Run `sh deploy/backup.sh` once by hand to check it. Backups older than 14 days
are deleted. `BACKUP_DIR` and `BACKUP_KEEP_DAYS` in front of the command change the
folder and the number of days.

This saves the database only. Keep a copy of `.env` and the `custom` folder somewhere
else too.

### Restoring a backup

This replaces the current database. Put the backup's file name in the first line:

```bash
backup=crypto-dono-2026-01-31T041500Z.sqlite
cd ~/crypto-dono
docker compose stop crypto-dono
docker compose run --rm --no-deps -T -u root -v "$HOME/backups:/backups:ro" crypto-dono sh -c "
  cp /backups/$backup data/restored.sqlite &&
  rm -f data/crypto-dono.sqlite-wal data/crypto-dono.sqlite-shm &&
  mv data/restored.sqlite data/crypto-dono.sqlite &&
  chown node:node data/crypto-dono.sqlite"
docker compose up -d
```

On a new server, do steps 1 to 4 first, with your old `.env`. Afterwards sign in to
`/admin` again and, if you use Twitch, click **Disconnect** and then **Connect
Twitch**: the key its messages are signed with is new.

## 6. Point everything at the new address

- **NOWPayments** takes the webhook address from each invoice, which comes from
  `PUBLIC_BASE_URL`, so nothing changes in their dashboard.
- **OBS**: Browser Source URL `https://dono.example.com/overlay/<OVERLAY_TOKEN>`.
- Send a test alert from `https://dono.example.com/overlay/<OVERLAY_TOKEN>/test`.

## Cloudflare's proxy in front (optional)

With the orange cloud on, visitors reach Caddy through Cloudflare. Caddy then has
to be told to take the visitor's address from Cloudflare, or everyone behind the
same Cloudflare server shares one rate limit. In `deploy/Caddyfile`, add this to
the block at the top, next to `log`, with every range from
<https://www.cloudflare.com/ips/>:

```
	servers {
		trusted_proxies static 173.245.48.0/20 103.21.244.0/22 # ...and the rest
		trusted_proxies_strict
	}
```

and this inside `reverse_proxy`, so the app receives that one address:

```
		header_up X-Forwarded-For {client_ip}
```

Leave `TRUST_PROXY` empty: the app still only talks to Caddy.

Commit the change to the repository and deploy it, rather than editing the file on
the server: a deploy that rolls back runs `git reset --hard`, which erases edits
made there. Then restart Caddy, which reads the file only when it starts:

```bash
docker compose restart caddy
```

## Automatic deploys from GitHub (optional)

Every push to `main` that passes CI can deploy itself. The `deploy` job in
`.github/workflows/ci.yml` SSHes in and runs `deploy/update.sh`, which backs up
the database, fast-forwards, rebuilds on current base images, waits for the
health check, and rolls back to the previous commit if the new version does not
come up. A failed deploy or rollback shows as a red run on GitHub.

Dependabot (`.github/dependabot.yml`) opens weekly pull requests for npm
packages, base images and workflow actions. Merging one deploys it.

### Turning them on again

If they were set up before and are switched off now:

1. On the server, bring the installation up to date by hand and check that it works
   ([Coming back to an older installation](#coming-back-to-an-older-installation)).
2. In the GitHub repository, Settings → Secrets and variables → Actions, check that
   the secrets `DEPLOY_SSH_KEY`, `DEPLOY_HOST` and `DEPLOY_KNOWN_HOSTS` exist. GitHub
   does not show their values. If the server is new or its address changed, or you are
   not sure, do the one-time setup below again.
3. Under **Variables**, set `DEPLOY_ENABLED` to `true`.

The next push to `main` deploys. If its `deploy` job fails, the server goes back to
the version it had.

To switch them off, delete `DEPLOY_ENABLED` or set it to `false`. Also delete the
variable `DEPLOY_HOST` if there is one: earlier versions used it, and it switches
deploys on by itself.

### One-time setup

1. On your machine, create a key for GitHub to use (no passphrase):
   `ssh-keygen -t ed25519 -N "" -C crypto-dono-github-deploy -f deploy_key`
2. On the server, allow that key to run the update script **and nothing else**
   by adding one line to `~/.ssh/authorized_keys`:
   ```
   restrict,command="sh /home/ubuntu/crypto-dono/deploy/update.sh" <contents of deploy_key.pub>
   ```
   `restrict` forbids a shell, port forwarding and the rest; whatever command
   the client asks for, the server runs the update script.
3. In the GitHub repository, Settings → Secrets and variables → Actions:
   - secret `DEPLOY_SSH_KEY`: the contents of `deploy_key` (the private half);
   - secret `DEPLOY_KNOWN_HOSTS`: the output of
     `ssh-keyscan -t ed25519 <server-ip>`. Compare its fingerprint
     (`ssh-keygen -lf`) with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`
     on the server before trusting it;
   - secret `DEPLOY_HOST`: the server's IP or hostname. As secrets, both are
     masked in the run's log, which is public in a public repository;
   - variable `DEPLOY_ENABLED`: `true`. Set this last: the job stays off until
     it exists.
4. Delete `deploy_key` from your machine.

## Updating

```bash
cd ~/crypto-dono
sh deploy/update.sh
```

This is what automatic deploys run. It backs up the database, gets the new version,
rebuilds, and waits for the service to answer. If it does not, the script goes back to
the version before. It does nothing when there is no new version; to start a stopped
service, use `docker compose up -d`.

The database is brought up to date when the new version starts. That only goes
forward, but an older version still works with a newer database.

## Coming back to an older installation

For an installation from before December 2026, or one that has been switched off for
a while. That update changed how donations are counted and added database migrations
12 to 16, so take these steps in order.

**1. Back up.** Do this first, whether or not the service is running. The second line
matters after `docker compose down`: the older backup script, which the update in step
3 runs too, needs the containers to exist. It does not start them.

```bash
cd ~/crypto-dono
docker compose up --no-start --no-recreate
sh deploy/backup.sh
cp .env ~/backups/env-before-update
ls -lh ~/backups
```

Check that the newest file is there and not empty, and copy it off the server. Take a
Lightsail snapshot as well if you can.

**2. See which donations will leave the leaderboard.** The service now counts what
arrived, and older versions did not record that unless the payment was fully finished.
Donations that alerted but never reached `finished` therefore leave the leaderboard and
the on-stream lists. This shows how many, and changes nothing:

```bash
git fetch origin
git show origin/main:deploy/preview-credited-amounts.sql > ~/preview-credited-amounts.sql
docker compose run --rm --no-deps -T crypto-dono node -e "
  const { DatabaseSync } = require('node:sqlite');
  const database = new DatabaseSync('data/crypto-dono.sqlite', { readOnly: true });
  console.table(database.prepare(require('fs').readFileSync(0, 'utf8')).all());
" < ~/preview-credited-amounts.sql
```

There is one row per status, and one called `all` with the total for each currency.
`total_minor` is in the smallest unit, such as cents. An empty table means that none
will leave. Run this before updating: afterwards it no longer matches.

**3. Update.**

```bash
sh deploy/update.sh
docker compose up -d
docker compose logs --tail 50 crypto-dono
```

The second command matters only if the script says it is already up to date. The
migrations run at the first start:

| Migration | What it does |
| --- | --- |
| 12 | Records the amount each donation counts for. Finished donations keep theirs |
| 13 | Keeps follows, subs and other events until OBS has shown them |
| 14 | Gives each payment its own record |
| 15 | Records when NOWPayments was last asked about a payment |
| 16 | Adds a place for the donation goal |

If the script stops because the checkout "has diverged", someone changed files on the
server. `git status` and `git log origin/main..HEAD` show what; put your own changes
in the repository before trying again.

**4. Bring back donations that left.** They are not deleted: `/admin` still lists them,
marked "Received amount not reported". In the NOWPayments dashboard, open the payment
and send its notification again. The amount is filled in, the donation returns, and it
does not alert a second time. Two cases differ:

- Payments first seen in the last 14 days are looked up by the service itself.
- Expired donations stay off the lists unless money arrived after all.

**5. Check what else changed.**

- **Payments made while the service was off.** Compare NOWPayments' payments history
  with `/admin?all=1`, as described under [Deploying](../README.md#deploying) in the
  main README.
- **Admin sign-in.** Sign in again if it asks you to.
- **Twitch and Kick.** They drop a service that has not answered for a while. If the
  admin page shows a problem, click **Reconnect**. It checks a minute after the start.
- **OBS.** Send a test alert. Without Caddy, the port now answers on the server itself
  only, so OBS on another computer has to use the public address.
- **New settings.** `TRUST_PROXY`, `UNDERPAYMENT_TOLERANCE_PERCENT`,
  `DONATION_REPLAY_MINUTES` and `EVENT_REPLAY_MINUTES` have defaults that suit this
  setup. If Cloudflare's proxy is on, follow
  [Cloudflare's proxy in front](#cloudflares-proxy-in-front-optional).

**6. Automatic deploys** stay off until you
[turn them on again](#turning-them-on-again).

**Going back.** The script does this by itself when the new version does not start. By
hand, check out the old version (`git reset --hard <commit>`) and run
`docker compose up -d --build`; the older version ignores what the migrations added. To
undo the migrations as well, [restore the backup](#restoring-a-backup) from step 1.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Browser cannot connect | Lightsail firewall has 80 and 443 open; DNS points at the static IP (`dig +short dono.example.com`) |
| Certificate errors | `docker compose logs caddy`. With Cloudflare, the record must be DNS only (grey) while the first certificate is issued |
| Service exits on start | `docker compose logs crypto-dono` lists every invalid `.env` setting |
| An automatic deploy failed | The logs from that moment: `~/crypto-dono-failed-deploy-<time>.log` on the server |
| A paid donation is missing | `docker compose logs crypto-dono \| grep -i -e payment -e IPN`. Checks with NOWPayments that fail are logged as "Could not check payments". If NOWPayments shows a payment that `/admin?all=1` does not count ("Checkout not started", or "Waiting for payment" or "Expired" after a change of coin), its webhook never arrived: resend it from the NOWPayments dashboard |
| Everything is slow | `free -h`: swap should exist; if it is always full, move to the 1 GB plan |
