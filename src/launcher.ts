import { Clanker } from "clanker-sdk/v5";
import {
  erc20Abi,
  createPublicClient,
  createWalletClient,
  http,
  type PublicClient,
} from "viem";
import { nonceManager, privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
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
  devBuyEth: string; // "0" = tanpa dev buy
};

function platformOf(url: string): string {
  const h = new URL(url).hostname.replace(/^www\./, "");
  if (h === "x.com" || h === "twitter.com") return "x";
  if (h === "t.me" || h.endsWith("telegram.org")) return "telegram";
  if (h.includes("discord")) return "discord";
  if (h.includes("farcaster") || h.includes("warpcast")) return "farcaster";
  return "website";
}

// Batas waktu per request RPC biar bot nggak nge-hang kalau RPC lemot
const RPC_OPTS = { timeout: 15_000, retryCount: 2 };

let sharedPublic: PublicClient | undefined;
export function publicClientFor(rpcUrl: string): PublicClient {
  sharedPublic ??= createPublicClient({ chain: base, transport: http(rpcUrl, RPC_OPTS) }) as PublicClient;
  return sharedPublic;
}

/** Satu instance per wallet. */
export function createLauncher(privateKey: `0x${string}`, rpcUrl: string) {
  // nonceManager: nonce diurus lokal, biar nggak "nonce too low" kalau RPC telat update
  const account = privateKeyToAccount(privateKey, { nonceManager });
  const publicClient = publicClientFor(rpcUrl);
  const wallet = createWalletClient({ account, chain: base, transport: http(rpcUrl, RPC_OPTS) });
  const clanker = new Clanker({ wallet, publicClient });

  async function launch(cfg: LaunchConfig) {
    const rewards =
      cfg.rewards.length > 0
        ? cfg.rewards.map((r) => ({ admin: account.address, recipient: r.recipient, bps: r.bps }))
        : [{ admin: account.address, recipient: account.address, bps: 10_000 }];

    const hasDevBuy = Number(cfg.devBuyEth) > 0;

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
        pool: { pairedToken: "WETH" },
        rewards: { recipients: rewards },
        ...(hasDevBuy ? { devBuy: { ethAmount: cfg.devBuyEth } } : {}),
      },
      { devBuySlippagePercent: 5 },
    );
  }

  /** Fee yang siap di-claim (wei). Saldo dihitung per penerima, gabungan semua pool. */
  function availableFees(token: `0x${string}`) {
    return clanker.availableRewards({ token, rewardRecipient: account.address });
  }

  function claimFees(token: `0x${string}`) {
    return clanker.claimRewards({ token, rewardRecipient: account.address });
  }

  const seller = createSeller(publicClient, wallet);

  /** Kirim ETH. Balikin hash + status. */
  async function sendEth(to: `0x${string}`, value: bigint) {
    const hash = await wallet.sendTransaction({ to, value });
    const rc = await publicClient.waitForTransactionReceipt({ hash });
    return { hash, ok: rc.status === "success" };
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
    const rc = await publicClient.waitForTransactionReceipt({ hash });
    return { hash, ok: rc.status === "success" };
  }

  return { address: account.address, launch, availableFees, claimFees, seller, sendEth, maxSendableEth, sendToken };
}

export type Launcher = ReturnType<typeof createLauncher>;
