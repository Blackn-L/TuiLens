import { inputSchema } from "../core/protocol.js";
import { redactInput } from "../core/redaction.js";
import type { InputAction } from "../core/types.js";

/** Older recording files only guarantee action.type. Never render unvalidated fields. */
export function recordedInput(value: unknown, includeInputText = false): InputAction | undefined {
  const parsed = inputSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const action = parsed.data as InputAction;
  return includeInputText ? action : redactInput(action);
}
