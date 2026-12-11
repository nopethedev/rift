/**
 * Filename text from a TMDb answer. Pure, so a fake response can be tested without a key or a network call.
 * The importer still does the matching (title, year, type); this only builds the name a host download is saved under.
 */
export interface TmdbTitleData {
  title?: string;
  name?: string;
  release_date?: string;
  first_air_date?: string;
}

/** "Title (Year)" for a movie, "Title - S01E02" for an episode. Null when the answer has no title. */
export function titleFromTmdb(
  data: TmdbTitleData | null | undefined,
  type: "movie" | "tv",
  season?: number,
  episode?: number,
): { base: string; year?: number } | null {
  const title = (data?.title ?? data?.name ?? "").trim();
  if (!title) return null;
  const year = Number((data?.release_date ?? data?.first_air_date ?? "").slice(0, 4)) || undefined;
  if (type === "tv" && season !== undefined) {
    return { base: `${title} - S${String(season).padStart(2, "0")}E${String(episode ?? 1).padStart(2, "0")}` };
  }
  return { base: year ? `${title} (${year})` : title, year: type === "movie" ? year : undefined };
}
