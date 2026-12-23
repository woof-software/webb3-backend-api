import type { BigFixnum } from '../../lib/bigfixnum.js';
import { throttle } from '../../lib/throttle.js';

import { ApiError } from '../http/errors.js';
import { jsonResponse } from '../http/json.js';

import type { StoredCampaign } from './campaign-repository.js';
import {
  createCampaign,
  readCampaign,
  readCampaigns,
  readShownCampaigns,
  removeCampaign,
  replaceCampaign,
} from './campaign-repository.js';
import type { Campaign, CampaignKey, CampaignStage, CampaignTerms } from './campaigns.js';
import { INSTANT_FORM, addressOf, instantOf, noCampaign, seasonOf, shownAt, stageAt } from './campaigns.js';
import type { AdminContext, RegistryContext } from './handlers.js';
import { chainIdOf } from './handlers.js';
import { readMerklPrice, usdValueOf } from './merkl-prices.js';

/*
 * The routes of the rewards campaigns (campaigns.ts): the administrative ones,
 * which write a campaign, list them all and tell one's history, and the public
 * one, which answers the campaigns the site shows now.
 *
 * A campaign takes effect as soon as it is written, as a decision about a
 * collateral does: it is no part of a registry version, so no approval waits
 * for it, nothing announces it, and no answer about one names a version.
 */

// the campaign a path names: its market, by chain and Comet, and its season
function campaignKeyOf(chainId: string, cometAddress: string, season: string): CampaignKey {
  const comet = addressOf(cometAddress);
  if (comet === undefined) {
    throw new ApiError('BAD_REQUEST', `${cometAddress} is not an address`);
  }
  return { chainId: chainIdOf(chainId), cometAddress: comet, season: seasonOf(season) };
}

function withStage({ updatedAt, updatedBy, ...campaign }: StoredCampaign, at: string): Campaign & {
  stage:     CampaignStage,
  updatedAt: string,
  updatedBy: string,
} {
  return { ...campaign, stage: stageAt(campaign, at), updatedAt, updatedBy };
}

function now(): string {
  return new Date().toISOString();
}

async function postCampaign(
  { db, actor }: AdminContext,
  { key, terms }: { key: CampaignKey, terms: CampaignTerms },
  reason: string,
): Promise<Response> {
  const campaign = await createCampaign(db, key, terms, { actor, reason });
  return jsonResponse(withStage(campaign, now()), { status: 201 });
}

async function putCampaign(
  { db, actor }: AdminContext,
  key: CampaignKey,
  terms: CampaignTerms,
  reason: string,
): Promise<Response> {
  const { campaign, changed } = await replaceCampaign(db, key, terms, { actor, reason });
  return jsonResponse({ ...withStage(campaign, now()), changed });
}

async function deleteCampaign({ db, actor }: AdminContext, key: CampaignKey, reason: string): Promise<Response> {
  return jsonResponse({ ...key, ...await removeCampaign(db, key, { actor, reason }) });
}

/*
 * Every campaign, past and future, with its stage at `at`, which is now unless
 * the request says otherwise: those `live` or in `claim` are what the site
 * shows at that instant.
 */
async function getCampaigns({ db }: RegistryContext, query: URLSearchParams): Promise<Response> {
  const asked = query.get('at');
  const at    = asked === null ? now() : instantOf(asked);
  if (at === undefined) {
    throw new ApiError('BAD_REQUEST', `at must be ${INSTANT_FORM}`);
  }
  return jsonResponse({ at, campaigns: (await readCampaigns(db)).map(campaign => withStage(campaign, at)) });
}

async function getCampaign({ db }: RegistryContext, key: CampaignKey): Promise<Response> {
  const found = await readCampaign(db, key);
  if (found === null) {
    throw noCampaign(key);
  }
  return jsonResponse({
    campaign: found.campaign === null ? null : withStage(found.campaign, now()),
    changes:  found.changes,
  });
}

// how long a browser keeps the campaigns shown: how late a campaign can appear, or go
const SHOWN_MAX_AGE_SECONDS = 60;

// a price that cannot be read is logged once a minute for each token, rather than for every visitor
const unpricedDue = throttle(60_000);

/*
 * The price of each reward token, by its chain and address, or null for one
 * whose price could not be read: the campaigns are answered without it.
 */
async function pricesOf(campaigns: Campaign[], { debug }: RegistryContext): Promise<Map<string, BigFixnum | null>> {
  const tokens = new Map(campaigns.map(campaign => [ tokenKeyOf(campaign), { chainId: campaign.chainId, address: campaign.rewardToken.address } ]));
  return new Map(await Promise.all([ ...tokens ].map(async ([ key, token ]): Promise<[ string, BigFixnum | null ]> => {
    try {
      return [ key, await readMerklPrice(token) ];
    } catch (error) {
      if (unpricedDue(key)) {
        debug.warn(`reward token price not read`, { ...token, error });
      }
      return [ key, null ];
    }
  })));
}

function tokenKeyOf({ chainId, rewardToken }: Campaign): string {
  return `${chainId}:${rewardToken.address}`;
}

/*
 * The campaigns the site shows now, for every market, in the order its banners
 * stand in, each with the dates of the stage it is in. One that has not
 * started is not among them: nothing public says it is coming. Neither is one
 * kept anywhere but D1, so while D1 cannot be reached this fails, and the site
 * shows no banner.
 */
async function getShownCampaigns(context: RegistryContext): Promise<Response> {
  const at        = now();
  const campaigns = await readShownCampaigns(context.db, at);
  const prices    = await pricesOf(campaigns, context);
  return jsonResponse({
    campaigns: campaigns.map(campaign => {
      const price = prices.get(tokenKeyOf(campaign)) ?? null;
      const { stage, startsAt, endsAt } = shownAt(campaign, at)!;
      return {
        chainId:      campaign.chainId,
        cometAddress: campaign.cometAddress,
        season:       campaign.season,
        stage,
        action:       campaign.action,
        rewardToken:  campaign.rewardToken,
        budget:       { amount: campaign.budget, usd: price === null ? null : usdValueOf(campaign.budget, price) },
        startsAt,
        endsAt,
      };
    }),
  }, { headers: { 'Cache-Control': `public, max-age=${SHOWN_MAX_AGE_SECONDS}` } });
}

export {
  campaignKeyOf,
  deleteCampaign,
  getCampaign,
  getCampaigns,
  getShownCampaigns,
  postCampaign,
  putCampaign,
};
