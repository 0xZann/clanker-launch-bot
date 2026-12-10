import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type StoredWallet = { name: string; address: `0x${string}`; enc: string };
export type TrackedToken = { address: `0x${string}`; symbol: string; wallet: `0x${string}` };

type Data = {
  wallets: StoredWallet[];
  active: number;
  tokens: TrackedToken[];
};

/**
 * Kunci enkripsi wallet. Pakai ENV WALLET_SECRET kalau diisi; kalau nggak,
 * bikin otomatis sekali dan simpen di DATA_DIR/secret.key (ikut ke volume).
 */
export function resolveSecret(dataDir: string, envSecret?: string): string {
  if (envSecret) return envSecret;
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  const f = join(dataDir, "secret.key");
  if (existsSync(f)) return readFileSync(f, "utf8").trim();
  const s = randomBytes(32).toString("hex");
  writeFileSync(f, s, { mode: 0o600 });
  return s;
}

export function createStore(dataDir: string, secret: string) {
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "store.json");
  const key = scryptSync(secret, "clanker-launch-bot", 32);

  let data: Data = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { wallets: [], active: 0, tokens: [] };

  function save() {
    const tmp = file + ".tmp";
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, file); // atomic write
  }

  function encrypt(pk: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv);
    const ct = Buffer.concat([c.update(pk, "utf8"), c.final()]);
    return [iv, c.getAuthTag(), ct].map((b) => b.toString("base64")).join(".");
  }

  function decrypt(enc: string): `0x${string}` {
    const [iv, tag, ct] = enc.split(".").map((s) => Buffer.from(s, "base64"));
    const d = createDecipheriv("aes-256-gcm", key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString("utf8") as `0x${string}`;
  }

  return {
    wallets: () => data.wallets,
    activeIndex: () => Math.min(data.active, Math.max(0, data.wallets.length - 1)),
    active: () => data.wallets[Math.min(data.active, data.wallets.length - 1)],
    privateKeyOf: (w: StoredWallet) => decrypt(w.enc),

    addWallet(name: string, address: `0x${string}`, pk: string) {
      const exists = data.wallets.find((w) => w.address.toLowerCase() === address.toLowerCase());
      if (exists) return exists;
      const w = { name, address, enc: encrypt(pk) };
      data.wallets.push(w);
      save();
      return w;
    },
    setActive(i: number) {
      if (i < 0 || i >= data.wallets.length) throw new Error("Wallet nggak ada");
      data.active = i;
      save();
    },
    renameActive(name: string) {
      const w = data.wallets[data.active];
      if (!w) throw new Error("Belum ada wallet");
      w.name = name;
      save();
    },

    tokens: () => data.tokens,
    tokensOf: (addr: string) =>
      data.tokens.filter((t) => t.wallet.toLowerCase() === addr.toLowerCase()),
    trackToken(t: TrackedToken) {
      if (data.tokens.some((x) => x.address.toLowerCase() === t.address.toLowerCase() && x.wallet.toLowerCase() === t.wallet.toLowerCase())) return false;
      data.tokens.push(t);
      save();
      return true;
    },
  };
}

export type Store = ReturnType<typeof createStore>;
