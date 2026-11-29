import type { ConnectionTestResult, SonarrEpisode, SonarrEpisodeFile, SonarrSeries, SonarrSettings } from "../../shared/types.js";
import type { Logger } from "../logger.js";
import { IntegrationUrlError, buildIntegrationUrl, fetchIntegration, formatIntegrationError, IntegrationHttpError } from "./request.js";

export type SonarrTag = { id: number; label: string };

export class SonarrIntegration {
  constructor(private readonly settings: SonarrSettings, private readonly logger: Logger, private readonly dryRun = true) {}

  private skipMutation(action: string, details: Record<string, unknown>): boolean {
    if (!this.dryRun) return false;
    this.logger.warn("Dry run: skipped Sonarr mutation", { action, ...details });
    return true;
  }

  private buildUrl(pathname: string) {
    return buildIntegrationUrl(this.settings.baseUrl, pathname);
  }

  buildImageUrl(imagePath: string): string {
    if (/^https?:\/\//i.test(imagePath)) return imagePath;
    return this.buildUrl(imagePath).toString();
  }

  getImageRequestHeaders(): Record<string, string> {
    return { "X-Api-Key": this.settings.apiKey };
  }

  getPosterRequestHeaders(series: SonarrSeries): Record<string, string> {
    const poster = series.images?.find((image) => image.coverType === "poster" && (image.remoteUrl || image.url));
    return poster?.remoteUrl ? {} : this.getImageRequestHeaders();
  }

  getPosterUrl(series: SonarrSeries): string | null {
    const poster = series.images?.find((image) => image.coverType === "poster" && (image.remoteUrl || image.url));
    const url = poster?.remoteUrl ?? poster?.url;
    return url ? this.buildImageUrl(url) : null;
  }

  private async request<T>(pathname: string, options: RequestInit = {}, timeoutMs?: number): Promise<T> {
    const method = (options.method ?? "GET").toUpperCase();
    // This is the final safety boundary. Even if a future caller forgets to use
    // skipMutation(), dry-run mode must never send a write request to Sonarr.
    if (this.dryRun && method !== "GET" && method !== "HEAD") {
      this.logger.warn("Dry run: blocked Sonarr write request", { method, pathname });
      return undefined as T;
    }
    const url = this.buildUrl(`api/v3/${pathname}`);
    const response = await fetchIntegration(url, {
      ...options,
      headers: {
        "X-Api-Key": this.settings.apiKey,
        "Content-Type": "application/json",
        ...(options.headers ?? {}),
      },
    }, timeoutMs);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      this.logger.warn("Sonarr request failed", { method, pathname, status: response.status });
      throw new IntegrationHttpError(`Sonarr returned HTTP ${response.status}.`, response.status);
    }
    if (response.status === 204) return undefined as T;
    // Sonarr commonly returns HTTP 200 with an empty body for a successful
    // episode-file deletion. Treat that as success instead of parsing it as JSON.
    const body = await response.text();
    try {
      return body.trim() ? JSON.parse(body) as T : undefined as T;
    } catch {
      throw new Error("Sonarr returned invalid JSON.");
    }
  }

  async testConnection(): Promise<ConnectionTestResult> {
    try {
      const status = await this.request<{ version?: string }>("system/status");
      if (!status || typeof status !== "object" || Array.isArray(status)) throw new Error("Sonarr returned an invalid status.");
      this.logger.info("Sonarr connection test succeeded");
      return { ok: true, message: "Connected to Sonarr." };
    } catch (error) {
      const message = error instanceof IntegrationHttpError || error instanceof IntegrationUrlError ? error.message : "Could not connect to Sonarr. Check the server address and API key.";
      this.logger.warn("Sonarr connection test failed", { error: message });
      return { ok: false, message };
    }
  }

  async getSeries(): Promise<SonarrSeries[]> {
    return this.request<SonarrSeries[]>("series", {}, 60_000);
  }

  async getSeriesById(seriesId: number): Promise<SonarrSeries> {
    return this.request<SonarrSeries>(`series/${seriesId}`);
  }

  async getEpisodes(seriesId: number): Promise<SonarrEpisode[]> {
    return this.request<SonarrEpisode[]>(`episode?seriesId=${seriesId}`);
  }

  async getEpisodeFiles(seriesId: number): Promise<SonarrEpisodeFile[]> {
    return this.request<SonarrEpisodeFile[]>(`episodefile?seriesId=${seriesId}`);
  }

  async getTags(): Promise<SonarrTag[]> {
    return this.request<SonarrTag[]>("tag");
  }

  async createTag(label: string): Promise<SonarrTag | null> {
    if (this.skipMutation("create-tag", { label })) return null;
    return this.request<SonarrTag>("tag", { method: "POST", body: JSON.stringify({ label }) });
  }

  /**
   * Adds or removes tags through Sonarr's bulk series editor. Unlike a full series PUT,
   * the editor changes only the tags named here, so any other tag on the series is left
   * as it is and a concurrent monitoring change cannot be overwritten.
   */
  async editSeriesTags(seriesIds: number[], tagIds: number[], applyTags: "add" | "remove") {
    if (seriesIds.length === 0 || tagIds.length === 0) return;
    if (this.skipMutation("edit-series-tags", { seriesIds, tagIds, applyTags })) return;
    await this.request("series/editor", {
      method: "PUT",
      body: JSON.stringify({ seriesIds, tags: tagIds, applyTags }),
    });
  }

  async updateSeriesMonitoring(seriesId: number, updates: { monitored?: boolean; monitorNewItems?: "all" | "none"; seasons?: SonarrSeries["seasons"] }) {
    if (this.skipMutation("update-series-monitoring", { seriesId, updates })) return;
    const series = await this.getSeriesById(seriesId);
    await this.request<SonarrSeries>(`series/${seriesId}`, {
      method: "PUT",
      body: JSON.stringify({ ...series, ...updates }),
    });
  }

  async updateSeasonMonitoring(seriesId: number, seasonNumber: number, monitored: boolean) {
    if (this.skipMutation("update-season-monitoring", { seriesId, seasonNumber, monitored })) return;
    const series = await this.getSeriesById(seriesId);
    if (!series.seasons) return;
    const seasons = series.seasons.map((season) => season.seasonNumber === seasonNumber ? { ...season, monitored } : season);
    await this.updateSeriesMonitoring(seriesId, { seasons });
  }

  async updateEpisodesMonitoring(episodes: Array<{ id: number; monitored: boolean }>) {
    if (episodes.length === 0) return;
    if (this.skipMutation("update-episodes-monitoring", { episodes })) return;
    const groups = [
      { monitored: true, ids: episodes.filter((episode) => episode.monitored).map((episode) => episode.id) },
      { monitored: false, ids: episodes.filter((episode) => !episode.monitored).map((episode) => episode.id) },
    ];
    for (const group of groups) {
      if (group.ids.length === 0) continue;
      await this.request("episode/monitor", {
        method: "PUT",
        body: JSON.stringify({ episodeIds: group.ids, monitored: group.monitored }),
      });
    }
  }

  async searchEpisodes(episodeIds: number[]) {
    if (episodeIds.length === 0) return;
    if (this.skipMutation("search-episodes", { episodeIds })) return;
    await this.request("command", {
      method: "POST",
      body: JSON.stringify({ name: "EpisodeSearch", episodeIds }),
    });
  }

  async searchSeason(seriesId: number, seasonNumber: number) {
    if (this.skipMutation("search-season", { seriesId, seasonNumber })) return;
    await this.request("command", {
      method: "POST",
      body: JSON.stringify({ name: "SeasonSearch", seriesId, seasonNumber }),
    });
  }

  async searchSeries(seriesId: number) {
    if (this.skipMutation("search-series", { seriesId })) return;
    await this.request("command", {
      method: "POST",
      body: JSON.stringify({ name: "SeriesSearch", seriesId }),
    });
  }

  async deleteEpisodeFiles(episodeFileIds: number[]) {
    if (this.skipMutation("delete-episode-files", { episodeFileIds })) return;
    for (const id of episodeFileIds) {
      try {
        await this.request(`episodefile/${id}`, { method: "DELETE" });
      } catch (error) {
        this.logger.error("Failed to delete Sonarr episode file", { episodeFileId: id, error: formatIntegrationError(error) });
        throw error;
      }
    }
  }
}
