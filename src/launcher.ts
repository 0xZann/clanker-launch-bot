import { BASE_USDC, Clanker } from "clanker-sdk/v5";
import {
  erc20Abi,
  createPublicClient,
  createWalletClient,
  type PublicClient,
} from "viem";
import { nonceManager, privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { isEthPair, pairInfo, type Pair } from "./pairs.js";
import { pairRoute } from "./route.js";
import { rpcTransport, walletTransport } from "./rpc.js";
import { createSeller } from "./seller.js";

export type RewardRecipient = { recipient: `0x${string}`; bps: number };

export type LaunchConfig = {
  name: string;
  symbol: string;
  image?: string;
  description?: string;
  socials: string[];
  buyFee: number; // persen
  sellFee: number; // persen
  rewards: RewardRecipient[]; // kosong = 100% ke wallet deployer
  pair: Pair; // token pasangan di pool
  devBuyEth: string; // "0" = tanpa dev buy (selalu dibayar pakai ETH)
};

function platformOf(url: string): string {
  const h = new URL(url).hostname.replace(/^www\./, "");
  if (h === "x.com" || h === "twitter.com") return "x";
  if (h === "t.me" || h.endsWith("telegram.org")) return "telegram";
  if (h.includes("discord")) return "discord";
  if (h.includes("farcaster") || h.includes("warpcast")) return "farcaster";
  return "website";
}

let sharedPublic: PublicClient | undefined;
export function publicClientFor(rpcUrl: string): PublicClient {
  // batch.multicall: bacaan contract yang barengan digabung jadi satu request
  sharedPublic ??= createPublicClient({
    chain: base,
    transport: rpcTransport(rpcUrl),
    batch: { multicall: { wait: 20, batchSize: 8_192 } },
  }) as unknown as PublicClient;
  return sharedPublic;
}

/**
 * Status transaksi yang UDAH kekirim. null = belum kebaca (RPC gagal / kelamaan),
 * jadi jangan dianggap gagal: kalau diulang bisa kekirim dua kali.
 */
export async function txOk(client: PublicClient, hash: `0x${string}`): Promise<boolean | null> {
  try {
    const rc = await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
    return rc.status === "success";
  } catch {
    return null;
  }
}

/** Satu instance per wallet. */
export function createLauncher(privateKey: `0x${string}`, rpcUrl: string) {
  // nonceManager: nonce diurus lokal, biar nggak "nonce too low" kalau RPC telat update
  const account = privateKeyToAccount(privateKey, { nonceManager });
  const publicClient = publicClientFor(rpcUrl);
  const wallet = createWalletClient({ account, chain: base, transport: walletTransport(rpcUrl) });
  const clanker = new Clanker({ wallet, publicClient });

  async function launch(cfg: LaunchConfig) {
    const rewards =
      cfg.rewards.length > 0
        ? cfg.rewards.map((r) => ({ admin: account.address, recipient: r.recipient, bps: r.bps }))
        : [{ admin: account.address, recipient: account.address, bps: 10_000 }];

    const hasDevBuy = Number(cfg.devBuyEth) > 0;
    // Rute ETH & USDC udah ada di SDK, sisanya kita cari sendiri.
    const sdkRoute = isEthPair(cfg.pair) || cfg.pair.address.toLowerCase() === BASE_USDC.toLowerCase();

    return clanker.deploy(
      {
        name: cfg.name,
        symbol: cfg.symbol,
        ...(cfg.image ? { image: cfg.image } : {}),
        metadata: {
          description: cfg.description ?? "",
          socialMediaUrls: cfg.socials.map((url) => ({ platform: platformOf(url), url })),
          auditUrls: [],
        },
        context: { interface: "SDK" },
        tokenAdmin: account.address,
        buyFee: cfg.buyFee,
        sellFee: cfg.sellFee,
        pool: { pairedToken: isEthPair(cfg.pair) ? "WETH" : cfg.pair.address },
        rewards: { recipients: rewards },
        ...(hasDevBuy ? { devBuy: { ethAmount: cfg.devBuyEth } } : {}),
      },
      { devBuySlippagePercent: 5, ...(hasDevBuy && !sdkRoute ? { buildBuyRoute: pairRoute(publicClient) } : {}) },
    );
  }

  const pairCache = new Map<string, Pair>();
  /** Pair dari token yang udah launch (nggak bisa berubah, jadi di-cache). */
  async function pairOf(token: `0x${string}`): Promise<Pair> {
    const k = token.toLowerCase();
    const hit = pairCache.get(k);
    if (hit) return hit;
    const { quoteToken } = await clanker.getPoolConfig({ token });
    const p = await pairInfo(publicClient, quoteToken);
    pairCache.set(k, p);
    return p;
  }

  /** Fee yang siap di-claim, dalam satuan terkecil pair-nya. Gabungan semua pool dengan pair yang sama. */
  function availableFees(token: `0x${string}`) {
    return clanker.availableRewards({ token, rewardRecipient: account.address });
  }

  function claimFees(token: `0x${string}`) {
    return clanker.claimRewards({ token, rewardRecipient: account.address });
  }

  const seller = createSeller(publicClient, wallet);

  /** Kirim ETH. Balikin hash + status (null = udah kekirim, statusnya belum kebaca). */
  async function sendEth(to: `0x${string}`, value: bigint) {
    const hash = await wallet.sendTransaction({ to, value });
    return { hash, ok: await txOk(publicClient, hash) };
  }

  /** Saldo ETH maksimal yang bisa dikirim (dikurangin cadangan gas). */
  async function maxSendableEth() {
    const [bal, fees] = await Promise.all([
      publicClient.getBalance({ address: account.address }),
      publicClient.estimateFeesPerGas(),
    ]);
    const reserve = 21_000n * (fees.maxFeePerGas ?? 0n) * 2n; // 2x biar aman
    return bal > reserve ? bal - reserve : 0n;
  }

  async function sendToken(token: `0x${string}`, to: `0x${string}`, amount: bigint) {
    const hash = await wallet.writeContract({ address: token, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
    return { hash, ok: await txOk(publicClient, hash) };
  }

  return { address: account.address, launch, pairOf, availableFees, claimFees, seller, sendEth, maxSendableEth, sendToken };
}

export type Launcher = ReturnType<typeof createLauncher>;
