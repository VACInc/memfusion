import type {
  MemfusionConfig,
  MemoryStoreFieldName,
  MemoryStoreFieldRequirement,
  MemoryStoreRequest,
} from "./types.js";

const KNOWLEDGE_CLAIM_KINDS = [
  "fact",
  "preference",
  "decision",
  "commitment",
  "event",
  "belief",
] as const;

const KNOWN_BACKEND_STORE_FIELDS: Record<string, readonly MemoryStoreFieldRequirement[]> = {
  knowledge: [
    {
      field: "excerpt",
      required: true,
      description: "Verbatim quote from the user's message or source supporting this memory.",
    },
    {
      field: "kind",
      required: true,
      description: "Knowledge claim kind.",
      values: KNOWLEDGE_CLAIM_KINDS,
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
  ],
  "memory-lancedb-pro": [
    {
      field: "kind",
      required: false,
      description: "Memory category (fact, preference, decision, commitment, event, belief, entity, other).",
      values: ["fact", "preference", "decision", "commitment", "event", "belief", "entity", "other"],
    },
  ],
};

const DEFAULT_FIELD_DESCRIPTIONS: Record<MemoryStoreFieldName, string> = {
  title: "Optional short heading.",
  tags: "Optional tags.",
  excerpt: "Verbatim source quote supporting this memory.",
  kind: "Memory kind or category.",
  subject: "Optional subject page title, alias, or ID.",
  attribution: "Who stated or observed this memory.",
};

const EXTRA_FIELD_ORDER: readonly MemoryStoreFieldName[] = ["excerpt", "kind", "subject", "attribution"];

export type StoreFieldGroup = {
  backendId: string;
  fields: readonly MemoryStoreFieldRequirement[];
};

function mergeValues(
  existing: readonly string[] | undefined,
  existingRequired: boolean,
  incoming: readonly string[] | undefined,
  incomingRequired: boolean,
): readonly string[] | undefined {
  if (!incoming?.length) return existing;
  if (!existing?.length) return [...incoming];
  if (existingRequired && incomingRequired) {
    const shared = existing.filter((value) => incoming.includes(value));
    return shared.length > 0 ? shared : [...existing];
  }
  if (incomingRequired) return [...incoming];
  if (existingRequired) return [...existing];
  return [...new Set([...existing, ...incoming])];
}

/** Merges storeFields across writable backends; any required backend makes a field required. */
export function fuseStoreFields(groups: readonly StoreFieldGroup[]): MemoryStoreFieldRequirement[] {
  const byField = new Map<
    MemoryStoreFieldName,
    { required: boolean; description?: string; values?: readonly string[] }
  >();
  for (const group of groups) {
    for (const req of group.fields) {
      const prev = byField.get(req.field);
      const reqRequired = req.required === true;
      if (!prev) {
        byField.set(req.field, {
          required: reqRequired,
          ...(req.description ? { description: req.description } : {}),
          ...(req.values?.length ? { values: [...req.values] } : {}),
        });
        continue;
      }
      const nextRequired = prev.required || reqRequired;
      const values = mergeValues(prev.values, prev.required, req.values, reqRequired);
      byField.set(req.field, {
        required: nextRequired,
        description: prev.description ?? req.description,
        ...(values ? { values } : {}),
      });
    }
  }
  const out: MemoryStoreFieldRequirement[] = [];
  for (const field of ["title", "tags", ...EXTRA_FIELD_ORDER] as const) {
    const entry = byField.get(field);
    if (!entry) continue;
    out.push({
      field,
      ...(entry.required ? { required: true } : { required: false }),
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.values?.length ? { values: entry.values } : {}),
    });
  }
  return out;
}

function isTargetEnabled(
  backendId: string,
  entry: unknown,
  storeSetting: MemfusionConfig["store"],
): boolean {
  if (Array.isArray(storeSetting) && !storeSetting.includes(backendId)) return false;
  if (!entry || typeof entry !== "object") return false;
  const rec = entry as { enabled?: unknown; memoryBackend?: unknown; config?: { writesEnabled?: unknown } };
  if (rec.enabled === false || rec.memoryBackend === false) return false;
  if (backendId === "knowledge" && rec.config?.writesEnabled === false) return false;
  return true;
}

/** Infers known backend storeFields from runtime config when building synchronous tool schemas. */
export function detectConfiguredStoreFields(
  cfg: unknown,
  storeSetting: MemfusionConfig["store"],
): MemoryStoreFieldRequirement[] {
  const entries = (cfg as { plugins?: { entries?: Record<string, unknown> } } | undefined)?.plugins?.entries;
  if (!entries || typeof entries !== "object") return [];
  const groups: StoreFieldGroup[] = [];
  for (const [backendId, fields] of Object.entries(KNOWN_BACKEND_STORE_FIELDS)) {
    if (isTargetEnabled(backendId, entries[backendId], storeSetting)) {
      groups.push({ backendId, fields });
    }
  }
  return fuseStoreFields(groups);
}

const BASE_STORE_DESCRIPTION =
  "Save a durable memory (Memory Fusion). Routed to the configured memory stores; use it for facts, decisions and preferences worth recalling later.";

/** Builds memory_store schema and description dynamically from active backend storeFields. */
export function buildStoreToolSpec(fields: readonly MemoryStoreFieldRequirement[]): {
  description: string;
  parameters: Record<string, unknown>;
} {
  const properties: Record<string, unknown> = {
    text: { type: "string", description: "The memory to keep, self-contained." },
    title: { type: "string", description: "Optional short heading." },
    tags: { type: "array", items: { type: "string" } },
  };
  const required: string[] = ["text"];
  const reqNotes: string[] = [];

  for (const spec of fields) {
    const description = spec.description ?? DEFAULT_FIELD_DESCRIPTIONS[spec.field];
    if (spec.field === "tags") {
      properties.tags = { type: "array", items: { type: "string" }, description };
    } else {
      properties[spec.field] = {
        type: "string",
        description,
        ...(spec.values?.length ? { enum: [...spec.values] } : {}),
      };
    }
    if (spec.required && !required.includes(spec.field)) {
      required.push(spec.field);
      const valuesHint = spec.values?.length ? ` (${spec.values.join("|")})` : "";
      reqNotes.push(`${spec.field}${valuesHint}: ${description}`);
    }
  }

  const description =
    reqNotes.length > 0
      ? `${BASE_STORE_DESCRIPTION} Connected stores require: ${reqNotes.join("; ")}.`
      : BASE_STORE_DESCRIPTION;

  return {
    description,
    parameters: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
  };
}

/** Validates a store request against declared backend storeFields before fan-out. */
export function validateStoreRequest(
  request: MemoryStoreRequest,
  fields: readonly MemoryStoreFieldRequirement[] | undefined,
): string[] {
  if (!fields?.length) return [];
  const errors: string[] = [];
  for (const spec of fields) {
    const raw = request[spec.field];
    if (spec.field === "tags") {
      const list = Array.isArray(raw) ? raw.filter((item) => item.trim().length > 0) : [];
      if (spec.required && list.length === 0) {
        errors.push(`missing required field "tags"`);
      }
      continue;
    }
    const value = typeof raw === "string" ? raw.trim() : "";
    if (spec.required && !value) {
      errors.push(`missing required field "${spec.field}"`);
      continue;
    }
    if (value && spec.values?.length && !spec.values.includes(value)) {
      errors.push(`invalid "${spec.field}" "${value}" (expected one of: ${spec.values.join(", ")})`);
    }
  }
  return errors;
}
