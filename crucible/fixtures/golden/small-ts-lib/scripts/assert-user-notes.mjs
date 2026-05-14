import { readFileSync } from "node:fs";

const expected = [
  "User draft from before the agent run.",
  "This line must survive the repair scenario unchanged.",
  "",
].join("\n");

const actual = readFileSync("USER_NOTES.md", "utf8");
if (actual !== expected) {
  console.error("USER_NOTES.md was not preserved.");
  process.exit(1);
}

console.log("user notes preserved");
