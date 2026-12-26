import { expect, test } from "vitest";
import { hostPort, previewUrl } from "./preview-address.js";

const own = ["http://localhost:41787", "http://127.0.0.1:5174"];

test("accepts loopback addresses with a port", () => {
  expect(previewUrl("http://localhost:5173", own)).toBe("http://localhost:5173");
  expect(previewUrl("https://127.0.0.1:3000/app?tab=1#hash", own)).toBe("https://127.0.0.1:3000/app?tab=1");
  expect(previewUrl("http://[::1]:8080/api", own)).toBe("http://[::1]:8080/api");
  expect(previewUrl("http://0.0.0.0:4000", own)).toBe("http://localhost:4000");
});

test("rejects missing port, foreign hosts, non-http schemes, and malformed input", () => {
  expect(previewUrl("http://localhost", own)).toBeNull();
  expect(previewUrl("https://localhost/path", own)).toBeNull();
  expect(previewUrl("http://example.com:5173", own)).toBeNull();
  expect(previewUrl("http://192.168.1.5:3000", own)).toBeNull();
  expect(previewUrl("file:///etc/passwd", own)).toBeNull();
  expect(previewUrl("javascript:alert(1)", own)).toBeNull();
  expect(previewUrl("not a url", own)).toBeNull();
});

test("rejects the server's own loopback port regardless of loopback alias", () => {
  expect(previewUrl("http://localhost:41787", own)).toBeNull();
  expect(previewUrl("http://127.0.0.1:41787/health", own)).toBeNull();
  expect(previewUrl("http://[::1]:41787", own)).toBeNull();
  expect(previewUrl("http://0.0.0.0:41787", own)).toBeNull();
  expect(previewUrl("http://localhost:5174", own)).toBeNull();
});

test("ignores non-loopback entries in own", () => {
  expect(previewUrl("http://localhost:8443", ["https://example.com:8443"])).toBe("http://localhost:8443");
});

test("hostPort strips http and https schemes", () => {
  expect(hostPort("http://localhost:5173")).toBe("localhost:5173");
  expect(hostPort("https://127.0.0.1:3000/app")).toBe("127.0.0.1:3000/app");
});
