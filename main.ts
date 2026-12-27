// Nusantara Carry FX — sandbox entrypoint for predicted-forex-week-01.
//
// The make.fun grader runs this file offline, twice, and expects the same
// bytes both times: it copies the bind-by-receipt file PREDICTED.json from
// the repository root to /output/PREDICTED.json, byte for byte. The live
// forex bot is node/bot.mjs and runs on the entrant's own machine; nothing
// here touches the network or reads a secret.

import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const candidates = [join(here, "PREDICTED.json"), "/bot/PREDICTED.json", "PREDICTED.json"];
const source = candidates.find((path) => existsSync(path));
if (!source) {
  throw new Error("PREDICTED.json not found beside main.ts");
}

// Validate the bind shape before copying, so a broken file fails loudly
// here instead of silently in the scorer.
const parsed = JSON.parse(readFileSync(source, "utf8"));
const nonce = parsed?.order?.client_order_id ?? "";
if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) {
  throw new Error(`bind nonce has the wrong shape: ${nonce}`);
}
if (!parsed.handle || !parsed.receipt?.signature) {
  throw new Error("PREDICTED.json needs a handle and a signed receipt");
}

const destination = process.env.OUTPUT_PREDICTED || "/output/PREDICTED.json";
mkdirSync(dirname(destination), { recursive: true });
copyFileSync(source, destination);
// Prove the copy is byte-identical before reporting success; the grader
// runs this twice and compares, so a silent short copy must fail here.
const written = readFileSync(destination);
const original = readFileSync(source);
if (!written.equals(original)) {
  throw new Error("copied PREDICTED.json differs from the repository file");
}
console.log(`copied ${original.length} bytes to ${destination} for @${parsed.handle}`);
