# HOO-3056 spike: Candy Machine and Bubblegum in the terminal

No-merge branch. Evidence for the go/no-go on HOO-3056. Runs were made on
2026-12-15 from foundation master `709cd65e9`.

## Verdict (draft, the Devnet runs are still to come)

**No-go for compiling Metaplex's Rust `sugar` to wasm.** **Go for the fallback:**
Umi with `mpl-core-candy-machine`, `mpl-bubblegum` 6 and `umi-uploader-irys`,
offered to scripts as importable packages, with a Umi signer that signs through
the key page.

## 1. Feasibility of `sugar` to wasm

`sugar-cli` 2.9.1 (metaplex-foundation/sugar `f63f54a`, 14 Nov 2025, the latest
release) has about 13.2k lines of Rust.

- `cargo check --target wasm32-unknown-unknown` (Rust 1.95.0, the playground's
  toolchain) fails in 9 crates. See `sugar-wasm-check.summary.txt`:
  - `mio` and `socket2` (tokio's network layer), pulled in by `solana-client`,
    `anchor-client`, `bundlr-sdk`, `rust-s3` and `tokio`
  - `dlopen`, `gethostname`, `rustls-native-certs` and `zstd-sys`, pulled in by
    the native `solana-client` 1.14 and `anchor-client` 0.27
  - `openssl-sys`, pulled in by `rust-s3` (the AWS uploader)
  - `ctrlc`
- The commands call the cluster through about 45 blocking `anchor-client` /
  `RpcClient` call sites (19 `program.request()…send()`, 16 `.rpc().get_account*`).
  The playground's wasm CLIs replace that client with `solana-client-wasm`,
  which is async. A port would rewrite every call site, not patch dependencies.
- **Version wall.** A crate that depends on `solana-client-wasm` (Solana 1.18)
  and on the Metaplex program crates `sugar` uses does not resolve:
  `mpl-candy-guard` 1.1 pins `solana-program ~1.14.14`, and Cargo allows one
  1.x Solana per build (`probe-cm/`, `probe-cm.log`). The newest Metaplex Rust
  crates do not fix this:

  | Crate (latest on crates.io) | Solana it needs |
  | --- | --- |
  | `mpl-candy-machine-core` 3.0.1, `mpl-candy-guard` 3.0.0 | `solana-program ~1.16.5`, `anchor-lang ^0.28` |
  | `mpl-core-candy-machine-core` 0.2.1 | `solana-program ~1.16.5` |
  | `mpl-token-metadata` 5.1.1 | `>=1.14, <3.0` |
  | `mpl-core` 0.12.1 | `solana-program ^2.3` or `^3.0` |
  | `mpl-bubblegum` 4.0.0 | `solana-program ^3.0`, `anchor-lang ^1.0` |

  No single Solana version serves Candy Machine (1.16), Bubblegum (3.x) and the
  playground's wasm stack (1.18).
- **`sugar` has no Bubblegum.** It covers Candy Machine only. Compressed NFTs
  would need a second CLI either way.
- `sugar`'s uploader is `bundlr-sdk` 0.3 against `devnet.bundlr.network`. That
  host still answers and serves the same node as `devnet.irys.xyz`, so the
  HOO-2957 failure was the removed TypeScript client (`getRecentBlockhash`), not
  the node.

## 2. Delivery and bundle cost

The Rust build is no-go, so no wasm package is delivered. For the fallback,
esbuild with a minified browser ESM build, one package per entry:

| Entry | Minified | Gzipped |
| --- | --- | --- |
| `umi-bundle-defaults` 1.6.0 | 337 KB | 100 KB |
| `umi-uploader-irys` 1.6.0 (web) | 1455 KB | 459 KB |
| `mpl-core` 1.10.0 | 292 KB | 62 KB |
| `mpl-core-candy-machine` 0.3.0 | 925 KB | 174 KB |
| `mpl-bubblegum` 6.0.0 | 883 KB | 157 KB |
| all five, shared code once | 3127 KB | 739 KB |

These load as importable-package chunks only when a script imports them, so
`main` does not grow. `yarn bundle:info` needs the real wasm build
(`yarn setup`, about an hour). The implementation PR measures it, and it is not
run here.

Irys's web uploader imports Node's `crypto` (`createHash`, `randomBytes`,
`createSign`), `stream` and `events`. client-v2 polyfills `crypto` with
`crypto-browserify` today, and HOO-2960 plans to remove it. The two must be
planned together.

## 3. Irys from the browser

- `devnet.irys.xyz` answers CORS for a localhost origin
  (`access-control-allow-origin` echoes it).
- Devnet uploads are not free: 34 816 lamports for a 1x1 PNG (the uploader
  rounds up to 80 KB) and 87 803 for 200 KiB. The uploader funds the node with a
  SOL transfer before it uploads.
- Browser harness (`umi/browser.mjs`): the Irys web uploader starts in the page,
  prices the upload, and builds the funding transfer. The key page signs it, and
  it fails only because the payer holds 0 SOL. **The funded run is pending.**

## 4. Signing through the key page

Irys's web uploader needs `signMessage` (data items) and `signTransaction`
(funding). Umi needs `signTransaction` and `signAllTransactions`. client-v2's
sandbox already signs both through the page (`signerMethodsWith`,
`kitSignerWith` in `utils/wallet/sandbox-signer-provider.ts`). A Umi signer is
a thin adapter over the same calls: sign `tx.serializedMessage`, put the
signature in the signer's slot. `umi/browser.mjs` uses exactly that shape, with
no secret key in the signer.

## 5. Devnet runs

Pending. The Devnet RPC faucet is closed (`410 … Request test SOL at
https://faucet.solana.com`), and the key of the HOO-2866 wallet `DQ6cpb…` was
in an ephemeral Playwright profile. `umi/run.mjs` (Node) and `umi/browser.mjs`
(browser) run Irys upload, Core collection, Core Candy Machine with two items
and one mint, a Bubblegum v2 tree and one compressed mint, once the payer has
devnet SOL.
