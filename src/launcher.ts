import { Clanker } from "clanker-sdk/v5";
import {
  createPublicClient,
  createWalletClient,
  formatEther,
  http,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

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

export function createLauncher(privateKey: `0x${string}`, rpcUrl: string) {
  const account = privateKeyToAccount(privateKey);
  const publicClient = createPublicClient({
    chain: base,
    transport: http(rpcUrl),
  }) as PublicClient;
  const wallet = createWalletClient({
    account,
    chain: base,
    transport: http(rpcUrl),
  });
  const clanker = new Clanker({ wallet, publicClient });

  async function balance() {
    const wei = await publicClient.getBalance({ address: account.address });
    return formatEther(wei);
  }

  async function launch(cfg: LaunchConfig) {
    const rewards =
      cfg.rewards.length > 0
        ? cfg.rewards.map((r) => ({
            admin: account.address,
            recipient: r.recipient,
            bps: r.bps,
          }))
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

  return { address: account.address, balance, launch };
}
