# crypto-dono

Self-hosted crypto donations for live streams. Viewers donate on your own page,
pay in the coin of their choice through [NOWPayments](https://nowpayments.io),
and the donation pops up on stream as an alert in OBS. Optionally it is read
aloud.

One streamer, one small service, configured entirely through a `.env` file.

- **Donation page**: name, amount and message, then NOWPayments' hosted checkout.
- **OBS alerts**: a transparent Browser Source with a queue, a chime or your own
  sound, your own image and wording, and replay of alerts missed while OBS was
  closed.
- **Text-to-speech** (optional): messages read aloud by [Piper](https://github.com/OHF-Voice/piper1-gpl),
  played through OBS's own mixer.
- **Message filtering**: banned words, a length limit, and minimum amounts to
  show a message or read it aloud.
- **Admin page**: donation history, replay or skip alerts, send test alerts.

## How it works

```
Viewer ──► your donation page ──► NOWPayments checkout ──► viewer pays
                                          │
                                          ▼ signed payment webhook
                                   crypto-dono ── stores the donation
                                          │
                                          ▼ Server-Sent Events
                          OBS Browser Source (/overlay/<token>)
```

Each payment webhook is checked against your IPN secret before anything is
trusted, recorded exactly once however often NOWPayments retries it, and turned
into an alert when the payment reaches the status you choose.

## What you need

- A [NOWPayments](https://nowpayments.io) account, with
  - a **payout wallet** set up (where your money goes),
  - an **API key** (dashboard: payment settings, API keys),
  - an **IPN secret** (dashboard: payment settings, Instant payment
    notifications). NOWPayments only shows it in full once, so save it.
- **Docker** (recommended), or **Node.js 24** or newer.
- A **public HTTPS address** for the service. NOWPayments has to reach it to
  report payments. See [Deploying](#deploying) for three ways to get one.
- **OBS Studio**.

## Quick start

```bash
git clone <this repository> crypto-dono
cd crypto-dono
cp .env.example .env
```

Fill in `.env`. The required settings are:

| Setting | What to put |
| --- | --- |
| `PUBLIC_BASE_URL` | Your public address, e.g. `https://dono.example.com` |
| `NOWPAYMENTS_API_KEY` | From the NOWPayments dashboard |
| `NOWPAYMENTS_IPN_SECRET` | From the NOWPayments dashboard |
| `OVERLAY_TOKEN` | A long random string, see below |

Generate the overlay token with:

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

Then start it:

```bash
docker compose up -d --build
```

If anything in `.env` is missing or wrong, the service refuses to start and
lists every problem at once. Check with `docker compose logs`.

Every setting, with its default, is described in [.env.example](.env.example).

### Without Docker

```bash
npm ci
npm start
```

`npm start` reads `.env` itself. Node 24 runs the TypeScript sources directly;
there is no build step.

## Setting up OBS

1. Add a **Browser** source.
2. URL: `http://localhost:3000/overlay/<OVERLAY_TOKEN>`, if OBS runs on the same
   machine as the service. Otherwise use `PUBLIC_BASE_URL` in place of
   `http://localhost:3000`.
3. Width 1920, height 1080. Leave **Local file** unticked.
4. Tick **Control audio via OBS**, so alert sounds and speech go through OBS's
   mixer and onto your stream.
5. To hear alerts yourself as well, open **Edit → Advanced Audio Properties**
   and set the source's **Audio Monitoring** to **Monitor and Output**. Without
   this, alerts reach your viewers but not your headphones.

Send a test alert from `http://localhost:3000/overlay/<OVERLAY_TOKEN>/test`. The
page tells you how many overlays received it; "no overlay is connected" means
OBS is not loading the overlay URL.

**Keep the overlay URL private.** It contains the token, and anyone with it can
watch your alert feed or send test alerts. Do not show it on stream.

### Alerts while OBS is closed

Alerts that arrive while no overlay is connected, because OBS is closed or
restarting, wait and show once when it is back. Donations go first, then the rest,
each in the order they came; a new donation also goes before events that are still
waiting for their turn. The admin page lists waiting events and can skip one or all
of them.

Donations wait up to a day. Follows, subs, bits, Kicks and raids wait up to an hour,
so a night of follows does not flood the start of your next stream. Change this
with `DONATION_REPLAY_MINUTES` and `EVENT_REPLAY_MINUTES`.

## Customising alerts

Put your own files in the `custom/` folder and name them in `.env`:

```
ALERT_SOUND=cash-register.mp3
ALERT_IMAGE=party.gif
ALERT_DURATION_SECONDS=10
ALERT_TEXT_TEMPLATE={name} just sent {amount}!
```

See [custom/README.md](custom/README.md) for the supported formats. Apply
changes with `docker compose up -d` (a plain `docker compose restart` does not
re-read `.env`), or restart `npm start`. Then refresh the Browser Source in OBS
(right-click, **Refresh**).

## Text-to-speech

Alerts can be read aloud by Piper, which runs as a separate, optional container:

```bash
docker compose --profile tts up -d --build
```

and in `.env`:

```
TTS_URL=http://piper:5000
```

The first start downloads the voice (about 60 MB). The default voice,
`en_US-ljspeech-medium`, is trained on public-domain recordings. To use another
voice set `PIPER_VOICE`, but **read the voice's MODEL_CARD first**: many Piper
voices are licensed for non-commercial use only, which may rule them out for a
monetised stream. Voices: <https://huggingface.co/rhasspy/piper-voices>.

If Piper is down, alerts still show, just without speech.

With `npm start` instead of Docker, run Piper on its own and point `TTS_URL` at
it:

```bash
docker build -t crypto-dono-piper ./piper
docker run -d -p 5000:5000 -v piper-voices:/voices crypto-dono-piper
```

```
TTS_URL=http://localhost:5000
```

## Filtering messages

```
BANNED_WORDS=badword,another bad phrase
MESSAGE_MAX_LENGTH=200
MESSAGE_MIN_AMOUNT=3
TTS_MIN_AMOUNT=5
```

Banned words are shown as stars and skipped when read aloud. They match whole
words, ignoring case. They catch plain use, not deliberate misspellings.
Filters apply when an alert is shown, so the original message stays in your
history and changing a filter affects every alert shown afterwards.

## Admin page

Set `ADMIN_PASSWORD` (12 characters or more) and open `/admin`. It shows your
donation history with the original messages, your overlay and test-alert links,
and lets you **replay** an alert or **skip** one. Skipping also removes it from
an overlay that is showing it right now.

The admin page is disabled when `ADMIN_PASSWORD` is empty.

You stay signed in across restarts and updates, until one of these:

- 14 days pass without a visit to the admin page, or 90 days since you signed in.
  A live dashboard left open does not count as a visit, and closes at that point.
- You click **Sign out**, which ends that browser's session only.
- You click **Sign out everywhere**, which ends every session on every device and
  closes any open live dashboard.
- You change `ADMIN_PASSWORD` and apply it with `docker compose up -d` (or restart
  `npm start`), which also ends every session.

## Twitch alerts

Follows, subs, resubs, gift subs, bits and raids from Twitch show in the same
overlay as donations, through Twitch's EventSub webhooks.

1. Register an application at [dev.twitch.tv/console/apps](https://dev.twitch.tv/console/apps):
   OAuth redirect URL `<PUBLIC_BASE_URL>/admin/twitch/callback`, client type
   **Confidential**.
2. Put its Client ID and a new secret in `TWITCH_CLIENT_ID` and
   `TWITCH_CLIENT_SECRET`, and restart.
3. Open `/admin` and click **Connect Twitch**. Twitch asks you to allow reading
   followers, subscriptions and bits; nothing else is requested.

The service needs a public HTTPS address on port 443, since Twitch delivers
events there. Which kinds alert, their wording, duration and sounds are set
with the `EVENT_*` settings in `.env.example`. If Twitch stops sending events
(for example after you change your password), the admin page says so and offers
**Reconnect Twitch**.

## Kick alerts

Follows, subs, resubs, gift subs and Kicks from Kick show in the same overlay,
through Kick's webhooks. Kicks use the bits (`cheer`) switch and sound, with their
own wording in `EVENT_TEMPLATE_KICKS`. Kick's API has no raid event.

1. Create an app at [kick.com/settings/developer](https://kick.com/settings/developer):
   redirect URL `<PUBLIC_BASE_URL>/admin/kick/callback`; turn on **Enable
   Webhooks** with the URL `<PUBLIC_BASE_URL>/webhooks/kick`.
2. Put its Client ID and Client Secret in `KICK_CLIENT_ID` and
   `KICK_CLIENT_SECRET`, and restart.
3. Open `/admin` and click **Connect Kick**.

Every message is checked against Kick's public signing key, which the service
fetches from Kick (and fetches again if Kick rotates it).

## Soundboard

Viewers can pay to play a sound from a list you choose. Put the sound files in
the `custom` folder with a `soundboard.json` listing them (name, price and
file; see [custom/README.md](custom/README.md)), then restart. The page is at
`/sounds`, linked from the donation page.

Viewers pay exactly the listed price. Once paid, the overlay shows "NeonRider
played Air horn" and plays that file instead of the alert sound, for up to 20
seconds. Purchases count as donations on the leaderboard and the on-stream
table. The test-alert page has a button for each sound.

## Donation goal

Show viewers how close you are to an amount. On `/admin`, click **Set a goal** and
enter a title, the amount, its currency and a start date. Then add the goal link from
that page to OBS as another Browser Source, 600 wide and 120 high.

The bar follows new donations within a few seconds. It counts the amounts received
since the start date (midnight UTC), not the amounts asked for, and goes back down
when a donation is refunded. Anonymous donations, and those hidden from the
leaderboard, count too: only the total is shown, never a name.

There is one goal at a time. Saving another replaces it, and with none set the
overlay is empty. Neither changes your donations.

## Exporting donations

**Download every donation as a CSV file** on `/admin` gives you the whole history for a
spreadsheet: one row per donation, unpaid ones included, with the date (UTC), donor,
message, requested and credited amounts, currency, status and NOWPayments payment
ids. The credited amount is what counts; it is empty when nothing was received, or
when the donation was refunded. The payment ids include repeat deposits, which are
never credited.

A name or message that a spreadsheet could run as a formula, such as one that starts
with `=`, gets an apostrophe in front. The file holds everything donors wrote, so
keep it private.

## Choosing when alerts fire

`ALERT_ON_STATUS` sets how far a payment must get before its alert shows:

| Value | Alerts when | Trade-off |
| --- | --- | --- |
| `confirming` | the payment is seen on the blockchain | fastest, but could alert for a payment that never confirms |
| `confirmed` (default) | the blockchain has confirmed it | the money is real; under a minute on fast coins |
| `finished` | the money has reached your wallet | slowest |

NOWPayments does not always report every step: a payment can go straight from
`waiting` to `sending`. The service compares how far a payment has got rather
than waiting for one exact status, so an alert still fires.

Slow coins such as BTC can take 10 to 60 minutes to confirm. Coins like LTC,
TRX, SOL or USDT on TRC20 or BSC confirm much faster, and their minimum payment
is usually lower too. NOWPayments sets a minimum per coin and its checkout
enforces it; `DONATION_MIN_AMOUNT` is your own floor on top of that.

### When less arrives than was asked for

A donation counts for the amount received, not the amount typed on the form. The
alert, the leaderboard, the on-stream tables, `MESSAGE_MIN_AMOUNT` and
`TTS_MIN_AMOUNT` all use it, and a sound plays only if its price was paid;
otherwise the payment shows as an ordinary donation. The admin page shows both
amounts when they differ. Paying more than was asked for counts as the amount
asked for.

`UNDERPAYMENT_TOLERANCE_PERCENT` (default `5`, from `0` to `20`) is how far short
a payment may fall and still count in full, so that a network fee taken out on
the way does not matter.

The received amount comes from NOWPayments' webhook. Until one reports it, the
donation does not alert or count, and the admin page says so under **All,
including unpaid**. The same applies to unfinished and partially paid donations
from before this setting existed: resend their webhook from the NOWPayments
dashboard to fill in the amount.

Several payments for one donation (the donor switched coins, say) are added up,
each from the status `ALERT_ON_STATUS` names. One that is refunded, fails or
expires is left out again. The alert shows once, for the amount received by then;
the boards follow later payments. The admin page lists the payments when there
is more than one.

A **repeat deposit**, sent to the address of an earlier payment, is never counted
automatically, because NOWPayments can report one as finished whatever its size.
The admin page lists the donation, even if nothing else was paid, with "Repeat
deposit, not credited" and the payment id. One that names neither a donation nor a
payment known here only leaves a warning in the log. The same goes for a payment
that is suddenly reported in **another coin**: it is not applied, and only the log
says so.

There is no button to credit either of these, and they stay off the boards. The
money is still yours. What you can do:

- Look the payment id up in NOWPayments' payments history to see what arrived. If
  it is still waiting there for a decision, settle it there.
- Thank the donor on stream with an alert from the test-alert page, where you type
  the name, amount and message yourself. It does not change the leaderboard.
- Send the money back from your own wallet if it was a mistake.

**Updating from a version without this setting:**
[deploy/preview-credited-amounts.sql](deploy/preview-credited-amounts.sql) shows,
without changing anything, how many donations will leave the boards and their
total. If you go back to the old version and later update again, donations that
finished in between have no received amount either; resend their webhooks too.
Going back is safe for the database itself: earlier versions ignore the table of
payments, and the service catches up on each donation at its next webhook.

## Deploying

The service needs a public HTTPS address for payment webhooks, and must be
running to receive them. Donations made while it is down are still paid to you.
NOWPayments retries a webhook that fails (how often is set in its dashboard,
under Instant payment notifications), and you can resend one by hand from the
dashboard, so an alert can still arrive once the service is back.

The service also asks NOWPayments itself about payments it has heard of but not
seen finish: a few minutes after the last news at first, then less often, up to
twice a day, until 14 days after the payment was first seen. This recovers most
missed webhooks, and money sent after a payment expired, for which NOWPayments
sends no webhook. It needs no setting beyond `NOWPAYMENTS_API_KEY`.

What it finds always counts. It alerts on stream only if the donation is younger
than `DONATION_REPLAY_MINUTES` (a day by default); the admin page marks an older
one "Found by a status check, too late to alert", with a button to show the alert
anyway.

It cannot recover a payment whose **first** webhook never arrived, because it does
not know that payment exists. Looking one up needs your NOWPayments password,
which the service does not ask for. After a long outage, compare the payments
history in your NOWPayments dashboard with `/admin?all=1`. Look for a payment
that arrived there while its donation here is not marked paid. It usually says
"Checkout not started", but if the donor switched coins and only the first coin's
webhook arrived, it says "Waiting for payment" or "Expired". Resend the webhook of
the payment that arrived from the dashboard.

**Run it behind a reverse proxy or tunnel, never with its port open directly to
the internet.** Docker Compose publishes the port to this machine only; keep it
that way, because a visitor who arrives through Docker's own network looks like a
trusted proxy and could get around the rate limits.

The proxy also provides HTTPS, and tells the service each visitor's address, which
the rate limits count by. `TRUST_PROXY` says which proxies to believe:

| Setup | `TRUST_PROXY` |
| --- | --- |
| Caddy from [deploy/](deploy/README.md), or a Cloudflare Tunnel on the same machine or Docker network | leave empty |
| A proxy with a public or shared (`100.64.0.0/10`) address, as on some platforms | its address or range |
| No proxy, such as `npm start` on a private network | `off` |

If the setting misses your proxy, all visitors share one rate limit and the admin
cookie is not marked Secure. The service logs the list when it starts.

### Your streaming PC, with a Cloudflare Tunnel

Free, and nothing to host. Donations only work while your PC is on.

For a quick test, run a temporary tunnel and use the address it prints as
`PUBLIC_BASE_URL`:

```bash
cloudflared tunnel --url http://localhost:3000
```

The address changes on every restart, and invoices created under an old
address send their webhooks to a dead URL. For real streams, set up a
[named tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)
on a domain you own, for a permanent address such as `https://dono.example.com`.

### A small VPS

Always on, so donations are recorded even while you are offline, and missed
alerts replay when OBS connects. [deploy/README.md](deploy/README.md) is a
step-by-step guide (tested on a $5 AWS Lightsail instance): Caddy for automatic
HTTPS, a swap file so 512 MB is enough, and a nightly database backup.

### A platform (Railway, Fly.io, Render, ...)

Deploy the `Dockerfile`, set the variables from `.env.example` in the platform's
settings, and attach a **persistent volume at `/app/data`**. Without the volume,
your donation history is lost on every deploy. If the platform's proxy does not
connect from a private address, set `TRUST_PROXY` to its range.

## Backups

Everything lives in the data volume: the SQLite database and the admin session
key. Copy it out with:

```bash
docker compose cp crypto-dono:/app/data ./backup
```

## Development

```bash
npm ci
npm test           # unit and integration tests
npm run test:browser   # the overlay in a real browser, about a minute
npm run typecheck
npm run dev        # restarts on file changes
```

The browser tests need a browser once: `npx playwright install chromium`, or set
`BROWSER_CHANNEL` to `chrome` or `msedge` to use one you have.

Node 24 or newer. TypeScript runs directly through Node's type stripping, so
the sources stick to syntax that can be erased (no enums or namespaces).
SQLite comes from Node's built-in `node:sqlite`. [ROADMAP.md](ROADMAP.md) records
what was built, in what order, and the decisions behind it.

## Licence

MIT, see [LICENSE](LICENSE).

The optional Piper text-to-speech service is a separate program, licensed
GPL-3.0-or-later, built from its upstream package in its own container. It is
not part of this project's code or image. Piper voices carry their own licences.

This project is not affiliated with NOWPayments, OBS or Piper.
