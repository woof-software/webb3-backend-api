import type { Address } from '../../lib/model/comet-registry.js';
import { BigFixnum } from '../../lib/bigfixnum.js';

/*
 * What a reward token is worth, by Merkl's public token list, which prices the
 * tokens Merkl pays rewards in. It is the one thing about a campaign that
 * comes from outside the registry: a value typed beside the budget would go
 * stale over a season, and this one is only ever shown beside the budget, so
 * where Merkl has no price the budget is shown alone.
 *
 * Every lookup asks Merkl, and names no cf.cacheTtl: Merkl is behind
 * Cloudflare too, where a zone alone decides how long its answers are kept,
 * and Merkl keeps these at the edge for a minute.
 */
const MERKL_TOKENS = 'https://api.merkl.xyz/v4/tokens';

// how long a lookup may take, since the campaigns wait for it
const PRICE_TIMEOUT_MS = 2_000;

// a price Merkl has not updated for longer than this is not what the token is worth now
const PRICE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

type PricedToken = { chainId: number, address: Address };

type PriceFetch = (url: string, init: RequestInit) => Promise<Response>;

type PriceOptions = {
  // the runtime's own fetch unless a test brings one, and never the counting fetch, whose quota is the legacy routes'
  fetch?: PriceFetch,
  // when it is, unless a test says otherwise
  now?:   () => Date,
};

/*
 * How many decimals of a price are read: enough for one of a small fraction of
 * a cent, and few enough that one Merkl gives as 9.42005135, which no double
 * is exactly, is read as that.
 */
const PRICE_DECIMALS = 12;

const HALF_A_CENT = BigFixnum.from({ value: 5, decimals: 3 });

function fixnumOf(decimal: string): BigFixnum {
  const [ whole, fraction = '' ] = decimal.split('.');
  return BigFixnum.from({ value: `${whole}${fraction}`, decimals: fraction.length });
}

// a token of Merkl's list, as far as this reads it
type MerklToken = { chainId?: unknown, address?: unknown, price?: unknown, updatedAt?: unknown } | null;

/*
 * The price of a token in USD, as Merkl lists it now. It throws, saying why,
 * where Merkl did not answer, does not list the token on that chain, or has no
 * price for it from the last day.
 */
async function readMerklPrice({ chainId, address }: PricedToken, options: PriceOptions = {}): Promise<BigFixnum> {
  const send = options.fetch ?? ((target, init) => fetch(new Request(target, init)) as Promise<Response>);
  const now  = (options.now ?? (() => new Date()))();

  const response = await send(`${MERKL_TOKENS}?chainId=${chainId}&address=${address}`, {
    signal: AbortSignal.timeout(PRICE_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Merkl answered ${response.status}`);
  }
  const listed = await response.json() as unknown;
  const token  = (Array.isArray(listed) ? listed as MerklToken[] : [])
    .find(entry => entry?.chainId === chainId && String(entry.address).toLowerCase() === address);
  if (token === undefined || token === null) {
    throw new Error(`Merkl does not list the token`);
  }
  const { price, updatedAt } = token;
  if (typeof(price) !== 'number' || !Number.isFinite(price) || price <= 0) {
    throw new Error(`Merkl lists the token without a price`);
  }
  // Unix seconds
  if (typeof(updatedAt) !== 'number' || now.getTime() - updatedAt * 1000 > PRICE_MAX_AGE_MS) {
    throw new Error(`Merkl last updated the token's price more than a day ago`);
  }
  return fixnumOf(price.toFixed(PRICE_DECIMALS));
}

// an amount of a token at its price, in USD to the cent
function usdValueOf(amount: string, price: BigFixnum): string {
  return fixnumOf(amount).mul(price).add(HALF_A_CENT).scaleToDecimals(2).toString();
}

export type { PriceFetch, PricedToken };
export { readMerklPrice, usdValueOf };
