import type { MemorySearchHit, RerankConfig } from "./types.js";

export const DEFAULT_RERANK_TIMEOUT_MS = 5_000;
export const DEFAULT_RERANK_MAX_DOCS = 20;
export const DEFAULT_RERANK_MAX_DOC_CHARS = 1_500;

export type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type RerankOutcome = {
  hits: MemorySearchHit[];
  warning?: string;
};

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Post-fusion cross-encoder reranking against a /rerank endpoint (vLLM, TEI,
 * Infinity, llama.cpp, Jina, Cohere, Voyage). Fails open with a warning so
 * search always returns the rank-fused results if reranking is unavailable.
 */
export async function rerankHits(
  query: string,
  hits: readonly MemorySearchHit[],
  config: RerankConfig,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<RerankOutcome> {
  if (hits.length === 0) return { hits: [] };
  const maxDocs = positiveInt(config.maxDocs, DEFAULT_RERANK_MAX_DOCS);
  const maxDocChars = positiveInt(config.maxDocChars, DEFAULT_RERANK_MAX_DOC_CHARS);
  const timeoutMs = positiveInt(config.timeoutMs, DEFAULT_RERANK_TIMEOUT_MS);
  const pool = hits.slice(0, maxDocs);
  const documents = pool.map((hit) => hit.excerpt.slice(0, maxDocChars));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`rerank timed out after ${timeoutMs} ms`)), timeoutMs);
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    const response = await fetchImpl(config.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, documents, model: config.model }),
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        hits: [...hits],
        warning: `rerank failed (HTTP ${response.status}); returning rank-fused order`,
      };
    }
    const payload = (await response.json()) as { results?: unknown };
    if (!Array.isArray(payload?.results)) {
      return {
        hits: [...hits],
        warning: "rerank failed (invalid response); returning rank-fused order",
      };
    }
    const scored: Array<{ hit: MemorySearchHit; score: number; order: number }> = [];
    const seen = new Set<number>();
    for (const item of payload.results) {
      const rec = item as { index?: unknown; relevance_score?: unknown };
      const index = rec?.index;
      const score = rec?.relevance_score;
      if (
        typeof index !== "number" ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= pool.length ||
        seen.has(index) ||
        typeof score !== "number" ||
        !Number.isFinite(score)
      ) {
        continue;
      }
      seen.add(index);
      scored.push({ hit: { ...pool[index]!, score }, score, order: index });
    }
    if (scored.length === 0) {
      return {
        hits: [...hits],
        warning: "rerank failed (no valid scores); returning rank-fused order",
      };
    }
    scored.sort((a, b) => b.score - a.score || a.order - b.order);
    const minScore =
      typeof config.minScore === "number" && Number.isFinite(config.minScore) ? config.minScore : undefined;
    const filtered = minScore === undefined ? scored : scored.filter((item) => item.score >= minScore);
    return { hits: filtered.map((item) => item.hit) };
  } catch (error) {
    return {
      hits: [...hits],
      warning: `rerank failed (${describe(error)}); returning rank-fused order`,
    };
  } finally {
    clearTimeout(timer);
  }
}
