import { Injectable, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { uuidField } from "../common/validation";
import { DatabaseService } from "../database/database.service";
import { liveSearchQueries, meetingSearchText, readSearchResults, type GBrainSearchTool } from "./gbrain-search";
import { McpService } from "./mcp.service";

const MAX_SOURCES = 10;
const CONCURRENCY = 3;
const PREPARATION_TIMEOUT_MS = 20_000;
const LIVE_TIMEOUT_MS = 8_000;
const MAX_LIVE_FRAGMENTS = 3;
const CONTEXT_CHARS = 12_000;

type Source = { id: string; name: string; serverName: string | null; status: string };
type Fragment = ReturnType<typeof readSearchResults>[number] & {
  connection_id: string;
  server_name: string;
  tool: GBrainSearchTool;
};
type SourceResult = {
  connection_id: string;
  server_name: string;
  status: "ready" | "empty" | "unavailable" | "unsupported" | "timeout" | "error";
  fragments: Fragment[];
  connection_status?: string;
};

@Injectable()
export class MeetingMcpContextService {
  constructor(private readonly database: DatabaseService, private readonly mcp: McpService) {}

  private selectedMeeting(userId: string, meetingId: string) {
    return this.database.meeting.findFirst({
      where: { id: uuidField(meetingId, "meeting_id"), userId },
      select: {
        title: true,
        goals: true,
        mcpSources: {
          where: { connection: { userId } },
          orderBy: [{ createdAt: "asc" }, { connectionId: "asc" }],
          take: MAX_SOURCES,
          select: { connection: { select: { id: true, name: true, serverName: true, status: true } } },
        },
      },
    });
  }

  async collect(userId: string, meetingIdValue: string, signal?: AbortSignal): Promise<SourceResult[]> {
    const meeting = await this.selectedMeeting(userId, meetingIdValue);
    if (!meeting) throw new NotFoundException("Meeting not found");
    if (!meeting.mcpSources.length) return [];

    const query = meetingSearchText(meeting.title, meeting.goals);
    const timeout = AbortSignal.timeout(PREPARATION_TIMEOUT_MS);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const results: SourceResult[] = new Array(meeting.mcpSources.length);
    const sourceBudget = Math.floor(CONTEXT_CHARS / results.length);
    let next = 0;
    const worker = async () => {
      while (next < results.length) {
        const index = next++;
        results[index] = await this.readSource(userId, meeting.mcpSources[index].connection, query, deadline, sourceBudget);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, results.length) }, worker));
    return results;
  }

  async collectLive(userId: string, meetingId: string, transcript: string, recentTurns: string[], signal: AbortSignal): Promise<Fragment[]> {
    if (signal.aborted || !transcript.trim()) return [];
    const complete = new AbortController();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(LIVE_TIMEOUT_MS), complete.signal]);
    const fragments: Fragment[] = [];
    const seen = new Set<string>();
    const search = async () => {
      const meeting = await this.selectedMeeting(userId, meetingId);
      if (!meeting || deadline.aborted) return;
      let sources = meeting.mcpSources.map(({ connection }) => connection).filter(({ status }) => status === "connected");
      for (const query of liveSearchQueries(transcript, recentTurns, meeting.title)) {
        if (deadline.aborted || !sources.length) return;
        const retry: Source[] = [];
        let next = 0;
        const worker = async () => {
          while (next < sources.length && !deadline.aborted) {
            const source = sources[next++];
            const result = await this.readSource(userId, source, query, deadline, CONTEXT_CHARS);
            if (deadline.aborted) return;
            if (result.status === "empty") retry.push(source);
            for (const fragment of result.fragments) {
              const key = JSON.stringify([fragment.connection_id, fragment.source_id, fragment.locator, fragment.excerpt]);
              if (seen.has(key)) continue;
              seen.add(key);
              fragments.push(fragment);
              if (fragments.length === MAX_LIVE_FRAGMENTS) {
                complete.abort();
                return;
              }
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, sources.length) }, worker));
        if (fragments.length) return;
        sources = retry;
      }
    };
    // Prisma reads, connection cleanup, or a provider ignoring cancellation can outlive the hint budget.
    let stopWaiting!: () => void;
    const stopped = new Promise<void>((resolve) => { stopWaiting = resolve; });
    deadline.addEventListener("abort", stopWaiting, { once: true });
    try {
      await Promise.race([search(), stopped]);
    } catch {
      // Retrieval is optional. A meeting hint can still use fragments from other sources.
    } finally {
      deadline.removeEventListener("abort", stopWaiting);
      complete.abort();
    }
    return fragments;
  }

  private async readSource(userId: string, source: Source, query: string, deadline: AbortSignal, budget: number): Promise<SourceResult> {
    const identity = { connection_id: source.id, server_name: source.serverName || source.name };
    const empty = (status: SourceResult["status"], connection_status?: string): SourceResult => ({
      ...identity, status, fragments: [], ...(connection_status ? { connection_status } : {}),
    });
    if (source.status !== "connected") return empty("unavailable", source.status);
    if (deadline.aborted) return empty("timeout");

    try {
      const search = await this.mcp.searchMeetingSource(userId, source.id, query, deadline);
      if (!search) return empty("unsupported");
      const fragments: Fragment[] = [];
      for (const hit of readSearchResults(search.result)) {
        if (budget <= 0) break;
        const excerpt = hit.excerpt.slice(0, budget);
        fragments.push({ ...hit, ...identity, tool: search.tool, excerpt });
        budget -= excerpt.length;
      }
      return { ...identity, status: fragments.length ? "ready" : "empty", fragments };
    } catch (error) {
      if (error instanceof UnauthorizedException) return empty("unavailable", "reauthorization_required");
      if (error instanceof NotFoundException) return empty("unavailable");
      if (deadline.aborted || (error instanceof Error && error.name === "TimeoutError")) return empty("timeout");
      return empty("error");
    }
  }
}
