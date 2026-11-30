// フレンドの画面（メニュー → フレンド）。サーバーは Rust の /api/friends/*（docs/v2-redesign/09-friends.md）。
// 招待・観戦・オンライン状態はまだサーバーにないので、ここでは「申請・承認・一覧・解除・ブロック」だけを扱う。
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useAppStore } from '../stores/useAppStore';
import { GameButton } from '../components/ui/GameButton';
import { ParchmentSheet } from '../components/ui/Surfaces';
import {
  formatFriendCode,
  friendsApi,
  normalizeFriendCode,
  type FriendList,
  type FriendSearchHit,
} from '../engine/friendsClient';
import styles from './MenuScreen.module.css';

const FRIEND_LIMIT = 50;

const EMPTY: FriendList = { friends: [], incoming: [], outgoing: [], blocked: [] };

function Row({ name, sub, children }: { name: string; sub?: string; children?: ReactNode }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '6px 0',
        borderTop: '1.5px dashed #c9b075',
      }}
    >
      <span
        aria-hidden
        style={{
          width: 30,
          height: 30,
          borderRadius: 999,
          flexShrink: 0,
          display: 'grid',
          placeItems: 'center',
          background: '#e2cfa4',
          border: '1.5px solid #4a2e1a',
          fontWeight: 900,
          fontSize: 14,
        }}
      >
        {name.slice(0, 1)}
      </span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 900, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</div>
        {sub && <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>{sub}</div>}
      </div>
      <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>{children}</div>
    </div>
  );
}

function dateLabel(ms: number): string {
  if (!ms) return '';
  return new Date(ms).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' });
}

export function FriendsScreen({ onBack }: { onBack: () => void }) {
  const { onlineServerUrl, playerName } = useAppStore();
  const [list, setList] = useState<FriendList>(EMPTY);
  const [myCode, setMyCode] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [codeInput, setCodeInput] = useState('');
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<FriendSearchHit[] | null>(null);
  // 解除・ブロックは2回押して確かめる（押しまちがいで消さないように）
  const [confirmKey, setConfirmKey] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const [c, l] = await Promise.all([friendsApi.code(onlineServerUrl, playerName), friendsApi.list(onlineServerUrl, playerName)]);
    if (c.ok) setMyCode(c.code);
    if (l.ok) {
      setList({ friends: l.friends, incoming: l.incoming, outgoing: l.outgoing, blocked: l.blocked || [] });
      setLoadError(null);
    } else {
      setLoadError(l.reason);
    }
    setLoading(false);
  }, [onlineServerUrl, playerName]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** 操作を1つ送って、結果を出し、一覧を読み直す */
  const act = async (run: () => Promise<{ ok: boolean; reason?: string }>, okText: string | ((r: Record<string, unknown>) => string)) => {
    if (busy) return;
    setBusy(true);
    setConfirmKey(null);
    const r = (await run()) as { ok: boolean; reason?: string } & Record<string, unknown>;
    setNote(r.ok ? (typeof okText === 'function' ? okText(r) : okText) : r.reason || 'うまくいきませんでした');
    await reload();
    if (hits && query.trim()) {
      const s = await friendsApi.search(onlineServerUrl, playerName, query.trim());
      setHits(s.ok ? s.results : null);
    }
    setBusy(false);
  };

  const requestText = (r: Record<string, unknown>) => (r.state === 'accepted' ? 'フレンドになりました！' : '申請を送りました');

  const runSearch = async () => {
    const q = query.trim();
    if (!q || busy) return;
    setBusy(true);
    const s = await friendsApi.search(onlineServerUrl, playerName, q);
    if (s.ok) {
      setHits(s.results);
      setNote(s.results.length === 0 ? '見つかりませんでした' : null);
    } else {
      setHits(null);
      setNote(s.reason);
    }
    setBusy(false);
  };

  const copyCode = async () => {
    if (!myCode) return;
    try {
      await navigator.clipboard.writeText(myCode);
      setNote('フレンドコードをコピーしました');
    } catch {
      setNote('コピーできませんでした。コードを長押しして選んでください');
    }
  };

  const twoStep = (key: string, run: () => void) => () => {
    if (confirmKey === key) run();
    else setConfirmKey(key);
  };

  const codeReady = normalizeFriendCode(codeInput).length === 10;

  return (
    <section className={styles.page} aria-label="フレンド">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
        <GameButton size="sm" variant="normal-stone" onClick={onBack}>
          ← メニュー
        </GameButton>
        <h1 className={styles.title}>フレンド</h1>
        <span className={`${styles.headerPill} tabular`} style={{ marginLeft: 'auto' }}>
          {list.friends.length}/{FRIEND_LIMIT}人
        </span>
      </div>

      {note && (
        <ParchmentSheet style={{ fontSize: 13, fontWeight: 800, textAlign: 'center', flexShrink: 0 }}>
          <span role="status">{note}</span>
        </ParchmentSheet>
      )}

      {loading ? (
        <ParchmentSheet style={{ textAlign: 'center', fontWeight: 800, fontSize: 13 }}>読み込み中…</ParchmentSheet>
      ) : loadError ? (
        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8, textAlign: 'center' }}>
          <div style={{ fontWeight: 800, fontSize: 13 }}>{loadError}</div>
          <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
            フレンドはオンラインサーバーが必要です。サーバーにつながる状態で開き直してください。
          </div>
          <GameButton
            size="sm"
            variant="primary-gold"
            onClick={() => {
              setLoading(true);
              void reload();
            }}
          >
            もう一度読み込む
          </GameButton>
        </ParchmentSheet>
      ) : (
        <>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexShrink: 0 }}>
            <div className={styles.sectionPill}>あなたのフレンドコード</div>
            <ParchmentSheet style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span className="tabular" style={{ fontSize: 22, fontWeight: 900, letterSpacing: 3, userSelect: 'all' }} aria-label="フレンドコード">
                {myCode ? formatFriendCode(myCode) : '―'}
              </span>
              <GameButton size="sm" variant="normal-stone" disabled={!myCode} onClick={copyCode}>
                コピー
              </GameButton>
            </ParchmentSheet>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexShrink: 0 }}>
            <div className={styles.sectionPill}>フレンドを追加</div>
            <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  aria-label="相手のフレンドコード"
                  placeholder="相手のコード（10文字）"
                  value={codeInput}
                  maxLength={16}
                  onChange={(e) => setCodeInput(e.target.value)}
                  className={styles.codeInput}
                  style={{ flex: 1, minWidth: 0 }}
                />
                <GameButton
                  size="sm"
                  variant="primary-gold"
                  disabled={!codeReady || busy}
                  onClick={() =>
                    act(async () => {
                      const r = await friendsApi.requestByCode(onlineServerUrl, playerName, codeInput);
                      if (r.ok) setCodeInput('');
                      return r;
                    }, requestText)
                  }
                >
                  申請
                </GameButton>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  aria-label="名前で探す"
                  placeholder="名前で探す（16文字まで）"
                  value={query}
                  maxLength={16}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void runSearch();
                  }}
                  className={styles.codeInput}
                  style={{ flex: 1, minWidth: 0 }}
                />
                <GameButton size="sm" variant="normal-stone" disabled={!query.trim() || busy} onClick={runSearch}>
                  検索
                </GameButton>
              </div>
              {hits &&
                hits.map((h) => (
                  <Row key={h.userId} name={h.name}>
                    {h.isFriend ? (
                      <span style={{ fontSize: 12, fontWeight: 900 }}>フレンド</span>
                    ) : h.request === 'outgoing' ? (
                      <span style={{ fontSize: 12, fontWeight: 900, color: 'var(--cf-ink-muted)' }}>申請中</span>
                    ) : h.request === 'incoming' ? (
                      <GameButton
                        size="sm"
                        variant="primary-gold"
                        disabled={busy}
                        onClick={() => act(() => friendsApi.respond(onlineServerUrl, playerName, h.userId, true), 'フレンドになりました！')}
                      >
                        承認
                      </GameButton>
                    ) : (
                      <GameButton
                        size="sm"
                        variant="primary-gold"
                        disabled={busy}
                        onClick={() => act(() => friendsApi.requestById(onlineServerUrl, playerName, h.userId), requestText)}
                      >
                        申請
                      </GameButton>
                    )}
                  </Row>
                ))}
            </ParchmentSheet>
          </div>

          {list.incoming.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexShrink: 0 }}>
              <div className={styles.sectionPill}>届いた申請（{list.incoming.length}件）</div>
              <ParchmentSheet>
                {list.incoming.map((p) => (
                  <Row key={p.userId} name={p.name} sub={`${dateLabel(p.requestedAt)} に届きました`}>
                    <GameButton
                      size="sm"
                      variant="primary-gold"
                      disabled={busy}
                      onClick={() => act(() => friendsApi.respond(onlineServerUrl, playerName, p.userId, true), 'フレンドになりました！')}
                    >
                      承認
                    </GameButton>
                    <GameButton
                      size="sm"
                      variant="normal-stone"
                      disabled={busy}
                      onClick={() => act(() => friendsApi.respond(onlineServerUrl, playerName, p.userId, false), '申請を断りました')}
                    >
                      断る
                    </GameButton>
                  </Row>
                ))}
              </ParchmentSheet>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexShrink: 0 }}>
            <div className={styles.sectionPill}>フレンド一覧</div>
            <ParchmentSheet>
              {list.friends.length === 0 ? (
                <div style={{ textAlign: 'center', fontWeight: 800, fontSize: 13, padding: '4px 0' }}>
                  まだフレンドがいません。コードを教え合って申請しましょう。
                </div>
              ) : (
                list.friends.map((f) => {
                  const rk = `remove:${f.userId}`;
                  const bk = `block:${f.userId}`;
                  return (
                    <Row key={f.userId} name={f.name} sub={`${dateLabel(f.addedAt)} からフレンド`}>
                      <GameButton
                        size="sm"
                        variant={confirmKey === rk ? 'danger-ruby' : 'normal-stone'}
                        disabled={busy}
                        onClick={twoStep(rk, () => act(() => friendsApi.remove(onlineServerUrl, playerName, f.userId), 'フレンドを解除しました'))}
                      >
                        {confirmKey === rk ? '本当に解除' : '解除'}
                      </GameButton>
                      <GameButton
                        size="sm"
                        variant={confirmKey === bk ? 'danger-ruby' : 'normal-stone'}
                        disabled={busy}
                        onClick={twoStep(bk, () => act(() => friendsApi.block(onlineServerUrl, playerName, f.userId), 'ブロックしました'))}
                      >
                        {confirmKey === bk ? '本当にブロック' : 'ブロック'}
                      </GameButton>
                    </Row>
                  );
                })
              )}
            </ParchmentSheet>
          </div>

          {list.outgoing.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexShrink: 0 }}>
              <div className={styles.sectionPill}>送った申請（{list.outgoing.length}件）</div>
              <ParchmentSheet>
                {list.outgoing.map((p) => (
                  <Row key={p.userId} name={p.name} sub={`${dateLabel(p.requestedAt)} に送りました`}>
                    <GameButton
                      size="sm"
                      variant="normal-stone"
                      disabled={busy}
                      onClick={() => act(() => friendsApi.cancel(onlineServerUrl, playerName, p.userId), '申請を取り消しました')}
                    >
                      取り消す
                    </GameButton>
                  </Row>
                ))}
              </ParchmentSheet>
            </div>
          )}

          {list.blocked.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexShrink: 0 }}>
              <div className={styles.sectionPill}>ブロック中（{list.blocked.length}人）</div>
              <ParchmentSheet>
                {list.blocked.map((b) => (
                  <Row key={b.userId} name={b.name} sub={`${dateLabel(b.blockedAt)} にブロック`}>
                    <GameButton
                      size="sm"
                      variant="normal-stone"
                      disabled={busy}
                      onClick={() => act(() => friendsApi.unblock(onlineServerUrl, playerName, b.userId), 'ブロックを解除しました')}
                    >
                      解除
                    </GameButton>
                  </Row>
                ))}
              </ParchmentSheet>
            </div>
          )}
        </>
      )}
    </section>
  );
}
