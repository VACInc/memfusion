import assert from "node:assert/strict";
import test from "node:test";
import { createFusionHandle } from "../src/fusion.js";
import { rerankHits, type FetchLike } from "../src/rerank.js";
import { fakeBackend, hit } from "./helpers.js";

test("rerankHits sends POST JSON, honors bearer auth, boundary scores, doc limits, and clears timers", async () => {
  let sentMethod: string | undefined;
  let sentHeaders: Record<string, string> | undefined;
  let sentBody: { query: string; documents: string[]; model: string } | undefined;
  const fetchImpl: FetchLike = async (_url, init) => {
    sentMethod = init?.method;
    sentHeaders = init?.headers;
    sentBody = JSON.parse(init?.body ?? "{}");
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          results: [
            { index: 1, relevance_score: 0.75 },
            { index: 0, relevance_score: 0.41 },
            { index: 1, relevance_score: 0.99 },
            { index: 2, relevance_score: 1.0 },
            { index: -1, relevance_score: 1.0 },
            { index: 0.5, relevance_score: 1.0 },
            { index: "0", relevance_score: 1.0 },
            { index: 0, relevance_score: "0.9" },
            null,
          ],
        };
      },
    };
  };
  const hits = [
    hit("a", "1", "first ".repeat(20)),
    hit("b", "2", "second"),
    hit("c", "3", "third"),
  ];
  const out = await rerankHits(
    "query",
    hits,
    {
      endpoint: "http://127.0.0.1:8012/v1/rerank",
      model: "gte",
      apiKey: "tok",
      minScore: 0.75,
      maxDocs: 2,
      maxDocChars: 10,
      timeoutMs: 60_000,
    },
    fetchImpl,
  );
  assert.equal(sentMethod, "POST");
  assert.deepEqual(sentHeaders, { "Content-Type": "application/json", Authorization: "Bearer tok" });
  assert.equal(sentBody?.documents.length, 2);
  assert.equal(sentBody?.documents[0]?.length, 10);
  assert.equal(out.warning, undefined);
  assert.equal(out.hits.length, 1);
  assert.equal(out.hits[0]?.reference.id, "2");
  assert.equal(out.hits[0]?.score, 0.75);
});

test("rerankHits omits Authorization without apiKey, handles non-positive limits, ties, NaN minScore, and empty input", async () => {
  let calls = 0;
  let lastHeaders: Record<string, string> | undefined;
  const fetchImpl: FetchLike = async (_url, init) => {
    calls += 1;
    lastHeaders = init?.headers;
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          results: [
            { index: 1, relevance_score: 0.8 },
            { index: 0, relevance_score: 0.8 },
          ],
        };
      },
    };
  };
  const empty = await rerankHits("q", [], { endpoint: "http://127.0.0.1/r", model: "m" }, fetchImpl);
  assert.deepEqual(empty, { hits: [] });
  assert.equal(calls, 0);

  const tied = await rerankHits(
    "q",
    [hit("a", "1", "first"), hit("b", "2", "second")],
    {
      endpoint: "http://127.0.0.1/r",
      model: "m",
      maxDocs: 0,
      maxDocChars: -5,
      timeoutMs: 0,
      minScore: Number.NaN,
    },
    fetchImpl,
  );
  assert.equal(calls, 1);
  assert.deepEqual(lastHeaders, { "Content-Type": "application/json" });
  assert.deepEqual(
    tied.hits.map((h) => h.reference.id),
    ["1", "2"],
  );
});

test("rerankHits fails open preserving all hits on HTTP errors, invalid payloads, empty scores, and exceptions", async () => {
  const hits = [hit("a", "1", "one"), hit("b", "2", "two")];
  const cfg = { endpoint: "http://127.0.0.1/r", model: "m", timeoutMs: 25 };

  const httpErr = await rerankHits("q", hits, cfg, async () => ({
    ok: false,
    status: 503,
    async json() {
      return {};
    },
  }));
  assert.deepEqual(httpErr.hits.map((h) => h.reference.id), ["1", "2"]);
  assert.match(httpErr.warning ?? "", /HTTP 503/);

  const badJson = await rerankHits("q", hits, cfg, async () => ({
    ok: true,
    status: 200,
    async json() {
      return null;
    },
  }));
  assert.deepEqual(badJson.hits.map((h) => h.reference.id), ["1", "2"]);
  assert.match(badJson.warning ?? "", /invalid response/);

  const noScores = await rerankHits("q", hits, cfg, async () => ({
    ok: true,
    status: 200,
    async json() {
      return { results: [{ index: 0, relevance_score: Number.NaN }] };
    },
  }));
  assert.deepEqual(noScores.hits.map((h) => h.reference.id), ["1", "2"]);
  assert.match(noScores.warning ?? "", /no valid scores/);

  const netErr = await rerankHits("q", hits, cfg, async () => {
    throw new Error("ECONNREFUSED");
  });
  assert.deepEqual(netErr.hits.map((h) => h.reference.id), ["1", "2"]);
  assert.match(netErr.warning ?? "", /ECONNREFUSED/);

  const timeoutErr = await rerankHits(
    "q",
    hits,
    { endpoint: "http://127.0.0.1/r", model: "m", timeoutMs: 15 },
    async (_url, init) =>
      await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
  );
  assert.deepEqual(timeoutErr.hits.map((h) => h.reference.id), ["1", "2"]);
  assert.match(timeoutErr.warning ?? "", /timed out/);
});

test("fusion search skips rerank on empty results, reranks before maxResults, and keeps warnings", async () => {
  let rerankCalls = 0;
  const emptyBackend = fakeBackend("a", []);
  const emptyFused = createFusionHandle({
    ownerId: "memfusion",
    backends: [{ backendId: "a", providerId: "a", handle: emptyBackend }],
    config: { rerank: { endpoint: "http://127.0.0.1/r", model: "qwen" } },
    fetchImpl: async () => {
      rerankCalls += 1;
      return { ok: true, status: 200, async json() { return { results: [] }; } };
    },
  });
  const emptyPage = await emptyFused.search({ query: "nothing" });
  assert.equal(emptyPage.hits.length, 0);
  assert.equal(rerankCalls, 0);

  const a = fakeBackend("a", [hit("a", "1", "weak"), hit("a", "2", "strong")]);
  const b = fakeBackend("b", [hit("b", "3", "also weak")]);
  const fused = createFusionHandle({
    ownerId: "memfusion",
    backends: [
      { backendId: "a", providerId: "a", handle: a },
      { backendId: "b", providerId: "b", handle: b },
    ],
    config: {
      rerank: { endpoint: "http://127.0.0.1/r", model: "qwen", minScore: 0.7 },
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          results: [
            { index: 0, relevance_score: 0.2 },
            { index: 1, relevance_score: 0.1 },
            { index: 2, relevance_score: 0.95 },
          ],
        };
      },
    }),
  });
  const page = await fused.search({ query: "strong", maxResults: 1 });
  assert.equal(page.hits.length, 1);
  assert.equal(page.hits[0]?.excerpt, "strong");
  assert.equal(page.hits[0]?.score, 0.95);
  assert.equal(page.warning, undefined);

  const failing = createFusionHandle({
    ownerId: "memfusion",
    backends: [{ backendId: "a", providerId: "a", handle: a }],
    config: { rerank: { endpoint: "http://127.0.0.1/r", model: "qwen" } },
    fetchImpl: async () => ({ ok: false, status: 500, async json() { return {}; } }),
  });
  const fallback = await failing.search({ query: "strong" });
  assert.equal(fallback.hits.length, 2);
  assert.match(fallback.warning ?? "", /HTTP 500/);
});
