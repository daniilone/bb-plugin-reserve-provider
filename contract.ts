import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const label = z.string().trim().min(1).max(256);

export const selectionSchema = z.object({
  providerId: label,
  model: label,
  reasoningLevel: z.string().max(256),
  serviceTier: label.optional(),
});

export const chainSchema = z.array(selectionSchema);
export type Selection = z.infer<typeof selectionSchema>;

export const noticeSchema = z.object({
  id: z.number(),
  failedProvider: z.string(),
  failedModel: z.string(),
  reason: z.string(),
  next: selectionSchema.nullable(),
  continuationId: z.string().nullable(),
  launchError: z.string().nullable(),
});

const threadInput = z.object({ threadId: label });
export const threadTag = (threadId: string) => `reserve-provider:${threadId}`;

export const contract = defineRpcContract({
  get: {
    input: threadInput,
    output: z.object({ reserves: chainSchema, notices: z.array(noticeSchema) }),
    tags: ({ threadId }) => [threadTag(threadId)],
  },
  save: {
    input: threadInput.extend({ reserves: chainSchema }),
    output: chainSchema,
  },
});
