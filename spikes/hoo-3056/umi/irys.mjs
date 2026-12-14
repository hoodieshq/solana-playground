import fs from "node:fs";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { keypairIdentity, createGenericFile } from "@metaplex-foundation/umi";
import { irysUploader } from "@metaplex-foundation/umi-uploader-irys";
const umi = createUmi("https://api.devnet.solana.com").use(irysUploader({ address: "https://devnet.irys.xyz" }));
const kp = umi.eddsa.createKeypairFromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("payer.json"))));
umi.use(keypairIdentity(kp));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const file = createGenericFile(png, "0.png", { contentType: "image/png" });
console.log("price_lamports", (await umi.uploader.getUploadPrice([file])).basisPoints.toString());
const big = createGenericFile(Buffer.alloc(200 * 1024, 7), "big.bin", { contentType: "application/octet-stream" });
console.log("price_200KiB_lamports", (await umi.uploader.getUploadPrice([big])).basisPoints.toString());
const t0 = Date.now();
const [uri] = await umi.uploader.upload([file]);
const meta = await umi.uploader.uploadJson({ name: "Spike #0", symbol: "SPK", image: uri });
console.log("image", uri, "\nmetadata", meta, "\nms", Date.now() - t0);
for (const u of [uri, meta]) { const r = await fetch(u); console.log(u, r.status, r.headers.get("content-type")); }
