import type { InputAction } from "./types.js";

/** Keep the action shape for event consumers without copying sensitive fields. */
export function redactInput(action: InputAction): InputAction {
  switch (action.type) {
    case "text":
    case "paste":
      return { type: action.type, text: "(" + action.text.length + " chars)" };
    case "raw":
      return { type: "raw", data: "(" + action.data.length + " chars)" };
    default:
      return action;
  }
}
