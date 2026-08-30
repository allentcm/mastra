import { describe, expect, it } from 'vitest';

import { workPipelineResourceId, workPipelineRunId } from './run-identity.js';

const coordinates = { orgId: 'org_1', factoryProjectId: 'proj_1', workItemId: 'item_1' };

describe('workPipelineRunId', () => {
  it('is stable for the same work item', () => {
    expect(workPipelineRunId(coordinates)).toBe(workPipelineRunId({ ...coordinates }));
  });

  it('is a well-formed v5 UUID so it round-trips through run-id columns', () => {
    expect(workPipelineRunId(coordinates)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('differs per work item, project, and org', () => {
    const ids = new Set([
      workPipelineRunId(coordinates),
      workPipelineRunId({ ...coordinates, workItemId: 'item_2' }),
      workPipelineRunId({ ...coordinates, factoryProjectId: 'proj_2' }),
      workPipelineRunId({ ...coordinates, orgId: 'org_2' }),
    ]);
    expect(ids.size).toBe(4);
  });

  it('cannot collide across a field boundary', () => {
    // Without length-prefixing, ('ab','c') and ('a','bc') hash the same bytes —
    // which would let one org resume another org's pipeline run.
    expect(workPipelineRunId({ orgId: 'ab', factoryProjectId: 'c', workItemId: 'x' })).not.toBe(
      workPipelineRunId({ orgId: 'a', factoryProjectId: 'bc', workItemId: 'x' }),
    );
  });

  it('does not leak the work item id into the run id', () => {
    expect(workPipelineRunId(coordinates)).not.toContain('item_1');
  });

  it('rejects incomplete coordinates rather than hashing an empty field', () => {
    expect(() => workPipelineRunId({ ...coordinates, workItemId: '' })).toThrow(/workItemId/);
  });
});

describe('workPipelineResourceId', () => {
  it('scopes runs to the org and project', () => {
    expect(workPipelineResourceId({ orgId: 'org_1', factoryProjectId: 'proj_1' })).toBe('factory:org_1:proj_1');
  });
});
