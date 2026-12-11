/**
 * Every test run gets its own throwaway SQLite database with the committed migrations applied.
 *
 * The app reads settings from the database, so a test that touches `getSettings()` needs the tables to exist. A
 * developer machine usually has `data/rift.db` from `npm run dev`; a CI runner does not, which is why `npm test` failed
 * there with "The table main.Setting does not exist". The migrations are plain SQL, so apply them directly with
 * better-sqlite3: no Prisma CLI, no network, no shared file, and a clean run on any machine.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const BetterSqlite3 = require("better-sqlite3") as new (file: string) => {
  exec(sql: string): void;
  close(): void;
};

export default function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "rift-test-db-"));
  const file = path.join(dir, "test.db");
  const migrations = path.join(process.cwd(), "prisma", "migrations");

  const db = new BetterSqlite3(file);
  try {
    for (const entry of readdirSync(migrations, { withFileTypes: true }).filter((d) => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      const sql = path.join(migrations, entry.name, "migration.sql");
      try {
        db.exec(readFileSync(sql, "utf8"));
      } catch (e) {
        throw new Error(`test database: ${entry.name}/migration.sql failed: ${(e as Error).message}`);
      }
    }
  } finally {
    db.close();
  }

  // Workers are forked after this runs, so they inherit the URL.
  process.env.DATABASE_URL = `file:${file}`;

  return () => rmSync(dir, { recursive: true, force: true });
}
