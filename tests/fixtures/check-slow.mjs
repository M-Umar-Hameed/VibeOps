import { existsSync } from "node:fs";
// With a path argument the check runs until that file exists, so that a test decides when it ends.
const release = process.argv[2];
do await new Promise((r) => setTimeout(r, release ? 50 : 2000)); while (release && !existsSync(release));
console.log("check finished");
process.exit(0);
