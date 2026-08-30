/**
 * Production wiring for {@link FactoryWorkPipelinePorts}.
 *
 * The adapter is deliberately thin. It owns exactly one piece of judgment the
 * workflow must not make for itself — reading the item's current revision so
 * the governed transition keeps its optimistic-concurrency check — and
 * otherwise forwards to the engines that already exist.
 *
 * `dispatchSkill` is injected rather than built here. Starting an agent run
 * means resolving a binding, priming the owner's model credentials, switching
 * the session's thread and delivering a signal with replay protection — all of
 * which lives in `rules/dispatcher.ts` today. Re-implementing it against a
 * second code path is how the two engines would drift, so the pipeline borrows
 * the dispatcher's instead.
 */

import type { FactoryTransitionService } from '../rules/transition-service.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import type { FactoryWorkPipelinePorts, SkillDispatchRequest, StageTransitionOutcome } from './types.js';

export interface CreateFactoryWorkPipelinePortsOptions {
  transitionService: Pick<FactoryTransitionService, 'transition'>;
  workItems: Pick<WorkItemsStorage, 'get'>;
  /**
   * Start the agent run for a stage and resolve once the session has accepted
   * it. Must be idempotent under a repeated `idempotencyKey` — the workflow
   * engine re-executes a step whose process died before it suspended, and a
   * redelivered dispatch must not open a second run on the same binding.
   *
   * Must NOT wait for the run to finish: the pipeline suspends for that, and a
   * dispatcher-style inline await would tie the stage to this process again.
   */
  dispatchSkill(request: SkillDispatchRequest): Promise<void>;
}

export function createFactoryWorkPipelinePorts(
  options: CreateFactoryWorkPipelinePortsOptions,
): FactoryWorkPipelinePorts {
  return {
    async transition(request): Promise<StageTransitionOutcome> {
      const item = await options.workItems.get({ orgId: request.orgId, id: request.workItemId });
      if (!item) {
        return { status: 'rejected', code: 'unknown_item', reason: `Work item ${request.workItemId} not found.` };
      }
      const result = await options.transitionService.transition({
        orgId: request.orgId,
        factoryProjectId: request.factoryProjectId,
        workItemId: request.workItemId,
        board: 'work',
        stage: request.stage,
        expectedRevision: item.revision,
        actor: request.actor,
        ingress: { type: 'rule', identity: request.idempotencyKey },
        cause: request.cause,
      });
      if (result.status === 'accepted') {
        return { status: 'accepted', revision: result.revision, stage: result.stage };
      }
      return { status: 'rejected', code: result.code, reason: result.reason };
    },

    async dispatchSkill(request) {
      await options.dispatchSkill(request);
    },

    async readItem({ orgId, workItemId }) {
      const item = await options.workItems.get({ orgId, id: workItemId });
      if (!item) return null;
      return { revision: item.revision, stages: item.stages, triageType: item.triageType };
    },
  };
}
