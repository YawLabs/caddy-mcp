import { startServer, version } from "./server.js";

// Print version and exit before starting the stdio server, so the packaged
// single-file binary can be probed with `--version` -- scripts/stage-release-asset.mjs
// refuses to stage a binary whose `--version` is not package.json's.
const subcommand = process.argv[2];
if (subcommand === "--version" || subcommand === "-V") {
  process.stdout.write(`caddy-mcp ${version}\n`);
  process.exit(0);
}

startServer().catch((err) => {
  console.error("caddy-mcp error:", err);
  process.exit(1);
});
