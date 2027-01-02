# Clanker Launch Bot (Base)

Bot Telegram buat launch token Clanker v5 di Base, multi-wallet, claim creator fee, plus notif saldo & fee masuk.

## Fitur
| Command | Fungsi |
|---|---|
| `/menu` | Menu utama + tombol |
| `/launch` | Launch token (pilih pair, dev buy, gambar, deskripsi, sosmed, tax, bagi reward) |
| `/wallets` | Daftar wallet, saldo, pilih wallet aktif |
| `/newwallet` | Bikin wallet baru (private key ditampilin, nggak kehapus sendiri) |
| `/importwallet` | Import private key |
| `/key` | Lihat private key wallet mana aja (chat pribadi doang) |
| `/renamewallet` | Ganti nama wallet aktif |
| `/track` | Daftarin token lama biar fee-nya bisa di-claim |
| `/sell` | Jual token ke pair-nya (25/50/75/100%), ada perkiraan hasil & konfirmasi |
| `/send` | Kirim ETH atau token dari wallet aktif (bisa `max`) |
| `/claim` | Cek & claim creator fee semua wallet |
| `/cancel` | Batalin proses |

Notif otomatis: **saldo ETH masuk** (cek tiap 30 detik) dan **fee nambah** (cek tiap 5 menit).

Private key disimpen terenkripsi (AES-256-GCM) pakai `WALLET_SECRET`.

## Deploy ke Railway
1. New Project → Deploy from GitHub repo → pilih repo ini.
2. **Variables**: isi `BOT_TOKEN`, `ALLOWED_USER_IDS`, `RPC_URL`, `MAX_DEV_BUY_ETH` (+ `PRIVATE_KEY` opsional). `WALLET_SECRET` nggak perlu: bot bikin otomatis di volume.
3. **Volume (WAJIB buat multi-wallet)**: klik kanan service / Command palette → *Add Volume*, mount path `/data`. Tanpa volume, wallet hasil /newwallet & /importwallet hilang tiap redeploy, jadi bot nolak bikin/import wallet.
4. Cek Logs: harus ada `Bot jalan. N wallet, data di /data`.
5. Jangan jalanin bot yang sama barengan di tempat lain (error 409).

## Lokal
`npm install` → `cp .env.example .env` → isi → `npm start`

## Pair (selain ETH)
- Di langkah 9 `/launch`, pilih pair lewat tombol, atau ketik ticker/nama/CA. Ada 562 pair resmi Clanker v5 di Base: ETH, USDC, 18 crypto (cbBTC, AERO, BNKR, dll), dan 542 stock token (ANTc, NVDAc, TSLAc, dll). Tiap pair dicek lagi ke factory on-chain sebelum dipakai.
- Creator fee dan hasil jual masuk dalam bentuk pair-nya. Token-nya bisa dikirim lewat `/send`.
- Dev buy tetep dibayar pakai ETH. Buat pair selain ETH/USDC, bot nyari rute (ETH → USDC → pair) dan nyimulasiin dulu. Kalau nggak ada rute yang lolos atau pool-nya ketipisan, nggak ada transaksi yang kekirim, dan bot nawarin launch tanpa dev buy.
- Daftar pair ada di `src/pairs-data.ts` (per 21 Des 2026). Pair baru yang belum ada di situ tetep bisa dipakai lewat CA.

## Catatan
- Nilai USD: harga ETH/USD diambil dari Coinbase (cadangan: CoinGecko), diperbarui tiap 60 detik. Kalau semua sumber gagal >30 menit, USD disembunyiin, bukan nampilin angka lama.
- Jual lewat Uniswap V4 Universal Router. Penjualan pertama per token butuh 2 transaksi approve dulu (token → Permit2 → router). Tes pertama pakai jumlah kecil.
- Kalau lo isi `WALLET_SECRET` manual, jangan diganti setelah ada wallet tersimpan.
- Backup private key tiap wallet baru. Kalau volume kehapus, satu-satunya cadangan ya backup lo.
- Gambar: kirim foto langsung di langkah 3 kalau `PINATA_JWT` diisi (auto upload ke IPFS), atau kirim link ipfs:// / https://.
- Kalau muncul "status kirim nggak pasti", cek Basescan dulu sebelum launch ulang.
