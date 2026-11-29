import { BadRequestException, HttpException, Injectable, Logger, NotFoundException, OnModuleDestroy, UnauthorizedException } from "@nestjs/common";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { decodeAudioFrame } from "./binary-audio-frame";
import { randomUUID } from "node:crypto";
import { AuthService } from "../auth/auth.service";
import { AppConfigService } from "../config/app-config.service";
import { RateLimitService } from "../common/rate-limit.service";
import { AssistantService, type AssistantEvent } from "./assistant.service";
import { AssistantEventListener } from "./assistant-event-listener";
import { NEXT_HINT_REQUEST } from "./meeting-live-context";

const DEVICE_TOKEN_CHECK_INTERVAL_MS = 10_000;
const DEVICE_TOKEN_CHECK_TIMEOUT_MS = 5_000;
const MAX_CONNECTIONS_PER_DEVICE = 2;

@Injectable()
export class AssistantSocket implements OnModuleDestroy {
  private readonly logger = new Logger(AssistantSocket.name);
  private readonly deviceConnections = new Map<string, Set<WebSocket>>();
  private server = new WebSocketServer({noServer:true,maxPayload:4*1024*1024,perMessageDeflate:false});
  constructor(private readonly assistant:AssistantService, private readonly auth:AuthService, private readonly limits:RateLimitService, private readonly config:AppConfigService,
    private readonly eventListener: AssistantEventListener) {}
  upgrade(request:IncomingMessage,socket:Duplex,head:Buffer,meetingId?:string) {
    this.server.handleUpgrade(request,socket,head,(client)=>this.run(client,request.socket.remoteAddress || "unknown",meetingId));
  }
  private run(client:WebSocket,ip:string,meetingId?:string) {
    const connectionId = randomUUID();
    let token="", userId="", sessionId="", deviceId="", unsubscribe: (()=>void)|undefined;
    let queue=Promise.resolve(); let pending=0; let alive=true;
    let receivedPong = false;
    let eventPoll: NodeJS.Timeout | undefined;
    let tokenCheck: NodeJS.Timeout | undefined;
    let tokenCheckDeadline: NodeJS.Timeout | undefined;
    const send=(value:unknown)=>{ if(client.readyState===WebSocket.OPEN) {
      if(client.bufferedAmount>2*1024*1024) {client.close(1013,"Slow client; reconnect to resume");return;}
      client.send(JSON.stringify(value));
    }};
    const closeForAuthError = (error?: unknown) => {
      if (client.readyState !== WebSocket.OPEN) return;
      if (error instanceof UnauthorizedException) {
        send({ type: "error", connection_id: connectionId, code: "session_revoked", message: "Token expired or revoked." });
        client.close(1008, "Session revoked or expired");
      } else {
        send({ type: "error", connection_id: connectionId, code: "session_verification_unavailable", message: "Could not verify the token. Reconnect." });
        client.close(1011, "Token verification unavailable");
      }
    };
    const append = async (frame: unknown) => {
      this.limits.check(`assistant-frames:${userId}`, 1200, 60000);
      const ack = await this.assistant.appendFrame(userId, sessionId, frame);
      send({ type: "audio.accepted", ...ack });
    };
    const startup=setTimeout(()=>client.close(1008,"Authentication required"),10000);
    const heartbeat=setInterval(()=>{ if(!alive) {client.terminate();return;} alive=false; client.ping(); },30000);
    const checkDeviceToken = () => {
      if (tokenCheckDeadline || client.readyState !== WebSocket.OPEN) return;
      const recordActivity = receivedPong;
      receivedPong = false;
      tokenCheckDeadline = setTimeout(() => closeForAuthError(), DEVICE_TOKEN_CHECK_TIMEOUT_MS);
      void this.auth.resolve(token, true, recordActivity).catch(closeForAuthError).finally(() => {
        clearTimeout(tokenCheckDeadline);
        tokenCheckDeadline = undefined;
      });
    };
    client.on("pong",()=>{alive=true; receivedPong = true;});
    client.on("message",(raw,binary)=>{
      if(client.readyState!==WebSocket.OPEN)return;
      if(++pending>8) {client.close(1008,"Too many pending packets");return;}
      queue=queue.then(async()=>{
        if(client.readyState!==WebSocket.OPEN)return;
        if (binary) {
          if (!sessionId) throw new Error("Authorize the session first");
          await this.auth.resolve(token, true);
          await append(decodeAudioFrame(raw));
          return;
        }
        const json = raw.toString();
        const message=JSON.parse(json);
        if (Buffer.byteLength(json) > 2 * 1024 * 1024 && (!sessionId || message?.type !== "speaker.calibrate")) {
          client.close(1009, "Packet too large"); return;
        }
        if(!message || typeof message!=="object")throw new Error("Expected a JSON object");
        if(!sessionId) {
          this.limits.check(`assistant-handshake-peer:${ip}`, this.config.assistantHandshakePeerLimit, 60_000);
          if(message.type!=="session.start" || typeof message.access_token!=="string")throw new Error("Send session.start with access_token first");
          let replaying=true;let last=message.after_event_id ?? 0;
          if(!Number.isSafeInteger(last)||last<0)throw new Error("Invalid after_event_id");
          if(meetingId && (typeof message.session_id!=="string" || !message.session_id))throw new Error("A live meeting requires session_id from the HTTP API");
          token=`Bearer ${message.access_token}`;
          const principal=await this.auth.resolve(token,true); userId=principal.userId;
          if (client.readyState !== WebSocket.OPEN) return;
          const identity = principal.deviceId ? `device:${principal.deviceId}` : `user:${userId}`;
          this.limits.check(`assistant-connect:${identity}`, 30, 60_000);
          if (principal.deviceId) {
            if (!this.reserveDeviceConnection(principal.deviceId, client)) {
              send({ type: "error", connection_id: connectionId, code: "device_connection_limit_reached", message: "WebSocket connection limit reached for this device." });
              client.close(1008, "Device connection limit reached");
              return;
            }
            deviceId = principal.deviceId;
            tokenCheck = setInterval(checkDeviceToken, DEVICE_TOKEN_CHECK_INTERVAL_MS);
          }
          const session=message.session_id
            ? meetingId ? await this.assistant.getForMeeting(userId,meetingId,message.session_id) : await this.assistant.get(userId,message.session_id)
            : await this.assistant.create(userId);
          if(!meetingId && session.meeting_id)throw new Error("A meeting session connects through this meeting's URL");
          let delivering = false;
          let dirty = false;
          if(client.readyState!==WebSocket.OPEN)return;
          sessionId=session.id;clearTimeout(startup);
          let changedDuringReplay = false;
          const deliver=(event:AssistantEvent)=>{
            if(event.event_id<=last)return;last=event.event_id;send(event);
          };
          const catchUp = async () => {
            while (client.readyState === WebSocket.OPEN) {
              const events = await this.assistant.events(userId, sessionId, last);
              // Check the bearer after loading each page, including on reconnect and initial replay.
              try {
                await this.auth.resolve(token, true, false);
              } catch (error) {
                closeForAuthError(error);
                return;
              }
              events.forEach(deliver);
              if (events.length < 200) break;
            }
          };
          const scheduleDelivery = () => {
            if (replaying) { changedDuringReplay = true; return; }
            dirty = true;
            if (delivering || client.readyState !== WebSocket.OPEN) return;
            delivering = true;
            void (async () => {
              while (dirty && client.readyState === WebSocket.OPEN) {
                dirty = false;
                await catchUp();
              }
            })().catch(() => client.close(1011, "Event replay unavailable")).finally(() => {
              delivering = false;
              if (dirty && client.readyState === WebSocket.OPEN) scheduleDelivery();
            });
          };
          const unsubscribeLocal = this.assistant.subscribe(sessionId, scheduleDelivery);
          const unsubscribeRemote = this.eventListener.subscribe(sessionId, scheduleDelivery);
          unsubscribe = () => { unsubscribeLocal(); unsubscribeRemote(); };
          this.logger.log({ event: "socket_ready", connection_id: connectionId, session_id: sessionId, meeting_id: meetingId });
          send({type:"session.ready",connection_id:connectionId,session_id:sessionId,status:session.status,expires_at:session.expires_at});
          try {
            do {
              changedDuringReplay = false;
              await catchUp();
            } while (changedDuringReplay && client.readyState === WebSocket.OPEN);
          } catch {
            client.close(1011, "Event replay unavailable");
            return;
          }
          if (client.readyState !== WebSocket.OPEN) return;
          replaying = false;
          // Spread periodic reconciliation across sockets opened at the same time.
          const interval = this.config.assistantEventPollMs;
          eventPoll = setTimeout(() => {
            if (client.readyState !== WebSocket.OPEN) return;
            scheduleDelivery();
            eventPoll = setInterval(scheduleDelivery, interval);
          }, Math.random() * interval);
          send({type:"session.resumed",session_id:sessionId,last_event_id:last});return;
        }
        await this.auth.resolve(token,true);
        if (client.readyState !== WebSocket.OPEN) return;
        if (message.type === "speaker.calibrate") {
          const requestId = typeof message.request_id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(message.request_id)
            ? message.request_id : undefined;
          if (!meetingId) {
            send({ type: "error", connection_id: connectionId, request_id: requestId, code: "speaker_calibration_requires_meeting", message: "Calibration is available in a live meeting session." });
            return;
          }
          this.limits.check(`speaker-calibration:${userId}`, 5, 60_000);
          try {
            send(await this.assistant.calibrateSpeaker(userId, sessionId, message));
          } catch (error) {
            if (error instanceof BadRequestException) {
              send({ type: "error", connection_id: connectionId, request_id: requestId, code: "speaker_calibration_invalid", message: error.message });
            } else if (error instanceof NotFoundException) {
              send({ type: "error", connection_id: connectionId, request_id: requestId, code: "speaker_calibration_session_not_open", message: "Open live meeting session not found." });
            } else if (error instanceof HttpException && error.getStatus() === 503) {
              send({ type: "error", connection_id: connectionId, request_id: requestId, code: "speaker_calibration_unavailable", message: "Calibration is temporarily unavailable. Try again later." });
            } else {
              throw error;
            }
          }
        } else if(message.type==="input_audio_buffer.append") {
          await append(message);
        } else if(message.type==="input_audio_buffer.clear") {
          send(await this.assistant.clearFrames(userId,sessionId));
        } else if(message.type==="input_audio_buffer.commit") {
          this.limits.check(`assistant-packets:${userId}`,30,60000);
          send({type:"request.accepted",...await this.assistant.commitFrames(userId,sessionId,message)});
        } else if(message.type==="input.audio" || message.type==="input.text") {
          this.limits.check(`assistant-packets:${userId}`,30,60000);
          if(message.type==="input.audio" && message.text!==undefined || message.type==="input.text" && message.audio!==undefined)throw new Error("Packet type does not match content");
          send({type:"request.accepted",...await this.assistant.submit(userId,sessionId,message)});
        } else if(message.type==="meeting.action" && meetingId) {
          this.limits.check(`meeting-action:${userId}`,30,60000);
          if(message.action==="next_hint") {
            const requestId=`hint_${randomUUID()}`;
            const accepted=await this.assistant.submit(userId,sessionId,{type:"input.text",request_id:requestId,text:NEXT_HINT_REQUEST});
            await this.assistant.recordActionQueued(sessionId,"next_hint",requestId);
            send({type:"request.accepted",...accepted});
          } else if (message.action === "set_goal_status") {
            const result = await this.assistant.recordGoalStatus(userId, meetingId, sessionId, message);
            if (result.duplicate) send({ type: "meeting.action_ack", action: message.action, status: "duplicate", result_event_id: result.eventId });
          } else if(message.action==="dismiss_hint" || message.action==="mark_moment") {
            if(!Number.isSafeInteger(message.target_event_id))throw new Error("Provide the hint's target_event_id");
            const result = await this.assistant.recordMeetingAction(userId, meetingId, sessionId, message.action, message.target_event_id);
            if (result.duplicate) send({ type: "meeting.action_ack", action: message.action, status: "duplicate", result_event_id: result.eventId });
          } else throw new Error("Unknown meeting action");
        } else if(message.type==="session.close") {
          const session=await this.assistant.close(userId,sessionId);send({type:"session.status",status:session.status});
        } else if(message.type==="ping")send({type:"pong"});
        else throw new Error("Unknown message type");
      }).catch((error: unknown) => {
        if (error instanceof UnauthorizedException) return closeForAuthError(error);
        let code: string | undefined;
        let message = "Request rejected: check authorization and message format.";
        if (error instanceof HttpException) {
          const response = error.getResponse();
          if (error.getStatus() === 429) {
            code = "rate_limit_exceeded";
            message = "Request limit exceeded. Try again later.";
          } else if (typeof response === "object" && "code" in response && typeof response.code === "string"
            && ["live_session_limit_reached", "assistant_queue_full", "stt_temporarily_unavailable"].includes(response.code)) {
            code = response.code;
            if ("message" in response && typeof response.message === "string") message = response.message;
          }
        }
        send({type:"error",connection_id:connectionId,code,message});
        if(!sessionId)client.close(1008,"Invalid initialization");
      }).finally(()=>{pending--;});
    });
    client.on("error",()=>client.close());
    client.once("close", (code) => {
      clearTimeout(startup);
      clearTimeout(tokenCheckDeadline);
      clearInterval(heartbeat);
      clearInterval(tokenCheck);
      clearInterval(eventPoll);
      unsubscribe?.();
      if (deviceId) {
        const connections = this.deviceConnections.get(deviceId);
        connections?.delete(client);
        if (connections?.size === 0) this.deviceConnections.delete(deviceId);
      }
      if (sessionId) this.logger.log({ event: "socket_closed", connection_id: connectionId, session_id: sessionId, meeting_id: meetingId, close_code: code });
    });
  }
  private reserveDeviceConnection(deviceId: string, client: WebSocket): boolean {
    const connections = this.deviceConnections.get(deviceId) ?? new Set<WebSocket>();
    for (const connection of connections) {
      if (connection.readyState !== WebSocket.OPEN) connections.delete(connection);
    }
    if (connections.size >= MAX_CONNECTIONS_PER_DEVICE) return false;
    connections.add(client);
    this.deviceConnections.set(deviceId, connections);
    return true;
  }
  onModuleDestroy(){ for(const client of this.server.clients)client.terminate();this.server.close(); }
}
