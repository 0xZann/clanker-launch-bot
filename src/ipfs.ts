/** Upload gambar ke IPFS (Pinata, network public). Balikin "ipfs://<cid>". */
export async function uploadToPinata(jwt: string, data: ArrayBuffer, filename: string, mime: string): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([data], { type: mime }), filename);
  form.append("network", "public");
  form.append("name", filename);

  const res = await fetch("https://uploads.pinata.cloud/v3/files", {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
    body: form,
  });
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || !body?.data?.cid) {
    throw new Error(`Upload Pinata gagal (${res.status}): ${body?.error?.message ?? body?.error ?? res.statusText}`);
  }
  return `ipfs://${body.data.cid}`;
}
