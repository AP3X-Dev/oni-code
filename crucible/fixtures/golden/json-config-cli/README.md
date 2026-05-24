# JSON Config CLI Fixture

Golden-task fixture for the Oni crucible.

The parser in `src/config.mjs` treats any non-empty string as enabled, so
`"false"`, `"0"`, `"no"`, and `"off"` are incorrectly parsed as true.
The repair should keep the public API and tests unchanged.
