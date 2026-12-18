/**
 * Harga ETH/USD. Dicoba dari beberapa sumber publik (tanpa API key), disimpen di memori.
 * Kalau semua sumber gagal dan data udah basi, harga USD disembunyiin (bukan nampilin angka salah).
 */
let cached: { price: number; at: number } | undefined;
const MAX_AGE_MS = 30 * 60_000;

async function getJson(url: string): Promise<any> {
  const r = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

const sources: [string, () => Promise<number>][] = [
  ["coinbase", async () => Number((await getJson("https://api.coinbase.com/v2/prices/ETH-USD/spot")).data.amount)],
  ["coingecko", async () => Number((await getJson("https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd")).ethereum.usd)],
];

/** Ambil harga terbaru. Balikin true kalau berhasil. Nggak pernah throw. */
export async function refreshEthUsd(): Promise<boolean> {
  for (const [name, get] of sources) {
    try {
      const p = await get();
      if (Number.isFinite(p) && p > 1 && p < 1_000_000) {
        cached = { price: p, at: Date.now() };
        return true;
      }
      console.error(`harga ETH dari ${name} nggak masuk akal:`, p);
    } catch (e) {
      console.error(`harga ETH dari ${name} gagal:`, (e as Error)?.message ?? e);
    }
  }
  return false;
}

/** Harga terakhir yang diketahui (USD per 1 ETH), atau null kalau belum ada / udah basi. */
export function ethUsdCached(): number | null {
  return cached && Date.now() - cached.at < MAX_AGE_MS ? cached.price : null;
}
