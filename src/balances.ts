import { createPublicClient, encodeFunctionData, parseAbi, type Address } from "viem";
import { base } from "viem/chains";
import { rpcTransport } from "./rpc.js";

// Multicall3, alamatnya sama di semua chain EVM besar termasuk Base
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const ABI = parseAbi([
  "struct Call { address target; bytes callData; }",
  "function aggregate(Call[] calls) view returns (uint256 blockNumber, bytes[] returnData)",
  "function getEthBalance(address addr) view returns (uint256 balance)",
]);

/** Baca saldo ETH banyak wallet dalam SATU request, biar nggak kena rate limit RPC. */
export function createBalanceReader(rpcUrl: string) {
  const client = createPublicClient({ chain: base, transport: rpcTransport(rpcUrl) });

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
