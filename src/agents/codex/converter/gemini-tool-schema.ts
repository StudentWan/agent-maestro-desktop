function isSchemaObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRequiredList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((name) => typeof name === "string");
}

function normalizeChild(value: unknown): unknown {
  return isSchemaObject(value) ? normalizeGeminiToolSchema(value, false) : value;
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
