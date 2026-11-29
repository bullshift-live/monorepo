const { randomUUID } = require("node:crypto");
const { createReadStream } = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { parseArgs } = require("node:util");
const WebSocket = require("ws");

const MAX_PCM_BYTES = 1024 * 1024;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DEFAULT_TEXT = "Поставщик предложил отгрузку в пятницу. Что стоит уточнить перед согласием?";

const USAGE = `Проверка встречи без фронтенда

  npm run smoke:meeting -- --local --next-hint
  npm run smoke:meeting -- --local --mark-progress --report
  npm run smoke:meeting -- --local --check-commitments
  npm run smoke:meeting -- --local --prepare --pcm speech.pcm --sample-rate 16000
  npm run smoke:meeting -- --text "Что уточнить у поставщика?"

Настройки:
  BACKEND_URL        URL backend, по умолчанию http://localhost:8000
  APP_ACCESS_TOKEN    токен usr_ существующего аккаунта для запуска без --local

Параметры:
  --local             временный аккаунт в локальной БД, требуется npm run build
  --prepare           дождаться результата подготовки встречи
  --text              отправить текст вместо аудио
  --pcm               отправить файл raw PCM16 LE mono размером до 1 МиБ
  --commit-frames     отправлять --pcm кусками и измерить задержку после commit
  --calibration-pcm   опциональный образец своего голоса 1–5 с для калибровки
  --sample-rate       16000 или 24000 для записи и калибровки, по умолчанию 16000
  --hint-frequency    rare, normal или on_demand, по умолчанию normal
  --next-hint         отдельно вызвать meeting.action next_hint
  --mark-progress     отметить реплику, обновить цель и проверить восстановление сессии
  --report            завершить встречу и дождаться итогового отчёта
  --confirm-report    сформировать и подтвердить итоговый отчёт
  --check-commitments подтвердить отчёт и проверить договорённости в карточке собеседника
  --timeout-ms        ожидание операции, по умолчанию 180000
  --help              показать справку

Конвертация записи: ffmpeg -i speech.wav -f s16le -ac 1 -ar 16000 speech.pcm
Сценарий удаляет тестовую встречу и созданную для проверки карточку собеседника при завершении.
`;

function cliOptions() {
  const { values } = parseArgs({
    options: {
      local: { type: "boolean" },
      prepare: { type: "boolean" },
      text: { type: "string" },
      pcm: { type: "string" },
      "commit-frames": { type: "boolean" },
      "calibration-pcm": { type: "string" },
      "sample-rate": { type: "string", default: "16000" },
      "hint-frequency": { type: "string", default: "normal" },
      "next-hint": { type: "boolean" },
      "mark-progress": { type: "boolean" },
      report: { type: "boolean" },
      "confirm-report": { type: "boolean" },
      "check-commitments": { type: "boolean" },
      "timeout-ms": { type: "string", default: "180000" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return values;
  if ((values["commit-frames"] || values["calibration-pcm"] !== undefined) && values.pcm === undefined) {
    throw new Error("Для --commit-frames и --calibration-pcm укажите --pcm.");
  }
  if (values.pcm !== undefined && values.text !== undefined) throw new Error("Выберите --pcm или --text.");
  if (!["16000", "24000"].includes(values["sample-rate"])) throw new Error("--sample-rate должен быть 16000 или 24000.");
  if (!["rare", "normal", "on_demand"].includes(values["hint-frequency"])) throw new Error("Неизвестный --hint-frequency.");
  if (values.text !== undefined && (!values.text.trim() || values.text.length > 12_000)) {
    throw new Error("--text должен содержать от 1 до 12000 символов.");
  }
  const timeout = Number(values["timeout-ms"]);
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 300_000) {
    throw new Error("--timeout-ms должен быть целым числом от 1000 до 300000.");
  }
  return { ...values, timeout };
}

function backendUrl() {
  let url;
  try { url = new URL(process.env.BACKEND_URL || "http://localhost:8000"); }
  catch { throw new Error("BACKEND_URL должен быть допустимым URL HTTP или HTTPS."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("BACKEND_URL должен содержать только адрес backend, например http://localhost:8000.");
  }
  if (url.protocol !== "https:" && !LOOPBACK.has(url.hostname)) throw new Error("Для удалённого backend укажите HTTPS.");
  return url;
}

function allowedDatabaseUrl(origin) {
  if (process.env.NODE_ENV === "production" || !LOOPBACK.has(origin.hostname)) {
    throw new Error("--local доступен только с локальным backend вне production.");
  }
  let url;
  try { url = new URL(process.env.DATABASE_URL); }
  catch { throw new Error("Задайте DATABASE_URL с адресом локальной PostgreSQL."); }
  const parameters = [...url.searchParams.keys()];
  if (!["postgresql:", "postgres:"].includes(url.protocol) || !LOOPBACK.has(url.hostname)
    || url.hash || parameters.some((key) => !["schema", "connect_timeout"].includes(key))) {
    throw new Error("--local требует локальную PostgreSQL без переопределения адреса в DATABASE_URL.");
  }
  url.searchParams.set("connect_timeout", "5");
  return url.toString();
}

function show(step, data) {
  console.log(JSON.stringify({ step, ...data }));
}

function transport(origin, token, timeout, parentSignal) {
  return async (method, route, body, signal) => {
    let response;
    try {
      const requestSignal = AbortSignal.timeout(timeout);
      response = await fetch(new URL(route, origin), {
        method,
        redirect: "error",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any([requestSignal, ...[parentSignal, signal].filter(Boolean)]),
      });
    } catch (error) {
      parentSignal?.throwIfAborted();
      throw new Error(`${method} ${route}: ${error.name === "TimeoutError" ? "истекло время ожидания" : "backend недоступен"}.`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${method} ${route}: HTTP ${response.status}.`);
    }
    return response.status === 204 ? null : response.json();
  };
}

async function prepareMeeting(request, route, timeout) {
  const queued = await request("POST", `${route}/prepare`);
  show("briefing", queued);
  const deadline = AbortSignal.timeout(timeout);
  for (;;) {
    const status = await request("GET", `${route}/briefing`, undefined, deadline);
    if (status.status === "ready") {
      show("briefing", status);
      return;
    }
    if (status.status === "failed") {
      show("briefing", status);
      throw new Error("Backend завершил подготовку встречи ошибкой.");
    }
    try { await delay(1000, undefined, { signal: deadline }); }
    catch { throw new Error("Истекло время ожидания подготовки встречи."); }
  }
}

async function finishMeeting(request, route, timeout) {
  const deadline = AbortSignal.timeout(timeout);
  const ended = await request("POST", `${route}/end`, undefined, deadline);
  show("end", ended);
  for (;;) {
    const status = await request("GET", `${route}/report`, undefined, deadline);
    if (status.report_status === "ready" || status.report_status === "failed") {
      show("report", status);
      if (status.report_status === "failed") throw new Error("Backend завершил формирование отчёта ошибкой.");
      return;
    }
    try { await delay(1000, undefined, { signal: deadline }); }
    catch { throw new Error("Истекло время ожидания отчёта."); }
  }
}

async function confirmMeetingReport(request, route, changes = {}) {
  const confirmed = await request("PATCH", `${route}/report`, { ...changes, confirm: true });
  if (typeof confirmed.confirmed_at !== "string" || !Number.isFinite(Date.parse(confirmed.confirmed_at))) {
    throw new Error("Backend не подтвердил итоговый отчёт.");
  }
  return confirmed;
}

async function verifyCommitments(request, meetingRoute, personRoute) {
  const commitment = { who: "CLI", what: "Подтвердить срок поставки", due_date: null };
  const confirmed = await confirmMeetingReport(request, meetingRoute, { commitments: [commitment] });
  show("report_confirmed", confirmed);

  const listRoute = `${personRoute}/commitments`;
  const open = await request("GET", listRoute);
  if (!Array.isArray(open) || open.length !== 1 || !open[0].id || open[0].status !== "open"
    || open[0].who !== commitment.who || open[0].what !== commitment.what || open[0].due_date !== null) {
    throw new Error("В карточке собеседника не появилась подтверждённая договорённость.");
  }
  const repeated = await confirmMeetingReport(request, meetingRoute);
  const afterRepeat = await request("GET", listRoute);
  if (!Array.isArray(afterRepeat) || afterRepeat.length !== 1
    || afterRepeat[0].id !== open[0].id || afterRepeat[0].status !== "open"
    || repeated.confirmed_at !== confirmed.confirmed_at) {
    throw new Error("Повторное подтверждение изменило или продублировало договорённость.");
  }

  const changes = { who: "Ответственный CLI", due_date: "2035-02-08", status: "done" };
  const id = open[0].id;
  const updated = await request("PATCH", `/api/commitments/${encodeURIComponent(id)}`, changes);
  if (updated.id !== id || updated.who !== changes.who
    || updated.due_date !== changes.due_date || updated.status !== changes.status) {
    throw new Error("Изменения ответственного, срока и статуса договорённости не сохранились.");
  }
  const person = await request("GET", personRoute);
  const remaining = await request("GET", listRoute);
  if (!Array.isArray(person.recent_reports)
    || !person.recent_reports.some((item) => (item.report_id ?? item.id) === confirmed.report_id)
    || !Array.isArray(person.open_commitments) || person.open_commitments.length
    || !Array.isArray(remaining) || remaining.length) {
    throw new Error("Карточка не показывает подтверждённый отчёт или всё ещё показывает закрытую договорённость.");
  }
  show("commitments_verified", { commitment_id: id, report_id: confirmed.report_id, status: updated.status });
}

async function readPcm(filename) {
  const chunks = [];
  for await (const chunk of createReadStream(filename, { start: 0, end: MAX_PCM_BYTES })) chunks.push(chunk);
  const audio = Buffer.concat(chunks);
  if (audio.length === 0 || audio.length > MAX_PCM_BYTES || audio.length % 2 !== 0) {
    throw new Error("--pcm должен быть непустым потоком PCM16 с чётным размером до 1 МиБ.");
  }
  if (audio.toString("ascii", 0, 4) === "RIFF" && audio.toString("ascii", 8, 12) === "WAVE") {
    throw new Error("--pcm принимает raw PCM. Конвертируйте WAV командой из --help.");
  }
  return audio.toString("base64");
}

const receivedAt = new WeakMap();

function connect(origin, route, timeout, signal) {
  const url = new URL(`${route}/live`, origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, { handshakeTimeout: Math.min(timeout, 10_000) });
  const events = [];
  let waiter;
  let failure;

  const fail = (error) => {
    failure ??= error;
    if (waiter) waiter.reject(failure);
  };
  const cancel = () => fail(signal.reason);
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  socket.on("error", () => fail(new Error("Ошибка подключения WebSocket.")));
  socket.on("close", (code) => fail(new Error(`WebSocket закрыт, код ${code}.`)));
  socket.on("open", () => add({ type: "socket.open" }));
  socket.on("message", (data) => {
    try {
      const event = JSON.parse(data.toString());
      receivedAt.set(event, performance.now());
      if (event.type === "error") {
        show("ws", event);
        fail(new Error("WebSocket отклонил команду."));
      } else {
        show("ws", event);
        add(event);
      }
    } catch {
      fail(new Error("WebSocket прислал некорректный JSON."));
    }
  });

  function add(event) {
    if (waiter?.matches(event)) {
      waiter.resolve(event);
      return;
    }
    events.push(event);
    if (events.length > 100) events.shift();
  }

  function wait(label, matches) {
    const index = events.findIndex(matches);
    if (index >= 0) return Promise.resolve(events.splice(index, 1)[0]);
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(reject, new Error(`WebSocket не прислал ${label} за ${timeout} мс.`)), timeout);
      function finish(callback, value) {
        clearTimeout(timer);
        waiter = undefined;
        callback(value);
      }
      waiter = { matches, resolve: (event) => finish(resolve, event), reject: (error) => finish(reject, error) };
    });
  }

  return {
    send: (packet) => socket.send(JSON.stringify(packet)),
    wait,
    pendingEvents: () => events.slice(),
    close: () => {
      signal.removeEventListener("abort", cancel);
      socket.terminate();
    },
  };
}

async function waitForResponse(connection, requestId) {
  const event = await connection.wait("результат запроса", (item) =>
    item.request_id === requestId && ["response", "request.error"].includes(item.type));
  if (event.type === "request.error") throw new Error("Backend завершил обработку реплики ошибкой.");
  return event;
}

async function startLive(connection, token, sessionId, cursor) {
  await connection.wait("открытие соединения", (event) => event.type === "socket.open");
  connection.send({ type: "session.start", access_token: token, session_id: sessionId, after_event_id: cursor });
  await connection.wait("session.resumed", (event) => event.type === "session.resumed");
}

async function sendTurn(connection, packet, frames) {
  if (!frames) {
    const sentAt = performance.now();
    connection.send(packet);
    return sentAt;
  }
  const pcm = Buffer.from(packet.audio, "base64");
  const bytesPerFrame = packet.sample_rate * 2 / 5;
  const frameCount = Math.ceil(pcm.length / bytesPerFrame);
  for (let seq = 0; seq < frameCount; seq++) {
    const audio = pcm.subarray(seq * bytesPerFrame, (seq + 1) * bytesPerFrame).toString("base64");
    connection.send({ ...packet, type: "input_audio_buffer.append", audio, seq });
    await connection.wait("audio.accepted", (event) =>
      event.type === "audio.accepted" && event.request_id === packet.request_id && event.seq === seq);
  }
  const sentAt = performance.now();
  connection.send({ type: "input_audio_buffer.commit", request_id: packet.request_id, frame_count: frameCount });
  return sentAt;
}

async function recordProgress(connection, response, goalId) {
  const transcript = connection.pendingEvents().find((event) =>
    event.type === "transcript.final" && event.request_id === response.request_id);
  const targetEventId = (transcript ?? response).event_id;
  if (!goalId || !Number.isSafeInteger(targetEventId) || !Number.isSafeInteger(response.event_id)) {
    throw new Error("Для отметки прогресса нужны идентификаторы цели и исходного события.");
  }
  const commands = [
    { type: "meeting.action", action: "mark_moment", target_event_id: targetEventId },
    { type: "meeting.action", action: "set_goal_status", goal_id: goalId, status: "in_progress", target_event_id: targetEventId },
  ];
  const recorded = [];
  for (const command of commands) {
    connection.send(command);
    const result = await connection.wait(command.action, (event) =>
      event.type === "meeting.action_result" && event.action === command.action);
    if (!Number.isSafeInteger(result.event_id) || result.event_id <= response.event_id
      || result.status !== "recorded" || result.target_event_id !== targetEventId) {
      throw new Error(`Backend не подтвердил запись ${command.action} для ожидаемой реплики.`);
    }
    if (command.goal_id && (result.goal_id !== goalId || result.goal_status !== command.status || result.origin !== "manual")) {
      throw new Error("Backend не подтвердил ручное обновление цели.");
    }
    recorded.push({ command, result });
  }
  return recorded;
}

async function verifyProgressReplay(connection, recorded) {
  const replay = connection.pendingEvents();
  for (const { command, result } of recorded) {
    const matches = replay.filter((event) => event.type === "meeting.action_result" && event.action === command.action);
    if (matches.length !== 1 || matches[0].event_id !== result.event_id
      || matches[0].target_event_id !== result.target_event_id) {
      throw new Error(`После переподключения ожидалась одна сохранённая запись ${command.action}.`);
    }
    connection.send(command);
    const duplicate = await connection.wait(`подтверждение повтора ${command.action}`, (event) =>
      event.type === "meeting.action_ack" && event.action === command.action);
    if (duplicate.status !== "duplicate" || duplicate.result_event_id !== result.event_id) {
      throw new Error(`Повтор ${command.action} не совпал с исходной записью.`);
    }
  }
}

async function main(signal) {
  const options = cliOptions();
  if (options.help) { console.log(USAGE); return; }
  require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
  const origin = backendUrl();
  const audio = options.pcm === undefined ? undefined : await readPcm(options.pcm);
  const calibration = options["calibration-pcm"] === undefined ? undefined : await readPcm(options["calibration-pcm"]);
  const requestId = randomUUID();
  const packet = audio === undefined
    ? { type: "input.text", request_id: requestId, text: options.text || DEFAULT_TEXT }
    : { type: "input.audio", request_id: requestId, audio, sample_rate: Number(options["sample-rate"]) };

  let database;
  let accountId;
  let token = process.env.APP_ACCESS_TOKEN?.trim();
  let request;
  let route;
  let personRoute;
  let sessionId;
  let closed = false;
  let connection;
  try {
    signal.throwIfAborted();
    if (options.local) {
      const dbUrl = allowedDatabaseUrl(origin);
      let AuthService;
      try {
        const { DatabaseService } = require("../dist/database/database.service");
        ({ AuthService } = require("../dist/auth/auth.service"));
        database = new DatabaseService({ datasourceUrl: dbUrl });
      } catch {
        throw new Error("Для --local соберите backend командой npm run build.");
      }
      const user = await database.appUser.create({ data: { id: randomUUID(), name: "Тестовая встреча CLI" } });
      accountId = user.id;
      ({ access_token: token } = await new AuthService(database).issueSessionForUser(accountId));
    }
    if (!/^usr_[A-Za-z0-9_-]{43}$/.test(token || "")) throw new Error("Укажите APP_ACCESS_TOKEN или используйте --local.");
    request = transport(origin, token, Math.min(options.timeout, 30_000), signal);

    let personId;
    if (options["check-commitments"]) {
      const person = await request("POST", "/api/people", { name: "Тестовый собеседник CLI" });
      personId = person.id;
      personRoute = `/api/people/${encodeURIComponent(personId)}`;
    }
    const meeting = await request("POST", "/api/meetings", {
      title: "Проверка переговоров из CLI",
      type: "negotiation",
      goals: ["Согласовать срок поставки"],
      user_role: "Покупатель",
      language: "ru",
      hint_frequency: options["hint-frequency"],
      ...(personId && { person_ids: [personId] }),
    });
    route = `/api/meetings/${encodeURIComponent(meeting.id)}`;
    show("meeting", { id: meeting.id, hint_frequency: meeting.hint_frequency });
    if (options.prepare) await prepareMeeting(request, route, options.timeout);

    const live = await request("POST", `${route}/live-sessions`);
    sessionId = live.session_id;
    show("live", live);

    connection = connect(origin, route, options.timeout, signal);
    await startLive(connection, token, sessionId, 0);
    if (calibration) {
      const calibrationId = randomUUID();
      connection.send({ type: "speaker.calibrate", request_id: calibrationId, audio: calibration, sample_rate: packet.sample_rate });
      await connection.wait("speaker.calibrated", (event) =>
        event.type === "speaker.calibrated" && event.request_id === calibrationId);
    }
    const sentAt = await sendTurn(connection, packet, options["commit-frames"]);
    const response = await waitForResponse(connection, requestId);
    if (audio !== undefined) {
      const transcript = connection.pendingEvents().find((event) => event.type === "transcript.final" && event.request_id === requestId);
      if (!transcript) throw new Error("Backend не прислал отдельный transcript.final для аудиореплики.");
      show("audio_timing", {
        mode: options["commit-frames"] ? "commit" : "packet",
        sample_rate: packet.sample_rate,
        audio_duration_ms: Math.round(Buffer.from(audio, "base64").length * 1000 / (packet.sample_rate * 2)),
        transcript_ms: Math.round(receivedAt.get(transcript) - sentAt),
        response_ms: Math.round(receivedAt.get(response) - sentAt),
        speaker: transcript.speaker,
        hint_status: response.hint_status,
      });
    }

    if (options["mark-progress"]) {
      const goalId = meeting.goals?.[0]?.id;
      const recorded = await recordProgress(connection, response, goalId);
      connection.close();
      connection = connect(origin, route, options.timeout, signal);
      await startLive(connection, token, sessionId, response.event_id);
      await verifyProgressReplay(connection, recorded);
      const updatedMeeting = await request("GET", route);
      if (updatedMeeting.goals?.find((goal) => goal.id === goalId)?.status !== "in_progress") {
        throw new Error("Ручной статус цели не сохранился во встрече.");
      }
      show("progress", { goal_id: goalId, status: "in_progress", replay_verified: true });
    }

    if (options["next-hint"]) {
      connection.send({ type: "meeting.action", action: "next_hint" });
      const action = await connection.wait("next_hint", (event) => event.type === "meeting.action_result" && event.action === "next_hint");
      await waitForResponse(connection, action.request_id);
    }

    connection.send({ type: "session.close" });
    await connection.wait("session.closed", (event) => event.type === "session.closed");
    closed = true;
    if (options.report || options["confirm-report"] || options["check-commitments"]) {
      await finishMeeting(request, route, options.timeout);
      if (options["check-commitments"]) {
        await verifyCommitments(request, route, personRoute);
      } else if (options["confirm-report"]) {
        const confirmed = await confirmMeetingReport(request, route);
        show("report_confirmed", confirmed);
      }
    }
  } finally {
    connection?.close();
    if (database) {
      try {
        if (accountId) await database.appUser.deleteMany({ where: { id: accountId } });
      } catch {
        console.error("Не удалось удалить временный аккаунт.");
        process.exitCode ||= 1;
      } finally {
        await database.$disconnect();
      }
    } else if (route || personRoute) {
      const cleanupRequest = transport(origin, token, 5_000);
      if (route) {
        try {
          if (sessionId && !closed) {
            const id = encodeURIComponent(sessionId);
            const deadline = AbortSignal.timeout(Math.min(options.timeout, 20_000));
            let session = await cleanupRequest("POST", `/api/assistant/sessions/${id}/close`, undefined, deadline);
            while (session.status !== "closed") {
              await delay(500, undefined, { signal: deadline });
              session = await cleanupRequest("GET", `${route}/live-sessions/${id}`, undefined, deadline);
            }
          }
          await cleanupRequest("DELETE", route);
        } catch {
          console.error(`Не удалось удалить созданную тестовую встречу (${route}).`);
          process.exitCode ||= 1;
        }
      }
      if (personRoute) {
        try {
          await cleanupRequest("DELETE", personRoute);
        } catch {
          console.error(`Не удалось удалить созданного тестового собеседника (${personRoute}).`);
          process.exitCode ||= 1;
        }
      }
    }
  }
}

const stop = new AbortController();
const interrupt = () => stop.abort(new Error("Проверка прервана."));
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
main(stop.signal).catch((error) => {
  // Prisma errors may contain connection details.
  console.error(error.constructor === Error || error.name === "TypeError" ? error.message : "Не удалось выполнить проверку встречи. Проверьте доступность backend и PostgreSQL.");
  process.exitCode = stop.signal.aborted ? 130 : 1;
}).finally(() => {
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
});
