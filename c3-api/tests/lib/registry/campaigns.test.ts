import t from 'tap';

import type { Address } from '../../../lib/model/comet-registry.js';
import { isApiError } from '../../../src/http/errors.js';
import type { CampaignDates, CampaignKey } from '../../../src/registry/campaigns.js';
import { campaignTermsOf, instantOf, newCampaignOf, overLimit, seasonOf, shownAt, stageAt } from '../../../src/registry/campaigns.js';

/*
 * What a rewards campaign is, without a database: the body that creates or
 * changes one, its stage at an instant, and how many a market may show at
 * once. The routes and the schema are in tests/e2e/registry/campaigns.test.ts.
 */
const COMP = '0xc00e94Cb662C3520282E6f5717214004A7f26888';

const BODY = {
  action:             'supply_and_borrow',
  rewardTokenAddress: COMP,
  budget:             '9900',
  startsAt:           '2027-01-05T00:00:00Z',
  endsAt:             '2027-04-05T00:00:00Z',
  claimStartsAt:      null,
  claimEndsAt:        null,
};

// what the body is refused with: the message, and each problem it names
function refusalOf(
  body: Record<string, unknown>,
  read: (body: Record<string, unknown>) => unknown = campaignTermsOf,
): { code: string, message: string, problems: unknown } {
  try {
    read(body);
  } catch (error) {
    if (isApiError(error)) {
      return { code: error.code, message: error.message, problems: error.details?.problems };
    }
    throw error;
  }
  throw new Error('the body was taken');
}

t.test('the terms of a campaign are read in the one form they are kept in', async t => {
  t.same(campaignTermsOf({ ...BODY, reason: 'Season 1 on Ethereum USDC' }), {
    ...BODY,
    rewardTokenAddress: COMP.toLowerCase(),
    startsAt:           '2027-01-05T00:00:00.000Z',
    endsAt:             '2027-04-05T00:00:00.000Z',
  }, 'an address in lowercase, and an instant with its milliseconds');
  t.same(campaignTermsOf({ ...BODY, claimStartsAt: '2027-04-05T00:00:00Z', claimEndsAt: '2027-05-05T12:30:00.5Z' }).claimEndsAt,
    '2027-05-05T12:30:00.500Z', 'a claim window may open as the campaign ends');

  for (const [ typed, kept ] of [
    [ '9900', '9900' ], [ '9900.0', '9900' ], [ '9900.50', '9900.5' ], [ '100', '100' ], [ '0.05', '0.05' ], [ '0.000000000000000001', '0.000000000000000001' ],
    [ '999999999999999999', '999999999999999999' ],
  ] as const) {
    t.equal(campaignTermsOf({ ...BODY, budget: typed }).budget, kept, `${typed} tokens are kept as ${kept}`);
  }
});

t.test('a body is refused with every problem it has at once', async t => {
  t.same(refusalOf({}), {
    code:     'BAD_REQUEST',
    message:  'the campaign is invalid',
    problems: [
      'action must be one of supply, borrow, supply_and_borrow',
      'rewardTokenAddress must be the address of a token',
      'budget must be a decimal string above zero, such as "9900.5", with at most 18 digits before the point',
      'startsAt must be a time in UTC such as 2027-01-05T00:00:00Z',
      'endsAt must be a time in UTC such as 2027-01-05T00:00:00Z',
      'claimStartsAt must be null or a time in UTC such as 2027-01-05T00:00:00Z',
      'claimEndsAt must be null or a time in UTC such as 2027-01-05T00:00:00Z',
    ],
  }, 'every member is required, the claim window too: a change that left it out would drop it unsaid');

  for (const [ member, values ] of [
    [ 'action',             [ 'lend', 'Supply', null, 1 ] ],
    [ 'rewardTokenAddress', [ 'COMP', '0xc00e94', `${COMP}0`, null ] ],
    [ 'budget',             [ 9900, '0', '0.000', '-1', '+1', '1e3', '09900', '.5', '5.', '1,000', ' 1', '', '1'.repeat(19), null ] ],
    [ 'startsAt',           [ null, 1798761600, '2027-01-05', '2027-01-05T00:00Z', '2027-01-05T00:00:00', '2027-01-05T02:00:00+02:00', '2027-01-05 00:00:00Z' ] ],
    [ 'endsAt',             [ null, '2027-02-30T00:00:00Z', '2027-13-01T00:00:00Z', '2027-04-05T24:00:00Z', '2027-04-05T00:00:60Z' ] ],
  ] as const) {
    for (const value of values) {
      const { problems } = refusalOf({ ...BODY, [member]: value });
      t.match(problems, [ new RegExp(`^${member} must be `) ], `${JSON.stringify(value)} is no ${member}`);
      t.equal((problems as unknown[]).length, 1, 'and is the one problem named');
    }
  }
});

t.test('the dates of a campaign follow one another', async t => {
  for (const [ dates, problems ] of [
    [ { endsAt: BODY.startsAt }, [ 'startsAt must be before endsAt' ] ],
    [ { claimStartsAt: '2027-04-06T00:00:00Z' }, [ 'claimStartsAt and claimEndsAt must both be times or both be null' ] ],
    [ { claimEndsAt: '2027-04-06T00:00:00Z' }, [ 'claimStartsAt and claimEndsAt must both be times or both be null' ] ],
    [ { claimStartsAt: '2027-04-04T23:59:59.999Z', claimEndsAt: '2027-05-05T00:00:00Z' }, [ 'claimStartsAt cannot be before endsAt' ] ],
    [ { claimStartsAt: '2027-05-05T00:00:00Z', claimEndsAt: '2027-05-05T00:00:00Z' }, [ 'claimStartsAt must be before claimEndsAt' ] ],
    [ { endsAt: '2027-01-04T00:00:00Z', claimStartsAt: '2027-01-03T00:00:00Z', claimEndsAt: '2027-01-02T00:00:00Z' },
      [ 'startsAt must be before endsAt', 'claimStartsAt cannot be before endsAt', 'claimStartsAt must be before claimEndsAt' ] ],
  ] as const) {
    t.same(refusalOf({ ...BODY, ...dates }).problems, problems, `${JSON.stringify(dates)} is refused`);
  }
});

t.test('a body that creates a campaign says which it is, beside its terms', async t => {
  const USDC = '0xc3d688B66703497DAA19211EEdff47f25384cdc3';
  const NEW  = { chainId: 1, cometAddress: USDC, season: 1, ...BODY };
  t.same(newCampaignOf({ ...NEW, reason: 'Season 1 on Ethereum USDC' }), {
    key:   { chainId: 1, cometAddress: USDC.toLowerCase(), season: 1 },
    terms: campaignTermsOf(BODY),
  });
  t.equal(newCampaignOf({ ...NEW, season: 999 }).key.season, 999);

  const KEY = [
    'chainId must be a positive integer',
    'cometAddress must be the address of a market',
    'season must be a whole number from 1 to 999',
  ];
  t.same(refusalOf({}, newCampaignOf).problems, [ ...KEY, ...refusalOf({}).problems as string[] ], 'every problem of both is named at once');
  t.same(refusalOf({ ...BODY, endsAt: BODY.startsAt }, newCampaignOf).problems, KEY, 'and the order of its dates once each member is one');

  for (const [ member, values ] of [
    [ 'chainId',      [ '1', 0, -1, 1.5, 2 ** 53, null ] ],
    [ 'cometAddress', [ 'usdc', '0xc3d6', `${USDC}0`, null ] ],
    [ 'season',       [ '1', 0, -1, 1.5, 1000, null ] ],
  ] as const) {
    for (const value of values) {
      const { problems } = refusalOf({ ...NEW, [member]: value }, newCampaignOf);
      t.match(problems, [ new RegExp(`^${member} must be `) ], `${JSON.stringify(value)} is no ${member}`);
      t.equal((problems as unknown[]).length, 1, 'and is the one problem named');
    }
  }
});

t.test('a season has one spelling', async t => {
  t.same([ '1', '42', '999' ].map(seasonOf), [ 1, 42, 999 ]);
  for (const value of [ '0', '01', '1000', '-1', '1.0', '1e1', 'one', '' ]) {
    t.throws(() => seasonOf(value), { code: 'BAD_REQUEST', message: `${value} is not a season: a whole number from 1 to 999` }, `"${value}" is no season`);
  }
});

const DATES: CampaignDates = {
  startsAt:      '2027-01-05T00:00:00.000Z',
  endsAt:        '2027-04-05T00:00:00.000Z',
  claimStartsAt: '2027-04-12T00:00:00.000Z',
  claimEndsAt:   '2027-05-12T00:00:00.000Z',
};

t.test('each window of a campaign includes its start and excludes its end', async t => {
  for (const [ at, stage ] of [
    [ '2027-01-04T23:59:59.999Z', 'scheduled' ],
    [ '2027-01-05T00:00:00.000Z', 'live' ],
    [ '2027-04-04T23:59:59.999Z', 'live' ],
    [ '2027-04-05T00:00:00.000Z', 'awaiting_claim' ],
    [ '2027-04-11T23:59:59.999Z', 'awaiting_claim' ],
    [ '2027-04-12T00:00:00.000Z', 'claim' ],
    [ '2027-05-11T23:59:59.999Z', 'claim' ],
    [ '2027-05-12T00:00:00.000Z', 'ended' ],
  ] as const) {
    t.equal(stageAt(DATES, at), stage, `at ${at} it is ${stage}`);
  }
  t.equal(stageAt({ ...DATES, claimStartsAt: null, claimEndsAt: null }, '2030-01-01T00:00:00.000Z'), 'awaiting_claim',
    'one whose claim window is not known yet waits for it');
  t.equal(stageAt({ ...DATES, claimStartsAt: DATES.endsAt }, DATES.endsAt), 'claim', 'and one whose window opens as it ends goes straight on to it');

  t.same(shownAt(DATES, '2027-01-05T00:00:00.000Z'), { stage: 'live', startsAt: DATES.startsAt, endsAt: DATES.endsAt }, 'what is shown has the dates of its stage');
  t.same(shownAt(DATES, '2027-04-12T00:00:00.000Z'), { stage: 'claim', startsAt: DATES.claimStartsAt, endsAt: DATES.claimEndsAt });
  for (const at of [ '2027-01-04T00:00:00.000Z', '2027-04-05T00:00:00.000Z', '2027-05-12T00:00:00.000Z' ]) {
    t.equal(shownAt(DATES, at), null, `and nothing is shown at ${at}`);
  }
});

t.test('the instants a query and a body name are read alike', async t => {
  t.equal(instantOf('2027-04-06T00:00:00Z'), '2027-04-06T00:00:00.000Z');
  t.equal(instantOf('2028-02-29T23:59:59.999Z'), '2028-02-29T23:59:59.999Z', 'a leap day is one');
  t.equal(instantOf('2027-02-29T00:00:00Z'), undefined, 'and a day its month does not have is none');
});

t.test('a market shows three campaigns at once, and the first instant of a fourth is named', async t => {
  const day = (n: number) => `2027-01-${String(n).padStart(2, '0')}T00:00:00.000Z`;
  const campaign = (season: number, from: number, until: number, claim?: [ number, number ]): CampaignKey & CampaignDates => ({
    chainId:       1,
    cometAddress:  '0xc3d688b66703497daa19211eedff47f25384cdc3' as Address,
    season,
    startsAt:      day(from),
    endsAt:        day(until),
    claimStartsAt: claim === undefined ? null : day(claim[0]),
    claimEndsAt:   claim === undefined ? null : day(claim[1]),
  });
  const three = [ campaign(1, 1, 10), campaign(2, 2, 10), campaign(3, 3, 10) ];

  t.equal(overLimit([]), null);
  t.equal(overLimit(three), null, 'three at once are shown');
  t.same(overLimit([ campaign(4, 9, 20), ...three ]), { at: day(9), seasons: [ 1, 2, 3, 4 ] }, 'a fourth is over from its start');
  t.same(overLimit([ campaign(4, 1, 20), ...three ]), { at: day(3), seasons: [ 1, 2, 3, 4 ] }, 'or from the start of the last of the others');
  t.equal(overLimit([ campaign(4, 10, 20), ...three ]), null, 'one that starts as they end is not');
  t.same(overLimit([ campaign(4, 11, 20, [ 20, 30 ]), campaign(5, 1, 2, [ 25, 28 ]), campaign(6, 21, 29), campaign(7, 22, 26) ]),
    { at: day(25), seasons: [ 4, 5, 6, 7 ] }, 'a claim window counts as the campaign does');
});
