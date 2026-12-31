import { createPublicClient, encodeFunctionData, fallback, http, parseAbi, type Address } from "viem";
import { base } from "viem/chains";

// Multicall3, alamatnya sama di semua chain EVM besar termasuk Base
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const ABI = parseAbi([
  "struct Call { address target; bytes callData; }",
  "function aggregate(Call[] calls) view returns (uint256 blockNumber, bytes[] returnData)",
  "function getEthBalance(address addr) view returns (uint256 balance)",
]);

// Cadangan khusus baca saldo. Transaksi tetap lewat RPC_URL doang.
const BACKUP_RPCS = ["https://base-rpc.publicnode.com", "https://base.drpc.org"];

/** Baca saldo ETH banyak wallet dalam SATU request, biar nggak kena rate limit RPC. */
export function createBalanceReader(rpcUrl: string) {
  const urls = [...new Set([rpcUrl, ...BACKUP_RPCS])];
  const client = createPublicClient({
    chain: base,
    transport: fallback(urls.map((u) => http(u, { timeout: 8_000 })), { retryCount: 1 }),
  });

  return async function readBalances(addrs: Address[]): Promise<{ block: bigint; balances: bigint[] }> {
    if (!addrs.length) return { block: 0n, balances: [] };
    const [block, data] = await client.readContract({
      address: MULTICALL3,
      abi: ABI,
      functionName: "aggregate",
      args: [
        addrs.map((a) => ({
          target: MULTICALL3,
          callData: encodeFunctionData({ abi: ABI, functionName: "getEthBalance", args: [a] }),
        })),
      ],
    });
    return { block, balances: data.map((d) => BigInt(d)) };
  };
}
