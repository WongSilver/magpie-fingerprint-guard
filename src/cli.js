#!/usr/bin/env bun
import { startGuardService } from "./plugin.js";

const portArg = process.argv.find((a) => a.startsWith("--port="));
const port = portArg ? Number(portArg.slice(7)) : undefined;

const handle = await startGuardService({ port });
console.log(`Magpie Fingerprint Guard listening on http://127.0.0.1:${handle.port}/ (${handle.role})`);

const shutdown = async () => {
  await handle.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
