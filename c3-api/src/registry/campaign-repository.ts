import type { Address } from '../../lib/model/comet-registry.js';

import { ApiError } from '../http/errors.js';

import type { Campaign, CampaignAction, CampaignKey, CampaignTerms, RewardToken } from './campaigns.js';
import { MAX_SHOWN, decimalPlaces, invalidCampaign, noCampaign, overLimit } from './campaigns.js';

/*
 * Rewards campaigns in D1 (0014): one table of changes, each a create, an
 * update or a delete, and the campaigns in force as a view of it. A campaign
 * is written by adding a change, so its history is written with it, and one
 * statement writes both.
 *
 * A campaign belongs to no registry version. The active one is asked only
 * whether it holds the market and the reward token of a campaign being
 * written; one written before outlives a version that drops either.
 */

/*
 * The changes made to rewards campaigns, from
 * migrations/0014_rewards_campaigns.sql: a create or an update states a
 * campaign whole, but for a claim window not known yet, and a delete none of
 * it. The view rewards_campaigns answers the campaigns in force.
 */
type RewardsCampaignTerms = {
  action:                CampaignAction,
  reward_token_address:  Address,
  reward_token_symbol:   string,
  reward_token_decimals: number,
  budget:                string,
  starts_at:             string,
  ends_at:               string,
  claim_starts_at:       string | null,
  claim_ends_at:         string | null,
};

type RewardsCampaignChange<Kind extends string, Terms> = {
  id:            string,
  chain_id:      number,
  comet_address: Address,
  season:        number,
  kind:          Kind,
} & Terms & {
  actor:         string,
  reason:        string,
  created_at:    string,
};

type RewardsCampaignRow       = RewardsCampaignChange<'create' | 'update', RewardsCampaignTerms>;
type RewardsCampaignChangeRow = RewardsCampaignRow | RewardsCampaignChange<'delete', Record<keyof RewardsCampaignTerms, null>>;

// a campaign in force, with who wrote it as it is, and when
type StoredCampaign = Campaign & { updatedAt: string, updatedBy: string };

// who makes a change, and why
type Author = { actor: string, reason: string };

type CampaignChange = {
  kind:      'create' | 'update' | 'delete',
  // the campaign after the change, or null once it is deleted
  campaign:  Campaign | null,
  actor:     string,
  reason:    string,
  createdAt: string,
};

function campaignOf(row: RewardsCampaignRow): Campaign {
  return {
    chainId:       row.chain_id,
    cometAddress:  row.comet_address,
    season:        row.season,
    action:        row.action,
    rewardToken:   { address: row.reward_token_address, symbol: row.reward_token_symbol, decimals: row.reward_token_decimals },
    budget:        row.budget,
    startsAt:      row.starts_at,
    endsAt:        row.ends_at,
    claimStartsAt: row.claim_starts_at,
    claimEndsAt:   row.claim_ends_at,
  };
}

function storedOf(row: RewardsCampaignRow): StoredCampaign {
  return { ...campaignOf(row), updatedAt: row.created_at, updatedBy: row.actor };
}

// the changes of one season on one market, newest first: the first of them is what is in force
function changesOf(db: D1Database, { chainId, cometAddress, season }: CampaignKey, limit: number): D1PreparedStatement {
  return db.prepare(
    `SELECT * FROM rewards_campaign_changes
     WHERE chain_id = ?1 AND comet_address = ?2 AND season = ?3
     ORDER BY rowid DESC
     LIMIT ?4`
  ).bind(chainId, cometAddress, season, limit);
}

/*
 * The reward token of a campaign as the active version holds it, on a chain
 * where it also holds the campaign's market: any token of the chain, whichever
 * market has it, as its base, a collateral or its reward.
 */
async function rewardTokenOf(
  db: D1Database,
  { chainId, cometAddress }: CampaignKey,
  address: RewardToken['address'],
): Promise<RewardToken> {
  const held = await db.prepare(
    `SELECT state.active_version_id AS version_id, network.id AS network_id,
            EXISTS (
              SELECT 1
              FROM markets AS market
              JOIN market_contracts AS contract
                ON contract.market_id = market.id
               AND contract.role = 'comet'
              WHERE market.registry_version_id = state.active_version_id
                AND market.network_id = network.id
                AND contract.address = ?2
            ) AS has_market,
            token.symbol AS symbol, token.decimals AS decimals
     FROM registry_state AS state
     LEFT JOIN registry_networks AS network
       ON network.registry_version_id = state.active_version_id
      AND network.chain_id = ?1
     LEFT JOIN tokens AS token
       ON token.registry_version_id = state.active_version_id
      AND token.network_id = network.id
      AND token.address = ?3
     WHERE state.singleton_id = 1`
  ).bind(chainId, cometAddress, address).first<{
    version_id: string | null,
    network_id: string | null,
    has_market: number,
    symbol:     string | null,
    decimals:   number | null,
  }>();

  if (held === null || held.version_id === null) {
    throw new ApiError('REGISTRY_NOT_ACTIVE', `No active registry snapshot is available`);
  }
  if (held.network_id === null) {
    throw new ApiError('NOT_FOUND', `chain ${chainId} is not part of the active registry`);
  }
  if (held.has_market !== 1) {
    throw new ApiError('NOT_FOUND', `${cometAddress} is not a market of the active registry on chain ${chainId}`);
  }
  if (held.symbol === null || held.decimals === null) {
    throw new ApiError(
      'UNPROCESSABLE',
      `${address} is not a token of the active registry on chain ${chainId}`,
      { code: 'CAMPAIGN_TOKEN_UNKNOWN' },
    );
  }
  return { address, symbol: held.symbol, decimals: held.decimals };
}

/*
 * Adds a change and reads the newest one back, in one batch, and says whether
 * that is the one it added. The statement adds nothing where what is in force
 * does not call for the change, so of two requests sent together one is
 * written.
 */
async function writeChange(
  db: D1Database,
  key: CampaignKey,
  id: string,
  statement: D1PreparedStatement,
): Promise<{ newest: RewardsCampaignChangeRow | undefined, changed: boolean }> {
  const [ , read ] = await db.batch([ statement, changesOf(db, key, 1) ]);
  const [ newest ] = (read?.results ?? []) as RewardsCampaignChangeRow[];
  return { newest, changed: newest?.id === id };
}

// what the trigger of 0014 that counts a market's campaigns aborts a write with
const LIMIT_ABORT = 'a market shows at most three rewards campaigns at once';

/*
 * What has to be in force for a change to be written: no campaign for a
 * create, and for an update one that differs from it, so the same campaign
 * sent again changes nothing. The reward token's symbol and decimals are a
 * part of it: a campaign sent again after a version that renamed its token is
 * a change.
 */
const WRITTEN_WHERE = {
  create: `NOT EXISTS (
       SELECT 1 FROM rewards_campaigns WHERE chain_id = ?2 AND comet_address = ?3 AND season = ?4
     )`,
  update: `EXISTS (
       SELECT 1 FROM rewards_campaigns
       WHERE chain_id = ?2 AND comet_address = ?3 AND season = ?4
         AND NOT (
           action = ?6
           AND reward_token_address = ?7 AND reward_token_symbol = ?8 AND reward_token_decimals = ?9
           AND budget = ?10
           AND starts_at = ?11 AND ends_at = ?12
           AND claim_starts_at IS ?13 AND claim_ends_at IS ?14
         )
     )`,
} as const;

async function writeCampaign(
  db: D1Database,
  kind: keyof typeof WRITTEN_WHERE,
  key: CampaignKey,
  { rewardTokenAddress, ...terms }: CampaignTerms,
  { actor, reason }: Author,
): Promise<{ newest: RewardsCampaignChangeRow | undefined, changed: boolean }> {
  const rewardToken = await rewardTokenOf(db, key, rewardTokenAddress);
  if (decimalPlaces(terms.budget) > rewardToken.decimals) {
    throw invalidCampaign([ `budget must have at most ${rewardToken.decimals} decimal places, as ${rewardToken.symbol} has` ]);
  }

  const id = crypto.randomUUID();
  const statement = db.prepare(
    `INSERT INTO rewards_campaign_changes (
       id, chain_id, comet_address, season, kind,
       action, reward_token_address, reward_token_symbol, reward_token_decimals, budget,
       starts_at, ends_at, claim_starts_at, claim_ends_at,
       actor, reason, created_at
     )
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17
     WHERE ${WRITTEN_WHERE[kind]}`
  ).bind(
    id, key.chainId, key.cometAddress, key.season, kind,
    terms.action, rewardToken.address, rewardToken.symbol, rewardToken.decimals, terms.budget,
    terms.startsAt, terms.endsAt, terms.claimStartsAt, terms.claimEndsAt,
    actor, reason, new Date().toISOString(),
  );

  return await writeChange(db, key, id, statement).catch(async (error: unknown) => {
    if (!String(error).includes(LIMIT_ABORT)) {
      throw error;
    }
    const others = (await campaignsOf(db, key)).filter(({ season }) => season !== key.season);
    throw new ApiError('CONFLICT', `the market would show more than ${MAX_SHOWN} campaigns at once; nothing was written`, {
      code: 'CAMPAIGN_LIMIT_EXCEEDED',
      // where the market shows fewer by now, there is no such instant to name
      ...overLimit([ ...others, { ...key, ...terms } ]),
    });
  });
}

// creates the campaign of a season on a market that has none in it
async function createCampaign(
  db: D1Database,
  key: CampaignKey,
  terms: CampaignTerms,
  author: Author,
): Promise<StoredCampaign> {
  const { newest, changed } = await writeCampaign(db, 'create', key, terms, author);
  if (!changed || newest?.kind !== 'create') {
    throw new ApiError(
      'CONFLICT',
      `season ${key.season} already has a campaign on ${key.cometAddress} on chain ${key.chainId}; nothing was written`,
      { code: 'CAMPAIGN_EXISTS' },
    );
  }
  return storedOf(newest);
}

// replaces the campaign of a season on a market, or finds it as asked already
async function replaceCampaign(
  db: D1Database,
  key: CampaignKey,
  terms: CampaignTerms,
  author: Author,
): Promise<{ campaign: StoredCampaign, changed: boolean }> {
  const { newest, changed } = await writeCampaign(db, 'update', key, terms, author);
  if (newest === undefined || newest.kind === 'delete') {
    throw noCampaign(key);
  }
  return { campaign: storedOf(newest), changed };
}

/*
 * Deletes the campaign of a season on a market. It asks nothing of the active
 * version, so a campaign on a market the registry has dropped can be deleted
 * all the same.
 */
async function removeCampaign(
  db: D1Database,
  key: CampaignKey,
  { actor, reason }: Author,
): Promise<{ changed: boolean }> {
  const id = crypto.randomUUID();
  const { changed } = await writeChange(db, key, id, db.prepare(
    `INSERT INTO rewards_campaign_changes (id, chain_id, comet_address, season, kind, actor, reason, created_at)
     SELECT ?1, ?2, ?3, ?4, 'delete', ?5, ?6, ?7
     WHERE EXISTS (SELECT 1 FROM rewards_campaigns WHERE chain_id = ?2 AND comet_address = ?3 AND season = ?4)`
  ).bind(id, key.chainId, key.cometAddress, key.season, actor, reason, new Date().toISOString()));
  return { changed };
}

// the campaigns in force on one market
async function campaignsOf(db: D1Database, { chainId, cometAddress }: CampaignKey): Promise<Campaign[]> {
  const { results } = await db.prepare(`SELECT * FROM rewards_campaigns WHERE chain_id = ?1 AND comet_address = ?2`)
    .bind(chainId, cometAddress).all<RewardsCampaignRow>();
  return (results ?? []).map(campaignOf);
}

// every campaign in force, of every market, by when it starts, newest first
async function readCampaigns(db: D1Database): Promise<StoredCampaign[]> {
  const { results } = await db.prepare(
    `SELECT * FROM rewards_campaigns ORDER BY starts_at DESC, chain_id, comet_address, season`
  ).all<RewardsCampaignRow>();
  return (results ?? []).map(storedOf);
}

/*
 * The campaigns the site shows at an instant, of every market, in the order
 * its banners stand in: the one whose dates of the stage it is in end first,
 * then by season.
 */
async function readShownCampaigns(db: D1Database, at: string): Promise<Campaign[]> {
  const { results } = await db.prepare(
    `SELECT * FROM rewards_campaigns
     WHERE (starts_at <= ?1 AND ?1 < ends_at) OR (claim_starts_at <= ?1 AND ?1 < claim_ends_at)
     ORDER BY CASE WHEN ?1 < ends_at THEN ends_at ELSE claim_ends_at END, season, chain_id, comet_address`
  ).bind(at).all<RewardsCampaignRow>();
  return (results ?? []).map(campaignOf);
}

const MAX_CAMPAIGN_CHANGES = 100;

// one campaign, null once it is deleted, with its newest changes; or null where the season never had one
async function readCampaign(
  db: D1Database,
  key: CampaignKey,
): Promise<{ campaign: StoredCampaign | null, changes: CampaignChange[] } | null> {
  const { results } = await changesOf(db, key, MAX_CAMPAIGN_CHANGES).all<RewardsCampaignChangeRow>();
  const [ newest ]  = results ?? [];
  if (newest === undefined) {
    return null;
  }
  return {
    campaign: newest.kind === 'delete' ? null : storedOf(newest),
    changes:  results!.map(row => ({
      kind:      row.kind,
      campaign:  row.kind === 'delete' ? null : campaignOf(row),
      actor:     row.actor,
      reason:    row.reason,
      createdAt: row.created_at,
    })),
  };
}

export type { CampaignChange, StoredCampaign };
export { createCampaign, readCampaign, readCampaigns, readShownCampaigns, removeCampaign, replaceCampaign };
