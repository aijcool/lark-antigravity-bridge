#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { existsSync } from "node:fs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "dist", "cli.js");
if (!existsSync(dist)) {
  console.error("lark-antigravity-bridge is not built. Run `npm install` or `npm run build` first.");
  process.exit(1);
}
await import(pathToFileURL(dist).href);
