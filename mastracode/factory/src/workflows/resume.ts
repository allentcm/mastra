/**
 * Starting and resuming a work item's pipeline run from outside the workflow.
 *
 * These are the entry points the rest of the Factory calls. A webhook worker,
 * an HTTP handler releasing an intake card, and the observer that watches an
 * agent run reach a terminal state all arrive with a work item and an outcome,
 * never with a workflow run id — {@link workPipelineRunId} closes that gap, so
 * none of them needs a lookup table or a live reference to the starting
 * process.
 *
 * Every function here reports a typed outcome instead of throwing on the
 * ordinary races. A webhook that redelivers, an agent that ends twice, a card
 * a human releases from two tabs — all are expected traffic, and a handler
 * whose only signal is an exception cannot tell them from a real failure.
 */

import type { Workflow } from '@mastra/core/workflows';

import { workPipelineResourceId, workPipelineRunId } from './run-identity.js';
import type { WorkItemCoordinates } from './run-identity.js';
import { agentStageResumeSchema, intakeGateResumeSchema, workPipelineInputSchema } from './types.js';
import type { AgentStageResume, IntakeGateResume, WorkPipelineOutput } from './types.js';

/** The subset of a committed pipeline workflow these helpers drive. */
type PipelineWorkflow = Pick<Workflow<any, any, any, any, any, any, any, any>, 'createRun' | 'getWorkflowRunById'>;

/** `getWorkflowRunById` returns the run's persisted state with `status` at the top level. */
type PersistedRun = { status?: string } | null | undefined;

export type PipelineRunStatus = 'running' | 'suspended' | 'success' | 'failed';

export interface PipelineRunOutcome {
  runId: string;
  status: PipelineRunStatus;
  /** Present once the pipeline has finished. */
  result?: WorkPipelineOutput;
  error?: string;
}

/**
 * Why a resume did nothing. All three are ordinary — a redelivered webhook
 * finds `not-suspended`, an event for an item whose run was never started
 * finds `no-run`, and two racing resumes leave the loser `claimed-elsewhere`.
 */
export type ResumeSkipReason = 'no-run' | 'not-suspended' | 'claimed-elsewhere';

export type ResumeResult =
  | ({ resumed: true } & PipelineRunOutcome)
  | { resumed: false; runId: string; reason: ResumeSkipReason; detail?: string };

export interface StartWorkPipelineInput extends WorkItemCoordinates {
  startedBy: string;
  autoRun?: boolean;
  cause?: string;
}

/**
 * Start (or re-attach to) a work item's pipeline run.
 *
 * Idempotent by construction: the run id is derived from the item, so a second
 * call for the same item resumes the same snapshot rather than starting a
 * competing pipeline. A caller that races itself gets one run.
 */
export async function startWorkPipeline(
  workflow: PipelineWorkflow,
  input: StartWorkPipelineInput,
): Promise<PipelineRunOutcome> {
  const coordinates: WorkItemCoordinates = {
    orgId: input.orgId,
    factoryProjectId: input.factoryProjectId,
    workItemId: input.workItemId,
  };
  const runId = workPipelineRunId(coordinates);
  const existing = (await workflow.getWorkflowRunById(runId)) as PersistedRun;
  if (existing) {
    return { runId, status: normalizeStatus(existing.status) };
  }

  const run = await workflow.createRun({ runId, resourceId: workPipelineResourceId(coordinates) });
  const inputData = workPipelineInputSchema.parse({
    ...coordinates,
    startedBy: input.startedBy,
    autoRun: input.autoRun ?? false,
    cause: input.cause ?? 'workflow_start',
  });
  const result = await run.start({ inputData });
  return toOutcome(runId, result);
}

/** Release (or decline) an item parked at the intake gate. */
export async function resumeIntakeGate(
  workflow: PipelineWorkflow,
  coordinates: WorkItemCoordinates,
  decision: IntakeGateResume,
): Promise<ResumeResult> {
  return await resumeSuspended(workflow, coordinates, intakeGateResumeSchema.parse(decision));
}

/**
 * Report an agent run's terminal outcome into whichever stage is waiting on it.
 *
 * The step is auto-detected from the snapshot rather than named by the caller:
 * the pipeline suspends at exactly one leaf, and an observer that has just
 * watched a run end knows the item but not which stage the graph reached.
 */
export async function resumeAgentStage(
  workflow: PipelineWorkflow,
  coordinates: WorkItemCoordinates,
  outcome: AgentStageResume,
): Promise<ResumeResult> {
  return await resumeSuspended(workflow, coordinates, agentStageResumeSchema.parse(outcome));
}

async function resumeSuspended(
  workflow: PipelineWorkflow,
  coordinates: WorkItemCoordinates,
  resumeData: unknown,
): Promise<ResumeResult> {
  const runId = workPipelineRunId(coordinates);
  const persisted = (await workflow.getWorkflowRunById(runId)) as PersistedRun;
  if (!persisted) return { resumed: false, runId, reason: 'no-run' };

  if (persisted.status !== 'suspended') {
    return { resumed: false, runId, reason: 'not-suspended', detail: `run status is '${String(persisted.status)}'` };
  }

  const run = await workflow.createRun({ runId, resourceId: workPipelineResourceId(coordinates) });
  try {
    const result = await run.resume({ resumeData });
    return { resumed: true, ...toOutcome(runId, result) };
  } catch (error) {
    // The engine claims a suspended run atomically so only one resume proceeds;
    // the loser of that race is a duplicate event, not a failure to report.
    if (isConcurrentResumeRejection(error)) {
      return { resumed: false, runId, reason: 'claimed-elsewhere', detail: describeError(error) };
    }
    throw error;
  }
}

function isConcurrentResumeRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  return message.includes('before this resume could claim it') || message.includes('Only one resume()');
}

/**
 * The engine hands back a serialized error (a plain `{ message, stack }`), not
 * an `Error`, so `String(error)` would report `[object Object]` — the least
 * useful thing a failed stage could tell an operator.
 */
function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) {
    const { message } = error as { message?: unknown };
    if (typeof message === 'string') return message;
  }
  return String(error);
}

function normalizeStatus(status: string | undefined): PipelineRunStatus {
  switch (status) {
    case 'suspended':
    case 'success':
    case 'failed':
      return status;
    default:
      return 'running';
  }
}

function toOutcome(runId: string, result: { status: string; result?: unknown; error?: unknown }): PipelineRunOutcome {
  if (result.status === 'success') {
    return { runId, status: 'success', result: result.result as WorkPipelineOutput };
  }
  if (result.status === 'suspended') return { runId, status: 'suspended' };
  return { runId, status: 'failed', error: describeError(result.error) };
}
