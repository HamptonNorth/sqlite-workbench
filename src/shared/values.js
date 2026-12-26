// How SQLite values travel to the browser, and how they're shown and exported.
// Shared by the server and the client so the grid and an export always agree.
//
// JSON can't carry everything SQLite stores: integers past 2^53 would be
// silently rounded, Infinity becomes null, and a blob turns into {"0":0,...}.
// Those travel as small tagged objects instead; everything else as itself.
//   { $num: "9007199254740993" }     an exact integer, or Inf / -Inf
//   { $blob: "00ff10", size: 3 }     hex, possibly only the first bytes

// Bytes of a blob sent to the grid. Exports always carry the whole blob.
export const BLOB_PREVIEW = 64;

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function encodeValue(v, { fullBlobs = false } = {}) {
  if (typeof v === "bigint") {
    return v >= Number.MIN_SAFE_INTEGER && v <= Number.MAX_SAFE_INTEGER ? Number(v) : { $num: String(v) };
  }
  if (typeof v === "number" && !Number.isFinite(v)) return { $num: v > 0 ? "Inf" : "-Inf" };
  if (v instanceof Uint8Array) {
    return { $blob: hex(fullBlobs ? v : v.subarray(0, BLOB_PREVIEW)), size: v.length };
  }
  return v;
}

export const isCutBlob = (v) => v?.$blob !== undefined && v.$blob.length / 2 < v.size;

/** Text for one encoded value. NULL is "" here; the grid styles it separately. */
export function displayValue(v) {
  if (v === null || v === undefined) return "";
  if (v.$num !== undefined) return v.$num;
  if (v.$blob !== undefined) return isCutBlob(v) ? `x'${v.$blob}…' (${v.size} bytes)` : `x'${v.$blob}'`;
  return String(v);
}

/** The value as SQL that evaluates to it again. */
export function sqlLiteral(v) {
  if (v === null || v === undefined) return "NULL";
  if (v.$blob !== undefined) return `x'${v.$blob}'`;
  if (v.$num !== undefined) return v.$num === "Inf" ? "9e999" : v.$num === "-Inf" ? "-9e999" : v.$num;
  if (typeof v === "number") return String(v);
  // SQL text ends at a NUL character, so a string holding one goes in as bytes.
  return v.includes("\0") ? `CAST(x'${hex(new TextEncoder().encode(v))}' AS TEXT)` : `'${v.replaceAll("'", "''")}'`;
}

/** The other way from encodeValue: something bun:sqlite can bind. Not for blobs. */
export function decodeValue(v) {
  if (v === null || typeof v === "string" || (typeof v === "number" && Number.isFinite(v))) return v;
  if (v?.$num === "Inf") return Infinity;
  if (v?.$num === "-Inf") return -Infinity;
  if (typeof v?.$num === "string" && /^-?\d+$/.test(v.$num)) {
    const n = BigInt(v.$num);
    if (BigInt.asIntN(64, n) === n) return n;
  }
  throw new Error("That kind of value can't be edited here.");
}

// ---- CSV / text export -----------------------------------------------------
// Rows are arrays in column order, never objects: a join may well return two
// columns with the same name.
function csvCell(v) {
  const s = displayValue(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const tsvCell = (v) => displayValue(v).replace(/\t/g, " ");

export function formatRow(row, kind) {
  return kind === "csv" ? row.map(csvCell).join(",") : row.map(tsvCell).join("\t");
}
export function formatTable(columns, rows, kind) {
  return [columns, ...rows].map((r) => formatRow(r, kind)).join("\n");
}
