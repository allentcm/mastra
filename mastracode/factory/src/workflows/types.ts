/**
 * Schemas and the port interface for the Factory Work pipeline workflow.
 *
 * The workflow is a pure orchestration graph: every side effect it performs —
 * committing a stage transition, kicking off an agent run — goes through
 * {@link FactoryWorkPipelinePorts}. Production wires those ports to the
 * existing `FactoryTransitionService` and the dispatcher's skill-invocation
 * path (see `./ports.ts`); tests wire fakes and drive the graph directly.
 *
 * Keeping the seam here is what makes the conversion incremental. The
 * workflow owns the *shape* of the Work pipeline — which stage follows which,
 * what each stage waits for, what closes an item early — while the engines it
 * calls keep owning the parts they already do well: governed transitions with
 * optimistic revisions, idempotency keys, and credential priming.
 */

import { z } from 'zod';

import { FACTORY_RULE_STAGES, FACTORY_TRIAGE_TYPES } from '../rules/types.js';
import type { FactoryRuleActor, FactoryRuleStage, FactoryTriageType } from '../rules/types.js';

/** Triage verdicts that mean "there is real work here" — everything else closes the item. */
export const ACTIONABLE_TRIAGE_TYPES = [
  'bug',
  'feature request',
  'docs',
  'maintenance',
  'question/support',
  'other',
] as const satisfies readonly FactoryTriageType[];

/**
 * Verdicts that close the item as `done` rather than `canceled`: the report
 * described something real that no longer needs work. Everything else
 * non-actionable (`duplicate`, `invalid`, `spam`, `out-of-scope`) is abandoned.
 */
const COMPLETED_TRIAGE_TYPES = ['resolved'] as const satisfies readonly FactoryTriageType[];

export function isActionableTriageType(triageType: FactoryTriageType): boolean {
  return (ACTIONABLE_TRIAGE_TYPES as readonly FactoryTriageType[]).includes(triageType);
}

/** Terminal stage a non-actionable verdict closes into. */
export function closingStageForTriageType(
  triageType: FactoryTriageType,
): Extract<FactoryRuleStage, 'done' | 'canceled'> {
  return (COMPLETED_TRIAGE_TYPES as readonly FactoryTriageType[]).includes(triageType) ? 'done' : 'canceled';
}

export const factoryTriageTypeSchema = z.enum(FACTORY_TRIAGE_TYPES);
export const factoryStageSchema = z.enum(FACTORY_RULE_STAGES);

/** The item the pipeline run is bound to. One run per work item. */
export const workPipelineInputSchema = z.object({
  orgId: z.string().min(1),
  factoryProjectId: z.string().min(1),
  workItemId: z.string().min(1),
  /** Authenticated owner the agent runs are attributed to. */
  startedBy: z.string().min(1),
  /**
   * Whether the item may enter `triage` without a human releasing it first.
   * Mirrors the trusted-actor + `autoRunEnabled` gate the rules engine applies
   * at intake; the workflow only consumes the decision.
   */
  autoRun: z.boolean().default(false),
  /** Ingress that caused the run to start, for the transition's causal chain. */
  cause: z.string().min(1).default('workflow_start'),
});

export type WorkPipelineInput = z.input<typeof workPipelineInputSchema>;

/**
 * How an agent stage ended. `completed` is the only outcome that advances the
 * pipeline; `failed`/`aborted` surface as a workflow failure so the caller's
 * retry policy — not a silently stalled card — decides what happens next.
 */
export const agentRunOutcomeSchema = z.enum(['completed', 'failed', 'aborted']);
export type AgentRunOutcome = z.infer<typeof agentRunOutcomeSchema>;

/** Resume payload for a stage waiting on an agent run to finish. */
export const agentStageResumeSchema = z.object({
  outcome: agentRunOutcomeSchema,
  /** Required from triage: the verdict that routes the item. */
  triageType: factoryTriageTypeSchema.optional(),
  /** Free-text handoff the agent left behind, carried into the next stage's prompt. */
  handoff: z.string().optional(),
  /** Populated when the execute stage opened a pull request. */
  pullRequestUrl: z.string().optional(),
});
export type AgentStageResume = z.infer<typeof agentStageResumeSchema>;

/** Resume payload for the intake gate: a human releasing (or rejecting) the item. */
export const intakeGateResumeSchema = z.object({
  approved: z.boolean(),
  /** Who released it — recorded as the transition actor. */
  approvedBy: z.string().min(1).optional(),
  reason: z.string().optional(),
});
export type IntakeGateResume = z.infer<typeof intakeGateResumeSchema>;

/**
 * What a suspended step is waiting for. Read by the resume router to build the
 * right payload, and by the UI to explain why a card is parked.
 */
export const workPipelineSuspendSchema = z.object({
  waitingFor: z.enum(['intake-approval', 'agent-run']),
  workItemId: z.string(),
  stage: factoryStageSchema,
  /** Binding role the agent run occupies (`triage` / `plan` / `work`). */
  role: z.string().optional(),
  /** Idempotency key of the dispatch this step is waiting on. */
  dispatchKey: z.string().optional(),
});
export type WorkPipelineSuspend = z.infer<typeof workPipelineSuspendSchema>;

/** Terminal shape of the pipeline. */
export const workPipelineOutputSchema = z.object({
  workItemId: z.string(),
  finalStage: factoryStageSchema,
  triageType: factoryTriageTypeSchema.nullable(),
  pullRequestUrl: z.string().nullable(),
  /** Every stage the run actually committed, in order. */
  stagesCommitted: z.array(factoryStageSchema),
});
export type WorkPipelineOutput = z.infer<typeof workPipelineOutputSchema>;

/** Workflow state — the running record the steps append to. */
export const workPipelineStateSchema = z.object({
  stagesCommitted: z.array(factoryStageSchema).default([]),
  triageType: factoryTriageTypeSchema.nullable().default(null),
  handoff: z.string().nullable().default(null),
  pullRequestUrl: z.string().nullable().default(null),
});
export type WorkPipelineState = z.infer<typeof workPipelineStateSchema>;

/** A stage move the workflow asks the governed transition path to commit. */
export interface StageTransitionRequest {
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
  stage: FactoryRuleStage;
  actor: FactoryRuleActor;
  cause: string;
  /** Stable per (run, step) so a workflow retry re-requests rather than double-commits. */
  idempotencyKey: string;
}

export interface StageTransitionAccepted {
  status: 'accepted';
  revision: number;
  stage: FactoryRuleStage;
}

export interface StageTransitionRejected {
  status: 'rejected';
  code: string;
  reason: string;
}

export type StageTransitionOutcome = StageTransitionAccepted | StageTransitionRejected;

/** An agent run the workflow asks to be started against the item's binding. */
export interface SkillDispatchRequest {
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
  startedBy: string;
  /** Binding role the run occupies. */
  role: string;
  /** Bundled Factory skill to invoke; omitted for a bare prompt dispatch. */
  skillName?: string;
  /** `$ARGUMENTS` for the skill, or the whole prompt when `skillName` is absent. */
  arguments: string;
  idempotencyKey: string;
  /** Cancel an in-flight run on this binding before dispatching. */
  cancelInFlight?: boolean;
}

/**
 * Side-effect seam. Every method must be idempotent under a repeated
 * `idempotencyKey`: the workflow engine can re-execute a step after a crash,
 * and a redelivered dispatch must not start a second agent run.
 */
export interface FactoryWorkPipelinePorts {
  /** Commit a stage move through the governed transition path. */
  transition(request: StageTransitionRequest): Promise<StageTransitionOutcome>;
  /**
   * Start an agent run and return once it has been accepted by the session.
   * The workflow then suspends; the run's terminal event resumes it.
   */
  dispatchSkill(request: SkillDispatchRequest): Promise<void>;
  /** Current revision + verdict, read after an agent run to reconcile state. */
  readItem(input: {
    orgId: string;
    workItemId: string;
  }): Promise<{ revision: number; stages: string[]; triageType: FactoryTriageType | null } | null>;
}
