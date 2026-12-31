import { fallback, http, keccak256, type Hex, type Transport } from "viem";

// RPC publik cadangan, dipakai berurutan kalau RPC_URL gagal / kena limit.
const BACKUP_RPCS = ["https://base-rpc.publicnode.com", "https://base.drpc.org"];

/** RPC_URL dulu, baru cadangan. Batas waktu per request biar bot nggak nge-hang. */
export function rpcTransport(rpcUrl: string, backups = BACKUP_RPCS): Transport {
  const urls = [...new Set([rpcUrl, ...backups])];
  return fallback(urls.map((u) => http(u, { timeout: 8_000 })), { retryCount: 1 });
}

/**
 * Sama kayak di atas, tapi aman buat kirim transaksi: transaksi yang sama bisa kekirim ke
 * lebih dari satu RPC (nonce-nya sama, jadi cuma bisa masuk sekali). Kalau RPC pertama
 * sebenernya udah nerima tapi balasannya error, itu dihitung sukses, bukan "gagal kirim".
 */
export function walletTransport(rpcUrl: string, backups?: string[]): Transport {
  const inner = rpcTransport(rpcUrl, backups);
  return ((opts: Parameters<Transport>[0]) => {
    const t = inner(opts);
    const request = async (args: { method: string; params?: unknown }, options?: unknown) => {
      const send = t.request as (a: unknown, o?: unknown) => Promise<unknown>;
      try {
        return await send(args, options);
      } catch (e) {
        if (args.method !== "eth_sendRawTransaction") throw e;
        const hash = keccak256((args.params as [Hex])[0]);
        const err = e as { message?: string; details?: string };
        if (/already known|already imported|known transaction/i.test(`${err.message} ${err.details}`)) return hash;
        const seen = await send({ method: "eth_getTransactionByHash", params: [hash] }).catch(() => null);
        if (seen) return hash;
        throw e;
      }
    };
    return { ...t, request };
  }) as unknown as Transport;
}
