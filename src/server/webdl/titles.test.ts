/**
 * TMDb answers to filename text, with fake responses (no key, no network). The movie answer is the shape
 * `getMovie()` returns; the show answer is the shape `getTv()` returns.
 */
import { describe, expect, it } from "vitest";
import { titleFromTmdb } from "./titles";

const movie = { title: "Begum of Crime", release_date: "2026-01-16" };
const show = { name: "Begum of Crime", first_air_date: "2026-01-16" };

describe("titleFromTmdb", () => {
  it("builds a movie name with the year from a TMDb answer", () => {
    expect(titleFromTmdb(movie, "movie")).toEqual({ base: "Begum of Crime (2026)", year: 2026 });
  });

  it("builds an episode name with the season and episode number", () => {
    expect(titleFromTmdb(show, "tv", 1, 2)).toEqual({ base: "Begum of Crime - S01E02" });
  });

  it("drops the year when TMDb has no date, and refuses an answer without a title", () => {
    expect(titleFromTmdb({ title: "No Date" }, "movie")).toEqual({ base: "No Date", year: undefined });
    expect(titleFromTmdb({}, "movie")).toBeNull();
    expect(titleFromTmdb(null, "tv")).toBeNull();
  });
});
