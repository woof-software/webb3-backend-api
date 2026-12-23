import t from 'tap';

import type { Address } from '../../../lib/model/comet-registry.js';
import type { PriceFetch } from '../../../src/registry/merkl-prices.js';
import { readMerklPrice, usdValueOf } from '../../../src/registry/merkl-prices.js';

/*
 * The price of a reward token, as Merkl's token list answered it for COMP on
 * 2026-12-22, and every answer that is no price.
 */
const COMP: { chainId: number, address: Address } = { chainId: 1, address: '0xc00e94cb662c3520282e6f5717214004a7f26888' };

const LISTED = {
  id:        '13167549980729739086',
  name:      'Compound',
  chainId:   1,
  address:   '0xc00e94Cb662C3520282E6f5717214004A7f26888',
  decimals:  18,
  symbol:    'COMP',
  verified:  true,
  price:     9.42005135,
  updatedAt: 1797937676,
};
// an hour after Merkl updated it
const NOW = new Date((LISTED.updatedAt + 3600) * 1000);

const answering = (body: unknown, status: number = 200): PriceFetch => async () => new Response(JSON.stringify(body), { status });
const priceFrom = (send: PriceFetch) => readMerklPrice(COMP, { fetch: send, now: () => NOW });

t.test('a token is priced as Merkl lists it on its chain', async t => {
  const asked: Array<{ url: string, init: RequestInit }> = [];
  const price = await priceFrom(async (url, init) => {
    asked.push({ url, init });
    // the same address on another chain is another token
    return new Response(JSON.stringify([ { ...LISTED, chainId: 8453, price: 1 }, LISTED ]));
  });

  t.equal(price.toString(), '9.42005135', 'the price is the number Merkl wrote, not the double nearest to it');
  t.equal(asked.length, 1, 'by one request');
  t.equal(asked[0]!.url, `https://api.merkl.xyz/v4/tokens?chainId=1&address=${COMP.address}`);
  t.ok(asked[0]!.init.signal instanceof AbortSignal, 'which is given up after a while');
});

t.test('an answer without a price of the last day is no price', async t => {
  const day = 24 * 60 * 60;
  const at  = NOW.getTime() / 1000;
  t.ok(await priceFrom(answering([ { ...LISTED, updatedAt: at - day } ])), 'a price of a day ago is one');

  for (const [ what, send, message ] of [
    [ 'an older one',               answering([ { ...LISTED, updatedAt: at - day - 1 } ]), /more than a day ago/ ],
    [ 'one without its time',       answering([ { ...LISTED, updatedAt: undefined } ]),    /more than a day ago/ ],
    [ 'a token not listed',         answering([]),                                         /does not list the token/ ],
    [ 'another chain\'s token',     answering([ { ...LISTED, chainId: 8453 } ]),           /does not list the token/ ],
    [ 'another token',              answering([ { ...LISTED, address: `0x${'1'.repeat(40)}` }, null ]), /does not list the token/ ],
    [ 'an answer that is no list',  answering({ message: 'gone' }),                        /does not list the token/ ],
    [ 'no price',                   answering([ { ...LISTED, price: null } ]),             /without a price/ ],
    [ 'a price of zero',            answering([ { ...LISTED, price: 0 } ]),                /without a price/ ],
    [ 'a negative price',           answering([ { ...LISTED, price: -1 } ]),               /without a price/ ],
    [ 'a price written as text',    answering([ { ...LISTED, price: '9.42' } ]),           /without a price/ ],
    [ 'a price past every number',  async () => new Response(`[{"chainId":1,"address":"${COMP.address}","price":1e999,"updatedAt":${at}}]`), /without a price/ ],
    [ 'a price no decimal holds',   answering([ { ...LISTED, price: 1e21 } ]),             /./ ],
    [ 'a refusal',                  answering({ message: 'no' }, 500),                     /answered 500/ ],
    [ 'an answer that is no JSON',  async () => new Response('<html>'),                    /JSON/ ],
    [ 'a request that failed',      async () => { throw new Error('fetch failed'); },      /fetch failed/ ],
  ] as Array<[ string, PriceFetch, RegExp ]>) {
    await t.rejects(() => priceFrom(send), { message }, `${what} is refused`);
  }
});

t.test('a lookup Merkl does not answer is given up after two seconds', async t => {
  // the deadline alone does not keep Node running until it passes
  const running = setTimeout(() => {}, 30_000);
  t.teardown(() => clearTimeout(running));
  const started = Date.now();
  await t.rejects(() => priceFrom((_url, init) => new Promise((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
  })), { name: 'TimeoutError' });
  const waited = Date.now() - started;
  t.ok(waited >= 1_900 && waited < 10_000, `it waited ${waited} ms`);
});

t.test('a budget is worth its amount at the price, to the cent', async t => {
  const priced = async (price: number) => priceFrom(answering([ { ...LISTED, price } ]));
  for (const [ amount, price, usd ] of [
    [ '9900',                 9.42005135,        '93258.51' ],
    [ '12000',                9.42005135,        '113040.62' ],
    [ '9900',                 9.818548049999999, '97203.63' ],
    [ '9900.5',               1,                 '9900.5' ],
    [ '0.005',                1,                 '0.01' ],
    [ '0.0049',               1,                 '0.0' ],
    [ '1.005',                1,                 '1.01' ],
    [ '1000000000',           0.0000123,         '12300.0' ],
    [ '0.000000000000000001', 9.42005135,        '0.0' ],
    [ '999999999999999999',   100000,            '99999999999999999900000.0' ],
  ] as const) {
    t.equal(usdValueOf(amount, await priced(price)), usd, `${amount} at ${price} is ${usd}`);
  }
});
