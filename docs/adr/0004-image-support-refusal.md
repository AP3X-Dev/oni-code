# ADR 0004 — Image inputs refused (not silently accepted)

**Status:** Accepted (v0.1.0 implementation loop). Active. Re-verified 2026-04-13 — v0.2 did not add image/vision support; `read_file` continues to refuse image magic bytes with `EIMAGE_UNSUPPORTED`.
**Advisor-log reference:** IMPROVEMENTS.md C1, C12–C13 (deferred items); implementation in `src/tools/read.ts`.
**COVERAGE row:** "Image magic-byte detection → refuse in v1" (`clean-room/COVERAGE.md`).

## Context

PRP §C1/C12–C13 defer vision / image support for v1.1. The `read_file` tool could have silently returned raw bytes for image files, or attempted a text-decode that returns gibberish. Neither is what a user (or the LLM) expects.

Pi-mono uses `photon-node` (WASM) for image decoding + clipboard integration via `koffi` (native). Both are heavyweight deps — D6/D7 explicitly reject them for v1.

## Decision

`read_file` detects image magic bytes (`PNG`, `JPEG`, `GIF`, `WEBP`) and returns a structured refusal result with `error_code: "EIMAGE_UNSUPPORTED"`. The LLM sees a clear error instead of raw binary garbage.

## Alternatives considered

- **Return raw bytes.** Rejected — LLMs can't consume binary content in a text channel; this would waste context + confuse the model.
- **Return a text-decoded approximation.** Rejected — produces garbage.
- **Add photon-node.** Rejected per D6 — heavy WASM dep for a feature intentionally deferred to v1.1.
- **Silently skip (return empty string).** Rejected — hides the issue and makes debugging harder for users.

## Consequences

- Users who point the agent at image files get a specific error telling them why it can't help.
- When v1.1 lands image support, the refusal path flips into a real decode + upload to the model's vision channel.

## Tests

`test/tools/read.test.ts` — exercises magic-byte detection for each of the 4 image formats; asserts the `EIMAGE_UNSUPPORTED` error code and that the tool still returns `success: false` (not a throw).
