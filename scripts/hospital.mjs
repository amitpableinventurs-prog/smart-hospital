/**
 * Runs Next.js for one hospital installation, with that hospital's own env file
 * (its own database, secret and printed details) taking precedence over .env.local.
 *
 *   node scripts/hospital.mjs .env.shreekrishna build
 *   node scripts/hospital.mjs .env.shreekrishna start 3001
 *
 * Keys the file sets, even to an empty value, are not taken from .env.local.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

const [envFile, command = "start", port = "3001"] = process.argv.slice(2);
if (!envFile || !existsSync(envFile) || !["build", "start"].includes(command)) {
  console.error("Usage: node scripts/hospital.mjs <env file> build|start [port]");
  process.exit(1);
}
process.loadEnvFile(envFile);
if (!process.env.MONGODB_URI) {
  console.error(`${envFile} does not set MONGODB_URI`);
  process.exit(1);
}

const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
const args = command === "start" ? [next, "start", "-p", port] : [next, "build"];
console.log(`${command} with ${envFile} → ${process.env.MONGODB_URI.replace(/\/\/[^@]*@/, "//***@")}`);
spawn(process.execPath, args, { stdio: "inherit", env: process.env }).on("exit", (code) => process.exit(code ?? 1));
