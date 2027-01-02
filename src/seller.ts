/**
 * Jual token Clanker v5 ke pair-nya (ETH, USDC, stock token, dll) lewat Uniswap V4 Universal Router (Base).
 * Alur: cari PoolKey (dicocokin ke poolId on-chain) → quote → approve (Permit2) → simulate → kirim.
 */
import { Clanker, TAX_ADDRESSES, TaxRWAERC20LaunchpadFactory_abi } from "clanker-sdk/v5";
import {
  encodeAbiParameters,
  encodePacked,
  erc20Abi,
  keccak256,
  maxUint160,
  maxUint256,
  parseAbi,
  type Address,
  type PublicClient,
  type WalletClient,
  type Account,
  type Chain,
  type Transport,
} from "viem";

// Alamat resmi Uniswap v4 di Base (8453)
const UNIVERSAL_ROUTER = "0x6ff5693b99212da76ad316178a184ab56d299b43" as Address;
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3" as Address;
const V4_QUOTER = "0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47" as Address;

const V4_SWAP = "0x10";
const SWAP_EXACT_IN_SINGLE = 0x06;
const SETTLE_ALL = 0x0c;
const TAKE_ALL = 0x0f;
const DYNAMIC_FEE_FLAG = 0x800000;

const poolKeyComponents = [
    { name: "currency0", type: "address" },
    { name: "currency1", type: "address" },
    { name: "fee", type: "uint24" },
    { name: "tickSpacing", type: "int24" },
    { name: "hooks", type: "address" },
] as const;
const poolKeyTuple = { type: "tuple", components: poolKeyComponents } as const;
const poolKeyField = { name: "poolKey", type: "tuple", components: poolKeyComponents } as const;

const exactInSingleAbi = [
  {
    type: "tuple",
    components: [
      poolKeyField,
      { name: "zeroForOne", type: "bool" },
      { name: "amountIn", type: "uint128" },
      { name: "amountOutMinimum", type: "uint128" },
      { name: "hookData", type: "bytes" },
    ],
  },
] as const;

const quoterAbi = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          poolKeyField,
          { name: "zeroForOne", type: "bool" },
          { name: "exactAmount", type: "uint128" },
          { name: "hookData", type: "bytes" },
        ],
      },
    ],
    outputs: [
      { name: "amountOut", type: "uint256" },
      { name: "gasEstimate", type: "uint256" },
    ],
  },
] as const;

const routerAbi = parseAbi([
  "function execute(bytes commands, bytes[] inputs, uint256 deadline) payable",
]);
const permit2Abi = parseAbi([
  "function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
]);

type PoolKey = {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
};

const lower = (a: string) => a.toLowerCase();

function explain(msg: string): string {
  if (msg.includes("0xd81b2f2e")) return "Izin Permit2 belum kebaca sama RPC (AllowanceExpired). Coba lagi, atau ganti RPC_URL ke Alchemy.";
  if (msg.includes("0x8b063d73")) return "Harga gerak lewat batas slippage (V4TooLittleReceived). Coba lagi atau naikin SELL_SLIPPAGE_PCT.";
  return msg.split("\n")[0];
}

export function createSeller(
  publicClient: PublicClient,
  wallet: WalletClient<Transport, Chain, Account>,
) {
  const clanker = new Clanker({ wallet, publicClient });
  const me = wallet.account.address;
  const keyCache = new Map<string, { key: PoolKey; zeroForOne: boolean; quote: Address }>();

  /** Rakit PoolKey dari data on-chain, terus cocokin hash-nya ke poolId biar pasti bener. */
  async function resolvePool(token: Address) {
    const cached = keyCache.get(lower(token));
    if (cached) return cached;

    const cfg = await clanker.getPoolConfig({ token });
    const quote = cfg.quoteToken as Address;
    const factory = TAX_ADDRESSES[8453].factory as Address;
    const read = { address: factory, abi: TaxRWAERC20LaunchpadFactory_abi } as const;
    const [hookNow, tsNow] = await Promise.all([
      publicClient.readContract({ ...read, functionName: "hook" }) as Promise<Address>,
      publicClient.readContract({ ...read, functionName: "tickSpacing" }) as Promise<number>,
    ]);

    const [c0, c1] = BigInt(token) < BigInt(quote) ? [token, quote] : [quote, token];
    const hooks = [...new Set([hookNow, TAX_ADDRESSES[8453].hook].map(lower))] as Address[];
    const spacings = [...new Set([Number(tsNow), 200, 60, 100, 10, 1])];
    const fees = [0, DYNAMIC_FEE_FLAG];

    for (const h of hooks)
      for (const ts of spacings)
        for (const fee of fees) {
          const key: PoolKey = { currency0: c0, currency1: c1, fee, tickSpacing: ts, hooks: h };
          const id = keccak256(encodeAbiParameters([poolKeyTuple], [key]));
          if (lower(id) === lower(cfg.poolId)) {
            const r = { key, zeroForOne: lower(c0) === lower(token), quote };
            keyCache.set(lower(token), r);
            return r;
          }
        }
    throw new Error("Pool token ini nggak ketemu (bukan token Clanker v5?)");
  }

  async function tokenInfo(token: Address) {
    const [balance, decimals, symbol] = await Promise.all([
      publicClient.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [me] }),
      publicClient.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
      publicClient.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => "?"),
    ]);
    return { balance, decimals, symbol };
  }

  /** Perkiraan pair token yang didapet (udah termasuk tax, karena hook ikut disimulasiin). */
  async function quote(token: Address, amountIn: bigint) {
    const { key, zeroForOne } = await resolvePool(token);
    const { result } = await publicClient.simulateContract({
      address: V4_QUOTER,
      abi: quoterAbi,
      functionName: "quoteExactInputSingle",
      args: [{ poolKey: key, zeroForOne, exactAmount: amountIn, hookData: "0x" }],
      account: me,
    });
    return result[0];
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function permit2Ready(token: Address, amountIn: bigint) {
    const [amt, exp] = await publicClient.readContract({
      address: PERMIT2, abi: permit2Abi, functionName: "allowance", args: [me, token, UNIVERSAL_ROUTER],
    });
    return amt >= amountIn && exp > Math.floor(Date.now() / 1000) + 60;
  }

  async function ensureApprovals(token: Address, amountIn: bigint) {
    const erc = await publicClient.readContract({
      address: token, abi: erc20Abi, functionName: "allowance", args: [me, PERMIT2],
    });
    if (erc < amountIn) {
      const h = await wallet.writeContract({
        address: token, abi: erc20Abi, functionName: "approve", args: [PERMIT2, maxUint256],
      });
      await publicClient.waitForTransactionReceipt({ hash: h });
    }
    if (!(await permit2Ready(token, amountIn))) {
      const now = Math.floor(Date.now() / 1000);
      const h = await wallet.writeContract({
        address: PERMIT2, abi: permit2Abi, functionName: "approve",
        args: [token, UNIVERSAL_ROUTER, maxUint160, now + 30 * 86400],
      });
      const rc = await publicClient.waitForTransactionReceipt({ hash: h });
      if (rc.status !== "success") throw new Error(`Approve Permit2 gagal: https://basescan.org/tx/${h}`);
    }
    // RPC publik kadang telat nyusul state terbaru: tunggu sampai approve-nya kebaca.
    for (let i = 0; i < 15; i++) {
      if (await permit2Ready(token, amountIn)) return;
      await sleep(2000);
    }
    throw new Error("Approve udah masuk tapi RPC belum update. Coba lagi bentar, atau ganti RPC_URL ke Alchemy.");
  }

  /** Jual `amountIn` token, minimal dapet `minOut` pair token (satuan terkecil). */
  async function sell(token: Address, amountIn: bigint, minOut: bigint) {
    const { key, zeroForOne } = await resolvePool(token);
    const currencyIn = zeroForOne ? key.currency0 : key.currency1;
    const currencyOut = zeroForOne ? key.currency1 : key.currency0;

    await ensureApprovals(token, amountIn);

    const actions = encodePacked(["uint8", "uint8", "uint8"], [SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL]);
    const params = [
      encodeAbiParameters(exactInSingleAbi, [
        { poolKey: key, zeroForOne, amountIn, amountOutMinimum: minOut, hookData: "0x" },
      ]),
      encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [currencyIn, amountIn]),
      encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [currencyOut, minOut]),
    ];
    const input = encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [actions, params]);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);

    // Simulasi dulu: kalau bakal revert, berhenti di sini tanpa buang gas.
    const simulate = () =>
      publicClient.simulateContract({
        address: UNIVERSAL_ROUTER,
        abi: routerAbi,
        functionName: "execute",
        args: [V4_SWAP, [input], deadline],
        account: wallet.account,
      });
    let sim: Awaited<ReturnType<typeof simulate>> | undefined;
    for (let i = 0; ; i++) {
      try {
        sim = await simulate();
        break;
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        // 0xd81b2f2e = AllowanceExpired (Permit2) → biasanya RPC belum nyusul approve
        if (i < 4 && msg.includes("0xd81b2f2e")) {
          await sleep(3000);
          continue;
        }
        throw new Error(explain(msg));
      }
    }
    const { request } = sim;
    const hash = await wallet.writeContract(request);
    const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 }).catch(() => null);
    // null = udah kekirim tapi statusnya belum kebaca
    return { hash, ok: receipt ? receipt.status === "success" : null };
  }

  return { tokenInfo, quote, sell };
}

export type Seller = ReturnType<typeof createSeller>;
