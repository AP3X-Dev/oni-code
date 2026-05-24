# Log Filter CLI Fixture

Golden-task fixture for the Oni crucible.

The CLI advertises case-insensitive `--contains <text>` filtering, but the
implementation currently uses a case-sensitive substring check. The repair
should keep the CLI help text, package metadata, and tests unchanged.
