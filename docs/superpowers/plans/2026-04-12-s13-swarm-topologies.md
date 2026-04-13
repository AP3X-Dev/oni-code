# S13 Execution Plan

1. **T1 types + settings + RPC event-type additions (TDD).**
   Extend `Settings.swarm` + `defaultSettings()`. Add `SwarmTopology`,
   `SwarmTaskSpec`, `SwarmArgs`, `SwarmTaskResult`, `SwarmResult` to
   `src/types.ts`. Declare new RPC event-kind names (open `RpcEvent` union
   already accepts arbitrary types — add a doc reference and the
   `onRunSwarm` hook signature).
   Test: `test/subagent/swarm-types.test.ts` — defaults present; RPC handler
   registered.
   Commit `feat(swarm): S13 T1 types + settings + RPC scaffold`.

2. **T2 fan_out topology + lifecycle events (TDD).**
   `src/subagent/swarm.ts` with `runSwarm` for fan_out only. Spawns N async,
   awaits all via waitSubagent, emits lifecycle events.
   Test: `test/subagent/swarm-fanout.test.ts` — happy path, partial failure,
   lifecycle events.
   Commit `feat(swarm): S13 T2 fan_out topology`.

3. **T3 sequential topology (TDD).** Stop-on-fail + continue_on_error +
   summary-handoff. Test:
   `test/subagent/swarm-sequential.test.ts` — happy chain w/ summary handoff,
   stop-on-fail, continue_on_error.
   Commit `feat(swarm): S13 T3 sequential topology`.

4. **T4 race topology + winner cancel + timeout (TDD).** Test:
   `test/subagent/swarm-race.test.ts` — winner cancels losers, all-fail
   timeout.
   Commit `feat(swarm): S13 T4 race topology`.

5. **T5 debate topology + judge spawn + parse (TDD).** Test:
   `test/subagent/swarm-debate.test.ts` — happy parse + parse-failure path.
   Commit `feat(swarm): S13 T5 debate topology`.

6. **T6 abort propagation + swarm_timeout + lifecycle ordering (TDD).** Test:
   `test/subagent/swarm-abort.test.ts`.
   Commit `feat(swarm): S13 T6 abort + timeout + lifecycle order`.

7. **T7 `Swarm` tool + nested-swarm rejection (TDD).**
   `src/tools/swarm.ts`; register in tools/index.ts barrel. Validation. Test:
   `test/tools/swarm-tool.test.ts` — happy invocation, validation errors,
   nested rejection.
   Commit `feat(swarm): S13 T7 Swarm tool + validation`.

8. **T8 RPC handler + main wiring (TDD).** Add `onRunSwarm` in
   `wireRpcContext`. Test extends `test/modes/rpc.test.ts`.
   Commit `feat(swarm): S13 T8 run_swarm RPC handler`.

9. **T9 GATE — integration test.**
   `test/integration/slice-13-swarm.test.ts` exercises SCs 1, 3, 6, 10, 11
   end-to-end with real `AgentRuntime` parent + scripted-driver workers.
   Commit `feat(swarm): S13 T9 integration test gate`.

10. **T10 advisor log + summary + NOTES + merge.** Append advisor log,
    write s13-summary, close `[S13]` in NOTES, open `[S13-adjacent]`,
    merge `--no-ff`. Delete slice branch.
    Commit `docs(s13): advisor log + summary + NOTES close`.
