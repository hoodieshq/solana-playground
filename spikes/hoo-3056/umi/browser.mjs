// Browser run: Umi + Irys web uploader + Core Candy Machine + Bubblegum v2,
// with a payer whose key stays behind a "key page" that only signs bytes,
// as client-v2's wallet-keys page does (signTransactionMessage / signMessage).
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { signerIdentity, createGenericFile, generateSigner, some, none, transactionBuilder, publicKey } from "@metaplex-foundation/umi";
import { irysUploader } from "@metaplex-foundation/umi-uploader-irys";
import { mplCore, createCollection } from "@metaplex-foundation/mpl-core";
import { mplCandyMachine, create, addConfigLines, mintV1, fetchCandyMachine } from "@metaplex-foundation/mpl-core-candy-machine";
import { mplBubblegum, createTreeV2, mintV2 } from "@metaplex-foundation/mpl-bubblegum";
import { setComputeUnitLimit } from "@metaplex-foundation/mpl-toolbox";
import { ed25519 } from "@noble/curves/ed25519";

const out = (window.RESULT = {});
const log = (k, v) => { out[k] = v; document.body.textContent = JSON.stringify(out, null, 2); };
const b58 = (bytes) => { const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"; let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b); let s = ""; while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; } for (const b of bytes) { if (b) break; s = "1" + s; } return s; };

// The "key page": holds the secret, signs only bytes it is handed.
const secret = Uint8Array.from(await (await fetch("payer.json")).json());
const keyPage = { sign: async (bytes) => { log("key_page_signed", (out.key_page_signed ?? 0) + 1); return ed25519.sign(bytes, secret.slice(0, 32)); } };
const owner = publicKey(b58(secret.slice(32)));

const umi = createUmi("https://api.devnet.solana.com")
  .use(mplCore()).use(mplCandyMachine()).use(mplBubblegum())
  .use(irysUploader({ address: "https://devnet.irys.xyz" }));
// The Umi signer client-v2's sandbox would hand to scripts: no secret key in it.
const pageSigner = {
  publicKey: owner,
  signMessage: (m) => keyPage.sign(m),
  signTransaction: async (tx) => {
    const sig = await keyPage.sign(tx.serializedMessage);
    const i = tx.message.accounts.findIndex((a) => a === owner);
    const signatures = [...tx.signatures]; signatures[i] = sig;
    return { ...tx, signatures };
  },
  signAllTransactions: (txs) => Promise.all(txs.map((t) => pageSigner.signTransaction(t))),
};
umi.use(signerIdentity(pageSigner));
const sig = (r) => b58(r.signature);

try {
  log("payer", owner.toString());
  const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
  const t0 = performance.now();
  const [image] = await umi.uploader.upload([createGenericFile(png, "0.png", { contentType: "image/png" })]);
  log("irys_image", image);
  const metas = [];
  for (const i of [0, 1]) metas.push(await umi.uploader.uploadJson({ name: `Browser #${i}`, symbol: "SPK", image }));
  log("irys_metadata", metas); log("irys_ms", Math.round(performance.now() - t0));

  const collection = generateSigner(umi);
  log("collection_tx", sig(await createCollection(umi, { collection, name: "Browser spike", uri: metas[0] }).sendAndConfirm(umi)));
  const candyMachine = generateSigner(umi);
  const prefix = metas[0].slice(0, metas[0].lastIndexOf("/") + 1);
  await (await create(umi, { candyMachine, collection: collection.publicKey, collectionUpdateAuthority: umi.identity, itemsAvailable: 2, isMutable: true,
    configLineSettings: some({ prefixName: "Browser #", nameLength: 1, prefixUri: prefix, uriLength: 64, isSequential: true }), guards: {} })).sendAndConfirm(umi);
  log("candy_machine", candyMachine.publicKey.toString());
  log("config_lines_tx", sig(await addConfigLines(umi, { candyMachine: candyMachine.publicKey, index: 0, configLines: metas.map((u, i) => ({ name: String(i), uri: u.slice(prefix.length) })) }).sendAndConfirm(umi)));
  const asset = generateSigner(umi);
  log("cm_mint_tx", sig(await transactionBuilder().add(setComputeUnitLimit(umi, { units: 800_000 })).add(mintV1(umi, { candyMachine: candyMachine.publicKey, asset, collection: collection.publicKey })).sendAndConfirm(umi)));
  log("cm_items_redeemed", Number((await fetchCandyMachine(umi, candyMachine.publicKey)).itemsRedeemed));
  const merkleTree = generateSigner(umi);
  log("tree_tx", sig(await (await createTreeV2(umi, { merkleTree, maxDepth: 14, maxBufferSize: 64 })).sendAndConfirm(umi)));
  log("tree", merkleTree.publicKey.toString());
  log("cnft_mint_tx", sig(await mintV2(umi, { leafOwner: owner, merkleTree: merkleTree.publicKey,
    metadata: { name: "Browser cNFT", uri: metas[0], sellerFeeBasisPoints: 0, collection: none(), creators: [] } }).sendAndConfirm(umi)));
  log("done", true);
} catch (e) { log("error", String(e?.message ?? e).slice(0, 500)); }
