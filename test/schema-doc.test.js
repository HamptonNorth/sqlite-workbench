import { test, expect } from "bun:test";
import { schemaDoc } from "../src/client/schema-doc.js";

const users = { name: "users", type: "table", ddl: "CREATE TABLE users (id INTEGER)" };
const recent = { name: "recent", type: "view", ddl: "CREATE VIEW recent AS SELECT 1" };

test("the file is named after the database and starts with its full path", () => {
  const { file, text } = schemaDoc("/srv/data/app.v2.db", [users, recent], "2026-01-02");
  expect(file).toBe("app.v2-schema-2026-01-02.md");
  expect(text).toStartWith("# database schema\n\nDatabase: `/srv/data/app.v2.db`\n\n_Generated 2026-01-02 · 2 table(s): users, recent_\n");
  expect(text).toContain("## users\n\n```sql\nCREATE TABLE users (id INTEGER)\n```");
  expect(text).toContain("## recent (view)");
});

test("other extensions, Windows paths and an unknown path", () => {
  const file = (path) => schemaDoc(path, [users], "2026-01-02").file;
  expect(file("C:\\data\\shop.sqlite3")).toBe("shop-schema-2026-01-02.md");
  expect(file("/data/plain")).toBe("plain-schema-2026-01-02.md");
  expect(file(undefined)).toBe("schema-2026-01-02.md");
});
