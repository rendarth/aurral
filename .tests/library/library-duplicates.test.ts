import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "vite-plus/test";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  { resolveDownloadRoot },
  duplicatesService,
  { default: duplicatesRoute },
] = await setupIsolatedBackend(
  "library-duplicates",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/services/libraryFiles/duplicates.ts"),
  () => import("../../backend/routes/library/handlers/duplicates.ts"),
);

beforeAll(() => resetDatabase(db));
afterAll(() => cleanupIsolatedState(isolatedState));

const root = resolveDownloadRoot();
const outside = mkdtemp(path.join(tmpdir(), "aurral-duplicates-outside-"));

async function touch(filePath: string, bytes = 16) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, Buffer.alloc(bytes, 1));
  return filePath;
}

function insertTrack(title: string, artist: string) {
  return db
    .prepare<[string, string, string, number, number], { id: number }>(
      `INSERT INTO library_tracks (identity_key, title, artist_name, monitored, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?) RETURNING id`,
    )
    .get(`dup:${title}:${artist}:${Math.random()}`, title, artist, Date.now(), Date.now())!.id;
}

function insertAlbum(title: string, artist: string) {
  const artistId = db
    .prepare<[string, string, number, number], { id: number }>(
      `INSERT INTO library_artists (identity_key, name, created_at, updated_at)
       VALUES (?, ?, ?, ?) RETURNING id`,
    )
    .get(`dup-artist:${artist}:${Math.random()}`, artist, Date.now(), Date.now())!.id;
  return db
    .prepare<[string, number, string, number, number], { id: number }>(
      `INSERT INTO library_albums (identity_key, artist_id, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(`dup-album:${title}:${Math.random()}`, artistId, title, Date.now(), Date.now())!.id;
}

function insertMediaFile(
  trackId: number,
  filePath: string,
  size: number,
  albumId: number | null = null,
) {
  db.prepare(
    `INSERT INTO library_media_files
       (track_id, album_id, source, path, format, size, available, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'mp3', ?, 1, ?, ?)`,
  ).run(
    trackId,
    albumId,
    `dup:${path.basename(filePath)}:${Math.random()}`,
    filePath,
    size,
    Date.now(),
    Date.now(),
  );
}

test("scan groups exact track duplicates, same-title copies, stray filesystem copies, and .cue sheets", async () => {
  const dir = path.join(root, "Artist", "Album");
  const original = await touch(path.join(dir, "01 Song.mp3"), 1000);
  const copy = await touch(path.join(dir, "01 Song (1).mp3"), 2000);
  const stray = await touch(path.join(dir, "01 Song - copy.flac"), 3000);
  const strayA = await touch(path.join(dir, "03 Track.flac"), 3000);
  await touch(path.join(dir, "03 Track (1).flac"), 4000);
  const cue = await touch(path.join(dir, "01 Song.cue"), 40);

  const trackId = insertTrack("Song", "Artist");
  insertMediaFile(trackId, original, 1000);
  insertMediaFile(trackId, copy, 2000);

  const otherTrackId = insertTrack("Song", "Artist");
  const albumId = insertAlbum("Album", "Artist");
  insertMediaFile(otherTrackId, stray, 3000, albumId);
  const thirdTrackId = insertTrack("Song", "Artist");
  insertMediaFile(thirdTrackId, path.join(dir, "02 Song.mp3"), 1500, albumId);

  const result = await duplicatesService.scanLibraryDuplicates({ force: true });

  const byKind = Object.groupBy(result.duplicateGroups, (group) => group.kind);
  const trackGroup = byKind.track?.[0];
  assert.ok(trackGroup, "expected a track duplicate group");
  assert.deepEqual(trackGroup.files.map((file) => file.name).sort(), [
    "01 Song (1).mp3",
    "01 Song.mp3",
  ]);
  assert.ok(trackGroup.files[0]?.suggestedKeep);
  assert.equal(trackGroup.reclaimableBytes > 0, true);

  assert.ok((byKind["album-track"]?.length ?? 0) >= 1, "expected an album-track group");
  const fsGroup = byKind.filesystem?.find((group) => group.files.some((f) => f.path === strayA));
  assert.deepEqual(fsGroup?.files.map((file) => file.name).sort(), [
    "03 Track (1).flac",
    "03 Track.flac",
  ]);
  assert.ok(fsGroup, "expected a filesystem group for the stray copy");

  assert.ok(
    result.cueFiles.some((file) => file.path === cue),
    "expected the .cue sheet to be reported",
  );
  assert.equal(result.summary.cueFileCount >= 1, true);
  assert.equal(result.summary.duplicateFileCount >= 2, true);
});

test("scan does not group a lone file", async () => {
  const lone = await touch(path.join(root, "Artist", "Album", "02 Only.mp3"), 500);
  const result = await duplicatesService.scanLibraryDuplicates({ force: true });
  assert.equal(
    result.duplicateGroups.some((group) => group.files.some((f) => f.path === lone)),
    false,
  );
});

test("delete only removes files inside library folders of allowed types and cleans up DB rows", async () => {
  const dir = path.join(root, "Artist", "Album");
  const keep = await touch(path.join(dir, "01 Song.mp3"), 1000);
  const doomed = await touch(path.join(dir, "01 Song (1).mp3"), 2000);
  const outsideFile = await touch(path.join(await outside, "outside.mp3"));
  const readOnlyFolder = await mkdtemp(path.join(tmpdir(), "aurral-duplicates-readonly-"));
  const readOnlyFile = await touch(path.join(readOnlyFolder, "read-only.mp3"));
  const image = await touch(path.join(dir, "cover.jpg"));

  dbOps.setJSONSetting("readOnlyFolders", [readOnlyFolder]);

  try {
    const result = await duplicatesService.deleteLibraryDuplicateFiles([
      doomed,
      outsideFile,
      readOnlyFile,
      image,
      path.join(root, "..", "escape.mp3"),
    ]);

    assert.deepEqual(result.deleted, [path.resolve(doomed)]);
    assert.ok(
      await stat(keep).then(
        () => true,
        () => false,
      ),
      "keep file must survive",
    );
    const reasons = result.failed.map((failure) => failure.reason).join("\n");
    assert.match(reasons, /outside configured library folders/);
    assert.match(reasons, /read-only library folder/);
    assert.match(reasons, /Only audio files and .cue files/);

    const remaining = db
      .prepare<[string], { count: number }>(
        "SELECT COUNT(*) AS count FROM library_media_files WHERE path = ?",
      )
      .get(path.resolve(doomed));
    assert.equal(remaining?.count, 0, "deleted file's DB row should be removed");

    // A .cue file is deletable.
    const cue = await touch(path.join(dir, "01 Song.cue"), 40);
    const cueResult = await duplicatesService.deleteLibraryDuplicateFiles([cue]);
    assert.deepEqual(cueResult.deleted, [path.resolve(cue)]);
    assert.equal(cueResult.freedBytes, 40);
  } finally {
    dbOps.setJSONSetting("readOnlyFolders", []);
    await rm(await outside, { recursive: true, force: true });
    await rm(readOnlyFolder, { recursive: true, force: true });
  }
});

test("duplicates endpoints require an admin session", async () => {
  const user = testUser(21);
  const admin = testUser(1, { role: "admin" });

  const userApp = signedInAs(user)
    .route("/", duplicatesRoute)
    .get("/library/duplicates", (c) => c.text("ok"))
    .get("/library/duplicates/status", (c) => c.text("ok"))
    .post("/library/duplicates/delete", (c) => c.text("ok"));

  assert.equal((await userApp.request("/library/duplicates")).status, 403);
  assert.equal((await userApp.request("/library/duplicates/status")).status, 403);
  assert.equal(
    (await userApp.request("/library/duplicates/delete", { method: "POST" })).status,
    403,
  );

  const anon = signedInAs(undefined)
    .route("/", duplicatesRoute)
    .get("/library/duplicates", (c) => c.text("ok"));
  const anonResponse = await anon.request("/library/duplicates");
  assert.equal(((await anonResponse.json()) as { code?: string }).code, "AUTH_REQUIRED");

  const adminApp = signedInAs(admin)
    .route("/", duplicatesRoute)
    .get("/library/duplicates", (c) => c.text("ok"));
  assert.equal((await adminApp.request("/library/duplicates")).status, 200);
});
