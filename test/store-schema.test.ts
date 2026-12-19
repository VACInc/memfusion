import assert from "node:assert/strict";
import test from "node:test";
import { createFusionHandle } from "../src/fusion.js";
import {
  buildStoreToolSpec,
  detectConfiguredStoreFields,
  fuseStoreFields,
  validateStoreRequest,
} from "../src/store-schema.js";
import { createMemoryTools } from "../src/tools.js";
import { fakeBackend, hit } from "./helpers.js";

test("fuseStoreFields elevates required flags, preserves descriptions, and merges enum values deterministically", () => {
  const fused = fuseStoreFields([
    {
      backendId: "lancedb",
      fields: [
        { field: "kind", required: false, description: "Category", values: ["fact", "other"] },
        { field: "tags", required: false },
      ],
    },
    {
      backendId: "knowledge",
      fields: [
        { field: "excerpt", required: true, description: "Verbatim quote." },
        { field: "kind", required: true, description: "Claim kind.", values: ["fact", "decision"] },
        { field: "subject", required: false, description: "Page title." },
      ],
    },
  ]);
  assert.deepEqual(fused, [
    { field: "tags", required: false },
    { field: "excerpt", required: true, description: "Verbatim quote." },
    { field: "kind", required: true, description: "Category", values: ["fact", "decision"] },
    { field: "subject", required: false, description: "Page title." },
  ]);

  const missingPrevDesc = fuseStoreFields([
    { backendId: "a", fields: [{ field: "kind", required: false }] },
    { backendId: "b", fields: [{ field: "kind", required: false, description: "From B", values: ["fact"] }] },
  ]);
  assert.deepEqual(missingPrevDesc, [{ field: "kind", required: false, description: "From B", values: ["fact"] }]);

  const missingIncomingValues = fuseStoreFields([
    { backendId: "a", fields: [{ field: "kind", required: false, values: ["fact"] }] },
    { backendId: "b", fields: [{ field: "kind", required: false }] },
  ]);
  assert.deepEqual(missingIncomingValues[0]?.values, ["fact"]);
  assert.equal(missingIncomingValues[0]?.required, false);

  const bothRequired = fuseStoreFields([
    { backendId: "a", fields: [{ field: "kind", required: true, values: ["fact", "decision"] }] },
    { backendId: "b", fields: [{ field: "kind", required: true, values: ["decision", "event"] }] },
  ]);
  assert.deepEqual(bothRequired[0]?.values, ["decision"]);

  const disjointRequired = fuseStoreFields([
    { backendId: "a", fields: [{ field: "kind", required: true, values: ["fact"] }] },
    { backendId: "b", fields: [{ field: "kind", required: true, values: ["event"] }] },
  ]);
  assert.deepEqual(disjointRequired[0]?.values, ["fact"]);

  const bothOptional = fuseStoreFields([
    { backendId: "a", fields: [{ field: "kind", required: false, values: ["fact"] }] },
    { backendId: "b", fields: [{ field: "kind", required: false, values: ["event"] }] },
  ]);
  assert.deepEqual(bothOptional[0]?.values, ["fact", "event"]);

  const keepRequired = fuseStoreFields([
    { backendId: "a", fields: [{ field: "kind", required: true, values: ["fact"] }] },
    { backendId: "b", fields: [{ field: "kind", required: false, values: ["event"] }] },
  ]);
  assert.deepEqual(keepRequired[0]?.values, ["fact"]);
});

test("detectConfiguredStoreFields returns exact field metadata and honors store allowlists", () => {
  const cfg = {
    plugins: {
      entries: {
        knowledge: { enabled: true, config: { writesEnabled: true } },
        "memory-lancedb-pro": { enabled: true },
      },
    },
  };
  const both = detectConfiguredStoreFields(cfg, "auto");
  assert.deepEqual(both, [
    {
      field: "excerpt",
      required: true,
      description: "Verbatim quote from the user's message or source supporting this memory.",
    },
    {
      field: "kind",
      required: true,
      description: "Knowledge claim kind.",
      values: ["fact", "preference", "decision", "commitment", "event", "belief"],
    },
    {
      field: "subject",
      required: false,
      description: "Existing page title, alias, or ID this memory belongs to.",
    },
    {
      field: "attribution",
      required: false,
      description: "Who stated or observed this memory.",
    },
  ]);

  const onlyPro = detectConfiguredStoreFields(cfg, ["memory-lancedb-pro"]);
  assert.deepEqual(onlyPro, [
    {
      field: "kind",
      required: false,
      description: "Memory category (fact, preference, decision, commitment, event, belief, entity, other).",
      values: ["fact", "preference", "decision", "commitment", "event", "belief", "entity", "other"],
    },
  ]);

  const proWithWritesOffFlag = detectConfiguredStoreFields(
    { plugins: { entries: { "memory-lancedb-pro": { enabled: true, config: { writesEnabled: false } } } } },
    "auto",
  );
  assert.equal(proWithWritesOffFlag.length, 1);

  assert.deepEqual(
    detectConfiguredStoreFields(
      { plugins: { entries: { knowledge: { enabled: true, config: { writesEnabled: false } } } } },
      "auto",
    ),
    [],
  );
  assert.deepEqual(
    detectConfiguredStoreFields(
      { plugins: { entries: { knowledge: { enabled: false }, "memory-lancedb-pro": { memoryBackend: false } } } },
      "auto",
    ),
    [],
  );
  assert.deepEqual(detectConfiguredStoreFields({ plugins: { entries: { knowledge: "bad" } } }, "auto"), []);
  assert.deepEqual(detectConfiguredStoreFields({ plugins: { entries: "bad" } }, "auto"), []);
  assert.deepEqual(detectConfiguredStoreFields(null, "auto"), []);
});

test("buildStoreToolSpec sets exact default descriptions, property types, enums and required list", () => {
  const plain = buildStoreToolSpec([]);
  assert.deepEqual(plain.parameters.required, ["text"]);
  assert.ok(!plain.description.includes("Connected stores require:"));

  const defaults = buildStoreToolSpec([
    { field: "title", required: false },
    { field: "tags", required: false },
    { field: "excerpt", required: false },
    { field: "kind", required: false },
    { field: "subject", required: false },
    { field: "attribution", required: false },
  ]);
  const defProps = defaults.parameters.properties as Record<string, Record<string, unknown>>;
  assert.deepEqual(defaults.parameters.required, ["text"]);
  assert.deepEqual(defProps.title, { type: "string", description: "Optional short heading." });
  assert.deepEqual(defProps.tags, { type: "array", items: { type: "string" }, description: "Optional tags." });
  assert.deepEqual(defProps.excerpt, { type: "string", description: "Verbatim source quote supporting this memory." });
  assert.deepEqual(defProps.kind, { type: "string", description: "Memory kind or category." });
  assert.deepEqual(defProps.subject, { type: "string", description: "Optional subject page title, alias, or ID." });
  assert.deepEqual(defProps.attribution, { type: "string", description: "Who stated or observed this memory." });

  const dynamic = buildStoreToolSpec([
    { field: "excerpt", required: true, description: "Verbatim quote." },
    { field: "kind", required: true, values: ["fact", "preference"] },
    { field: "tags", required: true, description: "At least one tag." },
  ]);
  assert.deepEqual(dynamic.parameters.required, ["text", "excerpt", "kind", "tags"]);
  const props = dynamic.parameters.properties as Record<string, Record<string, unknown>>;
  assert.deepEqual(props.kind, {
    type: "string",
    description: "Memory kind or category.",
    enum: ["fact", "preference"],
  });
  assert.deepEqual(props.tags, { type: "array", items: { type: "string" }, description: "At least one tag." });
  assert.match(dynamic.description, /Connected stores require: excerpt: Verbatim quote\.; kind \(fact\|preference\):/);
});

test("validateStoreRequest rejects whitespace-only values, empty tag lists, and invalid enums", () => {
  const fields = [
    { field: "excerpt" as const, required: true },
    { field: "kind" as const, required: true, values: ["fact", "decision"] },
    { field: "tags" as const, required: true },
  ];
  assert.deepEqual(validateStoreRequest({ text: "ok" }, []), []);
  assert.deepEqual(validateStoreRequest({ text: "ok", excerpt: "   ", tags: ["  ", ""] }, fields), [
    'missing required field "excerpt"',
    'missing required field "kind"',
    'missing required field "tags"',
  ]);
  assert.deepEqual(
    validateStoreRequest({ text: "ok", excerpt: "quoted", kind: "bogus", tags: ["a"] }, fields),
    ['invalid "kind" "bogus" (expected one of: fact, decision)'],
  );
  assert.deepEqual(
    validateStoreRequest({ text: "ok", excerpt: "quoted", kind: "fact", tags: ["a"] }, fields),
    [],
  );
});

test("fused handle and memory_store reject missing required storeFields up front and forward provenance", async () => {
  const received: unknown[] = [];
  const kv = fakeBackend("knowledge", [hit("knowledge", "k1", "hit")], {
    capabilities: {
      store: true,
      storeFields: [
        { field: "excerpt", required: true, description: "Verbatim quote." },
        { field: "kind", required: true, values: ["fact", "decision"] },
        { field: "subject", required: false },
        { field: "attribution", required: false },
      ],
    },
  });
  kv.store = async (request) => {
    received.push(request);
    return { status: "stored", reference: { providerId: "knowledge", id: "k-new" } };
  };
  const openFused = () =>
    createFusionHandle({
      ownerId: "memfusion",
      backends: [{ backendId: "knowledge", providerId: "knowledge", handle: kv }],
    });
  const fused = openFused();
  assert.equal(fused.capabilities.storeFields?.length, 4);
  const directBad = await fused.store!({ text: "No excerpt" });
  assert.deepEqual(directBad, {
    status: "rejected",
    reason: 'missing required field "excerpt"; missing required field "kind"',
  });
  assert.equal(received.length, 0);

  const plainBackend = fakeBackend("plain", [], { capabilities: { store: true } });
  plainBackend.store = async () => ({ status: "stored", reference: { providerId: "plain", id: "p1" } });
  const plainFused = createFusionHandle({
    ownerId: "memfusion",
    backends: [{ backendId: "plain", providerId: "plain", handle: plainBackend }],
  });
  assert.equal("storeFields" in plainFused.capabilities, false);

  const tools = createMemoryTools(
    {
      agentId: "tars",
      sessionKey: "agent:tars:main",
      config: { plugins: { entries: { knowledge: { enabled: true, config: { writesEnabled: true } } } } },
    },
    async () => ({ provider: openFused(), providerId: "memfusion" }),
  )!;
  const storeTool = tools[2]!;
  assert.ok((storeTool.parameters.required as string[]).includes("excerpt"));
  assert.ok((storeTool.parameters.required as string[]).includes("kind"));

  const missingRes = await storeTool.execute("1", { text: "Remember this", excerpt: "   " });
  assert.deepEqual(missingRes.details, {
    status: "rejected",
    reason: 'missing required field "excerpt"; missing required field "kind"',
  });
  assert.equal(received.length, 0);

  const okRes = await storeTool.execute("2", {
    text: "Use dark mode",
    excerpt: " I always use dark mode. ",
    kind: "fact",
    subject: " VAC ",
    attribution: " user ",
  });
  assert.equal((okRes.details as { status: string }).status, "stored");
  assert.deepEqual(received[0], {
    text: "Use dark mode",
    excerpt: "I always use dark mode.",
    kind: "fact",
    subject: "VAC",
    attribution: "user",
    origin: "tool",
  });
});
