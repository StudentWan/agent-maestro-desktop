function isSchemaObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRequiredList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((name) => typeof name === "string");
}

function normalizeChild(value: unknown): unknown {
  return isSchemaObject(value) ? normalizeGeminiToolSchema(value, false) : value;
}

function extractStringLiterals(schema: Record<string, unknown>): string[] | null {
  if (schema.type !== undefined && schema.type !== "string") return null;
  if (typeof schema.const === "string") return [schema.const];
  if (
    Array.isArray(schema.enum) &&
    schema.enum.length > 0 &&
    schema.enum.every((v) => typeof v === "string")
  ) {
    return schema.enum as string[];
  }
  return null;
}

function mergePropertySchemas(
  existing: unknown,
  incoming: unknown,
): unknown {
  if (JSON.stringify(existing) === JSON.stringify(incoming)) {
    return existing;
  }
  if (!isSchemaObject(existing) || !isSchemaObject(incoming)) {
    return existing;
  }

  const existingLiterals = extractStringLiterals(existing);
  const incomingLiterals = extractStringLiterals(incoming);
  if (existingLiterals && incomingLiterals) {
    const merged: Record<string, unknown> = {
      type: "string",
      enum: [...new Set([...existingLiterals, ...incomingLiterals])],
    };
    const description =
      typeof existing.description === "string"
        ? existing.description
        : typeof incoming.description === "string"
          ? incoming.description
          : undefined;
    if (description) {
      merged.description = description;
    }
    return merged;
  }

  const existingBranches = Array.isArray(existing.anyOf) ? existing.anyOf : [existing];
  const incomingBranches = Array.isArray(incoming.anyOf) ? incoming.anyOf : [incoming];
  const combined: unknown[] = [...existingBranches];
  const seen = new Set(existingBranches.map((b) => JSON.stringify(b)));
  for (const branch of incomingBranches) {
    const key = JSON.stringify(branch);
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(branch);
    }
  }
  return { anyOf: combined };
}

/**
 * Gemini's function-declaration `parameters` root strictly rejects top-level
 * `anyOf`/`oneOf` (e.g. Codex Desktop's `create_attachment`, `remove_attachment`,
 * and `transfer_voice_call` tools). Flatten a root union of object branches
 * into a single root `type: "object"` schema preserving all branch properties
 * and the intersection of their required keys.
 */
function flattenRootObjectUnion(
  result: Record<string, unknown>,
): Record<string, unknown> {
  const unionKey = Array.isArray(result.anyOf)
    ? "anyOf"
    : Array.isArray(result.oneOf)
      ? "oneOf"
      : null;
  if (!unionKey) return result;

  const branches = result[unionKey];
  if (
    !Array.isArray(branches) ||
    branches.length === 0 ||
    !branches.every(
      (branch) =>
        isSchemaObject(branch) &&
        (branch.type === "object" || branch.type === undefined) &&
        isSchemaObject(branch.properties),
    )
  ) {
    return result;
  }

  const mergedProperties: Record<string, unknown> = isSchemaObject(result.properties)
    ? { ...result.properties }
    : {};
  let commonRequired: Set<string> | null = null;

  for (const branch of branches as Array<Record<string, unknown>>) {
    const branchProps = branch.properties as Record<string, unknown>;
    for (const [propName, propSchema] of Object.entries(branchProps)) {
      mergedProperties[propName] = Object.hasOwn(mergedProperties, propName)
        ? mergePropertySchemas(mergedProperties[propName], propSchema)
        : propSchema;
    }

    const branchReq = isRequiredList(branch.required) ? new Set(branch.required) : new Set<string>();
    if (commonRequired === null) {
      commonRequired = branchReq;
    } else {
      for (const name of [...commonRequired]) {
        if (!branchReq.has(name)) {
          commonRequired.delete(name);
        }
      }
    }
  }

  const parentReq = isRequiredList(result.required)
    ? result.required.filter((name) => Object.hasOwn(mergedProperties, name))
    : [];
  const finalRequired = [
    ...new Set([...parentReq, ...(commonRequired ?? [])]),
  ];

  delete result[unionKey];
  result.type = "object";
  result.properties = mergedProperties;
  if (finalRequired.length > 0) {
    result.required = finalRequired;
  } else {
    delete result.required;
  }
  return result;
}

/** Rewrite object unions that Gemini rejects without widening accepted arguments. */
export function normalizeGeminiToolSchema(
  schema: Record<string, unknown>,
  isRoot = true,
): Record<string, unknown> {
  const result = { ...schema };
  for (const key of ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]) {
    const children = result[key];
    if (isSchemaObject(children)) {
      result[key] = Object.fromEntries(
        Object.entries(children).map(([name, child]) => [name, normalizeChild(child)]),
      );
    }
  }
  for (const key of ["items", "additionalProperties", "not", "if", "then", "else"]) {
    if (Object.hasOwn(result, key)) result[key] = normalizeChild(result[key]);
  }
  for (const key of ["anyOf", "allOf", "oneOf", "prefixItems"]) {
    const branches = result[key];
    if (Array.isArray(branches)) result[key] = branches.map(normalizeChild);
  }

  if (isRoot) {
    flattenRootObjectUnion(result);
    if (result.type === undefined) {
      result.type = "object";
    }
    if (result.type === "object" && !isSchemaObject(result.properties)) {
      result.properties = {};
    }
  }

  const { type, properties, required, anyOf } = result;
  const objectOrNull = Array.isArray(type) && type.length === 2 &&
    type.includes("object") && type.includes("null");
  const emptyOrMissingProperties =
    properties === undefined ||
    (isSchemaObject(properties) && Object.keys(properties).length === 0);
  if (
    (type === "object" || objectOrNull) &&
    emptyOrMissingProperties &&
    isRequiredList(required) && required.length > 0 &&
    Array.isArray(anyOf) && anyOf.length > 0 &&
    anyOf.every((branch) => {
      if (!isSchemaObject(branch)) return false;
      if (branch.type !== "object" && branch.type !== undefined) return false;
      const { properties: branchProperties, required: branchRequired } = branch;
      return (branchRequired === undefined || isRequiredList(branchRequired)) &&
        isSchemaObject(branchProperties) &&
        required.every((name) => Object.hasOwn(branchProperties, name));
    })
  ) {
    // When parent allows null and at least one branch omitted `type`, JSON
    // Schema permits `null` (because `properties`/`required` only constrain
    // objects). Preserve that nullability explicitly as a `{ type: "null" }`
    // branch once we stamp `type: "object"` on each object branch.
    const admitsNull = objectOrNull && anyOf.some((branch) => branch.type === undefined);
    delete result.type;
    delete result.properties;
    delete result.required;
    const normalizedBranches: Record<string, unknown>[] = anyOf.map((branch) => ({
      ...branch,
      type: "object",
      required: [...new Set([...(branch.required ?? []), ...required])],
    }));
    if (admitsNull) {
      normalizedBranches.push({ type: "null" });
    }
    result.anyOf = normalizedBranches;
  }
  return result;
}
