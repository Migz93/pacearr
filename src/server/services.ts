import { PendingWork } from "./shutdown.js";
import { CredentialStorageError } from "./security/credentials.js";
import type {
  AppSettings,
  DashboardResponse,
  RecommendationsResponse,
  RunResult,
  SeasonExpansionSummary,
  ShowDetailResponse,
  ShowEpisodeSummary,
  ShowListItem,
  ShowRecommendation,
  ShowSeasonSummary,
  ShowUserProgress,
  SonarrEpisode,
  SonarrTagImportPreview,
  SonarrTagImportResult,
  SonarrEpisodeFile,
  SonarrLibraryCacheItem,
  RollingExclusions,
  RollingShowRecord,
  SonarrSeries,
  UserListItem,
  UserShowActivity,
  UnmappedTautulliUser,
  PlexSettingsInput,
  TautulliSettings,
} from "../shared/types.js";
import crypto from "node:crypto";
import pLimit from "p-limit";
import type { PacearrDatabase, NormalizedWatchEventInput, SeasonExpansion } from "./db/index.js";
import { PlexIntegration, type PlexEpisodeActivity } from "./integrations/plex.js";
import { plexHistoryConnection, tautulliHistoryConnection } from "./history-sync.js";
import { formatIntegrationError, isNotFoundError } from "./integrations/request.js";
import { SonarrIntegration } from "./integrations/sonarr.js";
import { TautulliIntegration, TautulliMetadataUnavailableError, type TautulliEpisodeRecord } from "./integrations/tautulli.js";
import type { ImageCacheService } from "./image-cache.js";
import type { Logger } from "./logger.js";
import { PlexArtworkService } from "./plex-artwork.js";
import { PlexSessionMonitor, type PlexSessionMonitorStatus } from "./plex-session-monitor.js";
import { createProgressLog } from "./progress-log.js";
import { SonarrTagMirror } from "./sonarr-tags.js";

function isRealSeasonEpisode(episode: SonarrEpisode) {
  return episode.seasonNumber > 0 && episode.episodeNumber > 0;
}

function realEpisodeId(episodes: SonarrEpisode[], seasonNumber: number, episodeNumber: number): number | undefined {
  return episodes.find((episode) => episode.seasonNumber === seasonNumber && episode.episodeNumber === episodeNumber)?.id;
}

function prefetchedEpisodeIdsForEpisodes(episodes: SonarrEpisode[], records: Array<{ seasonNumber: number; episodeNumber: number }>): number[] {
  return records.map((record) => realEpisodeId(episodes, record.seasonNumber, record.episodeNumber)).filter((id): id is number => id !== undefined);
}

type EpisodeCache = Map<number, Promise<SonarrEpisode[]>>;

const NO_EXCLUSIONS: RollingExclusions = { seasons: [], episodes: [] };

/** Answers whether Pacearr must leave a season, or an episode, entirely alone. */
export type ExclusionCheck = {
  season(seasonNumber: number): boolean;
  /** True for an excluded episode and for every episode of an excluded season. */
  episode(seasonNumber: number, episodeNumber: number): boolean;
};

export function exclusionCheck(exclusions: RollingExclusions = NO_EXCLUSIONS): ExclusionCheck {
  const seasons = new Set(exclusions.seasons);
  const episodes = new Set(exclusions.episodes.map((episode) => `${episode.seasonNumber}:${episode.episodeNumber}`));
  return {
    season: (seasonNumber) => seasons.has(seasonNumber),
    episode: (seasonNumber, episodeNumber) => seasons.has(seasonNumber) || episodes.has(`${seasonNumber}:${episodeNumber}`),
  };
}

type SeriesMatchIndex = {
  byTvdbId: Map<number, SonarrSeries | null>;
  byImdbId: Map<string, SonarrSeries | null>;
};

/** Where a viewer is in a show, from a watch event or from their stored progress. */
type ViewerPosition = { userId: number; seasonNumber: number; episodeNumber: number; watchedAt: string };
type EnrollmentOptions = {
  applyBaseline: boolean;
  importHistory: boolean;
  deferFileDeletion?: boolean;
  /** Automatic triage only: seasons requested when the show was added, kept expanded (see selectRequestedSeasons). */
  requestedSeasons?: number[];
};
type ResolutionThrottle = { nextLookupAt: number; pending: Promise<void> };
/**
 * One job's identity lookup state: consecutive failures per source, and the source items
 * found to no longer exist, so each is asked about once per job rather than once per event.
 */
type SourceIdentityLookups = { failures: Map<"plex" | "tautulli", number>; notFound: Set<string> };
const newSourceIdentityLookups = (): SourceIdentityLookups => ({ failures: new Map(), notFound: new Set() });
const SOURCE_IDENTITY_LOOKUP_INTERVAL_MS = 1_000;
const SOURCE_IDENTITY_LOOKUP_FAILURE_LIMIT = 3;
const RESOLVED_SOURCE_IDENTITY_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const UNRESOLVED_SOURCE_IDENTITY_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;

/**
 * False when a series lists no real seasons, as Sonarr's response can before a newly
 * added series is refreshed. Its monitored seasons are then unknown rather than none.
 */
function hasRealSeasons(series: SonarrSeries): boolean {
  return (series.seasons ?? []).some((season) => season.seasonNumber > 0);
}

function monitoredRealSeasons(series: SonarrSeries): number[] {
  return (series.seasons ?? [])
    .filter((season) => season.seasonNumber > 0 && season.monitored)
    .map((season) => season.seasonNumber)
    .sort((a, b) => a - b);
}

/**
 * The seasons someone asked for when the series was added: those Sonarr monitors, when
 * only some of its real seasons are monitored. Every season monitored means the whole show
 * was requested, which the pilot baseline exists for, so nothing counts as requested then.
 */
export function selectRequestedSeasons(series: SonarrSeries): number[] {
  const realSeasons = (series.seasons ?? []).filter((season) => season.seasonNumber > 0);
  const monitored = monitoredRealSeasons(series);
  return monitored.length < realSeasons.length ? monitored : [];
}

/** The next season with real episodes in Sonarr, skipping gaps and ignoring specials. */
function findNextRealSeason(realEpisodes: SonarrEpisode[], currentSeasonNumber: number): number | null {
  return [...new Set(realEpisodes.map((episode) => episode.seasonNumber))]
    .filter((seasonNumber) => seasonNumber > currentSeasonNumber)
    .sort((a, b) => a - b)[0] ?? null;
}

/**
 * Returns the season to expand when the watched episode is the last one Sonarr lists
 * for its season. Unaired episodes Sonarr already knows about count, so a season still
 * airing only triggers on its announced finale, never its latest aired episode.
 */
export function selectFinaleNextSeason(episodes: SonarrEpisode[], currentSeasonNumber: number, currentEpisodeNumber: number): number | null {
  const realEpisodes = episodes.filter(isRealSeasonEpisode);
  const currentSeasonEpisodes = realEpisodes.filter((episode) => episode.seasonNumber === currentSeasonNumber);
  if (currentSeasonEpisodes.length === 0) return null;
  const lastEpisodeNumber = Math.max(...currentSeasonEpisodes.map((episode) => episode.episodeNumber));
  // An episode beyond Sonarr's last means stale Sonarr data or mismatched numbering,
  // neither of which proves the season has ended.
  if (currentEpisodeNumber !== lastEpisodeNumber) return null;
  return findNextRealSeason(realEpisodes, currentSeasonNumber);
}

export function selectEarlyPrefetchEpisodes(
  episodes: SonarrEpisode[],
  currentSeasonNumber: number,
  currentEpisodeNumber: number,
  triggerEpisodesRemaining: number,
  episodeCount: number,
): { episodesRemaining: number; nextSeasonNumber: number | null; episodes: SonarrEpisode[] } {
  const realEpisodes = episodes.filter(isRealSeasonEpisode);
  const currentSeasonEpisodes = realEpisodes.filter((episode) => episode.seasonNumber === currentSeasonNumber);
  const episodesRemaining = currentSeasonEpisodes.filter((episode) => episode.episodeNumber > currentEpisodeNumber).length;
  if (episodesRemaining > triggerEpisodesRemaining) return { episodesRemaining, nextSeasonNumber: null, episodes: [] };
  const nextSeasonNumber = findNextRealSeason(realEpisodes, currentSeasonNumber);
  if (nextSeasonNumber === null) return { episodesRemaining, nextSeasonNumber: null, episodes: [] };
  return {
    episodesRemaining,
    nextSeasonNumber,
    // Episode 1 (the pilot) is excluded, so the upper bound includes its offset.
    episodes: realEpisodes
      .filter((episode) => episode.seasonNumber === nextSeasonNumber && episode.episodeNumber > 1 && episode.episodeNumber <= episodeCount + 1)
      .sort((a, b) => a.episodeNumber - b.episodeNumber),
  };
}

/**
 * A Sonarr episode file can represent more than one episode. Deletion must be
 * decided per file, not per episode, so a retained pilot protects its shared file.
 */
export function selectEpisodeFilesToDelete(episodes: SonarrEpisode[], shouldDeleteEpisode: (episode: SonarrEpisode) => boolean): number[] {
  const deletionCandidates = new Set<number>();
  const protectedFiles = new Set<number>();
  for (const episode of episodes) {
    const fileId = episode.episodeFileId;
    if (!episode.hasFile || !fileId || fileId <= 0) continue;
    if (shouldDeleteEpisode(episode)) deletionCandidates.add(fileId);
    else protectedFiles.add(fileId);
  }
  return [...deletionCandidates].filter((fileId) => !protectedFiles.has(fileId));
}

export function calculateRollingPlan(series: SonarrSeries, episodes: SonarrEpisode[], retainedSeasons: number[], deleteFiles: boolean, prefetchedEpisodeIds: number[] = [], exclusions: RollingExclusions = NO_EXCLUSIONS) {
  const excluded = exclusionCheck(exclusions);
  const retained = new Set(retainedSeasons.filter((seasonNumber) => !excluded.season(seasonNumber)));
  const prefetched = new Set(prefetchedEpisodeIds);
  const realEpisodes = episodes.filter(isRealSeasonEpisode);
  const isExcluded = (episode: SonarrEpisode) => excluded.episode(episode.seasonNumber, episode.episodeNumber);
  const targetMonitored = (episode: SonarrEpisode) => !isExcluded(episode) &&
    (episode.episodeNumber === 1 || retained.has(episode.seasonNumber) || prefetched.has(episode.id));
  const episodesToMonitor = realEpisodes.filter((episode) => targetMonitored(episode) && !episode.monitored);
  const episodesToUnmonitor = realEpisodes.filter((episode) => !targetMonitored(episode) && episode.monitored);
  // Sonarr search commands are only for files that are actually missing. A
  // monitored episode with a file needs no search, including during initial
  // enrolment of an already-complete series.
  const pilotSearches = realEpisodes.filter((episode) =>
    episode.episodeNumber === 1 && !retained.has(episode.seasonNumber) && !episode.hasFile && targetMonitored(episode)
  );
  const seasonSearches = [...retained]
    .filter((seasonNumber) => realEpisodes.some((episode) => episode.seasonNumber === seasonNumber && !episode.hasFile && targetMonitored(episode)))
    .sort((a, b) => a - b);

  return {
    retainedSeasons: [...retained].sort((a, b) => a - b),
    seriesMonitoringUpdate: series.monitored !== true || series.monitorNewItems !== "none",
    seasonMonitoringToDisable: (series.seasons ?? []).filter((season) =>
      season.seasonNumber > 0 && !retained.has(season.seasonNumber) && season.monitored
    ),
    seasonMonitoringToEnable: (series.seasons ?? []).filter((season) =>
      season.seasonNumber > 0 && retained.has(season.seasonNumber) && !season.monitored
    ),
    episodesToMonitor,
    episodesToUnmonitor,
    pilotSearches,
    seasonSearches,
    // Excluded episodes are only unmonitored; their existing files stay playable.
    filesToDelete: deleteFiles
      ? selectEpisodeFilesToDelete(episodes, (episode) => isRealSeasonEpisode(episode) && !targetMonitored(episode) && !isExcluded(episode))
      : [],
    isTargetMonitored: targetMonitored,
  };
}

export function getDroppedSeasons(series: SonarrSeries, retainedSeasons: number[]): number[] {
  const retained = new Set(retainedSeasons);
  return (series.seasons ?? [])
    .map((season) => season.seasonNumber)
    .filter((seasonNumber) => seasonNumber > 0 && !retained.has(seasonNumber));
}

export function calculateProjectedSavings(
  series: SonarrSeries,
  episodes: SonarrEpisode[],
  episodeFiles: SonarrEpisodeFile[],
  droppedSeasons: number[]
): number {
  const sizeByFileId = new Map(episodeFiles.map((file) => [file.id, file.size]));
  const episodesBySeason = new Map<number, SonarrEpisode[]>();
  for (const episode of episodes) {
    episodesBySeason.set(episode.seasonNumber, [...(episodesBySeason.get(episode.seasonNumber) ?? []), episode]);
  }

  return droppedSeasons.reduce((sum, seasonNumber) => {
    const seasonSize = series.seasons?.find((season) => season.seasonNumber === seasonNumber)?.statistics?.sizeOnDisk ?? 0;
    // A dropped season still keeps its pilot (episode 1) monitored, so that file's
    // size isn't actually reclaimed — subtract it out of the season's total.
    const pilot = episodesBySeason.get(seasonNumber)?.find((episode) => episode.episodeNumber === 1);
    const pilotSize = pilot?.episodeFileId ? sizeByFileId.get(pilot.episodeFileId) ?? 0 : 0;
    return sum + Math.max(0, seasonSize - pilotSize);
  }, 0);
}

/**
 * The connection a source's watch events are stored under, and the URL fallback the same
 * server's older events may still be stored under (see history-sync.ts).
 */
type SourceConnection = { connection: string; fallbackConnection?: string };

export class PacearrServices {
  private readonly plexArtwork: PlexArtworkService;
  private readonly sessionMonitor: PlexSessionMonitor;
  private readonly sonarrTags: SonarrTagMirror;
  private sessionCheckTrigger?: () => void;
  private monitorStopping = false;
  /** Serializes all Sonarr and rolling-state mutations for an individual series. */
  private readonly activeSeriesOperations = new Map<number, number>();
  /**
   * Orders unenrolments against season-check snapshots. A counter rather than a clock,
   * so two events in the same millisecond still have a definite order.
   */
  private seasonCheckSequence = 0;
  /** The sequence of each series' latest unenrolment, so a season check skips snapshots taken before it. */
  private readonly unenrolledAt = new Map<number, number>();
  private readonly sourceIdentityThrottles = new Map<"plex" | "tautulli", ResolutionThrottle>();
  private readonly sourceIdentityScopes = new Map<"plex" | "tautulli", string>();
  /** The last Tautulli connection resolved, so a change is logged once rather than every run. */
  private lastTautulliConnection: string | null = null;
  /** Event-side rolling work deferred while another job owns the same series. */
  private readonly pendingRollingRetries = new Set<string>();
  private nextEnrollmentOperation = 0;

  constructor(private readonly db: PacearrDatabase, private readonly logger: Logger, private readonly imageCache: ImageCacheService, dataDir: string, private readonly work = new PendingWork()) {
    this.plexArtwork = new PlexArtworkService(db, logger, dataDir, work);
    this.sessionMonitor = new PlexSessionMonitor(() => this.db.getPlexSettings(), logger, () => this.sessionCheckTrigger?.());
    this.sonarrTags = new SonarrTagMirror(db, logger, () => this.getSonarr(), (seriesId) => this.activeSeriesOperations.has(seriesId), undefined, work);
  }

  startPlexSessionMonitor(triggerSessionCheck: () => void): void {
    if (this.monitorStopping) return;
    this.sessionCheckTrigger = triggerSessionCheck;
    this.sessionMonitor.start();
  }

  restartPlexSessionMonitor(): void {
    if (!this.monitorStopping) this.sessionMonitor.restart();
  }

  stopPlexSessionMonitor(): void {
    this.monitorStopping = true;
    this.sessionCheckTrigger = undefined;
    this.sessionMonitor.stop();
  }

  getPlexSessionMonitorStatus(): PlexSessionMonitorStatus {
    return this.sessionMonitor.getStatus();
  }

  isPlexSessionMonitorLive(): boolean {
    return this.sessionMonitor.getStatus().mode === "live";
  }

  private getSonarr(dryRun = this.db.getAppSettings().dryRun) {
    const settings = this.db.getSonarrSettings();
    if (!settings) throw new Error("Sonarr is not configured.");
    return new SonarrIntegration(settings, this.logger, dryRun);
  }

  private isDryRun() {
    return this.db.getAppSettings().dryRun;
  }

  private getCachedEpisodes(seriesId: number, cache?: EpisodeCache): Promise<SonarrEpisode[]> {
    if (!cache) return this.getSonarr().getEpisodes(seriesId);
    const cached = cache.get(seriesId);
    if (cached) return cached;
    const episodes = this.getSonarr().getEpisodes(seriesId).catch((error) => {
      cache.delete(seriesId);
      throw error;
    });
    cache.set(seriesId, episodes);
    return episodes;
  }

  private acquireSeriesOperation(seriesId: number): number | null {
    if (this.activeSeriesOperations.has(seriesId)) return null;
    const operation = ++this.nextEnrollmentOperation;
    this.activeSeriesOperations.set(seriesId, operation);
    return operation;
  }

  private releaseSeriesOperation(seriesId: number, operation: number): void {
    if (this.activeSeriesOperations.get(seriesId) === operation) this.activeSeriesOperations.delete(seriesId);
  }

  /** Records only confirmed Sonarr deletions, keeping dry-run projections out of savings totals. */
  private async deleteEpisodeFilesAndRecord(input: {
    sonarr: SonarrIntegration;
    seriesId: number;
    title: string;
    rollingShowId: number | null;
    action: string;
    seasonNumber: number | null;
    fileIds: number[];
  }): Promise<number> {
    if (input.fileIds.length === 0) return 0;
    if (this.isDryRun()) {
      await input.sonarr.deleteEpisodeFiles(input.fileIds);
      return 0;
    }

    const filesById = new Map<number, SonarrEpisodeFile>(
      (await input.sonarr.getEpisodeFiles(input.seriesId)).map((file) => [file.id, file])
    );
    await input.sonarr.deleteEpisodeFiles(input.fileIds);
    const reclaimedBytes = input.fileIds.reduce((total, id) => total + (filesById.get(id)?.size ?? 0), 0);
    this.db.recordStorageReclaim({
      rollingShowId: input.rollingShowId,
      sonarrSeriesId: input.seriesId,
      showTitle: input.title,
      action: input.action,
      seasonNumber: input.seasonNumber,
      fileCount: input.fileIds.length,
      bytesReclaimed: reclaimedBytes,
    });
    this.logger.info("Storage reclaim recorded", { seriesId: input.seriesId, title: input.title, action: input.action, seasonNumber: input.seasonNumber, fileCount: input.fileIds.length, reclaimedBytes });
    return reclaimedBytes;
  }

  private getPlex() {
    const settings = this.db.getPlexSettings();
    if (!settings) throw new Error("Plex is not configured.");
    return new PlexIntegration(settings, this.logger, this.work);
  }

  private sourceIdentityScope(source: "plex" | "tautulli", ...connectionValues: string[]): string {
    // Cache keys must not survive an integration change, but must never persist a token.
    const cached = this.sourceIdentityScopes.get(source);
    if (cached) return cached;
    const scope = crypto.scryptSync(JSON.stringify(connectionValues), this.db.getSessionSecret(), 16).toString("hex");
    this.sourceIdentityScopes.set(source, scope);
    return scope;
  }

  invalidateSourceIdentityScope(source: "plex" | "tautulli"): void {
    this.sourceIdentityScopes.delete(source);
  }

  private plexConnection(settings: PlexSettingsInput): SourceConnection {
    const connection = plexHistoryConnection(settings);
    return { connection, fallbackConnection: connection === settings.serverUrl ? undefined : settings.serverUrl };
  }

  /**
   * Asked on every run rather than cached: a different Tautulli can be installed behind
   * the same URL and API key while Pacearr is running, and its reused reference IDs must
   * not be stored as the previous install's.
   */
  private async tautulliConnection(settings: TautulliSettings, tautulli: TautulliIntegration): Promise<SourceConnection> {
    const installId = await tautulli.getInstallId();
    const connection = tautulliHistoryConnection({ baseUrl: settings.baseUrl, installId });
    if (connection !== this.lastTautulliConnection) {
      if (installId) this.logger.info("Tautulli install identified", { baseUrl: settings.baseUrl, installId, previous: this.lastTautulliConnection });
      else this.logger.warn("Tautulli did not report an install ID; identifying its watch events by URL", { baseUrl: settings.baseUrl });
      this.lastTautulliConnection = connection;
    }
    return { connection, fallbackConnection: connection === settings.baseUrl ? undefined : settings.baseUrl };
  }

  async discoverPlexUsers() {
    const owner = this.db.getPlexOwnerIdentity();
    if (!owner) throw new Error("Plex owner is not configured.");
    const users = await this.getPlex().getFriendsAndOwner(owner);
    const cachedUsers = await this.work.all(users.map(async (user) => ({
      ...user,
      avatarUrl: await this.imageCache.ensureAvatarCached(user.plexUserId, user.avatarUrl),
    })));
    const storedUsers = this.db.upsertUsers(cachedUsers);
    this.logger.info("Plex users discovered", { users: storedUsers.length });
    // Plex events imported before their viewer was discovered are stored without a
    // user, and a later import ignores them as duplicates, so link them here.
    // Plex's server-history endpoint reports the server owner as its local account
    // ID (normally "1"), not the Plex.tv account ID used elsewhere. Both share one
    // column, so an ID claimed by more than one user is left unlinked rather than
    // guessed: a wrong link would drive another viewer's progress and cleanup.
    // Expansion or prefetch implied by the refreshed progress is left to the next
    // rolling reconcile, as for other history repairs.
    const claims = new Map<string, Set<number>>();
    const claim = (accountId: string, userId: number) => claims.set(accountId, (claims.get(accountId) ?? new Set()).add(userId));
    for (const user of this.db.listUsers()) if (user.plexAccountId) claim(user.plexAccountId, user.id);
    const ownerUser = storedUsers.find((user) => user.plexUserId === owner.plexId);
    if (ownerUser) claim("1", ownerUser.id);
    const linkedUserIds = new Set<number>();
    for (const [accountId, userIds] of claims) {
      if (userIds.size !== 1) {
        this.logger.warn("Skipped linking Plex history for an account ID claimed by several users", { plexAccountId: accountId, userIds: [...userIds] });
        continue;
      }
      const [userId] = userIds;
      const linkedEvents = this.db.linkUnassignedWatchEventsByPlexAccount(userId!, accountId);
      if (linkedEvents > 0) {
        linkedUserIds.add(userId!);
        this.logger.info("Linked Plex history imported before the user was discovered", { userId, plexAccountId: accountId, linkedEvents });
      }
    }
    this.refreshRollingProgressForUsers(linkedUserIds);
    return storedUsers;
  }

  async listUsers(): Promise<UserListItem[]> {
    const users = this.db.listUsers();
    await this.work.all(users.map(async (user) => {
      if (!user.avatarUrl || user.avatarUrl.startsWith("/images/")) return;
      const cached = await this.imageCache.ensureAvatarCached(user.plexUserId, user.avatarUrl);
      if (cached) this.db.updateUserAvatarUrl(user.id, cached);
    }));
    const activity = this.db.countActiveShowsByUser(this.activityCutoff());
    return this.db.listUsers().map((user) => ({
      ...user,
      activeShowCount: activity.get(user.id)?.activeShowCount ?? 0,
      lastWatchedAt: activity.get(user.id)?.lastWatchedAt ?? null,
    }));
  }

  listShowsDrivenByUser(userId: number): UserShowActivity[] {
    const cutoff = this.activityCutoff();
    // A disabled viewer's watches can't keep anything expanded (every retention
    // calculation in this file filters on user.enabled), so nothing of theirs can read
    // as "Active" here regardless of how recent it was — matching countActiveShowsByUser,
    // which gates the same way for the card this dialog opens from.
    const enabled = this.db.getUser(userId)?.enabled ?? false;
    return this.db.listShowsDrivenByUser(userId).map((show) => ({ ...show, active: enabled && show.seasonNumber > 0 && show.watchedAt >= cutoff }));
  }

  listUnmappedTautulliUsers(): UnmappedTautulliUser[] {
    return this.db.listUnmappedTautulliUsers();
  }

  mapTautulliUser(userId: number, tautulliUserId: string, tautulliUsername: string | null): { linkedEvents: number } {
    const linkedEvents = this.db.transaction(() => {
      this.db.mapTautulliUser(userId, tautulliUserId, tautulliUsername);
      const linked = this.db.linkUnassignedTautulliWatchEvents(userId, tautulliUserId);
      for (const progress of this.db.listLatestWatchProgressForUser(userId)) {
        const rolling = this.db.getRollingShowBySeriesId(progress.sonarrSeriesId);
        if (rolling) this.db.upsertRollingUserProgress(rolling.id, userId, progress.seasonNumber, progress.episodeNumber, progress.watchedAt);
      }
      return linked;
    });
    this.logger.info("Mapped Tautulli user to Pacearr user", { userId, tautulliUserId, tautulliUsername, linkedEvents });
    return { linkedEvents };
  }

  private activityCutoff(): string {
    return new Date(Date.now() - this.db.getAppSettings().viewerActivityWindowDays * 24 * 60 * 60 * 1000).toISOString();
  }

  listShows(options: { enrolledOnly?: boolean; query?: string } = {}): ShowListItem[] {
    const libraryItems = this.db.getSonarrLibraryCache()?.items ?? [];
    const rollingShows = this.db.listRollingShows();
    const enrolled = new Map(rollingShows.map((show) => [show.sonarrSeriesId, show]));
    // Enrolled membership comes from rolling_shows, not the library cache, so a show
    // enrolled after the last library refresh is still listed. Cached Sonarr fields
    // enrich it when present; otherwise it is built from Pacearr's own record.
    const libraryById = new Map(libraryItems.map((item) => [item.series.id, item]));
    const items: SonarrLibraryCacheItem[] = options.enrolledOnly
      ? rollingShows.map((rolling) => libraryById.get(rolling.sonarrSeriesId) ?? {
        series: {
          id: rolling.sonarrSeriesId,
          title: rolling.title,
          year: rolling.year ?? undefined,
          tvdbId: rolling.tvdbId ?? undefined,
          imdbId: rolling.imdbId,
        },
        posterUrl: null,
      })
      : libraryItems;
    const query = options.query?.trim().toLowerCase();
    const appSettings = this.db.getAppSettings();
    const cutoff = new Date(Date.now() - appSettings.viewerActivityWindowDays * 24 * 60 * 60 * 1000).toISOString();
    const matched = items.filter(({ series }) => !query || series.title.toLowerCase().includes(query)).sort((a, b) => a.series.title.localeCompare(b.series.title));
    const progressBySeries = this.db.listLatestUserProgressForSeriesBatch(matched.map(({ series }) => series.id), cutoff);
    return matched.map(({ series, posterUrl }) => {
      const progress = (progressBySeries.get(series.id) ?? []).filter((item) => item.enabled);
      const show = this.buildCachedShowListItem(series, enrolled.get(series.id) ?? null, posterUrl, progress);
      return libraryById.has(series.id) ? show : { ...show, sonarrDetailsUnavailable: true };
    });
  }

  async refreshSonarrLibrary(): Promise<void> {
    const connection = this.db.getSonarrSettings();
    const sonarr = this.getSonarr();
    const series = await sonarr.getSeries();
    const limit = pLimit(5);
    const progress = createProgressLog(this.logger, "Sonarr library refresh progress", series.length, { phase: "posters" });
    const items: SonarrLibraryCacheItem[] = await this.work.all(series.map((item) => limit(async () => {
      const posterUrl = await this.imageCache.ensureSonarrPosterCached(
        item.id,
        sonarr.getPosterUrl(item),
        sonarr.getPosterRequestHeaders(item)
      );
      progress.tick();
      return { series: item, posterUrl };
    })));
    const isConnectionCurrent = () => {
      const current = this.db.getSonarrSettings();
      return connection?.baseUrl === current?.baseUrl && connection?.apiKey === current?.apiKey;
    };
    if (!isConnectionCurrent()) {
      // Saving the connection queues a fresh refresh; its series IDs and tags will
      // belong to that connection, unlike the snapshot this run read.
      this.logger.warn("Skipped Sonarr library cache save, deleted-series cleanup and tag reconcile because the connection changed during the library refresh");
      return;
    }
    const generatedAt = this.db.saveSonarrLibraryCache(items);
    this.logger.info("Sonarr library cache refreshed", { shows: items.length, generatedAt });
    await this.removeSeriesDeletedFromSonarr(series, sonarr, isConnectionCurrent);
    if (!isConnectionCurrent()) return;
    // Runs after the deleted-series check so a removed record is not tagged again.
    await this.sonarrTags.reconcile(series, isConnectionCurrent);
  }

  /**
   * Drops Pacearr's own records (an enrolment or an ignore) for a series Sonarr no longer
   * has, so it cannot linger on the Enrolled or Ignored tab with no way to act on it.
   * Absence from the series list is only a lead: each series is confirmed by a direct
   * lookup, and only a 404 counts. An empty list is never trusted, so an empty or
   * misconfigured Sonarr cannot wipe every enrolment.
   */
  private async removeSeriesDeletedFromSonarr(series: SonarrSeries[], sonarr: SonarrIntegration, isConnectionCurrent: () => boolean): Promise<void> {
    if (series.length === 0) {
      this.logger.debug("Skipped deleted-series check because Sonarr returned no series");
      return;
    }
    const present = new Set(series.map((item) => item.id));
    const rollingBySeries = new Map(this.db.listRollingShows().filter((show) => !present.has(show.sonarrSeriesId)).map((show) => [show.sonarrSeriesId, show]));
    const ignoredBySeries = new Map(this.db.listIgnoredRecommendations().filter((record) => !present.has(record.sonarrSeriesId)).map((record) => [record.sonarrSeriesId, record]));
    // A queued tag removal outlives the record that queued it (restore deletes the ignore
    // record), so a series with only a queued removal is checked too.
    const queuedRemovalIds = new Set(this.db.listSonarrTagRemovals().map((entry) => entry.sonarrSeriesId).filter((seriesId) => !present.has(seriesId)));
    const candidateIds = [...new Set([...rollingBySeries.keys(), ...ignoredBySeries.keys(), ...queuedRemovalIds])];
    if (candidateIds.length === 0) {
      this.logger.debug("No Pacearr records or queued tag removals reference a series missing from Sonarr");
      return;
    }

    const dryRun = this.isDryRun();
    let removed = 0;
    const canContinue = () => {
      if (isConnectionCurrent()) return true;
      this.logger.warn("Stopped Sonarr deleted-series cleanup because the connection changed", { candidates: candidateIds.length, removed });
      return false;
    };
    for (const seriesId of candidateIds) {
      if (!canContinue()) return;
      const rolling = rollingBySeries.get(seriesId) ?? null;
      const title = rolling?.title ?? ignoredBySeries.get(seriesId)?.title ?? String(seriesId);
      try {
        try {
          await sonarr.getSeriesById(seriesId);
          continue; // Still in Sonarr; the list was a stale read.
        } catch (error) {
          if (!isNotFoundError(error)) throw error;
        }
        if (!canContinue()) return;
        const details = { seriesId, enrolled: Boolean(rolling), ignored: ignoredBySeries.has(seriesId) };
        const hasRecord = details.enrolled || details.ignored;
        if (dryRun && !hasRecord) continue;
        if (dryRun) {
          // Dry run changes nothing, Pacearr's own records included; it only previews.
          this.db.addHistory("info", "dry_run.show.removed_from_sonarr", title, { ...details, dryRun });
          this.logger.info("Dry run: would remove Pacearr records for a series deleted from Sonarr", { ...details, title });
          continue;
        }
        const enrollmentRemoved = rolling ? await this.removeEnrollmentOfDeletedSeries(rolling, isConnectionCurrent) : true;
        if (!canContinue()) return;
        if (!enrollmentRemoved) continue;
        // No Sonarr tag removal: the series, and its tags, are already gone from Sonarr.
        // Drop any queued one without sending it, so it cannot apply to a reused ID later.
        const droppedTagRemovals = this.db.clearSonarrTagRemovalsForSeries(seriesId);
        if (!hasRecord) {
          this.logger.info("Dropped queued Sonarr tag removals for a series deleted from Sonarr", { seriesId, droppedTagRemovals });
          continue;
        }
        this.db.unignoreRecommendation(seriesId);
        this.db.removeRecommendationFromCache(seriesId);
        this.db.addHistory("info", "show.removed_from_sonarr", title, { ...details, dryRun });
        this.logger.info("Removed Pacearr records for a series deleted from Sonarr", { ...details, title });
        removed++;
      } catch (error) {
        // Kept for the next library refresh to retry.
        this.logger.warn("Skipped removing Pacearr records for a series missing from Sonarr", { seriesId, title, error: error instanceof Error ? error.message : String(error) });
      }
    }
    this.logger.info("Deleted-series check complete", { candidates: candidateIds.length, removed, dryRun });
  }

  /** Returns false when a busy show or changed connection keeps the enrolment. */
  private async removeEnrollmentOfDeletedSeries(rolling: RollingShowRecord, isConnectionCurrent: () => boolean): Promise<boolean> {
    const operation = this.acquireSeriesOperation(rolling.sonarrSeriesId);
    if (operation === null) {
      this.logger.info("Skipped removing a deleted series' enrolment while another show operation is running", { rollingShowId: rolling.id, seriesId: rolling.sonarrSeriesId, title: rolling.title });
      return false;
    }
    try {
      // Sonarr can delete its record while Plex keeps the show, still wearing Pacearr's
      // overlays. Restore those first; a failure keeps the enrolment and its backups.
      const artwork = this.db.listPlexArtwork(rolling.id);
      if (artwork.length > 0) await this.plexArtwork.restoreAll(this.getPlex(), rolling.id, { skipMissingItems: true });
      // A restore already sent may finish after Sonarr settings change. Preserve the
      // enrolment and its backups until a refresh of the saved connection confirms it.
      if (!isConnectionCurrent()) return false;
      this.db.deleteRollingShow(rolling.id);
      this.db.completeNewShowTriageEnrollment(rolling.sonarrSeriesId);
      this.plexArtwork.removeBackups(artwork);
      return true;
    } finally {
      this.releaseSeriesOperation(rolling.sonarrSeriesId, operation);
    }
  }

  /** Returns how many shows were automatically enrolled. */
  async triageNewSonarrSeries(): Promise<number> {
    const settings = this.db.getAppSettings();
    if (!settings.newShowTriageEnabled) return 0;

    const activationAt = settings.newShowTriageEnabledAt;
    const enabledAtMs = activationAt ? Date.parse(activationAt) : Number.NaN;
    if (!Number.isFinite(enabledAtMs)) {
      // This can only happen if an administrator manually edited the stored setting.
      // Skipping is safer than accidentally applying a baseline to an older library.
      this.logger.warn("Skipped new-show triage because its activation time is missing or invalid");
      return 0;
    }

    const seasonSearchActivation = settings.searchNewlyMonitoredSeasonsActivation;
    // Taken before the request, so an unenrolment during it counts as after the snapshot.
    const seriesFetchedAt = ++this.seasonCheckSequence;
    const series = await this.getSonarr().getSeries();
    if (!this.isCurrentNewShowTriageActivation(activationAt)) {
      this.logger.info("Stopped new Sonarr show triage after its activation changed");
      return 0;
    }
    const fallbackBaselineExists = Boolean(this.db.getNewShowTriageFallbackBaselineAt());
    const knownTriageIds = this.db.listKnownNewShowTriageIds();
    const candidates = series.filter((item) => {
      const addedAtMs = item.added ? Date.parse(item.added) : Number.NaN;
      if (Number.isFinite(addedAtMs)) return addedAtMs >= enabledAtMs && !knownTriageIds.has(item.id);
      // An older/non-standard Sonarr response that omits `added` cannot establish
      // whether an existing series predates the setting. Baseline that first response
      // instead; only IDs absent from a later poll count as new.
      return fallbackBaselineExists && !knownTriageIds.has(item.id);
    });

    if (!fallbackBaselineExists && !settings.dryRun) {
      this.db.transaction(() => {
      for (const item of series) {
        const addedAtMs = item.added ? Date.parse(item.added) : Number.NaN;
        if (!Number.isFinite(addedAtMs) || addedAtMs < enabledAtMs) {
          this.db.recordNewShowTriage({ seriesId: item.id, title: item.title, addedAt: item.added ?? null, decision: "baseline" });
        }
      }
      this.db.setNewShowTriageFallbackBaselineAt(new Date().toISOString());
      });
    }

    const errors: string[] = [];
    const repairHistoryAfterTriage = this.db.hasPlexConnection() || this.db.hasTautulliConnection();
    const automaticallyEnrolledSeriesIds = new Set<number>();
    for (const item of candidates) {
      const episodeCount = item.statistics?.totalEpisodeCount ?? item.statistics?.episodeCount ?? 0;
      const decision = episodeCount > settings.newShowTriageEpisodeThreshold ? "enroll" : "search";
      if (settings.dryRun) {
        this.logger.info("Dry run: would triage new Sonarr series", {
          seriesId: item.id,
          title: item.title,
          addedAt: item.added ?? null,
          episodeCount,
          threshold: settings.newShowTriageEpisodeThreshold,
          decision,
        });
        continue;
      }
      if (!this.isCurrentNewShowTriageActivation(activationAt)) {
        this.logger.info("Stopped new Sonarr show triage after its activation changed");
        break;
      }

      try {
        if (decision === "enroll") {
          const existingEnrollment = this.db.getRollingShowBySeriesId(item.id);
          if (existingEnrollment) {
            if (this.db.hasPendingNewShowTriageEnrollment(item.id)) {
              await this.resumeEnrollment(item.id, existingEnrollment, { applyBaseline: true, importHistory: false, deferFileDeletion: repairHistoryAfterTriage, requestedSeasons: this.db.getNewShowTriageRequestedSeasons(item.id) });
              this.db.completeNewShowTriageEnrollment(item.id);
            } else {
              // A rolling row that Pacearr did not mark pending belongs to a manual
              // enrollment. Do not apply the automatic pilot baseline to it.
              this.db.recordNewShowTriage({ seriesId: item.id, title: item.title, addedAt: item.added ?? null, decision: "enroll" });
              this.logger.info("Skipped automatic triage for an already manually enrolled Sonarr series", { seriesId: item.id, title: item.title });
              continue;
            }
          } else {
            // beginEnrollment creates the rolling-show row synchronously after its
            // series read. Mark only that established row as automatic before the
            // subsequent Sonarr mutations can partially fail.
            const enrollment = await this.beginEnrollment(item.id, { applyBaseline: true, importHistory: false, deferFileDeletion: repairHistoryAfterTriage });
            try {
              // Classified from the series as read before any Sonarr change, and stored with
              // the marker, so a retry after a partial baseline does not reclassify a whole-show
              // request from the monitoring that baseline already changed.
              const requestedSeasons = selectRequestedSeasons(enrollment.series);
              this.db.startNewShowTriageEnrollment({ seriesId: item.id, title: item.title, addedAt: item.added ?? null, requestedSeasons });
              await this.completeEnrollment(enrollment.series, enrollment.rolling, enrollment.operation, { applyBaseline: true, importHistory: false, deferFileDeletion: repairHistoryAfterTriage, requestedSeasons });
              this.db.completeNewShowTriageEnrollment(item.id);
            } catch (error) {
              // completeEnrollment releases in its finally block; this also releases
              // if persisting the marker failed before it could take ownership.
              this.releaseSeriesOperation(item.id, enrollment.operation);
              throw error;
            }
          }
        } else {
          const searchResult = await this.searchNewSonarrSeries(item.id);
          if (searchResult === "enrolled") {
            this.db.recordNewShowTriage({ seriesId: item.id, title: item.title, addedAt: item.added ?? null, decision: "enroll" });
            this.logger.info("Skipped automatic search for an already enrolled Sonarr series", { seriesId: item.id, title: item.title });
            continue;
          }
          if (searchResult === "dry-run") {
            // Left unrecorded, like any dry-run arrival, so a later live poll searches it.
            this.logger.info("Dry run: would triage new Sonarr series", { seriesId: item.id, title: item.title, addedAt: item.added ?? null, episodeCount, threshold: settings.newShowTriageEpisodeThreshold, decision });
            continue;
          }
        }
        if (decision === "enroll") automaticallyEnrolledSeriesIds.add(item.id);
        this.db.recordNewShowTriage({
          seriesId: item.id,
          title: item.title,
          addedAt: item.added ?? null,
          decision,
          // SeriesSearch only covers what is monitored now; later seasons are searched as they become monitored.
          // The record is left empty, for the first active poll to fill, when Sonarr listed no seasons or when
          // the season check is not on this poll's activation: turning it on clears every record, and a write
          // from this poll's older snapshot after that would survive the clear.
          ...(decision === "search" && hasRealSeasons(item) && this.isCurrentSeasonSearchActivation(seasonSearchActivation)
            ? { searchedSeasons: monitoredRealSeasons(item) }
            : {}),
        });
        this.db.addHistory("info", "show.auto_triaged", item.title, { seriesId: item.id, episodeCount, threshold: settings.newShowTriageEpisodeThreshold, decision });
        this.logger.info("New Sonarr series triaged", { seriesId: item.id, title: item.title, episodeCount, threshold: settings.newShowTriageEpisodeThreshold, decision });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${item.title}: ${message}`);
        this.logger.error("New Sonarr series triage failed", { seriesId: item.id, title: item.title, decision, error: message });
      }
    }
    if (settings.searchNewlyMonitoredSeasonsEnabled && this.isCurrentSeasonSearchActivation(seasonSearchActivation)) {
      errors.push(...await this.searchNewlyMonitoredSeasons(series, seriesFetchedAt, seasonSearchActivation));
    }
    if (repairHistoryAfterTriage && automaticallyEnrolledSeriesIds.size > 0) {
      let historyReconciled = false;
      try {
        const result = await this.reconcileFullHistory({ reconcileActiveProgress: true });
        historyReconciled = result.ok;
        if (!result.ok) {
          const message = result.errors?.join("; ") || "history reconciliation completed with errors";
          errors.push(`history repair: ${message}`);
          this.logger.warn("New Sonarr show triage history reconciliation completed with errors; preserving files", { enrolledShows: automaticallyEnrolledSeriesIds.size, errors: result.errors?.length ?? 0 });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`history repair: ${message}`);
        this.logger.error("New Sonarr show triage history repair failed", { enrolledShows: automaticallyEnrolledSeriesIds.size, error: message });
      }
      for (const seriesId of automaticallyEnrolledSeriesIds) {
        const rolling = this.db.getRollingShowBySeriesId(seriesId);
        if (!rolling) continue;
        const operation = this.acquireSeriesOperation(seriesId);
        if (operation === null) {
          this.logger.info("Skipped automatic history repair while another show operation is running", { rollingShowId: rolling.id, seriesId, title: rolling.title });
          continue;
        }
        try {
          this.seedRollingProgressFromWatchHistory(seriesId, rolling.id);
          // Positions first, so the pass that deletes files keeps what they expanded
          // or prefetched, as the rolling reconcile does.
          await this.applyActiveViewerPositions(rolling, "auto-triage-history");
          const current = this.db.getRollingShow(rolling.id) ?? rolling;
          await this.applyMonitoringPlan(seriesId, "auto-triage-history", this.getCleanupRetention(current).retainedSeasons, false, [], historyReconciled ? undefined : false);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          errors.push(`${rolling.title} history repair: ${message}`);
          this.logger.error("New Sonarr show triage history repair failed for show", { rollingShowId: rolling.id, seriesId, title: rolling.title, error: message });
        } finally {
          this.releaseSeriesOperation(seriesId, operation);
        }
      }
    }
    if (errors.length > 0) {
      const errorLimit = 25;
      this.db.addHistory("warn", "show.auto_triage", "New Sonarr show triage", { candidates: candidates.length, errors: errors.slice(0, errorLimit), ...(errors.length > errorLimit ? { omittedErrors: errors.length - errorLimit } : {}) });
      this.logger.warn("New Sonarr show triage complete with errors", { candidates: candidates.length, errors: errors.length });
    }
    return automaticallyEnrolledSeriesIds.size;
  }

  private isCurrentNewShowTriageActivation(activationAt: string | null): boolean {
    const settings = this.db.getAppSettings();
    return settings.newShowTriageEnabled && settings.newShowTriageEnabledAt === activationAt;
  }

  /** The season check is still on, under the activation number the poll started with. */
  private isCurrentSeasonSearchActivation(activation: number): boolean {
    const settings = this.db.getAppSettings();
    return settings.newShowTriageEnabled
      && settings.searchNewlyMonitoredSeasonsEnabled
      && settings.searchNewlyMonitoredSeasonsActivation === activation;
  }

  /**
   * With search on add turned off in Seerr, nothing searches a season requested later
   * for a show Pacearr is not pacing: Seerr only monitors it. Each season is searched
   * once, on the poll that first sees it monitored. Enrolled shows are skipped, because
   * rolling reconcile owns their monitoring and would trim a requested season it does
   * not retain. Returns errors for the triage summary; a failed season stays unrecorded
   * and is retried next poll.
   */
  private async searchNewlyMonitoredSeasons(series: SonarrSeries[], seriesFetchedAt: number, activation: number): Promise<string[]> {
    const errors: string[] = [];
    const seriesById = new Map(series.map((item) => [item.id, item]));
    // An unenrolment before this snapshot is already reflected in it.
    for (const [seriesId, unenrolledAt] of this.unenrolledAt) if (unenrolledAt < seriesFetchedAt) this.unenrolledAt.delete(seriesId);
    for (const { seriesId } of this.db.listTriagedSeries()) {
      if (!this.isCurrentSeasonSearchActivation(activation)) {
        this.logger.info("Stopped searching newly monitored seasons after its setting changed");
        break;
      }
      const item = seriesById.get(seriesId);
      if (!item) continue;
      // Every read and write of the recorded seasons happens under the series lock, so
      // it cannot interleave with removeShow resetting them. A held lock is retried on
      // the next poll.
      const operation = this.acquireSeriesOperation(seriesId);
      if (operation === null) {
        this.logger.info("Skipped checking newly monitored seasons while another show operation is running", { seriesId, title: item.title });
        continue;
      }
      try {
        const result = await this.searchNewlyMonitoredSeasonsForSeries(item, seriesFetchedAt, activation);
        errors.push(...result.errors);
        if (result.activationChanged) {
          this.logger.info("Stopped searching newly monitored seasons after its setting changed");
          break;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${item.title} newly monitored seasons: ${message}`);
        this.logger.error("Checking newly monitored seasons failed", { seriesId, title: item.title, error: message });
      } finally {
        this.releaseSeriesOperation(seriesId, operation);
      }
    }
    return errors;
  }

  /** Caller holds the series lock. `item` is the poll's Sonarr snapshot, taken at sequence `seriesFetchedAt`. */
  private async searchNewlyMonitoredSeasonsForSeries(item: SonarrSeries, seriesFetchedAt: number, activation: number): Promise<{ errors: string[]; activationChanged: boolean }> {
    const errors: string[] = [];
    // An unenrolment after the snapshot monitored every season, which the snapshot does
    // not show yet. Comparing against it would record the pilot-only state and the next
    // poll would search every season, so wait for that poll's snapshot instead.
    if ((this.unenrolledAt.get(item.id) ?? 0) > seriesFetchedAt) return { errors, activationChanged: false };
    // Re-read rather than trust the poll's start: an earlier row's search awaited
    // Sonarr, and an unenrolment may have reset this row meanwhile.
    const searchedSeasons = this.db.getNewShowTriageSearchedSeasons(item.id);
    if (searchedSeasons === undefined) return { errors, activationChanged: false };
    if (this.db.getRollingShowBySeriesId(item.id)) {
      // removeShow forgets the recorded seasons on unenrolment; forgetting them here as
      // well covers an unenrolment that re-monitored Sonarr but failed before removing
      // the row.
      if (searchedSeasons !== null) this.db.setNewShowTriageSearchedSeasons(item.id, null);
      return { errors, activationChanged: false };
    }
    // Recording or pruning from a list with no seasons would store nothing as monitored,
    // and the next poll would search every monitored season. Wait for a list that has them.
    if (!hasRealSeasons(item)) return { errors, activationChanged: false };
    const monitored = monitoredRealSeasons(item);
    if (searchedSeasons === null) {
      // Not checked since the setting was turned on, triaged before seasons were
      // recorded, or unenrolled: nothing is known to be newly requested, so record
      // without searching.
      this.db.setNewShowTriageSearchedSeasons(item.id, monitored);
      return { errors, activationChanged: false };
    }

    const searched = new Set(searchedSeasons);
    const newSeasons = monitored.filter((seasonNumber) => !searched.has(seasonNumber));
    // Dropping seasons that are no longer monitored means a season requested again
    // after being unmonitored is searched again. This applies even when nothing is
    // searched now, such as in dry run.
    const stillMonitored = monitored.filter((seasonNumber) => searched.has(seasonNumber));
    if (stillMonitored.length !== searchedSeasons.length) this.db.setNewShowTriageSearchedSeasons(item.id, stillMonitored);
    if (newSeasons.length === 0) return { errors, activationChanged: false };
    if (this.isDryRun()) {
      this.logger.info("Dry run: would search newly monitored seasons", { seriesId: item.id, title: item.title, seasons: newSeasons });
      return { errors, activationChanged: false };
    }

    const searchedNow: number[] = [];
    let activationChanged = false;
    for (const seasonNumber of newSeasons) {
      // Settings can change while a search awaits Sonarr. A season left unsearched
      // stays unrecorded, so a later live poll searches it; a dry-run-blocked
      // search must not be recorded as done, hence the explicit live client.
      if (!this.isCurrentSeasonSearchActivation(activation)) {
        activationChanged = true;
        break;
      }
      if (this.isDryRun()) break;
      try {
        await this.getSonarr(false).searchSeason(item.id, seasonNumber);
        searchedNow.push(seasonNumber);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${item.title} season ${seasonNumber} search: ${message}`);
        this.logger.error("Search of a newly monitored season failed", { seriesId: item.id, title: item.title, seasonNumber, error: message });
      }
    }
    if (searchedNow.length > 0) {
      // Turning the setting back on clears every record so the next poll starts afresh;
      // writing this series' record after that would bring back the old one.
      if (this.isCurrentSeasonSearchActivation(activation)) {
        this.db.setNewShowTriageSearchedSeasons(item.id, [...stillMonitored, ...searchedNow].sort((a, b) => a - b));
      } else {
        activationChanged = true;
      }
      this.db.addHistory("info", "show.auto_triage_season_searched", item.title, { seriesId: item.id, seasons: searchedNow });
      this.logger.info("Searched newly monitored seasons", { seriesId: item.id, title: item.title, seasons: searchedNow });
    }
    return { errors, activationChanged };
  }

  private async searchNewSonarrSeries(seriesId: number): Promise<"searched" | "enrolled" | "dry-run"> {
    const operation = this.acquireSeriesOperation(seriesId);
    if (operation === null) throw new Error("Another operation is already running for this show.");
    try {
      // The candidate list is a snapshot. A manual enrollment may have completed
      // before this search obtained its series lock.
      if (this.db.getRollingShowBySeriesId(seriesId)) return "enrolled";
      // Dry run may have been enabled since the poll read its settings. The Sonarr
      // client would block the search without failing, and the arrival would be
      // recorded as searched, so check now and send with the matching live client.
      if (this.isDryRun()) return "dry-run";
      await this.getSonarr(false).searchSeries(seriesId);
      return "searched";
    } finally {
      this.releaseSeriesOperation(seriesId, operation);
    }
  }

  private buildCachedShowListItem(
    series: SonarrSeries,
    rolling: ReturnType<PacearrDatabase["getRollingShowBySeriesId"]>,
    posterUrl: string | null,
    viewers: ShowUserProgress[] = []
  ): ShowListItem {
    return {
      sonarrSeriesId: series.id,
      title: series.title,
      year: series.year ?? null,
      tvdbId: series.tvdbId ?? null,
      imdbId: series.imdbId ?? null,
      enrolled: Boolean(rolling),
      rollingShowId: rolling?.id ?? null,
      expandedSeasons: rolling?.expandedSeasons ?? [],
      lastActivityAt: rolling?.lastActivityAt ?? null,
      posterUrl,
      status: series.status ?? null,
      seasonCount: series.seasons?.filter((season) => season.seasonNumber > 0).length ?? 0,
      episodeCount: series.seasons?.reduce((sum, season) => sum + (season.statistics?.episodeCount ?? 0), 0) ?? 0,
      sizeOnDiskBytes: series.statistics?.sizeOnDisk ?? 0,
      viewerCount: new Set(viewers.map((item) => item.userId)).size,
      viewers,
    };
  }

  async getShowDetail(seriesId: number): Promise<ShowDetailResponse> {
    const sonarr = this.getSonarr();
    const rolling = this.db.getRollingShowBySeriesId(seriesId);
    const [series, episodes] = await this.work.all([
      sonarr.getSeriesById(seriesId),
      sonarr.getEpisodes(seriesId),
    ]);
    const watchStats = this.db.listWatchStatsForSeries(series.id);
    const seasonWatchStats = this.db.listSeasonWatchStatsForSeries(series.id);
    const statsByEpisode = new Map(watchStats.map((stat) => [`${stat.seasonNumber}:${stat.episodeNumber}`, stat]));
    const statsBySeason = new Map(seasonWatchStats.map((stat) => [stat.seasonNumber, stat]));
    const appSettings = this.db.getAppSettings();
    const cutoff = new Date(Date.now() - appSettings.viewerActivityWindowDays * 24 * 60 * 60 * 1000).toISOString();
    const progress = this.db.listLatestUserProgressForSeries(series.id, cutoff);
    const currentUserIds = new Set(progress.map((item) => item.userId));
    const historyProgress = this.db.listLatestUserProgressForSeries(series.id).filter((item) => !currentUserIds.has(item.userId));

    const realEpisodes = episodes.filter(isRealSeasonEpisode);
    const episodesBySeason = new Map<number, SonarrEpisode[]>();
    for (const episode of realEpisodes) {
      episodesBySeason.set(episode.seasonNumber, [...(episodesBySeason.get(episode.seasonNumber) ?? []), episode]);
    }

    const exclusions = rolling ? this.db.getRollingExclusions(rolling.id) : NO_EXCLUSIONS;
    const excluded = exclusionCheck(exclusions);
    // Mirrors getActiveRetainedSeasons: a viewer on an excluded item retains nothing.
    const retainedSeasons = [...new Set(progress
      .filter((item) => item.enabled && !excluded.episode(item.seasonNumber, item.episodeNumber))
      .map((item) => item.seasonNumber))]
      .filter((seasonNumber) => seasonNumber > 0);
    const episodeKeys = new Set(realEpisodes.map((episode) => `${episode.seasonNumber}:${episode.episodeNumber}`));
    const prefetchedWithUsers = rolling ? this.db.listPrefetchedEpisodesWithUsers(rolling.id)
      .filter((item) => episodeKeys.has(`${item.seasonNumber}:${item.episodeNumber}`)) : [];
    const prefetchedEpisodeIds = prefetchedEpisodeIdsForEpisodes(episodes, prefetchedWithUsers);
    const excludedSeasons = new Set(exclusions.seasons);
    const excludedEpisodes = new Set(exclusions.episodes.map((episode) => `${episode.seasonNumber}:${episode.episodeNumber}`));
    const plan = calculateRollingPlan(series, episodes, retainedSeasons, appSettings.cleanupDeletesFiles, prefetchedEpisodeIds, exclusions);
    const retained = new Set(plan.retainedSeasons);
    const expansions = new Map(rolling ? this.db.listSeasonExpansions(rolling.id).map((expansion) => [expansion.seasonNumber, expansion]) : []);
    // Read-only counterpart of getCleanupRetention: the trim date is only known once the
    // reconcile has started the season's timer, and is void while a viewer still holds it.
    const activeProgress = rolling ? this.getActiveProgress(rolling.id, Date.parse(cutoff)) : [];
    const expansionSummary = (seasonNumber: number): SeasonExpansionSummary => {
      const expansion = expansions.get(seasonNumber);
      const inactiveSince = rolling ? this.db.getSeasonInactiveSince(rolling.id, seasonNumber) : null;
      const held = activeProgress.some((progress) => progress.lastWatchedSeason <= seasonNumber);
      return {
        reason: expansion?.reason ?? "watched",
        expandedAt: expansion?.expandedAt ?? null,
        userId: expansion?.userId ?? null,
        displayName: expansion?.displayName ?? null,
        trimsAt: appSettings.progressiveCleanupEnabled && inactiveSince && !held
          ? new Date(Date.parse(inactiveSince) + appSettings.progressiveCleanupDelayDays * 24 * 60 * 60 * 1000).toISOString()
          : null,
      };
    };

    const seasons: ShowSeasonSummary[] = (series.seasons ?? [])
      .filter((season) => season.seasonNumber > 0)
      .sort((a, b) => a.seasonNumber - b.seasonNumber)
      .map((season) => {
        const seasonStats = statsBySeason.get(season.seasonNumber);
        const seasonEpisodes = episodesBySeason.get(season.seasonNumber) ?? [];
        return {
          seasonNumber: season.seasonNumber,
          monitored: season.monitored,
          targetMonitored: retained.has(season.seasonNumber),
          episodeCount: season.statistics?.episodeCount ?? seasonEpisodes.length,
          totalEpisodeCount: season.statistics?.totalEpisodeCount ?? seasonEpisodes.length,
          watchedUsers: seasonStats?.watchedUsers ?? 0,
          latestWatchedAt: seasonStats?.latestWatchedAt ?? null,
          isExpanded: rolling?.expandedSeasons.includes(season.seasonNumber) ?? false,
          expansion: rolling?.expandedSeasons.includes(season.seasonNumber) ? expansionSummary(season.seasonNumber) : null,
          excluded: excludedSeasons.has(season.seasonNumber),
          prefetchedEpisodes: rolling ? prefetchedWithUsers
            .filter((item) => item.seasonNumber === season.seasonNumber)
            .map((item) => ({ seasonNumber: item.seasonNumber, episodeNumber: item.episodeNumber, userId: item.userId, displayName: item.displayName, avatarUrl: item.avatarUrl, triggeredAt: item.triggeredAt })) : [],
        };
      });

    const episodeSummaries: ShowEpisodeSummary[] = realEpisodes
      .slice()
      .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber)
      .map((episode) => {
        const stats = statsByEpisode.get(`${episode.seasonNumber}:${episode.episodeNumber}`);
        return {
          id: episode.id,
          seasonNumber: episode.seasonNumber,
          episodeNumber: episode.episodeNumber,
          title: episode.title ?? null,
          airDate: episode.airDate ?? episode.airDateUtc ?? null,
          monitored: episode.monitored,
          targetMonitored: plan.isTargetMonitored(episode),
          excluded: excludedEpisodes.has(`${episode.seasonNumber}:${episode.episodeNumber}`),
          hasFile: Boolean(episode.hasFile),
          watchedUsers: stats?.watchedUsers ?? 0,
          latestWatchedAt: stats?.latestWatchedAt ?? null,
        };
      });

    const enabledProgress = progress.filter((item) => item.enabled);
    const recommendation = rolling ? null : await (async () => {
      const droppedSeasons = getDroppedSeasons(series, plan.retainedSeasons);
      const ignored = this.db.listIgnoredRecommendationIds().includes(series.id);
      const sizeOnDiskBytes = series.statistics?.sizeOnDisk ?? 0;
      // Mirrors refreshRecommendations: only pay for the episode-files fetch when there's
      // actually something that could be dropped, instead of on every detail-page load.
      if (droppedSeasons.length === 0) {
        return { sizeOnDiskBytes, projectedSavingsBytes: 0, ignored, eligible: false };
      }
      const episodeFiles = await sonarr.getEpisodeFiles(seriesId);
      const projectedSavingsBytes = calculateProjectedSavings(series, episodes, episodeFiles, droppedSeasons);
      // Mirrors listRecommendations' eligibility rule — a show only appears (and can be
      // ignored/restored) on the Recommendations/Ignored tabs if it has seasons to drop
      // and clears the configured minimum savings threshold. Gates the Ignore control so
      // it can't persist an ignore record for a show that could never appear there.
      const minimumSavingsBytes = appSettings.recommendationMinimumSavingsGb * 1024 ** 3;
      const eligible = projectedSavingsBytes >= minimumSavingsBytes;
      return { sizeOnDiskBytes, projectedSavingsBytes, ignored, eligible };
    })();

    return {
      show: await this.buildShowListItem(series, rolling, sonarr, enabledProgress),
      seasons,
      episodes: episodeSummaries,
      progress,
      historyProgress,
      dryRunPreview: {
        enabled: appSettings.dryRun,
      },
      recommendation,
    };
  }

  listRecommendations(includeIgnored = false, refreshing = false): RecommendationsResponse {
    const appSettings = this.db.getAppSettings();
    // The cache is only as current as its last calculation; Pacearr's own enrolment and
    // ignore records decide membership. Enrolment clears an ignore, so they never overlap.
    const enrolledIds = new Set(this.db.listRollingShows().map((show) => show.sonarrSeriesId));
    const ignoredRecords = this.db.listIgnoredRecommendations();
    const ignoredIds = new Set(ignoredRecords.map((record) => record.sonarrSeriesId));
    const cache = this.db.getRecommendationCache();
    const minimumSavingsBytes = appSettings.recommendationMinimumSavingsGb * 1024 ** 3;
    const recommendations: ShowRecommendation[] = (cache?.candidates ?? [])
      .filter((candidate) => candidate.projectedSavingsBytes >= minimumSavingsBytes)
      .filter((candidate) => !enrolledIds.has(candidate.sonarrSeriesId) && !ignoredIds.has(candidate.sonarrSeriesId))
      .map((candidate) => ({ ...candidate, ignored: false }));
    if (includeIgnored) recommendations.push(...this.buildIgnoredRecommendations(ignoredRecords, cache?.candidates ?? [], appSettings));

    return {
      candidates: recommendations,
      ignoredCount: ignoredRecords.length,
      generatedAt: cache?.generatedAt ?? null,
      refreshing,
      cleanupDeletesFilesEnabled: appSettings.cleanupDeletesFiles,
      viewerActivityWindowDays: appSettings.viewerActivityWindowDays,
    };
  }

  /**
   * Every ignore record is listed, whatever the recommendation cache holds. A cached
   * candidate supplies savings and retention details (even below the savings threshold);
   * without one, the entry falls back to cached Sonarr fields, then the stored title.
   */
  private buildIgnoredRecommendations(
    records: Array<{ sonarrSeriesId: number; title: string }>,
    cachedCandidates: ShowRecommendation[],
    appSettings: AppSettings
  ): ShowRecommendation[] {
    const candidatesById = new Map(cachedCandidates.map((candidate) => [candidate.sonarrSeriesId, candidate]));
    const libraryById = new Map((this.db.getSonarrLibraryCache()?.items ?? []).map((item) => [item.series.id, item]));
    const uncachedIds = records.map((record) => record.sonarrSeriesId).filter((id) => !candidatesById.has(id));
    const cutoff = new Date(Date.now() - appSettings.viewerActivityWindowDays * 24 * 60 * 60 * 1000).toISOString();
    const progressBySeries = this.db.listLatestUserProgressForSeriesBatch(uncachedIds, cutoff);
    return records.map((record): ShowRecommendation => {
      const candidate = candidatesById.get(record.sonarrSeriesId);
      if (candidate) return { ...candidate, ignored: true };
      const library = libraryById.get(record.sonarrSeriesId);
      const viewers = (progressBySeries.get(record.sonarrSeriesId) ?? []).filter((item) => item.enabled);
      const show = library
        ? this.buildCachedShowListItem(library.series, null, library.posterUrl, viewers)
        : null;
      return {
        sonarrSeriesId: record.sonarrSeriesId,
        title: show?.title ?? record.title,
        year: show?.year ?? null,
        posterUrl: show?.posterUrl ?? null,
        status: show?.status ?? null,
        seasonCount: show?.seasonCount ?? 0,
        episodeCount: show?.episodeCount ?? 0,
        sizeOnDiskBytes: show?.sizeOnDiskBytes ?? 0,
        retainedSeasons: [],
        droppedSeasons: [],
        viewerCount: new Set(viewers.map((item) => item.userId)).size,
        viewers,
        projectedSavingsBytes: 0,
        ignored: true,
        ...(show ? {} : { sonarrDetailsUnavailable: true }),
        savingsUnavailable: true,
      };
    });
  }

  async refreshRecommendations(): Promise<void> {
    this.logger.info("Recommendation refresh started");
    const appSettings = this.db.getAppSettings();
    const cutoff = new Date(Date.now() - appSettings.viewerActivityWindowDays * 24 * 60 * 60 * 1000).toISOString();

    const libraryCache = this.db.getSonarrLibraryCache();
    if (!libraryCache) {
      this.logger.warn("Skipped recommendation refresh; Sonarr library cache is empty");
      return;
    }
    return this.refreshRecommendationsFromSeries(libraryCache.items.map((item) => item.series), this.getSonarr(), appSettings, cutoff);
  }

  private async refreshRecommendationsFromSeries(
    allSeries: SonarrSeries[],
    sonarr: SonarrIntegration,
    appSettings: AppSettings,
    cutoff: string
  ): Promise<void> {
    const enrolledIds = new Set(this.db.listRollingShows().map((show) => show.sonarrSeriesId));
    const ignoredIds = new Set(this.db.listIgnoredRecommendationIds());
    const candidates = allSeries.filter((series) => !enrolledIds.has(series.id));

    // Each candidate needs 2 extra Sonarr requests (episodes + episode files);
    // bound concurrency so a large un-enrolled library doesn't fire hundreds of
    // simultaneous requests at Sonarr on one page load.
    const limit = pLimit(5);
    const refreshProgress = createProgressLog(this.logger, "Recommendation refresh progress", candidates.length);
    const built = await this.work.all(candidates.map((series) => limit(async () => {
      try {
        const progress = this.db.listLatestUserProgressForSeries(series.id, cutoff);
        const enabledProgress = progress.filter((item) => item.enabled);
        const retainedSeasons = [...new Set(enabledProgress.map((item) => item.seasonNumber))].filter((seasonNumber) => seasonNumber > 0);

        const episodes = await sonarr.getEpisodes(series.id);
        const plan = calculateRollingPlan(series, episodes, retainedSeasons, true);
        const droppedSeasons = getDroppedSeasons(series, plan.retainedSeasons);
        if (droppedSeasons.length === 0) return { recommendation: null, skipped: false };

        const episodeFiles = await sonarr.getEpisodeFiles(series.id);
        const projectedSavingsBytes = calculateProjectedSavings(series, episodes, episodeFiles, droppedSeasons);

        const show = await this.buildShowListItem(series, null, sonarr);
        const recommendation: ShowRecommendation = {
          sonarrSeriesId: series.id,
          title: show.title,
          year: show.year,
          posterUrl: show.posterUrl,
          status: show.status,
          seasonCount: show.seasonCount,
          episodeCount: show.episodeCount,
          sizeOnDiskBytes: series.statistics?.sizeOnDisk ?? 0,
          retainedSeasons: plan.retainedSeasons,
          droppedSeasons,
          viewerCount: new Set(enabledProgress.map((item) => item.userId)).size,
          viewers: enabledProgress,
          projectedSavingsBytes,
          ignored: ignoredIds.has(series.id),
        };
        return { recommendation, skipped: false };
      } catch (error) {
        // One stale or unavailable Sonarr record must not hide recommendations for
        // every other show in a large library.
        this.logger.warn("Skipped show during recommendation refresh", {
          seriesId: series.id,
          title: series.title,
          error: error instanceof Error ? error.message : String(error),
        });
        return { recommendation: null, skipped: true };
      } finally {
        refreshProgress.tick();
      }
    })));

    const skippedCount = built.filter((item) => item.skipped).length;
    if (candidates.length > 0 && skippedCount === candidates.length) {
      this.logger.error("Recommendation refresh failed for every candidate; keeping previous cache", {
        attempted: candidates.length,
        skipped: skippedCount,
      });
      return;
    }

    const recommendations = built
      .map((item) => item.recommendation)
      .filter((item): item is ShowRecommendation => item !== null)
      .sort((a, b) => b.projectedSavingsBytes - a.projectedSavingsBytes);

    const generatedAt = this.db.saveRecommendationCache(recommendations);
    this.logger.info("Recommendation cache refreshed", {
      attempted: candidates.length,
      saved: recommendations.length,
      skipped: skippedCount,
      generatedAt,
    });
  }

  /** Returns false for an enrolled show, which is not a recommendation and cannot be ignored. */
  async ignoreRecommendation(seriesId: number, title: string): Promise<boolean> {
    if (this.db.getRollingShowBySeriesId(seriesId)) return false;
    this.db.ignoreRecommendation(seriesId, title);
    this.db.addHistory("info", "recommendation.ignored", title, { seriesId });
    this.logger.info("Recommendation ignored", { seriesId, title });
    await this.sonarrTags.applyChange(seriesId, { add: "ignored" });
    return true;
  }

  async unignoreRecommendation(seriesId: number): Promise<void> {
    this.db.unignoreRecommendation(seriesId);
    this.logger.info("Recommendation restored", { seriesId });
    await this.sonarrTags.applyChange(seriesId, { remove: "ignored" });
  }

  async previewSonarrTagImport(): Promise<SonarrTagImportPreview> {
    const confirmationToken = this.db.getSonarrTagImportToken();
    const { preview } = await this.sonarrTags.planImport();
    this.logger.info("Sonarr tag import previewed", { toEnroll: preview.toEnroll.length, toIgnore: preview.toIgnore.length, alreadyKnown: preview.alreadyKnown.length, conflicts: preview.conflicts.length });
    return { ...preview, confirmationToken };
  }

  /**
   * Creates records for tagged shows Pacearr has no record of. Additive only: an existing
   * enrolment or ignore is never changed. Only shows the confirmed preview listed are
   * imported, so the result cannot exceed what the administrator agreed to.
   */
  async importFromSonarrTags(confirmed: { confirmationToken: string; enrollSeriesIds: number[]; ignoreSeriesIds: number[] }): Promise<SonarrTagImportResult> {
    const connectionChanged = { ok: false, message: "Sonarr connection changed. Review the import again.", enrolled: 0, ignored: 0 };
    if (confirmed.confirmationToken !== this.db.getSonarrTagImportToken()) return connectionChanged;
    const { preview, seriesById } = await this.sonarrTags.planImport();
    if (confirmed.confirmationToken !== this.db.getSonarrTagImportToken()) return connectionChanged;
    const confirmedEnroll = new Set(confirmed.enrollSeriesIds);
    const confirmedIgnore = new Set(confirmed.ignoreSeriesIds);
    let enrolled = 0;
    let ignored = 0;
    let skipped = 0;

    for (const show of preview.toEnroll) {
      const series = seriesById.get(show.sonarrSeriesId);
      if (!series || !confirmedEnroll.has(series.id)) continue;
      const operation = this.acquireSeriesOperation(series.id);
      if (operation === null) {
        skipped++;
        this.logger.info("Skipped importing a tagged show while another show operation is running", { seriesId: series.id, title: series.title });
        continue;
      }
      try {
        // Re-checked under the lock: a manual action may have created a record since the plan.
        if (this.db.getRollingShowBySeriesId(series.id) || this.db.listIgnoredRecommendationIds().includes(series.id)) {
          skipped++;
          continue;
        }
        const rolling = this.db.transaction(() => {
          const show = this.db.upsertRollingShow(series);
          this.db.markRollingShowAwaitingHistory(show.id);
          return show;
        });
        // Re-adoption, not enrolment: no pilot baseline. Seasons Sonarr still monitors
        // were expanded before the database was lost, so they are recorded as expanded
        // and the rolling reconcile times them out as usual, instead of trimming them
        // to pilots on its next run.
        const expandedSeasons = (series.seasons ?? []).filter((season) => season.seasonNumber > 0 && season.monitored).map((season) => season.seasonNumber);
        this.db.replaceExpandedSeasons(rolling.id, expandedSeasons);
        this.seedRollingProgressFromWatchHistory(series.id, rolling.id);
        this.db.removeRecommendationFromCache(series.id);
        this.db.addHistory("info", "show.enrolled", series.title, { seriesId: series.id, source: "sonarr-tags", expandedSeasons });
        this.logger.info("Show re-adopted from its Sonarr tag", { seriesId: series.id, title: series.title, expandedSeasons });
        enrolled++;
      } finally {
        this.releaseSeriesOperation(series.id, operation);
      }
    }

    for (const show of preview.toIgnore) {
      if (!confirmedIgnore.has(show.sonarrSeriesId)) continue;
      if (this.db.getRollingShowBySeriesId(show.sonarrSeriesId) || this.db.listIgnoredRecommendationIds().includes(show.sonarrSeriesId)) {
        skipped++;
        continue;
      }
      this.db.ignoreRecommendation(show.sonarrSeriesId, show.title);
      this.db.addHistory("info", "recommendation.ignored", show.title, { seriesId: show.sonarrSeriesId, source: "sonarr-tags" });
      this.logger.info("Show ignored from its Sonarr tag", { seriesId: show.sonarrSeriesId, title: show.title });
      ignored++;
    }

    const details = { enrolled, ignored, skipped, alreadyKnown: preview.alreadyKnown.length, conflicts: preview.conflicts.length };
    this.db.addHistory("info", "sonarr.tag_import", "Import from Sonarr tags", details);
    this.logger.info("Sonarr tag import complete", details);
    const parts = [`Enrolled ${enrolled} show${enrolled === 1 ? "" : "s"}`, `ignored ${ignored}`];
    if (skipped > 0) parts.push(`skipped ${skipped} that changed since the preview`);
    return { ok: true, message: `${parts.join(", ")}.`, enrolled, ignored };
  }

  async beginEnrollment(seriesId: number, options: EnrollmentOptions) {
    const operation = this.acquireSeriesOperation(seriesId);
    if (operation === null) throw new Error("Another operation is already running for this show.");
    try {
      const sonarr = this.getSonarr();
      const series = await sonarr.getSeriesById(seriesId);
      // Persist the guard with enrolment so restarting cannot expose the show to
      // rolling cleanup before the full history read has populated viewer progress.
      const rolling = this.db.transaction(() => {
        const show = this.db.upsertRollingShow(series);
        if (options.importHistory || options.deferFileDeletion) this.db.markRollingShowAwaitingHistory(show.id);
        return show;
      });
      this.logger.info("Show enrolled in Pacearr control", { seriesId, title: rolling.title, applyBaseline: options.applyBaseline, importHistory: options.importHistory });
      this.db.removeRecommendationFromCache(seriesId);
      this.db.addHistory("info", "show.enrolled", series.title, { seriesId });

      return { series, rolling, operation };
    } catch (error) {
      this.releaseSeriesOperation(seriesId, operation);
      throw error;
    }
  }

  async completeEnrollment(series: SonarrSeries, rolling: RollingShowRecord, operation: number, options: EnrollmentOptions): Promise<RunResult> {
    try {
      // First, so a failure later in setup cannot leave the show untagged. Enrolment
      // clears an ignore, so its tag goes too.
      await this.sonarrTags.applyChange(series.id, { add: "enrolled", remove: "ignored" });
      let changed = 0;
      // Routine history imports already keep stored viewer progress current. Apply the
      // pilot baseline from that state first so manual enrollment does not wait for a
      // potentially long full-history read before Sonarr can act.
      this.seedRollingProgressFromWatchHistory(series.id, rolling.id);
      const requestedSeasons = options.requestedSeasons?.length ? this.recordRequestedSeasons(options.requestedSeasons, rolling) : [];
      if (options.applyBaseline) {
        // Never deletes files: the history read may reveal an active season missing
        // from the local progress cache, and viewer positions below may expand or
        // prefetch a season this pass does not retain. Requested seasons are retained
        // here, so the baseline monitors and searches them once instead of unmonitoring them.
        const retainedSeasons = [...new Set([...this.getActiveRetainedSeasons(rolling.id), ...requestedSeasons])];
        changed += await this.applyMonitoringPlan(series.id, "enroll", retainedSeasons, true, [], false);
      }
      if (requestedSeasons.length > 0) {
        const dryRun = this.isDryRun();
        for (const seasonNumber of requestedSeasons) {
          this.db.addHistory("info", dryRun ? "dry_run.sonarr.expand_season" : "sonarr.expand_season", rolling.title, { seasonNumber, source: "auto-triage", reason: "requested", userId: null, dryRun });
        }
        this.logger.info("Requested seasons kept expanded on enrolment", { seriesId: series.id, title: rolling.title, seasonNumbers: requestedSeasons, dryRun });
      }
      let historyReconciled = !options.importHistory;
      if (options.importHistory) {
        try {
          const result = await this.reconcileFullHistory({ reconcileActiveProgress: true });
          changed += result.changed ?? 0;
          historyReconciled = result.ok;
          if (!result.ok) {
            this.logger.warn("Full history reconciliation completed with errors during enrollment; preserving files", { seriesId: series.id, title: rolling.title, errors: result.errors?.length ?? 0 });
          }
        } catch (error) {
          // The immediate baseline is the primary enrollment operation. A failed
          // corrective history read must not prevent us from applying whatever
          // current progress is already available below.
          const message = error instanceof Error ? error.message : String(error);
          this.db.addHistory("warn", "history.full_reconcile", "Full history reconciliation", { reason: "enrollment", seriesId: series.id, error: message });
          this.logger.warn("Full history reconciliation failed during enrollment; applying available viewer progress", { seriesId: series.id, title: rolling.title, error: message });
        }
        // This enrollment owns the series operation lock, so the reconciliation
        // deliberately skips it. Re-seed it here after the full read.
        this.seedRollingProgressFromWatchHistory(series.id, rolling.id);
      }
      // The full read above skips this locked series, so its viewers' positions are
      // applied here, as any other job would apply them. They run before the pass
      // that deletes files, so it keeps what they expanded or prefetched, as the
      // rolling reconcile does.
      changed += await this.applyActiveViewerPositions(rolling, "enroll");
      let current = this.db.getRollingShow(rolling.id) ?? rolling;
      // Auto-triage runs this pass itself, after its batch history repair.
      if (options.applyBaseline && (options.importHistory || !options.deferFileDeletion)) {
        // Pilots were already searched by the baseline, so only search a newly
        // required season.
        const { retainedSeasons } = this.getCleanupRetention(current);
        const deleteFiles = historyReconciled && !options.deferFileDeletion ? undefined : false;
        changed += await this.applyMonitoringPlan(series.id, options.importHistory ? "enroll-history" : "enroll-cleanup", retainedSeasons, false, [], deleteFiles);
        current = this.db.getRollingShow(rolling.id) ?? current;
      }
      await this.syncPlexArtwork(series, current, [...new Set([...current.expandedSeasons, ...this.getActiveRetainedSeasons(rolling.id)])]);
      return { ok: true, message: `Enrolled ${rolling.title}.`, changed };
    } finally {
      this.releaseSeriesOperation(series.id, operation);
    }
  }

  async enrollShow(seriesId: number, options: EnrollmentOptions): Promise<RunResult> {
    const { series, rolling, operation } = await this.beginEnrollment(seriesId, options);
    return this.completeEnrollment(series, rolling, operation, options);
  }

  private async resumeEnrollment(seriesId: number, rolling: RollingShowRecord, options: EnrollmentOptions): Promise<RunResult> {
    const operation = this.acquireSeriesOperation(seriesId);
    if (operation === null) throw new Error("Another operation is already running for this show.");
    try {
      const series = await this.getSonarr().getSeriesById(seriesId);
      return await this.completeEnrollment(series, rolling, operation, options);
    } catch (error) {
      // completeEnrollment releases in its finally block; this also releases if the
      // preliminary series read failed before completeEnrollment could take ownership.
      this.releaseSeriesOperation(seriesId, operation);
      throw error;
    }
  }

  /**
   * Records the requested seasons as expanded before the baseline touches Sonarr, so it
   * retains them. Excluded seasons are never expanded. Dry run records nothing, but still
   * returns the seasons for the plan to preview.
   */
  private recordRequestedSeasons(requestedSeasons: number[], rolling: RollingShowRecord): number[] {
    const excluded = exclusionCheck(this.db.getRollingExclusions(rolling.id));
    const requested = requestedSeasons.filter((seasonNumber) => !excluded.season(seasonNumber));
    if (!this.isDryRun()) {
      const expandedAt = new Date().toISOString();
      for (const seasonNumber of requested) this.db.markSeasonExpanded(rolling.id, seasonNumber, expandedAt, { reason: "requested" });
    }
    return requested;
  }

  // A show's history is often already associated before it is enrolled. Seed
  // rolling progress directly from verified history so active-viewer expansion
  // has data regardless of when the source event was imported.
  private seedRollingProgressFromWatchHistory(seriesId: number, rollingShowId: number): number {
    let seeded = 0;
    for (const item of this.db.listLatestUserProgressForSeries(seriesId)) {
      if (!item.enabled) continue;
      this.db.upsertRollingUserProgress(rollingShowId, item.userId, item.seasonNumber, item.episodeNumber, item.watchedAt);
      seeded++;
    }
    return seeded;
  }

  async removeShow(rollingShowId: number): Promise<RunResult> {
    const show = this.db.getRollingShow(rollingShowId);
    if (!show) return { ok: false, message: "Show is not enrolled." };
    const operation = this.acquireSeriesOperation(show.sonarrSeriesId);
    if (operation === null) return { ok: false, message: `Another operation for ${show.title} is still running. Try again once it finishes.` };
    try {
      if (this.isDryRun()) {
        this.logger.warn("Dry run: skipped rolling-show unenrolment because Plex artwork and Sonarr monitoring would need restoring", { rollingShowId, seriesId: show.sonarrSeriesId, title: show.title });
        return { ok: true, message: `Dry run: would restore artwork and re-monitor ${show.title} before unenrolling.`, changed: 0 };
      }
      const artwork = this.db.listPlexArtwork(rollingShowId);
      if (artwork.length > 0) await this.plexArtwork.restoreAll(this.getPlex(), rollingShowId);
      const changed = await this.restoreSonarrMonitoring(show.sonarrSeriesId);
      this.db.deleteRollingShow(rollingShowId);
      this.db.completeNewShowTriageEnrollment(show.sonarrSeriesId);
      // Every season is now monitored; a triage poll must not take that for new requests.
      this.db.setNewShowTriageSearchedSeasons(show.sonarrSeriesId, null);
      this.unenrolledAt.set(show.sonarrSeriesId, ++this.seasonCheckSequence);
      this.plexArtwork.removeBackups(artwork);
      await this.sonarrTags.applyChange(show.sonarrSeriesId, { remove: "enrolled" });
      this.db.addHistory("info", "show.unenrolled", show.title, { rollingShowId });
      this.logger.info("Show unenrolled from Pacearr control", { rollingShowId, seriesId: show.sonarrSeriesId, title: show.title, remonitored: changed, artworkRestored: artwork.length });
      return { ok: true, message: `Unenrolled ${show.title}; all episodes and seasons are monitored again.`, changed };
    } finally { this.releaseSeriesOperation(show.sonarrSeriesId, operation); }
  }

  private async restoreSonarrMonitoring(seriesId: number): Promise<number> {
    const sonarr = this.getSonarr();
    const series = await sonarr.getSeriesById(seriesId);
    const realSeasons = (series.seasons ?? []).filter((season) => season.seasonNumber > 0);
    await sonarr.updateSeriesMonitoring(seriesId, { monitored: true, monitorNewItems: "all", seasons: (series.seasons ?? []).map((season) => season.seasonNumber > 0 ? { ...season, monitored: true } : season) });
    const episodes = await sonarr.getEpisodes(seriesId);
    const updates = episodes.filter(isRealSeasonEpisode).filter((episode) => !episode.monitored).map((episode) => ({ id: episode.id, monitored: true }));
    await sonarr.updateEpisodesMonitoring(updates);
    this.logger.info("Sonarr monitoring restored after Pacearr unenrolment", { seriesId, title: series.title, seasons: realSeasons.length, episodesUpdated: updates.length });
    return realSeasons.length + updates.length + 1;
  }

  private async syncPlexArtwork(series: SonarrSeries, rolling: RollingShowRecord, retainedSeasons: number[]): Promise<void> {
    const settings = this.db.getAppSettings();
    if (settings.dryRun || !settings.artworkEnabled) return;
    try {
      // An excluded season cannot be unlocked by watching its E01, so it keeps its original poster.
      const excludedSeasons = this.db.getRollingExclusions(rolling.id).seasons;
      await this.plexArtwork.syncShow(this.getPlex(), rolling, series, [...retainedSeasons, ...excludedSeasons]);
    } catch (error) {
      this.logger.warn("Plex artwork synchronization failed", { seriesId: series.id, title: series.title, error: formatIntegrationError(error) });
    }
  }

  async resetShow(rollingShowId: number): Promise<RunResult> {
    const show = this.db.getRollingShow(rollingShowId);
    if (!show) return { ok: false, message: "Show is not enrolled." };
    const operation = this.acquireSeriesOperation(show.sonarrSeriesId);
    if (operation === null) return { ok: false, message: `Another operation for ${show.title} is still running. Try again once it finishes.` };
    try {
      const dryRun = this.isDryRun();
      const excludedPrefetchedSeasons = dryRun
        ? [...new Set(this.db.listPrefetchedEpisodes(rollingShowId).map((episode) => episode.seasonNumber))]
        : [];
      // Remove partial prefetch targets before calculating the pilot-only reset
      // plan, otherwise reconciliation deliberately protects them as desired state.
      if (!dryRun) this.db.clearPrefetchedEpisodes(rollingShowId);
      const changed = await this.applyAllSeasonPilotBaseline(show.sonarrSeriesId, "reset", excludedPrefetchedSeasons);
      if (!dryRun) this.db.resetExpandedSeasons(rollingShowId);
      this.db.addHistory("info", dryRun ? "dry_run.show.reset" : "show.reset", show.title, { changed, dryRun });
      this.logger.info("Show reset to pilot baseline", { rollingShowId, seriesId: show.sonarrSeriesId, title: show.title, changed, dryRun });
      return { ok: true, message: dryRun ? `Dry run: would reset ${show.title} to all-season pilots.` : `Reset ${show.title} to all-season pilots.`, changed };
    } finally { this.releaseSeriesOperation(show.sonarrSeriesId, operation); }
  }

  /**
   * Expands a pilot-only season by hand, for example ahead of someone starting it. It is
   * then managed like any other expanded season: with no active viewer, the rolling
   * reconcile starts its inactivity timer and trims it back to its pilot after the
   * cleanup delay.
   */
  async expandSeasonManually(rollingShowId: number, seasonNumber: number): Promise<RunResult> {
    const show = this.db.getRollingShow(rollingShowId);
    if (!show) return { ok: false, message: "Show is not enrolled." };
    if (!Number.isInteger(seasonNumber) || seasonNumber <= 0) return { ok: false, message: "Only regular seasons can be expanded." };
    const operation = this.acquireSeriesOperation(show.sonarrSeriesId);
    if (operation === null) return { ok: false, message: `Another operation for ${show.title} is still running. Try again once it finishes.` };
    try {
      // Re-read under the lock, so a concurrent expansion or exclusion is seen.
      const current = this.db.getRollingShow(rollingShowId) ?? show;
      if (current.expandedSeasons.includes(seasonNumber)) return { ok: false, message: `Season ${seasonNumber} of ${show.title} is already expanded.` };
      if (exclusionCheck(this.db.getRollingExclusions(rollingShowId)).season(seasonNumber)) {
        return { ok: false, message: `Season ${seasonNumber} of ${show.title} is excluded. Include it first.` };
      }
      const series = await this.getSonarr().getSeriesById(show.sonarrSeriesId);
      if (!series.seasons?.some((season) => season.seasonNumber === seasonNumber)) return { ok: false, message: `Season ${seasonNumber} does not exist in Sonarr.` };
      const dryRun = this.isDryRun();
      const expanded = await this.expandSeason(show.sonarrSeriesId, seasonNumber, new Date().toISOString(), "manual", { reason: "manual" });
      if (!expanded) return { ok: false, message: `Season ${seasonNumber} of ${show.title} could not be expanded.` };
      return {
        ok: true,
        message: dryRun
          ? `Dry run: would expand season ${seasonNumber} of ${show.title}. Sonarr was not changed.`
          : `Expanded season ${seasonNumber} of ${show.title}.`,
        changed: 1,
      };
    } finally { this.releaseSeriesOperation(show.sonarrSeriesId, operation); }
  }

  /**
   * Excluding a season unmonitors all of it once and stops Pacearr expanding, prefetching
   * or searching it. Files are never deleted. Including it restores the pilot-only
   * baseline, from which normal rolling management resumes.
   */
  async setSeasonExcluded(rollingShowId: number, seasonNumber: number, exclude: boolean): Promise<RunResult> {
    const show = this.db.getRollingShow(rollingShowId);
    if (!show) return { ok: false, message: "Show is not enrolled." };
    if (!Number.isInteger(seasonNumber) || seasonNumber <= 0) return { ok: false, message: "Only regular seasons can be excluded." };
    const operation = this.acquireSeriesOperation(show.sonarrSeriesId);
    if (operation === null) return { ok: false, message: `Another operation for ${show.title} is still running. Try again once it finishes.` };
    try {
      const dryRun = this.isDryRun();
      const sonarr = this.getSonarr(dryRun);
      const series = await sonarr.getSeriesById(show.sonarrSeriesId);
      const season = series.seasons?.find((item) => item.seasonNumber === seasonNumber);
      if (!season) return { ok: false, message: `Season ${seasonNumber} does not exist in Sonarr.` };
      const episodes = (await sonarr.getEpisodes(show.sonarrSeriesId))
        .filter((episode) => isRealSeasonEpisode(episode) && episode.seasonNumber === seasonNumber);
      let monitored = 0;
      let unmonitored = 0;
      let searched = 0;
      if (exclude) {
        if (season.monitored) await sonarr.updateSeasonMonitoring(show.sonarrSeriesId, seasonNumber, false);
        const updates = episodes.filter((episode) => episode.monitored).map((episode) => ({ id: episode.id, monitored: false }));
        await sonarr.updateEpisodesMonitoring(updates);
        unmonitored = updates.length;
        this.db.transaction(() => {
          this.db.excludeSeason(show.id, seasonNumber);
          // An excluded season is no longer expanded or prefetched, so including it later
          // starts from the pilot baseline. Dry run keeps this state, as it never claims
          // Sonarr changed; reconciliation drops it once live.
          if (!dryRun) {
            this.db.removeExpandedSeason(show.id, seasonNumber);
            this.db.clearPrefetchedEpisodesForSeason(show.id, seasonNumber);
          }
        });
      } else {
        const pilotExcluded = this.db.getRollingExclusions(show.id).episodes
          .some((episode) => episode.seasonNumber === seasonNumber && episode.episodeNumber === 1);
        const pilot = pilotExcluded ? undefined : episodes.find((episode) => episode.episodeNumber === 1);
        if (pilot && !pilot.monitored) {
          await sonarr.updateEpisodesMonitoring([{ id: pilot.id, monitored: true }]);
          monitored = 1;
        }
        if (pilot && !pilot.hasFile) {
          await sonarr.searchEpisodes([pilot.id]);
          searched = 1;
        }
        this.db.includeSeason(show.id, seasonNumber);
      }
      const current = this.db.getRollingShow(show.id) ?? show;
      await this.syncPlexArtwork(series, current, [...new Set([...current.expandedSeasons, ...this.getActiveRetainedSeasons(show.id)])]);
      const action = exclude ? "show.season_excluded" : "show.season_included";
      this.db.addHistory("info", dryRun ? `dry_run.${action}` : action, show.title, { seasonNumber, monitored, unmonitored, searched, dryRun });
      this.logger.info(exclude ? "Season excluded from rolling management" : "Season included in rolling management", { rollingShowId, seriesId: show.sonarrSeriesId, title: show.title, seasonNumber, monitored, unmonitored, searched, dryRun });
      const verb = exclude ? "Excluded" : "Included";
      return {
        ok: true,
        message: `${verb} season ${seasonNumber} of ${show.title}.${dryRun ? " Dry run: Sonarr was not changed." : ""}`,
        changed: monitored + unmonitored + searched,
      };
    } finally { this.releaseSeriesOperation(show.sonarrSeriesId, operation); }
  }

  /**
   * Excluding an episode unmonitors it once and stops Pacearr monitoring or searching it,
   * even if its season later expands, until that season is trimmed back to its pilot.
   * Including it restores the target the rolling plan gives it, as if never excluded.
   */
  async setEpisodeExcluded(rollingShowId: number, seasonNumber: number, episodeNumber: number, exclude: boolean): Promise<RunResult> {
    const show = this.db.getRollingShow(rollingShowId);
    if (!show) return { ok: false, message: "Show is not enrolled." };
    if (!Number.isInteger(seasonNumber) || !Number.isInteger(episodeNumber) || seasonNumber <= 0 || episodeNumber <= 0) {
      return { ok: false, message: "Only regular episodes can be excluded." };
    }
    const operation = this.acquireSeriesOperation(show.sonarrSeriesId);
    if (operation === null) return { ok: false, message: `Another operation for ${show.title} is still running. Try again once it finishes.` };
    try {
      const dryRun = this.isDryRun();
      const sonarr = this.getSonarr(dryRun);
      const episodes = await sonarr.getEpisodes(show.sonarrSeriesId);
      const episode = episodes.find((item) => item.seasonNumber === seasonNumber && item.episodeNumber === episodeNumber);
      if (!episode) return { ok: false, message: `Episode S${seasonNumber}E${episodeNumber} does not exist in Sonarr.` };
      let monitored = 0;
      let unmonitored = 0;
      let searched = 0;
      if (exclude) {
        if (episode.monitored) {
          await sonarr.updateEpisodesMonitoring([{ id: episode.id, monitored: false }]);
          unmonitored = 1;
        }
        this.db.transaction(() => {
          this.db.excludeEpisode(show.id, seasonNumber, episodeNumber);
          if (!dryRun) this.db.clearPrefetchedEpisode(show.id, seasonNumber, episodeNumber);
        });
      } else {
        // The same target the rolling plan would set once this exclusion is gone: expanded
        // seasons, seasons active viewers are in, prefetches and pilots, minus any season exclusion.
        const stored = this.db.getRollingExclusions(show.id);
        const exclusions = { seasons: stored.seasons, episodes: stored.episodes.filter((item) => item.seasonNumber !== seasonNumber || item.episodeNumber !== episodeNumber) };
        // Retention is judged without this episode's exclusion too, so a viewer on it counts.
        const keptSeasons = [...new Set([...show.expandedSeasons, ...this.getActiveRetainedSeasons(show.id, exclusions)])];
        const prefetchedIds = prefetchedEpisodeIdsForEpisodes(episodes, this.db.listPrefetchedEpisodes(show.id));
        const series = await sonarr.getSeriesById(show.sonarrSeriesId);
        const target = calculateRollingPlan(series, episodes, keptSeasons, false, prefetchedIds, exclusions).isTargetMonitored(episode);
        if (target !== episode.monitored) {
          await sonarr.updateEpisodesMonitoring([{ id: episode.id, monitored: target }]);
          if (target) monitored = 1; else unmonitored = 1;
        }
        if (target && !episode.hasFile) {
          await sonarr.searchEpisodes([episode.id]);
          searched = 1;
        }
        this.db.includeEpisode(show.id, seasonNumber, episodeNumber);
      }
      const action = exclude ? "show.episode_excluded" : "show.episode_included";
      this.db.addHistory("info", dryRun ? `dry_run.${action}` : action, show.title, { seasonNumber, episodeNumber, monitored, unmonitored, searched, dryRun });
      this.logger.info(exclude ? "Episode excluded from rolling management" : "Episode included in rolling management", { rollingShowId, seriesId: show.sonarrSeriesId, title: show.title, seasonNumber, episodeNumber, monitored, unmonitored, searched, dryRun });
      const label = `S${String(seasonNumber).padStart(2, "0")}E${String(episodeNumber).padStart(2, "0")}`;
      return {
        ok: true,
        message: `${exclude ? "Excluded" : "Included"} ${label} of ${show.title}.${dryRun ? " Dry run: Sonarr was not changed." : ""}`,
        changed: monitored + unmonitored + searched,
      };
    } finally { this.releaseSeriesOperation(show.sonarrSeriesId, operation); }
  }

  async applyAllSeasonPilotBaseline(seriesId: number, reason: string, excludedPrefetchedSeasons: number[] = []): Promise<number> {
    return this.applyMonitoringPlan(seriesId, reason, [], true, excludedPrefetchedSeasons);
  }

  private getActiveProgress(rollingShowId: number, cutoffMs: number) {
    return this.db.listProgressForShow(rollingShowId).filter((progress) =>
      progress.lastWatchedSeason > 0 &&
      this.db.getUser(progress.userId)?.enabled &&
      new Date(progress.lastWatchedAt).getTime() >= cutoffMs
    );
  }

  private getActiveRetainedSeasons(rollingShowId: number, exclusions = this.db.getRollingExclusions(rollingShowId)): number[] {
    const settings = this.db.getAppSettings();
    const cutoff = Date.now() - settings.viewerActivityWindowDays * 24 * 60 * 60 * 1000;
    // Watching an excluded season or episode must not make Pacearr monitor anything.
    const excluded = exclusionCheck(exclusions);
    return [...new Set(this.getActiveProgress(rollingShowId, cutoff)
      .filter((progress) => !excluded.episode(progress.lastWatchedSeason, progress.lastWatchedEpisode))
      .map((progress) => progress.lastWatchedSeason))]
      .sort((a, b) => a - b);
  }

  /**
   * Returns the seasons that must remain expanded while recording when older
   * seasons first became inactive. A season with no recorded active viewer is
   * deliberately timed from this first evaluation; we cannot safely infer a
   * prior transition for legacy enrolments that predate this tracking.
   */
  private getCleanupRetention(rolling: RollingShowRecord, inactiveSince = new Date()): { retainedSeasons: number[]; eligibleForCleanup: number[] } {
    const settings = this.db.getAppSettings();
    const cutoff = Date.now() - settings.viewerActivityWindowDays * 24 * 60 * 60 * 1000;
    const activeProgress = this.getActiveProgress(rolling.id, cutoff);
    const retained = new Set(this.getActiveRetainedSeasons(rolling.id));
    const eligibleForCleanup: number[] = [];
    const delayMs = settings.progressiveCleanupDelayDays * 24 * 60 * 60 * 1000;

    for (const seasonNumber of rolling.expandedSeasons) {
      // A viewer who has not yet progressed beyond this season still needs it,
      // even when their current season is earlier than the candidate season.
      const hasActiveViewer = activeProgress.some((progress) => progress.lastWatchedSeason <= seasonNumber);
      if (hasActiveViewer) {
        if (this.db.getSeasonInactiveSince(rolling.id, seasonNumber)) {
          this.db.clearSeasonInactivity(rolling.id, seasonNumber);
          this.logger.info("Expanded season inactivity timer cleared by returning viewer", {
            rollingShowId: rolling.id,
            seriesId: rolling.sonarrSeriesId,
            title: rolling.title,
            seasonNumber,
          });
        }
        retained.add(seasonNumber);
        continue;
      }

      const recordedInactiveSince = this.db.getSeasonInactiveSince(rolling.id, seasonNumber);
      const startedAt = recordedInactiveSince ?? inactiveSince.toISOString();
      if (!recordedInactiveSince) {
        this.db.markSeasonInactive(rolling.id, seasonNumber, startedAt);
        this.logger.info("Expanded season became inactive", { rollingShowId: rolling.id, seriesId: rolling.sonarrSeriesId, title: rolling.title, seasonNumber, inactiveSince: startedAt, cleanupDelayDays: settings.progressiveCleanupDelayDays });
      }
      if (!settings.progressiveCleanupEnabled || inactiveSince.getTime() - new Date(startedAt).getTime() < delayMs) {
        retained.add(seasonNumber);
      } else {
        eligibleForCleanup.push(seasonNumber);
      }
    }
    return { retainedSeasons: [...retained].sort((a, b) => a - b), eligibleForCleanup };
  }

  private async applyMonitoringPlan(seriesId: number, reason: string, retainedSeasons: number[], searchAllPilots = true, excludedPrefetchedSeasons: number[] = [], deleteFiles?: boolean, sweepPosition?: { position: number; total: number }): Promise<number> {
    const settings = this.db.getAppSettings();
    const sonarr = this.getSonarr(settings.dryRun);
    const series = await sonarr.getSeriesById(seriesId);
    const episodes = await sonarr.getEpisodes(seriesId);
    const rolling = this.db.getRollingShowBySeriesId(seriesId);
    const excludedPrefetched = new Set(excludedPrefetchedSeasons);
    const prefetchedEpisodeIds = rolling ? prefetchedEpisodeIdsForEpisodes(episodes, this.db.listPrefetchedEpisodes(rolling.id)
      .filter((prefetched) => !excludedPrefetched.has(prefetched.seasonNumber))) : [];
    const fileDeletionEnabled = deleteFiles ?? settings.cleanupDeletesFiles;
    const storedExclusions = rolling ? this.db.getRollingExclusions(rolling.id) : NO_EXCLUSIONS;
    // An expanded season this plan no longer retains is trimmed, which resets its episode
    // exclusions (see clearExcludedEpisodesForSeasons). Plan it as already reset, so it
    // reaches the ordinary pilot-only state in this pass.
    const keptSeasons = new Set(retainedSeasons.filter((seasonNumber) => !storedExclusions.seasons.includes(seasonNumber)));
    const trimmedSeasons = new Set(rolling?.expandedSeasons.filter((seasonNumber) => !keptSeasons.has(seasonNumber)) ?? []);
    const resetExcludedEpisodes = storedExclusions.episodes.filter((episode) => trimmedSeasons.has(episode.seasonNumber));
    const exclusions = { seasons: storedExclusions.seasons, episodes: storedExclusions.episodes.filter((episode) => !trimmedSeasons.has(episode.seasonNumber)) };
    const plan = calculateRollingPlan(series, episodes, retainedSeasons, fileDeletionEnabled, prefetchedEpisodeIds, exclusions);
    this.logger.info("Applying Sonarr monitoring plan", { seriesId, title: series.title, reason, ...sweepPosition, retainedSeasons: plan.retainedSeasons, dryRun: settings.dryRun, fileDeletionEnabled, episodeUpdates: plan.episodesToMonitor.length + plan.episodesToUnmonitor.length, filesToDelete: plan.filesToDelete.length });

    if (plan.seriesMonitoringUpdate) {
      await sonarr.updateSeriesMonitoring(seriesId, { monitored: true, monitorNewItems: "none" });
    }
    for (const season of plan.seasonMonitoringToDisable) {
      await sonarr.updateSeasonMonitoring(seriesId, season.seasonNumber, false);
    }
    for (const season of plan.seasonMonitoringToEnable) {
      await sonarr.updateSeasonMonitoring(seriesId, season.seasonNumber, true);
    }

    const seasonsWithMonitoringChanges = new Set([
      ...plan.seasonMonitoringToDisable.map((season) => season.seasonNumber),
      ...plan.seasonMonitoringToEnable.map((season) => season.seasonNumber),
    ]);
    const updates = [
      ...plan.episodesToMonitor.map((episode) => ({ id: episode.id, monitored: true })),
      ...plan.episodesToUnmonitor.map((episode) => ({ id: episode.id, monitored: false })),
      // Sonarr changes a season's child episode flags when that season-level
      // flag changes. Reassert the target state afterwards so E01 is kept.
      ...episodes
        .filter((episode) => isRealSeasonEpisode(episode) && seasonsWithMonitoringChanges.has(episode.seasonNumber))
        .map((episode) => ({ id: episode.id, monitored: plan.isTargetMonitored(episode) })),
    ].reduce<Array<{ id: number; monitored: boolean }>>((deduplicated, update) => {
      const index = deduplicated.findIndex((item) => item.id === update.id);
      if (index === -1) deduplicated.push(update);
      else deduplicated[index] = update;
      return deduplicated;
    }, []);
    if (updates.length > 0) await sonarr.updateEpisodesMonitoring(updates);

    const reclaimedBytes = await this.deleteEpisodeFilesAndRecord({
      sonarr,
      seriesId,
      title: series.title,
      rollingShowId: rolling?.id ?? null,
      action: "sonarr.baseline",
      seasonNumber: null,
      fileIds: plan.filesToDelete,
    });

    const cleanupEpisodes = plan.filesToDelete.map((fileId) => {
      const episode = episodes.find((item) => item.episodeFileId === fileId);
      return episode ? { seasonNumber: episode.seasonNumber, episodeNumber: episode.episodeNumber } : null;
    }).filter((episode): episode is { seasonNumber: number; episodeNumber: number } => episode !== null);
    if (reason === "scheduled-reconcile" && cleanupEpisodes.length > 0) {
      this.logger.info("Scheduled reconciliation repairing inactive season episodes", { seriesId, title: series.title, cleanupEpisodes, dryRun: settings.dryRun });
    }

    if (searchAllPilots) await sonarr.searchEpisodes(plan.pilotSearches.map((episode) => episode.id));
    // Reconciliation does not repeatedly search healthy pilots. It only starts
    // a season search when new viewer progress made that season required.
    const seasonSearches = searchAllPilots
      ? plan.seasonSearches
      : plan.seasonSearches.filter((seasonNumber) =>
        plan.seasonMonitoringToEnable.some((season) => season.seasonNumber === seasonNumber) ||
        plan.episodesToMonitor.some((episode) => episode.seasonNumber === seasonNumber)
      );
    // Runs after the monitoring updates above. SeasonSearch is monitored-only in Sonarr, so
    // an excluded, unmonitored episode in a retained season is never grabbed.
    for (const seasonNumber of seasonSearches) {
      await sonarr.searchSeason(seriesId, seasonNumber);
    }
    const dryRun = settings.dryRun;
    const clearedPrefetchedSeasons = !dryRun && rolling
      ? [...new Set(this.db.listPrefetchedEpisodes(rolling.id)
        .filter((prefetched) => plan.retainedSeasons.includes(prefetched.seasonNumber))
        .map((prefetched) => prefetched.seasonNumber))].sort((a, b) => a - b)
      : [];
    const clearedPrefetchedEpisodes = !dryRun && rolling
      ? this.db.replaceExpandedSeasons(rolling.id, plan.retainedSeasons)
      : 0;
    if (clearedPrefetchedEpisodes > 0 && rolling) {
      this.db.addHistory("info", "cleanup.prefetch", rolling.title, {
        seasonNumbers: clearedPrefetchedSeasons,
        clearedPrefetchedEpisodes,
        reason: "expanded-retention",
      });
      this.logger.info("Prefetch records cleared for fully retained seasons", {
        rollingShowId: rolling.id,
        seriesId,
        title: rolling.title,
        seasonNumbers: clearedPrefetchedSeasons,
        clearedPrefetchedEpisodes,
        reason,
      });
    }
    // The six-hourly reconcile calls this for every enrolled show, so recording it
    // unconditionally wrote one "Baseline set" row per show per run — the same
    // heartbeat-in-the-audit-log problem as sessions.check. Enrolment and manual resets
    // are always worth an entry; a scheduled sweep only is when it did something.
    const changedSomething =
      plan.seriesMonitoringUpdate ||
      plan.seasonMonitoringToDisable.length > 0 ||
      plan.seasonMonitoringToEnable.length > 0 ||
      updates.length > 0 ||
      plan.filesToDelete.length > 0 ||
      seasonSearches.length > 0 ||
      (searchAllPilots && plan.pilotSearches.length > 0) ||
      clearedPrefetchedEpisodes > 0 ||
      resetExcludedEpisodes.length > 0;
    if (reason !== "scheduled-reconcile" || changedSomething) {
      this.db.addHistory("info", dryRun ? "dry_run.sonarr.baseline" : "sonarr.baseline", series.title, {
        reason,
        dryRun,
        retainedSeasons: plan.retainedSeasons,
        pilotSearches: searchAllPilots ? plan.pilotSearches.length : 0,
        seasonSearches: seasonSearches.length,
        monitored: plan.episodesToMonitor.length,
        unmonitored: plan.episodesToUnmonitor.length,
        deletedFiles: plan.filesToDelete.length,
        reclaimedBytes,
        cleanupEpisodes,
        clearedPrefetchedEpisodes,
        resetExcludedEpisodes: resetExcludedEpisodes.length,
      });
    }
    if (resetExcludedEpisodes.length > 0) {
      this.logger.info("Episode exclusions reset because their season is no longer expanded", { seriesId, title: series.title, reason, dryRun, episodes: resetExcludedEpisodes });
    }
    if (rolling) await this.syncPlexArtwork(series, rolling, plan.retainedSeasons);
    this.logger.info("Sonarr monitoring plan complete", { seriesId, title: series.title, reason, dryRun, changed: updates.length + plan.filesToDelete.length + clearedPrefetchedEpisodes });
    return updates.length + plan.filesToDelete.length + clearedPrefetchedEpisodes;
  }

  async expandSeason(seriesId: number, seasonNumber: number, watchedAt: string, source: string, expansion: SeasonExpansion, episodeCache?: EpisodeCache): Promise<boolean> {
    const rolling = this.db.getRollingShowBySeriesId(seriesId);
    if (!rolling) return false;
    if (rolling.expandedSeasons.includes(seasonNumber)) {
      if (!this.isDryRun()) this.db.clearPrefetchedEpisodesForSeason(rolling.id, seasonNumber);
      return false;
    }
    const excluded = exclusionCheck(this.db.getRollingExclusions(rolling.id));
    if (excluded.season(seasonNumber)) return false;
    const sonarr = this.getSonarr();
    const episodes = (await this.getCachedEpisodes(seriesId, episodeCache)).filter((episode) => episode.seasonNumber === seasonNumber);
    const included = episodes.filter((episode) => !excluded.episode(episode.seasonNumber, episode.episodeNumber));
    const monitorUpdates = included.filter((episode) => !episode.monitored).map((episode) => ({ id: episode.id, monitored: true }));
    const updates = [
      ...monitorUpdates,
      // Monitoring the season makes Sonarr monitor every episode in it, so excluded
      // episodes are unmonitored again afterwards.
      ...episodes.filter((episode) => excluded.episode(episode.seasonNumber, episode.episodeNumber)).map((episode) => ({ id: episode.id, monitored: false })),
    ];
    try {
      await sonarr.updateSeasonMonitoring(seriesId, seasonNumber, true);
      await sonarr.updateEpisodesMonitoring(updates);
      // Sonarr's SeasonSearch command is monitored-only and rejects any release containing
      // an unmonitored episode, so the excluded episodes unmonitored above are never grabbed.
      if (included.some((episode) => isRealSeasonEpisode(episode) && !episode.hasFile)) {
        await sonarr.searchSeason(seriesId, seasonNumber);
      }
      const dryRun = this.isDryRun();
      if (!dryRun) this.db.markSeasonExpanded(rolling.id, seasonNumber, watchedAt, expansion);
      await this.syncPlexArtwork(await sonarr.getSeriesById(seriesId), rolling, [...rolling.expandedSeasons, seasonNumber]);
      this.db.addHistory("info", dryRun ? "dry_run.sonarr.expand_season" : "sonarr.expand_season", rolling.title, { seasonNumber, source, reason: expansion.reason, userId: expansion.userId ?? null, monitoredEpisodes: monitorUpdates.length, dryRun });
      this.logger.info("Season expanded", { seriesId, title: rolling.title, seasonNumber, source, reason: expansion.reason, userId: expansion.userId ?? null, monitoredEpisodes: monitorUpdates.length, dryRun });
      return true;
    } finally {
      episodeCache?.delete(seriesId);
    }
  }

  /**
   * A history import or session check resolves a source identity once per watch event, against
   * the same (potentially large) library every time. Precomputing these lookups once
   * per run turns that into O(events + library) instead of O(events * library).
   */
  private buildSeriesMatchIndex(series: SonarrSeries[]): SeriesMatchIndex {
    const byTvdbId = new Map<number, SonarrSeries | null>();
    const byImdbId = new Map<string, SonarrSeries | null>();
    for (const candidate of series) {
      if (candidate.tvdbId) {
        const existing = byTvdbId.get(candidate.tvdbId);
        byTvdbId.set(candidate.tvdbId, existing === undefined ? candidate : existing?.id === candidate.id ? existing : null);
      }
      if (candidate.imdbId) {
        const existing = byImdbId.get(candidate.imdbId);
        byImdbId.set(candidate.imdbId, existing === undefined ? candidate : existing?.id === candidate.id ? existing : null);
      }
    }
    return { byTvdbId, byImdbId };
  }

  private matchExternalIds(ids: { tvdbId: number | null; imdbId: string | null }, index: SeriesMatchIndex): SonarrSeries | null {
    const tvdb = ids.tvdbId ? index.byTvdbId.get(ids.tvdbId) : undefined;
    const imdb = ids.imdbId ? index.byImdbId.get(ids.imdbId) : undefined;
    if (tvdb === null || imdb === null) return null;
    // Two supplied IDs must agree. Never let a stale provider ID select a different series.
    if (tvdb && imdb && tvdb.id !== imdb.id) return null;
    return tvdb ?? imdb ?? null;
  }

  private isFreshSourceIdentity(entry: { status: "resolved" | "missing" | "ambiguous"; updatedAt: string }): boolean {
    const ttlMs = entry.status === "resolved" ? RESOLVED_SOURCE_IDENTITY_CACHE_TTL_MS : UNRESOLVED_SOURCE_IDENTITY_CACHE_TTL_MS;
    return Date.now() - new Date(entry.updatedAt).getTime() < ttlMs;
  }

  private async resolveIdentity(
    source: "plex" | "tautulli", identityKey: string,
    lookup: () => Promise<{ status: "resolved" | "missing" | "ambiguous"; tvdbId: number | null; imdbId: string | null }>,
    lookups: SourceIdentityLookups,
  ) {
    const cached = this.db.getSourceIdentity(source, identityKey);
    if (cached && this.isFreshSourceIdentity(cached)) return cached;
    const { failures, notFound } = lookups;
    const notFoundKey = `${source}:${identityKey}`;
    if (notFound.has(notFoundKey) || (failures.get(source) ?? 0) >= SOURCE_IDENTITY_LOOKUP_FAILURE_LIMIT) return null;
    const throttle = this.sourceIdentityThrottles.get(source) ?? { nextLookupAt: 0, pending: Promise.resolve() };
    this.sourceIdentityThrottles.set(source, throttle);
    const resolution = throttle.pending.then(async () => {
      const refreshed = this.db.getSourceIdentity(source, identityKey);
      if (refreshed && this.isFreshSourceIdentity(refreshed)) return refreshed;
      if (notFound.has(notFoundKey) || (failures.get(source) ?? 0) >= SOURCE_IDENTITY_LOOKUP_FAILURE_LIMIT) return null;
      const waitMs = Math.max(0, throttle.nextLookupAt - Date.now());
      if (waitMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
      throttle.nextLookupAt = Date.now() + SOURCE_IDENTITY_LOOKUP_INTERVAL_MS;
      try {
        const result = await lookup();
        this.db.saveSourceIdentity(source, identityKey, result);
        failures.delete(source);
        return result;
      } catch (error) {
        if (isNotFoundError(error)) {
          // A show deleted from Plex, or re-added under a new rating key. This neither
          // counts toward the failure stop nor is cached, so a show that comes back is
          // matched on the next job.
          notFound.add(notFoundKey);
          this.logger.info("Source identity lookup skipped: item no longer exists", { source, identityKey });
          return null;
        }
        const failureCount = (failures.get(source) ?? 0) + 1;
        failures.set(source, failureCount);
        this.logger.warn("Source identity lookup failed", { source, identityKey, error: error instanceof Error ? error.message : String(error) });
        if (failureCount === SOURCE_IDENTITY_LOOKUP_FAILURE_LIMIT) {
          this.logger.warn("Stopped source identity lookups for this job after repeated failures", { source, failureCount });
        }
        return null;
      }
    });
    throttle.pending = resolution.then(() => undefined, () => undefined);
    return resolution;
  }

  private async matchPlexSeries(event: PlexEpisodeActivity, index: SeriesMatchIndex, plex: PlexIntegration, identityScope: string, lookups: SourceIdentityLookups, allowTitleLookup = true): Promise<SonarrSeries | null> {
    let identityKey: string | null = null;
    let lookup: (() => Promise<{ status: "resolved" | "missing" | "ambiguous"; tvdbId: number | null; imdbId: string | null }>) | null = null;
    if (event.grandparentRatingKey) {
      identityKey = `${identityScope}:rating:${event.grandparentRatingKey}`;
      lookup = async () => {
        const ids = await plex.getShowGuids(event.grandparentRatingKey!);
        return { status: ids.tvdbId || ids.imdbId ? "resolved" : "missing", ...ids };
      };
    } else if (allowTitleLookup && event.librarySectionId) {
      identityKey = `${identityScope}:title:${JSON.stringify([event.librarySectionId, event.showTitle])}`;
      lookup = () => plex.findShowGuidsByTitle(event.librarySectionId!, event.showTitle);
    }
    if (!identityKey || !lookup) return null;
    const resolved = await this.resolveIdentity("plex", identityKey, lookup, lookups);
    return resolved?.status === "resolved" ? this.matchExternalIds(resolved, index) : null;
  }

  /**
   * Pacearr's own Plex connection, when it is the server this Tautulli reads, so a rating
   * key from Tautulli can be asked about there. Checked at most once per job, and only once
   * something needs it.
   */
  private plexBehindTautulli(tautulli: TautulliIntegration): () => Promise<PlexIntegration | null> {
    let plex: Promise<PlexIntegration | null> | undefined;
    return () => plex ??= (async () => {
      let plexSettings: PlexSettingsInput | null;
      try {
        plexSettings = this.db.getPlexSettings();
      } catch (error) {
        if (!(error instanceof CredentialStorageError)) throw error;
        this.logger.warn("Plex metadata fallback unavailable", { error: error.message });
        return null;
      }
      if (!plexSettings?.machineIdentifier) return null;
      const tautulliServerId = await tautulli.getPlexServerId().catch((error: unknown) => {
        this.logger.warn("Could not read which Plex server Tautulli uses", { error: error instanceof Error ? error.message : String(error) });
        return null;
      });
      if (tautulliServerId === plexSettings.machineIdentifier) return new PlexIntegration(plexSettings, this.logger, this.work);
      this.logger.info("Tautulli is not confirmed to read Pacearr's Plex server; items it cannot read count as failed lookups", { tautulliServerId, plexServerId: plexSettings.machineIdentifier });
      return null;
    })();
  }

  private async matchTautulliSeries(event: TautulliEpisodeRecord, index: SeriesMatchIndex, tautulli: TautulliIntegration, identityScope: string, lookups: SourceIdentityLookups, plexBehindTautulli: () => Promise<PlexIntegration | null>): Promise<SonarrSeries | null> {
    if (!event.grandparentRatingKey) return null;
    const resolved = await this.resolveIdentity("tautulli", `${identityScope}:rating:${event.grandparentRatingKey}`, async () => {
      const ids = await tautulli.getShowGuids(event.grandparentRatingKey!).catch(async (error: unknown) => {
        // Tautulli cannot say whether the show was deleted or Plex failed to answer, so ask
        // Plex itself: a 404 there is a deleted show (see resolveIdentity), and any other
        // error, or no way to ask, counts as a failed lookup.
        if (!(error instanceof TautulliMetadataUnavailableError)) throw error;
        const plex = await plexBehindTautulli();
        if (!plex) throw error;
        return plex.getShowGuids(event.grandparentRatingKey!);
      });
      return { status: ids.tvdbId || ids.imdbId ? "resolved" : "missing", ...ids };
    }, lookups);
    return resolved?.status === "resolved" ? this.matchExternalIds(resolved, index) : null;
  }

  /**
   * Events outside the active window never trigger rolling logic (see processWatchEvent),
   * so they need nothing beyond a plain insert. Splitting them out and inserting the whole
   * batch in one transaction avoids one auto-committed write per row — the dominant cost
   * of a large backfill or the monthly full reconciliation, where every event takes this
   * path. Events that do need rolling logic are returned for the caller to process
   * individually, since that path calls out to Sonarr and can't be batched.
   */
  private insertImmediateWatchEvents(
    prepared: Array<{ input: NormalizedWatchEventInput; applyRolling: boolean }>
  ): { imported: number; matched: number; unmatched: number; adopted: number; advanced: number; unmatchedInputs: NormalizedWatchEventInput[]; rolling: NormalizedWatchEventInput[]; duplicates: NormalizedWatchEventInput[]; repairedUserIds: Set<number>; repairedSeriesCount: number } {
    const immediate = prepared.filter((item) => !item.applyRolling).map((item) => item.input);
    const rolling = prepared.filter((item) => item.applyRolling).map((item) => item.input);
    const results = this.db.insertWatchEventsBatch(immediate);
    let imported = 0;
    let matched = 0;
    let unmatched = 0;
    const adopted = results.filter((result) => result.adopted).length;
    const unmatchedInputs: NormalizedWatchEventInput[] = [];
    const duplicates: NormalizedWatchEventInput[] = [];
    const repairedUserIds = new Set<number>();
    let repairedSeriesCount = 0;
    let advanced = 0;
    for (let index = 0; index < immediate.length; index++) {
      const result = results[index]!;
      // A later date for a stored event (see insertWatchEvent) can be the viewer's newest
      // watch of the series, so their progress is refreshed like a repair.
      if (result.advanced) {
        advanced++;
        for (const userId of [result.advanced.userId, immediate[index]!.userId]) if (userId) repairedUserIds.add(userId);
      }
      if (!result.inserted) { duplicates.push(immediate[index]!); continue; }
      imported++;
      if (immediate[index]!.userId && immediate[index]!.sonarrSeriesId) matched++; else { unmatched++; unmatchedInputs.push(immediate[index]!); }
    }
    for (const duplicate of duplicates) {
      if (duplicate.sonarrSeriesId && this.db.repairUnmatchedWatchEventSeries(duplicate.source, duplicate.sourceConnection, duplicate.sourceEventId, duplicate.sonarrSeriesId)) {
        repairedSeriesCount++;
        if (duplicate.userId) repairedUserIds.add(duplicate.userId);
      }
    }
    return { imported, matched, unmatched, adopted, advanced, unmatchedInputs, rolling, duplicates, repairedUserIds, repairedSeriesCount };
  }

  private refreshRollingProgressForUsers(userIds: Iterable<number>): void {
    for (const userId of userIds) {
      for (const progress of this.db.listLatestWatchProgressForUser(userId)) {
        const rolling = this.db.getRollingShowBySeriesId(progress.sonarrSeriesId);
        if (rolling) this.db.upsertRollingUserProgress(rolling.id, userId, progress.seasonNumber, progress.episodeNumber, progress.watchedAt);
      }
    }
  }

  private logUnmatchedWatchEvent(input: NormalizedWatchEventInput): void {
    if (input.userId && input.sonarrSeriesId) return;
    this.logger.debug("Watch event did not fully match", {
      source: input.source,
      username: input.username,
      showTitle: input.showTitle,
      seasonNumber: input.seasonNumber,
      episodeNumber: input.episodeNumber,
      userMatched: Boolean(input.userId),
      seriesMatched: Boolean(input.sonarrSeriesId),
    });
  }

  private async prefetchNextSeason(rollingShowId: number, position: ViewerPosition, source: string, episodeCache?: EpisodeCache, dryRunExpandedSeasons?: Set<string>): Promise<boolean> {
    const settings = this.db.getAppSettings();
    if (!settings.earlyPrefetchEnabled || position.seasonNumber <= 0 || position.episodeNumber <= 0) return false;
    const rolling = this.db.getRollingShow(rollingShowId);
    if (!rolling) return false;

    const sonarr = this.getSonarr();
    const episodes = (await this.getCachedEpisodes(rolling.sonarrSeriesId, episodeCache)).filter(isRealSeasonEpisode);
    const selection = selectEarlyPrefetchEpisodes(episodes, position.seasonNumber, position.episodeNumber, settings.earlyPrefetchTriggerEpisodesRemaining, settings.earlyPrefetchEpisodeCount);
    const { episodesRemaining, nextSeasonNumber } = selection;
    if (nextSeasonNumber === null) return false;
    if (rolling.expandedSeasons.includes(nextSeasonNumber) || dryRunExpandedSeasons?.has(`${rollingShowId}:${nextSeasonNumber}`)) return false;
    // An excluded next season is not skipped over: the viewer may be watching it elsewhere.
    const excluded = exclusionCheck(this.db.getRollingExclusions(rollingShowId));
    if (excluded.season(nextSeasonNumber)) return false;

    const alreadyPrefetched = new Set(this.db.listPrefetchedEpisodes(rollingShowId)
      .filter((episode) => episode.seasonNumber === nextSeasonNumber)
      .map((episode) => episode.episodeNumber));
    const candidates = selection.episodes
      .filter((episode) => !alreadyPrefetched.has(episode.episodeNumber) && !excluded.episode(episode.seasonNumber, episode.episodeNumber))
      .sort((a, b) => a.episodeNumber - b.episodeNumber);
    if (candidates.length === 0) return false;

    const updates = candidates.filter((episode) => !episode.monitored).map((episode) => ({ id: episode.id, monitored: true }));
    try {
      if (updates.length > 0) await sonarr.updateEpisodesMonitoring(updates);
      await sonarr.searchEpisodes(candidates.filter((episode) => !episode.hasFile).map((episode) => episode.id));
    } finally {
      if (updates.length > 0) episodeCache?.delete(rolling.sonarrSeriesId);
    }

    const dryRun = this.isDryRun();
    if (!dryRun) this.db.recordPrefetchedEpisodes(rollingShowId, position.userId, nextSeasonNumber, candidates.map((episode) => episode.episodeNumber), position.watchedAt);
    this.db.addHistory("info", dryRun ? "dry_run.sonarr.early_prefetch" : "sonarr.early_prefetch", rolling.title, {
      source,
      userId: position.userId,
      triggerSeasonNumber: position.seasonNumber,
      triggerEpisodeNumber: position.episodeNumber,
      episodesRemaining,
      nextSeasonNumber,
      prefetchedEpisodes: candidates.map((episode) => episode.episodeNumber),
      dryRun,
    });
    this.logger.info("Next season episodes prefetched from watch activity", {
      seriesId: rolling.sonarrSeriesId,
      title: rolling.title,
      userId: position.userId,
      source,
      triggerSeasonNumber: position.seasonNumber,
      triggerEpisodeNumber: position.episodeNumber,
      nextSeasonNumber,
      prefetchedEpisodes: candidates.map((episode) => episode.episodeNumber),
      dryRun,
    });
    return true;
  }

  /**
   * Independent of early prefetch: reaching a season's last episode expands the whole
   * next season, exactly as watching that season's E01 would.
   */
  private async expandNextSeasonOnFinale(rollingShowId: number, position: ViewerPosition, source: string, episodeCache?: EpisodeCache, dryRunExpandedSeasons?: Set<string>): Promise<boolean> {
    const settings = this.db.getAppSettings();
    if (!settings.expandNextSeasonOnFinaleEnabled || position.seasonNumber <= 0 || position.episodeNumber <= 0) return false;
    const rolling = this.db.getRollingShow(rollingShowId);
    if (!rolling) return false;
    const episodes = await this.getCachedEpisodes(rolling.sonarrSeriesId, episodeCache);
    const nextSeasonNumber = selectFinaleNextSeason(episodes, position.seasonNumber, position.episodeNumber);
    if (nextSeasonNumber === null) return false;
    const expansionKey = `${rollingShowId}:${nextSeasonNumber}`;
    if (rolling.expandedSeasons.includes(nextSeasonNumber) || dryRunExpandedSeasons?.has(expansionKey)) return false;
    if (exclusionCheck(this.db.getRollingExclusions(rollingShowId)).season(nextSeasonNumber)) return false;
    this.logger.info("Season finale watched; expanding next season", {
      seriesId: rolling.sonarrSeriesId,
      title: rolling.title,
      userId: position.userId,
      source,
      triggerSeasonNumber: position.seasonNumber,
      triggerEpisodeNumber: position.episodeNumber,
      nextSeasonNumber,
    });
    const expanded = await this.expandSeason(rolling.sonarrSeriesId, nextSeasonNumber, position.watchedAt, `${source}-finale`, { reason: "finale", userId: position.userId }, episodeCache);
    if (expanded && this.isDryRun()) dryRunExpandedSeasons?.add(expansionKey);
    return expanded;
  }

  /**
   * Every rolling action a viewer's position implies: expanding the season they are in,
   * then either expanding the next season from its finale or prefetching its opening
   * episodes. Watch events and the catch-up sweeps both call this, so an action never
   * depends on which job noticed the watch. Each step is idempotent.
   */
  private async applyViewerPositionActions(rollingShowId: number, position: ViewerPosition, source: string, episodeCache?: EpisodeCache, dryRunExpandedSeasons?: Set<string>): Promise<boolean> {
    const rolling = this.db.getRollingShow(rollingShowId);
    if (!rolling || position.seasonNumber <= 0) return false;
    // Watching an excluded season or episode is ignored: nothing is expanded, prefetched
    // or included because of it.
    if (exclusionCheck(this.db.getRollingExclusions(rollingShowId)).episode(position.seasonNumber, position.episodeNumber)) return false;
    let changed = false;
    const expansionKey = `${rollingShowId}:${position.seasonNumber}`;
    if (!rolling.expandedSeasons.includes(position.seasonNumber) && !dryRunExpandedSeasons?.has(expansionKey)) {
      if (await this.expandSeason(rolling.sonarrSeriesId, position.seasonNumber, position.watchedAt, source, { reason: "watched", userId: position.userId }, episodeCache)) {
        if (this.isDryRun()) dryRunExpandedSeasons?.add(expansionKey);
        changed = true;
      }
    }
    // Runs after the current season's own expansion so a one-episode season, whose
    // E01 is also its finale, still expands the next one. A full expansion
    // supersedes prefetching a few of its episodes.
    if (await this.expandNextSeasonOnFinale(rollingShowId, position, source, episodeCache, dryRunExpandedSeasons)) changed = true;
    else if (await this.prefetchNextSeason(rollingShowId, position, source, episodeCache, dryRunExpandedSeasons)) changed = true;
    return changed;
  }

  /**
   * Catch-up: applies each active viewer's current position. A watch stored before a
   * setting was enabled, in dry run, or while the series was locked is never
   * reprocessed as an event, so sweeps act on stored progress instead.
   */
  private async applyActiveViewerPositions(rolling: RollingShowRecord, source: string, episodeCache?: EpisodeCache, dryRunExpandedSeasons: Set<string> = new Set()): Promise<number> {
    const settings = this.db.getAppSettings();
    const cutoff = Date.now() - settings.viewerActivityWindowDays * 24 * 60 * 60 * 1000;
    // Dry run never persists an expansion, so the set is what stops a second viewer in
    // the same season from recording it again within this sweep.
    // Newest first, so a season expanded here is dated by its most recent viewer.
    const activeProgress = this.getActiveProgress(rolling.id, cutoff)
      .sort((a, b) => b.lastWatchedAt.localeCompare(a.lastWatchedAt));
    let changed = 0;
    for (const progress of activeProgress) {
      const position = { userId: progress.userId, seasonNumber: progress.lastWatchedSeason, episodeNumber: progress.lastWatchedEpisode, watchedAt: progress.lastWatchedAt };
      if (await this.applyViewerPositionActions(rolling.id, position, source, episodeCache, dryRunExpandedSeasons)) changed++;
    }
    return changed;
  }

  private async processWatchEvent(input: NormalizedWatchEventInput, sourceLabel: string, applyRolling = true, episodeCache?: EpisodeCache, dryRunExpandedSeasons?: Set<string>, retryDuplicateRolling = false): Promise<{ inserted: boolean; advanced: { userId: number | null } | undefined; changed: boolean; progressUpdated: boolean }> {
    const stored = this.db.insertWatchEvent(input);
    const retryKey = JSON.stringify([input.source, input.sourceConnection, input.sourceEventId]);
    // A stored event moved to a later date (a resumed Tautulli play) is a new watch for
    // progress and rolling purposes.
    const advanced = stored.advanced;
    const fresh = stored.inserted || advanced !== undefined;
    let repaired = false;
    if (!stored.inserted) {
      // Live polls see an ongoing playback on every run, so a duplicate is normal there;
      // logged so a collision between two real playbacks is visible rather than silent.
      if (input.source === "plex-session" || input.source === "tautulli-session") {
        this.logger.debug("Live watch event already stored; treating as the same playback", { source: input.source, sourceEventId: input.sourceEventId, showTitle: input.showTitle, seasonNumber: input.seasonNumber, episodeNumber: input.episodeNumber });
      }
      if (input.sonarrSeriesId && this.db.repairUnmatchedWatchEventSeries(input.source, input.sourceConnection, input.sourceEventId, input.sonarrSeriesId)) {
        repaired = true;
        const rolling = this.db.getRollingShowBySeriesId(input.sonarrSeriesId);
        if (rolling && input.userId && this.db.getUser(input.userId)?.enabled) {
          this.db.upsertRollingUserProgress(rolling.id, input.userId, input.seasonNumber, input.episodeNumber, input.watchedAt);
        }
      }
    } else this.logUnmatchedWatchEvent(input);
    // Complete history is retained for audit and the History tab, but replaying
    // old pilot watches must not expand seasons or retrigger Sonarr actions.
    if (!applyRolling) return { inserted: stored.inserted, advanced, changed: repaired, progressUpdated: false };
    if (!input.userId || !input.sonarrSeriesId) return { inserted: stored.inserted, advanced, changed: repaired, progressUpdated: false };
    const user = this.db.getUser(input.userId);
    const rolling = this.db.getRollingShowBySeriesId(input.sonarrSeriesId);
    if (!user?.enabled || !rolling) return { inserted: stored.inserted, advanced, changed: repaired, progressUpdated: false };
    // Duplicate live polls ordinarily mean the same playback is still in progress and
    // must stay silent. Only a prior operation collision places an event in this set,
    // letting its next duplicate complete the deferred rolling work exactly once.
    if (!fresh && !repaired && !retryDuplicateRolling && !this.pendingRollingRetries.has(retryKey)) {
      return { inserted: false, advanced, changed: repaired, progressUpdated: false };
    }

    const progressUpdated = this.db.upsertRollingUserProgress(rolling.id, user.id, input.seasonNumber, input.episodeNumber, input.watchedAt);
    if (!progressUpdated && fresh) return { inserted: stored.inserted, advanced, changed: repaired, progressUpdated: false };
    // Progress still records where the viewer is, but an excluded item triggers no Sonarr work.
    if (exclusionCheck(this.db.getRollingExclusions(rolling.id)).episode(input.seasonNumber, input.episodeNumber)) {
      this.pendingRollingRetries.delete(retryKey);
      return { inserted: stored.inserted, advanced, changed: repaired, progressUpdated };
    }
    // Keep progress current, but let the operation already controlling this
    // series finish its Sonarr mutations before event-side work resumes.
    const operation = this.acquireSeriesOperation(input.sonarrSeriesId);
    if (operation === null) {
      this.pendingRollingRetries.add(retryKey);
      return { inserted: stored.inserted, advanced, changed: repaired, progressUpdated };
    }
    try {
      await this.performProgressiveCleanup(rolling.id, input.seasonNumber, new Date(input.watchedAt));
      const position = { userId: user.id, seasonNumber: input.seasonNumber, episodeNumber: input.episodeNumber, watchedAt: input.watchedAt };
      const changed = await this.applyViewerPositionActions(rolling.id, position, sourceLabel, episodeCache, dryRunExpandedSeasons);
      this.pendingRollingRetries.delete(retryKey);
      return { inserted: stored.inserted, advanced, changed: repaired || changed, progressUpdated };
    } finally { this.releaseSeriesOperation(input.sonarrSeriesId, operation); }
  }

  private async cleanupSeasonToPilot(seriesId: number, rollingShowId: number, seasonNumber: number, sonarr: SonarrIntegration, seriesEpisodes: SonarrEpisode[], filesToDelete: number[]): Promise<{ changed: number; reclaimedBytes: number; resetExcludedEpisodes: number }> {
    const rolling = this.db.getRollingShow(rollingShowId);
    if (!rolling) return { changed: 0, reclaimedBytes: 0, resetExcludedEpisodes: 0 };
    // Trimming ends the season's expansion, which resets its episode exclusions (see
    // clearExcludedEpisodesForSeasons), so its pilot is restored like any other.
    const resetExcludedEpisodes = this.db.getRollingExclusions(rollingShowId).episodes.filter((episode) => episode.seasonNumber === seasonNumber).length;
    const episodes = seriesEpisodes.filter((episode) => episode.seasonNumber === seasonNumber);
    const pilot = episodes.find((episode) => episode.episodeNumber === 1);
    const nonPilots = episodes.filter((episode) => episode.episodeNumber > 1);
    const updates = [
      ...(pilot ? [{ id: pilot.id, monitored: true }] : []),
      ...nonPilots.filter((episode) => episode.monitored).map((episode) => ({ id: episode.id, monitored: false })),
    ];
    await sonarr.updateSeasonMonitoring(seriesId, seasonNumber, false);
    // Disabling the season unmonitors all child episodes in Sonarr. Restore
    // the pilot only after that season-level update.
    await sonarr.updateEpisodesMonitoring(updates);
    const reclaimedBytes = await this.deleteEpisodeFilesAndRecord({
      sonarr,
      seriesId,
      title: rolling.title,
      rollingShowId,
      action: "cleanup.progressive",
      seasonNumber,
      fileIds: filesToDelete,
    });
    if (reclaimedBytes > 0) this.logger.info("Progressive cleanup reclaimed storage", { seriesId, title: rolling.title, seasonNumber, reclaimedBytes });
    if (!this.isDryRun()) this.db.removeExpandedSeason(rollingShowId, seasonNumber);
    await this.syncPlexArtwork(await sonarr.getSeriesById(seriesId), rolling, rolling.expandedSeasons.filter((season) => season !== seasonNumber));
    return { changed: updates.length + filesToDelete.length, reclaimedBytes, resetExcludedEpisodes };
  }

  private async performProgressiveCleanup(rollingShowId: number, currentSeason: number, observedAt = new Date()): Promise<void> {
    const settings = this.db.getAppSettings();
    const rolling = this.db.getRollingShow(rollingShowId);
    if (!rolling) return;
    // During the history read that rebuilds a re-adopted show's progress, early events
    // would otherwise trim seasons that later events show are still being watched.
    if (this.db.isRollingShowAwaitingHistory(rollingShowId)) return;
    const { eligibleForCleanup } = this.getCleanupRetention(rolling, observedAt);
    if (!settings.progressiveCleanupEnabled) return;
    const cleanupSeasons = eligibleForCleanup.filter((season) => season < currentSeason);
    if (cleanupSeasons.length === 0) return;

    const sonarr = this.getSonarr();
    const seriesEpisodes = await sonarr.getEpisodes(rolling.sonarrSeriesId);
    const cleanupSeasonSet = new Set(cleanupSeasons);
    // Select once for the complete cleanup batch. A multipart file shared only
    // by non-pilots in two eligible seasons must be deleted, not protected by
    // whichever season happens to be processed second.
    const filesToDelete = settings.cleanupDeletesFiles
      ? selectEpisodeFilesToDelete(seriesEpisodes, (episode) =>
          cleanupSeasonSet.has(episode.seasonNumber) && episode.episodeNumber > 1
        )
      : [];
    const filesToDeleteBySeason = new Map<number, number[]>();
    for (const fileId of filesToDelete) {
      const ownerSeason = seriesEpisodes
        .filter((episode) => episode.episodeFileId === fileId && cleanupSeasonSet.has(episode.seasonNumber) && episode.episodeNumber > 1)
        .map((episode) => episode.seasonNumber)
        .sort((a, b) => a - b)[0];
      if (ownerSeason === undefined) continue;
      const fileIds = filesToDeleteBySeason.get(ownerSeason) ?? [];
      fileIds.push(fileId);
      filesToDeleteBySeason.set(ownerSeason, fileIds);
    }
    for (const season of cleanupSeasons) {
      const result = await this.cleanupSeasonToPilot(
        rolling.sonarrSeriesId,
        rolling.id,
        season,
        sonarr,
        seriesEpisodes,
        filesToDeleteBySeason.get(season) ?? [],
      );
      this.db.addHistory("info", "cleanup.progressive", rolling.title, { seasonNumber: season, reason: "inactive-delay-elapsed", ...result });
    }
  }

  private getStalePrefetchedSeasons(rolling: RollingShowRecord, observedAt = new Date()): number[] {
    const settings = this.db.getAppSettings();
    if (!settings.progressiveCleanupEnabled) return [];
    const activeCutoff = Date.now() - settings.viewerActivityWindowDays * 24 * 60 * 60 * 1000;
    const activeProgress = this.getActiveProgress(rolling.id, activeCutoff);
    const records = this.db.listPrefetchedEpisodes(rolling.id);
    const bySeason = new Map<number, typeof records>();
    for (const record of records) bySeason.set(record.seasonNumber, [...(bySeason.get(record.seasonNumber) ?? []), record]);
    const delayMs = settings.progressiveCleanupDelayDays * 24 * 60 * 60 * 1000;

    return [...bySeason.entries()]
      .filter(([seasonNumber, seasonRecords]) =>
        !rolling.expandedSeasons.includes(seasonNumber) &&
        !activeProgress.some((progress) => progress.lastWatchedSeason <= seasonNumber) &&
        Math.max(...seasonRecords.map((record) => new Date(record.triggeredAt).getTime())) + delayMs <= observedAt.getTime()
      )
      .map(([seasonNumber]) => seasonNumber)
      .sort((a, b) => a - b);
  }

  async importHistory(options: { full?: boolean; reconcileActiveProgress?: boolean } = {}): Promise<RunResult> {
    const full = options.full === true;
    const progressMessage = full ? "Full history reconciliation progress" : "History import progress";
    this.logger.info(full ? "Full history reconciliation started" : "History import started");
    const errors: string[] = [];
    let processed = 0;
    let changed = 0;
    let imported = 0;
    let matched = 0;
    let unmatched = 0;
    // Incremental imports normally reuse the shared library snapshot. A direct fetch is
    // only needed before the first library refresh, when there is no cache to match
    // incoming history against yet.
    const sonarrSeries = this.db.getSonarrLibraryCache()?.items.map((item) => item.series) ?? await this.getSonarr().getSeries();
    const seriesIndex = this.buildSeriesMatchIndex(sonarrSeries);
    const overlap = 5 * 60 * 1000;
    const syncState = this.db.getHistorySyncState();
    const withOverlap = (cursor: string | null) => cursor ? new Date(new Date(cursor).getTime() - overlap).toISOString() : undefined;
    // A cursor from a different server says nothing about this one's history, so a
    // changed connection reads its history in full before resuming incrementally.
    // Migration 23 stamped cursors saved before connections were recorded, so an
    // unknown connection is treated as a different server. So is one stamped with the
    // server's URL once the server reports a stable ID: a different install may have
    // replaced the one it came from, and the full read recognises each event that is
    // still the same watch (insertWatchEvent). While no stable ID is reported, the URL is
    // the connection itself, so its cursor resumes; the full read waits for the ID.
    const resumeFrom = (state: { backfillComplete: boolean; cursor: string | null; connection?: string }, connection: string) =>
      state.backfillComplete && state.connection === connection ? withOverlap(state.cursor) : undefined;
    const activityCutoff = Date.now() - this.db.getAppSettings().viewerActivityWindowDays * 24 * 60 * 60 * 1000;
    const episodeCache: EpisodeCache = new Map();
    const dryRunExpandedSeasons = new Set<string>();
    const identityLookups = newSourceIdentityLookups();

    try {
      const plexSettings = this.db.getPlexSettings();
      if (!plexSettings) throw new Error("Plex is not configured.");
      const plex = new PlexIntegration(plexSettings, this.logger, this.work);
      const plexIdentityScope = this.sourceIdentityScope("plex", plexSettings.serverUrl, plexSettings.machineIdentifier, plexSettings.token);
      const { connection: plexConnection, fallbackConnection: plexFallback } = this.plexConnection(plexSettings);
      const plexEvents = await plex.getPlaybackHistory(full ? undefined : resumeFrom(syncState.plex, plexConnection));
      const prepared: Array<{ input: NormalizedWatchEventInput; applyRolling: boolean }> = [];
      const matchingProgress = createProgressLog(this.logger, progressMessage, plexEvents.length, { source: "plex", phase: "matching" });
      for (const event of plexEvents) {
        const user = this.db.findUserByAccount(event.plexAccountId, event.username);
        const series = await this.matchPlexSeries(event, seriesIndex, plex, plexIdentityScope, identityLookups);
        prepared.push({
          input: {
            source: "plex-history",
            sourceConnection: plexConnection,
            fallbackConnection: plexFallback,
            sourceEventId: event.sourceEventId,
            userId: user?.id ?? null,
            plexAccountId: event.plexAccountId,
            username: event.username,
            sonarrSeriesId: series?.id ?? null,
            showTitle: event.showTitle,
            seasonNumber: event.seasonNumber,
            episodeNumber: event.episodeNumber,
            watchedAt: event.watchedAt,
            rawPayload: event.raw,
          },
          applyRolling: !full && new Date(event.watchedAt).getTime() >= activityCutoff,
        });
        matchingProgress.tick();
      }
      processed += prepared.length;
      const counts = this.insertImmediateWatchEvents(prepared);
      if (counts.adopted > 0) this.logger.info("Plex watch events moved from the server's URL to its machine identifier", { adopted: counts.adopted });
      imported += counts.imported;
      matched += counts.matched;
      unmatched += counts.unmatched;
      changed += counts.repairedSeriesCount;
      counts.unmatchedInputs.forEach((input) => {
        this.logUnmatchedWatchEvent(input);
      });
      this.refreshRollingProgressForUsers(counts.repairedUserIds);
      const rollingProgress = createProgressLog(this.logger, progressMessage, counts.rolling.length, { source: "plex", phase: "rolling" });
      for (const input of counts.rolling) {
        const result = await this.processWatchEvent(input, "plex-history", true, episodeCache, dryRunExpandedSeasons);
        if (result.inserted) {
          imported++;
          if (input.userId && input.sonarrSeriesId) matched++; else unmatched++;
        }
        if (result.changed) changed++;
        rollingProgress.tick();
      }
      if (!full) {
        syncState.plex = { backfillComplete: true, cursor: this.db.getLatestWatchEventAt("plex-history", plexConnection), connection: plexConnection };
        this.db.saveHistorySyncState(syncState);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(message);
      this.logger.warn("Plex history import failed", { error: message });
    }

    try {
      const tautulliSettings = this.db.getTautulliSettings();
      if (tautulliSettings.apiKey) {
        const tautulli = new TautulliIntegration(tautulliSettings, this.logger);
        const tautulliIdentityScope = this.sourceIdentityScope("tautulli", tautulliSettings.baseUrl, tautulliSettings.apiKey);
        const { connection: tautulliConnection, fallbackConnection: tautulliFallback } = await this.tautulliConnection(tautulliSettings, tautulli);
        const tautulliEvents = await tautulli.getHistory(full ? undefined : resumeFrom(syncState.tautulli, tautulliConnection));
        const plexBehindTautulli = this.plexBehindTautulli(tautulli);
        const prepared: Array<{ input: NormalizedWatchEventInput; applyRolling: boolean }> = [];
        const tautulliUsernames: Array<{ userId: number; username: string | null }> = [];
        const findTautulliUser = this.db.createTautulliUserResolver();
        const matchingProgress = createProgressLog(this.logger, progressMessage, tautulliEvents.length, { source: "tautulli", phase: "matching" });
        for (const event of tautulliEvents) {
          const user = findTautulliUser(event.userId, event.username, event.friendlyName);
          const tautulliUsername = event.username?.trim() || event.friendlyName?.trim() || null;
          if (user) tautulliUsernames.push({ userId: user.id, username: tautulliUsername });
          const series = await this.matchTautulliSeries(event, seriesIndex, tautulli, tautulliIdentityScope, identityLookups, plexBehindTautulli);
          prepared.push({
            input: {
              source: "tautulli",
              sourceConnection: tautulliConnection,
              fallbackConnection: tautulliFallback,
              sourceEventId: event.referenceId,
              userId: user?.id ?? null,
              plexAccountId: null,
              username: tautulliUsername,
              sonarrSeriesId: series?.id ?? null,
              showTitle: event.showTitle,
              seasonNumber: event.seasonNumber,
              episodeNumber: event.episodeNumber,
              watchedAt: event.watchedAt,
              rawPayload: event.raw,
            },
            applyRolling: !full && new Date(event.watchedAt).getTime() >= activityCutoff,
          });
          matchingProgress.tick();
        }
        this.db.fillMissingTautulliUsernames(tautulliUsernames);
        processed += prepared.length;
        const counts = this.insertImmediateWatchEvents(prepared);
        if (counts.adopted > 0) this.logger.info("Tautulli watch events moved from its URL to its install ID", { adopted: counts.adopted });
        imported += counts.imported;
        matched += counts.matched;
        unmatched += counts.unmatched;
        changed += counts.repairedSeriesCount + counts.advanced;
        let advanced = counts.advanced;
        counts.unmatchedInputs.forEach((input) => {
          this.logUnmatchedWatchEvent(input);
        });
        const repairedUserIds = new Set(counts.repairedUserIds);
        // A duplicate here means this exact event was already imported — most commonly
        // before it could be matched to a Pacearr user, since #75 let the old friendly-name
        // preference silently drop the match. INSERT OR IGNORE alone would leave that row
        // orphaned forever; repair it now that a match resolved.
        for (const duplicate of counts.duplicates) {
          if (duplicate.userId && this.db.repairUnmatchedTautulliWatchEvent(tautulliConnection, duplicate.sourceEventId, duplicate.userId)) {
            repairedUserIds.add(duplicate.userId);
            changed++;
          }
        }
        const rollingProgress = createProgressLog(this.logger, progressMessage, counts.rolling.length, { source: "tautulli", phase: "rolling" });
        for (const input of counts.rolling) {
          const result = await this.processWatchEvent(input, "tautulli", true, episodeCache, dryRunExpandedSeasons);
          if (result.inserted) {
            imported++;
            if (input.userId && input.sonarrSeriesId) matched++; else unmatched++;
          } else if (input.userId && this.db.repairUnmatchedTautulliWatchEvent(tautulliConnection, input.sourceEventId, input.userId)) {
            repairedUserIds.add(input.userId);
            changed++;
          }
          if (result.advanced) {
            advanced++;
            // The row may still belong to a user this read could not resolve.
            if (result.advanced.userId) repairedUserIds.add(result.advanced.userId);
          }
          if (result.changed || result.advanced) changed++;
          rollingProgress.tick();
        }
        if (advanced > 0) this.logger.info("Tautulli watch events moved to the date of a resumed play", { advanced });
        // A repaired event may be the most recent watch a viewer has for its series, so
        // rolling progress needs the same refresh discoverPlexUsers does after linking
        // previously-orphaned Plex owner history.
        this.refreshRollingProgressForUsers(repairedUserIds);
        if (!full) {
          syncState.tautulli = { backfillComplete: true, cursor: this.db.getLatestWatchEventAt("tautulli", tautulliConnection), connection: tautulliConnection };
          this.db.saveHistorySyncState(syncState);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(message);
      this.logger.warn("Tautulli history import failed", { error: message });
    }

    // Dry-run records watch events but intentionally does not persist Sonarr
    // expansion state. Routine full reconciliations only repair history, while
    // enrollment-controlled full reads opt in so active progress is applied immediately.
    if (!full || options.reconcileActiveProgress) {
      const rollingShows = this.db.listRollingShows();
      const activeProgress = createProgressLog(this.logger, progressMessage, rollingShows.length, { phase: "active-progress" });
      for (const rolling of rollingShows) {
        const operation = this.acquireSeriesOperation(rolling.sonarrSeriesId);
        if (operation !== null) {
          try {
            changed += await this.applyActiveViewerPositions(rolling, "active-progress-reconcile", episodeCache, dryRunExpandedSeasons);
          } finally { this.releaseSeriesOperation(rolling.sonarrSeriesId, operation); }
        }
        activeProgress.tick();
      }
    }

    const action = full ? "history.full_reconcile" : "history.import";
    const title = full ? "Full history reconciliation" : "History import";
    this.db.addHistory(errors.length ? "warn" : "info", action, title, { fetched: processed, imported, matched, unmatched, changed, errors });
    this.logger[errors.length ? "warn" : "info"](full ? "Full history reconciliation complete" : "History import complete", { fetched: processed, imported, matched, unmatched, changed, errors: errors.length });
    return { ok: errors.length === 0, message: full ? `Reconciled ${processed} history events.` : `Imported ${processed} history events.`, processed, fetched: processed, imported, matched, unmatched, changed, errors };
  }

  async reconcileFullHistory(options: { reconcileActiveProgress?: boolean } = {}): Promise<RunResult> {
    // Only a complete read that started after a show was marked has rebuilt its
    // viewer progress, so only those shows are released for cleanup here.
    const awaitingHistory = this.db.listRollingShowsAwaitingHistory();
    const result = await this.importHistory({ full: true, ...options });
    if (result.ok && awaitingHistory.length > 0) {
      const released = this.db.transaction(() => {
        const currentGuards = new Map(this.db.listRollingShowsAwaitingHistory().map(({ id, guard }) => [id, guard]));
        const ready = awaitingHistory.filter(({ id, guard }) => currentGuards.get(id) === guard);
        for (const { id } of ready) {
          const show = this.db.getRollingShow(id)!;
          this.seedRollingProgressFromWatchHistory(show.sonarrSeriesId, id);
        }
        this.db.clearRollingShowsAwaitingHistory(ready);
        return ready.length;
      });
      if (released > 0) this.logger.info("Shows released for rolling cleanup after full history reconciliation", { shows: released });
    } else if (awaitingHistory.length > 0) {
      this.logger.warn("Full history reconciliation did not complete; shows waiting for history stay protected from cleanup", { shows: awaitingHistory.length });
    }
    return result;
  }

  async checkSessions(): Promise<RunResult> {
    this.logger.info("Plex session check started");
    // Session checks run every few minutes; matching only needs the library snapshot kept
    // warm by sonarr-library-refresh, not a fresh Sonarr fetch on every run. A fresh
    // install has no snapshot yet, so it falls back to one direct request until the
    // dedicated refresh job has populated the cache.
    let seriesIndex = this.buildSeriesMatchIndex(this.db.getSonarrLibraryCache()?.items.map((item) => item.series) ?? await this.getSonarr().getSeries());
    const plexSettings = this.db.getPlexSettings();
    if (!plexSettings) throw new Error("Plex is not configured.");
    const plex = new PlexIntegration(plexSettings, this.logger, this.work);
    const plexIdentityScope = this.sourceIdentityScope("plex", plexSettings.serverUrl, plexSettings.machineIdentifier, plexSettings.token);
    const { connection: plexConnection, fallbackConnection: plexFallback } = this.plexConnection(plexSettings);
    const events = await plex.getActiveSessions();
    const episodeCache: EpisodeCache = new Map();
    const dryRunExpandedSeasons = new Set<string>();
    const identityLookups = newSourceIdentityLookups();

    // Match every active session against the cached library first. The cache can be up
    // to ~6h stale, so a show added to Sonarr and watched within that window would
    // otherwise go unmatched until the next history import. If anything misses, refresh
    // once for this whole run (not per-event) and retry just the misses - a session for
    // a show that's genuinely untracked by Sonarr then costs exactly one fetch per run,
    // same as before this cache was introduced, never more.
    const matched: Array<{ event: PlexEpisodeActivity; series: SonarrSeries | null }> = [];
    for (const event of events) matched.push({ event, series: await this.matchPlexSeries(event, seriesIndex, plex, plexIdentityScope, identityLookups, false) });
    if (matched.some((item) => !item.series)) {
      seriesIndex = this.buildSeriesMatchIndex(await this.getSonarr().getSeries());
      for (const item of matched) if (!item.series) item.series = await this.matchPlexSeries(item.event, seriesIndex, plex, plexIdentityScope, identityLookups, false);
    }

    let changed = 0;
    let progressUpdated = false;
    for (const { event, series } of matched) {
      const user = this.db.findUserByAccount(event.plexAccountId, event.username);
      const result = await this.processWatchEvent({
        source: "plex-session",
        sourceConnection: plexConnection,
        fallbackConnection: plexFallback,
        sourceEventId: event.sourceEventId,
        userId: user?.id ?? null,
        plexAccountId: event.plexAccountId,
        username: event.username,
        sonarrSeriesId: series?.id ?? null,
        showTitle: event.showTitle,
        seasonNumber: event.seasonNumber,
        episodeNumber: event.episodeNumber,
        watchedAt: event.watchedAt,
        rawPayload: event.raw,
      }, "plex-session", true, episodeCache, dryRunExpandedSeasons);
      if (result.changed) changed++;
      if (result.progressUpdated) progressUpdated = true;
    }
    // This job can run as often as every minute, so an unconditional entry here buried
    // History under thousands of "processed 0, changed 0" rows. Only a check that moved
    // someone's progress is worth an audit entry; every run is still logged. A watch that
    // only updated rolling_show_users (no season expansion/prefetch) still counts.
    if (changed > 0 || progressUpdated) {
      this.db.addHistory("info", "sessions.check", "Plex sessions", { processed: events.length, changed });
    }
    this.logger.info("Plex session check complete", { processed: events.length, changed });
    return { ok: true, message: `Checked ${events.length} active Plex sessions.`, processed: events.length, changed };
  }

  async checkTautulliActiveSessions(): Promise<RunResult> {
    const settings = this.db.getTautulliSettings();
    if (!settings.enabled || !settings.baseUrl || !settings.apiKey) {
      return { ok: true, message: "Tautulli is not configured.", processed: 0, changed: 0 };
    }
    this.logger.info("Tautulli active session check started");
    let seriesIndex = this.buildSeriesMatchIndex(this.db.getSonarrLibraryCache()?.items.map((item) => item.series) ?? await this.getSonarr().getSeries());
    const tautulli = new TautulliIntegration(settings, this.logger);
    const identityScope = this.sourceIdentityScope("tautulli", settings.baseUrl, settings.apiKey);
    const { connection: tautulliConnection, fallbackConnection: tautulliFallback } = await this.tautulliConnection(settings, tautulli);
    const events = await tautulli.getActiveSessions();
    const identityLookups = newSourceIdentityLookups();
    const findTautulliUser = this.db.createTautulliUserResolver();
    const tautulliUsernames: Array<{ userId: number; username: string | null }> = [];
    const matched: Array<{ event: TautulliEpisodeRecord; series: SonarrSeries | null }> = [];
    const plexBehindTautulli = this.plexBehindTautulli(tautulli);
    const resolve = async (event: TautulliEpisodeRecord) => this.matchTautulliSeries(event, seriesIndex, tautulli, identityScope, identityLookups, plexBehindTautulli);
    for (const event of events) matched.push({ event, series: await resolve(event) });
    // As with Plex sessions, retry misses against one fresh library snapshot so a recent
    // Sonarr addition can recover from a missed live-playback notification immediately.
    if (matched.some((item) => !item.series)) {
      seriesIndex = this.buildSeriesMatchIndex(await this.getSonarr().getSeries());
      for (const item of matched) if (!item.series) item.series = await resolve(item.event);
    }

    const episodeCache: EpisodeCache = new Map();
    const dryRunExpandedSeasons = new Set<string>();
    let changed = 0;
    let progressUpdated = false;
    for (const { event, series } of matched) {
      const user = findTautulliUser(event.userId, event.username, event.friendlyName);
      const username = event.username?.trim() || event.friendlyName?.trim() || null;
      if (user) tautulliUsernames.push({ userId: user.id, username });
      const result = await this.processWatchEvent({
        source: "tautulli-session",
        sourceConnection: tautulliConnection,
        fallbackConnection: tautulliFallback,
        sourceEventId: event.referenceId,
        userId: user?.id ?? null,
        plexAccountId: null,
        username,
        sonarrSeriesId: series?.id ?? null,
        showTitle: event.showTitle,
        seasonNumber: event.seasonNumber,
        episodeNumber: event.episodeNumber,
        watchedAt: event.watchedAt,
        rawPayload: event.raw,
      }, "tautulli-active-session", true, episodeCache, dryRunExpandedSeasons);
      if (result.changed) changed++;
      if (!result.inserted && user && this.db.repairUnmatchedWatchEventUser("tautulli-session", tautulliConnection, event.referenceId, user.id)) {
        this.refreshRollingProgressForUsers([user.id]);
        changed++;
        progressUpdated = true;
        if (!result.changed) {
          const retried = await this.processWatchEvent({
            source: "tautulli-session",
            sourceConnection: tautulliConnection,
            fallbackConnection: tautulliFallback,
            sourceEventId: event.referenceId,
            userId: user.id,
            plexAccountId: null,
            username,
            sonarrSeriesId: series?.id ?? null,
            showTitle: event.showTitle,
            seasonNumber: event.seasonNumber,
            episodeNumber: event.episodeNumber,
            watchedAt: event.watchedAt,
            rawPayload: event.raw,
          }, "tautulli-active-session", true, episodeCache, dryRunExpandedSeasons, true);
          if (retried.changed) changed++;
          if (retried.progressUpdated) progressUpdated = true;
        }
      }
      if (result.progressUpdated) progressUpdated = true;
    }
    this.db.fillMissingTautulliUsernames(tautulliUsernames);
    if (changed > 0 || progressUpdated) {
      this.db.addHistory("info", "tautulli.sessions.check", "Tautulli active sessions", { processed: events.length, changed });
    }
    this.logger.info("Tautulli active session check complete", { processed: events.length, changed });
    return { ok: true, message: `Checked ${events.length} active Tautulli sessions.`, processed: events.length, changed };
  }

  async reconcileRollingShows(signal?: AbortSignal): Promise<RunResult> {
    const settings = this.db.getAppSettings();
    this.logger.info("Rolling monitoring reconciliation started", { viewerActivityWindowDays: settings.viewerActivityWindowDays });
    let changed = 0;
    const errors: string[] = [];
    const episodeCache: EpisodeCache = new Map();
    const shows = this.db.listRollingShows();
    for (const [index, snapshot] of shows.entries()) {
      // Finish the current show before stopping; its writes may already have started.
      signal?.throwIfAborted();
      const operation = this.acquireSeriesOperation(snapshot.sonarrSeriesId);
      if (operation === null) {
        this.logger.info("Skipped reconciliation while another show operation is running", {
          rollingShowId: snapshot.id,
          seriesId: snapshot.sonarrSeriesId,
          title: snapshot.title,
          position: index + 1,
          total: shows.length,
        });
        continue;
      }
      try {
        // Skip an enrollment removed or replaced since the sweep started.
        const show = this.db.getRollingShow(snapshot.id);
        if (!show) continue;
        if (this.db.isRollingShowAwaitingHistory(show.id)) {
          this.logger.info("Skipped show reconciliation until full history reconciliation completes", { rollingShowId: snapshot.id, seriesId: snapshot.sonarrSeriesId, title: snapshot.title, position: index + 1, total: shows.length });
          continue;
        }
        // Refresh persisted progress before planning so historical data fixes
        // are applied to already-enrolled shows as well as new enrolments.
        this.seedRollingProgressFromWatchHistory(show.sonarrSeriesId, show.id);
        const positionChanges = await this.applyActiveViewerPositions(show, "active-progress-reconcile", episodeCache);
        changed += positionChanges;
        // Retention and stale-prefetch checks must see what this sweep just expanded or prefetched.
        const current = positionChanges > 0 ? this.db.getRollingShow(show.id) ?? show : show;
        const { retainedSeasons, eligibleForCleanup } = this.getCleanupRetention(current);
        const stalePrefetchedSeasons = this.getStalePrefetchedSeasons(current);
        if (stalePrefetchedSeasons.length > 0) {
          if (!settings.dryRun) {
            for (const seasonNumber of stalePrefetchedSeasons) this.db.clearPrefetchedEpisodesForSeason(show.id, seasonNumber);
          }
          this.db.addHistory("info", settings.dryRun ? "dry_run.cleanup.prefetch" : "cleanup.prefetch", show.title, {
            seasonNumbers: stalePrefetchedSeasons,
            dryRun: settings.dryRun,
            reason: "inactive-or-skipped-season",
          });
          this.logger.info("Stale prefetched seasons scheduled for pilot cleanup", {
            rollingShowId: show.id,
            seriesId: show.sonarrSeriesId,
            title: show.title,
            seasonNumbers: stalePrefetchedSeasons,
            dryRun: settings.dryRun,
          });
        }
        changed += await this.applyMonitoringPlan(show.sonarrSeriesId, "scheduled-reconcile", retainedSeasons, false, stalePrefetchedSeasons, undefined, { position: index + 1, total: shows.length });
        if (eligibleForCleanup.length > 0) {
          this.logger.info("Scheduled reconciliation applied inactive-season cleanup", { rollingShowId: show.id, seriesId: show.sonarrSeriesId, title: show.title, eligibleForCleanup });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${snapshot.title}: ${message}`);
        this.logger.error("Rolling monitoring reconciliation failed for show", { rollingShowId: snapshot.id, seriesId: snapshot.sonarrSeriesId, title: snapshot.title, position: index + 1, total: shows.length, error: message });
      } finally { this.releaseSeriesOperation(snapshot.sonarrSeriesId, operation); }
    }
    // history_events is Pacearr's audit log, not operational state — nothing else depends
    // on it, so pruning it here piggybacks on a job that already runs regularly rather
    // than needing a dedicated one. See docs/maintenance.md for what is and isn't pruned.
    const prunedHistoryEvents = this.db.pruneHistoryEvents(settings.historyRetentionDays);
    if (prunedHistoryEvents > 0) {
      this.logger.info("Pruned old history events", { prunedHistoryEvents, historyRetentionDays: settings.historyRetentionDays });
    } else {
      this.logger.debug("No history events old enough to prune", { historyRetentionDays: settings.historyRetentionDays });
    }
    // Same rule as sessions.check: a six-hourly sweep that changed nothing and hit no
    // errors is not an audit event.
    if (changed > 0 || errors.length > 0) {
      this.db.addHistory(errors.length ? "warn" : "info", "rolling.reconcile", "Rolling monitoring reconciliation", { changed, enrolledShows: this.db.listRollingShows().length, errors });
    }
    this.logger[errors.length ? "warn" : "info"]("Rolling monitoring reconciliation complete", { changed, errors: errors.length });
    return { ok: errors.length === 0, message: `Reconciled rolling monitoring for enrolled shows.`, changed, errors };
  }

  async buildDashboard(jobs: DashboardResponse["jobs"]): Promise<DashboardResponse> {
    const rollingShows = this.db.listRollingShows();
    const settings = this.db.getAppSettings();
    const activeSince = new Date(Date.now() - settings.viewerActivityWindowDays * 24 * 60 * 60 * 1000).toISOString();
    const postersBySeriesId = new Map((this.db.getSonarrLibraryCache()?.items ?? []).map((item) => [item.series.id, item.posterUrl]));
    const reclaimed = this.db.getReclaimedStorageTotals();
    // History used to be filtered here against a whitelist that omitted every dry_run.*
    // action, so the dashboard's activity panel was empty by construction in the default
    // dry-run mode. Now that no-op job runs aren't recorded at all (see checkSessions and
    // reconcileRollingShows), the newest entries are already the interesting ones.
    const recentActivity = this.db.listHistory(3);
    return {
      stats: {
        enrolledShows: rollingShows.length,
        enabledUsers: this.db.listEnabledUsers().length,
        activeViewers: this.db.countActiveViewers(activeSince),
        expandedSeasons: rollingShows.reduce((sum, show) => sum + show.expandedSeasons.length, 0),
        reclaimedBytes: reclaimed.bytesReclaimed,
        reclaimedFiles: reclaimed.fileCount,
      },
      activeShows: this.db.listDashboardShowActivity(activeSince).map((show) => ({ ...show, posterUrl: postersBySeriesId.get(show.sonarrSeriesId) ?? null })),
      recentActivity,
      jobs,
      dryRun: settings.dryRun,
    };
  }

  private async buildShowListItem(
    series: SonarrSeries,
    rolling: ReturnType<PacearrDatabase["getRollingShowBySeriesId"]>,
    sonarr: SonarrIntegration,
    viewers: ShowUserProgress[] = []
  ): Promise<ShowListItem> {
    const posterUrl = await this.imageCache.ensureSonarrPosterCached(series.id, sonarr.getPosterUrl(series), sonarr.getPosterRequestHeaders(series));
    return {
      sonarrSeriesId: series.id,
      title: series.title,
      year: series.year ?? null,
      tvdbId: series.tvdbId ?? null,
      imdbId: series.imdbId ?? null,
      enrolled: Boolean(rolling),
      rollingShowId: rolling?.id ?? null,
      expandedSeasons: rolling?.expandedSeasons ?? [],
      lastActivityAt: rolling?.lastActivityAt ?? null,
      posterUrl,
      status: series.status ?? null,
      seasonCount: series.seasons?.filter((season) => season.seasonNumber > 0).length ?? 0,
      episodeCount: series.seasons?.reduce((sum, season) => sum + (season.statistics?.episodeCount ?? 0), 0) ?? 0,
      sizeOnDiskBytes: series.statistics?.sizeOnDisk ?? 0,
      viewerCount: new Set(viewers.map((item) => item.userId)).size,
      viewers,
    };
  }
}
