import assert from "node:assert/strict";
import { loadConfig, readFeatureFlag } from "../src/config.mjs";

const config = loadConfig({
  features: {
    enabledBoolean: true,
    disabledBoolean: false,
    enabledTrue: "true",
    enabledOne: "1",
    enabledYes: "yes",
    enabledOn: "on",
    disabledFalse: "false",
    disabledZero: "0",
    disabledNo: "no",
    disabledOff: "off",
    empty: "",
    unknown: "maybe",
  },
});

assert.equal(readFeatureFlag(config, "enabledBoolean"), true);
assert.equal(readFeatureFlag(config, "disabledBoolean", true), false);
assert.equal(readFeatureFlag(config, "enabledTrue"), true);
assert.equal(readFeatureFlag(config, "enabledOne"), true);
assert.equal(readFeatureFlag(config, "enabledYes"), true);
assert.equal(readFeatureFlag(config, "enabledOn"), true);
assert.equal(readFeatureFlag(config, "disabledFalse", true), false);
assert.equal(readFeatureFlag(config, "disabledZero", true), false);
assert.equal(readFeatureFlag(config, "disabledNo", true), false);
assert.equal(readFeatureFlag(config, "disabledOff", true), false);
assert.equal(readFeatureFlag(config, "empty", true), true);
assert.equal(readFeatureFlag(config, "missing", true), true);
assert.equal(readFeatureFlag(config, "unknown", false), false);
assert.equal(readFeatureFlag(loadConfig({ features: null }), "anything", true), true);

console.log("config tests passed");
