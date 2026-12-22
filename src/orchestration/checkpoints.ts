import { z } from 'zod';
import { jsonObjectSchema } from '../domain/models.js';

export const omegaCheckpointSchema = z
  .object({
    id: z.string().min(1),
    phase: z.enum(['after_superstep', 'waiting', 'failed', 'finished']),
    superstep: z.int().min(-1),
    createdAt: z.iso.datetime(),
    completedNodeIds: z.array(z.string()),
    scheduledNodeIds: z.array(z.string()),
    matchedEdgeIds: z.array(z.string()),
    nextNodeIds: z.array(z.string()),
    state: jsonObjectSchema,
    graphFingerprint: z.string(),
  })
  .loose();
