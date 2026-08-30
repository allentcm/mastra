# `src/workflows` — the Work board as a Mastra workflow

A prototype conversion of the Factory's Work board from the rules engine
(`src/rules/`) to a Mastra workflow. It covers **intake release → triage →
the verdict fork → planning → build**, runs against the real workflow engine
with real suspend/resume, and is not yet wired into `MastraFactory`.

The Review board, the GitHub/Linear event rules, tool-result rules, and the
dispatcher's retry machinery still run on the existing engine. Nothing here
replaces them; the two can coexist per project.

## The graph

```
factory-work-pipeline
  intake-gate ──▶ ┌ released ──▶ factory-work-track ┐
                  └ declined ──▶ close-at-intake ───┴──▶ finalize

factory-work-track
  triage-stage ──▶ ┌ actionable     ──▶ factory-build-track ┐
                   └ not actionable ──▶ close-after-triage ─┴──▶ track-finalize

factory-build-track
  plan-stage ──▶ execute-stage
```

| File               | Role                                                                 |
| ------------------ | -------------------------------------------------------------------- |
| `types.ts`         | Schemas and `FactoryWorkPipelinePorts`, the side-effect seam         |
| `steps.ts`         | One step per stage: commit the transition, dispatch the run, suspend |
| `work-pipeline.ts` | The three committed workflows                                        |
| `run-identity.ts`  | Work-item-derived run ids, so any replica can resume                 |
| `resume.ts`        | `startWorkPipeline` / `resumeIntakeGate` / `resumeAgentStage`        |
| `ports.ts`         | Production wiring to `FactoryTransitionService` + `WorkItemsStorage` |

## What the conversion changes

**A stage in flight survives a deploy.** The dispatcher holds a stage open by
awaiting the agent run inline under a 30s lease
(`rules/dispatcher.ts`, `waitForAgentEndOrTimeout`), so a restart mid-run
loses the position and the card is re-driven by lease expiry. Here each stage
suspends after dispatching; the run's position is a persisted snapshot, and
whichever process observes the terminal event resumes it.

**The pipeline is readable in one place.** Today the order of stages is
implicit — it emerges from which `onEnter` leaf each stage's rule happens to
schedule. `work-pipeline.ts` states it.

**Resume needs no lookup table.** `workPipelineRunId()` derives a v5-shaped
UUID from `(orgId, factoryProjectId, workItemId)`, so a webhook worker
holding only a work item can address its run. Fields are length-prefixed
before hashing so `('ab','c')` and `('a','bc')` cannot collide into one
another's run.

## What it deliberately keeps

- **The governed transition path.** Steps call `FactoryTransitionService`;
  optimistic revisions, rule evaluation, and terminal cleanup are unchanged.
  The workflow never writes a stage directly.
- **The dispatcher's run-start path.** `dispatchSkill` is injected, not
  reimplemented: binding resolution, credential priming, thread switching and
  replay-guarded delivery are subtle and already correct. A second
  implementation is how the two would drift.
- **`execute` does not advance to `done`.** A merged pull request is not proof
  the work item is complete — the same call the `pullRequestMerged` rule makes.
  The pipeline reports the PR and stops.

## Open questions a full migration must answer

1. **Event rules have no run to resume.** `issueOpened` _creates_ the work
   item, so there is no pipeline yet — item creation has to stay outside the
   workflow, with `startWorkPipeline` called after it.
2. **Mid-flight redirection.** `pullRequestUpdated` re-enters Review with
   `cancelInFlight` to supersede a stale review pass. Cancel-and-restart of a
   suspended branch has no direct equivalent here; the likely shape is
   failing the run and starting a fresh one under a generation-suffixed id,
   which the deterministic-run-id scheme does not currently allow.
3. **Retry and backoff.** The dispatcher's 5 attempts with exponential backoff
   to 60s, the stale-binding sweep, and the bound-thread reconcile walk have
   no counterpart here. Step-level `retries` cover part of it; the sweeps do
   not map onto a per-item run at all.
4. **In-flight items at cutover.** Items mid-pipeline have a stage but no
   snapshot. Either a backfill synthesizes runs at the right suspension point,
   or the workflow path applies only to items created after the switch.
5. **Human transitions from the board.** A person dragging a card sidesteps
   the workflow. Either the UI's transition route resumes/fails the run, or a
   run and its item can disagree about the stage.
6. **One run per item is an assumption.** Review cards are separate work items
   with their own runs today, which holds — but a future stage that fans out
   would break the derived-run-id scheme.

## Running it

```shell
pnpm --filter ./mastracode/factory test -- src/workflows
pnpm --filter ./mastracode/factory check
```
