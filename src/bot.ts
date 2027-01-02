import "dotenv/config";
import { Bot, InlineKeyboard, type Context } from "grammy";
import { formatEther, formatUnits, isAddress, parseUnits, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { SEND_UNCERTAIN } from "clanker-sdk/v5";
import {
  createLauncher,
  publicClientFor,
  txOk,
  type LaunchConfig,
  type Launcher,
  type RewardRecipient,
} from "./launcher.js";
import {
  ETH_PAIR, PAIR_COUNT, POPULAR_PAIRS, isEthPair, requireRegisteredPair, searchPairs, type Pair,
} from "./pairs.js";
import { NO_ROUTE } from "./route.js";
import { createStore, resolveSecret, type StoredWallet, type TrackedToken } from "./store.js";
import { uploadToPinata } from "./ipfs.js";
import { ethUsdCached, refreshEthUsd } from "./price.js";
import { createBalanceReader } from "./balances.js";

// ================= config =================
function must(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`ENV ${key} belum diisi`);
  return v;
}
const BOT_TOKEN = must("BOT_TOKEN");
const RPC_URL = process.env.RPC_URL || "https://mainnet.base.org";
const PINATA_JWT = process.env.PINATA_JWT;
const SELL_SLIPPAGE = Number(process.env.SELL_SLIPPAGE_PCT || "10");
const MAX_DEV_BUY = Number(process.env.MAX_DEV_BUY_ETH || "0.5");
const ALLOWED = must("ALLOWED_USER_IDS").split(",").map((s) => s.trim()).filter(Boolean);
const ON_RAILWAY = !!process.env.RAILWAY_PROJECT_ID;
const VOLUME = process.env.RAILWAY_VOLUME_MOUNT_PATH;
const DATA_DIR = process.env.DATA_DIR || VOLUME || "./data";
// Di Railway tanpa volume, data hilang tiap redeploy → wallet baru/import bisa hilang.
const PERSISTENT = !ON_RAILWAY || !!VOLUME;

const BALANCE_POLL_MS = 30_000;
const FEE_POLL_MS = 5 * 60_000;

const store = createStore(DATA_DIR, resolveSecret(DATA_DIR, process.env.WALLET_SECRET));
const pub = publicClientFor(RPC_URL);
const readBalances = createBalanceReader(RPC_URL);
const bot = new Bot(BOT_TOKEN);

// Wallet dari ENV PRIVATE_KEY otomatis jadi Wallet 1
if (process.env.PRIVATE_KEY) {
  const pk = process.env.PRIVATE_KEY as `0x${string}`;
  store.addWallet("Wallet 1", privateKeyToAccount(pk).address, pk);
}

const launchers = new Map<string, Launcher>();
function launcherOf(w: StoredWallet): Launcher {
  const k = w.address.toLowerCase();
  if (!launchers.has(k)) launchers.set(k, createLauncher(store.privateKeyOf(w), RPC_URL));
  return launchers.get(k)!;
}

// ================= helpers =================
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const eth = (wei: bigint) => {
  const n = Number(formatEther(wei));
  return n === 0 ? "0" : n < 0.0001 ? "~0" : n.toFixed(4).replace(/\.?0+$/, "");
};
const usdFmt = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** " (~$55.20)" buat jumlah ETH tertentu, atau "" kalau harga belum ada. */
const usdTag = (ethAmount: number) => {
  const p = ethUsdCached();
  if (!p) return "";
  const v = ethAmount * p;
  return v < 0.01 ? " (~$0)" : ` (~$${usdFmt(v)})`;
};
/** "0.0175 ETH (~$55.20)" */
const ethv = (wei: bigint) => `${eth(wei)} ETH${usdTag(Number(formatEther(wei)))}`;
/** Jumlah dalam pair token: ETH/USDC pakai nilai USD, sisanya jumlah token aja. */
const pairv = (v: bigint, p: Pair) =>
  isEthPair(p) ? ethv(v) : p.symbol === "USDC" ? `${fmtAmt(v, 6)} USDC` : `${fmtAmt(v, p.decimals)} ${esc(p.symbol)}`;
const priceHint = () => {
  const p = ethUsdCached();
  return p ? `\nHarga ETH sekarang: ~$${usdFmt(p)}` : "";
};
const html = { parse_mode: "HTML" as const, link_preview_options: { is_disabled: true } };
/** Pesan error singkat. URL RPC disensor (bisa ada API key), dan dipotong biar muat di Telegram. */
const errMsg = (e: unknown) => {
  const v = e as { shortMessage?: string; details?: string; message?: string } | undefined;
  const raw = typeof e === "string"
    ? e
    : v?.shortMessage
      ? v.shortMessage + (v.details && !v.shortMessage.includes(v.details) ? ` (${v.details})` : "")
      : v?.message ?? String(e);
  return raw.split(RPC_URL).join("[RPC_URL]").slice(0, 500);
};
/** Balasan hasil transaksi. ok null = udah kekirim tapi statusnya belum kebaca. */
const txResult = (ok: boolean | null, hash: string, done: string) =>
  (ok ? `✅ ${done}` : ok === null
    ? "⚠️ Udah kekirim, tapi statusnya belum kebaca. Cek link ini dulu sebelum ngulang, biar nggak dobel:"
    : "❌ Transaksi revert") + `\nhttps://basescan.org/tx/${hash}`;

/** Kirim teks panjang jadi beberapa pesan (batas Telegram 4096). Tombol nempel di pesan terakhir. */
async function replyLines(ctx: Context, lines: string[], kb?: InlineKeyboard) {
  const parts: string[] = [];
  let cur = "";
  for (const l of lines) {
    if (cur && cur.length + l.length > 3800) {
      parts.push(cur);
      cur = "";
    }
    cur += (cur ? "\n" : "") + l;
  }
  parts.push(cur);
  for (const [i, p] of parts.entries())
    await ctx.reply(p, i === parts.length - 1 && kb ? { ...html, reply_markup: kb } : html);
}

/** Saldo semua alamat, atau null kalau semua RPC gagal. */
async function balancesOrNull(addrs: Address[]): Promise<bigint[] | null> {
  try {
    return (await readBalances(addrs)).balances;
  } catch (e) {
    console.error("baca saldo gagal:", errMsg(e));
    return null;
  }
}
/** Saldo satu alamat buat ditampilin; "?" kalau RPC gagal, biar menu tetap kebuka. */
async function balText(addr: Address): Promise<string> {
  const b = await balancesOrNull([addr]);
  return b ? ethv(b[0]) : "? (RPC lagi gagal)";
}

async function notifyAll(text: string) {
  for (const id of ALLOWED) {
    await bot.api.sendMessage(id, text, html).catch(() => {});
  }
}

// ================= session / mode =================
type LaunchStep =
  | "name" | "symbol" | "image" | "description" | "socials"
  | "buyFee" | "sellFee" | "rewards" | "pair" | "devBuy" | "confirm";
type SendAsset = { kind: "eth" } | { kind: "token"; token: Address; symbol: string; decimals: number };
type Session =
  | { mode: "launch"; step: LaunchStep; cfg: Partial<LaunchConfig>; wallet: `0x${string}` }
  | { mode: "import" }
  | { mode: "rename" }
  | { mode: "track" }
  | { mode: "sellca" }
  | { mode: "send"; step: "to" | "amount"; asset: SendAsset; to?: Address };
const sessions = new Map<number, Session>();
let busy = false; // satu transaksi dalam satu waktu

// ================= guard =================
bot.use(async (ctx, next) => {
  const id = ctx.from?.id?.toString();
  if (!id || !ALLOWED.includes(id)) {
    if (ctx.chat?.type === "private") await ctx.reply("⛔ Lo nggak punya akses ke bot ini.");
    return;
  }
  await next();
});

// ================= menu =================
const COMMANDS = [
  { command: "menu", description: "Buka menu utama" },
  { command: "launch", description: "Launch token baru" },
  { command: "wallets", description: "Daftar wallet & pilih wallet aktif" },
  { command: "sell", description: "Jual token (25/50/75/100%)" },
  { command: "send", description: "Kirim ETH / token ke alamat lain" },
  { command: "claim", description: "Cek & claim creator fee" },
  { command: "track", description: "Daftarin token lama buat claim fee" },
  { command: "newwallet", description: "Bikin wallet baru" },
  { command: "importwallet", description: "Import private key" },
  { command: "key", description: "Lihat private key wallet" },
  { command: "renamewallet", description: "Ganti nama wallet aktif" },
  { command: "cancel", description: "Batalin proses" },
];

const menuKb = () =>
  new InlineKeyboard()
    .text("🚀 Launch", "m:launch").text("👛 Wallets", "m:wallets").row()
    .text("💰 Jual token", "m:sell").text("💸 Claim fee", "m:claim").row()
    .text("📤 Send", "m:send").text("📌 Track token", "m:track").row()
    .text("➕ Wallet baru", "m:newwallet").text("📥 Import", "m:importwallet").row()
    .text("🔑 Private key", "m:key");

async function showMenu(ctx: Context) {
  const w = store.active();
  const bal = w ? await balText(w.address) : "-";
  await ctx.reply(
    `🚀 <b>Clanker Launch Bot</b> · Base\n\n` +
      (w
        ? `Wallet aktif: <b>${esc(w.name)}</b>\n<code>${w.address}</code>\nSaldo: ${bal}`
        : `Belum ada wallet. Pakai /newwallet atau /importwallet dulu.`) +
      (PERSISTENT ? "" : `\n\n⚠️ <b>Volume Railway belum dipasang</b>, wallet baru/import bakal hilang pas redeploy.`),
    { ...html, reply_markup: menuKb() },
  );
}

bot.command(["start", "menu"], showMenu);
bot.command("cancel", async (ctx) => {
  sessions.delete(ctx.from!.id);
  await ctx.reply("❌ Dibatalin.");
});

// ================= wallets =================
async function showWallets(ctx: Context) {
  const ws = store.wallets();
  if (!ws.length) return ctx.reply("Belum ada wallet. Pakai /newwallet atau /importwallet.");
  const act = store.activeIndex();
  const bals = await balancesOrNull(ws.map((w) => w.address));
  const lines = ws.map(
    (w, i) =>
      `${i === act ? "🟢" : "⚪️"} <b>${esc(w.name)}</b> <code>${short(w.address)}</code>\n` +
      `   Saldo: ${bals ? ethv(bals[i]) : "?"}`,
  );
  const kb = new InlineKeyboard();
  ws.forEach((w, i) => {
    if (i !== act) kb.text(`Pakai ${w.name}`, `w:use:${i}`).row();
  });
  const footer = !bals
    ? "\n\n⚠️ RPC lagi gagal, saldo nggak kebaca (bukan berarti kosong). Coba /wallets lagi bentar."
    : ws.length > 1
      ? `\n\n<b>Total:</b> ${ethv(bals.reduce((a, b) => a + b, 0n))}`
      : "";
  await replyLines(ctx, ["👛 <b>Wallet lo</b>\n", ...lines, footer.replace(/^\n/, "")].filter(Boolean), kb);
}
bot.command("wallets", showWallets);

bot.callbackQuery(/^w:use:(\d+)$/, async (ctx) => {
  store.setActive(Number(ctx.match[1]));
  await ctx.answerCallbackQuery({ text: `Aktif: ${store.active()!.name}` });
  await ctx.deleteMessage().catch(() => {});
  await showWallets(ctx);
});

async function newWallet(ctx: Context) {
  if (!PERSISTENT) return ctx.reply("⚠️ Pasang Volume di Railway dulu (mount ke /data), biar wallet nggak hilang pas redeploy.");
  const pk = generatePrivateKey();
  const addr = privateKeyToAccount(pk).address;
  const w = store.addWallet(`Wallet ${store.wallets().length + 1}`, addr, pk);
  await ctx.reply(`✅ <b>${esc(w.name)}</b> dibuat\n<code>${addr}</code>`, html);
  await showKey(ctx, w);
}
bot.command("newwallet", newWallet);

/** Kirim private key wallet. Pesannya nggak kehapus sendiri, user yang mutusin lewat tombol. */
async function showKey(ctx: Context, w: StoredWallet) {
  if (ctx.chat?.type !== "private") return ctx.reply("⚠️ Private key cuma bisa dibuka di chat pribadi sama bot. Ketik /key di sana.");
  await ctx.reply(
    `🔑 Private key <b>${esc(w.name)}</b>\n<code>${w.address}</code>\n\n` +
      `<tg-spoiler><code>${store.privateKeyOf(w)}</code></tg-spoiler>\n\n` +
      `Tap buat lihat & salin. Jangan kasih ke siapa pun.`,
    { ...html, reply_markup: new InlineKeyboard().text("🗑 Hapus pesan ini", "k:del") },
  );
}
async function pickKey(ctx: Context) {
  const ws = store.wallets();
  if (!ws.length) return ctx.reply("Belum ada wallet. Pakai /newwallet atau /importwallet.");
  const kb = new InlineKeyboard();
  ws.forEach((w, i) => kb.text(`🔑 ${w.name} · ${short(w.address)}`, `k:${i}:${w.address.slice(2, 10)}`).row());
  await ctx.reply("Mau lihat private key wallet yang mana?", { reply_markup: kb });
}
bot.command("key", pickKey);
bot.callbackQuery("k:del", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
});
bot.callbackQuery(/^k:(\d+):([0-9a-fA-F]{8})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const w = store.wallets()[Number(ctx.match[1])];
  if (!w || w.address.slice(2, 10) !== ctx.match[2]) return ctx.reply("Wallet nggak ketemu, coba /key lagi.");
  await showKey(ctx, w).catch((e) => ctx.reply(`❌ Gagal buka private key: ${esc(errMsg(e))}`, html));
});

async function startImport(ctx: Context) {
  if (!PERSISTENT) return ctx.reply("⚠️ Pasang Volume di Railway dulu (mount ke /data), biar wallet nggak hilang pas redeploy.");
  sessions.set(ctx.from!.id, { mode: "import" });
  await ctx.reply("📥 Kirim private key-nya (0x + 64 karakter).\n/cancel buat batal.");
}
bot.command("importwallet", startImport);

bot.command("renamewallet", async (ctx) => {
  if (!store.active()) return ctx.reply("Belum ada wallet.");
  sessions.set(ctx.from!.id, { mode: "rename" });
  await ctx.reply(`✏️ Nama baru buat <b>${esc(store.active()!.name)}</b>?`, html);
});

// ================= track & claim =================
async function startTrack(ctx: Context) {
  if (!store.active()) return ctx.reply("Belum ada wallet.");
  sessions.set(ctx.from!.id, { mode: "track" });
  await ctx.reply(`📌 Kirim CA token Clanker v5 yang fee-nya masuk ke <b>${esc(store.active()!.name)}</b>.`, html);
}
bot.command("track", startTrack);

type FeeGroup = { pair: Pair; tokens: TrackedToken[]; owed: bigint };
/** Kelompokin token wallet per pair, terus cek fee tiap pair. Yang gagal nggak nahan yang lain. */
async function feeGroups(w: StoredWallet): Promise<{ groups: FeeGroup[]; failed: TrackedToken[] }> {
  const L = launcherOf(w);
  const map = new Map<string, FeeGroup>();
  const failed: TrackedToken[] = [];
  for (const t of store.tokensOf(w.address)) {
    try {
      const pair = await L.pairOf(t.address);
      const k = pair.address.toLowerCase();
      const g = map.get(k);
      if (g) g.tokens.push(t);
      else map.set(k, { pair, tokens: [t], owed: await L.availableFees(t.address) });
    } catch (e) {
      console.error("cek fee", t.address, errMsg(e));
      failed.push(t);
    }
  }
  return { groups: [...map.values()], failed };
}

async function showClaim(ctx: Context) {
  const ws = store.wallets();
  if (!ws.length) return ctx.reply("Belum ada wallet.");
  const kb = new InlineKeyboard();
  const lines: string[] = ["💸 <b>Creator fee</b>\n"];
  const withTok = [...ws.entries()].filter(([, w]) => store.tokensOf(w.address).length);
  // Fee dibayar pakai pair token-nya, jadi dihitung & di-claim per pair. Dicek 6 wallet sekaligus.
  const results: Awaited<ReturnType<typeof feeGroups>>[] = [];
  for (let n = 0; n < withTok.length; n += 6)
    results.push(...(await Promise.all(withTok.slice(n, n + 6).map(([, w]) => feeGroups(w)))));
  let buttons = 0;
  for (const [n, [i, w]] of withTok.entries()) {
    const { groups, failed } = results[n];
    const rows = groups.map(
      (g) => `   ${g.tokens.map((t) => "$" + esc(t.symbol)).join(", ")} → siap claim: <b>${pairv(g.owed, g.pair)}</b>`,
    );
    if (failed.length) rows.push(`   ⚠️ Gagal cek: ${failed.map((t) => "$" + esc(t.symbol)).join(", ")}`);
    lines.push(`👛 <b>${esc(w.name)}</b> <code>${short(w.address)}</code>`, ...rows, "");
    // Telegram maksimal 100 tombol per pesan
    for (const g of groups)
      if (g.owed > 0n && buttons++ < 95) kb.text(`💸 Claim ${g.pair.symbol} · ${w.name}`, `c:${i}:${g.pair.address}`).row();
  }
  kb.text("🔄 Refresh", "m:claim");
  const empty = ws.length - withTok.length;
  if (empty) lines.push(`${empty} wallet ${withTok.length ? "lain " : ""}belum ada token ke-track (pakai /track).\n`);
  if (results.some((x) => x.failed.length)) lines.push("⚠️ Yang gagal cek itu karena RPC, bukan berarti fee-nya kosong. Coba /claim lagi bentar.\n");
  lines.push("<i>Satu claim narik semua fee wallet itu dari semua pool dengan pair yang sama.</i>");
  await replyLines(ctx, lines, kb);
}
let claimChecking = false;
/** Cek fee jalan di belakang, biar perintah lain nggak ikut ngantri nungguin. Cuma baca, bukan transaksi. */
async function startClaimCheck(ctx: Context) {
  if (claimChecking) return ctx.reply("⏳ Fee masih dicek, tunggu bentar.");
  claimChecking = true;
  try {
    await ctx.reply("⏳ Ngecek fee semua wallet...");
  } catch (e) {
    claimChecking = false;
    throw e;
  }
  showClaim(ctx)
    .catch(async (e) => {
      console.error("cek claim:", errMsg(e));
      await ctx.reply(`❌ Gagal cek fee: ${esc(errMsg(e))}`, html).catch(() => {});
    })
    .finally(() => { claimChecking = false; });
}
bot.command("claim", startClaimCheck);

bot.callbackQuery(/^c:(\d+):(0x[0-9a-fA-F]{40})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const w = store.wallets()[Number(ctx.match[1])];
  if (!w) return ctx.reply("Wallet nggak ketemu.");
  if (busy) return ctx.reply("⏳ Masih ada transaksi lain, tunggu bentar.");
  busy = true;
  try {
    await ctx.editMessageReplyMarkup().catch(() => {});
    const { groups } = await feeGroups(w);
    const g = groups.find((x) => x.pair.address.toLowerCase() === ctx.match[2].toLowerCase());
    if (!g) return ctx.reply("Token buat pair itu nggak ketemu, coba /claim lagi.");
    await ctx.reply(`⏳ Claim fee ${esc(g.pair.symbol)} ${esc(w.name)}...`, html);
    const { txHash, error } = await launcherOf(w).claimFees(g.tokens[0].address);
    if (error) return ctx.reply(`❌ Gagal: ${esc(errMsg(error))}`, html);
    await ctx.reply(txResult(await txOk(pub, txHash), txHash, `Fee ${esc(g.pair.symbol)} ke-claim ke ${esc(w.name)}`), html);
  } catch (e) {
    await ctx.reply(`❌ Error: ${esc(errMsg(e))}`, html);
  } finally {
    busy = false;
  }
});

// ================= launch wizard =================
const PROMPTS: Record<Exclude<LaunchStep, "confirm">, string> = {
  name: "1/10 · Nama token?",
  symbol: "2/10 · Ticker/simbol? (contoh: PEPE)",
  image: PINATA_JWT
    ? "3/10 · Kirim <b>foto</b> logo token (atau link ipfs:// / https://). Ketik - buat skip."
    : "3/10 · URL gambar (ipfs:// atau https://). Ketik - buat skip.",
  description: "4/10 · Deskripsi token. Ketik - buat skip.",
  socials: "5/10 · Link sosmed, pisah koma (X, TG, web). Ketik - buat skip.",
  buyFee: "6/10 · Buy tax (%)? Ketik - buat default 1%.",
  sellFee: "7/10 · Sell tax (%)? Ketik - buat default 1%.",
  rewards:
    "8/10 · Pembagian reward fee. Satu baris per wallet: <code>alamat bps</code> (total 10000).\n" +
    "Contoh:\n<code>0xAbc... 7000</code>\n<code>0xDef... 3000</code>\nKetik - buat 100% ke wallet deployer.",
  pair:
    `9/10 · Token-nya mau di-pair sama apa? Pilih di bawah, atau ketik ticker/nama/CA (contoh: <code>AAPL</code>, <code>Nvidia</code>).\n` +
    `Ada ${PAIR_COUNT} pair resmi: ETH, USDC, crypto, dan stock token. Ketik - buat ETH.\n` +
    `<i>Creator fee dan hasil jual nanti masuknya dalam bentuk pair ini.</i>`,
  devBuy: `10/10 · Dev buy berapa ETH? Ketik 0 kalau nggak mau. (maks ${MAX_DEV_BUY})`,
};
/** Tombol pilihan pair, 3 per baris. */
function pairKb(list: Pair[], withName = false) {
  const kb = new InlineKeyboard();
  list.forEach((p, i) => {
    kb.text(withName ? `${p.symbol} · ${p.name}`.slice(0, 40) : p.symbol, `p:${p.address}`);
    if (withName || i % 3 === 2) kb.row();
  });
  return kb;
}
const isSkip = (t: string) => ["-", "skip", "lewat"].includes(t.trim().toLowerCase());

async function startLaunch(ctx: Context) {
  const w = store.active();
  if (!w) return ctx.reply("Belum ada wallet. Pakai /newwallet atau /importwallet dulu.");
  sessions.set(ctx.from!.id, { mode: "launch", step: "name", cfg: { socials: [], rewards: [] }, wallet: w.address });
  await ctx.reply(`Launch pakai <b>${esc(w.name)}</b> (<code>${short(w.address)}</code>)\n\n${PROMPTS.name}`, html);
}
bot.command("launch", startLaunch);

/** Simpen pair (setelah dicek ke factory), lanjut ke dev buy. */
async function choosePair(ctx: Context, s: Extract<Session, { mode: "launch" }>, address: Address) {
  const p = await requireRegisteredPair(pub, address);
  if (s.step !== "pair") return; // keburu dipilih lewat tombol lain
  s.cfg.pair = p;
  s.step = "devBuy";
  await ctx.reply(
    `🔗 Pair: <b>${esc(p.symbol)}</b>${p.name !== p.symbol ? ` (${esc(p.name)})` : ""}\n\n` +
      PROMPTS.devBuy +
      (isEthPair(p) ? "" : `\nTetep bayar pakai ETH, otomatis dituker ke ${esc(p.symbol)} dulu.`) +
      priceHint(),
    html,
  );
}

bot.callbackQuery(/^p:(0x[0-9a-fA-F]{40})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const s = sessions.get(ctx.from.id);
  if (!s || s.mode !== "launch" || s.step !== "pair") return ctx.reply("Langkah pilih pair udah lewat. Mulai lagi pakai /launch");
  await choosePair(ctx, s, ctx.match[1] as Address).catch((e) => ctx.reply(`⚠️ ${esc(errMsg(e))}`, html));
});

// tombol menu
bot.callbackQuery(/^m:(\w+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const map: Record<string, (c: Context) => unknown> = {
    launch: startLaunch, wallets: showWallets, claim: startClaimCheck,
    track: startTrack, newwallet: newWallet, importwallet: startImport, sell: showSell, send: showSend, key: pickKey,
  };
  await map[ctx.match[1]]?.(ctx);
});

// ================= foto buat gambar token =================
bot.on(["message:photo", "message:document"], async (ctx) => {
  const s = sessions.get(ctx.from.id);
  if (!s || s.mode !== "launch" || s.step !== "image") return;
  if (!PINATA_JWT) return ctx.reply("Upload foto belum aktif (PINATA_JWT belum diisi). Kirim link gambarnya aja.");

  const doc = ctx.message.document;
  if (doc && !doc.mime_type?.startsWith("image/")) return ctx.reply("File-nya harus gambar.");
  const fileId = doc ? doc.file_id : ctx.message.photo!.at(-1)!.file_id; // resolusi paling gede
  const mime = doc?.mime_type ?? "image/jpeg";

  try {
    const wait = await ctx.reply("⏳ Upload gambar ke IPFS...");
    const file = await ctx.api.getFile(fileId);
    if (!file.file_path) throw new Error("Telegram nggak ngasih file-nya");
    const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`);
    if (!r.ok) throw new Error(`Gagal download dari Telegram (${r.status})`);
    const buf = await r.arrayBuffer();
    if (buf.byteLength > 5 * 1024 * 1024) throw new Error("Gambar maks 5 MB");

    const ext = mime.split("/")[1]?.replace("jpeg", "jpg") || "jpg";
    const uri = await uploadToPinata(PINATA_JWT, buf, `${s.cfg.symbol ?? "token"}.${ext}`, mime);
    s.cfg.image = uri;
    await ctx.api.deleteMessage(wait.chat.id, wait.message_id).catch(() => {});
    await ctx.reply(`✅ Gambar ke-upload: <code>${uri}</code>`, html);
    s.step = "description";
    await ctx.reply(PROMPTS.description, html);
  } catch (e) {
    await ctx.reply(`⚠️ ${esc(errMsg(e))}
Coba kirim ulang, kirim link, atau ketik - buat skip.`, html);
  }
});

// ================= jual token =================
type PendingSell = { wallet: Address; token: Address; symbol: string; decimals: number; amount?: bigint; minOut?: bigint };
const pendingSell = new Map<number, PendingSell>();

async function showSell(ctx: Context) {
  const w = store.active();
  if (!w) return ctx.reply("Belum ada wallet.");
  const toks = store.tokensOf(w.address);
  const kb = new InlineKeyboard();
  const lines: string[] = [];
  for (const t of toks) {
    const bal = await launcherOf(w).seller.tokenInfo(t.address).catch(() => null);
    if (!bal) lines.push(`⚠️ $${esc(t.symbol)}: saldo nggak kebaca (RPC gagal), bukan berarti kosong`);
    if (!bal || bal.balance === 0n) continue;
    lines.push(`• $${esc(t.symbol)}: ${fmtAmt(bal.balance, bal.decimals)}`);
    kb.text(`Jual $${t.symbol}`, `s:a:${t.address}`).row();
  }
  kb.text("🔎 Jual token lain (CA)", "s:ca");
  await ctx.reply(
    `💰 <b>Jual token</b> · ${esc(w.name)}\n\n` +
      (lines.length ? lines.join("\n") : "Belum ada token ke-track yang ada saldonya.") +
      `\n\nSlippage: ${SELL_SLIPPAGE}% (atur SELL_SLIPPAGE_PCT)`,
    { ...html, reply_markup: kb },
  );
}
bot.command("sell", showSell);

const fmtAmt = (v: bigint, d: number) => {
  const n = Number(formatUnits(v, d));
  return n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 6 : 2 });
};

async function pickSellToken(ctx: Context, token: Address) {
  const w = store.active();
  if (!w) return ctx.reply("Belum ada wallet.");
  const info = await launcherOf(w).seller.tokenInfo(token);
  if (info.balance === 0n) return ctx.reply(`Saldo $${esc(info.symbol)} di ${esc(w.name)} kosong.`, html);
  pendingSell.set(ctx.from!.id, { wallet: w.address, token, symbol: info.symbol, decimals: info.decimals });
  const kb = new InlineKeyboard()
    .text("25%", "s:p:25").text("50%", "s:p:50").text("75%", "s:p:75").text("100%", "s:p:100");
  await ctx.reply(
    `💰 <b>$${esc(info.symbol)}</b>\nSaldo: ${fmtAmt(info.balance, info.decimals)}\nWallet: ${esc(w.name)}\n\nMau jual berapa?`,
    { ...html, reply_markup: kb },
  );
}

bot.callbackQuery(/^s:a:(0x[0-9a-fA-F]{40})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  await pickSellToken(ctx, ctx.match[1] as Address).catch((e) => ctx.reply(`⚠️ ${esc(errMsg(e))}`, html));
});

bot.callbackQuery("s:ca", async (ctx) => {
  await ctx.answerCallbackQuery();
  sessions.set(ctx.from.id, { mode: "sellca" });
  await ctx.reply("🔎 Kirim CA token yang mau dijual.");
});

bot.callbackQuery(/^s:p:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const p = pendingSell.get(ctx.from.id);
  if (!p) return ctx.reply("Sesi habis, mulai lagi pakai /sell");
  const w = store.wallets().find((x) => x.address === p.wallet);
  if (!w) return ctx.reply("Wallet nggak ketemu.");
  try {
    const pct = BigInt(ctx.match[1]);
    const { balance } = await launcherOf(w).seller.tokenInfo(p.token);
    const amount = pct === 100n ? balance : (balance * pct) / 100n;
    if (amount === 0n) return ctx.reply("Jumlahnya 0.");
    const [out, pair] = await Promise.all([launcherOf(w).seller.quote(p.token, amount), launcherOf(w).pairOf(p.token)]);
    const minOut = (out * BigInt(Math.round((100 - SELL_SLIPPAGE) * 100))) / 10_000n;
    p.amount = amount;
    p.minOut = minOut;
    await ctx.editMessageReplyMarkup().catch(() => {});
    await ctx.reply(
      `📋 <b>Konfirmasi jual</b>\n\n` +
        `Jual: ${fmtAmt(amount, p.decimals)} $${esc(p.symbol)} (${pct}%)\n` +
        `Perkiraan dapet: <b>${pairv(out, pair)}</b> (udah potong tax)\n` +
        `Minimal (slippage ${SELL_SLIPPAGE}%): ${pairv(minOut, pair)}\n` +
        (isEthPair(pair) ? "" : `Hasilnya masuk sebagai <b>${esc(pair.symbol)}</b>, bukan ETH.\n`) +
        `Wallet: ${esc(w.name)}`,
      { ...html, reply_markup: new InlineKeyboard().text("✅ Jual", "s:go").text("❌ Batal", "s:no") },
    );
  } catch (e) {
    await ctx.reply(`⚠️ Gagal ambil harga: ${esc(errMsg(e))}`, html);
  }
});

bot.callbackQuery("s:no", async (ctx) => {
  pendingSell.delete(ctx.from.id);
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup().catch(() => {});
  await ctx.reply("❌ Batal jual.");
});

bot.callbackQuery("s:go", async (ctx) => {
  await ctx.answerCallbackQuery();
  const p = pendingSell.get(ctx.from.id);
  pendingSell.delete(ctx.from.id);
  if (!p?.amount || p.minOut === undefined) return ctx.reply("Sesi habis, mulai lagi pakai /sell");
  const w = store.wallets().find((x) => x.address === p.wallet);
  if (!w) return ctx.reply("Wallet nggak ketemu.");
  if (busy) return ctx.reply("⏳ Masih ada transaksi lain, tunggu bentar.");
  busy = true;
  await ctx.editMessageReplyMarkup().catch(() => {});
  try {
    await ctx.reply("⏳ Approve (kalau perlu) & jual...");
    const { hash, ok } = await launcherOf(w).seller.sell(p.token, p.amount, p.minOut);
    await ctx.reply(txResult(ok, hash, "Kejual!"), html);
  } catch (e) {
    await ctx.reply(`❌ Gagal jual (belum ada swap yang kekirim kalau gagal di simulasi):\n${esc(errMsg(e).slice(0, 400))}`, html);
  } finally {
    busy = false;
  }
});

// ================= kirim saldo =================
type PendingSend = { wallet: Address; asset: SendAsset; to: Address; amount: bigint };
const pendingSend = new Map<number, PendingSend>();

async function showSend(ctx: Context) {
  const w = store.active();
  if (!w) return ctx.reply("Belum ada wallet.");
  const L = launcherOf(w);
  const bal = await pub.getBalance({ address: w.address });
  const kb = new InlineKeyboard().text(`ETH (${eth(bal)})`, "x:eth").row();
  for (const t of store.tokensOf(w.address)) {
    const info = await L.seller.tokenInfo(t.address).catch(() => null);
    if (info && info.balance > 0n) kb.text(`$${t.symbol} (${fmtAmt(info.balance, info.decimals)})`, `x:t:${t.address}`).row();
  }
  // Pair token (USDC, stock token, dll) hasil jual / claim fee
  const seen = new Set(store.tokensOf(w.address).map((t) => t.address.toLowerCase()));
  for (const t of store.tokensOf(w.address)) {
    const p = await L.pairOf(t.address).catch(() => null);
    if (!p || isEthPair(p) || seen.has(p.address.toLowerCase())) continue;
    seen.add(p.address.toLowerCase());
    const info = await L.seller.tokenInfo(p.address).catch(() => null);
    if (info && info.balance > 0n) kb.text(`${p.symbol} (${fmtAmt(info.balance, info.decimals)})`, `x:t:${p.address}`).row();
  }
  await ctx.reply(`📤 <b>Kirim dari ${esc(w.name)}</b>\nSaldo ETH: ${ethv(bal)}\nPilih yang mau dikirim:`, { ...html, reply_markup: kb });
}
bot.command("send", showSend);

bot.callbackQuery("x:eth", async (ctx) => {
  await ctx.answerCallbackQuery();
  sessions.set(ctx.from.id, { mode: "send", step: "to", asset: { kind: "eth" } });
  await ctx.reply("📤 Kirim ETH ke alamat mana? (0x...)\n/cancel buat batal");
});

bot.callbackQuery(/^x:t:(0x[0-9a-fA-F]{40})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const w = store.active();
  if (!w) return;
  const info = await launcherOf(w).seller.tokenInfo(ctx.match[1] as Address);
  sessions.set(ctx.from.id, {
    mode: "send", step: "to",
    asset: { kind: "token", token: ctx.match[1] as Address, symbol: info.symbol, decimals: info.decimals },
  });
  await ctx.reply(`📤 Kirim $${esc(info.symbol)} ke alamat mana? (0x...)\n/cancel buat batal`, html);
});

async function sendStep(ctx: Context, s: Extract<Session, { mode: "send" }>, t: string) {
  const w = store.active()!;
  const L = launcherOf(w);
  const sym = s.asset.kind === "eth" ? "ETH" : "$" + s.asset.symbol;

  if (s.step === "to") {
    if (!isAddress(t)) throw "Alamat nggak valid.";
    if (t.toLowerCase() === w.address.toLowerCase()) throw "Itu alamat wallet ini sendiri.";
    s.to = t;
    s.step = "amount";
    return ctx.reply(`Berapa ${esc(sym)}? Ketik angka, atau <code>max</code> buat semua.`, html);
  }

  // step amount
  let amount: bigint;
  if (s.asset.kind === "eth") {
    const max = await L.maxSendableEth();
    amount = t.toLowerCase() === "max" ? max : parseUnits(t.replace(",", "."), 18);
    if (amount <= 0n) throw "Jumlahnya harus lebih dari 0.";
    if (amount > max) throw `Saldo nggak cukup (maks ${ethv(max)} setelah cadangan gas).`;
  } else {
    const { balance } = await L.seller.tokenInfo(s.asset.token);
    amount = t.toLowerCase() === "max" ? balance : parseUnits(t.replace(",", "."), s.asset.decimals);
    if (amount <= 0n) throw "Jumlahnya harus lebih dari 0.";
    if (amount > balance) throw "Saldo token nggak cukup.";
  }

  sessions.delete(ctx.from!.id);
  pendingSend.set(ctx.from!.id, { wallet: w.address, asset: s.asset, to: s.to!, amount });
  const shown = s.asset.kind === "eth" ? ethv(amount) : `${fmtAmt(amount, s.asset.decimals)} ${esc(sym)}`;
  const label = store.wallets().find((x) => x.address.toLowerCase() === s.to!.toLowerCase());
  await ctx.reply(
    `📋 <b>Konfirmasi kirim</b>\n\n` +
      `Jumlah: <b>${shown}</b>\nDari: ${esc(w.name)}\nKe: <code>${s.to}</code>${label ? ` (${esc(label.name)})` : ""}\n\n` +
      `⚠️ Cek alamatnya bener. Transfer on-chain nggak bisa dibalikin.`,
    { ...html, reply_markup: new InlineKeyboard().text("✅ Kirim", "x:go").text("❌ Batal", "x:no") },
  );
}

bot.callbackQuery("x:no", async (ctx) => {
  pendingSend.delete(ctx.from.id);
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup().catch(() => {});
  await ctx.reply("❌ Batal kirim.");
});

bot.callbackQuery("x:go", async (ctx) => {
  await ctx.answerCallbackQuery();
  const p = pendingSend.get(ctx.from.id);
  pendingSend.delete(ctx.from.id);
  if (!p) return ctx.reply("Sesi habis, mulai lagi pakai /send");
  const w = store.wallets().find((x) => x.address === p.wallet);
  if (!w) return ctx.reply("Wallet nggak ketemu.");
  if (busy) return ctx.reply("⏳ Masih ada transaksi lain, tunggu bentar.");
  busy = true;
  await ctx.editMessageReplyMarkup().catch(() => {});
  try {
    await ctx.reply("⏳ Ngirim...");
    const L = launcherOf(w);
    const { hash, ok } =
      p.asset.kind === "eth" ? await L.sendEth(p.to, p.amount) : await L.sendToken(p.asset.token, p.to, p.amount);
    await ctx.reply(txResult(ok, hash, "Terkirim!"), html);
  } catch (e) {
    await ctx.reply(`❌ Gagal kirim: ${esc(errMsg(e)).split("\n")[0]}`, html);
  } finally {
    busy = false;
  }
});

// ================= text router =================
bot.on("message:text", async (ctx) => {
  const s = sessions.get(ctx.from.id);
  if (!s) return;
  const t = ctx.message.text.trim();
  if (t.startsWith("/")) return;

  try {
    if (s.mode === "import") {
      const pk = (t.startsWith("0x") ? t : `0x${t}`) as `0x${string}`;
      if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) throw "Private key nggak valid. Kirim ulang atau /cancel.";
      const addr = privateKeyToAccount(pk).address;
      const w = store.addWallet(`Wallet ${store.wallets().length + 1}`, addr, pk);
      sessions.delete(ctx.from.id);
      return ctx.reply(`✅ Ke-import sebagai <b>${esc(w.name)}</b>\n<code>${addr}</code>\nBuka private key-nya kapan aja lewat /key`, html);
    }

    if (s.mode === "rename") {
      if (t.length > 24) throw "Maks 24 karakter.";
      store.renameActive(t);
      sessions.delete(ctx.from.id);
      return ctx.reply(`✅ Nama wallet aktif jadi <b>${esc(t)}</b>`, html);
    }

    if (s.mode === "track") {
      if (!isAddress(t)) throw "CA nggak valid.";
      const w = store.active()!;
      const symbol = await pub
        .readContract({ address: t, abi: [{ name: "symbol", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] }], functionName: "symbol" })
        .catch(() => "?");
      store.trackToken({ address: t, symbol, wallet: w.address });
      sessions.delete(ctx.from.id);
      return ctx.reply(`✅ $${esc(symbol)} didaftarin ke <b>${esc(w.name)}</b>. Cek fee-nya di /claim`, html);
    }

    if (s.mode === "send") return await sendStep(ctx, s, t);

    if (s.mode === "sellca") {
      if (!isAddress(t)) throw "CA nggak valid.";
      sessions.delete(ctx.from.id);
      return pickSellToken(ctx, t);
    }

    // ---- launch wizard ----
    const c = s.cfg;
    const go = async (step: Exclude<LaunchStep, "confirm">) => {
      s.step = step;
      await ctx.reply(PROMPTS[step], { ...html, ...(step === "pair" ? { reply_markup: pairKb(POPULAR_PAIRS) } : {}) });
    };
    switch (s.step) {
      case "name":
        if (t.length > 64) throw "Nama maks 64 karakter.";
        c.name = t;
        return go("symbol");
      case "symbol":
        if (!/^\$?[A-Za-z0-9]{1,15}$/.test(t)) throw "Simbol 1–15 huruf/angka, tanpa spasi.";
        c.symbol = t.replace(/^\$/, ""); // huruf besar/kecil ikut yang diketik
        return go("image");
      case "image":
        if (!isSkip(t)) {
          if (!/^(ipfs|https?):\/\//.test(t)) throw "Harus diawali ipfs:// atau https://";
          c.image = t;
        }
        return go("description");
      case "description":
        if (!isSkip(t)) c.description = t.slice(0, 1000);
        return go("socials");
      case "socials":
        if (!isSkip(t)) {
          const urls = t.split(",").map((u) => u.trim()).filter(Boolean);
          if (urls.some((u) => !/^https?:\/\//.test(u))) throw "Semua link harus diawali https://";
          c.socials = urls;
        }
        return go("buyFee");
      case "buyFee":
        c.buyFee = isSkip(t) ? 1 : parseFee(t);
        return go("sellFee");
      case "sellFee":
        c.sellFee = isSkip(t) ? 1 : parseFee(t);
        return go("rewards");
      case "rewards":
        c.rewards = isSkip(t) ? [] : parseRewards(t);
        return go("pair");
      case "pair": {
        if (isSkip(t)) return await choosePair(ctx, s, ETH_PAIR.address);
        if (/^0x/i.test(t)) {
          if (!isAddress(t)) throw "CA nggak valid.";
          return await choosePair(ctx, s, t);
        }
        const hits = searchPairs(t);
        if (!hits.length) throw `Pair "${t}" nggak ada di daftar. Coba ticker/nama lain, atau kirim CA-nya.`;
        if (hits.length === 1) return await choosePair(ctx, s, hits[0].address);
        return ctx.reply("🔎 Yang mana?", { ...html, reply_markup: pairKb(hits, true) });
      }
      case "devBuy": {
        const n = Number(t.replace(",", "."));
        if (!Number.isFinite(n) || n < 0) throw "Masukin angka, contoh 0.01";
        if (n > MAX_DEV_BUY) throw `Kegedean. Maks ${MAX_DEV_BUY} ETH (ubah MAX_DEV_BUY_ETH).`;
        c.devBuyEth = n.toString();
        s.step = "confirm";
        return showSummary(ctx, c as LaunchConfig, s.wallet);
      }
    }
  } catch (e) {
    await ctx.reply(`⚠️ ${esc(errMsg(e))}`, html);
  }
});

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

async function showSummary(ctx: Context, c: LaunchConfig, walletAddr: `0x${string}`) {
  const w = store.wallets().find((x) => x.address === walletAddr)!;
  const bal = await balText(walletAddr);
  const rewards = c.rewards.length
    ? c.rewards.map((r) => `  • <code>${short(r.recipient)}</code> ${r.bps / 100}%`).join("\n")
    : `  • ${esc(w.name)} (deployer) 100%`;
  const kb = new InlineKeyboard().text("✅ Launch", "go").text("❌ Batal", "no");
  await ctx.reply(
    `📋 <b>Cek dulu sebelum launch</b>\n\n` +
      `Nama: ${esc(c.name)}\nSimbol: $${esc(c.symbol)}\n` +
      `Gambar: ${esc(c.image ?? "-")}\nDeskripsi: ${esc(c.description ?? "-")}\n` +
      `Sosmed: ${esc(c.socials.join(", ") || "-")}\n` +
      `Tax: buy ${c.buyFee}% / sell ${c.sellFee}%\n` +
      `Reward fee:\n${rewards}\n` +
      `Pair: <b>${esc(c.pair.symbol)}</b>${c.pair.name !== c.pair.symbol ? ` (${esc(c.pair.name)})` : ""}\n` +
      `Dev buy: ${Number(c.devBuyEth) > 0 ? `${c.devBuyEth} ETH${usdTag(Number(c.devBuyEth))}` : "nggak ada"}\n\n` +
      `Wallet: <b>${esc(w.name)}</b> <code>${walletAddr}</code>\nSaldo: ${bal}\n\n` +
      `⚠️ Launch itu transaksi on-chain, nggak bisa dibatalin.`,
    { ...html, reply_markup: kb },
  );
}

bot.callbackQuery("no", async (ctx) => {
  sessions.delete(ctx.from.id);
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup().catch(() => {});
  await ctx.reply("❌ Launch dibatalin.");
});

bot.callbackQuery("go", async (ctx) => {
  await ctx.answerCallbackQuery();
  const s = sessions.get(ctx.from.id);
  if (!s || s.mode !== "launch" || s.step !== "confirm") return ctx.reply("Sesi udah habis, mulai lagi pakai /launch");
  if (busy) return ctx.reply("⏳ Masih ada transaksi lain, tunggu bentar.");

  sessions.delete(ctx.from.id);
  await ctx.editMessageReplyMarkup().catch(() => {});
  const w = store.wallets().find((x) => x.address === s.wallet);
  if (!w) return ctx.reply("Wallet nggak ketemu.");
  busy = true;

  try {
    await ctx.reply("🚀 Ngirim transaksi...");
    const result = await launcherOf(w).launch(s.cfg as LaunchConfig);

    if (result.error) {
      if ((result.error as any)?.data?.rawName === SEND_UNCERTAIN) {
        return ctx.reply(
          "⚠️ Status kirim nggak pasti, transaksi MUNGKIN udah masuk.\n" +
            `Cek dulu https://basescan.org/address/${w.address} sebelum /launch lagi, biar nggak double token.`,
        );
      }
      // Rute dev buy nggak ada: tawarin launch yang sama tanpa dev buy.
      if (result.error.message.includes(NO_ROUTE)) {
        await ctx.reply(`⚠️ ${esc(result.error.message)}\nBelum ada yang kekirim. Kalau mau lanjut <b>tanpa dev buy</b>, cek ulang di bawah:`, html);
        const cfg = { ...(s.cfg as LaunchConfig), devBuyEth: "0" };
        sessions.set(ctx.from.id, { mode: "launch", step: "confirm", cfg, wallet: s.wallet });
        return showSummary(ctx, cfg, s.wallet);
      }
      return ctx.reply(`❌ Gagal (belum ada yang kekirim, aman buat coba lagi):\n${esc(errMsg(result.error))}`, html);
    }

    await ctx.reply(
      `📨 Tx terkirim: https://basescan.org/tx/${result.txHash}\nPrediksi CA: <code>${result.expectedAddress}</code>\nNunggu konfirmasi...`,
      html,
    );
    const res = await result.waitForTransaction();
    if (res.error) return ctx.reply(`❌ Transaksi gagal: ${esc(errMsg(res.error))}`, html);

    store.trackToken({ address: res.address, symbol: s.cfg.symbol!, wallet: w.address });
    let msg =
      `✅ <b>$${esc(s.cfg.symbol!)} live!</b>\n\n` +
      `CA: <code>${res.address}</code>\nPair: ${esc(s.cfg.pair!.symbol)}\n` +
      `Clanker: https://clanker.world/clanker/${res.address}\n` +
      `Basescan: https://basescan.org/token/${res.address}\n\n` +
      `Fee-nya otomatis ke-track, cek di /claim`;
    if (result.transferError) msg += `\n\n⚠️ Token jadi, tapi transfer dev buy gagal: ${esc(result.transferError.message)}`;
    await ctx.reply(msg, { ...html, reply_markup: new InlineKeyboard().text("💰 Jual", `s:a:${res.address}`) });
  } catch (e) {
    await ctx.reply(`❌ Error: ${esc(errMsg(e))}`, html);
  } finally {
    busy = false;
  }
});

// ================= notif saldo & fee =================
const lastBal = new Map<string, bigint>();
const lastFee = new Map<string, bigint>();

let lastBalBlock = 0n;

async function pollBalances() {
  const ws = store.wallets();
  if (!ws.length) return;
  let res: Awaited<ReturnType<typeof readBalances>>;
  try {
    res = await readBalances(ws.map((w) => w.address));
  } catch (e) {
    console.error("poll saldo", errMsg(e));
    return;
  }
  // RPC cadangan bisa ketinggalan blok: data lama di-skip biar nggak ada notif palsu
  if (res.block < lastBalBlock) return;
  lastBalBlock = res.block;
  for (const [i, w] of ws.entries()) {
    const k = w.address.toLowerCase();
    const bal = res.balances[i];
    const prev = lastBal.get(k);
    lastBal.set(k, bal);
    if (prev !== undefined && bal > prev) {
      await notifyAll(
        `💰 <b>Saldo masuk</b> +${ethv(bal - prev)}\n` +
          `${esc(w.name)} <code>${short(w.address)}</code>\nSaldo sekarang: ${ethv(bal)}`,
      );
    }
  }
}

async function pollFees() {
  for (const w of store.wallets()) {
    try {
      for (const { pair, owed } of (await feeGroups(w)).groups) {
        const k = `${w.address}:${pair.address}`.toLowerCase();
        const prev = lastFee.get(k);
        lastFee.set(k, owed);
        if (prev !== undefined && owed > prev) {
          await notifyAll(
            `🪙 <b>Fee nambah</b> +${pairv(owed - prev, pair)}\n` +
              `${esc(w.name)} · siap claim: <b>${pairv(owed, pair)}</b>\nClaim di /claim`,
          );
        }
      }
    } catch (e) {
      console.error("poll fee", w.address, errMsg(e));
    }
  }
}

function loop(fn: () => Promise<void>, ms: number) {
  const run = async () => {
    await fn().catch(() => {});
    setTimeout(run, ms);
  };
  run();
}

// ================= start =================
bot.catch(async (err) => {
  console.error("Bot error:", errMsg(err.error));
  // Jangan diem aja: kasih tau errornya di chat
  await err.ctx.reply(`❌ Error: ${esc(errMsg(err.error))}`, html).catch(() => {});
});

await bot.api.setMyCommands(COMMANDS);
await refreshEthUsd(); // harga awal biar USD langsung muncul
loop(async () => { await refreshEthUsd(); }, 60_000);
loop(pollBalances, BALANCE_POLL_MS);
loop(pollFees, FEE_POLL_MS);

console.log(
  `Bot jalan. ${store.wallets().length} wallet, data di ${DATA_DIR}` +
    (PERSISTENT ? "" : " (⚠️ TANPA VOLUME, data hilang tiap redeploy)"),
);
// Jangan sampe proses mati gara-gara error nyasar
process.on("unhandledRejection", (e) => console.error("unhandledRejection:", errMsg(e)));
process.on("uncaughtException", (e) => console.error("uncaughtException:", errMsg(e)));

// Kalau polling Telegram putus (misal 409 pas redeploy), nyalain lagi otomatis
async function startPolling() {
  for (;;) {
    try {
      await bot.start({ drop_pending_updates: false });
      return;
    } catch (e) {
      console.error("Polling berhenti, restart 5 detik lagi:", errMsg(e));
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}
startPolling();
