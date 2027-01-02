/**
 * Rute dev buy buat pair selain ETH & USDC (dua itu udah diurus SDK).
 * ETH → (USDC →) pair token → token baru, semua dalam satu transaksi launch.
 *
 * Format hop Aerodrome di adapter Clanker nggak didokumentasiin, jadi tiap kandidat rute
 * DISIMULASIIN dulu bareng launch-nya, dan yang dipakai cuma yang lolos dengan hasil paling banyak.
 * Nggak ada yang lolos = throw, nggak ada transaksi yang kekirim.
 */
import { BASE_USDC, TaxRWAERC20LaunchpadFactory_abi, TAX_ADDRESSES, type TaxBuyRouteBuilder } from "clanker-sdk/v5";
import { encodeAbiParameters, erc20Abi, parseAbi, type Address, type Hex, type PublicClient } from "viem";

/** Dilempar kalau dev buy nggak punya rute. Aman: belum ada yang kekirim. */
export const NO_ROUTE = "Rute dev buy nggak ketemu";

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const adapterAbi = parseAbi([
  "function wrappedNative() view returns (address)",
  "function uniswapV3Factory() view returns (address)",
  "function maxExternalPoolFee() view returns (uint24)",
  "function aerodromeFactoryCount() view returns (uint256)",
  "function aerodromeFactory(uint256 index) view returns (address)",
]);
const v3FactoryAbi = parseAbi(["function getPool(address, address, uint24) view returns (address)"]);
const clFactoryAbi = parseAbi([
  "function getPool(address, address, int24) view returns (address)",
  "function tickSpacings() view returns (int24[])",
]);
const poolAbi = parseAbi(["function fee() view returns (uint24)"]);
const slot0Abi = parseAbi(["function slot0() view returns (uint160 sqrtPriceX96, int24 tick)"]);

const hopsAbi = [
  {
    type: "tuple[]",
    components: [
      { name: "swapType", type: "uint8" },
      { name: "tokenIn", type: "address" },
      { name: "tokenOut", type: "address" },
      { name: "poolAddress", type: "address" },
      { name: "fee", type: "uint24" },
      { name: "tickSpacing", type: "int24" },
      { name: "hooks", type: "address" },
      { name: "hookData", type: "bytes" },
    ],
  },
] as const;

type Hop = {
  swapType: number; tokenIn: Address; tokenOut: Address; poolAddress: Address;
  fee: number; tickSpacing: number; hooks: Address; hookData: Hex;
};
type Pool = { address: Address; base: Address; fee: number; tickSpacing: number; aerodrome: boolean; depth: bigint };

const V3 = 1;
const LAUNCH_POOL = 2;
const V3_FEES = [100, 500, 3000, 10_000];
const FIRST_HOP_FEE = 500; // ETH → USDC, sama kayak rute USDC bawaan SDK
const MAX_POOLS = 4;
// Saldo USDC/ETH di pool minimal 10x dev buy, biar nggak kemakan price impact di pool tipis.
const MIN_DEPTH_X = 10n;

export function pairRoute(pub: PublicClient): TaxBuyRouteBuilder {
  return async (ctx) => {
    const { adapter, amountIn, launchParams, token, hook, tickSpacing, caller } = ctx;
    const pair = launchParams.quoteToken as Address;

    const read = { address: adapter, abi: adapterAbi } as const;
    const [weth, v3Factory, maxFee, clCount] = await Promise.all([
      pub.readContract({ ...read, functionName: "wrappedNative" }),
      pub.readContract({ ...read, functionName: "uniswapV3Factory" }),
      pub.readContract({ ...read, functionName: "maxExternalPoolFee" }),
      pub.readContract({ ...read, functionName: "aerodromeFactoryCount" }),
    ]);
    const clFactories = await Promise.all(
      Array.from({ length: Number(clCount) }, (_, i) =>
        pub.readContract({ ...read, functionName: "aerodromeFactory", args: [BigInt(i)] }),
      ),
    );
    const spacings = await Promise.all(
      clFactories.map((f) => pub.readContract({ address: f, abi: clFactoryAbi, functionName: "tickSpacings" })),
    );

    // Semua pool pair/USDC dan pair/WETH dari factory yang diterima adapter.
    // Pakai multicall biar nggak kena rate limit RPC. Alamat kosong = pool nggak ada.
    const wanted = [BASE_USDC, weth].flatMap((base) => [
      ...V3_FEES.map((key) => ({ base, factory: v3Factory, key, aerodrome: false })),
      ...clFactories.flatMap((factory, i) => spacings[i].map((ts) => ({ base, factory, key: Number(ts), aerodrome: true }))),
    ]);
    const addresses = await pub.multicall({
      allowFailure: false,
      contracts: wanted.map((w) => ({
        address: w.factory,
        abi: w.aerodrome ? clFactoryAbi : v3FactoryAbi,
        functionName: "getPool",
        args: [w.base, pair, w.key],
      })),
    }) as unknown as Address[];
    const existing = wanted.map((w, i) => ({ ...w, address: addresses[i] })).filter((w) => !same(w.address, ZERO));
    const [fees, depths] = await Promise.all([
      pub.multicall({
        allowFailure: false,
        contracts: existing.map((p) => ({ address: p.address, abi: poolAbi, functionName: "fee" })),
      }) as unknown as Promise<number[]>,
      pub.multicall({
        allowFailure: false,
        contracts: existing.map((p) => ({ address: p.base, abi: erc20Abi, functionName: "balanceOf", args: [p.address] })),
      }) as unknown as Promise<bigint[]>,
    ]);
    const found: Pool[] = existing
      .map((p, i) => ({
        address: p.address, base: p.base, aerodrome: p.aerodrome,
        fee: Number(fees[i]), tickSpacing: p.aerodrome ? p.key : 0, depth: depths[i],
      }))
      .filter((p) => p.fee <= maxFee);
    if (!found.length) throw new Error(`${NO_ROUTE}: pair ini nggak punya pool ke USDC/ETH yang didukung.`);

    // Nilai dev buy dalam USDC, dari harga pool WETH/USDC on-chain (WETH = token0).
    const wethUsdc = await pub.readContract({
      address: v3Factory, abi: v3FactoryAbi, functionName: "getPool", args: [weth, BASE_USDC, FIRST_HOP_FEE],
    });
    const [sqrtP] = await pub.readContract({ address: wethUsdc, abi: slot0Abi, functionName: "slot0" });
    const inUsdc = (amountIn * sqrtP * sqrtP) >> 192n;

    const headroom = (p: Pool) => {
      const need = same(p.base, weth) ? amountIn : inUsdc;
      return need === 0n ? 0n : p.depth / need;
    };
    const pools = found
      .filter((p) => headroom(p) >= MIN_DEPTH_X)
      .sort((a, b) => (headroom(b) > headroom(a) ? 1 : -1))
      .slice(0, MAX_POOLS);
    if (!pools.length)
      throw new Error(`${NO_ROUTE}: pool pair ini ketipisan buat dev buy segitu. Kecilin dev buy-nya.`);

    const hop = (h: Partial<Hop> & Pick<Hop, "swapType" | "tokenIn" | "tokenOut">): Hop => ({
      poolAddress: ZERO, fee: 0, tickSpacing: 0, hooks: ZERO, hookData: "0x", ...h,
    });
    const toUsdc = hop({ swapType: V3, tokenIn: weth, tokenOut: BASE_USDC, poolAddress: wethUsdc, fee: FIRST_HOP_FEE });
    const intoLaunch = hop({ swapType: LAUNCH_POOL, tokenIn: pair, tokenOut: token, tickSpacing, hooks: hook });

    const routes = pools.flatMap((p) => {
      const mid = hop({ swapType: V3, tokenIn: p.base, tokenOut: pair, poolAddress: p.address, fee: p.fee });
      const variants = p.aerodrome
        ? [mid, { ...mid, tickSpacing: p.tickSpacing }, { ...mid, fee: p.tickSpacing }]
        : [mid];
      return variants.map((m) =>
        encodeAbiParameters(hopsAbi, [same(p.base, weth) ? [m, intoLaunch] : [toUsdc, m, intoLaunch]]),
      );
    });

    const factory = { address: TAX_ADDRESSES[8453].factory as Address, abi: TaxRWAERC20LaunchpadFactory_abi } as const;
    const [launchFee, balance] = await Promise.all([
      pub.readContract({ ...factory, functionName: "nativeLaunchFee" }),
      pub.getBalance({ address: caller }),
    ]);
    if (balance <= launchFee + amountIn) throw new Error("Saldo ETH kurang buat dev buy + gas.");
    let best: { route: Hex; out: bigint } | undefined;
    let lastError = "";
    for (const route of routes) {
      try {
        const { result } = await pub.simulateContract({
          ...factory,
          functionName: "createLaunchAndBuy",
          args: [launchParams, { fundingToken: ZERO, amountIn, minAmountOut: 1n, routeData: route }],
          value: launchFee + amountIn,
          account: caller,
        });
        const out = result[2];
        if (!best || out > best.out) best = { route, out };
      } catch (e) {
        lastError = (e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? String(e);
      }
    }
    if (!best) {
      console.error("semua rute dev buy gagal simulasi:", lastError);
      throw new Error(`${NO_ROUTE}: ${routes.length} rute dicoba, semuanya gagal simulasi (${lastError.split("\n")[0].slice(0, 150)}).`);
    }
    return best.route;
  };
}
