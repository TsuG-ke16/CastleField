import type { ActionResult, GameEvent, GameState } from './types';
import { loadIdentity } from './rankedClient';
import { ringSeq } from './resumeRules';

/** サーバーが state と一緒に送る、手札の各カードを今出せるか（rust/server の playable_for） */
export interface PlayableEntry {
  cardId: string;
  ok: boolean;
  reason?: string;
  needsTarget?: boolean;
  targets: Array<Record<string, string>>;
}

export type UpgradeAvailability = Record<string, { ok: boolean; reason?: string }>;

export interface JoinRoomResponse {
  ok: boolean;
  playable?: PlayableEntry[];
  upgrades?: UpgradeAvailability;
  token?: string;
  playerId?: string;
  started?: boolean;
  state?: GameState;
  reason?: string;
}

export interface StreamPacket {
  seq?: number;
  playable?: PlayableEntry[];
  upgrades?: UpgradeAvailability;
  kind: 'state' | 'event';
  event?: GameEvent;
  state?: GameState;
}

function normalizeBaseUrl(raw?: string): string {
  const trimmed = (raw || '').trim().replace(/\/+$/, '');
  return trimmed;
}

export async function checkServerHealth(serverUrl?: string): Promise<boolean> {
  const base = normalizeBaseUrl(serverUrl);
  try {
    const res = await fetch(`${base}/healthz`);
    if (!res.ok) return false;
    const json = (await res.json()) as { ok?: boolean };
    return Boolean(json.ok);
  } catch {
    return false;
  }
}

export async function joinOnlineRoom(
  passphrase: string,
  options: { name?: string; cpu?: boolean; serverUrl?: string } = {}
): Promise<JoinRoomResponse> {
  const base = normalizeBaseUrl(options.serverUrl);
  // サーバーにゲストの記録があれば添える（フレンドに「対戦中」と見せるため）。なければ黙って作らない
  const id = loadIdentity(options.serverUrl);
  const res = await fetch(`${base}/api/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      passphrase,
      name: options.name || 'プレイヤー',
      cpu: Boolean(options.cpu),
      ...(id ? { userId: id.userId, secret: id.secret } : {}),
    }),
  });
  return (await res.json()) as JoinRoomResponse;
}

export interface SendActionResponse {
  result: ActionResult;
  state?: GameState;
  seq?: number;
  playable?: PlayableEntry[];
  upgrades?: UpgradeAvailability;
  /** 部屋・席の確かめで断られたとき（403 など）は、result ではなく最上位に入る */
  ok?: boolean;
  reason?: string;
  httpStatus?: number;
}

export async function sendOnlineAction(
  token: string,
  method: string,
  args: unknown[] = [],
  serverUrl?: string
): Promise<SendActionResponse> {
  const base = normalizeBaseUrl(serverUrl);
  const res = await fetch(`${base}/api/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, method, args }),
  });
  const json = (await res.json()) as SendActionResponse;
  // 403（知らない鍵）などと、通信の失敗を見分けられるように HTTP の状態も添える
  return { ...json, httpStatus: res.status };
}

export class OnlineRoomSocket {
  private ws: WebSocket | null = null;
  private closedByCaller = false;
  private lastSeq: number;
  /** 一度でもつながったか（読み直し直後の最初の接続は「つなぎ直し中」ではなく「接続中」と見せる） */
  private openedOnce = false;
  private retryDelayMs = 500;
  private retryTimer: number | null = null;

  constructor(
    private token: string,
    private onPacket: (packet: StreamPacket) => void,
    private onStatus?: (status: 'connecting' | 'open' | 'reconnecting' | 'closed') => void,
    private serverUrl?: string,
    /** 読み直したあとのつなぎ直しなら、画面が処理し終えた seq（そこから先の知らせを送り直してもらう） */
    initialSeq = 0,
    /** つながりが切れた（こちらから閉じたときは呼ばない）。部屋がまだあるかを確かめるのに使う */
    private onDropped?: () => void
  ) {
    this.lastSeq = initialSeq;
  }

  connect(): void {
    this.closedByCaller = false;
    this.openSocket();
  }

  private buildWsUrl(): string {
    const base = normalizeBaseUrl(this.serverUrl);
    if (base) {
      const wsBase = base.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
      return `${wsBase}/api/ws?token=${encodeURIComponent(this.token)}&lastSeq=${this.lastSeq}`;
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/api/ws?token=${encodeURIComponent(this.token)}&lastSeq=${this.lastSeq}`;
  }

  private openSocket(): void {
    if (this.closedByCaller) return;
    this.onStatus?.(this.openedOnce ? 'reconnecting' : 'connecting');
    const ws = new WebSocket(this.buildWsUrl());
    this.ws = ws;

    ws.onopen = () => {
      this.openedOnce = true;
      this.retryDelayMs = 500;
      this.onStatus?.('open');
    };

    ws.onmessage = (ev) => {
      try {
        const pkt = JSON.parse(String(ev.data)) as StreamPacket;
        // lastSeq はリングに入る知らせだけで進める（盤面・接続の知らせは今の seq を借りるので、まだ届いていない知らせを飛び越えることがある）
        const seq = ringSeq(pkt);
        if (seq !== undefined && seq > this.lastSeq) {
          this.lastSeq = seq;
        }
        this.onPacket(pkt);
      } catch {
        // Ignore malformed frame
      }
    };

    ws.onclose = () => {
      if (this.closedByCaller) {
        this.onStatus?.('closed');
        return;
      }
      this.onStatus?.('reconnecting');
      this.onDropped?.();
      if (this.closedByCaller) return;
      const delay = this.retryDelayMs;
      this.retryDelayMs = Math.min(8000, this.retryDelayMs * 2);
      this.retryTimer = window.setTimeout(() => this.openSocket(), delay);
    };
  }

  dispose(): void {
    this.closedByCaller = true;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }
}
