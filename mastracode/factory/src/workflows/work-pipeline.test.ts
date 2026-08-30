import { describe, expect, it } from 'vitest';

import { resumeAgentStage, resumeIntakeGate, startWorkPipeline } from './resume.js';
import { workPipelineRunId } from './run-identity.js';
import { COORDINATES, createPipelineHarness, createRecordingPorts, START_INPUT } from './test-utils.js';

/** Drive an auto-run item to the point where triage is waiting on its agent. */
async function startAtTriage(ports = createRecordingPorts()) {
  const harness = createPipelineHarness(ports);
  const started = await startWorkPipeline(harness.pipeline, { ...START_INPUT, autoRun: true });
  return { harness, ports, started };
}

describe('factory work pipeline', () => {
  it('runs intake → triage → planning → execute for an actionable item', async () => {
    const { harness, ports, started } = await startAtTriage();
    expect(started.status).toBe('suspended');

    const afterTriage = await resumeAgentStage(harness.pipeline, COORDINATES, {
      outcome: 'completed',
      triageType: 'bug',
      handoff: 'Root cause: the retry loop never resets its backoff.',
    });
    expect(afterTriage).toMatchObject({ resumed: true, status: 'suspended' });

    const afterPlan = await resumeAgentStage(harness.pipeline, COORDINATES, {
      outcome: 'completed',
      handoff: 'Phase 1: reset the backoff. Phase 2: cover it with a test.',
    });
    expect(afterPlan).toMatchObject({ resumed: true, status: 'suspended' });

    const afterExecute = await resumeAgentStage(harness.pipeline, COORDINATES, {
      outcome: 'completed',
      pullRequestUrl: 'https://github.com/acme/app/pull/7',
    });
    expect(afterExecute).toMatchObject({ resumed: true, status: 'success' });
    expect(afterExecute.resumed && afterExecute.result).toEqual({
      workItemId: 'item_1',
      finalStage: 'execute',
      triageType: 'bug',
      pullRequestUrl: 'https://github.com/acme/app/pull/7',
      stagesCommitted: ['triage', 'planning', 'execute'],
    });

    expect(ports.transitions.map(transition => transition.stage)).toEqual(['triage', 'planning', 'execute']);
    expect(ports.dispatches.map(dispatch => ({ role: dispatch.role, skillName: dispatch.skillName }))).toEqual([
      { role: 'triage', skillName: 'factory-triage' },
      { role: 'plan', skillName: 'factory-plan' },
      { role: 'work', skillName: undefined },
    ]);
  });

  it('carries the plan handoff into the build prompt', async () => {
    const { harness, ports } = await startAtTriage();
    await resumeAgentStage(harness.pipeline, COORDINATES, { outcome: 'completed', triageType: 'feature request' });
    await resumeAgentStage(harness.pipeline, COORDINATES, { outcome: 'completed', handoff: 'Phase 1: add the flag.' });

    const build = ports.dispatches.at(-1);
    expect(build?.skillName).toBeUndefined();
    expect(build?.arguments).toContain('Phase 1: add the flag.');
    expect(build?.arguments).toContain('Open a pull request');
  });

  it('never advances the work item to done just because a pull request exists', async () => {
    const { harness, ports } = await startAtTriage();
    await resumeAgentStage(harness.pipeline, COORDINATES, { outcome: 'completed', triageType: 'bug' });
    await resumeAgentStage(harness.pipeline, COORDINATES, { outcome: 'completed' });
    await resumeAgentStage(harness.pipeline, COORDINATES, {
      outcome: 'completed',
      pullRequestUrl: 'https://github.com/acme/app/pull/9',
    });

    expect(ports.transitions.map(transition => transition.stage)).not.toContain('done');
  });

  it('waits at the intake gate when the project does not auto-run', async () => {
    const ports = createRecordingPorts();
    const harness = createPipelineHarness(ports);

    const started = await startWorkPipeline(harness.pipeline, START_INPUT);
    expect(started.status).toBe('suspended');
    // Nothing may be committed or dispatched before a person releases the card.
    expect(ports.transitions).toEqual([]);
    expect(ports.dispatches).toEqual([]);

    const released = await resumeIntakeGate(harness.pipeline, COORDINATES, {
      approved: true,
      approvedBy: 'user_7',
    });
    expect(released).toMatchObject({ resumed: true, status: 'suspended' });
    expect(ports.transitions.map(transition => transition.stage)).toEqual(['triage']);
  });

  it('cancels an item a human declines at intake, attributing the transition to them', async () => {
    const ports = createRecordingPorts();
    const harness = createPipelineHarness(ports);
    await startWorkPipeline(harness.pipeline, START_INPUT);

    const declined = await resumeIntakeGate(harness.pipeline, COORDINATES, {
      approved: false,
      approvedBy: 'user_7',
      reason: 'out of scope for this factory',
    });

    expect(declined).toMatchObject({ resumed: true, status: 'success' });
    expect(declined.resumed && declined.result).toMatchObject({
      finalStage: 'canceled',
      stagesCommitted: ['canceled'],
      triageType: null,
    });
    expect(ports.transitions).toHaveLength(1);
    expect(ports.transitions[0]).toMatchObject({
      stage: 'canceled',
      actor: { type: 'human', id: 'user_7' },
      cause: 'out of scope for this factory',
    });
    expect(ports.dispatches).toEqual([]);
  });

  it.each([
    ['duplicate', 'canceled'],
    ['invalid', 'canceled'],
    ['spam', 'canceled'],
    ['out-of-scope', 'canceled'],
    ['resolved', 'done'],
  ] as const)('closes a %s item as %s instead of planning it', async (triageType, expectedStage) => {
    const { harness, ports } = await startAtTriage();

    const closed = await resumeAgentStage(harness.pipeline, COORDINATES, { outcome: 'completed', triageType });

    expect(closed).toMatchObject({ resumed: true, status: 'success' });
    expect(closed.resumed && closed.result).toMatchObject({ finalStage: expectedStage, triageType });
    expect(ports.transitions.map(transition => transition.stage)).toEqual(['triage', expectedStage]);
    // The plan and build stages must never have been dispatched.
    expect(ports.dispatches).toHaveLength(1);
  });

  it('falls back to the committed verdict when the resume payload omits one', async () => {
    // The authoritative triageType is the one the governed transition wrote; a
    // resume router rebuilding the event from a webhook has no verdict to send.
    const ports = createRecordingPorts({ storedTriageType: 'docs' });
    const { harness } = await startAtTriage(ports);

    const afterTriage = await resumeAgentStage(harness.pipeline, COORDINATES, { outcome: 'completed' });

    expect(afterTriage).toMatchObject({ resumed: true, status: 'suspended' });
    expect(ports.transitions.map(transition => transition.stage)).toEqual(['triage', 'planning']);
  });

  it('fails the run when triage completes with no verdict anywhere', async () => {
    const { harness } = await startAtTriage(createRecordingPorts({ storedTriageType: null }));

    const result = await resumeAgentStage(harness.pipeline, COORDINATES, { outcome: 'completed' });

    expect(result).toMatchObject({ resumed: true, status: 'failed' });
    expect(result.resumed && result.error).toMatch(/without a verdict/);
  });

  it.each(['failed', 'aborted'] as const)('fails the run when an agent stage ends %s', async outcome => {
    const { harness, ports } = await startAtTriage();

    const result = await resumeAgentStage(harness.pipeline, COORDINATES, { outcome });

    expect(result).toMatchObject({ resumed: true, status: 'failed' });
    // The card must not have moved past the stage whose run died.
    expect(ports.transitions.map(transition => transition.stage)).toEqual(['triage']);
  });

  it('does not dispatch an agent when the stage transition is rejected', async () => {
    const ports = createRecordingPorts();
    ports.rejectStages.set('triage', { code: 'stale_revision', reason: 'item moved underneath the request' });
    const harness = createPipelineHarness(ports);

    const started = await startWorkPipeline(harness.pipeline, { ...START_INPUT, autoRun: true });

    expect(started.status).toBe('failed');
    expect(started.error).toMatch(/could not enter 'triage'/);
    expect(ports.dispatches).toEqual([]);
  });

  it('gives each stage a dispatch key that is stable within the run and distinct across stages', async () => {
    const { harness, ports } = await startAtTriage();
    await resumeAgentStage(harness.pipeline, COORDINATES, { outcome: 'completed', triageType: 'bug' });

    const runId = workPipelineRunId(COORDINATES);
    const keys = ports.dispatches.map(dispatch => dispatch.idempotencyKey);
    expect(keys).toEqual([`${runId}:triage-stage`, `${runId}:plan-stage`]);
    // A step retried after a crash re-derives the same key, so redelivery is a
    // no-op rather than a second agent run on the same binding.
    expect(new Set(keys).size).toBe(keys.length);
  });
});
