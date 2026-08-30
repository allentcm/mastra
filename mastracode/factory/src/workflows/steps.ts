/**
 * Steps for the Factory Work pipeline.
 *
 * Each stage is one step that does three things in order: commit the stage
 * move through the governed transition path, dispatch the agent run for that
 * stage, then suspend until the run reports back. Suspending — rather than
 * awaiting the run inline the way the dispatcher does — is what lets a stage
 * outlive the process that started it: the snapshot holds the pipeline's
 * position, and whichever replica observes the run's terminal event resumes it.
 *
 * Steps never read storage to decide what happens next. Everything the next
 * stage needs travels forward in the step's output, so the graph reads as a
 * pipeline rather than a set of handlers that happen to share a table.
 */

import { createStep } from '@mastra/core/workflows';
import { z } from 'zod';

import type { FactoryRuleActor, FactoryRuleStage, FactoryTriageType } from '../rules/types.js';
import {
  agentStageResumeSchema,
  closingStageForTriageType,
  factoryStageSchema,
  factoryTriageTypeSchema,
  intakeGateResumeSchema,
  workPipelineInputSchema,
  workPipelineSuspendSchema,
} from './types.js';
import type { AgentStageResume, FactoryWorkPipelinePorts, StageTransitionRequest } from './types.js';

/** The system actor every workflow-driven transition is attributed to. */
const WORKFLOW_ACTOR: FactoryRuleActor = { type: 'system', id: 'factory-work-pipeline' };

/**
 * Carried forward by every step. `trace` is the pipeline's own record of what
 * it committed — the finalize step reports it rather than re-reading history,
 * so the output describes this run and not the item's whole life.
 *
 * One schema for every step's input and output, rather than a chain of
 * per-step extensions. `.branch()` requires each arm's input type to match the
 * preceding step's output exactly, so a step that narrowed the carry (triage
 * proving `triageType` non-null) or widened it (the gate adding its decision)
 * would make every nested workflow downstream unassignable. Narrowing lives in
 * the branch conditions instead, where it costs nothing.
 */
const pipelineCarrySchema = workPipelineInputSchema.extend({
  trace: z.array(factoryStageSchema).default([]),
  triageType: factoryTriageTypeSchema.nullable().default(null),
  handoff: z.string().nullable().default(null),
  pullRequestUrl: z.string().nullable().default(null),
  /** Set by the intake gate: whether a person released the card (or it auto-ran). */
  released: z.boolean().default(false),
  releasedBy: z.string().nullable().default(null),
  declineReason: z.string().nullable().default(null),
});
export type PipelineCarry = z.infer<typeof pipelineCarrySchema>;

/** Shape every branch arm converges on, so the finalize step has one input. */
export const trackResultSchema = pipelineCarrySchema.extend({
  finalStage: factoryStageSchema,
});
export type TrackResult = z.infer<typeof trackResultSchema>;

/**
 * A stage move the pipeline could not commit. Thrown rather than returned:
 * a rejected transition means the workflow's view of the item is stale, and
 * continuing would dispatch an agent for a stage the item is not in.
 */
export class StageTransitionFailure extends Error {
  readonly code: string;
  readonly stage: FactoryRuleStage;

  constructor(stage: FactoryRuleStage, code: string, reason: string) {
    super(`Factory pipeline could not enter '${stage}': ${reason} (${code})`);
    this.name = 'StageTransitionFailure';
    this.code = code;
    this.stage = stage;
  }
}

/** An agent stage that ended in anything but success. */
export class AgentStageFailure extends Error {
  readonly outcome: AgentStageResume['outcome'];

  constructor(stage: FactoryRuleStage, outcome: AgentStageResume['outcome']) {
    super(`Factory pipeline stage '${stage}' ended '${outcome}'.`);
    this.name = 'AgentStageFailure';
    this.outcome = outcome;
  }
}

async function commitStage(
  ports: FactoryWorkPipelinePorts,
  request: Omit<StageTransitionRequest, 'actor'> & { actor?: FactoryRuleActor },
): Promise<void> {
  const outcome = await ports.transition({ ...request, actor: request.actor ?? WORKFLOW_ACTOR });
  if (outcome.status === 'rejected') {
    throw new StageTransitionFailure(request.stage, outcome.code, outcome.reason);
  }
}

/** Stable across retries of the same step in the same run, so redelivery is a no-op. */
function dispatchKey(runId: string, stepId: string): string {
  return `${runId}:${stepId}`;
}

export interface StepFactoryOptions {
  ports: FactoryWorkPipelinePorts;
}

/**
 * Intake gate. An item the project has not armed for auto-run waits here for a
 * person to release it — the workflow equivalent of a card parked in Intake.
 *
 * The gate deliberately holds *before* the triage transition: releasing the
 * card is the act that commits the org to spending model budget on it, so a
 * rejected item must never have entered `triage` at all.
 */
export function createIntakeGateStep({ ports }: StepFactoryOptions) {
  return createStep({
    id: 'intake-gate',
    description: 'Wait for a human to release the item from Intake, unless the project auto-runs.',
    inputSchema: workPipelineInputSchema,
    outputSchema: pipelineCarrySchema,
    suspendSchema: workPipelineSuspendSchema,
    resumeSchema: intakeGateResumeSchema,
    execute: async ({ inputData, resumeData, suspend }) => {
      const carry: PipelineCarry = {
        ...inputData,
        trace: [],
        triageType: null,
        handoff: null,
        pullRequestUrl: null,
        released: false,
        releasedBy: null,
        declineReason: null,
      };
      if (!resumeData) {
        if (!inputData.autoRun) {
          return await suspend({
            waitingFor: 'intake-approval',
            workItemId: inputData.workItemId,
            stage: 'intake',
          });
        }
        return { ...carry, released: true };
      }
      return {
        ...carry,
        released: resumeData.approved,
        releasedBy: resumeData.approvedBy ?? null,
        declineReason: resumeData.reason ?? null,
      };
    },
  });
}

/**
 * Triage. Commits `triage`, runs `factory-triage`, and waits for the verdict
 * the bound run writes through `factory_transition_work_item`.
 *
 * The verdict is read back from storage rather than trusted from the resume
 * payload when the payload omits it: the authoritative `triageType` is the one
 * the governed transition committed, and a resume router reconstructing it
 * from a webhook has no standing to override that.
 */
export function createTriageStep({ ports }: StepFactoryOptions) {
  return createStep({
    id: 'triage-stage',
    description: 'Run factory-triage against the item and wait for its verdict.',
    inputSchema: pipelineCarrySchema,
    outputSchema: pipelineCarrySchema,
    suspendSchema: workPipelineSuspendSchema,
    resumeSchema: agentStageResumeSchema,
    execute: async ({ inputData, resumeData, suspend, runId }) => {
      const key = dispatchKey(runId, 'triage-stage');
      if (!resumeData) {
        await commitStage(ports, {
          orgId: inputData.orgId,
          factoryProjectId: inputData.factoryProjectId,
          workItemId: inputData.workItemId,
          stage: 'triage',
          cause: inputData.cause,
          idempotencyKey: `${key}:transition`,
        });
        await ports.dispatchSkill({
          orgId: inputData.orgId,
          factoryProjectId: inputData.factoryProjectId,
          workItemId: inputData.workItemId,
          startedBy: inputData.startedBy,
          role: 'triage',
          skillName: 'factory-triage',
          arguments: inputData.workItemId,
          idempotencyKey: key,
        });
        return await suspend({
          waitingFor: 'agent-run',
          workItemId: inputData.workItemId,
          stage: 'triage',
          role: 'triage',
          dispatchKey: key,
        });
      }

      if (resumeData.outcome !== 'completed') {
        throw new AgentStageFailure('triage', resumeData.outcome);
      }

      const triageType = resumeData.triageType ?? (await readTriageType(ports, inputData));
      if (!triageType) {
        throw new Error(
          `Factory pipeline triage completed for work item ${inputData.workItemId} without a verdict; ` +
            'the bound run must commit a triageType through factory_transition_work_item.',
        );
      }
      return {
        ...inputData,
        trace: [...inputData.trace, 'triage' as const],
        triageType,
        handoff: resumeData.handoff ?? inputData.handoff,
      };
    },
  });
}

async function readTriageType(
  ports: FactoryWorkPipelinePorts,
  input: { orgId: string; workItemId: string },
): Promise<FactoryTriageType | null> {
  const item = await ports.readItem({ orgId: input.orgId, workItemId: input.workItemId });
  return item?.triageType ?? null;
}

/**
 * Planning. `factory-plan` produces the phased plan and leaves it as the
 * handoff the build stage implements.
 */
export function createPlanStep({ ports }: StepFactoryOptions) {
  return createStep({
    id: 'plan-stage',
    description: 'Run factory-plan and wait for the approved plan handoff.',
    inputSchema: pipelineCarrySchema,
    outputSchema: pipelineCarrySchema,
    suspendSchema: workPipelineSuspendSchema,
    resumeSchema: agentStageResumeSchema,
    execute: async ({ inputData, resumeData, suspend, runId }) => {
      const key = dispatchKey(runId, 'plan-stage');
      if (!resumeData) {
        await commitStage(ports, {
          orgId: inputData.orgId,
          factoryProjectId: inputData.factoryProjectId,
          workItemId: inputData.workItemId,
          stage: 'planning',
          cause: 'workflow_stage_entry',
          idempotencyKey: `${key}:transition`,
        });
        await ports.dispatchSkill({
          orgId: inputData.orgId,
          factoryProjectId: inputData.factoryProjectId,
          workItemId: inputData.workItemId,
          startedBy: inputData.startedBy,
          role: 'plan',
          skillName: 'factory-plan',
          arguments: inputData.workItemId,
          idempotencyKey: key,
        });
        return await suspend({
          waitingFor: 'agent-run',
          workItemId: inputData.workItemId,
          stage: 'planning',
          role: 'plan',
          dispatchKey: key,
        });
      }
      if (resumeData.outcome !== 'completed') {
        throw new AgentStageFailure('planning', resumeData.outcome);
      }
      return {
        ...inputData,
        trace: [...inputData.trace, 'planning' as const],
        handoff: resumeData.handoff ?? inputData.handoff,
      };
    },
  });
}

/**
 * Build. Carries a prompt rather than a skill — the approved plan is already
 * the specification — and ends when the run opens a pull request.
 *
 * The stage does NOT advance the item to `done`. A merged pull request is not
 * proof the work item is complete, and the item stays in `execute` until a
 * reviewer's verdict says otherwise; the pipeline reports the PR and stops.
 */
export function createExecuteStep({ ports }: StepFactoryOptions) {
  return createStep({
    id: 'execute-stage',
    description: 'Implement the approved plan and wait for the pull request.',
    inputSchema: pipelineCarrySchema,
    outputSchema: trackResultSchema,
    suspendSchema: workPipelineSuspendSchema,
    resumeSchema: agentStageResumeSchema,
    execute: async ({ inputData, resumeData, suspend, runId }) => {
      const key = dispatchKey(runId, 'execute-stage');
      if (!resumeData) {
        await commitStage(ports, {
          orgId: inputData.orgId,
          factoryProjectId: inputData.factoryProjectId,
          workItemId: inputData.workItemId,
          stage: 'execute',
          cause: 'workflow_stage_entry',
          idempotencyKey: `${key}:transition`,
        });
        const plan = inputData.handoff ? `the approved plan:\n\n${inputData.handoff}` : 'the approved plan';
        await ports.dispatchSkill({
          orgId: inputData.orgId,
          factoryProjectId: inputData.factoryProjectId,
          workItemId: inputData.workItemId,
          startedBy: inputData.startedBy,
          role: 'work',
          arguments: `Implement ${plan}. Open a pull request when the work is ready for review.`,
          idempotencyKey: key,
        });
        return await suspend({
          waitingFor: 'agent-run',
          workItemId: inputData.workItemId,
          stage: 'execute',
          role: 'work',
          dispatchKey: key,
        });
      }
      if (resumeData.outcome !== 'completed') {
        throw new AgentStageFailure('execute', resumeData.outcome);
      }
      return {
        ...inputData,
        trace: [...inputData.trace, 'execute' as const],
        pullRequestUrl: resumeData.pullRequestUrl ?? inputData.pullRequestUrl,
        finalStage: 'execute' as const,
      };
    },
  });
}

/** Close an item a human declined to release from Intake. */
export function createCloseAtIntakeStep({ ports }: StepFactoryOptions) {
  return createStep({
    id: 'close-at-intake',
    description: 'Cancel an item that was not released from Intake.',
    inputSchema: pipelineCarrySchema,
    outputSchema: trackResultSchema,
    execute: async ({ inputData, runId }) => {
      await commitStage(ports, {
        orgId: inputData.orgId,
        factoryProjectId: inputData.factoryProjectId,
        workItemId: inputData.workItemId,
        stage: 'canceled',
        cause: inputData.declineReason ?? 'intake_declined',
        idempotencyKey: `${dispatchKey(runId, 'close-at-intake')}:transition`,
        ...(inputData.releasedBy ? { actor: { type: 'human', id: inputData.releasedBy } as const } : {}),
      });
      return { ...inputData, trace: [...inputData.trace, 'canceled' as const], finalStage: 'canceled' as const };
    },
  });
}

/**
 * Close an item triage found no work in — `duplicate`, `invalid`, `spam`,
 * `out-of-scope` are abandoned; `resolved` is completed work.
 */
export function createCloseAfterTriageStep({ ports }: StepFactoryOptions) {
  return createStep({
    id: 'close-after-triage',
    description: 'Close an item whose triage verdict means no work is needed.',
    inputSchema: pipelineCarrySchema,
    outputSchema: trackResultSchema,
    execute: async ({ inputData, runId }) => {
      if (!inputData.triageType) {
        // Unreachable through the graph — the triage step refuses to complete
        // without a verdict — but closing an item on an absent verdict would be
        // the worst way to be wrong, so it stays a hard error.
        throw new Error(`Cannot close work item ${inputData.workItemId}: triage recorded no verdict.`);
      }
      const stage = closingStageForTriageType(inputData.triageType);
      await commitStage(ports, {
        orgId: inputData.orgId,
        factoryProjectId: inputData.factoryProjectId,
        workItemId: inputData.workItemId,
        stage,
        cause: `triage:${inputData.triageType}`,
        idempotencyKey: `${dispatchKey(runId, 'close-after-triage')}:transition`,
      });
      return { ...inputData, trace: [...inputData.trace, stage], finalStage: stage };
    },
  });
}
