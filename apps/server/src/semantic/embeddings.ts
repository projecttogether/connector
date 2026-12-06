import { z } from "zod";
import type { SemanticConfig } from "../config";
import { SemanticError } from "./errors";
import { requestJson } from "./http";

/** Texts per request: Text Embeddings Inference takes 32 by default. */
const BATCH = 16;

const answerSchema = z.object({
  data: z.array(z.object({ index: z.number().int().min(0), embedding: z.array(z.number()).min(1) })),
});

/**
 * The vectors of `texts`, in their order, from the embedding service's
 * OpenAI-compatible API (`POST <EMBEDDINGS_URL>/embeddings`).
 */
export async function embed(
  semantic: SemanticConfig,
  texts: string[],
  signal: AbortSignal,
  timeoutMs = 60_000,
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += BATCH) {
    const input = texts.slice(start, start + BATCH);
    const answer = answerSchema.safeParse(
      await requestJson(
        "The embedding service",
        `${semantic.embeddingsUrl}/embeddings`,
        {
          method: "POST",
          body: { model: semantic.model, input },
          headers: semantic.embeddingsApiKey ? { authorization: `Bearer ${semantic.embeddingsApiKey}` } : {},
        },
        signal,
        timeoutMs,
      ),
    );
    if (!answer.success) {
      throw new SemanticError("The embedding service sent an answer Connector does not understand");
    }
    const ordered = [...answer.data.data].sort((a, b) => a.index - b.index);
    const size = ordered[0]?.embedding.length;
    if (ordered.length !== input.length || ordered.some((entry) => entry.embedding.length !== size)) {
      throw new SemanticError("The embedding service sent the wrong number of vectors");
    }
    vectors.push(...ordered.map((entry) => entry.embedding));
  }
  return vectors;
}
