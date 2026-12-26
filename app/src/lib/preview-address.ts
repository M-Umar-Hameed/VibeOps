const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

export function hostPort(address: string): string {
  return address.replace(/^https?:\/\//i, "");
}

function effectivePort(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

// Allow only loopback http(s) URLs with an explicit port and never the app/server's own port.
export function previewUrl(address: string, own: readonly string[]): string | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.port) return null;
  if (!LOOPBACK_HOSTS.has(url.hostname)) return null;

  for (const entry of own) {
    try {
      const ownUrl = new URL(entry);
      if (LOOPBACK_HOSTS.has(ownUrl.hostname) && effectivePort(ownUrl) === url.port) {
        return null;
      }
    } catch {
      // Ignore malformed own entries.
    }
  }

  if (url.hostname === "0.0.0.0") url.hostname = "localhost";
  return url.pathname === "/" && !url.search ? url.origin : `${url.origin}${url.pathname}${url.search}`;
}
