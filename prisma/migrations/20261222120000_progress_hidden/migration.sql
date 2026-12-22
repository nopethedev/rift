-- "Remove from Continue Watching": hides the title from the row but keeps the resume position and watched episodes.
ALTER TABLE "WatchProgress" ADD COLUMN "hidden" BOOLEAN NOT NULL DEFAULT false;
