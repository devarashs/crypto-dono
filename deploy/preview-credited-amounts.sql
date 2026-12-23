-- Run before updating to the version that credits received amounts (schema 12).
-- Lists the donations that will leave the leaderboard and on-stream tables,
-- because the old version did not record how much was received for them.
-- Resending a donation's webhook from the NOWPayments dashboard brings it back,
-- except for 'expired' ones: the new version does not list expired donations.
--
-- Changes nothing: it is one SELECT, and the command opens the database read-only.
-- Copy this file to your home folder on the server, not into the project: an
-- untracked copy in deploy/ would make the update's git merge fail. Then, in the
-- project folder:
--
--   docker compose exec -T crypto-dono node -e "
--     const { DatabaseSync } = require('node:sqlite');
--     const database = new DatabaseSync('data/crypto-dono.sqlite', { readOnly: true });
--     console.table(database.prepare(require('fs').readFileSync(0, 'utf8')).all());
--   " < ~/preview-credited-amounts.sql
--
-- One row per status and an 'all' row per currency; no rows means none will leave.
-- total_minor is the amount asked for, in the smallest unit (cents for USD).
WITH leaving AS (
  SELECT currency, status, amount_minor
  FROM donations
  WHERE show_on_leaderboard = 1
    AND alert_triggered_at IS NOT NULL
    AND donor_name_key <> 'anonymous'
    -- 'finished' keeps its amount; 'refunded' and 'failed' are not listed today.
    AND status NOT IN ('finished', 'refunded', 'failed')
)
SELECT currency, status, COUNT(*) AS donations, SUM(amount_minor) AS total_minor
FROM leaving GROUP BY currency, status
UNION ALL
SELECT currency, 'all', COUNT(*), SUM(amount_minor)
FROM leaving GROUP BY currency
ORDER BY currency, status
