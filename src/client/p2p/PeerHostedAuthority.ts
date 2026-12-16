import {
  GameConfigPatchSchema,
  GameConfigSchema,
} from "@openfront/engine-api/Schemas";
import { GameMode, HumansVsNations } from "@openfront/engine-api/game/GameTypes";
import { applyGameConfigPatch } from "@openfront/shared/ConfigPatch";
import {
  resolveTeamIndices,
  teamCountForConfig,
} from "@openfront/shared/LobbyTeams";
import type {
  ClientID,
  GameConfig,
  GameConfigPatch,
  GameID,
  GameStartInfo,
  Intent,
  StampedIntent,
  Turn,
} from "@openfront/engine-api/Schemas";
import {
  Difficulty,
  GameMapSize,
  GameMapType,
  GameType,
} from "@openfront/engine-api/game/GameTypes";
import {
  parseClientAnonymize,
  WireGameStartInfoSchema,
} from "@openfront/shared/WireSchemas";
import type {
  ClientAnonymize,
  GameInfo,
  ServerMessage,
  WireGameStartInfo,
} from "@openfront/shared/WireSchemas";
import {
  PeerHostedClientMessageSchema,
  type PeerHostedServerMessage,
} from "@openfront/shared/PeerHostedProtocol";
import { generateID } from "@openfront/shared/SharedUtil";
import { anonWordName } from "@openfront/shared/AnonNames";
import { simpleHash } from "@openfront/engine-lib/Util";
import { sanitizeConfigForWire } from "@openfront/shared/SanitizeConfig";
import { PeerHostedConnection } from "./PeerHostedConnection";

interface PeerMessageRate {
  windowStartedAt: number;
  count: number;
}

const PEER_MESSAGE_WINDOW_MS = 10_000;
const MAX_PEER_MESSAGES_PER_WINDOW = 120;
const MAX_QUEUED_INTENTS = 2_000;

export interface PeerHostedPlayer {
  clientID: ClientID;
  peerId: string | null;
  username: string;
  clanTag: string | null;
  anonymize?: ClientAnonymize;
  isLobbyCreator?: boolean;
  spectator?: boolean;
  teamIndex?: number;
}

export interface PeerHostedAuthorityOptions {
  connection: PeerHostedConnection;
  gameID: GameID;
  gameConfig?: GameConfig;
  hostName: string;
  hostClanTag: string | null;
  hostAnonymize?: ClientAnonymize;
  hostClientID?: ClientID;
  lobbyCreatedAt?: number;
  turnIntervalMs?: number;
  onLocalMessage: (message: ServerMessage) => void;
}

/**
 * Host-browser authority for a private friends match.
 *
 * It assigns client IDs, emits lobby snapshots, stamps guest intents, and
 * publishes one ordered turn stream to the host and every connected guest.
 * Each browser still executes those turns in its own existing engine worker.
 *
 * This class is intentionally private-match-only. It is not a trusted
 * authority for ranked play: the host controls the browser running it.
 */
export function defaultPeerHostedGameConfig(): GameConfig {
  return GameConfigSchema.parse({
    donateGold: false,
    donateTroops: false,
    gameMap: GameMapType.World,
    gameType: GameType.Private,
    gameMapSize: GameMapSize.Normal,
    difficulty: Difficulty.Easy,
    gameMode: GameMode.FFA,
    nations: "default",
    infiniteGold: false,
    infiniteTroops: false,
    instantBuild: false,
    randomSpawn: false,
    bots: 400,
    disabledUnits: [],
  });
}

export class PeerHostedAuthority {
  readonly hostClientID: ClientID;
  private gameConfig: GameConfig;
  private readonly players = new Map<ClientID, PeerHostedPlayer>();
  private readonly peerToClient = new Map<string, ClientID>();
  private readonly peerMessageRates = new Map<string, PeerMessageRate>();
  private readonly intents: StampedIntent[] = [];
  private readonly turns: Turn[] = [];
  private readonly startedAt: number;
  private started = false;
  private paused = false;
  private turnTimer: ReturnType<typeof setInterval> | null = null;
  private prestartTimer: ReturnType<typeof setTimeout> | null = null;
  // Set during the final two-second preload window; prevents any new seats.
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private startsAt: number | undefined;
  private unsubscribeData: (() => void) | null = null;
  private unsubscribePeerLeft: (() => void) | null = null;

  constructor(private readonly options: PeerHostedAuthorityOptions) {
    this.hostClientID = options.hostClientID ?? generateID();
    this.gameConfig = GameConfigSchema.parse(
      options.gameConfig ?? defaultPeerHostedGameConfig(),
    );
    this.startedAt = options.lobbyCreatedAt ?? Date.now();

    this.players.set(this.hostClientID, {
      clientID: this.hostClientID,
      peerId: null,
      username: options.hostName,
      clanTag: options.hostClanTag,
      anonymize: options.hostAnonymize,
      isLobbyCreator: true,
    });

    this.unsubscribeData = options.connection.subscribeData(
      (peerId, payload) => this.onPeerData(peerId, payload),
    );
    this.unsubscribePeerLeft = options.connection.subscribePeerLeft(
      (peerId) => this.onPeerLeft(peerId),
    );
    this.publishLobby();
  }

  getPlayers(): PeerHostedPlayer[] {
    return [...this.players.values()];
  }

  getGameConfig(): GameConfig {
    return this.gameConfig;
  }

  private isStartLocked(): boolean {
    return (
      this.started ||
      this.startTimer !== null ||
      (this.startsAt !== undefined && Date.now() >= this.startsAt)
    );
  }

  updateGameConfig(patch: GameConfigPatch): void {
    if (this.isStartLocked()) {
      throw new Error("Game settings cannot change after the match starts.");
    }
    const parsed = GameConfigPatchSchema.safeParse(patch);
    if (!parsed.success) {
      throw new Error("The game settings update was invalid.");
    }
    const nextConfig = { ...this.gameConfig };
    applyGameConfigPatch(nextConfig, parsed.data);
    this.gameConfig = GameConfigSchema.parse(nextConfig);
    this.publishLobby();
  }

  /**
   * Mirrors the existing private-lobby Start/Cancel control. The selected
   * startDelay is counted down first; the engine's usual two-second prestart
   * window is then sent to every browser so map loading can finish.
   */
  toggleGameStartTimer(): void {
    if (this.isStartLocked()) return;

    if (this.startsAt !== undefined) {
      if (this.prestartTimer !== null) {
        clearTimeout(this.prestartTimer);
        this.prestartTimer = null;
      }
      this.startsAt = undefined;
      this.publishLobby();
      return;
    }

    const delayMs = Math.max(0, this.gameConfig.startDelay ?? 0) * 1000;
    this.startsAt = Date.now() + delayMs;
    this.publishLobby();

    const waitBeforePrestart = Math.max(0, delayMs - 2_000);
    this.prestartTimer = setTimeout(() => {
      this.prestartTimer = null;
      this.beginPrestart();
    }, waitBeforePrestart);
  }

  private resolveStartTeams(): void {
    const seated = [...this.players.values()].filter(
      (player) => !player.spectator,
    );
    const resolved = resolveTeamIndices(
      seated,
      this.gameConfig,
      () => undefined,
    );
    if (!resolved) return;
    for (const player of seated) {
      const teamIndex = resolved.get(player.clientID);
      if (teamIndex !== undefined) player.teamIndex = teamIndex;
    }
  }

  private beginPrestart(): void {
    if (this.started || this.startsAt === undefined) return;

    // Resolve the remaining team assignments once, on the host, before
    // sending prestart. The resulting client IDs/teams are shared by all
    // peers and remain stable for the simulation.
    this.resolveStartTeams();
    // The countdown has ended: clear it from the shared lobby snapshot before
    // the normal prestart event makes the main shell close the lobby modal.
    this.startsAt = undefined;
    this.publishLobby();

    const prestart: ServerMessage = {
      type: "prestart",
      gameMap: this.gameConfig.gameMap,
      gameMapSize: this.gameConfig.gameMapSize,
    };
    this.options.onLocalMessage(prestart);
    this.broadcastServerMessage(prestart);

    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      if (this.started) return;
      this.started = true;
      this.startsAt = undefined;
      this.sendServerMessageToAll((clientID) => ({
        type: "start",
        gameStartInfo: this.getWireGameStartInfo(clientID),
        turns: [],
        lobbyCreatedAt: this.startedAt,
        myClientID: clientID,
      }));
      this.turnTimer = setInterval(
        () => this.endTurn(),
        this.options.turnIntervalMs ?? 100,
      );
    }, 2_000);
  }

  receiveLocalIntent(intent: Intent): void {
    if (!this.started) {
      if (this.isStartLocked()) return;
      if (intent.type === "update_game_config") {
        this.updateGameConfig(intent.config);
      } else if (intent.type === "set_lobby_team") {
        this.setLobbyTeam(intent.targetClientID, intent.teamIndex);
      } else if (intent.type === "toggle_game_start_timer") {
        this.toggleGameStartTimer();
      }
      return;
    }
    // Lobby-control intents are never sent into the deterministic game turn
    // stream. Only actual simulation intents are accepted once play begins.
    if (
      intent.type === "update_game_config" ||
      intent.type === "set_lobby_team" ||
      intent.type === "set_lobby_map" ||
      intent.type === "set_lobby_scenario" ||
      intent.type === "toggle_game_start_timer" ||
      intent.type === "kick_player"
    ) {
      return;
    }
    this.acceptIntent(this.hostClientID, intent);
  }

  receiveLocalMessage(message: { type: "intent"; intent: Intent }): void {
    this.receiveLocalIntent(message.intent);
  }

  setLocalSpectating(spectator: boolean): void {
    if (this.isStartLocked()) return;
    const host = this.players.get(this.hostClientID);
    if (!host) return;
    host.spectator = spectator;
    this.publishLobby();
  }

  dispose(): void {
    if (this.turnTimer !== null) {
      clearInterval(this.turnTimer);
      this.turnTimer = null;
    }
    if (this.startTimer !== null) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    if (this.prestartTimer !== null) {
      clearTimeout(this.prestartTimer);
      this.prestartTimer = null;
    }
    this.unsubscribeData?.();
    this.unsubscribeData = null;
    this.peerMessageRates.clear();
    this.unsubscribePeerLeft?.();
    this.unsubscribePeerLeft = null;
  }

  private onPeerData(peerId: string, payload: unknown): void {
    const now = Date.now();
    const rate = this.peerMessageRates.get(peerId) ?? {
      windowStartedAt: now,
      count: 0,
    };
    if (now - rate.windowStartedAt >= PEER_MESSAGE_WINDOW_MS) {
      rate.windowStartedAt = now;
      rate.count = 0;
    }
    rate.count++;
    this.peerMessageRates.set(peerId, rate);
    if (rate.count > MAX_PEER_MESSAGES_PER_WINDOW) return;

    const parsed = PeerHostedClientMessageSchema.safeParse(payload);
    if (!parsed.success) {
      return;
    }
    const message = parsed.data;

    if (message.type === "hello") {
      if (this.peerToClient.has(peerId)) return;
      if (this.isStartLocked()) {
        this.sendPeerMessage(peerId, {
          type: "server_message",
          version: 1,
          message: {
            type: "error",
            error: "game-started",
            message: "This lobby has already started.",
          },
        });
        return;
      }
      const clientID = generateID();
      const playerCap = this.gameConfig.maxPlayers;
      const activePlayers = [...this.players.values()].filter(
        (player) => !player.spectator,
      ).length;
      if (
        message.spectator !== true &&
        playerCap !== undefined &&
        activePlayers >= playerCap
      ) {
        this.sendPeerMessage(peerId, {
          type: "server_message",
          version: 1,
          message: {
            type: "error",
            error: "full-lobby",
            message: "This lobby has reached its player limit.",
          },
        });
        return;
      }
      this.peerToClient.set(peerId, clientID);
      this.players.set(clientID, {
        clientID,
        peerId,
        username: message.username,
        clanTag: message.clanTag,
        anonymize: message.anonymize,
        spectator: message.spectator === true,
      });
      this.publishLobby();
      return;
    }

    const clientID = this.peerToClient.get(peerId);
    if (clientID === undefined) return;

    if (message.type === "intent") {
      if (this.intents.length >= MAX_QUEUED_INTENTS) return;
      const hostOnly = [
        "update_game_config",
        "set_lobby_team",
        "set_lobby_map",
        "set_lobby_scenario",
        "toggle_game_start_timer",
        "kick_player",
      ].includes(message.intent.type);
      if (
        this.started &&
        !hostOnly &&
        !this.players.get(clientID)?.spectator
      ) {
        this.acceptIntent(clientID, message.intent);
      }
      return;
    }

    if (message.type === "spectate") {
      const player = this.players.get(clientID);
      if (player && !this.isStartLocked()) {
        player.spectator = message.spectator;
        this.publishLobby();
      }
      return;
    }

    if (message.type === "rejoin" && this.started) {
      const turns = this.turns.slice(message.lastTurn);
      const gameStartInfo = this.getWireGameStartInfo(clientID);
      this.sendPeerMessage(peerId, {
        type: "server_message",
        version: 1,
        message: {
          type: "start",
          gameStartInfo,
          turns,
          lobbyCreatedAt: this.startedAt,
          myClientID: clientID,
        },
      });
    }
  }

  private setLobbyTeam(targetClientID: ClientID, teamIndex: number): void {
    if (
      this.isStartLocked() ||
      this.gameConfig.gameMode !== GameMode.Team ||
      this.gameConfig.playerTeams === undefined ||
      this.gameConfig.playerTeams === HumansVsNations
    ) {
      return;
    }
    const player = this.players.get(targetClientID);
    if (!player || player.spectator) return;
    const seated = [...this.players.values()].filter(
      (entry) => !entry.spectator,
    ).length;
    const numberOfTeams = teamCountForConfig(this.gameConfig, seated);
    if (teamIndex < 0 || teamIndex >= numberOfTeams) return;
    player.teamIndex = teamIndex;
    this.publishLobby();
  }

  private onPeerLeft(peerId: string): void {
    const clientID = this.peerToClient.get(peerId);
    if (clientID === undefined) return;
    this.peerToClient.delete(peerId);
    this.peerMessageRates.delete(peerId);

    if (this.started || this.startTimer !== null) {
      // The simulation already contains this player. Keep their start-info
      // identity stable, but stop trying to send them turns.
      const player = this.players.get(clientID);
      if (player) player.peerId = null;
      return;
    }

    this.players.delete(clientID);
    this.publishLobby();
  }

  private acceptIntent(clientID: ClientID, intent: Intent): void {
    if (intent.type === "toggle_pause") {
      if (intent.paused) {
        this.intents.push({ ...intent, clientID });
        this.endTurn();
        this.paused = true;
      } else {
        this.paused = false;
        this.intents.push({ ...intent, clientID });
        this.endTurn();
      }
      return;
    }
    if (this.paused) return;
    this.intents.push({ ...intent, clientID });
  }

  private endTurn(): void {
    if (!this.started || this.paused) return;
    const turn: Turn = {
      turnNumber: this.turns.length,
      intents: this.intents.splice(0),
    };
    this.turns.push(turn);
    this.options.onLocalMessage({ type: "turn", turn });
    this.broadcastServerMessage({ type: "turn", turn });
  }

  private canSeeRealBeyondTeam(
    viewer: PeerHostedPlayer,
    target: PeerHostedPlayer,
  ): boolean {
    return (
      !this.gameConfig.anonymizeNames ||
      viewer.clientID === target.clientID ||
      this.gameConfig.nameReveals?.includes(viewer.clientID) === true
    );
  }

  private canSeeRealName(
    viewer: PeerHostedPlayer,
    target: PeerHostedPlayer,
  ): boolean {
    if (this.canSeeRealBeyondTeam(viewer, target)) return true;
    // Teammates need to recognise one another. Only reveal when the host has
    // explicitly assigned both seats to the same team; do not infer teams from
    // clan tags, which would leak team choices before Play.
    return (
      viewer.teamIndex !== undefined &&
      target.teamIndex !== undefined &&
      viewer.teamIndex === target.teamIndex
    );
  }

  private hasPersonalClanTagPrivacy(target: PeerHostedPlayer): boolean {
    const personalPrivacy = parseClientAnonymize(target.anonymize);
    return (
      personalPrivacy.anonymized &&
      (this.gameConfig.gameMode === GameMode.FFA ||
        personalPrivacy.hideClanTagInTeams)
    );
  }

  // Lobby info follows NameVisibility.lobbyClients(): a full identity reveal
  // may include a clan tag before teams are resolved. Teammate-only visibility
  // never includes clan tags.
  private displayLobbyClanTagFor(
    viewer: PeerHostedPlayer,
    target: PeerHostedPlayer,
  ): string | null {
    if (
      this.gameConfig.disableClanTags ||
      this.hasPersonalClanTagPrivacy(target) ||
      !this.canSeeRealName(viewer, target)
    ) {
      return null;
    }
    const teammateOnly =
      this.gameConfig.anonymizeNames === true &&
      !this.canSeeRealBeyondTeam(viewer, target);
    return teammateOnly ? null : target.clanTag;
  }

  // Start info follows NameVisibility.startInfoFor(): under global name
  // anonymisation, clan tags appear only for full identity reveals when the
  // game mode has a stable team identity. The engine's replay helper would
  // blank every clan tag again, so validate the per-viewer payload directly.
  private displayStartClanTagFor(
    viewer: PeerHostedPlayer,
    target: PeerHostedPlayer,
  ): string | null {
    if (
      this.gameConfig.disableClanTags ||
      this.hasPersonalClanTagPrivacy(target)
    ) {
      return null;
    }
    if (!this.gameConfig.anonymizeNames) return target.clanTag;
    const canRevealClanTag =
      this.gameConfig.gameMode === GameMode.FFA ||
      this.gameConfig.playerTeams === HumansVsNations ||
      target.teamIndex !== undefined;
    return this.canSeeRealBeyondTeam(viewer, target) && canRevealClanTag
      ? target.clanTag
      : null;
  }

  private displayNameFor(
    viewer: PeerHostedPlayer,
    target: PeerHostedPlayer,
  ): string {
    if (this.canSeeRealName(viewer, target)) return target.username;
    const slot = [...this.players.keys()].indexOf(target.clientID);
    return anonWordName(slot, simpleHash(viewer.clientID));
  }

  private displayClanTagFor(
    viewer: PeerHostedPlayer,
    target: PeerHostedPlayer,
  ): string | null {
    return this.canSeeClanTag(viewer, target) ? target.clanTag : null;
  }

  private lobbyInfoFor(viewer: PeerHostedPlayer): GameInfo {
    return {
      gameID: this.options.gameID,
      clients: [...this.players.values()].map((target) => ({
        clientID: target.clientID,
        username: this.displayNameFor(viewer, target),
        clanTag: this.displayLobbyClanTagFor(viewer, target),
        ...(target.teamIndex !== undefined
          ? { teamIndex: target.teamIndex }
          : {}),
        ...(target.spectator ? { spectator: true } : {}),
      })),
      lobbyCreatorClientID: this.hostClientID,
      serverTime: Date.now(),
      startsAt: this.startsAt,
      gameConfig: sanitizeConfigForWire(this.gameConfig),
    };
  }

  private publishLobby(): void {
    const host = this.players.get(this.hostClientID);
    if (host) {
      this.options.onLocalMessage({
        type: "lobby_info",
        lobby: this.lobbyInfoFor(host),
        myClientID: this.hostClientID,
      });
    }

    for (const player of this.players.values()) {
      if (player.peerId === null) continue;
      this.sendPeerMessage(player.peerId, {
        type: "lobby",
        version: 1,
        lobby: this.lobbyInfoFor(player),
        myClientID: player.clientID,
      });
    }
  }

  private sendPeerMessage(
    peerId: string,
    message: PeerHostedServerMessage,
  ): void {
    this.options.connection.sendToPeer(peerId, message);
  }

  private broadcastServerMessage(
    message: ServerMessage,
  ): void {
    for (const player of this.players.values()) {
      if (player.peerId === null) continue;
      this.sendPeerMessage(player.peerId, {
        type: "server_message",
        version: 1,
        message,
      });
    }
  }

  private sendServerMessageToAll(
    createMessage: (clientID: ClientID) => ServerMessage,
  ): void {
    const localMessage = createMessage(this.hostClientID);
    this.options.onLocalMessage(localMessage);
    for (const player of this.players.values()) {
      if (player.peerId === null) continue;
      this.sendPeerMessage(player.peerId, {
        type: "server_message",
        version: 1,
        message: createMessage(player.clientID),
      });
    }
  }

  private getWireGameStartInfo(viewerClientID: ClientID): WireGameStartInfo {
    const viewer = this.players.get(viewerClientID);
    if (!viewer) {
      throw new Error("The requesting player is no longer in this lobby.");
    }
    const info: GameStartInfo = {
      gameID: this.options.gameID,
      lobbyCreatedAt: this.startedAt,
      config: sanitizeConfigForWire(this.gameConfig),
      players: [...this.players.values()]
        .filter((player) => !player.spectator)
        .map((player) => ({
          clientID: player.clientID,
          username: this.displayNameFor(viewer, player),
          clanTag: this.displayStartClanTagFor(viewer, player),
          ...(player.teamIndex !== undefined
            ? { teamIndex: player.teamIndex }
            : {}),
          ...(player.isLobbyCreator ? { isLobbyCreator: true } : {}),
        })),
    };
    return WireGameStartInfoSchema.parse(info);
  }
}
