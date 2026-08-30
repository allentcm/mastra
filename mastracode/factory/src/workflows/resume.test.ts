import { describe, expect, it } from 'vitest';

import { resumeAgentStage, resumeIntakeGate, startWorkPipeline } from './resume.js';
import { workPipelineRunId } from './run-identity.js';
import { COORDINATES, createPipelineHarness, createRecordingPorts, START_INPUT } from './test-utils.js';

describe('pipeline run lifecycle', () => {
  it('files the run under the item-derived id so another process can resume it', async () => {
    const ports = createRecordingPorts();
    const harness = createPipelineHarness(ports);

    const started = await startWorkPipeline(harness.pipeline, { ...START_INPUT, autoRun: true });

    expect(started.runId).toBe(workPipelineRunId(COORDINATES));
    // A caller holding only the work item — a webhook worker, say — resumes by
    // recomputing the id, with no reference to the process that started it.
    const resumed = await resumeAgentStage(harness.pipeline, COORDINATES, {
      outcome: 'completed',
      triageType: 'bug',
    });
    expect(resumed.runId).toBe(started.runId);
    expect(resumed.resumed).toBe(true);
  });

  it('re-attaches instead of starting a competing run for the same item', async () => {
    const ports = createRecordingPorts();
    const harness = createPipelineHarness(ports);

    const first = await startWorkPipeline(harness.pipeline, { ...START_INPUT, autoRun: true });
    const second = await startWorkPipeline(harness.pipeline, { ...START_INPUT, autoRun: true });

    expect(second.runId).toBe(first.runId);
    expect(second.status).toBe('suspended');
    // The second call must not have re-entered triage or opened a second run.
    expect(ports.transitions).toHaveLength(1);
    expect(ports.dispatches).toHaveLength(1);
  });

  it('reports no-run for an event about an item with no pipeline', async () => {
    const harness = createPipelineHarness(createRecordingPorts());

    const result = await resumeAgentStage(harness.pipeline, COORDINATES, { outcome: 'completed' });

    expect(result).toEqual({ resumed: false, runId: workPipelineRunId(COORDINATES), reason: 'no-run' });
  });

  it('reports not-suspended for a redelivered event on a finished run', async () => {
    const harness = createPipelineHarness(createRecordingPorts());
    await startWorkPipeline(harness.pipeline, START_INPUT);
    await resumeIntakeGate(harness.pipeline, COORDINATES, { approved: false });

    const redelivered = await resumeIntakeGate(harness.pipeline, COORDINATES, { approved: false });

    expect(redelivered).toMatchObject({ resumed: false, reason: 'not-suspended' });
  });

  it('rejects a resume payload that does not match the waiting step', async () => {
    const harness = createPipelineHarness(createRecordingPorts());
    await startWorkPipeline(harness.pipeline, START_INPUT);

    // `outcome` is not an intake decision; the schema must catch it before the
    // engine resumes the gate with a payload it cannot read.
    await expect(
      resumeAgentStage(harness.pipeline, COORDINATES, { outcome: 'nonsense' as 'completed' }),
    ).rejects.toThrow();
  });

  it('isolates runs across orgs holding the same work item id', async () => {
    const ports = createRecordingPorts();
    const harness = createPipelineHarness(ports);
    const otherOrg = { ...COORDINATES, orgId: 'org_2' };

    await startWorkPipeline(harness.pipeline, { ...START_INPUT, autoRun: true });
    const foreign = await resumeAgentStage(harness.pipeline, otherOrg, { outcome: 'completed', triageType: 'bug' });

    expect(foreign).toMatchObject({ resumed: false, reason: 'no-run' });
    expect(ports.transitions.map(transition => transition.stage)).toEqual(['triage']);
  });
});
