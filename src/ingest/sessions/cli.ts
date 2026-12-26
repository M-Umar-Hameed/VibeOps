import { pathToFileURL } from "node:url";
import { getEmbedder } from "../../knowledge/embedder.js";
import { ingestSessions } from "./ingest.js";
import { sessionSources } from "./homes.js";

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sinceDays = Number(process.env.SESSIONS_SINCE_DAYS ?? 30);
  const result = await ingestSessions(sessionSources(), getEmbedder(), sinceDays);
  console.log(JSON.stringify(result));
}
