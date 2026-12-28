// Makes a small shop database to try the workbench on: bun run sample [file]
// Never replaces a file that is already there.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const file = process.argv[2] ? resolve(process.argv[2]) : join(import.meta.dir, "../data/sample.db");
const shown = relative(process.cwd(), file);
if (existsSync(file)) {
  console.error(`error: ${shown} is already there. Delete it first if you want a fresh one.`);
  process.exit(1);
}

const db = new Database(file, { create: true });
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON");
db.transaction(() => db.exec(`
  CREATE TABLE categories (id INTEGER PRIMARY KEY, description TEXT NOT NULL);
  CREATE TABLE products (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    price REAL NOT NULL,
    category_id INTEGER REFERENCES categories (id)   -- empty for some, as in real data
  );
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, town TEXT);
  CREATE TABLE orders (
    id INTEGER PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers (id),
    ordered_on TEXT NOT NULL
  );
  CREATE TABLE order_lines (
    order_id INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
    product_id INTEGER NOT NULL REFERENCES products (id),
    quantity INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (order_id, product_id)
  );

  INSERT INTO categories VALUES (1, 'Tea'), (2, 'Coffee'), (3, 'Biscuits');
  INSERT INTO products VALUES
    (1, 'Assam', 4.50, 1), (2, 'Earl Grey', 4.75, 1), (3, 'House blend', 7.20, 2),
    (4, 'Decaf', 7.60, 2), (5, 'Shortbread', 3.10, 3), (6, 'Gift card', 20.00, NULL);
  INSERT INTO customers VALUES (1, 'Asha Patel', 'Leeds'), (2, 'Tom Reed', 'York'), (3, 'Mei Chen', NULL);
  INSERT INTO orders VALUES (1, 1, '2026-11-02'), (2, 2, '2026-11-05'), (3, 1, '2026-12-01');
  INSERT INTO order_lines VALUES (1, 1, 2), (1, 5, 1), (2, 3, 1), (3, 2, 1), (3, 6, 1);
`))();
db.close();
console.log(`Made ${shown}. Open it with: bun run dev ${shown}`);
