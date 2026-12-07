// src/sync/KnoxSyncEngine.ts
// v7 - 26-09-2026 - Stop desktop polling cleanly between transport stages

import { access, readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { KnoxBridgeConfig } from "../config/KnoxBridgeConfig.js";
import { atomicWriteJson, ensureQueueDirectories, listStableJsonFiles, moveQueueFile, queuePaths, readJsonFile } from "../files/KnoxQueue.js";
import { KnoxApiClient, type KnoxApiTransport } from "../http/KnoxApiClient.js";
import type { KnoxLogger } from "../logging/KnoxLogger.js";
import { KNOX_PROTOCOL_VERSION, type ConnectorMission, type MissionFileIdentity, type ConnectorTestAcknowledgement, type ConnectorTestMessage, type MissionCompletedMessage, type MissionDeclinedMessage, type MissionReceivedAcknowledgement, type MissionStateMessage, type MissionRequestMessage, type MissionRequestStatusFile, type MessageReceivedAcknowledgement, type JournalRequestMessage, type FoundReceivedAcknowledgement, type KnoxFoundRequest } from "../protocol/KnoxProtocol.js";
import { validateFoundReceivedAcknowledgement, validateConnectorTest,validateGameTelemetry, validateMissionCompleted, validateMissionDeclined, validateMissionReceivedAcknowledgement, validateMissionState, validateMissionRequest, validateJournalRequest, validateMessageReceivedAcknowledgement, missionStateKind, SAVE_ID_PATTERN } from "../protocol/KnoxValidators.js";

export const KNOX_MISSION_INDEX_FILE = "knox_missions.json";
// Radio messages outside missions (Bridge 0.2.10): message_<id>.json plus this index, same pattern as missions.
export const KNOX_MESSAGE_INDEX_FILE = "knox_messages.json";
const KNOX_MESSAGE_FILE = /^message_(msg_[a-z0-9_]{1,96})\.json$/;
// World history for the Journal window (Bridge 0.2.11): one file, replaced as a whole.
export const KNOX_HISTORY_FILE = "knox_history.json";
export const KNOX_HISTORY_POLL_MS = 5 * 60 * 1000;
export const KNOX_AUDIO_INDEX_FILE = "knox_audio.json";
// The backend's answer to the latest "New mission" request, for the Connector (Bridge 0.2.9).
export const KNOX_REQUEST_STATUS_FILE = "knox_request_status.json";
// The backend's answer to the latest "Write journal entry now" press (Bridge 0.2.12). After an accepted press
// the history is fetched KNOX_HISTORY_FAST_POLLS times, KNOX_HISTORY_FAST_POLL_MS apart, so the entry shows
// in game within about a minute instead of up to KNOX_HISTORY_POLL_MS later.
export const KNOX_JOURNAL_STATUS_FILE = "knox_journal_status.json";
export const KNOX_STATUS_RECENT = 8;
export const KNOX_HISTORY_FAST_POLL_MS = 20 * 1000;
export const KNOX_HISTORY_FAST_POLLS = 5;
// Living world people (Bridge 0.3.4, HOLDOUTS_DESIGN.md 19.3): one file per save, replaced as a whole like the history,
// at once for a new save and then every KNOX_PEOPLE_POLL_MS.
export const KNOX_PEOPLE_FILE = "knox_people.json";
export const KNOX_PEOPLE_POLL_MS = 5 * 60 * 1000;
// Found requests (Bridge 0.3.4, 19.5): found_<requestId>.json plus this index, acknowledged by the game like radio
// messages. They are rare and the game reads them every 30 s, so the backend is asked every 6 mission polls (30 s).
export const KNOX_FOUND_INDEX_FILE = "knox_found.json";
export const KNOX_FOUND_POLL_FACTOR = 6;
const KNOX_FOUND_FILE = /^found_(fr_[a-z0-9_]{1,61})\.json$/;
// A backend without these actions (before webapp step 4c) answers HTTP 400: said once, asked again after this.
export const KNOX_UNSUPPORTED_RETRY_MS = 5 * 60 * 1000;
const KNOX_MISSION_FILE = /^mission_(knox_[a-z0-9_]{1,96})\.json$/;
const KNOX_MISSION_INDEX_MAX = 64;

const ACK_FILE = /^ack_evt_[A-Za-z0-9_-]{1,96}\.json$/;
const ACK_PRUNE_INTERVAL_MS = 10 * 60 * 1000;

const isMissionState = (message: { type: string }): message is MissionStateMessage => missionStateKind(message.type) !== undefined;

// Desktop 0.3.0: the connection only sends the files of saves linked to its network (KnoxGameLink.routesTo); other
// files wait in the folder for their network. The CLI sends everything.
// Desktop 0.3.3: what happened when the game of a save stopped (see finishGame).
export interface GameEndResult { saveId: string; told: boolean; waiting: number }

// exchangeDirectory (game 42.23): the folder the game uses now, chosen by BridgeDirector; replaces the config's.
export interface KnoxSyncEngineOptions { route?: (saveId: string | undefined) => boolean; exchangeDirectory?: string }

// The mission as the backend sent it, plus this connection's network id and name.
export function withFileIdentity(mission: ConnectorMission, config: Pick<KnoxBridgeConfig, "networkId" | "connectionName">): ConnectorMission & MissionFileIdentity {
  const name = config.connectionName.trim().slice(0, 80);
  return { ...mission, networkId: config.networkId, ...(name ? { connectionName: name } : {}) };
}

// The found request file for the game (PROTOCOL.md): the request without its null fields, plus this connection's
// network id and name so the game checks it as it checks missions.
export function foundFile(request: KnoxFoundRequest, config: Pick<KnoxBridgeConfig, "networkId" | "connectionName">): Record<string, unknown> {
  const set = Object.fromEntries(Object.entries(request).filter(([, value]) => value !== null));
  const name = config.connectionName.trim().slice(0, 80);
  return { protocolVersion: KNOX_PROTOCOL_VERSION, ...set, networkId: config.networkId, ...(name ? { connectionName: name } : {}) };
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export class KnoxSyncEngine {
  private readonly paths;
  private timer?: NodeJS.Timeout;
  private polling = false;
  private running = true;
  private readonly retryState = new Map<string, { attempts: number; retryAt: number }>();
  private backendOnline: boolean | undefined;
  private lastTelemetryMessageId?: string;
  private telemetryRetry = { messageId: "", attempts: 0, retryAt: 0 };
  private nextMissionPollAt = 0;
  private nextAudioPollAt = 0;
  private audioRetryAttempts = 0;
  private missionRetryAttempts = 0;
  private missionBackendOnline: boolean | undefined;
  private lastKnoxMissionIndex?: string;
  private lastKnoxMessageIndex?: string;
  private nextMessagePollAt = 0;
  private messageRetryAttempts = 0;
  private nextAckPruneAt = 0;
  // World history (Bridge 0.2.11): the save the latest telemetry snapshot named, and the last file written.
  private currentSaveId?: string;
  private nextHistoryPollAt = 0;
  private historyRetryAttempts = 0;
  private lastHistoryJson?: string;
  private historyFastPolls = 0;
  // Living world (Bridge 0.3.4).
  private nextPeoplePollAt = 0;
  private peopleRetryAttempts = 0;
  private lastPeopleJson?: string;
  private nextFoundPollAt = 0;
  private foundRetryAttempts = 0;
  private lastKnoxFoundIndex?: string;
  private readonly unsupportedReported = new Set<string>();
  // The last answers per status file (newest last). 0.2.13 (Tim 10-10-2026, Mission Board sitting 1.8): two
  // players pressed within two seconds and the file held only the second answer, so the first press timed out.
  private readonly recentStatuses = new Map<string, MissionRequestStatusFile[]>();
  private currentPoll?: Promise<void>;
  private readonly heldReported = new Set<string>();

  constructor(
    private readonly config: KnoxBridgeConfig,
    private readonly logger: KnoxLogger,
    private readonly api: KnoxApiTransport = new KnoxApiClient(config),
    private readonly options: KnoxSyncEngineOptions = {},
  ) {
    this.paths = queuePaths(options.exchangeDirectory ?? config.exchangeDirectory);
  }

  async initialize(): Promise<void> {
    await ensureQueueDirectories(this.paths);
    this.logger.info(`Watching ${this.paths.gamePending}`);
  }

  async pollOnce(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    const poll = this.pollStages();
    this.currentPoll = poll;
    try {
      await poll;
    } finally {
      this.polling = false;
      this.currentPoll = undefined;
    }
  }

  private async pollStages(): Promise<void> {
    const files = await listStableJsonFiles(this.paths.gamePending, this.config.stableFileAgeMs);
    for (const filePath of files) {
      if (!this.running) return;
      await this.processFile(filePath);
    }
    if (!this.running) return;
    await this.processTelemetrySnapshot();
    if (!this.running) return;
    await this.pollMission();
    if (!this.running) return;
    await this.pollMessage();
    if (!this.running) return;
    await this.pollHistory();
    if (!this.running) return;
    await this.pollPeople();
    if (!this.running) return;
    await this.pollFound();
    if (!this.running) return;
    await this.pollAudio();
    if (!this.running) return;
    await this.refreshKnoxMissionIndex();
    if (!this.running) return;
    await this.refreshKnoxMessageIndex();
    if (!this.running) return;
    await this.refreshKnoxFoundIndex();
    if (!this.running) return;
    await this.pruneOldAcknowledgements();
  }

  start(): void {
    this.running = true;
    this.timer = setInterval(() => void this.pollOnce().catch((error) => this.logger.error(String(error))), this.config.pollIntervalMs);
    void this.pollOnce().catch((error) => this.logger.error(String(error)));
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
  }

  // Stops after the call in flight (polling stops between stages), so a switch to another network never cuts a
  // request off halfway.
  async stopAndWait(): Promise<void> {
    this.stop();
    await this.currentPoll?.catch(() => undefined);
  }

  // The game heartbeat of this save stopped (desktop 0.3.2): one call so the backend can close the play session and
  // write its recap sooner. Called after stopAndWait, so the last telemetry is out first. Never throws: without it the
  // backend closes the session after 20 idle minutes anyway. True when the backend was told.
  async reportGameEnded(saveId: string): Promise<boolean> {
    if (!this.api.reportGameEnded) return false;
    try {
      const answer = await this.api.reportGameEnded(saveId);
      this.logger.info(`Game ended for ${saveId}: told the backend${answer.sessionOpen ? " (its recap follows in 5 to 10 minutes)" : ""}`);
      return true;
    } catch (error) {
      this.logger.warn(`Game ended for ${saveId}, but the backend was not told: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  // Desktop 0.3.3: the game of this save stopped. After stopAndWait: one last pass over what the game left behind (its
  // outbox, also files younger than the stable age, and the latest snapshot), then the game_ended call, then a count
  // of what still waits (a failed send keeps its file for a retry the next time the game runs). The window says
  // "safe to close" only when nothing waits.
  async finishGame(saveId: string): Promise<GameEndResult> {
    try {
      // The game stopped writing 15 s ago, so every file is complete; no stable-age wait (file times can run ahead of the clock).
      const names = (await readdir(this.paths.gamePending)).filter((name) => name.endsWith(".json")).sort();
      for (const name of names) await this.processFile(path.join(this.paths.gamePending, name));
      await this.processTelemetrySnapshot();
    } catch (error) {
      this.logger.error(`Last pass after the game ended: ${error instanceof Error ? error.message : String(error)}`);
    }
    const told = await this.reportGameEnded(saveId);
    const waiting = await this.waitingCount();
    if (waiting > 0) this.logger.warn(`Game ended for ${saveId}: ${waiting} update(s) could not be sent yet; they stay queued for the next time the game runs`);
    return { saveId, told, waiting };
  }

  private async waitingCount(): Promise<number> {
    let files = 0;
    try { files = (await readdir(this.paths.gamePending)).filter((name) => name.endsWith(".json")).length; } catch { files = 0; }
    return files + (this.telemetryRetry.messageId ? 1 : 0);
  }

  // The save being played, from the game heartbeat (desktop 0.3.0). Same as a snapshot naming it.
  followSave(saveId: string | undefined): void {
    this.noteSave(saveId ? { saveId } : undefined);
  }

  private async readAndValidate(filePath: string): Promise<ConnectorTestMessage | MissionReceivedAcknowledgement | MissionCompletedMessage | MissionDeclinedMessage | MissionStateMessage | MissionRequestMessage | JournalRequestMessage | MessageReceivedAcknowledgement | FoundReceivedAcknowledgement | undefined> {
    try {
      const value = await readJsonFile(filePath);
      const type = (value as { type?: unknown } | null)?.type;
      if (type === "connector_test") return validateConnectorTest(value);
      if (type === "mission_received_ack") return validateMissionReceivedAcknowledgement(value);
      if (type === "message_received_ack") return validateMessageReceivedAcknowledgement(value);
      if (type === "found_received_ack") return validateFoundReceivedAcknowledgement(value);
      if (type === 'mission_completed') return validateMissionCompleted(value);
      if (type === 'mission_declined') return validateMissionDeclined(value);
      if (type === "mission_request") return validateMissionRequest(value);
      if (type === "journal_request") return validateJournalRequest(value);
      if (missionStateKind(type)) return validateMissionState(value);
      throw new Error("unsupported message type");
    } catch (error) {
      this.logger.error(`${path.basename(filePath)} failed validation: ${error instanceof Error ? error.message : String(error)}`);
      try {
        await moveQueueFile(filePath, this.paths.gameFailed);
      } catch (moveError) {
        this.logger.error(`Could not move ${path.basename(filePath)} to failed: ${String(moveError)}`);
      }
      return undefined;
    }
  }

  private async processFile(filePath: string): Promise<void> {
    const fileName = path.basename(filePath);
    const retry = this.retryState.get(fileName);
    if (retry && retry.retryAt > Date.now()) return;

    const message = await this.readAndValidate(filePath);
    if (!message) return;
    const fileSaveId = (message.payload as { saveId?: string }).saveId;
    if (this.options.route && !this.options.route(fileSaveId)) {
      if (!this.heldReported.has(fileName)) {
        this.heldReported.add(fileName);
        this.logger.info(`${fileName} waits: ${fileSaveId} is linked to another Knox network`);
      }
      return;
    }
    if (message.type === "mission_received_ack") {
      const missionFile = path.join(this.paths.bridgePending, `mission_${message.payload.missionId}.json`);
      if (await exists(missionFile)) await moveQueueFile(missionFile, this.paths.bridgeProcessed);
      await moveQueueFile(filePath, this.paths.gameProcessed);
      this.retryState.delete(fileName);
      this.logger.log("PZ->BRIDGE", `mission ${message.payload.missionId} acknowledged`);
      return;
    }

    if (message.type === "message_received_ack") {
      const messageFile = path.join(this.paths.bridgePending, `message_${message.payload.messageId}.json`);
      if (await exists(messageFile)) await moveQueueFile(messageFile, this.paths.bridgeProcessed);
      await moveQueueFile(filePath, this.paths.gameProcessed);
      this.retryState.delete(fileName);
      this.logger.log("PZ->BRIDGE", `radio message ${message.payload.messageId} acknowledged`);
      return;
    }

    // The game took the found request into the save; its answer reaches the backend in the snapshot (foundRequests).
    if (message.type === "found_received_ack") {
      const foundFile = path.join(this.paths.bridgePending, `found_${message.payload.requestId}.json`);
      if (await exists(foundFile)) await moveQueueFile(foundFile, this.paths.bridgeProcessed);
      await moveQueueFile(filePath, this.paths.gameProcessed);
      this.retryState.delete(fileName);
      await this.refreshKnoxFoundIndex();
      this.logger.log("PZ->BRIDGE", `found request ${message.payload.requestId} acknowledged`);
      return;
    }

    if (message.type === 'mission_completed') {
      try {
        await this.api.acknowledgeMissionCompleted(message.payload.missionId, message.payload.saveId);
        await moveQueueFile(filePath, this.paths.gameProcessed);
        this.retryState.delete(fileName);
        this.logger.log('BRIDGE->KNOX', `mission ${message.payload.missionId} completed`);
      } catch (error) {
        const attempts = (retry?.attempts ?? 0) + 1;
        const delay = Math.min(this.config.retryInitialMs * (2 ** Math.min(attempts - 1, 20)), this.config.retryMaxMs);
        this.retryState.set(fileName, { attempts, retryAt: Date.now() + delay });
        this.logger.error(`${message.messageId} retained for retry in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    if (message.type === 'mission_declined') {
      try {
        await this.api.acknowledgeMissionDeclined(message.payload.missionId, message.payload.saveId);
        await moveQueueFile(filePath, this.paths.gameProcessed);
        this.retryState.delete(fileName);
        this.logger.log('BRIDGE->KNOX', `mission ${message.payload.missionId} declined`);
      } catch (error) {
        const attempts = (retry?.attempts ?? 0) + 1;
        const delay = Math.min(this.config.retryInitialMs * (2 ** Math.min(attempts - 1, 20)), this.config.retryMaxMs);
        this.retryState.set(fileName, { attempts, retryAt: Date.now() + delay });
        this.logger.error(`${message.messageId} retained for retry in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    if (message.type === "mission_request") {
      const { requestId, requestedBy, saveId, networkId } = message.payload;
      if (networkId && networkId !== this.config.networkId) {
        // The save belongs to another network than this connection: refused at once, never sent (Tim's test 10-10, 2.1).
        const name = this.config.connectionName.trim() || this.config.networkId;
        await this.writeStatus(KNOX_REQUEST_STATUS_FILE, { protocolVersion: KNOX_PROTOCOL_VERSION, requestId, status: "refused", reason: "wrong_network",
          message: `This save belongs to another Knox network; the Bridge is on ${name}.`.slice(0, 200) });
        await moveQueueFile(filePath, this.paths.gameProcessed);
        this.retryState.delete(fileName);
        this.logger.log("BRIDGE->PZ", `mission request ${requestId} refused: the save is linked to ${networkId}, this connection is ${this.config.networkId}`);
        return;
      }
      try {
        if (!this.api.requestMission) throw new Error("this transport cannot request missions");
        const answer = await this.api.requestMission(requestId, requestedBy, saveId);
        const status: MissionRequestStatusFile = { protocolVersion: KNOX_PROTOCOL_VERSION, requestId, status: answer.status,
          ...(answer.reason ? { reason: answer.reason } : {}), ...(answer.message ? { message: answer.message } : {}) };
        await this.writeStatus(KNOX_REQUEST_STATUS_FILE, status);
        await moveQueueFile(filePath, this.paths.gameProcessed);
        this.retryState.delete(fileName);
        this.logger.log("BRIDGE->KNOX", `mission request ${requestId} by ${requestedBy}: ${answer.status}${answer.reason ? ` (${answer.reason})` : ""}`);
      } catch (error) {
        const attempts = (retry?.attempts ?? 0) + 1;
        const delay = Math.min(this.config.retryInitialMs * (2 ** Math.min(attempts - 1, 20)), this.config.retryMaxMs);
        this.retryState.set(fileName, { attempts, retryAt: Date.now() + delay });
        this.logger.error(`${message.messageId} retained for retry in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    if (message.type === "journal_request") {
      const { requestId, requestedBy, saveId } = message.payload;
      try {
        if (!this.api.requestJournal) throw new Error("this transport cannot request journal entries");
        const answer = await this.api.requestJournal(requestId, requestedBy, saveId);
        const status: MissionRequestStatusFile = { protocolVersion: KNOX_PROTOCOL_VERSION, requestId, status: answer.status,
          ...(answer.reason ? { reason: answer.reason } : {}), ...(answer.message ? { message: answer.message } : {}) };
        await this.writeStatus(KNOX_JOURNAL_STATUS_FILE, status);
        await moveQueueFile(filePath, this.paths.gameProcessed);
        this.retryState.delete(fileName);
        if (answer.status === "accepted") {
          this.historyFastPolls = KNOX_HISTORY_FAST_POLLS;
          this.nextHistoryPollAt = Math.min(this.nextHistoryPollAt, Date.now() + KNOX_HISTORY_FAST_POLL_MS);
        }
        this.logger.log("BRIDGE->KNOX", `journal request ${requestId} by ${requestedBy}: ${answer.status}${answer.reason ? ` (${answer.reason})` : ""}`);
      } catch (error) {
        const attempts = (retry?.attempts ?? 0) + 1;
        const delay = Math.min(this.config.retryInitialMs * (2 ** Math.min(attempts - 1, 20)), this.config.retryMaxMs);
        this.retryState.set(fileName, { attempts, retryAt: Date.now() + delay });
        this.logger.error(`${message.messageId} retained for retry in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    if (isMissionState(message)) {
      const stateKind = missionStateKind(message.type)!;
      const payload = message.payload;
      try {
        await this.api.reportMissionState(stateKind, payload.missionId, payload.saveId, payload.reason);
        await moveQueueFile(filePath, this.paths.gameProcessed);
        this.retryState.delete(fileName);
        this.logger.log("BRIDGE->KNOX", `mission ${payload.missionId} ${stateKind}`);
      } catch (error) {
        const attempts = (retry?.attempts ?? 0) + 1;
        const delay = Math.min(this.config.retryInitialMs * (2 ** Math.min(attempts - 1, 20)), this.config.retryMaxMs);
        this.retryState.set(fileName, { attempts, retryAt: Date.now() + delay });
        this.logger.error(`${message.messageId} retained for retry in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    const acknowledgementPath = path.join(this.paths.bridgePending, `ack_${message.messageId}.json`);
    this.logger.log("PZ->BRIDGE", `${message.type} ${message.messageId}`);

    if (await exists(acknowledgementPath)) {
      await moveQueueFile(filePath, this.paths.gameProcessed);
      this.retryState.delete(fileName);
      return;
    }

    try {
      const backendResponse = await this.api.sendConnectorTest(message.payload.message);
      if (this.backendOnline !== true) this.logger.log("HTTP", "Knox Relay ONLINE");
      this.backendOnline = true;

      const acknowledgement: ConnectorTestAcknowledgement = {
        protocolVersion: KNOX_PROTOCOL_VERSION,
        messageId: `ack_${message.messageId}`,
        replyTo: message.messageId,
        type: "connector_test_ack",
        createdAt: new Date().toISOString(),
        payload: { ok: true, message: backendResponse.message },
      };
      await atomicWriteJson(acknowledgementPath, acknowledgement);
      this.logger.log("BRIDGE->PZ", `${acknowledgement.type} ${message.messageId}`);
      await moveQueueFile(filePath, this.paths.gameProcessed);
      this.retryState.delete(fileName);
    } catch (error) {
      const attempts = (retry?.attempts ?? 0) + 1;
      const delay = Math.min(this.config.retryInitialMs * (2 ** Math.min(attempts - 1, 20)), this.config.retryMaxMs);
      this.retryState.set(fileName, { attempts, retryAt: Date.now() + delay });
      if (this.backendOnline !== false) this.logger.log("HTTP", "Knox Relay OFFLINE");
      this.backendOnline = false;
      this.logger.error(`${message.messageId} retained for retry in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async processTelemetrySnapshot(): Promise<void> {
    const telemetryPath = path.join(this.paths.gameTelemetry, "current.json");
    if (!(await exists(telemetryPath))) return;
    let message;
    try {
      const stable = await listStableJsonFiles(this.paths.gameTelemetry, this.config.stableFileAgeMs);
      if (!stable.includes(telemetryPath)) return;
      message = validateGameTelemetry(await readJsonFile(telemetryPath));
    } catch (error) {
      this.logger.error(`current.json telemetry validation failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (message.messageId === this.lastTelemetryMessageId) return;
    this.noteSave(message.payload.snapshot);
    if (this.telemetryRetry.messageId !== message.messageId) this.telemetryRetry = { messageId: message.messageId, attempts: 0, retryAt: 0 };
    if (this.telemetryRetry.retryAt > Date.now()) return;
    this.logger.log("PZ->BRIDGE", `${message.type} ${message.messageId} (${message.payload.players.length} players)`);
    try {
      await this.api.sendTelemetry(message);
      if (this.backendOnline !== true) this.logger.log("HTTP", "Knox Relay ONLINE");
      this.backendOnline = true;
      this.lastTelemetryMessageId = message.messageId;
      this.telemetryRetry = { messageId: "", attempts: 0, retryAt: 0 };
      this.logger.log("BRIDGE->KNOX", `telemetry accepted ${message.messageId}`);
    } catch (error) {
      const attempts = this.telemetryRetry.attempts + 1;
      const delay = Math.min(this.config.retryInitialMs * (2 ** Math.min(attempts - 1, 20)), this.config.retryMaxMs);
      this.telemetryRetry = { messageId: message.messageId, attempts, retryAt: Date.now() + delay };
      if (this.backendOnline !== false) this.logger.log("HTTP", "Knox Relay OFFLINE");
      this.backendOnline = false;
      this.logger.error(`${message.messageId} latest telemetry retained for retry in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // PZ Lua cannot list a folder, so the Connector learns which knox_ mission files are waiting
  // from this index. Rewritten only when the list changes (or the file went missing).
  private async refreshKnoxMissionIndex(): Promise<void> {
    const indexPath = path.join(this.paths.bridgePending, KNOX_MISSION_INDEX_FILE);
    const missionIds = (await readdir(this.paths.bridgePending))
      .map((name) => KNOX_MISSION_FILE.exec(name)?.[1])
      .filter((id): id is string => id !== undefined)
      .sort()
      .slice(0, KNOX_MISSION_INDEX_MAX);
    const key = missionIds.join(",");
    if (key === this.lastKnoxMissionIndex && await exists(indexPath)) return;
    await atomicWriteJson(indexPath, { protocolVersion: KNOX_PROTOCOL_VERSION, missionIds });
    this.lastKnoxMissionIndex = key;
  }

  // PZ Lua cannot delete files, so every connector test leaves an ack_ file in bridge-to-game/pending.
  // PZ reads its ack within seconds of the Bridge writing it; one older than a day is never read again.
  // Runs at start and then every ten minutes; a file that is gone or locked is simply left for next time.
  async pruneOldAcknowledgements(now = Date.now()): Promise<number> {
    if (now < this.nextAckPruneAt) return 0;
    this.nextAckPruneAt = now + ACK_PRUNE_INTERVAL_MS;
    let removed = 0;
    for (const name of await readdir(this.paths.bridgePending)) {
      if (!ACK_FILE.test(name)) continue;
      const filePath = path.join(this.paths.bridgePending, name);
      try {
        if (now - (await stat(filePath)).mtimeMs < this.config.acknowledgementMaxAgeMs) continue;
        await unlink(filePath);
        removed += 1;
      } catch {
        // Next round.
      }
    }
    if (removed > 0) this.logger.info(`Removed ${removed} old ack_ file${removed === 1 ? "" : "s"} from bridge-to-game/pending`);
    return removed;
  }

  private async pollMission(): Promise<void> {
    if (!this.config.missionSyncEndpoint || Date.now() < this.nextMissionPollAt) return;
    this.nextMissionPollAt = Date.now() + this.config.missionPollIntervalMs;
    try {
      const response = await this.api.pullMission();
      if (this.missionBackendOnline === false) this.logger.log("HTTP", "mission sync ONLINE");
      this.missionBackendOnline = true;
      this.missionRetryAttempts = 0;
      if (!response.mission) return;
      const mission = response.mission;
      this.logger.log("KNOX->BRIDGE", `mission ${mission.missionId} received`);
      const fileName = `mission_${mission.missionId}.json`;
      const pendingPath = path.join(this.paths.bridgePending, fileName);
      const processedPath = path.join(this.paths.bridgeProcessed, fileName);
      if (!(await exists(pendingPath)) && !(await exists(processedPath))) {
        // Save identity (MISSION_API 13.9): the Connector links a save to the network of its first mission.
        await atomicWriteJson(pendingPath, withFileIdentity(mission, this.config));
        this.logger.log("BRIDGE->PZ", `mission ${mission.missionId} queued`);
      }
      await this.api.acknowledgeMissionQueued(mission.missionId);
    } catch (error) {
      this.missionRetryAttempts += 1;
      const delay = Math.min(this.config.retryInitialMs * (2 ** Math.min(this.missionRetryAttempts - 1, 20)), this.config.retryMaxMs);
      this.nextMissionPollAt = Date.now() + delay;
      if (this.missionBackendOnline !== false) this.logger.log("HTTP", "mission sync OFFLINE");
      this.missionBackendOnline = false;
      this.logger.error(`mission sync retry in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Radio messages outside missions (Bridge 0.2.10): one per poll, written as message_<id>.json with this
  // connection's network id. A message already written (pending or processed) is only confirmed again.
  private async pollMessage(): Promise<void> {
    if (!this.config.missionSyncEndpoint || !this.api.pullMessage || !this.api.acknowledgeMessageQueued || Date.now() < this.nextMessagePollAt) return;
    this.nextMessagePollAt = Date.now() + this.config.missionPollIntervalMs;
    try {
      const response = await this.api.pullMessage();
      this.messageRetryAttempts = 0;
      if (!response.message) return;
      const message = response.message;
      const fileName = `message_${message.messageId}.json`;
      const pendingPath = path.join(this.paths.bridgePending, fileName);
      const processedPath = path.join(this.paths.bridgeProcessed, fileName);
      if (!(await exists(pendingPath)) && !(await exists(processedPath))) {
        await atomicWriteJson(pendingPath, { ...message, networkId: this.config.networkId });
        this.logger.log("BRIDGE->PZ", `radio message ${message.messageId} from ${message.sender} queued`);
      }
      await this.api.acknowledgeMessageQueued(message.messageId);
      await this.refreshKnoxMessageIndex();
    } catch (error) {
      this.messageRetryAttempts += 1;
      const delay = Math.min(this.config.retryInitialMs * (2 ** Math.min(this.messageRetryAttempts - 1, 20)), this.config.retryMaxMs);
      this.nextMessagePollAt = Date.now() + delay;
      this.logger.error(`message sync retry in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // A snapshot (about once a minute) names the save being played. A new save gets its history at once.
  private noteSave(snapshot: Record<string, unknown> | undefined): void {
    const saveId = snapshot?.saveId;
    if (typeof saveId !== "string" || !SAVE_ID_PATTERN.test(saveId) || saveId === this.currentSaveId) return;
    this.currentSaveId = saveId;
    this.nextHistoryPollAt = 0;
    this.historyRetryAttempts = 0;
    this.nextPeoplePollAt = 0;
    this.peopleRetryAttempts = 0;
  }

  // World history for the game's Journal window (Bridge 0.2.11): the latest journal entries and recaps of
  // the current save, written as knox_history.json. Rewritten only when it changed (or went missing).
  private async pollHistory(): Promise<void> {
    const saveId = this.currentSaveId;
    if (!saveId || !this.config.missionSyncEndpoint || !this.api.pullHistory || Date.now() < this.nextHistoryPollAt) return;
    const fast = this.historyFastPolls > 0;
    if (fast) this.historyFastPolls -= 1;
    this.nextHistoryPollAt = Date.now() + (fast ? KNOX_HISTORY_FAST_POLL_MS : KNOX_HISTORY_POLL_MS);
    try {
      const response = await this.api.pullHistory(saveId);
      this.historyRetryAttempts = 0;
      const file = { protocolVersion: KNOX_PROTOCOL_VERSION, saveId: response.saveId, journalEnabled: response.journalEnabled,
        journal: response.journal, recaps: response.recaps };
      const json = JSON.stringify(file);
      const filePath = path.join(this.paths.bridgePending, KNOX_HISTORY_FILE);
      if (json === this.lastHistoryJson && await exists(filePath)) return;
      await atomicWriteJson(filePath, file);
      this.lastHistoryJson = json;
      this.logger.log("BRIDGE->PZ", `history for ${saveId}: ${response.journal.length} journal entries, ${response.recaps.length} recaps`);
    } catch (error) {
      this.historyRetryAttempts += 1;
      const delay = Math.min(this.config.retryInitialMs * (2 ** Math.min(this.historyRetryAttempts - 1, 20)), this.config.retryMaxMs);
      this.nextHistoryPollAt = Date.now() + delay;
      this.logger.error(`history sync retry in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // A backend that does not know an action yet answers HTTP 400. Said once per action; true when that was the case.
  private unsupported(error: unknown, what: string): boolean {
    if (!(error instanceof Error) || !error.message.includes("HTTP 400")) return false;
    if (!this.unsupportedReported.has(what)) {
      this.unsupportedReported.add(what);
      this.logger.info(`The Knox backend does not offer ${what} yet; asking again every ${KNOX_UNSUPPORTED_RETRY_MS / 60000} minutes`);
    }
    return true;
  }

  // Living world people (Bridge 0.3.4): lines per resident and voice for the current save, written as knox_people.json.
  // Rewritten only when it changed (or went missing); version 0 means nothing for this save yet, so no file.
  private async pollPeople(): Promise<void> {
    const saveId = this.currentSaveId;
    if (!saveId || !this.config.missionSyncEndpoint || !this.api.pullPeople || Date.now() < this.nextPeoplePollAt) return;
    this.nextPeoplePollAt = Date.now() + KNOX_PEOPLE_POLL_MS;
    try {
      const response = await this.api.pullPeople(saveId);
      this.peopleRetryAttempts = 0;
      if (response.version < 1) return;
      const file = { protocolVersion: KNOX_PROTOCOL_VERSION, saveId: response.saveId, version: response.version,
        people: response.people, voices: response.voices };
      const json = JSON.stringify(file);
      const filePath = path.join(this.paths.bridgePending, KNOX_PEOPLE_FILE);
      if (json === this.lastPeopleJson && await exists(filePath)) return;
      await atomicWriteJson(filePath, file);
      this.lastPeopleJson = json;
      this.logger.log("BRIDGE->PZ", `people for ${saveId} (version ${response.version}): ${response.people.length} people, ${response.voices.length} voices`);
    } catch (error) {
      if (this.unsupported(error, "living world people")) {
        this.nextPeoplePollAt = Date.now() + KNOX_UNSUPPORTED_RETRY_MS;
        return;
      }
      this.peopleRetryAttempts += 1;
      const delay = Math.min(this.config.retryInitialMs * (2 ** Math.min(this.peopleRetryAttempts - 1, 20)), this.config.retryMaxMs);
      this.nextPeoplePollAt = Date.now() + delay;
      this.logger.error(`people sync retry in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Found requests (Bridge 0.3.4): one per poll, written as found_<requestId>.json with this connection's network id
  // and name (the game checks them as for missions). Unset optional fields are left out. A request already written
  // (pending or processed) is only confirmed again.
  private async pollFound(): Promise<void> {
    if (!this.config.missionSyncEndpoint || !this.api.pullFound || !this.api.acknowledgeFoundQueued || Date.now() < this.nextFoundPollAt) return;
    this.nextFoundPollAt = Date.now() + this.config.missionPollIntervalMs * KNOX_FOUND_POLL_FACTOR;
    try {
      const response = await this.api.pullFound();
      this.foundRetryAttempts = 0;
      if (!response.request) return;
      const request = response.request;
      const fileName = `found_${request.requestId}.json`;
      const pendingPath = path.join(this.paths.bridgePending, fileName);
      const processedPath = path.join(this.paths.bridgeProcessed, fileName);
      if (!(await exists(pendingPath)) && !(await exists(processedPath))) {
        await atomicWriteJson(pendingPath, foundFile(request, this.config));
        this.logger.log("BRIDGE->PZ", `found request ${request.requestId} (${request.founding}, ${request.building}) queued`);
      }
      await this.api.acknowledgeFoundQueued(request.requestId);
      await this.refreshKnoxFoundIndex();
    } catch (error) {
      if (this.unsupported(error, "found requests")) {
        this.nextFoundPollAt = Date.now() + KNOX_UNSUPPORTED_RETRY_MS;
        return;
      }
      this.foundRetryAttempts += 1;
      const delay = Math.min(this.config.retryInitialMs * (2 ** Math.min(this.foundRetryAttempts - 1, 20)), this.config.retryMaxMs);
      this.nextFoundPollAt = Date.now() + delay;
      this.logger.error(`found sync retry in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // PZ Lua cannot list a folder: the game reads the waiting found request ids from this index.
  private async refreshKnoxFoundIndex(): Promise<void> {
    const indexPath = path.join(this.paths.bridgePending, KNOX_FOUND_INDEX_FILE);
    const requestIds = (await readdir(this.paths.bridgePending))
      .map((name) => KNOX_FOUND_FILE.exec(name)?.[1])
      .filter((id): id is string => id !== undefined)
      .sort()
      .slice(0, KNOX_MISSION_INDEX_MAX);
    const key = requestIds.join(",");
    if (key === this.lastKnoxFoundIndex && await exists(indexPath)) return;
    await atomicWriteJson(indexPath, { protocolVersion: KNOX_PROTOCOL_VERSION, requestIds });
    this.lastKnoxFoundIndex = key;
  }

  // PZ Lua cannot list a folder: the Connector reads the waiting message ids from this index.
  private async refreshKnoxMessageIndex(): Promise<void> {
    const indexPath = path.join(this.paths.bridgePending, KNOX_MESSAGE_INDEX_FILE);
    const messageIds = (await readdir(this.paths.bridgePending))
      .map((name) => KNOX_MESSAGE_FILE.exec(name)?.[1])
      .filter((id): id is string => id !== undefined)
      .sort()
      .slice(0, KNOX_MISSION_INDEX_MAX);
    const key = messageIds.join(",");
    if (key === this.lastKnoxMessageIndex && await exists(indexPath)) return;
    await atomicWriteJson(indexPath, { protocolVersion: KNOX_PROTOCOL_VERSION, messageIds });
    this.lastKnoxMessageIndex = key;
  }

  private async pollAudio(): Promise<void> {
    if (!this.config.audioSyncEndpoint || Date.now() < this.nextAudioPollAt) return;
    this.nextAudioPollAt = Date.now() + this.config.missionPollIntervalMs;
    try {
      const response = await this.api.pullAudio();
      this.audioRetryAttempts = 0;
      if (!response.audio) return;
      const audio = response.audio;
      const fileName = `audio_${audio.audioId}.json`;
      const pendingPath = path.join(this.paths.bridgePending, fileName);
      const processedPath = path.join(this.paths.bridgeProcessed, fileName);
      if (!(await exists(pendingPath)) && !(await exists(processedPath))) {
        await atomicWriteJson(pendingPath, {
          protocolVersion: KNOX_PROTOCOL_VERSION,
          ...audio,
        });
      }
      await atomicWriteJson(path.join(this.paths.bridgePending, KNOX_AUDIO_INDEX_FILE), {
        protocolVersion: KNOX_PROTOCOL_VERSION,
        audioIds: [audio.audioId],
      });
      await this.api.acknowledgeAudioQueued(audio.audioId);
      this.logger.log("KNOX->BRIDGE", `audio ${audio.audioId} queued for the Connector`);
    } catch (error) {
      this.audioRetryAttempts += 1;
      const delay = Math.min(this.config.retryInitialMs * (2 ** Math.min(this.audioRetryAttempts - 1, 20)), this.config.retryMaxMs);
      this.nextAudioPollAt = Date.now() + delay;
      this.logger.error(`audio sync retry in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // The latest answer at the top (older Mission Boards read only that) plus the last KNOX_STATUS_RECENT answers in
  // "recent", so each press can find its own.
  private async writeStatus(fileName: string, status: MissionRequestStatusFile): Promise<void> {
    const recent = [...(this.recentStatuses.get(fileName) ?? []).filter((entry) => entry.requestId !== status.requestId), status].slice(-KNOX_STATUS_RECENT);
    this.recentStatuses.set(fileName, recent);
    await atomicWriteJson(path.join(this.paths.bridgePending, fileName), { ...status, recent });
  }
}
