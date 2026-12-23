import type { Address } from '../../lib/model/comet-registry.js';
import { isAddress, isChainId, normalizeAddress } from '../../lib/model/comet-registry.js';

import { ApiError } from '../http/errors.js';

/*
 * Rewards campaigns: what a market pays in one season, which the site shows
 * as a banner while the campaign runs and again while its rewards can be
 * claimed. An administrator sets every part of one, and each is a number, a
 * date, one of three actions or a token of the registry: nothing typed here
 * reaches the site as text or as a link.
 *
 * This module says what a campaign is — its body as a request gives it, its
 * stage at an instant, and how many a market may show at once —
 * campaign-repository.ts keeps campaigns, and campaign-handlers.ts answers
 * with them.
 *
 * Every instant here is written in the one form toISOString gives, so two of
 * them compare as text.
 */
const CAMPAIGN_ACTIONS = [ 'supply', 'borrow', 'supply_and_borrow' ] as const;

type CampaignAction = (typeof CAMPAIGN_ACTIONS)[number];

// what a campaign is of: a market has one in a season
type CampaignKey = {
  chainId:      number,
  cometAddress: Address,
  season:       number,
};

// the campaign's own dates, and the window its rewards can be claimed in, null until it is known
type CampaignDates = {
  startsAt:      string,
  endsAt:        string,
  claimStartsAt: string | null,
  claimEndsAt:   string | null,
};

// what an administrator sets, and can change later
type CampaignTerms = CampaignDates & {
  action:             CampaignAction,
  rewardTokenAddress: Address,
  // in tokens, as a decimal number
  budget:             string,
};

// the members of a body that says which campaign it is of, and of one that states its terms
const KEY_MEMBERS:  Array<keyof CampaignKey>   = [ 'chainId', 'cometAddress', 'season' ];
const TERM_MEMBERS: Array<keyof CampaignTerms> = [
  'action', 'rewardTokenAddress', 'budget', 'startsAt', 'endsAt', 'claimStartsAt', 'claimEndsAt',
];

// a token as the active version held it when the campaign was written
type RewardToken = { address: Address, symbol: string, decimals: number };

type Campaign = CampaignKey & Omit<CampaignTerms, 'rewardTokenAddress'> & { rewardToken: RewardToken };

type CampaignStage = 'scheduled' | 'live' | 'awaiting_claim' | 'claim' | 'ended';

// the stage of a campaign at an instant: each window includes its start and excludes its end
function stageAt({ startsAt, endsAt, claimStartsAt, claimEndsAt }: CampaignDates, at: string): CampaignStage {
  if (at < startsAt) {
    return 'scheduled';
  }
  if (at < endsAt) {
    return 'live';
  }
  if (claimStartsAt === null || claimEndsAt === null || at < claimStartsAt) {
    return 'awaiting_claim';
  }
  return at < claimEndsAt ? 'claim' : 'ended';
}

/*
 * What the site shows of a campaign at an instant: the stage and that stage's
 * own dates, or null while it shows nothing.
 */
function shownAt(campaign: CampaignDates, at: string): { stage: 'live' | 'claim', startsAt: string, endsAt: string } | null {
  const stage = stageAt(campaign, at);
  switch (stage) {
    case 'live':  return { stage, startsAt: campaign.startsAt, endsAt: campaign.endsAt };
    case 'claim': return { stage, startsAt: campaign.claimStartsAt!, endsAt: campaign.claimEndsAt! };
    default:      return null;
  }
}

// how many campaigns a market shows at once: its banners share one row, which holds three
const MAX_SHOWN = 3;

/*
 * The first instant at which a market would show more campaigns than that, and
 * their seasons, or null where there is none. The database refuses such a
 * write (0014), and this says why. The number shown grows only where a window
 * opens, so those are the instants looked at, as the trigger does.
 */
function overLimit(campaigns: Array<CampaignKey & CampaignDates>): { at: string, seasons: number[] } | null {
  const openings = campaigns
    .flatMap(({ startsAt, claimStartsAt }) => claimStartsAt === null ? [ startsAt ] : [ startsAt, claimStartsAt ])
    .sort();
  for (const at of openings) {
    const seasons = campaigns.filter(campaign => shownAt(campaign, at) !== null).map(({ season }) => season);
    if (seasons.length > MAX_SHOWN) {
      return { at, seasons: seasons.sort((left, right) => left - right) };
    }
  }
  return null;
}

const MAX_SEASON  = 999;
const SEASON_FORM = `a whole number from 1 to ${MAX_SEASON}`;

// a number as a season, or undefined where it is none
function seasonIn(value: unknown): number | undefined {
  return typeof(value) === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_SEASON ? value : undefined;
}

// the season a path names, which has one spelling, as a chain id does
function seasonOf(value: string): number {
  const season = /^[1-9][0-9]*$/.test(value) ? seasonIn(Number(value)) : undefined;
  if (season === undefined) {
    throw new ApiError('BAD_REQUEST', `${value} is not a season: ${SEASON_FORM}`);
  }
  return season;
}

function chainIdIn(value: unknown): number | undefined {
  return isChainId(value) ? value : undefined;
}

const INSTANT      = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const INSTANT_FORM = 'a time in UTC such as 2027-01-05T00:00:00Z';

/*
 * A value as an instant, in the one form every instant is kept in, or
 * undefined where it is none. Date takes a day its month does not have for one
 * of the next month, and 24:00 for the next day, so a value it does not give
 * back to the second is refused.
 */
function instantOf(value: unknown): string | undefined {
  if (typeof(value) !== 'string' || !INSTANT.test(value)) {
    return undefined;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  const instant = date.toISOString();
  return instant.slice(0, 19) === value.slice(0, 19) ? instant : undefined;
}

const BUDGET = /^(0|[1-9][0-9]{0,17})(\.[0-9]+)?$/;

/*
 * A value as a budget, or undefined where it is none. Zeros that end its
 * fraction are dropped, so one number is one budget however it was typed, and
 * the same campaign sent again is seen to be the same.
 */
function budgetOf(value: unknown): string | undefined {
  if (typeof(value) !== 'string' || !BUDGET.test(value)) {
    return undefined;
  }
  const budget = value.includes('.') ? value.replace(/\.?0+$/, '') : value;
  return budget === '0' ? undefined : budget;
}

function decimalPlaces(budget: string): number {
  return budget.split('.')[1]?.length ?? 0;
}

function actionOf(value: unknown): CampaignAction | undefined {
  return CAMPAIGN_ACTIONS.find(action => action === value);
}

// an address in any case, in the lowercase it is kept in
function addressOf(value: unknown): Address | undefined {
  return isAddress(value) ? normalizeAddress(value) : undefined;
}

// null as it is, for a member that may not be known yet, and anything else as `parse` takes it
function orNull<Value>(parse: (value: unknown) => Value | undefined): (value: unknown) => Value | null | undefined {
  return value => value === null ? null : parse(value);
}

// why the dates of a campaign do not follow one another
function dateProblems({ startsAt, endsAt, claimStartsAt, claimEndsAt }: CampaignDates): string[] {
  const problems: string[] = [];
  if (startsAt >= endsAt) {
    problems.push(`startsAt must be before endsAt`);
  }
  if (claimStartsAt === null || claimEndsAt === null) {
    if (claimStartsAt !== claimEndsAt) {
      problems.push(`claimStartsAt and claimEndsAt must both be times or both be null`);
    }
    return problems;
  }
  if (claimStartsAt < endsAt) {
    problems.push(`claimStartsAt cannot be before endsAt`);
  }
  if (claimStartsAt >= claimEndsAt) {
    problems.push(`claimStartsAt must be before claimEndsAt`);
  }
  return problems;
}

function invalidCampaign(problems: string[]): ApiError {
  return new ApiError('BAD_REQUEST', `the campaign is invalid`, { problems });
}

function noCampaign({ chainId, cometAddress, season }: CampaignKey): ApiError {
  return new ApiError('NOT_FOUND', `season ${season} has no campaign on ${cometAddress} on chain ${chainId}`);
}

/*
 * Reads the members of a body, each as `parse` takes it. One it does not take
 * is added to the problems, which are thrown before its value is used.
 */
function memberReader<Name extends string>(body: Record<string, unknown>, problems: string[]) {
  return <Value>(name: Name, parse: (value: unknown) => Value | undefined, what: string): Value => {
    const value = parse(body[name]);
    if (value === undefined) {
      problems.push(`${name} must be ${what}`);
    }
    return value as Value;
  };
}

/*
 * The terms a body states. Every member is required, the claim window as null
 * until it is known: a change states the campaign whole, so one that left the
 * window out would drop it unsaid. Every problem is reported at once, those
 * found before among them, so a form is put right in one pass.
 */
function campaignTermsOf(body: Record<string, unknown>, problems: string[] = []): CampaignTerms {
  const read = memberReader<keyof CampaignTerms>(body, problems);
  const terms: CampaignTerms = {
    action:             read('action',             actionOf,          `one of ${CAMPAIGN_ACTIONS.join(', ')}`),
    rewardTokenAddress: read('rewardTokenAddress', addressOf,         `the address of a token`),
    budget:             read('budget',             budgetOf,          `a decimal string above zero, such as "9900.5", with at most 18 digits before the point`),
    startsAt:           read('startsAt',           instantOf,         INSTANT_FORM),
    endsAt:             read('endsAt',             instantOf,         INSTANT_FORM),
    claimStartsAt:      read('claimStartsAt',      orNull(instantOf), `null or ${INSTANT_FORM}`),
    claimEndsAt:        read('claimEndsAt',        orNull(instantOf), `null or ${INSTANT_FORM}`),
  };
  // the order of the dates is checked once each of them is one
  if (problems.length === 0) {
    problems.push(...dateProblems(terms));
  }
  if (problems.length > 0) {
    throw invalidCampaign(problems);
  }
  return terms;
}

// the campaign a body asks to create: which it is, and its terms
function newCampaignOf(body: Record<string, unknown>): { key: CampaignKey, terms: CampaignTerms } {
  const problems: string[] = [];
  const read = memberReader<keyof CampaignKey>(body, problems);
  const key: CampaignKey = {
    chainId:      read('chainId',      chainIdIn, `a positive integer`),
    cometAddress: read('cometAddress', addressOf, `the address of a market`),
    season:       read('season',       seasonIn,  SEASON_FORM),
  };
  return { key, terms: campaignTermsOf(body, problems) };
}

export type { Campaign, CampaignAction, CampaignDates, CampaignKey, CampaignStage, CampaignTerms, RewardToken };
export {
  INSTANT_FORM,
  KEY_MEMBERS,
  MAX_SHOWN,
  TERM_MEMBERS,
  addressOf,
  campaignTermsOf,
  decimalPlaces,
  instantOf,
  invalidCampaign,
  newCampaignOf,
  noCampaign,
  overLimit,
  seasonOf,
  shownAt,
  stageAt,
};
