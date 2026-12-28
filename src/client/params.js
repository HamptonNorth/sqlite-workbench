// What's typed into the box that asks for a query's values, as values.

import { parseInput } from "./edits.js";

// Not 007 or 1e5, which are as likely to be codes. The box shows which was chosen.
const PLAIN_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/;

/** "number", "text" or "null": as chosen, or else as it looks. "" if nothing is typed yet. */
export const kindOf = ({ text, kind }) => kind || (text === "" ? "" : PLAIN_NUMBER.test(text.trim()) ? "number" : "text");

/** The value to send, or undefined if it isn't one yet. */
export function valueOf(field) {
  switch (kindOf(field)) {
    case "null": return null;
    case "text": return field.text;
    case "number": {
      const v = parseInput(field.text, 0);
      return typeof v === "string" ? undefined : v;
    }
    default: return undefined;
  }
}
