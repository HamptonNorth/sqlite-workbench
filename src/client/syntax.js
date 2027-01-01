// The syntax reminder: what to show when a keyword is highlighted in the editor.
// Examples go from the simplest use to the fullest common one. They share made-up
// tables (see test/syntax.test.js, which runs every one of them):
//   users (id, full_name, email, country, active, created_at)
//   orders (id, user_id, status, total, ordered_at)
//   stock (sku, name, qty)

import { tokenize, isWord, isPunct } from "../shared/sql.js";

/** title -> { note?: a thing that catches people out, examples: [what it does, SQL][] } */
export const SYNTAX = {
  // ---- query ----
  SELECT: {
    examples: [
      ["Some columns of every row", "SELECT id, full_name FROM users;"],
      ["Every column", "SELECT * FROM users;"],
      ["Calculate, and name the result", "SELECT id, total * 1.2 AS with_vat FROM orders;"],
      ["Only some rows, sorted", "SELECT id, full_name\nFROM users\nWHERE active = 1\nORDER BY full_name;"],
      ["Every clause, in the order they must come",
        "SELECT u.country, COUNT(*) AS orders, SUM(o.total) AS spent\nFROM users u\nJOIN orders o ON o.user_id = u.id\nWHERE o.status = 'paid'\nGROUP BY u.country\nHAVING SUM(o.total) > 100\nORDER BY spent DESC\nLIMIT 10;"],
    ],
  },
  DISTINCT: {
    note: "It applies to the whole row, not just the column after it.",
    examples: [
      ["Each value once", "SELECT DISTINCT country FROM users;"],
      ["Each combination once", "SELECT DISTINCT country, active FROM users;"],
      ["Count different values", "SELECT COUNT(DISTINCT user_id) FROM orders;"],
      ["Per group", "SELECT status, COUNT(DISTINCT user_id) AS customers\nFROM orders\nGROUP BY status;"],
    ],
  },
  FROM: {
    examples: [
      ["One table", "SELECT * FROM users;"],
      ["With a short name for it", "SELECT u.full_name FROM users u;"],
      ["Joined to another table", "SELECT u.full_name, o.total\nFROM users u\nJOIN orders o ON o.user_id = u.id;"],
      ["A query in place of a table", "SELECT AVG(spent)\nFROM (\n  SELECT user_id, SUM(total) AS spent\n  FROM orders\n  GROUP BY user_id\n);"],
    ],
  },
  WHERE: {
    note: "Use IS NULL, not = NULL, which never matches. To filter on COUNT or SUM, use HAVING.",
    examples: [
      ["One condition", "SELECT * FROM users WHERE country = 'UK';"],
      ["Several", "SELECT * FROM users\nWHERE active = 1 AND created_at >= '2026-01-01';"],
      ["Missing values", "SELECT * FROM users WHERE email IS NULL;"],
      ["A mixture", "SELECT * FROM orders\nWHERE status IN ('paid', 'sent')\n  AND total BETWEEN 50 AND 100\n  AND ordered_at LIKE '2026-%';"],
      ["Compared with another query", "SELECT * FROM orders\nWHERE total > (SELECT AVG(total) FROM orders);"],
    ],
  },
  "GROUP BY": {
    note: "Every column you select should be grouped or inside COUNT, SUM and so on. Otherwise SQLite takes its value from any row of the group.",
    examples: [
      ["Count per value", "SELECT country, COUNT(*) FROM users GROUP BY country;"],
      ["Several totals", "SELECT user_id, COUNT(*) AS orders, SUM(total) AS spent, MAX(ordered_at) AS latest\nFROM orders\nGROUP BY user_id;"],
      ["By two columns", "SELECT user_id, status, SUM(total)\nFROM orders\nGROUP BY user_id, status;"],
      ["By month", "SELECT strftime('%Y-%m', ordered_at) AS month, SUM(total) AS sales\nFROM orders\nGROUP BY month\nORDER BY month;"],
      ["Filtered before and after", "SELECT user_id, SUM(total) AS spent\nFROM orders\nWHERE status = 'paid'\nGROUP BY user_id\nHAVING COUNT(*) >= 2\nORDER BY spent DESC;"],
    ],
  },
  HAVING: {
    note: "WHERE picks rows before they are grouped; HAVING picks groups afterwards.",
    examples: [
      ["Groups of a certain size", "SELECT country, COUNT(*) FROM users\nGROUP BY country\nHAVING COUNT(*) > 1;"],
      ["Find duplicates", "SELECT full_name, COUNT(*) AS copies\nFROM users\nGROUP BY full_name\nHAVING copies > 1;"],
      ["Together with WHERE", "SELECT user_id, SUM(total) AS spent\nFROM orders\nWHERE status = 'paid'\nGROUP BY user_id\nHAVING spent > 100 AND COUNT(*) >= 2;"],
    ],
  },
  "ORDER BY": {
    note: "Without it, rows can come in any order.",
    examples: [
      ["Smallest first", "SELECT * FROM users ORDER BY full_name;"],
      ["Largest first", "SELECT * FROM orders ORDER BY total DESC;"],
      ["By one column, then another", "SELECT * FROM users ORDER BY country, full_name DESC;"],
      ["Ignoring capitals, empty ones last", "SELECT * FROM users\nORDER BY email COLLATE NOCASE NULLS LAST;"],
      ["In an order of your own", "SELECT * FROM orders\nORDER BY CASE status WHEN 'new' THEN 1 WHEN 'paid' THEN 2 ELSE 3 END, ordered_at;"],
    ],
  },
  "ASC / DESC": {
    note: "ASC is the default. Each column needs its own DESC.",
    examples: [
      ["Smallest or earliest first", "SELECT * FROM orders ORDER BY ordered_at ASC;"],
      ["Largest or latest first", "SELECT * FROM orders ORDER BY ordered_at DESC;"],
      ["Mixed", "SELECT * FROM orders ORDER BY status ASC, total DESC;"],
      ["The latest few", "SELECT * FROM orders ORDER BY ordered_at DESC LIMIT 5;"],
    ],
  },
  LIMIT: {
    note: "Add ORDER BY, or which rows you get is up to SQLite.",
    examples: [
      ["At most 10 rows", "SELECT * FROM users LIMIT 10;"],
      ["The top 10", "SELECT * FROM orders ORDER BY total DESC LIMIT 10;"],
      ["The next 10: skip 10 first", "SELECT * FROM orders ORDER BY total DESC LIMIT 10 OFFSET 10;"],
    ],
  },

  // ---- filter ----
  AND: {
    note: "AND is worked out before OR, so put brackets round the OR part.",
    examples: [
      ["Both must be true", "SELECT * FROM users WHERE country = 'UK' AND active = 1;"],
      ["Together with OR", "SELECT * FROM users\nWHERE active = 1 AND (country = 'UK' OR country = 'FR');"],
      ["In a join", "SELECT u.full_name, o.total\nFROM users u\nLEFT JOIN orders o ON o.user_id = u.id AND o.status = 'paid';"],
    ],
  },
  OR: {
    note: "AND is worked out before OR, so put brackets round the OR part.",
    examples: [
      ["Either may be true", "SELECT * FROM users WHERE country = 'UK' OR country = 'FR';"],
      ["The same, shorter", "SELECT * FROM users WHERE country IN ('UK', 'FR');"],
      ["Together with AND", "SELECT * FROM orders\nWHERE (status = 'new' OR status = 'paid') AND total > 50;"],
    ],
  },
  NOT: {
    note: "A condition on NULL is neither true nor false, so NOT leaves those rows out too.",
    examples: [
      ["The opposite of a condition", "SELECT * FROM users WHERE NOT active;"],
      ["In front of IN, LIKE, BETWEEN", "SELECT * FROM users WHERE country NOT IN ('UK', 'FR');"],
      ["Not missing", "SELECT * FROM users WHERE email IS NOT NULL;"],
      ["Rows with nothing to match", "SELECT * FROM users u\nWHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id);"],
    ],
  },
  IN: {
    note: "NOT IN finds nothing at all if the list contains a NULL. NOT EXISTS is safer with a query.",
    examples: [
      ["One of a list", "SELECT * FROM users WHERE country IN ('UK', 'FR', 'DE');"],
      ["None of a list", "SELECT * FROM orders WHERE status NOT IN ('sent', 'cancelled');"],
      ["In the results of a query", "SELECT * FROM users\nWHERE id IN (SELECT user_id FROM orders WHERE total > 100);"],
      ["Two columns at once", "SELECT * FROM orders\nWHERE (user_id, status) IN (VALUES (1, 'paid'), (2, 'new'));"],
    ],
  },
  BETWEEN: {
    note: "Both ends are included. With a date and time, BETWEEN … AND '2026-01-31' misses most of the 31st.",
    examples: [
      ["A range of numbers", "SELECT * FROM orders WHERE total BETWEEN 50 AND 100;"],
      ["A range of dates", "SELECT * FROM users\nWHERE created_at BETWEEN '2026-01-01' AND '2026-12-31';"],
      ["Outside a range", "SELECT * FROM orders WHERE total NOT BETWEEN 50 AND 100;"],
      ["A whole month, whatever the time", "SELECT * FROM orders\nWHERE ordered_at >= '2026-01-01' AND ordered_at < '2026-02-01'\n  AND total BETWEEN 50 AND 100;"],
    ],
  },
  LIKE: {
    note: "% is any text and _ is one character. Capitals don't matter for A to Z. GLOB uses * and ?, and capitals do matter.",
    examples: [
      ["Starts with", "SELECT * FROM users WHERE full_name LIKE 'Ann%';"],
      ["Contains", "SELECT * FROM users WHERE full_name LIKE '%smith%';"],
      ["Doesn't end with", "SELECT * FROM users WHERE email NOT LIKE '%@example.com';"],
      ["One unknown character", "SELECT * FROM stock WHERE sku LIKE 'A_1';"],
      ["A real % or _", "SELECT * FROM stock WHERE name LIKE '%50\\%%' ESCAPE '\\';"],
    ],
  },
  EXISTS: {
    note: "It only asks whether there is a row, so what the inner query selects doesn't matter.",
    examples: [
      ["Rows that have a match", "SELECT * FROM users u\nWHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id);"],
      ["Rows that have none", "SELECT * FROM users u\nWHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id);"],
      ["With more conditions", "SELECT u.full_name FROM users u\nWHERE u.active = 1\n  AND EXISTS (\n    SELECT 1 FROM orders o\n    WHERE o.user_id = u.id AND o.status = 'paid' AND o.total > 100\n  );"],
    ],
  },

  // ---- join ----
  "INNER JOIN": {
    note: "Only rows with a match in both tables. JOIN on its own means the same.",
    examples: [
      ["Two tables", "SELECT u.full_name, o.total\nFROM users u\nINNER JOIN orders o ON o.user_id = u.id;"],
      ["Filtered and sorted", "SELECT u.full_name, o.total\nFROM users u\nJOIN orders o ON o.user_id = u.id\nWHERE o.status = 'paid'\nORDER BY o.total DESC;"],
      ["A table with itself", "SELECT a.full_name, b.full_name AS same_country\nFROM users a\nJOIN users b ON b.country = a.country AND b.id > a.id;"],
      ["With totals", "SELECT u.full_name, COUNT(*) AS orders, SUM(o.total) AS spent\nFROM users u\nJOIN orders o ON o.user_id = u.id\nGROUP BY u.id;"],
    ],
  },
  "LEFT JOIN": {
    note: "Keeps every row on the left, with NULLs where nothing matches. A WHERE on the right-hand table drops those again; put that condition in ON.",
    examples: [
      ["Everyone, with any orders", "SELECT u.full_name, o.total\nFROM users u\nLEFT JOIN orders o ON o.user_id = u.id;"],
      ["Only those without a match", "SELECT u.full_name\nFROM users u\nLEFT JOIN orders o ON o.user_id = u.id\nWHERE o.id IS NULL;"],
      ["A condition on the right-hand table", "SELECT u.full_name, o.total\nFROM users u\nLEFT JOIN orders o ON o.user_id = u.id AND o.status = 'paid';"],
      ["Count, including zero", "SELECT u.full_name, COUNT(o.id) AS orders, COALESCE(SUM(o.total), 0) AS spent\nFROM users u\nLEFT JOIN orders o ON o.user_id = u.id\nGROUP BY u.id\nORDER BY spent DESC;"],
    ],
  },
  "CROSS JOIN": {
    note: "Every row with every other: 1,000 × 1,000 rows is a million.",
    examples: [
      ["Every combination", "SELECT u.full_name, s.name\nFROM users u\nCROSS JOIN stock s;"],
      ["Put one total beside every row", "SELECT o.id, o.total, t.average\nFROM orders o\nCROSS JOIN (SELECT AVG(total) AS average FROM orders) t;"],
      ["A full grid, with gaps filled in", "SELECT u.full_name, s.status, COUNT(o.id) AS orders\nFROM users u\nCROSS JOIN (SELECT DISTINCT status FROM orders) s\nLEFT JOIN orders o ON o.user_id = u.id AND o.status = s.status\nGROUP BY u.id, s.status;"],
    ],
  },
  ON: {
    examples: [
      ["How two tables match", "SELECT u.full_name, o.total\nFROM users u\nJOIN orders o ON o.user_id = u.id;"],
      ["With another condition", "SELECT u.full_name, o.total\nFROM users u\nLEFT JOIN orders o ON o.user_id = u.id AND o.total > 100;"],
      ["One for each join", "SELECT u.full_name, o.total, b.total AS bigger\nFROM users u\nJOIN orders o ON o.user_id = u.id\nLEFT JOIN orders b ON b.user_id = u.id AND b.total > o.total;"],
    ],
  },
  USING: {
    note: "The column must have the same name in both tables. It then appears once in SELECT *, and needs no table name.",
    examples: [
      ["Instead of ON, for a shared name", "SELECT id, a.full_name, b.email\nFROM users a\nJOIN users b USING (id);"],
      ["Two columns", "SELECT user_id, status, a.total, b.total\nFROM orders a\nJOIN orders b USING (user_id, status)\nWHERE a.id < b.id;"],
      ["With a query", "SELECT user_id, o.total, t.spent\nFROM orders o\nJOIN (SELECT user_id, SUM(total) AS spent FROM orders GROUP BY user_id) t USING (user_id);"],
    ],
  },

  // ---- write ----
  "INSERT INTO": {
    note: "List the columns, so it still works if the table gets another. Ones you leave out get their default.",
    examples: [
      ["One row", "INSERT INTO users (full_name, country) VALUES ('Ann Lee', 'UK');"],
      ["Several rows", "INSERT INTO stock (sku, name, qty)\nVALUES ('A10', 'Pen', 5),\n       ('A11', 'Pencil', 8);"],
      ["From a query", "INSERT INTO stock (sku, name, qty)\nSELECT 'U' || id, full_name, 0\nFROM users\nWHERE active = 1;"],
      ["Skip rows that are already there", "INSERT INTO stock (sku, name, qty) VALUES ('A01', 'Mug', 1)\nON CONFLICT DO NOTHING;"],
      ["Add, or update what's there", "INSERT INTO stock (sku, name, qty) VALUES ('A01', 'Mug', 3)\nON CONFLICT (sku) DO UPDATE SET qty = qty + excluded.qty\nRETURNING sku, qty;"],
    ],
  },
  VALUES: {
    examples: [
      ["One row", "INSERT INTO users (full_name, country) VALUES ('Ann Lee', 'UK');"],
      ["Several rows", "INSERT INTO stock (sku, name, qty)\nVALUES ('A10', 'Pen', 5),\n       ('A11', 'Pencil', 8);"],
      ["Calculated", "INSERT INTO orders (user_id, status, total, ordered_at)\nVALUES ((SELECT MIN(id) FROM users), 'new', 12.5 * 2, datetime('now'));"],
      ["A small table made on the spot", "WITH rate (country, vat) AS (VALUES ('UK', 20), ('FR', 20), ('DE', 19))\nSELECT u.full_name, r.vat\nFROM users u\nJOIN rate r ON r.country = u.country;"],
    ],
  },
  UPDATE: {
    note: "Without WHERE, it changes every row.",
    examples: [
      ["One row", "UPDATE users SET country = 'FR' WHERE id = 1;"],
      ["Several columns", "UPDATE users\nSET country = 'FR', active = 0\nWHERE id = 1;"],
      ["Based on the old value", "UPDATE stock SET qty = qty - 1 WHERE sku = 'A01' AND qty > 0;"],
      ["From a query", "UPDATE users\nSET active = 0\nWHERE id NOT IN (SELECT user_id FROM orders WHERE user_id IS NOT NULL);"],
      ["From another table", "UPDATE orders\nSET status = 'hold'\nFROM users u\nWHERE u.id = orders.user_id AND u.active = 0\nRETURNING orders.id, status;"],
    ],
  },
  SET: {
    note: "Every calculation sees the values from before the update.",
    examples: [
      ["One column", "UPDATE users SET active = 0 WHERE id = 1;"],
      ["Several", "UPDATE users SET active = 0, email = NULL WHERE id = 1;"],
      ["Depending on the row", "UPDATE stock\nSET qty = CASE WHEN qty < 5 THEN 10 ELSE qty END\nWHERE sku LIKE 'A%';"],
      ["From a query", "UPDATE users\nSET created_at = (SELECT MIN(ordered_at) FROM orders WHERE user_id = users.id)\nWHERE created_at IS NULL;"],
    ],
  },
  DELETE: {
    note: "Without WHERE, it deletes every row.",
    examples: [
      ["One row", "DELETE FROM orders WHERE id = 1;"],
      ["Everything that matches", "DELETE FROM orders WHERE status = 'cancelled' AND ordered_at < '2026-01-01';"],
      ["Based on another table", "DELETE FROM orders\nWHERE user_id IN (SELECT id FROM users WHERE active = 0);"],
      ["Duplicates, keeping the first", "DELETE FROM orders\nWHERE id NOT IN (\n  SELECT MIN(id) FROM orders GROUP BY user_id, total, ordered_at\n)\nRETURNING id;"],
    ],
  },
  REPLACE: {
    note: "It deletes the old row and adds a new one, so columns you leave out lose their values. ON CONFLICT DO UPDATE keeps them.",
    examples: [
      ["Add a row, or replace the one with its key", "REPLACE INTO stock (sku, name, qty) VALUES ('A01', 'Mug', 9);"],
      ["The same, in full", "INSERT OR REPLACE INTO stock (sku, name, qty) VALUES ('A01', 'Mug', 9);"],
      ["Usually better: update the old row", "INSERT INTO stock (sku, name, qty) VALUES ('A01', 'Mug', 9)\nON CONFLICT (sku) DO UPDATE SET qty = excluded.qty;"],
      ["A different thing: replace text", "UPDATE stock SET name = replace(name, 'Mug', 'Cup') WHERE sku = 'A01';"],
    ],
  },
  "ON CONFLICT": {
    note: "The column in brackets must be a primary key or UNIQUE. excluded is the row that couldn't be added.",
    examples: [
      ["Skip rows that are already there", "INSERT INTO stock (sku, name, qty) VALUES ('A01', 'Mug', 1)\nON CONFLICT DO NOTHING;"],
      ["Update them instead", "INSERT INTO stock (sku, name, qty) VALUES ('A01', 'Mug', 1)\nON CONFLICT (sku) DO UPDATE SET qty = excluded.qty;"],
      ["Add to what's there", "INSERT INTO stock (sku, name, qty) VALUES ('A01', 'Mug', 4)\nON CONFLICT (sku) DO UPDATE SET qty = qty + excluded.qty;"],
      ["Only sometimes, for many rows", "INSERT INTO stock (sku, name, qty)\nVALUES ('A01', 'Mug', 4), ('A10', 'Pen', 5)\nON CONFLICT (sku) DO UPDATE\n  SET name = excluded.name, qty = excluded.qty\n  WHERE excluded.qty > qty\nRETURNING *;"],
    ],
  },
  RETURNING: {
    note: "Goes at the end of INSERT, UPDATE or DELETE. It shows the rows that were changed.",
    examples: [
      ["The new row's id", "INSERT INTO users (full_name) VALUES ('Ann Lee') RETURNING id;"],
      ["What was deleted", "DELETE FROM orders WHERE status = 'cancelled' RETURNING *;"],
      ["New values, and a calculation", "UPDATE orders\nSET total = total * 1.1\nWHERE status = 'new'\nRETURNING id, total, round(total * 0.2, 2) AS vat;"],
    ],
  },

  // ---- expressions ----
  CASE: {
    note: "The first WHEN that's true wins. Without ELSE, the rest get NULL.",
    examples: [
      ["Two outcomes", "SELECT full_name, CASE WHEN active = 1 THEN 'yes' ELSE 'no' END AS active\nFROM users;"],
      ["Compare one value", "SELECT id,\n  CASE status\n    WHEN 'new' THEN 'To do'\n    WHEN 'paid' THEN 'To send'\n    ELSE 'Done'\n  END AS next_step\nFROM orders;"],
      ["Ranges", "SELECT id, total,\n  CASE\n    WHEN total >= 100 THEN 'large'\n    WHEN total >= 20 THEN 'medium'\n    ELSE 'small'\n  END AS size\nFROM orders;"],
      ["Totals side by side", "SELECT user_id,\n  SUM(CASE WHEN status = 'paid' THEN total ELSE 0 END) AS paid,\n  SUM(CASE WHEN status = 'new' THEN total ELSE 0 END) AS unpaid\nFROM orders\nGROUP BY user_id;"],
    ],
  },
  CAST: {
    note: "Text that isn't a number becomes 0, not an error.",
    examples: [
      ["Text to a whole number", "SELECT CAST('42' AS INTEGER);"],
      ["Avoid whole-number division", "SELECT sku, CAST(qty AS REAL) / 3 AS third FROM stock;"],
      ["Number to text", "SELECT 'Order ' || CAST(id AS TEXT) FROM orders;"],
      ["Sort text as numbers", "SELECT * FROM stock\nORDER BY CAST(substr(sku, 2) AS INTEGER) DESC;"],
    ],
  },
};

// What each way of highlighting a keyword leads to, where it isn't its own title.
const PHRASES = {
  ASC: "ASC / DESC", DESC: "ASC / DESC", OFFSET: "LIMIT",
  JOIN: "INNER JOIN", "LEFT OUTER JOIN": "LEFT JOIN",
  INTO: "INSERT INTO", INSERT: "INSERT INTO", "DELETE FROM": "DELETE",
  "REPLACE INTO": "REPLACE", "INSERT OR REPLACE": "REPLACE", "INSERT OR REPLACE INTO": "REPLACE", "OR REPLACE": "REPLACE",
  WHEN: "CASE", THEN: "CASE", ELSE: "CASE", END: "CASE",
  "NOT IN": "IN", "NOT LIKE": "LIKE", "NOT BETWEEN": "BETWEEN", "NOT EXISTS": "EXISTS",
  CONFLICT: "ON CONFLICT", DO: "ON CONFLICT", NOTHING: "ON CONFLICT", "DO NOTHING": "ON CONFLICT", "DO UPDATE": "ON CONFLICT",
  "DO UPDATE SET": "ON CONFLICT", "ON CONFLICT DO": "ON CONFLICT", "ON CONFLICT DO NOTHING": "ON CONFLICT", "ON CONFLICT DO UPDATE": "ON CONFLICT",
};

// One word of a longer keyword, or one that means something else in some places.
function single(tokens, i) {
  const tok = tokens[i], word = tok.text.toUpperCase(), before = tokens[i - 1], after = tokens[i + 1];
  if (isPunct(before, ".")) return null;                       // a column
  switch (word) {
    case "GROUP": case "ORDER": return isWord(after, "BY") ? `${word} BY` : null;
    case "BY": return isWord(before, "GROUP", "ORDER") ? `${before.text.toUpperCase()} BY` : null;
    case "INNER": case "CROSS": return isWord(after, "JOIN") ? `${word} JOIN` : null;
    case "LEFT": return isWord(after, "JOIN", "OUTER") ? "LEFT JOIN" : null;
    case "OUTER": return isWord(before, "LEFT") ? "LEFT JOIN" : null;
    case "JOIN":
      if (isWord(before, "CROSS", "LEFT")) return `${before.text.toUpperCase()} JOIN`;
      if (isWord(before, "OUTER")) return isWord(tokens[i - 2], "LEFT") ? "LEFT JOIN" : null;
      return isWord(before, "RIGHT", "FULL", "NATURAL") ? null : "INNER JOIN";
    case "ON": return isWord(after, "CONFLICT") ? "ON CONFLICT" : isWord(after, "DELETE", "UPDATE") ? null : "ON";
    case "UPDATE": return isWord(before, "DO") ? "ON CONFLICT" : isWord(before, "ON") ? null : word;   // ON UPDATE CASCADE
    case "DELETE": return isWord(before, "ON") ? null : word;
    case "SET": return isWord(after, "NULL", "DEFAULT") && isWord(tokens[i - 2], "ON") ? null : word;   // ON DELETE SET NULL
    case "INTO": case "INSERT": return isWord(before, "REPLACE") || (isWord(after, "OR") && isWord(tokens[i + 2], "REPLACE")) ? "REPLACE" : "INSERT INTO";
    case "REPLACE": return isPunct(after, "(") ? null : word;     // the function
    case "DISTINCT": return isWord(before, "IS", "NOT") ? null : word;   // IS DISTINCT FROM
    case "FROM": return isWord(before, "DISTINCT") && isWord(tokens[i - 2], "IS", "NOT") ? null : word;
    case "END": return tokens.slice(0, i).some((t) => isWord(t, "CASE")) ? "CASE" : null;   // or it ends a trigger
    default: return undefined;
  }
}

/**
 * The reminder for what is highlighted: exactly one keyword, whole, as SQL - not
 * the same word inside text, a comment or a quoted name.
 * @returns {{ title: string, note?: string, examples: [string, string][] } | null}
 */
export function syntaxFor(sql, from, to) {
  // Longer than any keyword, even on several lines: don't read the whole text for it.
  if (to - from > 80 || !/^[\sA-Za-z]+$/.test(sql.slice(from, to))) return null;
  const tokens = tokenize(sql).filter((t) => t.type !== "comment" || (t.start < to && t.end > from));
  const first = tokens.findIndex((t) => t.end > from), picked = tokens.filter((t) => t.start < to && t.end > from);
  if (!picked.length || picked.some((t) => t.type !== "word" || t.start < from || t.end > to)) return null;
  const phrase = picked.map((t) => t.text.toUpperCase()).join(" ");
  const special = picked.length === 1 ? single(tokens, first) : undefined;
  const title = special === undefined ? PHRASES[phrase] ?? phrase : special;
  return title !== null && Object.hasOwn(SYNTAX, title) ? { title, ...SYNTAX[title] } : null;
}
