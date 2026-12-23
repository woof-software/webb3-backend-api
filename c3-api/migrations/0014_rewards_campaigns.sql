-- Migration number: 0014    2026-12-23T12:00:00.000Z
-- Rewards campaigns: what a market pays in one season, as an administrator
-- schedules it, which the site shows as a banner on its dates.
--
-- A campaign belongs to a market as the chain knows it — a chain id and the
-- Comet's address — as a hidden collateral's decision does (0008), and not to
-- the rows a registry version holds for it: it survives every activation. The
-- symbol and the decimals of its reward token are kept with it, as the active
-- version held them when it was written, so a read of it needs no version.
--
-- The one table holds changes: a create or an update states a campaign whole,
-- and a delete removes it, each with who made it and why. Rows are only ever
-- added, and the campaigns in force are a view of them: the newest change of
-- each market and season, unless that is a delete. So no campaign changes
-- without its record.
--
-- Changes are read in the order they were committed, which is rowid order, as
-- the events of 0008 are: created_at is when the Worker stamped the request,
-- and two requests in flight together can commit in the opposite order.
--
-- Every instant is written in the one form toISOString gives,
-- 2027-01-05T00:00:00.000Z, so that two of them compare as text.
--
-- The migration only adds a table, with its index and triggers, and a view:
-- nothing the release before it reads or writes, so that release runs on
-- beside them until the deploy that follows.
--
-- Conventions follow 0001: every statement ends with a semicolon at the end
-- of a line, every trigger body ends with a line containing only END followed
-- by a semicolon, and D1 always enforces foreign keys.

CREATE TABLE rewards_campaign_changes (
  id                     TEXT PRIMARY KEY,
  chain_id               INTEGER NOT NULL CHECK (chain_id > 0 AND chain_id <= 9007199254740991),
  comet_address          TEXT NOT NULL CHECK (
    length(comet_address) = 42
    AND substr(comet_address, 1, 2) = '0x'
    AND substr(comet_address, 3) NOT GLOB '*[^0-9a-f]*'
  ),
  season                 INTEGER NOT NULL CHECK (season BETWEEN 1 AND 999),
  kind                   TEXT NOT NULL CHECK (kind IN ('create', 'update', 'delete')),
  action                 TEXT CHECK (action IN ('supply', 'borrow', 'supply_and_borrow')),
  reward_token_address   TEXT CHECK (
    length(reward_token_address) = 42
    AND substr(reward_token_address, 1, 2) = '0x'
    AND substr(reward_token_address, 3) NOT GLOB '*[^0-9a-f]*'
  ),
  reward_token_symbol    TEXT CHECK (length(trim(reward_token_symbol)) > 0),
  reward_token_decimals  INTEGER CHECK (reward_token_decimals BETWEEN 0 AND 255),
  -- in tokens, as a decimal number: 9900 or 9900.5
  budget                 TEXT CHECK (
    budget NOT GLOB '*[^0-9.]*'
    AND budget NOT GLOB '*.*.*'
    AND budget GLOB '[0-9]*'
    AND budget GLOB '*[0-9]'
  ),
  starts_at              TEXT CHECK (starts_at IS strftime('%Y-%m-%dT%H:%M:%fZ', starts_at)),
  ends_at                TEXT CHECK (ends_at IS strftime('%Y-%m-%dT%H:%M:%fZ', ends_at)),
  claim_starts_at        TEXT CHECK (claim_starts_at IS strftime('%Y-%m-%dT%H:%M:%fZ', claim_starts_at)),
  claim_ends_at          TEXT CHECK (claim_ends_at IS strftime('%Y-%m-%dT%H:%M:%fZ', claim_ends_at)),
  actor                  TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  reason                 TEXT NOT NULL CHECK (length(trim(reason)) > 0 AND length(reason) <= 1000),
  created_at             TEXT NOT NULL,
  -- a delete states none of the campaign, and any other change all of it, but for a claim window not known yet
  CHECK (
    CASE kind
      WHEN 'delete' THEN COALESCE(
        action, reward_token_address, reward_token_symbol, reward_token_decimals,
        budget, starts_at, ends_at, claim_starts_at, claim_ends_at
      ) IS NULL
      ELSE action IS NOT NULL
        AND reward_token_address IS NOT NULL
        AND reward_token_symbol IS NOT NULL
        AND reward_token_decimals IS NOT NULL
        AND budget IS NOT NULL
        AND starts_at IS NOT NULL
        AND ends_at IS NOT NULL
    END
  ),
  CHECK (starts_at < ends_at),
  -- the claim window has both its ends or neither, and opens no earlier than the campaign ends
  CHECK ((claim_starts_at IS NULL) = (claim_ends_at IS NULL)),
  CHECK (ends_at <= claim_starts_at AND claim_starts_at < claim_ends_at)
) STRICT;

-- the changes of one season on one market, in rowid order, which every index entry ends with
CREATE INDEX rewards_campaign_changes_history
  ON rewards_campaign_changes (chain_id, comet_address, season);

CREATE VIEW rewards_campaigns AS
SELECT change.*
FROM rewards_campaign_changes AS change
WHERE change.kind <> 'delete'
  AND NOT EXISTS (
    SELECT 1
    FROM rewards_campaign_changes AS later
    WHERE later.chain_id = change.chain_id
      AND later.comet_address = change.comet_address
      AND later.season = change.season
      AND later.rowid > change.rowid
  );

-- A market's banners share one row, which holds three. A campaign is shown
-- from starts_at until ends_at and from claim_starts_at until claim_ends_at,
-- so the number a market shows grows only where one of those windows opens:
-- counting there finds every instant that would show a fourth. It is counted
-- once the change is in, so of two writes that each fit alone and not
-- together, the second is refused.
CREATE TRIGGER rewards_campaign_changes_three_at_once
AFTER INSERT ON rewards_campaign_changes
WHEN NEW.kind <> 'delete'
  AND EXISTS (
    SELECT 1
    FROM (
      SELECT starts_at AS instant
      FROM rewards_campaigns
      WHERE chain_id = NEW.chain_id AND comet_address = NEW.comet_address
      UNION
      SELECT claim_starts_at
      FROM rewards_campaigns
      WHERE chain_id = NEW.chain_id AND comet_address = NEW.comet_address AND claim_starts_at IS NOT NULL
    ) AS opening
    JOIN rewards_campaigns AS shown
      ON shown.chain_id = NEW.chain_id
     AND shown.comet_address = NEW.comet_address
     AND (
       (shown.starts_at <= opening.instant AND opening.instant < shown.ends_at)
       OR (shown.claim_starts_at <= opening.instant AND opening.instant < shown.claim_ends_at)
     )
    GROUP BY opening.instant
    HAVING COUNT(*) > 3
  )
BEGIN
  SELECT RAISE(ABORT, 'a market shows at most three rewards campaigns at once');
END;

CREATE TRIGGER rewards_campaign_changes_no_update
BEFORE UPDATE ON rewards_campaign_changes
BEGIN
  SELECT RAISE(ABORT, 'rewards campaign changes are append-only');
END;

CREATE TRIGGER rewards_campaign_changes_no_delete
BEFORE DELETE ON rewards_campaign_changes
BEGIN
  SELECT RAISE(ABORT, 'rewards campaign changes are append-only');
END;

-- A REPLACE, or a rowid the writer chose, is refused as 0008 refuses them for
-- its events, and for the same reasons: a REPLACE removes the row it meets
-- without firing the trigger above, and the order of the rows is the history.
CREATE TRIGGER rewards_campaign_changes_no_replace
BEFORE INSERT ON rewards_campaign_changes
WHEN NEW.rowid <> -1
  OR EXISTS (SELECT 1 FROM rewards_campaign_changes WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'rewards campaign changes are append-only');
END;

CREATE TRIGGER rewards_campaign_changes_assigned_rowid
AFTER INSERT ON rewards_campaign_changes
WHEN NEW.rowid < 1
BEGIN
  SELECT RAISE(ABORT, 'rewards campaign changes are append-only');
END;
