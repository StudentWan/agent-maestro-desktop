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
  if (
    (type === "object" || objectOrNull) &&
    isSchemaObject(properties) && Object.keys(properties).length === 0 &&
    isRequiredList(required) && required.length > 0 &&
    Array.isArray(anyOf) && anyOf.length > 0 &&
    anyOf.every((branch) => {
      if (!isSchemaObject(branch) || branch.type !== "object") return false;
      const { properties, required: branchRequired } = branch;
      return (branchRequired === undefined || isRequiredList(branchRequired)) &&
        isSchemaObject(properties) && required.every((name) => Object.hasOwn(properties, name));
    })
  ) {
    // Every branch already requires an object, so the parent type admits no
    // extra values (including null). Keep the required keys on each branch.
    delete result.type;
    delete result.properties;
    delete result.required;
    result.anyOf = anyOf.map((branch) => ({
      ...branch,
      required: [...new Set([...(branch.required ?? []), ...required])],
    }));
  }
  return result;
}
