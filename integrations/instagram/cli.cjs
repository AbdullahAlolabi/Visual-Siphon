#!/usr/bin/env node
"use strict";

// Uses exactly the same durable queue as MCP; useful before tool discovery reloads.
const { JobStore, summary, safeError } = require("./jobs.cjs");
try {
  const store = new JobStore();
  const [command = "readiness", argument, scopesText, ...extra] = process.argv.slice(2);
  if (extra.length || (scopesText && !["download", "inspect", "photos"].includes(command))) throw new Error("Unexpected command arguments");
  let result;
  switch (command) {
    case "readiness": result = store.readiness(); break;
    case "download": result = store.enqueueSupported(argument, { scopes: scopesText ? scopesText.split(",") : ["all"] }); break;
    case "photos": result = store.enqueueSupported(argument, { scopes: ["posts"], photosOnly: true, maxPhotos: scopesText === "0" || scopesText === "all" ? null : (scopesText ? Number(scopesText) : 80) }); break;
    case "inspect": result = store.enqueueSupported(argument, { scopes: scopesText ? scopesText.split(",") : ["all"], mode: "inspect" }); break;
    case "status": result = argument ? summary(store.get(argument)) : store.list().slice(-20).reverse().map(summary); break;
    case "resume": result = store.resume(argument); break;
    case "cancel": result = store.cancel(argument); break;
    default: throw new Error("Usage: node cli.cjs readiness | download PROFILE_URL [SCOPES] | inspect PROFILE_URL [SCOPES] | status [JOB_ID] | resume JOB_ID | cancel JOB_ID");
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} catch(error) {
  process.stderr.write(JSON.stringify({ error: safeError(error) }) + "\n");
  process.exitCode = 1;
}
