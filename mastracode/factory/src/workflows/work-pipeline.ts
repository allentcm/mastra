/**
 * The Factory Work board expressed as a Mastra workflow.
 *
 * This is the pipeline the rules engine encodes across
 * `rules/defaults.ts`, `rules/transition-service.ts`, and
 * `rules/dispatcher.ts` — intake release, triage, the verdict fork, planning,
 * build — written once as a graph:
 *
 * ```
 * factory-work-pipeline
 *   intake-gate ──▶ ┌ released ──▶ factory-work-track ┐
 *                   └ declined ──▶ close-at-intake ───┴──▶ finalize
 *
 * factory-work-track
 *   triage-stage ──▶ ┌ actionable     ──▶ factory-build-track ┐
 *                    └ not actionable ──▶ close-after-triage ─┴──▶ track-finalize
 *
 * factory-build-track
 *   plan-stage ──▶ execute-stage
 * ```
 *
 * Every leaf that waits on the outside world suspends, so a run's position
 * lives in its persisted snapshot rather than in a lease held by whichever
 * replica happened to claim the decision. That is the substantive difference
 * from the dispatcher: a stage in flight survives a deploy.
 *
 * Scope: this is the Work board only. The Review board and the GitHub/Linear
 * event rules still run on the existing engine — see `./README.md` for how the
 * two coexist and what a full migration would still have to answer.
 */

import { createWorkflow } from '@mastra/core/workflows';

import {
  createCloseAfterTriageStep,
  createCloseAtIntakeStep,
  createExecuteStep,
  createIntakeGateStep,
  createPlanStep,
  createTriageStep,
  trackResultSchema,
} from './steps.js';
import type { TrackResult } from './steps.js';
import { isActionableTriageType, workPipelineInputSchema, workPipelineOutputSchema } from './types.js';
import type { FactoryWorkPipelinePorts } from './types.js';

export interface CreateFactoryWorkPipelineOptions {
  ports: FactoryWorkPipelinePorts;
}

/**
 * `.branch()` yields a partial record keyed by the arm that ran. Both arms of
 * every fork here produce a `TrackResult`, so collapsing the record to its one
 * present value is total — but an unmatched branch would silently produce an
 * empty record, which must fail loudly rather than finalize an item that never
 * moved.
 */
function collapseBranch(branchResult: Record<string, TrackResult | undefined>): TrackResult {
  const matched = Object.values(branchResult).find((value): value is TrackResult => value !== undefined);
  if (!matched) {
    throw new Error(
      'Factory pipeline branch produced no result: no arm matched. Every fork must be exhaustive — ' +
        'an unmatched fork leaves the work item parked with no stage committed.',
    );
  }
  return matched;
}

/**
 * Build the three committed workflows. Constructed per call rather than as
 * module singletons: the ports carry a deployment's transition service and
 * dispatcher, and two factories in one process must not share a graph bound to
 * the other's storage.
 */
export function createFactoryWorkPipeline({ ports }: CreateFactoryWorkPipelineOptions) {
  const intakeGate = createIntakeGateStep({ ports });
  const triageStage = createTriageStep({ ports });
  const planStage = createPlanStep({ ports });
  const executeStage = createExecuteStep({ ports });
  const closeAtIntake = createCloseAtIntakeStep({ ports });
  const closeAfterTriage = createCloseAfterTriageStep({ ports });

  const buildTrack = createWorkflow({
    id: 'factory-build-track',
    description: 'Plan the work item, then implement the plan and open a pull request.',
    inputSchema: planStage.inputSchema,
    outputSchema: trackResultSchema,
  })
    .then(planStage)
    .then(executeStage)
    .commit();

  const workTrack = createWorkflow({
    id: 'factory-work-track',
    description: 'Triage the item, then either build it or close it on the verdict.',
    inputSchema: triageStage.inputSchema,
    outputSchema: trackResultSchema,
  })
    .then(triageStage)
    .branch([
      // Both arms test the verdict explicitly rather than one negating the
      // other: a missing verdict must match no arm and fail the run, not fall
      // through to whichever branch happens to be written second.
      [
        async ({ inputData }) => inputData.triageType !== null && isActionableTriageType(inputData.triageType),
        buildTrack,
      ],
      [
        async ({ inputData }) => inputData.triageType !== null && !isActionableTriageType(inputData.triageType),
        closeAfterTriage,
      ],
    ])
    .map(async ({ inputData }) => collapseBranch(inputData as Record<string, TrackResult | undefined>))
    .commit();

  const pipeline = createWorkflow({
    id: 'factory-work-pipeline',
    description: 'The Factory Work board: intake release, triage, planning, and build.',
    inputSchema: workPipelineInputSchema,
    outputSchema: workPipelineOutputSchema,
  })
    .then(intakeGate)
    .branch([
      [async ({ inputData }) => inputData.released, workTrack],
      [async ({ inputData }) => !inputData.released, closeAtIntake],
    ])
    .map(async ({ inputData }) => {
      const result = collapseBranch(inputData as Record<string, TrackResult | undefined>);
      return {
        workItemId: result.workItemId,
        finalStage: result.finalStage,
        triageType: result.triageType,
        pullRequestUrl: result.pullRequestUrl,
        stagesCommitted: result.trace,
      };
    })
    .commit();

  return { pipeline, workTrack, buildTrack };
}

export type FactoryWorkPipeline = ReturnType<typeof createFactoryWorkPipeline>['pipeline'];
