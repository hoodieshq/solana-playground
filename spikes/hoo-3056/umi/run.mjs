// HOO-3056 fallback evidence: Umi + Irys + Core Candy Machine + Bubblegum v2 on Devnet only.
import fs from "node:fs";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import {
  generateSigner, keypairIdentity, createGenericFile, sol, some, none, publicKey, transactionBuilder,
} from "@metaplex-foundation/umi";
import { irysUploader } from "@metaplex-foundation/umi-uploader-irys";
import { mplCore, createCollection } from "@metaplex-foundation/mpl-core";
import {
  mplCandyMachine, create, addConfigLines, mintV1, fetchCandyMachine,
} from "@metaplex-foundation/mpl-core-candy-machine";
import { mplBubblegum, createTreeV2, mintV2, parseLeafFromMintV2Transaction } from "@metaplex-foundation/mpl-bubblegum";
import { setComputeUnitLimit } from "@metaplex-foundation/mpl-toolbox";
import bs58 from "bs58";

const RPC = "https://api.devnet.solana.com";
const out = {};
const log = (k, v) => { out[k] = v; console.log(k, v); fs.writeFileSync("run-result.json", JSON.stringify(out, null, 2)); };
const sig = (r) => bs58.encode(r.signature);

const umi = createUmi(RPC)
  .use(mplCore()).use(mplCandyMachine()).use(mplBubblegum())
  .use(irysUploader({ address: "https://devnet.irys.xyz" }));
const genesis = await umi.rpc.call("getGenesisHash", []);
if (genesis !== "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG") throw new Error("not devnet: " + genesis);

const kpPath = "payer.json";
const secret = fs.existsSync(kpPath) ? Uint8Array.from(JSON.parse(fs.readFileSync(kpPath))) : null;
const payer = secret ? umi.eddsa.createKeypairFromSecretKey(secret) : umi.eddsa.generateKeypair();
if (!secret) fs.writeFileSync(kpPath, JSON.stringify(Array.from(payer.secretKey)));
umi.use(keypairIdentity(payer));
log("payer", payer.publicKey.toString());

let bal = await umi.rpc.getBalance(payer.publicKey);
if (bal.basisPoints < 1_000_000_000n) {
  try { await umi.rpc.airdrop(payer.publicKey, sol(2)); } catch (e) { log("airdrop_error", String(e.message).slice(0, 200)); }
  bal = await umi.rpc.getBalance(payer.publicKey);
}
log("balance_sol", Number(bal.basisPoints) / 1e9);
if (bal.basisPoints < 300_000_000n) throw new Error("payer needs devnet SOL");

// 1. Irys: fund and upload an image and two metadata files
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const t0 = Date.now();
const [imageUri] = await umi.uploader.upload([createGenericFile(png, "0.png", { contentType: "image/png" })]);
log("irys_image", imageUri);
const metaUris = [];
for (const i of [0, 1]) {
  metaUris.push(await umi.uploader.uploadJson({ name: `Spike #${i}`, symbol: "SPK", description: "HOO-3056 devnet spike", image: imageUri }));
}
log("irys_metadata", metaUris);
log("irys_ms", Date.now() - t0);
const colUri = await umi.uploader.uploadJson({ name: "Spike collection", image: imageUri });

// 2. Core collection + Core Candy Machine with two items, mint one
const collection = generateSigner(umi);
log("collection_tx", sig(await createCollection(umi, { collection, name: "Spike collection", uri: colUri }).sendAndConfirm(umi)));
log("collection", collection.publicKey.toString());

const candyMachine = generateSigner(umi);
const prefix = metaUris[0].slice(0, metaUris[0].lastIndexOf("/") + 1);
await (await create(umi, {
  candyMachine, collection: collection.publicKey, collectionUpdateAuthority: umi.identity,
  itemsAvailable: 2, isMutable: true,
  configLineSettings: some({ prefixName: "Spike #", nameLength: 1, prefixUri: prefix, uriLength: 64, isSequential: true }),
  guards: {},
})).sendAndConfirm(umi);
log("candy_machine", candyMachine.publicKey.toString());
log("config_lines_tx", sig(await addConfigLines(umi, {
  candyMachine: candyMachine.publicKey, index: 0,
  configLines: metaUris.map((u, i) => ({ name: String(i), uri: u.slice(prefix.length) })),
}).sendAndConfirm(umi)));

const asset = generateSigner(umi);
log("cm_mint_tx", sig(await transactionBuilder()
  .add(setComputeUnitLimit(umi, { units: 800_000 }))
  .add(mintV1(umi, { candyMachine: candyMachine.publicKey, asset, collection: collection.publicKey }))
  .sendAndConfirm(umi)));
log("cm_asset", asset.publicKey.toString());
const cm = await fetchCandyMachine(umi, candyMachine.publicKey);
log("cm_items_redeemed", Number(cm.itemsRedeemed));

// 3. Bubblegum v2: a tree and one compressed NFT
const merkleTree = generateSigner(umi);
log("tree_tx", sig(await (await createTreeV2(umi, { merkleTree, maxDepth: 14, maxBufferSize: 64 })).sendAndConfirm(umi)));
log("tree", merkleTree.publicKey.toString());
const cnftRes = await mintV2(umi, {
  leafOwner: umi.identity.publicKey, merkleTree: merkleTree.publicKey,
  metadata: { name: "Spike cNFT", uri: metaUris[0], sellerFeeBasisPoints: 0, collection: none(), creators: [] },
}).sendAndConfirm(umi);
log("cnft_mint_tx", sig(cnftRes));
try { const leaf = await parseLeafFromMintV2Transaction(umi, cnftRes.signature); log("cnft_asset_id", leaf.id.toString()); } catch (e) { log("cnft_parse_error", String(e.message).slice(0, 200)); }

bal = await umi.rpc.getBalance(payer.publicKey);
log("balance_after_sol", Number(bal.basisPoints) / 1e9);
