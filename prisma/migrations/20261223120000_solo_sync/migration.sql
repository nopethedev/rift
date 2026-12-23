-- CreateTable
CREATE TABLE "SoloLibrary" (
    "profileId" TEXT NOT NULL PRIMARY KEY,
    "version" INTEGER NOT NULL DEFAULT 0,
    "data" TEXT NOT NULL,
    "seen" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SoloLibrary_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ExternalProgress" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "profileId" TEXT NOT NULL,
    "tmdbId" INTEGER NOT NULL,
    "mediaType" TEXT NOT NULL,
    "season" INTEGER NOT NULL DEFAULT 0,
    "episode" INTEGER NOT NULL DEFAULT 0,
    "title" TEXT NOT NULL,
    "posterPath" TEXT,
    "episodeName" TEXT,
    "positionSec" REAL NOT NULL DEFAULT 0,
    "durationSec" REAL NOT NULL DEFAULT 0,
    "completed" BOOLEAN NOT NULL DEFAULT false,
    "hidden" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ExternalProgress_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- AlterTable
ALTER TABLE "Session" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'web';

-- CreateIndex
CREATE INDEX "ExternalProgress_profileId_updatedAt_idx" ON "ExternalProgress"("profileId", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalProgress_profileId_mediaType_tmdbId_season_episode_key" ON "ExternalProgress"("profileId", "mediaType", "tmdbId", "season", "episode");

