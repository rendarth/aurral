import { requireFixture } from "./fixtures.ts";
import { localDownloadWorker } from "../download/fixtures.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DownloadJob } from "../../backend/services/downloadJobs/downloadTracker.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { VARIOUS_ARTISTS_MBID } from "../../lib/artistCredit.ts";
import { parseM3u } from "../../lib/m3u.ts";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  state,
  { db },
  { dbOps, userOps },
  config,
  { downloadTracker },
  { playlistManager },
  operations,
  { downloadWorker },
  { scanMusicRoot },
  { getLibrary },
  { keepInLibrary, linkTracksToLibrary, releaseLibraryJobs },
  subsonic,
  { requestLibraryTrack },
  { normalizePlaylistTrack },
  { api },
  { playlistOperationQueue },
  { addStaticPlaylistMember },
  { addDiscoveryFeedback },
  { enrichStaticPlaylistMbids },
  { queueQualityUpgrade, runQualityUpgradeCheck },
  { finalizeQualityUpgradeSuccess },
  { followChangedLibraryFiles, repairReusableTrackLinks, reuseTrackForPlaylist },
  { decorateJobQuality },
  { scanConfiguredLibrary },
  { adoptLibraryFileIdentity },
  { libraryManager },
  { findAlbumJobs },
] = await setupIsolatedBackend(
  "playlist-library",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
  () => import("../../backend/services/playlists/playlistLibrary.ts"),
  () => import("../../backend/services/subsonicLibraryService.ts"),
  () => import("../../backend/services/libraryTrackRequests.ts"),
  () => import("../../backend/services/playlists/playlistTracks.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/playlists/playlistOperationQueue.ts"),
  () => import("../../backend/services/playlists/playlistMembers.ts"),
  () => import("../../backend/services/discovery/feedback.ts"),
  () => import("../../backend/services/playlistMbidEnrichmentService.ts"),
  () => import("../../backend/services/qualityProfileService.ts"),
  () => import("../../backend/services/qualityUpgradeOutcome.ts"),
  () => import("../../backend/services/downloadJobs/fileReuse.ts"),
  () => import("../../backend/services/qualityProfile.ts"),
  () => import("../../backend/services/libraryIndexService.ts"),
  () => import("../../backend/services/libraryFiles/fileIdentity.ts"),
  () => import("../../backend/services/libraryManager.ts"),
  () => import("../../backend/services/albumJobs.ts"),
);
beforeEach(() => {
  resetDatabase(db);
  config.invalidateFlowPlaylistConfigCache();
  downloadTracker.clearAll();
  dbOps.updateSettings({ integrations: {}, flows: [], staticPlaylists: [] });
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => null);
  vi.spyOn(playlistManager, "scheduleScanLibrary").mockImplementation(() => 1);
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
});
afterAll(() => cleanupIsolatedState(state));

type Track = { artistName: string; albumName: string; trackName: string };
type LibraryFile = Track & { albumArtist?: string; tags?: Record<string, string> };

const synced = {
  provider: "spotify-playlist",
  externalId: "synced",
  syncEnabled: true,
  syncIntervalHours: 24,
  keepRemovedTracks: false,
};

async function writeAudio({
  artistName,
  albumName,
  trackName,
  albumArtist = artistName,
  tags = {},
}: LibraryFile) {
  const file = path.join(
    requireFixture(process.env.WEEKLY_FLOW_FOLDER),
    albumArtist,
    albumName,
    `${trackName}.flac`,
  );
  const metadata = {
    album_artist: albumArtist,
    artist: artistName,
    album: albumName,
    title: trackName,
    ...tags,
  };
  await fs.mkdir(path.dirname(file), { recursive: true });
  await promisify(execFile)("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=0.1",
    ...Object.entries(metadata).flatMap(([key, value]) => ["-metadata", `${key}=${value}`]),
    file,
  ]);
  return file;
}

const scan = () => scanMusicRoot({ rootPath: process.env.WEEKLY_FLOW_FOLDER, source: "aurral" });

async function addLibraryFile(track: LibraryFile) {
  const file = await writeAudio(track);
  await scan();
  return file;
}

async function assertStillInLibrary(file: string) {
  await fs.access(file);
  await scan();
  assert.ok(
    getLibrary({ availableOnly: true }).tracks.some((track) =>
      track.files.some((media) => media.path === file),
    ),
    "the Library must still have the file",
  );
}

async function createPlaylist(
  tracks: (Omit<Track, "albumName"> & ({ albumName: string | null } | { path: string }))[],
  extra: {
    name?: string;
    playlistId?: string;
    importSource?: typeof synced;
    downloadMissing?: boolean;
  } = {},
) {
  const result = await operations.processPlaylistOperation({
    kind: "static-playlist-create",
    name: "From the Library",
    tracks,
    ...extra,
  });
  assert.ok(result && typeof result === "object" && "playlist" in result);
  const playlist = requireFixture(result.playlist);
  const jobFor = (track: { trackName: string }) =>
    requireFixture(
      downloadTracker.getJob(
        requireFixture(config.flowPlaylistConfig.getStaticPlaylist(playlist.id)).tracks.find(
          (entry) => entry.trackName === track.trackName,
        )?.canonicalJobId,
      ),
    );
  return { playlist, jobFor };
}

async function finishDownload(job: DownloadJob, tags: LibraryFile["tags"] = {}) {
  downloadTracker.setDownloading(job.id);
  const file = await writeAudio({ ...job, albumName: requireFixture(job.albumName), tags });
  downloadTracker.setDone(job.id, file, job.albumName);
  await scan();
  return file;
}

const dropAllUpstream = (playlistId: string) =>
  operations.processPlaylistOperation({
    kind: "static-playlist-update",
    playlistId,
    tracks: [],
    hasTracksUpdate: true,
    hasImportSourceUpdate: true,
    importSource: { lastSyncAt: Date.now() },
    mergeImportSource: true,
  });

test("a playlist adds its tracks to the Library and deleting it keeps every file", async () => {
  const reused = { artistName: "Reuse Band", albumName: "Reuse Record", trackName: "Already Here" };
  const fetched = { artistName: "Fresh Band", albumName: "Fresh Record", trackName: "Fetched" };
  const compiled = {
    artistName: "Guest Band",
    albumName: "Various Hits",
    trackName: "On The Compilation",
    artistMbid: VARIOUS_ARTISTS_MBID,
    albumMbid: "33333333-3333-4333-8333-333333333333",
    trackMbid: "44444444-4444-4444-8444-444444444444",
  };
  const libraryFile = await addLibraryFile(reused);
  const compilationFile = await addLibraryFile({
    ...compiled,
    albumArtist: "Various Artists",
    tags: {
      MUSICBRAINZ_RELEASEGROUPID: compiled.albumMbid,
      MUSICBRAINZ_TRACKID: compiled.trackMbid,
    },
  });
  const { playlist, jobFor } = await createPlaylist([reused, fetched, compiled]);
  assert.equal(jobFor(reused).playlistType, "library");
  assert.equal(jobFor(reused).finalPath, libraryFile);
  assert.equal(jobFor(reused).startedByPlaylist, null);
  assert.equal(jobFor(compiled).status, "done");
  assert.equal(jobFor(compiled).finalPath, compilationFile);
  assert.equal(jobFor(fetched).playlistType, "library");
  assert.equal(jobFor(fetched).startedByPlaylist, playlist.id);
  const fetchedFile = await finishDownload(jobFor(fetched));

  await operations.processPlaylistOperation({
    kind: "static-playlist-delete",
    playlistId: playlist.id,
  });

  assert.equal(config.flowPlaylistConfig.getStaticPlaylist(playlist.id), null);
  await assertStillInLibrary(libraryFile);
  await assertStillInLibrary(compilationFile);
  await assertStillInLibrary(fetchedFile);
});

test("a playlist that skips downloads reuses Library files and saves the rest", async () => {
  const reused = { artistName: "Reuse Band", albumName: "Only Local", trackName: "On Disk" };
  const missing = { artistName: "Fresh Band", albumName: "Not Here", trackName: "Elsewhere" };
  const libraryFile = await addLibraryFile(reused);
  const { jobFor } = await createPlaylist([reused, missing], { downloadMissing: false });

  assert.equal(jobFor(reused).status, "done");
  assert.equal(jobFor(reused).finalPath, libraryFile);
  assert.equal(jobFor(missing).status, "saved");

  await requestLibraryTrack(missing);

  assert.equal(jobFor(missing).status, "pending");
});

test("a playlist edit links a new Library track when a track no longer matches its download", async () => {
  const studio = {
    artistName: "Band",
    albumName: "Record",
    trackName: "Song",
    trackMbid: "11111111-1111-4111-8111-111111111111",
  };
  const renamed = { artistName: "Band", albumName: "Record", trackName: "Other Song" };
  const { playlist, jobFor } = await createPlaylist([studio]);
  const studioJob = jobFor(studio).id;
  const live = { ...studio, albumName: "Live", trackMbid: "22222222-2222-4222-8222-222222222222" };
  const other = await createPlaylist([live], { name: "Live set" });
  assert.notEqual(other.jobFor(live).id, studioJob);

  await operations.processPlaylistOperation({
    kind: "static-playlist-update",
    playlistId: playlist.id,
    tracks: [{ ...renamed, canonicalJobId: studioJob }],
    hasTracksUpdate: true,
  });

  assert.notEqual(jobFor(renamed).id, studioJob);
});

test("a playlist edit that cannot be saved leaves no new downloads behind", async () => {
  const kept = { artistName: "Band", albumName: "Record", trackName: "Kept" };
  const added = { artistName: "Band", albumName: "Record", trackName: "Added" };
  const { playlist } = await createPlaylist([kept]);
  const before = downloadTracker.getAll().length;
  vi.spyOn(config.flowPlaylistConfig, "updateStaticPlaylist").mockImplementation(() => {
    throw new Error("Settings are read-only");
  });

  await assert.rejects(
    operations.processPlaylistOperation({
      kind: "static-playlist-update",
      playlistId: playlist.id,
      tracks: [kept, added],
      hasTracksUpdate: true,
    }),
    /Settings are read-only/,
  );

  assert.equal(downloadTracker.getAll().length, before);
});

test("an import queues its downloads only once its playlist is saved, and a retry reuses what a dead attempt left", async () => {
  const tracks = ["One", "Two"].map((trackName) => ({
    artistName: "Band",
    albumName: "Record",
    trackName,
  }));
  await linkTracksToLibrary(
    tracks.map((track) => requireFixture(normalizePlaylistTrack(track))),
    { startedByPlaylist: "retried-import" },
  );
  const staged = new Map(downloadTracker.getAll().map((job) => [job.trackName, job.id]));
  const save = config.flowPlaylistConfig.createStaticPlaylist.bind(config.flowPlaylistConfig);
  let queuedBeforeSave: number | null = null;
  vi.spyOn(config.flowPlaylistConfig, "createStaticPlaylist").mockImplementation((input) => {
    queuedBeforeSave = downloadTracker.getByStatus("pending").length;
    return save(input);
  });

  const { jobFor } = await createPlaylist(tracks, { playlistId: "retried-import" });

  assert.equal(queuedBeforeSave, 0);
  assert.deepEqual(
    tracks.map((track) => [jobFor(track).id, jobFor(track).status]),
    tracks.map((track) => [staged.get(track.trackName), "pending"]),
  );
});

test("a playlist save that dies while queueing its downloads keeps neither the save nor new jobs", async () => {
  const failNextQueue = () =>
    vi.spyOn(downloadTracker, "setPending").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
  const track = (trackName: string) => ({ artistName: "Band", albumName: "Record", trackName });

  const setPending = downloadTracker.setPending.bind(downloadTracker);
  vi.spyOn(downloadTracker, "setPending")
    .mockImplementationOnce(setPending)
    .mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
  await assert.rejects(
    createPlaylist([track("One"), track("Two")], { playlistId: "half-queued" }),
    /locked/,
  );
  assert.equal(config.flowPlaylistConfig.getStaticPlaylist("half-queued"), null);
  assert.deepEqual(downloadTracker.getAll(), []);

  const { playlist } = await createPlaylist([track("One")]);
  failNextQueue();
  await assert.rejects(
    operations.processPlaylistOperation({
      kind: "static-playlist-append-tracks",
      playlistId: playlist.id,
      tracks: [track("Two")],
    }),
    /locked/,
  );
  assert.equal(config.flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks.length, 1);
  assert.equal(downloadTracker.getAll().length, 1);
});

test("an import that fails while linking its tracks leaves no new downloads behind", async () => {
  const addJob = downloadTracker.addJob.bind(downloadTracker);
  vi.spyOn(downloadTracker, "addJob")
    .mockImplementationOnce(addJob)
    .mockImplementationOnce(() => {
      throw new Error("database is locked");
    });

  await assert.rejects(
    createPlaylist(
      ["One", "Two"].map((trackName) => ({ artistName: "Band", albumName: "Record", trackName })),
    ),
    /database is locked/,
  );

  assert.deepEqual(downloadTracker.getAll(), []);
});

test("an imported track links the Library file at its path even when its names differ", async () => {
  const libraryFile = await addLibraryFile({
    artistName: "N.E.R.D",
    albumName: "Fly or Die",
    trackName: "Thrasher",
  });
  const { jobFor } = await createPlaylist([
    { artistName: "N.E.R.D.", trackName: "Thrasher", path: libraryFile },
  ]);
  const job = jobFor({ trackName: "Thrasher" });

  assert.equal(job.status, "done");
  assert.equal(job.finalPath, libraryFile);
  assert.equal(job.artistName, "N.E.R.D");
  assert.equal(job.albumName, "Fly or Die");
  assert.equal(job.qualityTier, "flac-standard");
});

const studioId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";
const recordingTag = (id: string) => ({ MUSICBRAINZ_TRACKID: id });
const hill = {
  artistName: "Kate Bush",
  albumName: "Hounds of Love",
  trackName: "Running Up That Hill (A Deal With God)",
};
const cloudbusting = { ...hill, trackName: "Cloudbusting" };
const blueChristmas = {
  artistName: "Megan Moroney",
  albumName: "Blue Christmas ...duh",
  trackName: "Blue Christmas",
};
const getLucky = { artistName: "Daft Punk", albumName: "Hits", trackName: "Get Lucky" };
const onAnotherAlbum = { albumName: "Music of the Millennium II" };
const navidromeExport = (folder: string) =>
  requireFixture(
    parseM3u(
      `#EXTM3U\n#PLAYLIST:Mix\n#EXTINF:301,${hill.artistName} - ${hill.trackName}\n/music/${folder}/01 - Song.flac\n`,
    ).tracks[0],
  );

type ListedTrack = Track & {
  trackMbid?: string;
  albumMbid?: string;
  durationMs?: number | null;
};
const copies: {
  name: string;
  copy: LibraryFile & { lengthMs?: number; secondaryTypes?: string[]; fileName?: string };
  entry: Omit<ListedTrack, "albumName"> & { albumName: string | null };
  links: boolean;
}[] = [
  {
    name: "on another album",
    copy: { ...hill, lengthMs: 301_000 },
    entry: { ...hill, ...onAnotherAlbum, durationMs: 293_000 },
    links: true,
  },
  {
    name: "on another album with the same recording",
    copy: { ...hill, trackName: "Running Up That Hill", tags: recordingTag(studioId) },
    entry: { ...hill, ...onAnotherAlbum, trackMbid: studioId },
    links: true,
  },
  {
    name: "without the IDs the playlist has",
    copy: hill,
    entry: { ...hill, trackMbid: studioId, albumMbid: otherId },
    links: true,
  },
  {
    name: "on the artist's best-of",
    copy: { ...blueChristmas, albumName: "Best Of" },
    entry: blueChristmas,
    links: true,
  },
  {
    name: "on a compilation",
    copy: { ...blueChristmas, albumName: "Country Christmas", albumArtist: "Various Artists" },
    entry: blueChristmas,
    links: true,
  },
  {
    name: "on the compilation the playlist names",
    copy: { ...blueChristmas, albumName: "Country Christmas", albumArtist: "Various Artists" },
    entry: { ...blueChristmas, albumName: "Country Christmas" },
    links: true,
  },
  {
    name: "credited with a featured artist",
    copy: { ...getLucky, artistName: "Daft Punk feat. Pharrell", albumArtist: "Daft Punk" },
    entry: { ...getLucky, albumName: "Summer Songs" },
    links: true,
  },
  {
    name: "a Navidrome export names by its year folder",
    copy: { ...hill, lengthMs: 301_200 },
    entry: navidromeExport("Kate Bush/1985 - Hounds of Love"),
    links: true,
  },
  {
    name: "a Navidrome export names by its disc folder",
    copy: { ...hill, lengthMs: 301_200 },
    entry: navidromeExport("Kate Bush/Hounds of Love/CD1"),
    links: true,
  },
  {
    name: "titled as live",
    copy: { ...cloudbusting, trackName: "Cloudbusting (Live)" },
    entry: { ...cloudbusting, ...onAnotherAlbum },
    links: false,
  },
  {
    name: "named as live only by its file",
    copy: { ...cloudbusting, fileName: "01 - Cloudbusting (Live).flac" },
    entry: { ...cloudbusting, ...onAnotherAlbum },
    links: false,
  },
  {
    name: "in a live album's folder",
    copy: { ...cloudbusting, fileName: "../Live at Wembley/01 - Cloudbusting.flac" },
    entry: { ...cloudbusting, ...onAnotherAlbum },
    links: false,
  },
  {
    name: "whose file names the same version",
    copy: { ...cloudbusting, fileName: "01 - Cloudbusting (2018 Remaster).flac" },
    entry: { ...cloudbusting, ...onAnotherAlbum },
    links: true,
  },
  {
    name: "titled as a remix",
    copy: { ...hill, trackName: "Running Up That Hill (2012 Remix)" },
    entry: { ...hill, ...onAnotherAlbum },
    links: false,
  },
  {
    name: "on an album named as live",
    copy: { ...hill, albumName: "Live at Hammersmith" },
    entry: hill,
    links: false,
  },
  {
    name: "on an album MusicBrainz calls live",
    copy: { ...hill, albumName: "Before the Dawn", secondaryTypes: ["Live"] },
    entry: hill,
    links: false,
  },
  {
    name: "from the studio when the playlist wants it live",
    copy: hill,
    entry: { ...hill, albumName: "Live at Hammersmith" },
    links: false,
  },
  {
    name: "of another length",
    copy: { ...hill, albumName: "Before the Dawn", lengthMs: 336_000 },
    entry: { ...hill, durationMs: 301_000 },
    links: false,
  },
  {
    name: "of another recording",
    copy: { ...hill, tags: recordingTag(studioId) },
    entry: { ...hill, ...onAnotherAlbum, trackMbid: otherId },
    links: false,
  },
  {
    name: "by another artist",
    copy: { ...hill, artistName: "Placebo", albumName: "Covers" },
    entry: hill,
    links: false,
  },
  {
    name: "by another artist on a compilation",
    copy: { ...hill, artistName: "Placebo", albumName: "Hits", albumArtist: "Various Artists" },
    entry: hill,
    links: false,
  },
  {
    name: "by a similarly named artist on the artist's own album",
    copy: { ...hill, artistName: "Kate Nash", albumName: "Split", albumArtist: "Kate Bush" },
    entry: hill,
    links: false,
  },
];

for (const { name, copy, entry, links } of copies) {
  test(`a playlist track ${links ? "uses" : "does not use"} a Library copy ${name}`, async () => {
    await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
    const file = await writeAudio(copy);
    const indexed = path.join(path.dirname(file), copy.fileName ?? "audio.flac");
    await fs.mkdir(path.dirname(indexed), { recursive: true });
    await fs.rename(file, indexed);
    await scan();
    db.prepare("UPDATE library_media_files SET duration_ms = ?").run(copy.lengthMs ?? null);
    db.prepare("UPDATE library_albums SET metadata_json = ?").run(
      JSON.stringify({ secondaryTypes: copy.secondaryTypes ?? [] }),
    );

    const { playlist, jobFor } = await createPlaylist([entry]);

    const job = jobFor(entry);
    assert.equal(job.status, links ? "done" : "pending");
    assert.equal(job.finalPath ?? null, links ? indexed : null);
    if (!links) return;
    assert.equal(job.albumName, entry.albumName);
    assert.equal(job.trackMbid, entry.trackMbid ?? null);
    assert.equal(job.reusedLibraryFile, true);
    assert.equal(job.libraryCopy, true);
    assert.equal(decorateJobQuality(job).qualityState === "external", false);
    const [stored] = requireFixture(
      config.flowPlaylistConfig.getStaticPlaylist(playlist.id),
    ).tracks;
    assert.equal(stored?.albumName, entry.albumName);
  });
}

test("a playlist keeps a Library copy on another album through syncs and drops it without its file", async () => {
  const entry = { ...hill, ...onAnotherAlbum, albumMbid: otherId };
  const file = await addLibraryFile({ ...hill, tags: recordingTag(studioId) });
  const { playlist, jobFor } = await createPlaylist([entry], { importSource: synced });
  const job = jobFor(entry);
  assert.equal(job.finalPath, file);
  assert.deepEqual([job.albumName, job.albumMbid, job.trackMbid], [entry.albumName, otherId, null]);

  await operations.processPlaylistOperation({
    kind: "static-playlist-update",
    playlistId: playlist.id,
    tracks: [entry],
    hasTracksUpdate: true,
    mergeImportSource: true,
  });
  assert.equal(jobFor(entry).id, job.id);
  assert.equal(downloadTracker.getAll().length, 1);

  await dropAllUpstream(playlist.id);
  await assertStillInLibrary(file);
});

const secondEntries: {
  name: string;
  first: { trackMbid?: string };
  second: { trackMbid?: string; albumName?: string };
  shares?: boolean;
  references?: boolean;
}[] = [
  {
    name: "another recording that names its job",
    first: { trackMbid: studioId },
    second: { trackMbid: otherId },
    references: true,
  },
  {
    name: "another version that names its job",
    first: {},
    second: { albumName: "Live at Hammersmith" },
    references: true,
  },
  { name: "another recording", first: { trackMbid: studioId }, second: { trackMbid: otherId } },
  { name: "another version", first: {}, second: { albumName: "Live at Hammersmith" } },
  { name: "the same recording", first: { trackMbid: studioId }, second: {}, shares: true },
];

for (const { name, first, second, shares = false, references = false } of secondEntries) {
  test(`a Library copy ${shares ? "serves" : "does not serve"} a second entry of ${name}`, async () => {
    await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
    const file = await addLibraryFile(cloudbusting);
    const linked = await createPlaylist([{ ...cloudbusting, ...onAnotherAlbum, ...first }]);
    const job = linked.jobFor(cloudbusting);
    assert.equal(job.finalPath, file);
    assert.equal(job.trackMbid, first.trackMbid ?? null);

    const entry = {
      ...cloudbusting,
      albumName: "Other Hits",
      ...first,
      ...second,
      ...(references && { canonicalJobId: job.id }),
    };
    const other = (await createPlaylist([entry], { name: "Second" })).jobFor(entry);

    assert.equal(other.id === job.id, shares);
    assert.equal(other.status, shares ? "done" : "pending");
  });
}

test("a Library copy linked by an entry without a recording serves only the first one named", async () => {
  await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
  await addLibraryFile(cloudbusting);
  const entry = { ...cloudbusting, ...onAnotherAlbum };
  const first = (await createPlaylist([entry])).jobFor(entry);
  assert.deepEqual([first.status, first.libraryCopy], ["done", true]);

  const named = [studioId, otherId].map((trackMbid) => ({ ...entry, trackMbid }));
  const { playlist } = await createPlaylist(named, { name: "Named" });
  const jobs = config.flowPlaylistConfig
    .getStaticPlaylist(playlist.id)!
    .tracks.map((track) => requireFixture(downloadTracker.getJob(track.canonicalJobId)));
  const states = [
    [true, "done", true, studioId],
    [false, "pending", false, otherId],
  ];
  const linked = () =>
    jobs.map(({ id }) => {
      const { status, libraryCopy, trackMbid } = requireFixture(downloadTracker.getJob(id));
      return [id === first.id, status, libraryCopy, trackMbid];
    });
  assert.deepEqual(linked(), states);

  await createPlaylist(named, { name: "Named again" });
  assert.deepEqual(linked(), states);
});

for (const source of ["a sync", "metadata"]) {
  test(`a Library copy serves only the recording ${source} names for its entry`, async () => {
    await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
    await addLibraryFile(cloudbusting);
    const entry = { ...cloudbusting, ...onAnotherAlbum };
    const { playlist, jobFor } = await createPlaylist([entry], { importSource: synced });
    const job = jobFor(entry);
    const syncTo = (trackMbid: string) =>
      operations.processPlaylistOperation({
        kind: "static-playlist-update",
        playlistId: playlist.id,
        tracks: [{ ...entry, trackMbid }],
        hasTracksUpdate: true,
        mergeImportSource: true,
      });
    if (source === "a sync") await syncTo(studioId);
    else {
      const shared = await createPlaylist([entry], { name: "Shared" });
      const enrich = (playlistId: string, trackMbid: string) =>
        enrichStaticPlaylistMbids(playlistId, {
          resolveTrackContext: async (track) => ({ ...track, trackMbid }) as never,
        });
      await enrich(playlist.id, studioId);
      await enrich(shared.playlist.id, otherId);
      const [sharedEntry] = config.flowPlaylistConfig.getStaticPlaylist(shared.playlist.id)!.tracks;
      assert.deepEqual([sharedEntry?.canonicalJobId, sharedEntry?.trackMbid], [job.id, studioId]);
    }
    assert.equal(jobFor(entry).id, job.id);

    const other = { ...entry, trackMbid: otherId, canonicalJobId: job.id };
    const second = await createPlaylist([other], { name: "Second" });
    assert.notEqual(second.jobFor(other).id, job.id);

    await syncTo(otherId);
    assert.notEqual(jobFor(entry).id, job.id);
  });
}

test("an entry that shares a Library copy leaves it when its source names another recording", async () => {
  await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
  await addLibraryFile(cloudbusting);
  const entry = { ...cloudbusting, ...onAnotherAlbum };
  const named = { ...entry, trackMbid: studioId };
  const first = await createPlaylist([named]);
  const { playlist, jobFor } = await createPlaylist([entry], {
    name: "Second",
    importSource: synced,
  });
  const jobId = first.jobFor(named).id;
  assert.equal(jobFor(entry).id, jobId);

  await operations.processPlaylistOperation({
    kind: "static-playlist-update",
    playlistId: playlist.id,
    tracks: [{ ...entry, trackMbid: otherId }],
    hasTracksUpdate: true,
    mergeImportSource: true,
  });
  assert.notEqual(jobFor(entry).id, jobId);

  downloadTracker.updateMetadata(jobId, { trackMbid: null });
  const other = { ...entry, trackMbid: otherId, canonicalJobId: jobId };
  const third = (await createPlaylist([other], { name: "After an outage" })).jobFor(other);
  assert.notEqual(third.id, jobId);
  const renamed = { ...other, artistName: "Kate Bush & Friends", canonicalJobId: undefined };
  const fourth = await createPlaylist([renamed], { name: "Another credit" });
  assert.equal(fourth.jobFor(renamed).status, "pending");
});

test("a sync that names recordings for a Library copy gives each recording its own job", async () => {
  await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
  await addLibraryFile(cloudbusting);
  const entries = ["Hits", "Other Hits"].map((albumName) => ({ ...cloudbusting, albumName }));
  const syncTo = async (playlistId: string, tracks: object[]) => {
    await operations.processPlaylistOperation({
      kind: "static-playlist-update",
      playlistId,
      tracks,
      hasTracksUpdate: true,
      mergeImportSource: true,
    });
    return config.flowPlaylistConfig
      .getStaticPlaylist(playlistId)!
      .tracks.map(({ canonicalJobId }) => canonicalJobId);
  };
  const named = entries.map((entry, index) => ({
    ...entry,
    trackMbid: index ? otherId : studioId,
  }));
  for (const [name, start] of [
    ["One", entries.slice(0, 1)],
    ["Both", entries],
  ] as const) {
    db.prepare("DELETE FROM download_jobs").run();
    const { playlist, jobFor } = await createPlaylist([...start], { name, importSource: synced });
    const jobId = jobFor(cloudbusting).id;
    const ids = await syncTo(playlist.id, named);
    assert.equal(ids[0], jobId);
    assert.notEqual(ids[1], jobId);
  }

  db.prepare("DELETE FROM download_jobs").run();
  const linked = await linkBesideAnotherRecording(undefined);
  const searched = { ...linked.entry, trackMbid: studioId };
  downloadTracker.setPending(linked.job.id);
  assert.deepEqual(await syncTo(linked.playlist.id, [searched]), [linked.job.id]);

  db.prepare("DELETE FROM download_jobs").run();
  const wrong = await linkBesideAnotherRecording(undefined);
  const [moved] = await syncTo(wrong.playlist.id, [{ ...wrong.entry, trackMbid: otherId }]);
  assert.notEqual(moved, wrong.job.id);
});

test("a Library copy gives way to the file on the album its playlist names", async () => {
  for (const restored of [false, true]) {
    await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
    db.prepare("DELETE FROM download_jobs").run();
    const copy = await addLibraryFile({ ...cloudbusting, albumName: "Hits", albumArtist: "VA" });
    const { jobFor } = await createPlaylist([cloudbusting], { name: `Own ${restored}` });
    const { id, libraryCopy, finalPath } = jobFor(cloudbusting);
    assert.deepEqual([libraryCopy, finalPath], [true, copy]);
    const own = await addLibraryFile(cloudbusting);
    if (restored) {
      await fs.rm(copy);
      await scan();
      await followChangedLibraryFiles([copy]);
    } else {
      downloadTracker.setPending(id);
      await processJob(id);
    }
    const job = requireFixture(downloadTracker.getJob(id));
    assert.deepEqual([job.finalPath, job.libraryCopy], [own, false]);

    await addLibraryFile({ ...cloudbusting, albumName: "Hits", albumArtist: "VA" });
    await fs.rm(own);
    await scan();
    await followChangedLibraryFiles([own]);
    assert.equal(downloadTracker.getJob(id)?.finalPath, own, "only a link moves to another album");
  }
});

test("metadata names only a recording that the linked file can serve", async () => {
  const { playlist, job } = await linkBesideAnotherRecording(undefined);
  const enrich = (playlistId: string, recordings: Record<string, string>) =>
    enrichStaticPlaylistMbids(playlistId, {
      resolveTrackContext: async (track) =>
        ({ ...track, trackMbid: recordings[String(track.albumName)] }) as never,
    });
  const recordingsOf = (id: string) =>
    config.flowPlaylistConfig.getStaticPlaylist(id)?.tracks.map(({ trackMbid }) => trackMbid);
  await enrich(playlist.id, { [cloudbusting.albumName]: otherId });
  assert.deepEqual(recordingsOf(playlist.id), [null]);
  assert.equal(downloadTracker.getJob(job.id)?.trackMbid, null);

  await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
  await addLibraryFile(cloudbusting);
  const entries = ["Hits", "Other Hits"].map((albumName) => ({ ...cloudbusting, albumName }));
  const both = await createPlaylist(entries, { name: "Both" });
  await enrich(both.playlist.id, { Hits: studioId, "Other Hits": otherId });
  assert.deepEqual(recordingsOf(both.playlist.id), [studioId, null]);
});

test("a Library copy keeps its own names when the Library reads it again", async () => {
  await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
  const file = await addLibraryFile({
    ...hill,
    trackName: "Untitled",
    tags: { artist: "", album_artist: "", title: "", ...recordingTag(studioId) },
  });
  const names = () =>
    db
      .prepare(
        `SELECT track.title, track.artist_name, artist.name FROM library_media_files AS media
         JOIN library_tracks AS track ON track.id = media.track_id
         JOIN library_albums AS album ON album.id = media.album_id
         JOIN library_artists AS artist ON artist.id = album.artist_id WHERE media.path = ?`,
      )
      .get(file);
  const before = names();
  const entry = {
    ...cloudbusting,
    ...onAnotherAlbum,
    artistName: "Elsewhere",
    trackMbid: studioId,
  };
  const { jobFor } = await createPlaylist([entry]);
  assert.equal(jobFor(entry).finalPath, file);
  assert.deepEqual(
    [jobFor(entry).artistName, jobFor(entry).trackName],
    [entry.artistName, entry.trackName],
  );

  await scanConfiguredLibrary({ force: true });
  assert.deepEqual(names(), before);
  await adoptLibraryFileIdentity(file);
  assert.deepEqual(names(), before);
});

async function linkBesideAnotherRecording(
  trackMbid: string | undefined,
  albumName = cloudbusting.albumName,
) {
  await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
  const hits = { ...cloudbusting, albumName: "Greatest Hits" };
  const other = await addLibraryFile({ ...hits, tags: recordingTag(otherId) });
  await fs.rename(other, `${other}.away`);
  const file = await addLibraryFile({
    ...hits,
    albumArtist: "Various Artists",
    tags: recordingTag(studioId),
  });
  const entry = { ...cloudbusting, albumName, trackMbid };
  const { playlist, jobFor } = await createPlaylist([entry]);
  assert.equal(jobFor(entry).finalPath, file);
  await fs.rename(`${other}.away`, other);
  await scan();
  return { playlist, job: jobFor(entry), file, other, entry };
}

const processJob = (id: string) =>
  localDownloadWorker(downloadWorker).processJob(requireFixture(downloadTracker.getJob(id)));

for (const { named, trackMbid, albumName } of [
  { named: "named by its entry", trackMbid: studioId },
  { named: "named on an album of the same title", trackMbid: studioId, albumName: "Greatest Hits" },
  { named: "not named by its entry", trackMbid: undefined },
]) {
  test(`searching again for a Library copy stays on the recording it asks for, ${named}`, async () => {
    const { playlist, job, file, other, entry } = await linkBesideAnotherRecording(
      trackMbid,
      albumName,
    );
    for (const starred of [false, true]) {
      await operations.processPlaylistOperation({
        kind: "static-playlist-research-track",
        playlistId: playlist.id,
        jobId: job.id,
      });
      await operations.processPlaylistOperation({
        kind: "static-playlist-update",
        playlistId: playlist.id,
        tracks: [entry],
        hasTracksUpdate: true,
        mergeImportSource: true,
      });
      const [kept] = config.flowPlaylistConfig.getStaticPlaylist(playlist.id)!.tracks;
      assert.equal(kept?.canonicalJobId, job.id);
      if (starred) {
        downloadTracker.setPending(job.id, null, { cause: { kind: "request", playlistId: null } });
      }
      await processJob(job.id);
      const relinked = requireFixture(downloadTracker.getJob(job.id));
      assert.ok([file, ...(trackMbid ? [] : [other])].includes(String(relinked.finalPath)));
      assert.equal(relinked.libraryCopy, true);
      assert.equal(relinked.albumName, entry.albumName);
      assert.equal(relinked.trackMbid, trackMbid ?? null);
    }
  });

  test(`a Library copy follows its file, and without one asks for what the playlist asked for, ${named}`, async () => {
    const { job, file, other } = await linkBesideAnotherRecording(trackMbid, albumName);
    const renamed = path.join(path.dirname(file), "07 - Cloudbusting.flac");
    await fs.rename(file, renamed);
    await scan();
    await followChangedLibraryFiles([file, renamed]);
    const followed = requireFixture(downloadTracker.getJob(job.id));
    assert.equal(followed.finalPath, trackMbid ? renamed : other);
    assert.deepEqual([followed.libraryCopy, followed.albumName], [true, job.albumName]);
    if (!trackMbid) return;

    await fs.rm(renamed);
    await scan();
    await followChangedLibraryFiles([renamed]);
    assert.equal(downloadTracker.getJob(job.id)?.finalPath, renamed);
    await repairReusableTrackLinks();
    assert.equal(downloadTracker.getJob(job.id)?.status, "pending");
    await processJob(job.id);
    const request = requireFixture(downloadTracker.getJob(job.id));
    assert.notEqual(request.status, "done");
    assert.deepEqual([request.albumName, request.trackMbid], [job.albumName, studioId]);
  });
}

test("a Library copy that fails still asks for what its playlist asked for", async () => {
  await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
  const file = await addLibraryFile({ ...cloudbusting, tags: recordingTag(studioId) });
  const entry = { ...cloudbusting, ...onAnotherAlbum, trackName: "[unknown]", trackMbid: studioId };
  const job = (await createPlaylist([entry])).jobFor(entry);
  assert.deepEqual([job.finalPath, job.libraryCopy], [file, true]);
  downloadTracker.setPending(job.id);
  await processJob(job.id);
  const failed = requireFixture(downloadTracker.getJob(job.id));
  assert.deepEqual(
    [failed.status, failed.albumName, failed.trackMbid],
    ["failed", entry.albumName, studioId],
  );
});

test("a playlist's download stays while another playlist links it from another album", async () => {
  await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
  const first = await createPlaylist([cloudbusting], { importSource: synced });
  const file = await finishDownload(first.jobFor(cloudbusting), recordingTag(studioId));
  const entry = { ...cloudbusting, ...onAnotherAlbum, artistName: "K. Bush", trackMbid: studioId };
  const second = await createPlaylist([entry], { name: "Second" });
  const linked = second.jobFor(entry);
  assert.notEqual(linked.id, first.jobFor(cloudbusting).id);
  assert.deepEqual([linked.finalPath, linked.libraryCopy], [file, true]);

  await dropAllUpstream(first.playlist.id);
  await operations.processPlaylistOperation({
    kind: "static-playlist-delete",
    playlistId: first.playlist.id,
  });
  await assertStillInLibrary(file);
  assert.equal(second.jobFor(entry).finalPath, file);
});

test("deleting an album leaves a Library copy of its song on another album", async () => {
  await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
  const compilation = { ...cloudbusting, albumName: "Hits", albumArtist: "Various Artists" };
  const file = await addLibraryFile(compilation);
  const { playlist, jobFor } = await createPlaylist([cloudbusting]);
  assert.equal(jobFor(cloudbusting).finalPath, file);
  const own = await addLibraryFile(cloudbusting);
  const albumId = (title: string) =>
    db.prepare<[string], { id: number }>("SELECT id FROM library_albums WHERE title = ?").get(title)
      ?.id;

  await libraryManager.deleteAlbum(albumId(cloudbusting.albumName), true);
  await assert.rejects(fs.access(own));
  await assertStillInLibrary(file);
  assert.equal(jobFor(cloudbusting).finalPath, file);

  await libraryManager.deleteAlbum(albumId(compilation.albumName), false);
  await fs.access(file);
  assert.deepEqual(config.flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks, []);
});

test("an entry that names a file by its path gets its own job beside a Library copy", async () => {
  await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
  const file = await addLibraryFile(cloudbusting);
  const entry = { ...cloudbusting, ...onAnotherAlbum, albumMbid: otherId };
  const linked = await createPlaylist([entry]);
  const job = linked.jobFor(cloudbusting);
  assert.deepEqual([job.libraryCopy, job.albumMbid], [true, otherId]);
  assert.deepEqual(findAlbumJobs([otherId]), []);

  const named = await createPlaylist([{ ...cloudbusting, path: file }], { name: "By path" });
  assert.notEqual(named.jobFor(cloudbusting).id, job.id);
  assert.equal(named.jobFor(cloudbusting).finalPath, file);

  downloadTracker.setPending(job.id);
  assert.deepEqual(
    findAlbumJobs([otherId]).map(({ id }) => id),
    [job.id],
  );
});

test("a playlist row shows a Library copy's own album when the playlist names none", async () => {
  await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
  await addLibraryFile({ ...cloudbusting, albumName: "Hits", albumArtist: "Various Artists" });
  const entry = { ...cloudbusting, albumName: null };
  const { playlist, jobFor } = await createPlaylist([entry]);
  assert.deepEqual([jobFor(entry).libraryCopy, jobFor(entry).albumName], [true, null]);
  const response = await signedInAs({ ...testUser(1), role: "admin" })
    .route("/", api)
    .request(`/playlists/jobs/${playlist.id}`);
  const [row] = (await response.json()) as { albumName: string | null }[];
  assert.equal(row?.albumName, "Hits");
});

test("the album a playlist names never changes its Library copy's file, even one with the same title", async () => {
  await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
  const christmas = { ...blueChristmas, albumName: "Country Christmas" };
  const file = await addLibraryFile({ ...christmas, albumArtist: "Various Artists" });
  const { playlist, jobFor } = await createPlaylist([christmas]);
  assert.equal(jobFor(christmas).status, "done");
  const flow = await reuseTrackForPlaylist(christmas, randomUUID());
  assert.equal(flow.reused, false, "a flow keeps its own album matching");

  await enrichStaticPlaylistMbids(playlist.id, {
    resolveTrackContext: async () => ({
      ...christmas,
      artistMbid: studioId,
      albumMbid: otherId,
      trackMbid: null,
      releaseMbid: null,
      releaseYear: null,
      durationMs: null,
      artistAliases: [],
      recordingMbidAliases: [],
    }),
  });

  const { artistMbid, albumMbid } = jobFor(christmas);
  assert.deepEqual([artistMbid, albumMbid], [studioId, otherId]);
  await scanConfiguredLibrary({ force: true });
  await adoptLibraryFileIdentity(file);
  assert.deepEqual(
    db
      .prepare(
        `SELECT album.release_group_mbid, album.mbid, artist.mbid AS artist
         FROM library_media_files AS media
         JOIN library_albums AS album ON album.id = media.album_id
         JOIN library_artists AS artist ON artist.id = album.artist_id WHERE media.path = ?`,
      )
      .all(file)
      .flatMap((row) => Object.values(row as Record<string, unknown>))
      .filter((id) => id === otherId || id === studioId),
    [],
  );
  assert.equal(
    config.flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks[0]?.albumMbid,
    otherId,
  );
});

test("a playlist's Library copy never lets an upgrade replace the file, and the file keeps its own upgrades", async () => {
  await fs.rm(requireFixture(process.env.WEEKLY_FLOW_FOLDER), { recursive: true, force: true });
  const useSlskd = (enabled: boolean) =>
    dbOps.updateSettings({
      ...dbOps.getSettings(),
      integrations: { slskd: { enabled, url: "http://127.0.0.1:1", apiKey: "key" } },
      qualityProfile: { enabled: ["flac-hires", "flac-standard"], cutoff: "flac-hires" },
    });
  useSlskd(true);
  const entry = { ...cloudbusting, ...onAnotherAlbum };
  const file = await addLibraryFile(cloudbusting);
  const better = await writeAudio({ ...cloudbusting, trackName: "Better" });
  const { playlist, jobFor } = await createPlaylist([entry]);
  const job = jobFor(entry);
  db.prepare("UPDATE library_tracks SET monitored = 0").run();

  const linked = downloadTracker.getJob(job.id);
  const shown = decorateJobQuality(requireFixture(linked));
  assert.equal(shown.qualityOwned, false);
  assert.notEqual(shown.qualityState, "external");
  assert.equal(await queueQualityUpgrade(linked), "ineligible");
  assert.equal(await runQualityUpgradeCheck({ force: true }), 0);
  assert.equal(downloadTracker.addUpgradeJob(linked), null);
  assert.equal(downloadTracker.addReplacementSearchJob(linked), null);
  const manualSearch = await signedInAs({ ...testUser(1), role: "admin" })
    .route("/", api)
    .request(`/playlists/jobs/${job.id}/manual-search/sources?mode=replacement`);
  assert.equal(manualSearch.status, 404);
  await operations.processPlaylistOperation({
    kind: "static-playlist-research-track",
    playlistId: playlist.id,
    jobId: job.id,
  });
  assert.deepEqual(
    downloadTracker.getAll().filter((entry) => entry.upgradeForJobId),
    [],
  );
  assert.equal(downloadTracker.getJob(job.id)?.status, "pending");
  useSlskd(false);
  await localDownloadWorker(downloadWorker).processJob(
    requireFixture(downloadTracker.getJob(job.id)),
  );
  assert.equal(downloadTracker.getJob(job.id)?.finalPath, file);

  useSlskd(true);
  db.prepare("UPDATE library_tracks SET monitored = 1").run();
  assert.equal(await queueQualityUpgrade(downloadTracker.getJob(job.id)), "ineligible");
  assert.equal(await runQualityUpgradeCheck({ force: true }), 1);
  const upgrade = requireFixture(downloadTracker.getAll().find((entry) => entry.upgradeForJobId));
  const own = requireFixture(downloadTracker.getJob(upgrade.upgradeForJobId));
  assert.notEqual(own.id, job.id);
  assert.equal(own.finalPath, file);

  await finalizeQualityUpgradeSuccess({ ...upgrade, upgradeForJobId: job.id }, better, null);
  await fs.access(file);
});

const pinnedAdds = [
  { name: "an add" },
  { name: "a new playlist", create: true },
  { name: "an add by id alone", idOnly: true },
  { name: "an add from one of two albums with the recording", shared: true },
  { name: "an add naming an album without its own file", albumId: 99999 },
  { name: "an add by a member who blocked the artist", blocked: true },
  { name: "an add of a file its download calls something else", jobTitle: "Song (Album Version)" },
];

for (const { name, create, idOnly, shared, albumId, blocked, jobTitle } of pinnedAdds) {
  test(`${name} uses the Library track it names`, async () => {
    const song = { artistName: "Guest Band", trackName: "Song" };
    const tags: Record<string, string> = shared
      ? { MUSICBRAINZ_TRACKID: "11111111-2222-4333-8444-555555555555" }
      : {};
    const compilation = await addLibraryFile({
      ...song,
      albumName: "Various Hits",
      albumArtist: "Various Artists",
      tags,
    });
    const own = await addLibraryFile({ ...song, albumName: "Own Record", tags });
    const [wanted, other] = shared ? [compilation, own] : [own, compilation];
    await createPlaylist([{ ...song, path: other }], { name: "Other copy" });

    if (jobTitle) {
      const job = { ...song, trackName: jobTitle, albumName: "Own Record" };
      const jobId = requireFixture(downloadTracker.addJob(job, "library"));
      downloadTracker.setDone(jobId, wanted, job.albumName);
    }

    const [owner, member] = ["pin-owner", "pin-member"].map((username) =>
      requireFixture(userOps.createUser(username, "hash", "user", { accessPlaylists: true })),
    );
    const playlist = requireFixture(
      config.flowPlaylistConfig.createStaticPlaylist({ name: "Mix", ownerUserId: owner!.id }),
    );
    await addStaticPlaylistMember(playlist.id, "pin-member");
    if (blocked) {
      addDiscoveryFeedback(member!.id, { action: "block_artist", artistName: "Guest Band" });
    }
    const media = requireFixture(
      getLibrary({ availableOnly: true })
        .tracks.flatMap((track) => track.files.map((file) => ({ ...file, trackId: track.id })))
        .find((file) => file.path === wanted),
    );
    const enqueue = vi
      .spyOn(playlistOperationQueue, "enqueuePayload")
      .mockResolvedValue({ queued: true, operationId: 1 });

    const jobsBefore = downloadTracker.getAll().length;
    const response = await signedInAs(requireFixture(blocked ? member : owner))
      .route("/", api)
      .request(`/playlists/static-playlists${create ? "" : `/${playlist.id}/tracks`}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(create && { name: "Created" }),
          tracks: [
            {
              ...(!idOnly && song),
              libraryTrackId: media.trackId,
              libraryAlbumId: albumId ?? media.albumId,
            },
          ],
        }),
      });
    assert.equal(response.status, 200);
    assert.equal(downloadTracker.getAll().length, jobsBefore, "the request only queues the add");

    const payload = requireFixture(enqueue.mock.calls.at(-1))[0];
    await operations.processPlaylistOperation(payload);
    const saved = config.flowPlaylistConfig.getStaticPlaylist(String(payload.playlistId));
    const entry = requireFixture(saved?.tracks[0]);
    assert.equal(downloadTracker.getJob(entry.canonicalJobId)?.finalPath, wanted);
    assert.equal(entry.albumName, shared ? "Various Hits" : "Own Record");
  });
}

test("an imported track does not link an indexed file that is gone from disk", async () => {
  const library = { artistName: "Gone Band", albumName: "Gone Record", trackName: "Vanished" };
  const libraryFile = await addLibraryFile(library);
  await fs.rm(libraryFile);
  const { jobFor } = await createPlaylist([{ ...library, path: libraryFile }], {
    downloadMissing: false,
  });

  assert.equal(jobFor(library).status, "saved");
});

test("removing a track cancels its download unless something else wants it", async () => {
  const lonely = { artistName: "Band", albumName: "Record", trackName: "Only Here" };
  const shared = { artistName: "Band", albumName: "Record", trackName: "Also Elsewhere" };
  const requested = { artistName: "Band", albumName: "Record", trackName: "Asked For" };
  const { playlist, jobFor } = await createPlaylist([lonely, shared, requested]);
  const jobs = [lonely, shared, requested].map((track) => jobFor(track).id);
  await createPlaylist([shared], { name: "Other" });
  keepInLibrary(requested);

  for (const jobId of jobs) {
    await operations.processPlaylistOperation({
      kind: "static-playlist-delete-track",
      playlistId: playlist.id,
      jobId,
    });
  }

  assert.equal(downloadTracker.getJob(jobs[0]), null);
  assert.equal(downloadTracker.getJob(jobs[1])?.status, "pending");
  assert.equal(downloadTracker.getJob(jobs[2])?.status, "pending");
  assert.deepEqual(
    requireFixture(config.flowPlaylistConfig.getStaticPlaylist(playlist.id)).tracks,
    [],
  );
});

test("releasing one copy of a doubled track keeps the download the other copy uses", async () => {
  const track = { artistName: "Band", albumName: "Record", trackName: "Twice" };
  const jobId = requireFixture(
    downloadTracker.addJob(track, "library", { startedByPlaylist: "doubled" }),
  );
  config.flowPlaylistConfig.createStaticPlaylist({
    id: "doubled",
    name: "Doubled",
    tracks: [{ ...track, canonicalJobId: jobId, membershipId: "kept" }],
  });

  await releaseLibraryJobs("doubled", [jobId]);

  assert.equal(downloadTracker.getJob(jobId)?.status, "pending");
});

test("a synced playlist that drops a track deletes the file it downloaded only when removed tracks are not kept", async () => {
  const track = { artistName: "Sync Band", albumName: "Rotation", trackName: "Rotated Out" };
  const dropping = await createPlaylist([track], { importSource: synced });
  const droppedFile = await finishDownload(dropping.jobFor(track));
  const droppedJobId = dropping.jobFor(track).id;
  const droppedLyrics = droppedFile.replace(/\.[^.]+$/, ".lrc");
  await fs.writeFile(droppedLyrics, "[00:00.00]la");

  await dropAllUpstream(dropping.playlist.id);

  assert.equal(downloadTracker.getJob(droppedJobId), null);
  await assert.rejects(fs.access(droppedFile), { code: "ENOENT" });
  await assert.rejects(fs.access(droppedLyrics), { code: "ENOENT" });

  const keeping = { artistName: "Sync Band", albumName: "Rotation", trackName: "Kept" };
  const kept = await createPlaylist([keeping], {
    name: "Keeps removed tracks",
    importSource: { ...synced, externalId: "kept", keepRemovedTracks: true },
  });
  const keptFile = await finishDownload(kept.jobFor(keeping));
  await dropAllUpstream(kept.playlist.id);
  await assertStillInLibrary(keptFile);
});

test("a synced playlist that drops a track keeps a file it reused, a favorite, or a past favorite", async () => {
  const reused = { artistName: "Reuse Band", albumName: "Synced Record", trackName: "Dropped" };
  const starred = { artistName: "Star Band", albumName: "Synced Record", trackName: "Loved" };
  const unstarred = {
    artistName: "Star Band",
    albumName: "Synced Record",
    trackName: "Once Loved",
  };
  const libraryFile = await addLibraryFile(reused);
  const { playlist, jobFor } = await createPlaylist([reused, starred, unstarred], {
    importSource: synced,
  });
  const starredFile = await finishDownload(jobFor(starred));
  const unstarredFile = await finishDownload(jobFor(unstarred));
  const { id: userId } = requireFixture(
    db
      .prepare<[], { id: number }>(
        "INSERT INTO users (username, password_hash) VALUES ('fan', 'hash') RETURNING id",
      )
      .get(),
  );
  const user = testUser(userId);
  const songId = (file: string) =>
    subsonic.idFor(
      "song",
      requireFixture(
        db
          .prepare<[string], { identity_key: string }>(
            `SELECT track.identity_key FROM library_media_files AS media
             JOIN library_tracks AS track ON track.id = media.track_id WHERE media.path = ?`,
          )
          .get(file),
      ).identity_key,
    );
  assert.equal(await subsonic.starMany(user, [songId(starredFile), songId(unstarredFile)]), true);
  subsonic.unstarMany(user, [songId(unstarredFile)]);

  await dropAllUpstream(playlist.id);

  await assertStillInLibrary(libraryFile);
  await assertStillInLibrary(starredFile);
  await assertStillInLibrary(unstarredFile);
});
