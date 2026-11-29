import { Injectable, OnModuleDestroy, Optional } from "@nestjs/common";
import { AssistantSocket } from "../assistant/assistant.socket";
import type { Server } from "node:http";
import { URL } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import { RealtimeSession } from "./realtime-session";
import { DirectAudioSession } from "./direct-audio-session";
import { AppConfigService } from "../config/app-config.service";

const LIVE_PATH = "/api/voice/live";

@Injectable()
export class RealtimeGateway implements OnModuleDestroy {
  private server?: WebSocketServer;
  private readonly clients = new Set<WebSocket>();

  constructor(private readonly sessions: RealtimeSession, @Optional() private readonly packets?: AssistantSocket,
    @Optional() private readonly directSessions?: DirectAudioSession,
    @Optional() private readonly config?: AppConfigService) {}

  attach(httpServer: Server) {
    this.server = new WebSocketServer({
      noServer: true,
      maxPayload: 256 * 1024,
      perMessageDeflate: false,
    });

    httpServer.on("upgrade", (request, socket, head) => {
      let pathname: string;
      try { pathname = new URL(request.url || "/", "http://localhost").pathname; }
      catch { socket.destroy(); return; }
      const meetingLive = pathname.match(/^\/api\/meetings\/([^/]+)\/live$/);
      if (meetingLive && this.packets) {
        let meetingId: string;
        try { meetingId = decodeURIComponent(meetingLive[1]); }
        catch { socket.destroy(); return; }
        this.packets.upgrade(request,socket,head,meetingId); return;
      }
      if (pathname === "/api/assistant/live" && this.packets) {
        this.packets.upgrade(request, socket, head); return;
      }
      if (pathname !== LIVE_PATH || !this.config?.voiceDiagnosticsEnabled) {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        return;
      }
      this.server?.handleUpgrade(request, socket, head, (client) => {
        this.server?.emit("connection", client);
      });
    });

    this.server.on("connection", (client) => {
      this.clients.add(client);
      client.once("close", () => this.clients.delete(client));
      if (this.config?.audioBackend === "openrouter") {
        if (!this.directSessions) { client.close(1011, "Audio service unavailable"); return; }
        this.directSessions.run(client);
      } else this.sessions.run(client);
    });
  }

  onModuleDestroy() {
    for (const client of this.clients) client.close(1001, "Server shutdown");
    this.server?.close();
  }
}
