// Standalone child: opens an embedded PGlite cluster in the dir given by argv[2],
// installs the stdin-EOF + SIGTERM shutdown handlers, prints "ready". Parent
// closes stdin (or sends SIGTERM) to trigger a clean close; a clean close removes
// postmaster.pid, a hard kill leaves it.
import { openEmbedded, closeEmbedded } from "../../src/db/lifecycle.js";
import { installShutdown } from "../../src/api/shutdown.js";

const dir = process.argv[2];
const { PGlite } = await import("@electric-sql/pglite");
const { vector } = await import("@electric-sql/pglite/vector");
const { client } = await openEmbedded(dir, {
  makeClient: (d) => new PGlite(d, { extensions: { vector } }),
  now: () => "unused",
});

installShutdown({ close: (cb: () => void) => cb() } as never, () => closeEmbedded(client, dir), true);
process.stdout.write("ready\n");
