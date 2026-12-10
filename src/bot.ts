import "dotenv/config";
import { Bot, InlineKeyboard, type Context } from "grammy";
import { isAddress } from "viem";
import { SEND_UNCERTAIN } from "clanker-sdk/v5";
import { createLauncher, type LaunchConfig, type RewardRecipient } from "./launcher.js";

// ---------- config ----------
const BOT_TOKEN = must("BOT_TOKEN");
const PRIVATE_KEY = must("PRIVATE_KEY") as `0x${string}`;
const RPC_URL = process.env.RPC_URL || "https://mainnet.base.org";
const MAX_DEV_BUY = Number(process.env.MAX_DEV_BUY_ETH || "0.5");
const ALLOWED = new Set(
  must("ALLOWED_USER_IDS").split(",").map((s) => s.trim()).filter(Boolean),
);

function must(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`ENV ${key} belum diisi (cek .env)`);
  return v;
}

const launcher = createLauncher(PRIVATE_KEY, RPC_URL);
const bot = new Bot(BOT_TOKEN);

// ---------- wizard state ----------
type Step =
  | "name" | "symbol" | "image" | "description" | "socials"
  | "buyFee" | "sellFee" | "rewards" | "devBuy" | "confirm";

type Session = { step: Step; cfg: Partial<LaunchConfig> };
const sessions = new Map<number, Session>();
let launching = false; // cegah double launch

const SKIP = ["-", "skip", "lewat"];
const isSkip = (t: string) => SKIP.includes(t.trim().toLowerCase());

const PROMPTS: Record<Exclude<Step, "confirm">, string> = {
  name: "1/9 — Nama token?",
  symbol: "2/9 — Ticker/simbol? (contoh: PEPE)",
  image: "3/9 — URL gambar (ipfs:// atau https://). Ketik - buat skip.",
  description: "4/9 — Deskripsi token. Ketik - buat skip.",
  socials: "5/9 — Link sosmed, pisah koma (X, TG, web). Ketik - buat skip.",
  buyFee: "6/9 — Buy tax (%)? Ketik - buat default 1%.",
  sellFee: "7/9 — Sell tax (%)? Ketik - buat default 1%.",
  rewards:
    "8/9 — Pembagian reward fee. Satu baris per wallet: `alamat bps` (total 10000).\n" +
    "Contoh:\n`0xAbc... 7000`\n`0xDef... 3000`\nKetik - buat 100% ke wallet deployer.",
  devBuy: `9/9 — Dev buy berapa ETH? Ketik 0 kalau nggak mau. (maks ${MAX_DEV_BUY})`,
};

// ---------- guard: cuma user yang diizinkan ----------
bot.use(async (ctx, next) => {
  const id = ctx.from?.id?.toString();
  if (!id || !ALLOWED.has(id)) {
    if (ctx.chat?.type === "private") await ctx.reply("⛔ Lo nggak punya akses ke bot ini.");
    return;
  }
  await next();
});

// ---------- commands ----------
bot.command("start", (ctx) =>
  ctx.reply(
    "🚀 *Clanker Launch Bot* (Base)\n\n" +
      "/launch — mulai launch token baru\n" +
      "/cancel — batalin proses\n" +
      "/wallet — cek alamat & saldo deployer",
    { parse_mode: "Markdown" },
  ),
);

bot.command("wallet", async (ctx) => {
  const bal = await launcher.balance();
  await ctx.reply(`👛 \`${launcher.address}\`\nSaldo: ${bal} ETH`, { parse_mode: "Markdown" });
});

bot.command("cancel", async (ctx) => {
  sessions.delete(ctx.from!.id);
  await ctx.reply("❌ Dibatalin.");
});

bot.command("launch", async (ctx) => {
  sessions.set(ctx.from!.id, { step: "name", cfg: { socials: [], rewards: [] } });
  await ctx.reply(PROMPTS.name);
});

// ---------- wizard handler ----------
bot.on("message:text", async (ctx) => {
  const s = sessions.get(ctx.from.id);
  if (!s || s.step === "confirm") return;
  const t = ctx.message.text.trim();
  const c = s.cfg;

  try {
    switch (s.step) {
      case "name":
        if (t.length < 1 || t.length > 64) throw "Nama 1–64 karakter.";
        c.name = t;
        return next(ctx, s, "symbol");

      case "symbol":
        if (!/^[A-Za-z0-9$]{1,15}$/.test(t)) throw "Simbol 1–15 huruf/angka, tanpa spasi.";
        c.symbol = t.toUpperCase();
        return next(ctx, s, "image");

      case "image":
        if (!isSkip(t)) {
          if (!/^(ipfs|https?):\/\//.test(t)) throw "Harus diawali ipfs:// atau https://";
          c.image = t;
        }
        return next(ctx, s, "description");

      case "description":
        if (!isSkip(t)) c.description = t.slice(0, 1000);
        return next(ctx, s, "socials");

      case "socials":
        if (!isSkip(t)) {
          const urls = t.split(",").map((u) => u.trim()).filter(Boolean);
          if (urls.some((u) => !/^https?:\/\//.test(u))) throw "Semua link harus diawali https://";
          c.socials = urls;
        }
        return next(ctx, s, "buyFee");

      case "buyFee":
        c.buyFee = isSkip(t) ? 1 : parseFee(t);
        return next(ctx, s, "sellFee");

      case "sellFee":
        c.sellFee = isSkip(t) ? 1 : parseFee(t);
        return next(ctx, s, "rewards");

      case "rewards":
        c.rewards = isSkip(t) ? [] : parseRewards(t);
        return next(ctx, s, "devBuy");

      case "devBuy": {
        const n = Number(t.replace(",", "."));
        if (!Number.isFinite(n) || n < 0) throw "Masukin angka, contoh 0.01";
        if (n > MAX_DEV_BUY) throw `Kegedean. Maks ${MAX_DEV_BUY} ETH (ubah MAX_DEV_BUY_ETH di .env).`;
        c.devBuyEth = n.toString();
        s.step = "confirm";
        return showSummary(ctx, c as LaunchConfig);
      }
    }
  } catch (e) {
    await ctx.reply(`⚠️ ${typeof e === "string" ? e : (e as Error).message}\nCoba lagi:`);
  }
});

async function next(ctx: Context, s: Session, step: Exclude<Step, "confirm">) {
  s.step = step;
  await ctx.reply(PROMPTS[step], { parse_mode: step === "rewards" ? "Markdown" : undefined });
}

function parseFee(t: string): number {
  const n = Number(t.replace("%", "").replace(",", "."));
  if (!Number.isFinite(n) || n < 0 || n > 30) throw "Tax harus angka 0–30.";
  return n;
}

function parseRewards(t: string): RewardRecipient[] {
  const rows = t.split("\n").map((l) => l.trim()).filter(Boolean);
  if (rows.length < 1 || rows.length > 7) throw "Minimal 1, maksimal 7 wallet.";
  const list = rows.map((row) => {
    const [addr, bpsStr] = row.split(/\s+/);
    if (!addr || !isAddress(addr)) throw `Alamat nggak valid: ${addr}`;
    const bps = Number(bpsStr);
    if (!Number.isInteger(bps) || bps <= 0) throw `bps nggak valid di baris: ${row}`;
    return { recipient: addr as `0x${string}`, bps };
  });
  const total = list.reduce((a, r) => a + r.bps, 0);
  if (total !== 10_000) throw `Total bps harus 10000 (sekarang ${total}).`;
  return list;
}

async function showSummary(ctx: Context, c: LaunchConfig) {
  const bal = await launcher.balance();
  const rewards = c.rewards.length
    ? c.rewards.map((r) => `  • ${short(r.recipient)} — ${r.bps / 100}%`).join("\n")
    : `  • ${short(launcher.address)} (deployer) — 100%`;

  const text =
    `📋 *Cek dulu sebelum launch*\n\n` +
    `Nama: ${c.name}\nSimbol: $${c.symbol}\n` +
    `Gambar: ${c.image ?? "-"}\nDeskripsi: ${c.description ?? "-"}\n` +
    `Sosmed: ${c.socials.length ? c.socials.join(", ") : "-"}\n` +
    `Tax: buy ${c.buyFee}% / sell ${c.sellFee}%\n` +
    `Reward fee:\n${rewards}\n` +
    `Dev buy: ${Number(c.devBuyEth) > 0 ? `${c.devBuyEth} ETH` : "nggak ada"}\n\n` +
    `Wallet: \`${launcher.address}\`\nSaldo: ${bal} ETH\n\n` +
    `⚠️ Launch itu transaksi on-chain, nggak bisa dibatalin.`;

  const kb = new InlineKeyboard().text("✅ Launch", "go").text("❌ Batal", "no");
  await ctx.reply(text, { parse_mode: "Markdown", reply_markup: kb, link_preview_options: { is_disabled: true } });
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

// ---------- konfirmasi ----------
bot.callbackQuery("no", async (ctx) => {
  sessions.delete(ctx.from.id);
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup();
  await ctx.reply("❌ Launch dibatalin.");
});

bot.callbackQuery("go", async (ctx) => {
  await ctx.answerCallbackQuery();
  const s = sessions.get(ctx.from.id);
  if (!s || s.step !== "confirm") return ctx.reply("Sesi udah habis, mulai lagi pakai /launch");
  if (launching) return ctx.reply("⏳ Masih ada launch yang jalan, tunggu bentar.");

  sessions.delete(ctx.from.id); // tombol nggak bisa dipencet dua kali
  await ctx.editMessageReplyMarkup();
  launching = true;

  try {
    await ctx.reply("🚀 Ngirim transaksi...");
    const result = await launcher.launch(s.cfg as LaunchConfig);

    if (result.error) {
      const error = result.error;
      const raw = (error as any)?.data?.rawName;
      if (raw === SEND_UNCERTAIN) {
        return ctx.reply(
          "⚠️ Status kirim nggak pasti — transaksi MUNGKIN udah masuk.\n" +
            `Cek dulu wallet di https://basescan.org/address/${launcher.address} sebelum /launch lagi, biar nggak double token.`,
        );
      }
      return ctx.reply(`❌ Gagal (belum ada yang kekirim, aman buat coba lagi):\n${error.message}`);
    }
    const { txHash, expectedAddress, waitForTransaction } = result;

    await ctx.reply(
      `📨 Tx terkirim: https://basescan.org/tx/${txHash}\nPrediksi alamat: \`${expectedAddress}\`\nNunggu konfirmasi...`,
      { parse_mode: "Markdown" },
    );

    const res = await waitForTransaction();
    if (res.error) return ctx.reply(`❌ Transaksi gagal: ${res.error.message}`);

    let msg =
      `✅ *$${s.cfg.symbol} live!*\n\n` +
      `CA: \`${res.address}\`\n` +
      `Clanker: https://clanker.world/clanker/${res.address}\n` +
      `Basescan: https://basescan.org/token/${res.address}`;
    if (result.transferError) msg += `\n\n⚠️ Token jadi, tapi transfer dev buy gagal: ${result.transferError.message}`;
    await ctx.reply(msg, { parse_mode: "Markdown", link_preview_options: { is_disabled: true } });
  } catch (e) {
    await ctx.reply(`❌ Error: ${(e as Error).message}`);
  } finally {
    launching = false;
  }
});

bot.catch((err) => console.error("Bot error:", err.error));

console.log(`Bot jalan. Deployer: ${launcher.address}`);
bot.start();
