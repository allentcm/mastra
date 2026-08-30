/**
 * Fakes for the pipeline's side-effect ports, plus a Mastra instance backed by
 * the in-memory store so runs actually persist and resume the way they do in
 * production.
 */

import { Mastra } from '@mastra/core/mastra';
import { MockStore } from '@mastra/core/storage';

import type { FactoryTriageType } from '../rules/types.js';
import type {
  FactoryWorkPipelinePorts,
  SkillDispatchRequest,
  StageTransitionOutcome,
  StageTransitionRequest,
} from './types.js';
import { createFactoryWorkPipeline } from './work-pipeline.js';

export interface RecordingPorts extends FactoryWorkPipelinePorts {
  transitions: StageTransitionRequest[];
  dispatches: SkillDispatchRequest[];
  /** Stages the fake transition path should reject, keyed by stage name. */
  rejectStages: Map<string, { code: string; reason: string }>;
  /** Verdict `readItem` reports when a resume payload omits one. */
  storedTriageType: FactoryTriageType | null;
  dispatchError?: Error;
}

export function createRecordingPorts(
  overrides: Partial<Pick<RecordingPorts, 'storedTriageType'>> = {},
): RecordingPorts {
  let revision = 1;
  const ports: RecordingPorts = {
    transitions: [],
    dispatches: [],
    rejectStages: new Map(),
    storedTriageType: overrides.storedTriageType ?? null,

    async transition(request): Promise<StageTransitionOutcome> {
      ports.transitions.push(request);
      const rejection = ports.rejectStages.get(request.stage);
      if (rejection) return { status: 'rejected', ...rejection };
      revision += 1;
      return { status: 'accepted', revision, stage: request.stage };
    },

    async dispatchSkill(request) {
      ports.dispatches.push(request);
      if (ports.dispatchError) throw ports.dispatchError;
    },

    async readItem() {
      return { revision, stages: [], triageType: ports.storedTriageType };
    },
  };
  return ports;
}

/**
 * Register the pipeline on a Mastra instance with real workflow storage —
 * `createRun({ runId })` reads the persisted snapshot, so a fake store would
 * test a resume path that cannot happen.
 */
export function createPipelineHarness(ports: FactoryWorkPipelinePorts) {
  const { pipeline, workTrack, buildTrack } = createFactoryWorkPipeline({ ports });
  const storage = new MockStore();
  const mastra = new Mastra({
    logger: false,
    storage,
    workflows: { [pipeline.id]: pipeline, [workTrack.id]: workTrack, [buildTrack.id]: buildTrack },
  });
  return { pipeline, workTrack, buildTrack, mastra, storage };
}

export const COORDINATES = { orgId: 'org_1', factoryProjectId: 'proj_1', workItemId: 'item_1' };

export const START_INPUT = { ...COORDINATES, startedBy: 'user_1' };
