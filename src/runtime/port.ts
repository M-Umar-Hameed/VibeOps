// Rarely used by other tools. 8787, the port until December 2026, is also the default of Cloudflare's wrangler dev.
export const DEFAULT_PORT = 41787;
export const OLD_PORT = 8787;

export function localServerUrl(): string {
  return `http://127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}`;
}
