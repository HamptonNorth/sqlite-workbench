// The Markdown file that "Document schema" downloads.

/**
 * @param {string|undefined} dbPath  full path of the database
 * @param {{name: string, type: string, ddl: string}[]} schemas
 * @param {string} date              YYYY-MM-DD
 * @returns {{ file: string, text: string }}
 */
export function schemaDoc(dbPath, schemas, date) {
  // "/data/app.db" -> "app"
  const db = dbPath?.split(/[\\/]/).pop().replace(/\.(db3?|sqlite3?)$/i, "");
  const text = [
    "# database schema",
    "",
    ...(dbPath ? [`Database: \`${dbPath}\``, ""] : []),
    `_Generated ${date} · ${schemas.length} table(s): ${schemas.map((s) => s.name).join(", ")}_`,
    "",
    ...schemas.flatMap((s) => [`## ${s.name}${s.type === "view" ? " (view)" : ""}`, "", "```sql", s.ddl, "```", ""]),
  ].join("\n");
  return { file: `${db ? `${db}-` : ""}schema-${date}.md`, text };
}
