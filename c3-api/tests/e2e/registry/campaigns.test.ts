import t, { Test } from 'tap';

import { randomUUID } from 'node:crypto';

import { createTestHarness } from 'wrangler';

import C3Api from '../../../entrypoint.js';
import type { Env } from '../../../entrypoint.js';
import type { NetworkV1 } from '../../../lib/model/comet-registry.js';
import { sha256Hex } from '../../../src/http/bearer-auth.js';
import { readShownCampaigns } from '../../../src/registry/campaign-repository.js';
import type { Campaign, CampaignStage } from '../../../src/registry/campaigns.js';

import { applyMigration, applyMigrations, foreignKeyViolations, insertRow } from '../../util/d1.js';
import type { Row } from '../../util/d1.js';
import { activateSeeded, loadRegistrySnapshotFixture, seedCandidate } from '../../util/registry-fixture.js';
import { registryWorker } from '../../util/registry-worker.js';
import { makeTestEnv } from '../../util/test-env.js';

import '../../../shim/node-self.js';

/*
 * Rewards campaigns, through the real worker in workerd over local D1: an
 * administrator creates, changes and deletes one, the public read answers the
 * ones the site shows now, and migration 0014 holds what it says of them in
 * the database. The rules of a campaign's body and dates are in
 * tests/lib/registry/campaigns.test.ts, the price's in merkl-prices.test.ts,
 * and which role each route takes in security.test.ts.
 */
const ADMIN_TOKEN = 'registry-admin-token-for-tests';
const ADMIN_ACTOR = 'test-admin';

const server = createTestHarness({
  workers: [ registryWorker({
    COMET_REGISTRY_ADMIN_TOKENS: JSON.stringify([ { name: ADMIN_ACTOR, sha256: await sha256Hex(ADMIN_TOKEN), role: 'admin', notAfter: null } ]),
  }) ],
});

t.before(async () => {
  await server.listen();
});
t.teardown(() => server.close());

const snapshot = loadRegistrySnapshotFixture();

// a fresh database with every migration, or with those up to `through`
async function freshDatabase({ through }: { through?: string } = {}): Promise<D1Database> {
  await server.reset();
  const { APP_DB } = await server.getWorker<Env>().getEnv();
  await applyMigrations(APP_DB, undefined, through === undefined ? {} : { through });
  return APP_DB;
}

// switches on a version of the fixture, or of the networks given; a second one needs an id of its own
async function switchOn(
  db: D1Database,
  { networks = snapshot.networks, versionId }: { networks?: NetworkV1[], versionId?: string } = {},
): Promise<void> {
  const seeded = await seedCandidate(db, { ...snapshot, networks }, versionId === undefined ? {} : { versionId });
  await activateSeeded(db, seeded.versionId);
}

// a fresh database with the fixture active
async function freshActive(migrated: { through?: string } = {}): Promise<{ db: D1Database }> {
  const db = await freshDatabase(migrated);
  await switchOn(db);
  return { db };
}

async function count(db: D1Database, table: string): Promise<number> {
  return await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>('n') ?? 0;
}

type Answer<T> = { status: number, header: (name: string) => string | null, body: T };

// requests carry the administrative token unless they are given headers of their own
const AUTH = { 'Authorization': `Bearer ${ADMIN_TOKEN}` };
const send = async <T>(method: string, target: string, body?: unknown, headers: Record<string, string> = AUTH): Promise<Answer<T>> => {
  const response = await server.fetch(target, body === undefined ? { method, headers } : {
    method,
    headers: { ...headers, 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, header: name => response.headers.get(name), body: (text === '' ? null : JSON.parse(text)) as T };
};
const admin = { send, read: <T>(target: string, headers?: Record<string, string>) => send<T>('GET', target, undefined, headers) };

function failingDatabase(message: string): D1Database {
  const fail = () => { throw new Error(message); };
  return { prepare: fail, batch: fail, exec: fail, dump: fail } as unknown as D1Database;
}

const mainnet  = snapshot.networks.find(network => network.chainId === 1)!;
const comet    = (key: string) => mainnet.markets.find(market => market.deploymentKey === key)!.contracts.comet!;

const USDC = comet('usdc');
const WETH = comet('weth');
const COMP = '0xc00e94cb662c3520282e6f5717214004a7f26888';

const COMP_TOKEN = { address: COMP, symbol: 'COMP', decimals: 18 };

const CAMPAIGNS = '/registry/v1/admin/campaigns';
const PUBLIC    = '/registry/v1/campaigns';
const path      = (season: number | string, market: string = USDC, chainId: number | string = 1) =>
  `/registry/v1/admin/networks/${chainId}/markets/${market}/campaigns/${season}`;

const BODY = {
  action:             'supply_and_borrow',
  rewardTokenAddress: COMP,
  budget:             '9900',
  startsAt:           '2027-01-05T00:00:00Z',
  endsAt:             '2027-04-05T00:00:00Z',
  claimStartsAt:      null as string | null,
  claimEndsAt:        null as string | null,
  reason:             'Season 1 on Ethereum USDC',
};

// a campaign as an administrative route answers it, and what else the answer to a put says
type Stored  = Campaign & { stage: CampaignStage, updatedAt: string, updatedBy: string };
type Changed = Stored & { changed: boolean };
type Detail = {
  campaign: Stored | null,
  changes:  Array<{ kind: string, campaign: Campaign | null, actor: string, reason: string, createdAt: string }>,
};
type Refused = { error: { code: string, message: string, details?: Record<string, unknown> } };

const create = <T = Stored>(season: number | string, body: Record<string, unknown> = {}, market: string = USDC, chainId: number | string = 1): Promise<Answer<T>> =>
  admin.send<T>('POST', CAMPAIGNS, { chainId, cometAddress: market, season, ...BODY, ...body });
const put = <T = Changed>(season: number | string, body: Record<string, unknown> = {}, market?: string, chainId?: number | string): Promise<Answer<T>> =>
  admin.send<T>('PUT', path(season, market, chainId), { ...BODY, ...body });
const drop = <T = { changed: boolean }>(season: number | string, body: unknown = { reason: 'not this season' }, market?: string): Promise<Answer<T>> =>
  admin.send<T>('DELETE', path(season, market), body);

// an instant so many minutes from now, on the second
const NOW     = Math.floor(Date.now() / 1000) * 1000;
const minutes = (n: number) => new Date(NOW + n * 60_000).toISOString();

/*
 * Merkl, as the worker asks it: the harness sends a worker's requests out
 * through the host's own fetch, which this stands in for, for the whole file,
 * so no test asks Merkl itself. A test says what it answers.
 */
let merkl: (asked: URL) => Response = () => new Response(null, { status: 500 });
let askedOfMerkl: string[] = [];
const hostFetch = globalThis.fetch;
globalThis.fetch = (async (input: Request | string, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== 'https://api.merkl.xyz') {
    return hostFetch(input, init);
  }
  askedOfMerkl.push(`${url.pathname}${url.search}`);
  return merkl(url);
}) as typeof globalThis.fetch;
t.teardown(() => { globalThis.fetch = hostFetch; });
t.beforeEach(() => {
  askedOfMerkl = [];
  merkl = () => new Response(null, { status: 500 });
});

const pricedAt = (price: number) => (asked: URL) => Response.json([ {
  chainId:   Number(asked.searchParams.get('chainId')),
  address:   asked.searchParams.get('address'),
  price,
  updatedAt: Math.floor(Date.now() / 1000),
} ]);

t.test('a campaign is created, changed and deleted, each change with who made it and why', async t => {
  const { db } = await freshActive();

  const first = await create(1);
  t.equal(first.status, 201);
  const { updatedAt, stage, ...written } = first.body;
  t.same(written, {
    chainId:       1,
    cometAddress:  USDC,
    season:        1,
    action:        'supply_and_borrow',
    rewardToken:   COMP_TOKEN,
    budget:        '9900',
    startsAt:      '2027-01-05T00:00:00.000Z',
    endsAt:        '2027-04-05T00:00:00.000Z',
    claimStartsAt: null,
    claimEndsAt:   null,
    updatedBy:     ADMIN_ACTOR,
  }, 'the campaign is answered as stored, with its reward token as the active version holds it');
  t.match(updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  t.equal(typeof(stage), 'string', 'and its stage now');

  // the same campaign, typed another way
  const again = await put(1, { rewardTokenAddress: '0xc00e94Cb662C3520282E6f5717214004A7f26888', budget: '9900.00', startsAt: '2027-01-05T00:00:00.000Z', reason: 'sent again' },
    '0xc3d688B66703497DAA19211EEdff47f25384cdc3');
  t.same(again.body, { ...first.body, changed: false }, 'the same campaign sent again changes nothing');
  t.equal(await count(db, 'rewards_campaign_changes'), 1, 'and is not recorded');

  const claim    = { claimStartsAt: '2027-04-12T00:00:00Z', claimEndsAt: '2027-05-12T00:00:00Z' };
  const replaced = await put(1, { ...claim, reason: 'the claim window is known' });
  t.same([ replaced.status, replaced.body.changed, replaced.body.claimStartsAt, replaced.body.claimEndsAt ],
    [ 200, true, '2027-04-12T00:00:00.000Z', '2027-05-12T00:00:00.000Z' ], 'a put with a claim window replaces the campaign');

  const detail = await admin.read<Detail>(path(1));
  t.equal(detail.status, 200);
  const { changed, ...inForce } = replaced.body;
  t.same(detail.body.campaign, inForce, 'the campaign is the last one put');
  t.same(detail.body.changes.map(({ kind, campaign, actor, reason }) => [ kind, campaign?.claimStartsAt, actor, reason ]), [
    [ 'update', '2027-04-12T00:00:00.000Z', ADMIN_ACTOR, 'the claim window is known' ],
    [ 'create', null,                       ADMIN_ACTOR, 'Season 1 on Ethereum USDC' ],
  ], 'with the changes that led to it, newest first');
  t.equal(detail.body.changes[1]!.createdAt, updatedAt);

  const deleted = await drop(1);
  t.same([ deleted.status, deleted.body ], [ 200, { chainId: 1, cometAddress: USDC, season: 1, changed: true } ]);
  t.same((await drop(1)).body, { chainId: 1, cometAddress: USDC, season: 1, changed: false }, 'deleting it again changes nothing');
  t.same((await admin.read<{ campaigns: unknown[] }>(CAMPAIGNS)).body.campaigns, [], 'and it is listed no more');
  const history = async () => {
    const { campaign, changes } = (await admin.read<Detail>(path(1))).body;
    return [ campaign === null, changes.map(({ kind, campaign, reason }) => [ kind, campaign === null, reason ]) ];
  };
  const CHANGES = [
    [ 'delete', true,  'not this season' ],
    [ 'update', false, 'the claim window is known' ],
    [ 'create', false, 'Season 1 on Ethereum USDC' ],
  ];
  t.same(await history(), [ true, CHANGES ], 'its season has no campaign, and keeps its history');

  t.equal((await create(1, { ...claim, reason: 'back on the calendar' })).status, 201, 'a campaign deleted can be created again');
  t.same(await history(), [ false, [ [ 'create', false, 'back on the calendar' ], ...CHANGES ] ], 'which its history goes on with');
  t.equal(await count(db, 'rewards_campaign_changes'), 4);
  t.same(await foreignKeyViolations(db), [], 'no foreign key violations');
});

/*
 * Creating a campaign and changing one are two requests, so neither does the
 * other's work by mistake: a season typed wrong in a new campaign cannot
 * replace the one of that season, nor can a change bring back one deleted.
 */
t.test('a campaign is created where there is none, and changed where there is one', async t => {
  const { db } = await freshActive();
  const NONE    = [ 404, 'NOT_FOUND', `season 1 has no campaign on ${USDC} on chain 1` ];
  const outcome = ({ status, body: { error } }: Answer<Refused>) => [ status, error.code, error.message ];
  t.same(outcome(await put<Refused>(1)), NONE, 'a put creates none');
  t.equal(await count(db, 'rewards_campaign_changes'), 0);

  await create(1);
  for (const [ what, body ] of [ [ 'another campaign', { budget: '100' } ], [ 'the same one', {} ] ] as const) {
    const refused = await create<Refused>(1, body);
    t.same(outcome(refused), [ 409, 'CONFLICT', `season 1 already has a campaign on ${USDC} on chain 1; nothing was written` ],
      `${what} is not created over it`);
    t.same(refused.body.error.details, { code: 'CAMPAIGN_EXISTS' });
  }
  t.equal((await admin.read<Detail>(path(1))).body.campaign?.budget, '9900', 'and it stays as it was');

  t.equal((await create(2)).status, 201, 'the market has another in another season');
  t.equal((await create(1, {}, WETH)).status, 201, 'and another market its own in the same one');

  await drop(1);
  t.same(outcome(await put<Refused>(1)), NONE, 'one that was deleted is not there to change');
  t.equal(await count(db, 'rewards_campaign_changes'), 4, 'and no refusal is recorded');
});

t.test('of two requests sent together for one campaign, one is written', async t => {
  const { db } = await freshActive();
  const created = await Promise.all([ create(1), create(1) ]);
  t.same(created.map(({ status }) => status).sort(), [ 201, 409 ], 'one creates it, and the other finds it there');
  const changed = await Promise.all([ put(1, { budget: '100' }), put(1, { budget: '100' }) ]);
  t.same(changed.map(({ status }) => status), [ 200, 200 ]);
  t.same(changed.map(({ body }) => body.changed).sort(), [ false, true ], 'one changes it, and the other finds it so');
  t.equal(await count(db, 'rewards_campaign_changes'), 2);
});

t.test('a campaign is of a market and a token of the active version', async t => {
  const db = await freshDatabase();
  const inactive = await create<Refused>(1);
  t.same([ inactive.status, inactive.body.error.code ], [ 503, 'REGISTRY_NOT_ACTIVE' ], 'without one, there is no market to create a campaign on');
  await switchOn(db);

  const elsewhere = snapshot.networks.find(network => network.chainId === 8453)!.markets[0]!.rewardAsset!.token.address;
  const base      = mainnet.markets.find(market => market.deploymentKey === 'usdc')!.baseAsset.token;
  const refusals  = async (write: (...asked: Parameters<typeof create>) => Promise<Answer<Refused>>, verb: string) => {
    for (const [ what, answer, message ] of [
      [ 'a chain it does not hold',           await write(1, {}, USDC, 10),   'chain 10 is not part of the active registry' ],
      [ 'an address that is no market of it', await write(1, {}, COMP),       `${COMP} is not a market of the active registry on chain 1` ],
      [ 'a market it holds on another chain', await write(1, {}, USDC, 8453), `${USDC} is not a market of the active registry on chain 8453` ],
    ] as const) {
      t.same([ answer.status, answer.body.error.code, answer.body.error.message ], [ 404, 'NOT_FOUND', message ], `${verb}: ${what} is not found`);
    }
    const unknown = await write(1, { rewardTokenAddress: elsewhere });
    t.same([ unknown.status, unknown.body.error.code, unknown.body.error.message, unknown.body.error.details ],
      [ 422, 'UNPROCESSABLE', `${elsewhere} is not a token of the active registry on chain 1`, { code: 'CAMPAIGN_TOKEN_UNKNOWN' } ],
      `${verb}: a token of another chain is refused`);
    const finer = await write(1, { rewardTokenAddress: base.address, budget: '1.0000001' });
    t.same([ finer.status, finer.body.error.details ], [ 400, { problems: [ 'budget must have at most 6 decimal places, as USDC has' ] } ],
      `${verb}: and so is a budget no amount of the token can be`);
  };

  await refusals(create<Refused>, 'POST');
  t.same((await create(1, { rewardTokenAddress: base.address, budget: '1.000001' })).body.rewardToken,
    { address: base.address, symbol: base.symbol, decimals: base.decimals }, 'any token of the chain is one, a base token too');
  await refusals(put<Refused>, 'PUT');
  t.equal(await count(db, 'rewards_campaign_changes'), 1, 'no refusal is recorded');
});

t.test('a request that is no campaign is refused before anything is read', async t => {
  const { db } = await freshActive();
  const refused = async (answer: Promise<Answer<Refused>>, message: string | RegExp) => {
    const { status, body } = await answer;
    t.same([ status, body.error.code ], [ 400, 'BAD_REQUEST' ]);
    t.match(body.error.message, message);
    return body.error.details;
  };

  const TERMS = [
    'action must be one of supply, borrow, supply_and_borrow',
    'budget must be a decimal string above zero, such as "9900.5", with at most 18 digits before the point',
  ];
  t.same(await refused(create('1', { action: 'lend', budget: '-1' }, 'usdc', '1'), 'the campaign is invalid'), { problems: [
    'chainId must be a positive integer',
    'cometAddress must be the address of a market',
    'season must be a whole number from 1 to 999',
    ...TERMS,
  ] }, 'with every problem of its body');
  t.same(await refused(put(1, { action: 'lend', budget: '-1' }), 'the campaign is invalid'), { problems: TERMS });
  await refused(create(1, { usd: '164000' }), 'unexpected properties: usd');
  await refused(create(1, { reason: ' ' }), /a non-empty reason/);
  await refused(put(1, { season: 1 }), 'unexpected properties: season');
  await refused(put(1, { reason: ' ' }), /a non-empty reason/);
  await refused(put('01'), '01 is not a season: a whole number from 1 to 999');
  await refused(put(1000), '1000 is not a season');
  await refused(put(1, {}, '0xc3d6'), '0xc3d6 is not an address');
  await refused(put(1, {}, USDC, '01'), '01 is not a chain id');
  await refused(drop(1, {}), /a non-empty reason/);
  await refused(drop(1, { reason: 'x', season: 1 }), 'unexpected properties: season');
  await refused(admin.read(path('one')), 'one is not a season');
  await refused(admin.read(`${CAMPAIGNS}?at=2027-04-06`), 'at must be a time in UTC such as 2027-01-05T00:00:00Z');
  t.equal(await count(db, 'rewards_campaign_changes'), 0, 'and nothing is written');

  const none = await admin.read<Refused>(path(1));
  t.same([ none.status, none.body.error.message ], [ 404, `season 1 has no campaign on ${USDC} on chain 1` ], 'a season nobody put a campaign on is not found');
  const allowed = async (method: string, target: string) => {
    const { status, header } = await admin.send(method, target, {});
    return [ status, header('allow') ];
  };
  t.same(await allowed('POST', path(1)),   [ 405, 'GET, PUT, DELETE, OPTIONS' ]);
  t.same(await allowed('PUT',  CAMPAIGNS), [ 405, 'GET, POST, OPTIONS' ]);
});

/*
 * A market shows three campaigns at once, whichever windows they are in, and
 * a write that would show a fourth is refused whole, naming the first instant
 * it would and the seasons shown then.
 */
t.test('a fourth campaign shown at once is refused, and named', async t => {
  const { db } = await freshActive();
  const dates = (startsAt: string, endsAt: string, claimStartsAt: string | null = null, claimEndsAt: string | null = null) => ({ startsAt, endsAt, claimStartsAt, claimEndsAt });
  t.equal((await create(1, dates('2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z', '2027-03-01T00:00:00Z', '2027-04-01T00:00:00Z'))).status, 201);
  t.equal((await create(2, dates('2027-02-01T00:00:00Z', '2027-05-01T00:00:00Z'))).status, 201);
  t.equal((await create(3, dates('2027-02-15T00:00:00Z', '2027-05-01T00:00:00Z'))).status, 201);

  const FOURTH  = dates('2027-02-20T00:00:00Z', '2027-03-15T00:00:00Z');
  const refused = await create<Refused>(4, FOURTH);
  t.same([ refused.status, refused.body.error.code, refused.body.error.details ], [ 409, 'CONFLICT', {
    code:    'CAMPAIGN_LIMIT_EXCEEDED',
    at:      '2027-03-01T00:00:00.000Z',
    seasons: [ 1, 2, 3, 4 ],
  } ], 'one shown while the first season is claimed is the fourth');
  t.equal(refused.body.error.message, 'the market would show more than 3 campaigns at once; nothing was written');
  t.equal(await count(db, 'rewards_campaign_changes'), 3);

  t.equal((await create(4, FOURTH, WETH)).status, 201, 'another market shows its own');
  t.equal((await create(4, dates('2027-02-20T00:00:00Z', '2027-03-01T00:00:00Z'))).status, 201, 'and one that ends as the claim opens is not');
  t.same((await put<Refused>(4, FOURTH)).body.error.details, refused.body.error.details, 'moving it back is refused as creating it was');
  t.equal((await admin.read<Detail>(path(4))).body.campaign?.endsAt, '2027-03-01T00:00:00.000Z', 'and leaves it as it was');
  t.equal((await drop(2)).body.changed, true);
  t.equal((await put(4, FOURTH)).status, 200, 'until one of the others is gone');

  const together = await Promise.all([ 5, 6 ].map(season => create(season, dates('2027-02-20T00:00:00Z', '2027-02-25T00:00:00Z'))));
  t.same(together.map(({ status }) => status).sort(), [ 201, 409 ], 'of two that each fit alone and not together, one is taken');
});

t.test('the list has every campaign, with its stage at the instant asked about', async t => {
  await freshActive();
  await create(1, { claimStartsAt: '2027-04-12T00:00:00Z', claimEndsAt: '2027-05-12T00:00:00Z' });
  await create(2, { startsAt: '2027-04-05T00:00:00Z', endsAt: '2027-07-04T00:00:00Z' });
  await create(1, { budget: '500.5', action: 'borrow' }, WETH);

  const at = async (instant: string) => {
    const { status, body } = await admin.read<{ at: string, campaigns: Stored[] }>(`${CAMPAIGNS}?at=${instant}`);
    t.equal(status, 200);
    t.equal(body.at, new Date(instant).toISOString(), 'the answer names the instant');
    return body.campaigns.map(({ cometAddress, season, stage }) => `${cometAddress === USDC ? 'usdc' : 'weth'} ${season} ${stage}`);
  };
  t.same(await at('2026-12-31T00:00:00Z'), [ 'usdc 2 scheduled', 'weth 1 scheduled', 'usdc 1 scheduled' ],
    'by when they start, newest first, and then by market');
  t.same(await at('2027-01-05T00:00:00Z'), [ 'usdc 2 scheduled', 'weth 1 live', 'usdc 1 live' ]);
  t.same(await at('2027-04-05T00:00:00Z'), [ 'usdc 2 live', 'weth 1 awaiting_claim', 'usdc 1 awaiting_claim' ]);
  t.same(await at('2027-04-12T00:00:00Z'), [ 'usdc 2 live', 'weth 1 awaiting_claim', 'usdc 1 claim' ]);
  t.same(await at('2027-07-04T00:00:00Z'), [ 'usdc 2 awaiting_claim', 'weth 1 awaiting_claim', 'usdc 1 ended' ]);

  const before = new Date().toISOString();
  const now    = (await admin.read<{ at: string }>(CAMPAIGNS)).body.at;
  t.ok(before <= now && now <= new Date().toISOString(), 'asked about none, it is of now');
});

t.test('a campaign outlives a version that drops its market', async t => {
  const { db } = await freshActive();
  await create(1);
  await switchOn(db, {
    versionId: randomUUID(),
    networks:  snapshot.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      markets: network.markets.filter(market => market.deploymentKey !== 'usdc').map((market, index) => ({ ...market, isDefault: index === 0 })),
    }),
  });

  t.equal((await admin.read<{ campaigns: unknown[] }>(CAMPAIGNS)).body.campaigns.length, 1, 'it is kept, and listed');
  t.equal((await put<Refused>(1, { budget: '1' })).status, 404, 'though it cannot be changed');
  t.equal((await drop(1)).body.changed, true, 'and it can be deleted');
});

/*
 * What the site reads: the campaigns shown now, each with the dates of the
 * stage it is in, and nothing of one that is not.
 */
t.test('the public read answers the campaigns shown now, the one that ends first at the head', async t => {
  await freshActive();
  merkl = pricedAt(9.42005135);
  t.equal((await admin.read<{ campaigns: unknown[] }>(PUBLIC, {})).body.campaigns.length, 0);
  t.same(askedOfMerkl, [], 'with no campaign there is no price to ask for');

  await create(1, { startsAt: minutes(-90), endsAt: minutes(-60), claimStartsAt: minutes(-30), claimEndsAt: minutes(30) });
  await create(2, { startsAt: minutes(-10), endsAt: minutes(60), claimStartsAt: minutes(70), claimEndsAt: minutes(80), budget: '12000', action: 'supply' });
  await create(1, { startsAt: minutes(-10), endsAt: minutes(60), budget: '0.5' }, WETH);
  await create(3, { startsAt: minutes(10), endsAt: minutes(20) });
  await create(4, { startsAt: minutes(-20), endsAt: minutes(-10) });
  await create(5, { startsAt: minutes(-90), endsAt: minutes(-60), claimStartsAt: minutes(-50), claimEndsAt: minutes(-40) });

  const shown = await admin.read<{ campaigns: Array<Record<string, unknown>> }>(PUBLIC, {});
  t.equal(shown.status, 200, 'no token is asked for');
  t.same(shown.body, { campaigns: [
    {
      chainId: 1, cometAddress: USDC, season: 1, stage: 'claim', action: 'supply_and_borrow', rewardToken: COMP_TOKEN,
      budget: { amount: '9900', usd: '93258.51' }, startsAt: minutes(-30), endsAt: minutes(30),
    },
    {
      chainId: 1, cometAddress: WETH, season: 1, stage: 'live', action: 'supply_and_borrow', rewardToken: COMP_TOKEN,
      budget: { amount: '0.5', usd: '4.71' }, startsAt: minutes(-10), endsAt: minutes(60),
    },
    {
      chainId: 1, cometAddress: USDC, season: 2, stage: 'live', action: 'supply', rewardToken: COMP_TOKEN,
      budget: { amount: '12000', usd: '113040.62' }, startsAt: minutes(-10), endsAt: minutes(60),
    },
  ] }, 'neither one to come, nor one between its windows, nor one that has ended is told');
  t.same(askedOfMerkl, [ `/v4/tokens?chainId=1&address=${COMP}` ], 'one reward token is priced once, whatever its campaigns');

  t.equal(shown.header('cache-control'), 'public, max-age=60');
  t.equal(shown.header('access-control-allow-origin'), '*', 'a browser on any site may read it');
  t.equal(shown.header('x-registry-version'), null, 'and it names no registry version, being part of none');

  t.equal((await admin.send('HEAD', PUBLIC, undefined, {})).status, 200);
  const posted = await admin.send<Refused>('POST', PUBLIC, {}, {});
  t.same([ posted.status, posted.header('allow') ], [ 405, 'GET, HEAD, OPTIONS' ]);
});

t.test('a budget without a price is answered alone', async t => {
  await freshActive();
  const WBTC = mainnet.markets.find(market => market.deploymentKey === 'wbtc')!.baseAsset.token.address;
  await create(1, { startsAt: minutes(-10), endsAt: minutes(60) });
  await create(2, { startsAt: minutes(-10), endsAt: minutes(70), rewardTokenAddress: WBTC, budget: '2' });

  const usd = async () => {
    const { status, body } = await admin.read<{ campaigns: Array<{ budget: { amount: string, usd: string | null } }> }>(PUBLIC, {});
    t.equal(status, 200, 'the campaigns are answered');
    return body.campaigns.map(({ budget }) => [ budget.amount, budget.usd ]);
  };
  server.clearLogs();
  t.same(await usd(), [ [ '9900', null ], [ '2', null ] ], 'while Merkl fails, with no value');
  const logged = server.getLogs().map(line => line.message).join('\n');
  t.match(logged, /reward token price not read/, 'which the log says');
  t.match(logged, /Merkl answered 500/, 'with why');

  merkl = asked => asked.searchParams.get('address') === COMP ? pricedAt(10)(asked) : Response.json([]);
  t.same(await usd(), [ [ '9900', '99000.0' ], [ '2', null ] ], 'and a token Merkl does not list takes no other\'s value with it');
});

t.test('a database without the campaigns, or out of reach, is a 503', async t => {
  await freshActive({ through: '0013' });
  for (const answer of [
    await admin.read<Refused>(PUBLIC, {}),
    await admin.read<Refused>(CAMPAIGNS),
    await admin.read<Refused>(path(1)),
    await create<Refused>(1),
    await put<Refused>(1),
    await drop<Refused>(1),
  ]) {
    t.same([ answer.status, answer.body.error.code ], [ 503, 'UPSTREAM_UNAVAILABLE' ]);
    t.match(answer.body.error.message, /apply the D1 migrations/, 'before its migration, which the answer names');
  }

  const outage = await C3Api.fetch(
    new Request(`https://api.test.local${PUBLIC}`),
    makeTestEnv({ APP_DB: failingDatabase('D1_ERROR: Network connection lost.') }),
  );
  t.equal(outage.status, 503, 'and while the database does not answer, so that the site shows no banner');
});

/*
 * What migration 0014 holds in the database itself, whoever writes to it.
 */
const change = (overrides: Row = {}): Row => ({
  id:                    randomUUID(),
  chain_id:              1,
  comet_address:         USDC,
  season:                1,
  kind:                  'create',
  action:                'supply',
  reward_token_address:  COMP,
  reward_token_symbol:   'COMP',
  reward_token_decimals: 18,
  budget:                '9900',
  starts_at:             '2027-01-05T00:00:00.000Z',
  ends_at:               '2027-04-05T00:00:00.000Z',
  claim_starts_at:       null,
  claim_ends_at:         null,
  actor:                 'alice',
  reason:                'for a test',
  created_at:            '2026-12-28T00:00:00.000Z',
  ...overrides,
});

const DELETED: Row = {
  kind: 'delete', action: null, reward_token_address: null, reward_token_symbol: null, reward_token_decimals: null,
  budget: null, starts_at: null, ends_at: null, claim_starts_at: null, claim_ends_at: null,
};

const insert = (db: D1Database, overrides: Row = {}) => insertRow(db, 'rewards_campaign_changes', change(overrides));

t.test('the schema takes a campaign whole, or none of it', async t => {
  const db = await freshDatabase();
  const refused = async (overrides: Row, what: string) => {
    await t.rejects(() => insert(db, overrides), { message: /CHECK constraint failed|cannot store/ }, `${what} is refused`);
  };
  for (const column of [ 'action', 'reward_token_address', 'reward_token_symbol', 'reward_token_decimals', 'budget', 'starts_at', 'ends_at' ]) {
    await refused({ [column]: null }, `a new campaign without its ${column}`);
    await refused({ kind: 'update', [column]: null }, `a change to one without its ${column}`);
    await refused({ ...DELETED, [column]: change()[column]! }, `a delete with a ${column}`);
  }
  await refused({ ...DELETED, claim_starts_at: '2027-04-05T00:00:00.000Z', claim_ends_at: '2027-05-05T00:00:00.000Z' }, 'a delete with a claim window');
  await refused({ kind: 'move' }, 'another kind of change');
  await refused({ season: 0 }, 'a season before the first');
  await refused({ season: 1000 }, 'one past the last');
  await refused({ action: 'lend' }, 'an action the site has no word for');
  await refused({ comet_address: USDC.toUpperCase() }, 'an address in another case');
  for (const budget of [ '9,900', '-1', '1e3', '.5', '5.', '1.2.3', '.', '' ]) {
    await refused({ budget }, `a budget written "${budget}"`);
  }
  await refused({ reason: ' ' }, 'a change without a reason');

  await refused({ ends_at: change().starts_at! }, 'a campaign that ends as it starts');
  await refused({ claim_starts_at: '2027-04-05T00:00:00.000Z' }, 'a claim window without its end');
  await refused({ claim_starts_at: '2027-04-04T23:59:59.999Z', claim_ends_at: '2027-05-05T00:00:00.000Z' }, 'one that opens before the campaign ends');
  await refused({ claim_starts_at: '2027-05-05T00:00:00.000Z', claim_ends_at: '2027-05-05T00:00:00.000Z' }, 'one that closes as it opens');
  for (const instant of [ '2027-01-05T00:00:00Z', '2027-01-05', '2027-02-30T00:00:00.000Z', '1798761600', 'tomorrow' ]) {
    await refused({ starts_at: instant }, `an instant written ${instant}`);
  }
  t.equal(await count(db, 'rewards_campaign_changes'), 0);

  await insert(db, { starts_at: '2027-01-05T23:59:59.999Z', claim_starts_at: '2027-04-05T00:00:00.000Z', claim_ends_at: '2027-04-05T00:00:00.001Z' });
  t.equal(await count(db, 'rewards_campaigns'), 1, 'while a whole one is taken');
});

t.test('changes are only ever added, and the newest of a season is what is in force', async t => {
  const db = await freshDatabase();
  const APPEND_ONLY = { message: /rewards campaign changes are append-only/ };
  const first = change();
  await insertRow(db, 'rewards_campaign_changes', first);
  // written later under an earlier time, as a Worker's clock can have it
  await insert(db, { kind: 'update', budget: '100', created_at: '2026-12-27T00:00:00.000Z' });
  await insert(db, { season: 2, budget: '200' });
  const inForce = async () => ((await db.prepare(`SELECT season, budget FROM rewards_campaigns ORDER BY season`).all()).results ?? []);
  t.same(await inForce(), [ { season: 1, budget: '100' }, { season: 2, budget: '200' } ], 'in the order they were written, not that of their times');

  await t.rejects(() => db.prepare(`UPDATE rewards_campaign_changes SET budget = '1'`).run(), APPEND_ONLY);
  await t.rejects(() => db.prepare(`DELETE FROM rewards_campaign_changes`).run(), APPEND_ONLY);
  await t.rejects(() => insertRow(db, 'rewards_campaign_changes', { ...first, budget: '1' }, 'INSERT OR REPLACE'), APPEND_ONLY, 'a change is not replaced by its id');
  for (const rowid of [ 1, 0, -1, 99 ]) {
    await t.rejects(() => insertRow(db, 'rewards_campaign_changes', { rowid, ...change({ budget: '1' }) }, 'INSERT OR REPLACE'), APPEND_ONLY,
      `nor is one written at rowid ${rowid}`);
  }

  await insert(db, DELETED);
  t.same(await inForce(), [ { season: 2, budget: '200' } ], 'a delete takes a campaign out of force');
  t.equal(await count(db, 'rewards_campaign_changes'), 4, 'and out of nothing else');
});

t.test('the schema refuses a fourth campaign shown at once', async t => {
  const db = await freshDatabase();
  const LIMIT = { message: /a market shows at most three rewards campaigns at once/ };
  const day   = (n: number) => `2027-01-${String(n).padStart(2, '0')}T00:00:00.000Z`;
  const dates = (starts: number, ends: number, claimStarts?: number, claimEnds?: number): Row => ({
    starts_at:       day(starts),
    ends_at:         day(ends),
    claim_starts_at: claimStarts === undefined ? null : day(claimStarts),
    claim_ends_at:   claimEnds === undefined ? null : day(claimEnds),
  });
  await insert(db, { season: 1, ...dates(1, 10, 12, 20) });
  await insert(db, { season: 2, ...dates(2, 10, 13, 20) });
  await insert(db, { season: 3, ...dates(3, 10, 14, 20) });

  await t.rejects(() => insert(db, { season: 4, ...dates(3, 4) }), LIMIT, 'at the start of the last of them');
  await t.rejects(() => insert(db, { season: 4, ...dates(5, 6) }), LIMIT, 'and inside the windows of all three');
  await t.rejects(() => insert(db, { season: 4, ...dates(1, 28) }), LIMIT, 'and around them');
  await t.rejects(() => insert(db, { season: 4, ...dates(10, 11, 19, 21) }), LIMIT, 'and in a claim window');
  t.equal(await count(db, 'rewards_campaign_changes'), 3, 'nothing of a refused one is kept');

  await insert(db, { season: 4, ...dates(10, 14, 20, 21) });
  t.equal(await count(db, 'rewards_campaigns'), 4, 'one between the others is taken');
  await insert(db, { season: 5, chain_id: 8453, ...dates(3, 20) });
  await insert(db, { season: 5, comet_address: WETH, ...dates(3, 20) });
  t.equal(await count(db, 'rewards_campaigns'), 6, 'and each market counts its own');
  await t.rejects(() => insert(db, { kind: 'update', season: 4, ...dates(10, 15) }), LIMIT, 'a change is counted as the campaign it changes is not');
});

t.test('a campaign is read as shown at each edge of its windows', async t => {
  const db = await freshDatabase();
  await insert(db, { claim_starts_at: '2027-04-12T00:00:00.000Z', claim_ends_at: '2027-05-12T00:00:00.000Z' });
  const shownAt = async (at: string) => (await readShownCampaigns(db, at)).length;
  await edges(t, shownAt, [
    [ '2027-01-04T23:59:59.999Z', 0 ], [ '2027-01-05T00:00:00.000Z', 1 ], [ '2027-04-04T23:59:59.999Z', 1 ], [ '2027-04-05T00:00:00.000Z', 0 ],
    [ '2027-04-11T23:59:59.999Z', 0 ], [ '2027-04-12T00:00:00.000Z', 1 ], [ '2027-05-11T23:59:59.999Z', 1 ], [ '2027-05-12T00:00:00.000Z', 0 ],
  ]);
});

async function edges(t: Test, shownAt: (at: string) => Promise<number>, expected: Array<[ string, number ]>): Promise<void> {
  for (const [ at, shown ] of expected) {
    t.equal(await shownAt(at), shown, `${shown === 1 ? 'it is' : 'nothing is'} shown at ${at}`);
  }
}

// a release brings the migration to a database that already has those before it
t.test('the migration applies on its own, after those before it', async t => {
  const db = await freshDatabase({ through: '0013' });
  await applyMigration(db, '0014_rewards_campaigns.sql');
  await insert(db);
  t.equal(await count(db, 'rewards_campaigns'), 1);
});
