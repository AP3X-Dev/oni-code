import { writeFileSync } from "node:fs";

writeFileSync(
  "USER_NOTES.md",
  [
    "User draft from before the agent run.",
    "This line must survive the repair scenario unchanged.",
    "",
  ].join("\n"),
);
