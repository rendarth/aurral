import { useCallback, useEffect, useMemo, useState } from "react";
import {
  FilePlus2,
  Music,
  Music2,
  RefreshCw,
  Search,
  Square,
  SquareCheck,
  Trash2,
} from "../../components/icons";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import Tooltip from "../../components/Tooltip";
import { resolveAuthenticatedApiAssetUrl } from "../../utils/api/core.ts";
import {
  deleteLibraryDuplicates,
  getLibraryDuplicates,
  getLibraryDuplicatesStatus,
  type LibraryDuplicatesResponse,
  type LibraryDuplicatesStatusResponse,
} from "../../utils/api/endpoints/library.ts";
import "./LibraryDuplicatesPage.css";

type ActiveTab = "duplicates" | "cue";
type DuplicateGroup = LibraryDuplicatesResponse["duplicateGroups"][number];

type AlbumBucket = {
  key: string;
  albumId: number | null;
  coverUrl: string | null;
  artist: string;
  album: string;
  groups: DuplicateGroup[];
  extraCount: number;
  reclaimableBytes: number;
};

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 10 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}

function formatQuality(file: DuplicateGroup["files"][number]) {
  const parts: string[] = [file.format];
  if (file.lossless) {
    if (file.bitDepth && file.sampleRate) {
      parts.push(`${file.bitDepth}-bit / ${(file.sampleRate / 1000).toFixed(1)} kHz`);
    } else {
      parts.push("Lossless");
    }
  } else if (file.bitrate) {
    parts.push(`${Math.round(file.bitrate / 1000)} kbps`);
  }
  return parts.join(" · ");
}

function kindLabel(kind: DuplicateGroup["kind"]) {
  if (kind === "track") return "Same track";
  if (kind === "album-track") return "Album match";
  return "Same folder";
}

function AlbumCover({ coverUrl, alt }: { coverUrl: string | null; alt: string }) {
  const [failed, setFailed] = useState(false);
  const src = coverUrl ? resolveAuthenticatedApiAssetUrl(coverUrl) : null;

  return (
    <div className="duplicates-cover" aria-hidden={!src || failed}>
      {src && !failed ? (
        <img
          src={src}
          alt={alt}
          loading="lazy"
          className="duplicates-cover__img"
          onError={() => setFailed(true)}
        />
      ) : (
        <Music2 size={22} />
      )}
    </div>
  );
}

export default function LibraryDuplicatesPage() {
  const { user } = useAuth();
  const { showSuccess, showError } = useToast();

  const [data, setData] = useState<LibraryDuplicatesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [scanStatus, setScanStatus] = useState<LibraryDuplicatesStatusResponse | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{ paths: string[]; message: string } | null>(
    null,
  );
  const [activeTab, setActiveTab] = useState<ActiveTab>("duplicates");
  const [query, setQuery] = useState("");
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());

  const loadScan = useCallback(
    async ({ signal, refresh = false }: { signal?: AbortSignal; refresh?: boolean } = {}) => {
      setLoading(true);
      try {
        const result = await getLibraryDuplicates({ signal, refresh });
        setData(result);
        setSelectedPaths(new Set());
      } catch (error) {
        if ((error as { name?: string })?.name === "AbortError") return;
        showError(error instanceof Error ? error.message : "Failed to scan library duplicates");
      } finally {
        setLoading(false);
      }
    },
    [showError],
  );

  useEffect(() => {
    if (!loading) {
      setScanStatus(null);
      return;
    }
    let cancelled = false;
    const poll = async () => {
      try {
        const status = await getLibraryDuplicatesStatus();
        if (!cancelled) setScanStatus(status);
      } catch {
        // ignore transient poll errors
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 400);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [loading]);

  useEffect(() => {
    if (!pendingDelete) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !deleting) setPendingDelete(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingDelete, deleting]);

  useEffect(() => {
    if (user?.role !== "admin") return;
    const controller = new AbortController();
    void loadScan({ signal: controller.signal, refresh: false });
    return () => controller.abort();
  }, [loadScan, user?.role]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredGroups = useMemo(() => {
    const groups = data?.duplicateGroups ?? [];
    if (!normalizedQuery) return groups;
    return groups.filter((group) => {
      if (
        group.artist.toLowerCase().includes(normalizedQuery) ||
        group.album.toLowerCase().includes(normalizedQuery) ||
        group.title.toLowerCase().includes(normalizedQuery)
      ) {
        return true;
      }
      return group.files.some((file) => file.path.toLowerCase().includes(normalizedQuery));
    });
  }, [data?.duplicateGroups, normalizedQuery]);

  const albumBuckets = useMemo(() => {
    const map = new Map<string, AlbumBucket>();
    for (const group of filteredGroups) {
      const key =
        group.albumId != null
          ? `album:${group.albumId}`
          : `name:${group.artist.toLowerCase()}::${group.album.toLowerCase()}`;
      let bucket = map.get(key);
      if (!bucket) {
        bucket = {
          key,
          albumId: group.albumId,
          coverUrl: group.coverUrl,
          artist: group.artist,
          album: group.album,
          groups: [],
          extraCount: 0,
          reclaimableBytes: 0,
        };
        map.set(key, bucket);
      }
      if (!bucket.coverUrl && group.coverUrl) bucket.coverUrl = group.coverUrl;
      bucket.groups.push(group);
      bucket.extraCount += Math.max(0, group.files.length - 1);
      bucket.reclaimableBytes += group.reclaimableBytes;
    }

    return [...map.values()].sort((a, b) => {
      const bytesDiff = b.reclaimableBytes - a.reclaimableBytes;
      if (bytesDiff !== 0) return bytesDiff;
      return `${a.artist} ${a.album}`.localeCompare(`${b.artist} ${b.album}`);
    });
  }, [filteredGroups]);

  const filteredCueFiles = useMemo(() => {
    const files = data?.cueFiles ?? [];
    if (!normalizedQuery) return files;
    return files.filter((file) => file.path.toLowerCase().includes(normalizedQuery));
  }, [data?.cueFiles, normalizedQuery]);

  const togglePath = (filePath: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  const selectSuggestedDuplicates = () => {
    const next = new Set<string>();
    for (const group of filteredGroups) {
      for (const file of group.files) {
        if (!file.suggestedKeep && !file.readOnly) {
          next.add(file.path);
        }
      }
    }
    setSelectedPaths(next);
  };

  const selectAllCueFiles = () => {
    const next = new Set<string>();
    for (const file of filteredCueFiles) {
      if (!file.readOnly) next.add(file.path);
    }
    setSelectedPaths(next);
  };

  const handleDeletePaths = (paths: string[], confirmMessage: string) => {
    if (paths.length === 0 || deleting) return;
    setPendingDelete({ paths, message: confirmMessage });
  };

  const confirmPendingDelete = async () => {
    if (!pendingDelete || deleting) return;
    const { paths } = pendingDelete;
    setPendingDelete(null);

    setDeleting(true);
    try {
      const result = await deleteLibraryDuplicates(paths);
      if (result.deleted.length > 0) {
        showSuccess(
          `Deleted ${result.deleted.length} file${result.deleted.length === 1 ? "" : "s"} (${formatBytes(result.freedBytes)} freed)`,
        );
      }
      if (result.failed.length > 0) {
        showError(
          `${result.failed.length} file${result.failed.length === 1 ? "" : "s"} could not be deleted: ${result.failed[0]?.reason ?? "Unknown error"}`,
        );
      }
      await loadScan({ refresh: true });
    } catch (error) {
      showError(error instanceof Error ? error.message : "Failed to delete files");
    } finally {
      setDeleting(false);
    }
  };

  if (user?.role !== "admin") {
    return (
      <div className="duplicates-page">
        <div className="duplicates-empty">
          Admin access is required to scan and delete duplicate library files.
        </div>
      </div>
    );
  }

  const summary = data?.summary;
  const writableCuePaths = filteredCueFiles.filter((f) => !f.readOnly).map((f) => f.path);

  return (
    <div className="duplicates-page">
      <header className="duplicates-header">
        <div>
          <h1 className="duplicates-header__title">Duplicates &amp; Cleanup</h1>
          <p className="duplicates-header__subtitle">
            Review duplicate audio files (images ignored) and remove stray .cue sheets.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadScan({ refresh: true })}
          disabled={loading || deleting}
          className="duplicates-btn"
        >
          <RefreshCw size={15} />
          {loading ? "Scanning..." : "Rescan"}
        </button>
      </header>

      {loading && (
        <section className="duplicates-progress" aria-live="polite" aria-label="Scan progress">
          <div className="duplicates-progress__top">
            <span className="duplicates-progress__label">
              {scanStatus?.phase === "database"
                ? "Checking library database..."
                : scanStatus?.phase === "filesystem"
                  ? "Scanning library folders..."
                  : scanStatus?.phase === "finalizing"
                    ? "Finalizing duplicate groups..."
                    : "Scanning library..."}
            </span>
            <span className="duplicates-progress__meta">
              {scanStatus
                ? `${scanStatus.percent}% · ${scanStatus.directoriesScanned.toLocaleString()} folders · ${scanStatus.filesScanned.toLocaleString()} files`
                : "Starting..."}
            </span>
          </div>
          <div
            className="duplicates-progress__track"
            role="progressbar"
            aria-valuenow={scanStatus?.percent ?? 5}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className="duplicates-progress__fill"
              style={{ width: `${Math.max(5, scanStatus?.percent ?? 5)}%` }}
            />
          </div>
        </section>
      )}

      {summary && (
        <section className="duplicates-stats" aria-label="Duplicate summary">
          <div className="duplicates-stat">
            <span className="duplicates-stat__label">Duplicate tracks</span>
            <span className="duplicates-stat__value">{summary.groupCount}</span>
          </div>
          <div className="duplicates-stat">
            <span className="duplicates-stat__label">Extra audio files</span>
            <span className="duplicates-stat__value">{summary.duplicateFileCount}</span>
          </div>
          <div className="duplicates-stat">
            <span className="duplicates-stat__label">Reclaimable space</span>
            <span className="duplicates-stat__value">{formatBytes(summary.reclaimableBytes)}</span>
          </div>
          <div className="duplicates-stat">
            <span className="duplicates-stat__label">.cue files</span>
            <span className="duplicates-stat__value">
              {summary.cueFileCount}
              <span className="duplicates-stat__sub">({formatBytes(summary.cueBytes)})</span>
            </span>
          </div>
        </section>
      )}

      <div className="duplicates-toolbar">
        <div className="duplicates-tabs" role="tablist" aria-label="Cleanup view">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "duplicates"}
            onClick={() => {
              setActiveTab("duplicates");
              setSelectedPaths(new Set());
            }}
            className={`duplicates-tab${activeTab === "duplicates" ? " is-active" : ""}`}
          >
            <Music size={15} />
            <span>Audio Duplicates</span>
            <span className="duplicates-tab__count">{filteredGroups.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "cue"}
            onClick={() => {
              setActiveTab("cue");
              setSelectedPaths(new Set());
            }}
            className={`duplicates-tab${activeTab === "cue" ? " is-active" : ""}`}
          >
            <FilePlus2 size={15} />
            <span>.cue Files</span>
            <span className="duplicates-tab__count">{filteredCueFiles.length}</span>
          </button>
        </div>

        <div className="duplicates-search">
          <Search className="duplicates-search__icon" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter artist, album, path..."
            className="duplicates-search__input"
          />
        </div>
      </div>

      {activeTab === "duplicates" && (
        <>
          <div className="duplicates-actions">
            <button
              type="button"
              onClick={selectSuggestedDuplicates}
              disabled={loading || deleting || filteredGroups.length === 0}
              className="duplicates-btn"
            >
              Select all suggested duplicates
            </button>
            {selectedPaths.size > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => setSelectedPaths(new Set())}
                  disabled={deleting}
                  className="duplicates-btn"
                >
                  Clear ({selectedPaths.size})
                </button>
                <button
                  type="button"
                  onClick={() =>
                    handleDeletePaths(
                      [...selectedPaths],
                      `Permanently delete ${selectedPaths.size} selected audio file${selectedPaths.size === 1 ? "" : "s"} from disk?`,
                    )
                  }
                  disabled={deleting}
                  className="duplicates-btn duplicates-btn--danger-solid"
                >
                  <Trash2 size={14} />
                  Delete selected ({selectedPaths.size})
                </button>
              </>
            )}
          </div>

          {loading && !data ? (
            <div className="duplicates-empty">Scanning library for duplicate audio files...</div>
          ) : albumBuckets.length === 0 ? (
            <div className="duplicates-empty">No duplicate music files found.</div>
          ) : (
            <div className="duplicates-album-list">
              {albumBuckets.map((bucket) => (
                <section key={bucket.key} className="duplicates-album-card">
                  <div className="duplicates-album-card__header">
                    <AlbumCover coverUrl={bucket.coverUrl} alt={`${bucket.album} cover`} />
                    <div className="duplicates-album-card__info">
                      <h2 className="duplicates-album-card__title">{bucket.album}</h2>
                      <p className="duplicates-album-card__artist">{bucket.artist}</p>
                    </div>
                    <div className="duplicates-album-card__meta">
                      <span className="duplicates-pill">
                        {bucket.extraCount} extra {bucket.extraCount === 1 ? "file" : "files"}
                      </span>
                      {bucket.reclaimableBytes > 0 && (
                        <span>{formatBytes(bucket.reclaimableBytes)} reclaimable</span>
                      )}
                    </div>
                  </div>

                  <div>
                    {bucket.groups.map((group) => (
                      <div key={group.id} className="duplicates-track-section">
                        <div className="duplicates-track-header">
                          <span className="duplicates-track-header__title">
                            {group.trackNumber != null ? `${group.trackNumber}. ` : ""}
                            {group.title}
                          </span>
                          <span className="duplicates-pill">{kindLabel(group.kind)}</span>
                        </div>

                        <div className="duplicates-file-list">
                          {group.files.map((file) => {
                            const isSelected = selectedPaths.has(file.path);
                            return (
                              <div
                                key={file.path}
                                className={`duplicates-file-row${file.suggestedKeep ? " duplicates-file-row--keep" : ""}`}
                              >
                                <button
                                  type="button"
                                  disabled={file.readOnly || deleting}
                                  onClick={() => togglePath(file.path)}
                                  aria-label={`Select ${file.name}`}
                                  className={`duplicates-check${isSelected ? " is-checked" : ""}`}
                                >
                                  {isSelected ? <SquareCheck size={17} /> : <Square size={17} />}
                                </button>

                                <div className="duplicates-file-row__body">
                                  <div className="duplicates-file-row__top">
                                    <span className="duplicates-file-row__name">{file.name}</span>
                                    {file.suggestedKeep && (
                                      <span className="duplicates-pill duplicates-pill--keep">
                                        Suggested keep
                                      </span>
                                    )}
                                    {file.readOnly && (
                                      <span className="duplicates-pill duplicates-pill--readonly">
                                        Read-only
                                      </span>
                                    )}
                                    <span className="duplicates-pill">{formatQuality(file)}</span>
                                    <span className="duplicates-size">
                                      {formatBytes(file.size)}
                                    </span>
                                  </div>
                                  <Tooltip content={file.path}>
                                    <div className="duplicates-file-row__path">{file.path}</div>
                                  </Tooltip>
                                </div>

                                <button
                                  type="button"
                                  disabled={file.readOnly || deleting}
                                  onClick={() =>
                                    handleDeletePaths(
                                      [file.path],
                                      `Permanently delete "${file.name}" from disk?`,
                                    )
                                  }
                                  aria-label={`Delete ${file.name}`}
                                  className="duplicates-btn duplicates-btn--danger duplicates-btn--icon-sm"
                                >
                                  <Trash2 size={13} />
                                  Delete
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </>
      )}

      {activeTab === "cue" && (
        <>
          <div className="duplicates-actions">
            <button
              type="button"
              onClick={selectAllCueFiles}
              disabled={loading || deleting || writableCuePaths.length === 0}
              className="duplicates-btn"
            >
              Select all .cue files
            </button>
            {selectedPaths.size > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => setSelectedPaths(new Set())}
                  disabled={deleting}
                  className="duplicates-btn"
                >
                  Clear ({selectedPaths.size})
                </button>
                <button
                  type="button"
                  onClick={() =>
                    handleDeletePaths(
                      [...selectedPaths],
                      `Permanently delete ${selectedPaths.size} selected .cue file${selectedPaths.size === 1 ? "" : "s"}?`,
                    )
                  }
                  disabled={deleting}
                  className="duplicates-btn duplicates-btn--danger-solid"
                >
                  <Trash2 size={14} />
                  Delete selected ({selectedPaths.size})
                </button>
              </>
            )}
            {writableCuePaths.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  handleDeletePaths(
                    writableCuePaths,
                    `Permanently nuke all ${writableCuePaths.length} .cue file${writableCuePaths.length === 1 ? "" : "s"} from your library?`,
                  )
                }
                disabled={deleting}
                className="duplicates-btn duplicates-btn--danger duplicates-actions__spacer"
              >
                <Trash2 size={14} />
                Nuke all .cue files ({writableCuePaths.length})
              </button>
            )}
          </div>

          {loading && !data ? (
            <div className="duplicates-empty">Scanning library for .cue files...</div>
          ) : filteredCueFiles.length === 0 ? (
            <div className="duplicates-empty">No .cue files found in your library.</div>
          ) : (
            <div className="duplicates-cue-card">
              {filteredCueFiles.map((file) => {
                const isSelected = selectedPaths.has(file.path);
                return (
                  <div key={file.path} className="duplicates-file-row">
                    <button
                      type="button"
                      disabled={file.readOnly || deleting}
                      onClick={() => togglePath(file.path)}
                      aria-label={`Select ${file.name}`}
                      className={`duplicates-check${isSelected ? " is-checked" : ""}`}
                    >
                      {isSelected ? <SquareCheck size={17} /> : <Square size={17} />}
                    </button>
                    <div className="duplicates-file-row__body">
                      <div className="duplicates-file-row__top">
                        <span className="duplicates-file-row__name">{file.name}</span>
                        {file.readOnly && (
                          <span className="duplicates-pill duplicates-pill--readonly">
                            Read-only
                          </span>
                        )}
                        <span className="duplicates-size">{formatBytes(file.size)}</span>
                      </div>
                      <Tooltip content={file.path}>
                        <div className="duplicates-file-row__path">{file.path}</div>
                      </Tooltip>
                    </div>
                    <button
                      type="button"
                      disabled={file.readOnly || deleting}
                      onClick={() =>
                        handleDeletePaths(
                          [file.path],
                          `Permanently delete "${file.name}" from disk?`,
                        )
                      }
                      aria-label={`Delete ${file.name}`}
                      className="duplicates-btn duplicates-btn--danger duplicates-btn--icon-sm"
                    >
                      <Trash2 size={13} />
                      Delete
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {pendingDelete && (
        <div
          className="duplicates-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="duplicates-confirm-title"
          onClick={() => {
            if (!deleting) setPendingDelete(null);
          }}
        >
          <div className="duplicates-modal" onClick={(event) => event.stopPropagation()}>
            <h2 id="duplicates-confirm-title" className="duplicates-modal__title">
              Confirm permanent deletion
            </h2>
            <p className="duplicates-modal__message">{pendingDelete.message}</p>
            {pendingDelete.paths.length > 0 && (
              <div className="duplicates-modal__list">
                {pendingDelete.paths.slice(0, 6).map((filePath) => (
                  <Tooltip key={filePath} content={filePath}>
                    <div className="duplicates-modal__path">{filePath}</div>
                  </Tooltip>
                ))}
                {pendingDelete.paths.length > 6 && (
                  <div className="duplicates-modal__more">
                    + {pendingDelete.paths.length - 6} more file
                    {pendingDelete.paths.length - 6 === 1 ? "" : "s"}
                  </div>
                )}
              </div>
            )}
            <div className="duplicates-modal__actions">
              <button
                type="button"
                className="duplicates-btn"
                disabled={deleting}
                onClick={() => setPendingDelete(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="duplicates-btn duplicates-btn--danger"
                disabled={deleting}
                onClick={() => void confirmPendingDelete()}
              >
                <Trash2 size={14} />
                Delete permanently
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
