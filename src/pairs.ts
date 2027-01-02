/**
 * Pair token (quote) buat pool Clanker v5: cari dari daftar resmi, terus pastiin
 * masih kedaftar di factory sebelum dipakai launch.
 */
import { TAX_ADDRESSES, TaxRWAERC20LaunchpadFactory_abi } from "clanker-sdk/v5";
import { erc20Abi, type Address, type PublicClient } from "viem";
import { CRYPTO_PAIRS, STOCK_PAIRS, type PairRow } from "./pairs-data.js";

export type Pair = { address: Address; symbol: string; name: string; decimals: number };

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const WETH = "0x4200000000000000000000000000000000000006";
const FACTORY = TAX_ADDRESSES[8453].factory as Address;

const toPair = ([symbol, name, address, decimals]: PairRow): Pair => ({ symbol, name, address, decimals });
const ALL: Pair[] = [...CRYPTO_PAIRS, ...STOCK_PAIRS].map(toPair);
const byAddress = new Map(ALL.map((p) => [p.address.toLowerCase(), p]));

export const ETH_PAIR: Pair = byAddress.get(ZERO)!;
export const PAIR_COUNT = ALL.length;
export const isEthPair = (p: Pick<Pair, "address">) => p.address.toLowerCase() === ZERO;

/** Tombol cepat di langkah pilih pair. */
export const POPULAR_PAIRS: Pair[] = ["ETH", "USDC", "cbBTC", "ANTc", "NVDAc", "TSLAc", "SPCXc", "COINc", "AERO", "BNKR"]
  .map((s) => ALL.find((p) => p.symbol === s))
  .filter((p): p is Pair => !!p);

/**
 * Cari pair dari ticker/nama. Ticker yang pas (huruf "c" di belakang stock token boleh nggak
 * ditulis) menang duluan; kalau nggak ada, cari yang mirip.
 */
export function searchPairs(query: string, limit = 8): Pair[] {
  const q = query.trim().replace(/^\$/, "").toLowerCase();
  if (!q) return [];
  if (q === "weth") return [ETH_PAIR];
  const exact = ALL.filter((p) => p.symbol.toLowerCase() === q || p.symbol.toLowerCase() === q + "c");
  if (exact.length) return exact.slice(0, limit);
  const starts = ALL.filter((p) => p.symbol.toLowerCase().startsWith(q) || p.name.toLowerCase().startsWith(q));
  const contains = q.length < 3 ? [] : ALL.filter((p) => !starts.includes(p) && p.name.toLowerCase().includes(q));
  return [...starts, ...contains].slice(0, limit);
}

/** Info token pair dari alamat (daftar lokal dulu, baru on-chain). */
export async function pairInfo(pub: PublicClient, address: Address): Promise<Pair> {
  const known = byAddress.get(address.toLowerCase());
  if (known) return known;
  const read = { address, abi: erc20Abi } as const;
  const [symbol, decimals] = await Promise.all([
    pub.readContract({ ...read, functionName: "symbol" }),
    pub.readContract({ ...read, functionName: "decimals" }),
  ]);
  return { address, symbol, name: symbol, decimals };
}

/** Pastiin pair ini diterima factory sekarang. Throw kalau nggak. */
export async function requireRegisteredPair(pub: PublicClient, address: Address): Promise<Pair> {
  const a = address.toLowerCase() === WETH ? ZERO : address;
  const [registered] = await pub.readContract({
    address: FACTORY,
    abi: TaxRWAERC20LaunchpadFactory_abi,
    functionName: "quoteConfig",
    args: [a],
  });
  if (!registered) throw new Error("Token itu nggak kedaftar sebagai pair di Clanker v5 (Base). Pilih yang lain.");
  return pairInfo(pub, a);
}
