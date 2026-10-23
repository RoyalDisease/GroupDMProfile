// Run after every change to GroupDMNicknames/index.js:  node update-hash.mjs
// Revenge compares manifest.json's "hash" to decide whether an installed plugin has an update.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const dir = new URL("./GroupDMNicknames/", import.meta.url);
const js = readFileSync(new URL("index.js", dir));
const manifestUrl = new URL("manifest.json", dir);
const manifest = JSON.parse(readFileSync(manifestUrl, "utf8"));

manifest.hash = createHash("sha256").update(js).digest("hex");
writeFileSync(manifestUrl, JSON.stringify(manifest, null, 2) + "\n");
console.log("hash:", manifest.hash);
