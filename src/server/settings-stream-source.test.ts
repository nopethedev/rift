/**
 * Settings storage for Stream source: the default is `both`, and a value written through updateSettings is what
 * getSettings reads back. Uses a throwaway SQLite file with only the Setting table.
 */
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const dir = mkdtempSync(path.join(tmpdir(), "rift-settings-"));
const file = path.join(dir, "settings.db");
const BetterSqlite3 = require("better-sqlite3") as new (p: string) => {
  exec(sql: string): void;
  close(): void;
};
const raw = new BetterSqlite3(file);
raw.exec('CREATE TABLE "Setting" ("key" TEXT NOT NULL PRIMARY KEY, "value" TEXT NOT NULL)');
raw.close();

process.env.DATABASE_URL = `file:${file}`;
process.env.MEDIA_DIR = path.join(dir, "media");

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("stream source setting", () => {
  it("defaults to both, then reads back what was written (web, torrent, both)", async () => {
    const { getSettings, updateSettings, defaultSettings } = await import("./settings");
    expect(defaultSettings().streamSource).toBe("both");
    expect((await getSettings()).streamSource).toBe("both");

    await updateSettings({ streamSource: "web" });
    expect((await getSettings()).streamSource).toBe("web");

    await updateSettings({ streamSource: "torrent" });
    expect((await getSettings()).streamSource).toBe("torrent");

    await updateSettings({ streamSource: "both" });
    expect((await getSettings()).streamSource).toBe("both");

    // The value lives in the existing Setting key/value rows, next to the other on-demand settings.
    const { db } = await import("./db");
    const rows = await db.setting.findMany({ where: { key: { in: ["streamSource", "onDemandMaxStreams", "onDemandAccess"] } } });
    expect(rows.find((r) => r.key === "streamSource")?.value).toBe(JSON.stringify("both"));
  });
});
