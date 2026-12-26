// Writing names into SQL: quoting them, and making up aliases.

// Keywords SQLite won't accept as a bare name.
const RESERVED = new Set((
  "ADD ALL ALTER AND AS AUTOINCREMENT BETWEEN CASE CHECK COLLATE COMMIT CONSTRAINT CREATE DEFAULT DEFERRABLE " +
  "DELETE DISTINCT DROP ELSE ESCAPE EXISTS FOREIGN FROM GROUP HAVING IN INDEX INSERT INTERSECT INTO IS ISNULL " +
  "JOIN LIMIT NOT NOTHING NOTNULL NULL ON OR ORDER PRIMARY REFERENCES RETURNING SELECT SET TABLE THEN TO " +
  "TRANSACTION UNION UNIQUE UPDATE USING VALUES WHEN WHERE"
).split(" "));

export function quoteIdent(name) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !RESERVED.has(name.toUpperCase())
    ? name
    : `"${name.replaceAll('"', '""')}"`;
}

/** A short, unused alias: product_group -> pg. */
export function suggestAlias(table, taken = []) {
  const words = table.replace(/([a-z])([A-Z])/g, "$1_$2").split(/[^A-Za-z0-9]+/).filter(Boolean);
  const base = words.map((w) => w[0]).join("").toLowerCase().replace(/^[^a-z]+/, "") || "t";
  const used = new Set(taken.map((t) => t.toLowerCase()));
  // Two-letter keywords that initials could spell. SQLite allows some of these
  // as names, but `JOIN order_notes on ON ...` helps nobody.
  const bad = (a) => used.has(a) || RESERVED.has(a.toUpperCase()) || /^(by|do|if|no|of)$/.test(a);
  if (!bad(base)) return base;
  for (let n = 2; ; n++) if (!bad(base + n)) return base + n;
}
