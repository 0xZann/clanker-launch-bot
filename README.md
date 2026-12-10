# Clanker Launch Bot (Base)

Bot Telegram buat launch token Clanker v5 di Base: dev buy, gambar/deskripsi/sosmed, bagi reward fee, sama buy/sell tax.

## Setup

1. Install Node.js 20+.
2. `npm install`
3. `cp .env.example .env`, terus isi:
   - `BOT_TOKEN`: dari @BotFather
   - `PRIVATE_KEY`: wallet **khusus deploy** (jangan wallet utama), isi ETH secukupnya
   - `ALLOWED_USER_IDS`: user ID Telegram lo (cek di @userinfobot)
   - `RPC_URL`: RPC Base sendiri lebih stabil daripada yang public
4. `npm start`

## Deploy ke Railway (nyala 24 jam)

1. Upload folder ini ke repo GitHub **private**. File `.env` jangan ikut di-upload (udah diatur di `.gitignore`).
2. Di railway.com: New Project → Deploy from GitHub repo → pilih repo-nya.
3. Buka tab **Variables**, terus isi `BOT_TOKEN`, `PRIVATE_KEY`, `ALLOWED_USER_IDS`, `RPC_URL`, `MAX_DEV_BUY_ETH`.
4. Railway bakal build dan start otomatis. Cek di tab **Deployments → Logs**, harus muncul `Bot jalan. Deployer: 0x...`.
5. Jangan jalanin bot yang sama di laptop barengan sama Railway, nanti error 409 (bentrok).

## Pakai

- `/launch`: wizard 9 langkah, ketik `-` buat skip langkah opsional
- `/wallet`: cek alamat & saldo deployer
- `/cancel`: batalin

Sebelum kirim, bot nampilin ringkasan dan nunggu lo pencet **✅ Launch**.

Format reward (total harus 10000 bps = 100%):
```
0xAlamat1 7000
0xAlamat2 3000
```

## Catatan
- Gambar harus berupa URL (ipfs:// atau https://). Upload dulu ke IPFS (misal Pinata).
- Batas tax 0–30% dicek di bot, tapi kontrak Clanker punya batas sendiri. Kalau ditolak, error-nya muncul sebelum ada transaksi yang dikirim.
- Kalau muncul "status kirim nggak pasti", cek Basescan dulu sebelum launch ulang biar nggak ada token dobel.
- `MAX_DEV_BUY_ETH` buat jaga-jaga kalau salah ketik nominal.
