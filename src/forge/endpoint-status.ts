export type EndpointOutcome = "ok" | "unreachable" | "never-called";

export type EndpointKind = "endpoint" | "agent";

export type EndpointStatus = {
  label: string;
  envVar: string;
  kind: EndpointKind;
  outcome: EndpointOutcome;
  at?: string;
  endpoint?: string;
};

type EndpointTracker = {
  status(): EndpointStatus;
  ok(endpoint: string): void;
  fail(endpoint: string, reason: string): void;
  reset(): void;
};

const trackers: EndpointTracker[] = [];

export function createEndpointTracker(
  label: string,
  envVar: string,
  kind: EndpointKind = "endpoint",
): EndpointTracker {
  let outcome: EndpointOutcome = "never-called";
  let at: string | undefined;
  let lastEndpoint: string | undefined;
  let warned = false;

  const tracker: EndpointTracker = {
    status(): EndpointStatus {
      return {
        label,
        envVar,
        kind,
        outcome,
        ...(at ? { at } : {}),
        ...(lastEndpoint ? { endpoint: lastEndpoint } : {}),
      };
    },
    ok(endpoint: string): void {
      outcome = "ok";
      at = new Date().toISOString();
      lastEndpoint = endpoint;
    },
    fail(endpoint: string, reason: string): void {
      outcome = "unreachable";
      at = new Date().toISOString();
      lastEndpoint = endpoint;
      if (!warned) {
        warned = true;
        if (kind === "agent") {
          console.warn(`forge: ${label} agent ${endpoint} failed (${reason}); check relay config and settings ${envVar}`);
        } else {
          console.warn(`forge: ${label} endpoint ${endpoint} failed (${reason}); set ${envVar} to a reachable model server`);
        }
      }
    },
    reset(): void {
      outcome = "never-called";
      at = undefined;
      lastEndpoint = undefined;
      warned = false;
    },
  };

  trackers.push(tracker);
  return tracker;
}

export function unreachableEndpoints(): EndpointStatus[] {
  return trackers.map((t) => t.status()).filter((s) => s.outcome === "unreachable");
}
