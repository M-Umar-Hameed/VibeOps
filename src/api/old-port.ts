import { serve, type ServerType } from "@hono/node-server";
import { DEFAULT_PORT, OLD_PORT } from "../runtime/port.js";

// ponytail: for connections made before December 2026; remove it when they are gone.
export function listenOldPort(
  fetch: Parameters<typeof serve>[0]["fetch"], port: number, defaultPort = DEFAULT_PORT, oldPort = OLD_PORT,
): ServerType | undefined {
  if (port !== defaultPort) return undefined;
  const server = serve({ fetch, port: oldPort, hostname: "127.0.0.1", overrideGlobalObjects: false });
  server.on("error", () => console.warn(`port ${oldPort} is used by another program; old connections do not work`));
  return server;
}
