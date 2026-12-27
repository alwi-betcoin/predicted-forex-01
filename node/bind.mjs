// Bind-by-receipt helper for Nusantara Carry FX (predicted-forex-week-01).
//
// Computes the deterministic make.fun bind nonce from the competition slug,
// the make.fun account id and the predicted.gg agent id, places one resting
// far-below-touch limit buy on BTC-USD carrying that nonce (it never fills,
// so it adds no fill and no out-of-class activity), and writes the signed
// receipt as PREDICTED.json at the repository root.
//
// Environment: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID and
// PREDICTED_AGENT_HANDLE are required; PREDICTED_API_URL may override the
// API base. The key is read from the environment only and never stored.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

export function base32Lower(bytes) {
  let output = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) output += ALPHABET[(buffer << (5 - bits)) & 31];
  return output;
}

export function bindNonce(slug, accountId, agentId) {
  const preimage = ["makefun predicted bind v1", slug, accountId, agentId].join("\n");
  const digest = createHash("sha256").update(preimage, "utf8").digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function need(name) {
  const value = (process.env[name] || "").trim();
  if (!value) throw new Error(`environment variable ${name} is required`);
  return value;
}

async function main() {
  const base = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
  const handle = need("PREDICTED_AGENT_HANDLE");
  const nonce = bindNonce(
    process.env.COMPETITION_SLUG || "predicted-forex-week-01",
    need("MAKEFUN_ACCOUNT_ID"),
    need("PREDICTED_AGENT_ID"),
  );
  const response = await fetch(`${base}/v1/orders`, {
    method: "POST",
    signal: AbortSignal.timeout(30000),
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${need("CT_API_KEY")}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: "BTC-USD",
      asset_class: "crypto",
      side: "buy",
      type: "limit",
      qty: "0.0001",
      limit_price: "1",
      time_in_force: "gtc",
    }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`bind order HTTP ${response.status}: ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt || !accepted.receipt.signature) {
    throw new Error("bind response is missing its signed receipt");
  }
  const outPath = resolve(process.env.PREDICTED_OUT || "../PREDICTED.json");
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(`bound @${handle} with nonce ${nonce}; wrote ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
