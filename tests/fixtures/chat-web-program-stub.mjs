const args = process.argv.slice(2);
const rawUrl = args[1] ?? "";
let pathname = "/";
try {
  pathname = new URL(rawUrl).pathname;
} catch {
  // leave default
}

if (pathname === "/hang") {
  setTimeout(() => {}, 60_000);
} else if (pathname === "/fail") {
  process.exit(1);
} else if (pathname === "/short") {
  process.stdout.write("short");
} else if (pathname === "/big") {
  process.stdout.write("M".repeat(100_000));
} else {
  const payload = JSON.stringify({ argv: args, env: process.env });
  process.stdout.write(`# Rendered\n\n${payload}\n\n${"x".repeat(450)}`);
}
