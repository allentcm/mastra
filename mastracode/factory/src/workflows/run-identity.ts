/**
 * Deterministic workflow-run identity for the Factory Work pipeline.
 *
 * A work item's pipeline run must be addressable from a process that never
 * started it: the GitHub webhook that reports "the agent opened a PR" and the
 * HTTP handler where a human releases an intake card both need to resume the
 * same run, and neither has a run id in hand.
 *
 * Deriving the run id from the item's own coordinates avoids a lookup table.
 * `createRun({ runId })` rehydrates the persisted snapshot, so any replica can
 * resume by recomputing the id — the same reason the OAuth state signer has to
 * be replica-stable rather than per-process.
 *
 * The id is a UUIDv5-shaped hash rather than a readable join of the
 * coordinates: run ids surface in traces and URLs, and a work-item id embedded
 * in one would leak tenant identifiers into places that are not tenant-scoped.
 */

import { createHash } from 'node:crypto';

/** Namespace salt — changing it re-keys every pipeline run, so it is frozen. */
const RUN_ID_NAMESPACE = 'mastra.factory.workflow.work-pipeline.v1';

export interface WorkItemCoordinates {
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
}

function assertCoordinates(coordinates: WorkItemCoordinates): void {
  for (const [field, value] of Object.entries(coordinates)) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`workPipelineRunId: '${field}' is required to derive a stable run id.`);
    }
  }
}

/**
 * Stable run id for a work item's pipeline run.
 *
 * Formatted as a v5-shaped UUID so it round-trips through storage columns and
 * client SDKs that validate run ids as UUIDs.
 */
export function workPipelineRunId(coordinates: WorkItemCoordinates): string {
  assertCoordinates(coordinates);
  // Length-prefix each field so ('ab','c') and ('a','bc') cannot collide.
  const material = [RUN_ID_NAMESPACE, coordinates.orgId, coordinates.factoryProjectId, coordinates.workItemId]
    .map(part => `${part.length}:${part}`)
    .join('|');
  const digest = createHash('sha256').update(material).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  // Stamp version 5 and the RFC 4122 variant so the value is a well-formed UUID.
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Resource id the run is filed under, so every pipeline run for an org's
 * project can be listed without scanning. Unlike the run id this is not a
 * lookup key an untrusted caller supplies, so it stays readable.
 */
export function workPipelineResourceId(coordinates: Omit<WorkItemCoordinates, 'workItemId'>): string {
  return `factory:${coordinates.orgId}:${coordinates.factoryProjectId}`;
}
