import fs from "node:fs/promises";
import path from "node:path";
import { db } from "../../config/db-sqlite.ts";
import { resolveDownloadRoot } from "../downloadPaths.ts";
import { buildLibraryArtworkUrl } from "../libraryArtwork.ts";
import { AUDIO_EXTENSIONS, isLibraryScanExcludedDirectory } from "../libraryFileScanner.ts";
import { isPathWithin, libraryFolderOwner, readOnlyFolderPaths } from "../libraryFolders.ts";
import { removeLibraryMediaFiles } from "../libraryMediaStore.ts";
import { removeEmptyDirectories } from "./fileTransfer.ts";

const LOSSLESS_EXTENSIONS = new Set([".flac", ".wav", ".alac", ".aiff", ".aif", ".wv", ".ape"]);
const CUE_EXTENSION = ".cue";

export type DuplicateFileEntry = {
  id: number | null;
  path: string;
  name: string;
  folder: string;
  source: string | null;
  format: string;
  lossless: boolean;
  bitrate: number | null;
  sampleRate: number | null;
  bitDepth: number | null;
  size: number;
  durationMs: number | null;
  mtimeMs: number | null;
  readOnly: boolean;
  suggestedKeep: boolean;
};

export type DuplicateGroup = {
  id: string;
  kind: "track" | "album-track" | "filesystem";
  albumId: number | null;
  coverUrl: string | null;
  artist: string;
  album: string;
  title: string;
  discNumber: number | null;
  trackNumber: number | null;
  files: DuplicateFileEntry[];
  reclaimableBytes: number;
};

export type CueFileEntry = {
  path: string;
  name: string;
  folder: string;
  size: number;
  mtimeMs: number | null;
  readOnly: boolean;
};

export type DuplicateScanResult = {
  scannedAt: number;
  roots: string[];
  duplicateGroups: DuplicateGroup[];
  cueFiles: CueFileEntry[];
  summary: {
    groupCount: number;
    duplicateFileCount: number;
    reclaimableBytes: number;
    cueFileCount: number;
    cueBytes: number;
  };
};

type DbMediaRow = {
  id: number;
  track_id: number;
  album_id: number | null;
  source: string;
  path: string;
  format: string | null;
  size: number;
  mtime_ms: number | null;
  duration_ms: number | null;
  quality_json: string | null;
  track_title: string | null;
  disc_number: number | null;
  track_number: number | null;
  resolved_album_id: number | null;
  album_title: string | null;
  artist_name: string | null;
};

type ParsedQuality = {
  lossless: boolean;
  bitrate: number | null;
  sampleRate: number | null;
  bitDepth: number | null;
  format: string | null;
};

function parseQualityJson(
  raw: string | null,
  filePath: string,
  dbFormat: string | null,
): ParsedQuality {
  const ext = path.extname(filePath).toLowerCase();
  const fallbackFormat = (dbFormat || ext.replace(/^\./, "")).toUpperCase() || "AUDIO";
  const fallbackLossless = LOSSLESS_EXTENSIONS.has(ext);
  if (!raw) {
    return {
      lossless: fallbackLossless,
      bitrate: null,
      sampleRate: null,
      bitDepth: null,
      format: fallbackFormat,
    };
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const bitrate = Number(parsed.bitrate);
    const sampleRate = Number(parsed.sampleRate ?? parsed.sample_rate);
    const bitDepth = Number(parsed.bitDepth ?? parsed.bitsPerSample ?? parsed.bit_depth);
    const lossless = typeof parsed.lossless === "boolean" ? parsed.lossless : fallbackLossless;
    const format =
      typeof parsed.codec === "string" && parsed.codec.trim()
        ? parsed.codec.trim().toUpperCase()
        : fallbackFormat;
    return {
      lossless,
      bitrate: Number.isFinite(bitrate) && bitrate > 0 ? Math.round(bitrate) : null,
      sampleRate: Number.isFinite(sampleRate) && sampleRate > 0 ? Math.round(sampleRate) : null,
      bitDepth: Number.isFinite(bitDepth) && bitDepth > 0 ? Math.round(bitDepth) : null,
      format,
    };
  } catch {
    return {
      lossless: fallbackLossless,
      bitrate: null,
      sampleRate: null,
      bitDepth: null,
      format: fallbackFormat,
    };
  }
}

function normalizeTextKey(value: string | null | undefined) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Strip common duplicate suffixes like " (1)", " (2)", " - copy", " [2]" from filename stems.
function normalizeFileStem(fileName: string) {
  const ext = path.extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  return stem
    .replace(/(?:[\s._-]+(?:copy|\(\d+\)|\[\d+\])|\.[1-9]\d*)+$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function hasCopySuffix(fileName: string) {
  const ext = path.extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  return /(?:[\s._-]+(?:copy|\(\d+\)|\[\d+\])|\.[1-9]\d*)$/i.test(stem);
}

// Higher score = better copy to keep.
function compareKeepPreference(left: DuplicateFileEntry, right: DuplicateFileEntry) {
  const losslessDiff = Number(right.lossless) - Number(left.lossless);
  if (losslessDiff !== 0) return losslessDiff;

  const bitDepthDiff = (right.bitDepth ?? 0) - (left.bitDepth ?? 0);
  if (bitDepthDiff !== 0) return bitDepthDiff;

  const sampleRateDiff = (right.sampleRate ?? 0) - (left.sampleRate ?? 0);
  if (sampleRateDiff !== 0) return sampleRateDiff;

  const bitrateDiff = (right.bitrate ?? 0) - (left.bitrate ?? 0);
  if (bitrateDiff !== 0) return bitrateDiff;

  const sizeDiff = right.size - left.size;
  if (sizeDiff !== 0) return sizeDiff;

  const copySuffixDiff = Number(hasCopySuffix(left.name)) - Number(hasCopySuffix(right.name));
  if (copySuffixDiff !== 0) return copySuffixDiff;

  const readOnlyDiff = Number(left.readOnly) - Number(right.readOnly);
  if (readOnlyDiff !== 0) return readOnlyDiff;

  return left.path.localeCompare(right.path);
}

function finalizeGroup(
  id: string,
  kind: DuplicateGroup["kind"],
  meta: {
    albumId: number | null;
    artist: string;
    album: string;
    title: string;
    discNumber: number | null;
    trackNumber: number | null;
  },
  entries: DuplicateFileEntry[],
): DuplicateGroup {
  const sorted = [...entries].sort(compareKeepPreference);
  const files = sorted.map((entry, index) => ({
    ...entry,
    suggestedKeep: index === 0,
  }));
  const reclaimableBytes = files
    .slice(1)
    .reduce((sum, file) => sum + (file.readOnly ? 0 : Math.max(0, file.size)), 0);

  return {
    id,
    kind,
    albumId: meta.albumId,
    coverUrl:
      meta.albumId != null ? buildLibraryArtworkUrl("album", meta.albumId, undefined) : null,
    artist: meta.artist,
    album: meta.album,
    title: meta.title,
    discNumber: meta.discNumber,
    trackNumber: meta.trackNumber,
    files,
    reclaimableBytes,
  };
}

export type DuplicateScanProgress = {
  scanning: boolean;
  phase: "idle" | "database" | "filesystem" | "finalizing";
  percent: number;
  directoriesScanned: number;
  filesScanned: number;
  startedAt: number | null;
  lastScannedAt: number | null;
  hasCachedResult: boolean;
};

let cachedScanResult: DuplicateScanResult | null = null;
let activeScanPromise: Promise<DuplicateScanResult> | null = null;

const scanProgress: DuplicateScanProgress = {
  scanning: false,
  phase: "idle",
  percent: 0,
  directoriesScanned: 0,
  filesScanned: 0,
  startedAt: null,
  lastScannedAt: null,
  hasCachedResult: false,
};

export function getLibraryDuplicatesStatus(): DuplicateScanProgress {
  return {
    ...scanProgress,
    hasCachedResult: cachedScanResult !== null,
  };
}

function getConfiguredRoots() {
  const downloadRoot = path.resolve(resolveDownloadRoot());
  const readOnlyRoots = readOnlyFolderPaths();
  const roots = [...new Set([downloadRoot, ...readOnlyRoots])];
  return { downloadRoot, readOnlyRoots, roots };
}

async function walkDirectory(
  dirPath: string,
  onFile: (filePath: string, name: string, dir: string) => Promise<void> | void,
  onDirectory?: () => void,
) {
  onDirectory?.();
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (isLibraryScanExcludedDirectory(entry.name)) continue;
      await walkDirectory(fullPath, onFile, onDirectory);
    } else if (entry.isFile()) {
      await onFile(fullPath, entry.name, dirPath);
    }
  }
}

export async function scanLibraryDuplicates(
  options: { force?: boolean } = {},
): Promise<DuplicateScanResult> {
  const force = Boolean(options.force);
  if (!force && cachedScanResult && !activeScanPromise) {
    return cachedScanResult;
  }
  if (activeScanPromise) {
    return activeScanPromise;
  }

  scanProgress.scanning = true;
  scanProgress.phase = "database";
  scanProgress.percent = 5;
  scanProgress.directoriesScanned = 0;
  scanProgress.filesScanned = 0;
  scanProgress.startedAt = Date.now();

  activeScanPromise = runLibraryDuplicatesScan()
    .then((result) => {
      cachedScanResult = result;
      scanProgress.scanning = false;
      scanProgress.phase = "idle";
      scanProgress.percent = 100;
      scanProgress.lastScannedAt = result.scannedAt;
      scanProgress.hasCachedResult = true;
      return result;
    })
    .catch((error) => {
      scanProgress.scanning = false;
      scanProgress.phase = "idle";
      throw error;
    })
    .finally(() => {
      activeScanPromise = null;
    });

  return activeScanPromise;
}

async function runLibraryDuplicatesScan(): Promise<DuplicateScanResult> {
  const { downloadRoot, readOnlyRoots, roots } = getConfiguredRoots();
  const isReadOnly = (filePath: string) =>
    libraryFolderOwner(filePath, { downloadRoot, readOnlyRoots }) === "readonly";

  const rows = db
    .prepare<[], DbMediaRow>(
      `SELECT
        f.id,
        f.track_id,
        f.album_id,
        f.source,
        f.path,
        f.format,
        f.size,
        f.mtime_ms,
        f.duration_ms,
        f.quality_json,
        t.title AS track_title,
        MIN(lat.disc_number) AS disc_number,
        MIN(lat.track_number) AS track_number,
        al.id AS resolved_album_id,
        al.title AS album_title,
        COALESCE(ar.name, t.artist_name) AS artist_name
      FROM library_media_files f
      LEFT JOIN library_tracks t ON t.id = f.track_id
      LEFT JOIN library_album_tracks lat
        ON lat.track_id = f.track_id AND (f.album_id IS NULL OR lat.album_id = f.album_id)
      LEFT JOIN library_albums al ON al.id = COALESCE(f.album_id, lat.album_id)
      LEFT JOIN library_artists ar ON ar.id = al.artist_id
      WHERE f.available = 1
      GROUP BY f.id`,
    )
    .all();

  const byTrackId = new Map<number, DbMediaRow[]>();
  for (const row of rows) {
    const list = byTrackId.get(row.track_id) || [];
    list.push(row);
    byTrackId.set(row.track_id, list);
  }

  const duplicateGroups: DuplicateGroup[] = [];
  const groupedPaths = new Set<string>();

  const toEntry = (row: DbMediaRow): DuplicateFileEntry => {
    const resolved = path.resolve(row.path);
    const quality = parseQualityJson(row.quality_json, resolved, row.format);
    return {
      id: row.id,
      path: resolved,
      name: path.basename(resolved),
      folder: path.dirname(resolved),
      source: row.source,
      format: quality.format || "AUDIO",
      lossless: quality.lossless,
      bitrate: quality.bitrate,
      sampleRate: quality.sampleRate,
      bitDepth: quality.bitDepth,
      size: Number(row.size) || 0,
      durationMs: row.duration_ms ?? null,
      mtimeMs: row.mtime_ms ?? null,
      readOnly: isReadOnly(resolved),
      suggestedKeep: false,
    };
  };

  // 1. Exact track_id duplicates in DB
  for (const [trackId, groupRows] of byTrackId) {
    if (groupRows.length < 2) continue;
    const uniqueByPath = new Map<string, DbMediaRow>();
    for (const row of groupRows) {
      uniqueByPath.set(path.resolve(row.path), row);
    }
    if (uniqueByPath.size < 2) continue;

    const first = groupRows[0];
    if (!first) continue;
    const entries = [...uniqueByPath.values()].map(toEntry);
    for (const entry of entries) groupedPaths.add(entry.path);
    duplicateGroups.push(
      finalizeGroup(
        `track:${trackId}`,
        "track",
        {
          albumId: first.resolved_album_id ?? first.album_id ?? null,
          artist: first.artist_name || "Unknown Artist",
          album: first.album_title || "Unknown Album",
          title: first.track_title || path.basename(first.path),
          discNumber: first.disc_number ?? null,
          trackNumber: first.track_number ?? null,
        },
        entries,
      ),
    );
  }

  // 2. Same artist + album + title across different track_ids in DB
  const byAlbumTitle = new Map<string, DbMediaRow[]>();
  for (const row of rows) {
    const resolved = path.resolve(row.path);
    if (groupedPaths.has(resolved)) continue;
    const artistKey = normalizeTextKey(row.artist_name);
    const albumKey = normalizeTextKey(row.album_title);
    const titleKey = normalizeTextKey(row.track_title);
    if (!artistKey || !albumKey || !titleKey) continue;
    const discKey = row.disc_number ?? 1;
    const key = `${artistKey}::${albumKey}::${discKey}::${titleKey}`;
    const list = byAlbumTitle.get(key) || [];
    list.push(row);
    byAlbumTitle.set(key, list);
  }

  for (const [key, groupRows] of byAlbumTitle) {
    if (groupRows.length < 2) continue;
    const uniqueByPath = new Map<string, DbMediaRow>();
    for (const row of groupRows) {
      uniqueByPath.set(path.resolve(row.path), row);
    }
    if (uniqueByPath.size < 2) continue;

    const first = groupRows[0];
    if (!first) continue;
    const entries = [...uniqueByPath.values()].map(toEntry);
    for (const entry of entries) groupedPaths.add(entry.path);
    duplicateGroups.push(
      finalizeGroup(
        `album-track:${key}`,
        "album-track",
        {
          albumId: first.resolved_album_id ?? first.album_id ?? null,
          artist: first.artist_name || "Unknown Artist",
          album: first.album_title || "Unknown Album",
          title: first.track_title || path.basename(first.path),
          discNumber: first.disc_number ?? null,
          trackNumber: first.track_number ?? null,
        },
        entries,
      ),
    );
  }

  // 3. Filesystem scan for stray audio duplicates (ignoring images) and .cue files
  scanProgress.phase = "filesystem";
  scanProgress.percent = 20;

  const cueFiles: CueFileEntry[] = [];
  const fsStemBuckets = new Map<string, DuplicateFileEntry[]>();
  const seenFiles = new Set<string>();

  const topLevelWork: Array<{ fullPath: string; name: string; dir: string; isDir: boolean }> = [];
  for (const root of roots) {
    try {
      const entries = await fs.readdir(root, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory() && isLibraryScanExcludedDirectory(entry.name)) continue;
        if (entry.isDirectory() || entry.isFile()) {
          topLevelWork.push({
            fullPath: path.join(root, entry.name),
            name: entry.name,
            dir: root,
            isDir: entry.isDirectory(),
          });
        }
      }
    } catch {
      // ignore missing/unreadable root
    }
  }

  const handleFsFile = async (filePath: string, name: string, dir: string) => {
    scanProgress.filesScanned += 1;
    const resolved = path.resolve(filePath);
    if (seenFiles.has(resolved)) return;
    seenFiles.add(resolved);

    const ext = path.extname(name).toLowerCase();
    if (ext === CUE_EXTENSION) {
      try {
        const stat = await fs.stat(resolved);
        cueFiles.push({
          path: resolved,
          name,
          folder: dir,
          size: stat.size,
          mtimeMs: Math.round(stat.mtimeMs),
          readOnly: isReadOnly(resolved),
        });
      } catch {
        // Skip disappeared files
      }
      return;
    }

    if (!AUDIO_EXTENSIONS.has(ext)) return;
    if (groupedPaths.has(resolved)) return;

    const stem = normalizeFileStem(name);
    if (!stem) return;
    const bucketKey = `${dir}::${stem}`;
    let list = fsStemBuckets.get(bucketKey);
    if (!list) {
      list = [];
      fsStemBuckets.set(bucketKey, list);
    }

    try {
      const stat = await fs.stat(resolved);
      list.push({
        id: null,
        path: resolved,
        name,
        folder: dir,
        source: null,
        format: ext.replace(/^\./, "").toUpperCase(),
        lossless: LOSSLESS_EXTENSIONS.has(ext),
        bitrate: null,
        sampleRate: null,
        bitDepth: null,
        size: stat.size,
        durationMs: null,
        mtimeMs: Math.round(stat.mtimeMs),
        readOnly: isReadOnly(resolved),
        suggestedKeep: false,
      });
    } catch {
      // Skip disappeared files
    }
  };

  const totalTopLevel = Math.max(1, topLevelWork.length);
  for (let i = 0; i < topLevelWork.length; i += 1) {
    const item = topLevelWork[i];
    if (!item) continue;
    if (item.isDir) {
      await walkDirectory(item.fullPath, handleFsFile, () => {
        scanProgress.directoriesScanned += 1;
      });
    } else {
      await handleFsFile(item.fullPath, item.name, item.dir);
    }
    scanProgress.percent = Math.min(92, 20 + Math.round(((i + 1) / totalTopLevel) * 72));
  }

  scanProgress.phase = "finalizing";
  scanProgress.percent = 95;

  for (const [bucketKey, entries] of fsStemBuckets) {
    if (entries.length < 2) continue;
    const first = entries[0];
    if (!first) continue;
    const folderName = path.basename(first.folder);
    const parentName = path.basename(path.dirname(first.folder));
    duplicateGroups.push(
      finalizeGroup(
        `fs:${bucketKey}`,
        "filesystem",
        {
          albumId: null,
          artist: parentName || "Library",
          album: folderName || first.folder,
          title: normalizeFileStem(first.name) || first.name,
          discNumber: null,
          trackNumber: null,
        },
        entries,
      ),
    );
  }

  duplicateGroups.sort((left, right) => {
    const bytesDiff = right.reclaimableBytes - left.reclaimableBytes;
    if (bytesDiff !== 0) return bytesDiff;
    return `${left.artist} ${left.album} ${left.title}`.localeCompare(
      `${right.artist} ${right.album} ${right.title}`,
    );
  });

  cueFiles.sort((left, right) => left.path.localeCompare(right.path));

  const duplicateFileCount = duplicateGroups.reduce(
    (sum, group) => sum + Math.max(0, group.files.length - 1),
    0,
  );
  const reclaimableBytes = duplicateGroups.reduce((sum, group) => sum + group.reclaimableBytes, 0);
  const cueBytes = cueFiles.reduce((sum, file) => sum + Math.max(0, file.size), 0);

  return {
    scannedAt: Date.now(),
    roots,
    duplicateGroups,
    cueFiles,
    summary: {
      groupCount: duplicateGroups.length,
      duplicateFileCount,
      reclaimableBytes,
      cueFileCount: cueFiles.length,
      cueBytes,
    },
  };
}

export async function deleteLibraryDuplicateFiles(rawPaths: string[]) {
  const { downloadRoot, readOnlyRoots, roots } = getConfiguredRoots();
  const uniquePaths = [
    ...new Set(rawPaths.map((p) => path.resolve(String(p || "").trim())).filter(Boolean)),
  ];

  const deleted: string[] = [];
  const failed: Array<{ path: string; reason: string }> = [];
  let freedBytes = 0;

  // Map existing DB rows by resolved path so we can clean them up cleanly
  const dbRowsByPath = new Map<string, string[]>();
  const mediaRows = db
    .prepare<[], { source: string; path: string }>("SELECT source, path FROM library_media_files")
    .all();
  for (const row of mediaRows) {
    const resolved = path.resolve(row.path);
    const sources = dbRowsByPath.get(resolved) || [];
    sources.push(row.source);
    dbRowsByPath.set(resolved, sources);
  }

  const removedBySource = new Map<string, string[]>();

  for (const filePath of uniquePaths) {
    const inRoot = roots.some((root) => isPathWithin(root, filePath));
    if (!inRoot) {
      failed.push({ path: filePath, reason: "Path is outside configured library folders." });
      continue;
    }

    if (libraryFolderOwner(filePath, { downloadRoot, readOnlyRoots }) === "readonly") {
      failed.push({ path: filePath, reason: "File is inside a read-only library folder." });
      continue;
    }

    const ext = path.extname(filePath).toLowerCase();
    if (!AUDIO_EXTENSIONS.has(ext) && ext !== CUE_EXTENSION) {
      failed.push({
        path: filePath,
        reason: "Only audio files and .cue files can be deleted here.",
      });
      continue;
    }

    try {
      let size = 0;
      try {
        const stat = await fs.stat(filePath);
        if (!stat.isFile()) {
          failed.push({ path: filePath, reason: "Target is not a regular file." });
          continue;
        }
        size = stat.size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }

      try {
        await fs.unlink(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }

      freedBytes += size;
      deleted.push(filePath);

      const sources = dbRowsByPath.get(filePath);
      if (sources) {
        for (const source of sources) {
          const list = removedBySource.get(source) || [];
          list.push(filePath);
          removedBySource.set(source, list);
        }
      }

      await removeEmptyDirectories(path.dirname(filePath), downloadRoot);
    } catch (error) {
      failed.push({
        path: filePath,
        reason: error instanceof Error ? error.message : "Failed to delete file.",
      });
    }
  }

  for (const [source, paths] of removedBySource) {
    removeLibraryMediaFiles(source, paths);
  }

  if (deleted.length > 0) {
    cachedScanResult = null;
  }

  return {
    deleted,
    failed,
    freedBytes,
  };
}
