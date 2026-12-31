import { createParser, type EventSourceParser } from "eventsource-parser";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Stabilize opaque output item IDs across an OpenAI Responses SSE stream.
 *
 * Copilot's `/responses` backend can emit different opaque IDs for the same
 * `output_index` between `output_item.added`, deltas, `output_item.done`, and
 * `response.completed`. Keeping the first observed upstream ID per
 * `output_index` preserves real upstream IDs for multi-turn replay while
 * ensuring clients (including DSH's `pi-ai` `backfillReasoningSignatures`)
 * reconcile streamed items cleanly.
 */
export function createResponsesItemIdStabilizer(): TransformStream<Uint8Array, string> {
  const itemIds = new Map<number, string>();
  const decoder = new TextDecoder();
  let parser: EventSourceParser;

  function normalizeId(
    target: Record<string, unknown>,
    key: string,
    index: number,
  ): boolean {
    const id = target[key];
    if (typeof id !== "string" || id.length === 0) return false;
    const canonical = itemIds.get(index);
    if (canonical === undefined) {
      itemIds.set(index, id);
      return false;
    }
    if (id === canonical) return false;
    target[key] = canonical;
    return true;
  }

  function normalizeData(data: string): string {
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return data;
    }
    if (
      !isRecord(event) ||
      typeof event.type !== "string" ||
      !event.type.startsWith("response.")
    ) {
      return data;
    }

    if (event.type === "response.created") itemIds.clear();
    let changed = false;
    const index = event.output_index;
    if (
      typeof index === "number" &&
      Number.isSafeInteger(index) &&
      index >= 0
    ) {
      if (isRecord(event.item)) {
        changed = normalizeId(event.item, "id", index) || changed;
      }
      changed = normalizeId(event, "item_id", index) || changed;
    }

    if (isRecord(event.response) && Array.isArray(event.response.output)) {
      event.response.output.forEach((item, outputIndex) => {
        if (isRecord(item)) {
          changed = normalizeId(item, "id", outputIndex) || changed;
        }
      });
    }
    return changed ? JSON.stringify(event) : data;
  }

  return new TransformStream<Uint8Array, string>({
    start(controller) {
      parser = createParser({
        onEvent(event) {
          const lines: string[] = [];
          if (event.event !== undefined) lines.push(`event: ${event.event}`);
          if (event.id !== undefined) lines.push(`id: ${event.id}`);
          for (const line of normalizeData(event.data).split("\n")) {
            lines.push(`data: ${line}`);
          }
          controller.enqueue(`${lines.join("\n")}\n\n`);
        },
        onComment(comment) {
          controller.enqueue(`: ${comment}\n\n`);
        },
        onRetry(retry) {
          controller.enqueue(`retry: ${retry}\n\n`);
        },
      });
    },
    transform(chunk) {
      parser.feed(decoder.decode(chunk, { stream: true }));
    },
    flush() {
      parser.feed(`${decoder.decode()}\n\n`);
    },
  });
}
