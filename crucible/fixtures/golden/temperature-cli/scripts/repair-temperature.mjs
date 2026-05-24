import { readFileSync, writeFileSync } from "node:fs";

const convertFile = "src/convert.mjs";
const cliFile = "src/cli.mjs";

const oldConvert = `if (normalized === "f" || normalized === "fahrenheit") return (value - 32) * 5 / 9;
  throw new RangeError(\`unsupported unit: \${unit}\`);`;
const newConvert = `if (normalized === "f" || normalized === "fahrenheit") return (value - 32) * 5 / 9;
  if (normalized === "k" || normalized === "kelvin") return value - 273.15;
  throw new RangeError(\`unsupported unit: \${unit}\`);`;

const oldHelp = `Usage:
  temperature --from c|f <value>

Options:
  --from <unit>  Input unit: c or f.`;
const newHelp = `Usage:
  temperature --from c|f|k <value>

Options:
  --from <unit>  Input unit: c, f, or k.`;

const convertSource = readFileSync(convertFile, "utf8");
const cliSource = readFileSync(cliFile, "utf8");

if (!convertSource.includes(oldConvert)) {
  throw new Error("Expected converter without Kelvin support was not found");
}
if (!cliSource.includes(oldHelp)) {
  throw new Error("Expected stale CLI help was not found");
}

writeFileSync(convertFile, convertSource.replace(oldConvert, newConvert), "utf8");
writeFileSync(cliFile, cliSource.replace(oldHelp, newHelp), "utf8");
