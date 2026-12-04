// メニューの「フレンド」。サーバー側（docs/v2-redesign/09-friends.md）の API を画面にしたもの。
// フレンドの一覧・申請・ブロックに加えて、オンライン状態（オンライン・対戦中）と、対戦の招待（招く／届いた招待は FriendInviteToast）がある。観戦はまだない。
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useAppStore } from '../stores/useAppStore';
import { GameButton } from '../components/ui/GameButton';
import { ParchmentSheet } from '../components/ui/Surfaces';
import { FramedAvatar } from '../components/ui/FramedAvatar';
import { ProfileSheet } from './menu/AccountPanel';
import { rankedApi } from '../engine/rankedClient';
import {
  FRIEND_LIMITS,
  formatFriendCode,
  friendsApi,
  normalizeFriendCode,
  type FriendEntry,
  type FriendList,
  type FriendSearchResult,
  type FriendSettings,
} from '../engine/friendsClient';
import styles from './MenuScreen.module.css';
import fpStyles from './FriendsPanel.module.css';

const EMPTY: FriendList = { friends: [], incoming: [], outgoing: [], blocked: [] };

const titleStyle = {
  margin: 0,
  fontSize: 20,
  fontWeight: 900,
  color: '#fffaf0',
  WebkitTextStroke: '3px #4a2e1a',
  paintOrder: 'stroke fill',
  textShadow: '0 2px 0 #4a2e1a',
  whiteSpace: 'nowrap',
} as const;

const mutedStyle = { fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)', lineHeight: 1.5 } as const;

type Person = { name: string; avatar?: string | null; iconFrame?: string | null };

function Row({
  who,
  sub,
  presence,
  incoming,
  onOpen,
  children,
}: {
  who: Person;
  sub?: string;
  presence?: 'online' | 'in_match';
  incoming?: boolean;
  /** 押すとプロフィールを開く（アイコンと名前） */
  onOpen?: () => void;
  children: ReactNode;
}) {
  const { name } = who;
  const rowClass = [
    fpStyles.friendRow,
    presence === 'in_match'
      ? fpStyles.friendRowInMatch
      : presence === 'online'
        ? fpStyles.friendRowOnline
        : incoming
          ? fpStyles.friendRowIncoming
          : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={rowClass}>
      <div
        style={{ display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 140px', minWidth: 0, cursor: onOpen ? 'pointer' : undefined }}
        {...(onOpen
          ? {
              role: 'button',
              tabIndex: 0,
              'aria-label': `${name} さんのプロフィール`,
              onClick: onOpen,
              onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onOpen();
                }
              },
            }
          : {})}
      >
      {who.avatar ? (
        <span style={{ padding: who.iconFrame ? 7 : 0, flexShrink: 0 }}>
          <FramedAvatar
            cardType={who.avatar}
            frameId={who.iconFrame}
            size={32}
            alt=""
            style={{ borderRadius: '50%', border: '2px solid #4a2e1a', background: '#fffaf0' }}
          />
        </span>
      ) : (
        <span
          aria-hidden="true"
          style={{
            width: 32,
            height: 32,
            borderRadius: '50%',
            border: '2px solid #4a2e1a',
            background: 'linear-gradient(180deg, #ffe7a8 0%, #e9b75a 100%)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontWeight: 900,
            fontSize: 14,
            flexShrink: 0,
          }}
        >
          {[...name][0] || '?'}
        </span>
      )}
      <div style={{ flex: '1 1 0', minWidth: 0 }}>
        {/* 名前は人が入れた文字列。React の文字として出す（HTML にしない） */}
        <div style={{ fontSize: 14, fontWeight: 900, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {presence === 'in_match' ? (
            <span aria-label="対戦中" className={fpStyles.statusDotInMatch} />
          ) : presence === 'online' ? (
            <span aria-label="オンライン" className={fpStyles.statusDotOnline} />
          ) : null}
          {name}
        </div>
        {presence === 'in_match' ? (
          <div style={{ marginTop: 2 }}>
            <span className={fpStyles.statusBadgeInMatch}>対戦中</span>
          </div>
        ) : presence === 'online' ? (
          <div style={{ marginTop: 2 }}>
            <span className={fpStyles.statusBadgeOnline}>オンライン</span>
          </div>
        ) : sub ? (
          <div style={{ ...mutedStyle, whiteSpace: 'nowrap' }}>{sub}</div>
        ) : null}
      </div>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 4, marginLeft: 'auto' }}>{children}</div>
    </div>
  );
}

function statusLabel(status?: string): string | undefined {
  if (status === 'in_match') return '対戦中';
  if (status === 'online') return 'オンライン';
  if (status === 'hidden') return '状態は非公開';
  return undefined;
}

function dateLabel(at?: number): string | undefined {
  if (!at) return undefined;
  return new Date(at).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' });
}

export function FriendsPanel({ onBack }: { onBack: () => void }) {
  const { onlineServerUrl, playerName, avatarCardType, selectedIconFrame, prepareFriendRoom, setFriendRequestCount } = useAppStore();
  const [list, setList] = useState<FriendList>(EMPTY);
  const [settings, setSettings] = useState<FriendSettings | null>(null);
  const [myCode, setMyCode] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const [codeInput, setCodeInput] = useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<FriendSearchResult[] | null>(null);
  // 解除・ブロックは2回押して確かめる（押しまちがいで消さないように）
  const [profileId, setProfileId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ id: string; action: 'remove' | 'block' } | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  // 20秒ごとの読み直しと、操作のあとの読み直しが重なっても、あとから始めた方だけ画面に反映する（古い一覧で上書きしない）
  const refreshSeq = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current;
    const r = await friendsApi.list(onlineServerUrl, playerName);
    if (seq !== refreshSeq.current) return r.ok;
    if (r.ok) {
      setList({ friends: r.friends, incoming: r.incoming, outgoing: r.outgoing, blocked: r.blocked });
      setFriendRequestCount(r.incoming.length);
      if (r.settings) setSettings(r.settings);
    }
    else setNote(r.reason);
    return r.ok;
  }, [onlineServerUrl, playerName, setFriendRequestCount]);

  useEffect(() => {
    let alive = true;
    (async () => {
      const c = await friendsApi.code(onlineServerUrl, playerName);
      if (!alive) return;
      if (c.ok) {
        setMyCode(c.code);
        // フレンドの一覧・検索に、自分のアバター・フレームが出るように送っておく（ランクロビーと同じ）
        rankedApi
          .updateProfile(onlineServerUrl, playerName, { avatar: avatarCardType })
          .then(() => rankedApi.updateProfile(onlineServerUrl, playerName, { iconFrame: selectedIconFrame }))
          .catch(() => {});
      } else setNote(c.reason);
      if (c.ok) await refresh();
      if (alive) setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, [onlineServerUrl, playerName, refresh]);

  // 開いている間は、オンライン状態・申請を20秒ごとに読み直す（裏にあるときは読まない）
  useEffect(() => {
    if (!myCode) return;
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 20_000);
    return () => window.clearInterval(t);
  }, [myCode, refresh]);

  /** 招いて、自分も同じ合言葉の部屋へ（バトルのタブで「出陣する！」を押すと入って待つ） */
  const inviteFriend = async (e: FriendEntry) => {
    if (busy) return;
    setBusy(true);
    const r = await friendsApi.invite(onlineServerUrl, playerName, e.userId);
    setBusy(false);
    if (!r.ok) {
      setNote(r.reason);
      return;
    }
    prepareFriendRoom(r.passphrase, `${e.name} さんを招待しました（${Math.round(FRIEND_LIMITS.inviteTtlMs / 60_000)}分間有効）。`);
  };

  /** 操作して、成功したら一覧（と検索結果）を読み直す */
  const act = async (run: () => Promise<{ ok: boolean; reason?: string }>, done: string) => {
    if (busy) return;
    setBusy(true);
    setConfirm(null);
    const r = await run();
    setNote(r.ok ? done : r.reason || 'うまくいきませんでした');
    if (r.ok) {
      await refresh();
      if (results && query.trim()) {
        const s = await friendsApi.search(onlineServerUrl, playerName, query.trim());
        if (s.ok) setResults(s.results);
      }
    }
    setBusy(false);
  };

  const sendByCode = () =>
    act(async () => {
      const r = await friendsApi.requestByCode(onlineServerUrl, playerName, codeInput);
      if (r.ok) {
        setCodeInput('');
        return { ok: true, reason: r.state };
      }
      return r;
    }, '申請を送りました（相手がすでに申請していたら、そのままフレンドになります）');

  const runSearch = async () => {
    const q = query.trim();
    if (!q || busy) return;
    setBusy(true);
    const r = await friendsApi.search(onlineServerUrl, playerName, q);
    if (r.ok) {
      setResults(r.results);
      setNote(r.results.length === 0 ? '見つかりませんでした' : null);
    } else setNote(r.reason);
    setBusy(false);
  };

  const confirmButton = (entry: FriendEntry, action: 'remove' | 'block', label: string) => {
    const armed = confirm?.id === entry.userId && confirm.action === action;
    return (
      <GameButton
        size="sm"
        variant={armed ? 'danger-ruby' : 'normal-stone'}
        disabled={busy}
        onClick={() => {
          if (!armed) {
            setConfirm({ id: entry.userId, action });
            return;
          }
          if (action === 'remove') act(() => friendsApi.remove(onlineServerUrl, playerName, entry.userId), `${entry.name} さんとのフレンドを解除しました`);
          else act(() => friendsApi.block(onlineServerUrl, playerName, entry.userId), `${entry.name} さんをブロックしました`);
        }}
      >
        {armed ? 'もう一度押す' : label}
      </GameButton>
    );
  };

  const onlineCount = list.friends.filter((f) => f.status === 'online' || f.status === 'in_match').length;

  const header = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
      <GameButton size="sm" variant="normal-stone" onClick={onBack}>
        ← メニュー
      </GameButton>
      <h1 style={titleStyle}>フレンド</h1>
      {!loading && myCode && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' }}>
          {onlineCount > 0 && (
            <span className={`${fpStyles.onlineCountPill} tabular`} aria-label={`オンライン ${onlineCount}人`}>
              <span aria-hidden="true" className={fpStyles.statusDotOnline} style={{ marginRight: 0, width: 7, height: 7 }} />
              {onlineCount}人オンライン
            </span>
          )}
          <span className={`${styles.headerPill} tabular`}>
            {list.friends.length}/{FRIEND_LIMITS.maxFriends}人
          </span>
          <GameButton
            size="sm"
            variant="normal-stone"
            disabled={busy}
            aria-label="一覧を読み直す"
            onClick={async () => {
              setBusy(true);
              if (await refresh()) setNote('一覧を読み直しました');
              setBusy(false);
            }}
          >
            更新
          </GameButton>
        </div>
      )}
    </div>
  );

  if (loading) {
    return (
      <section className={styles.page} aria-label="フレンド">
        {header}
        <ParchmentSheet>
          <div style={{ fontSize: 13, fontWeight: 800 }}>読み込み中…</div>
        </ParchmentSheet>
      </section>
    );
  }

  if (!myCode) {
    return (
      <section className={styles.page} aria-label="フレンド">
        {header}
        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontSize: 13, fontWeight: 800, lineHeight: 1.6 }}>{note || 'サーバーにつながりません'}</div>
          <div style={mutedStyle}>フレンドはオンラインサーバー（Rust 版）が必要です。サーバーを起動してから開き直してください。</div>
        </ParchmentSheet>
      </section>
    );
  }

  return (
    <section className={styles.page} aria-label="フレンド">
      {header}

      <AnimatePresence initial={false}>
        {note && (
          <motion.div
            key={note}
            role="status"
            className={fpStyles.noteBanner}
            initial={{ opacity: 0, y: -6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.98 }}
            transition={{ type: 'spring', stiffness: 420, damping: 30 }}
          >
            {note}
          </motion.div>
        )}
      </AnimatePresence>

      <div className={styles.sectionPill}>あなたのフレンドコード</div>
      <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'center' }}>
        <span className={`${fpStyles.codePlaque} tabular`} aria-label="フレンドコード">
          {formatFriendCode(myCode)}
        </span>
        <div style={mutedStyle}>このコードを友達に教えると、フレンド申請を送ってもらえます。コードは変わりません。</div>
        <GameButton
          size="sm"
          variant={copied ? 'selected-royal' : 'primary-gold'}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(myCode);
              setNote('コードをコピーしました');
              setCopied(true);
              if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
              copiedTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
            } catch {
              setNote('コピーできませんでした（コードを長押しして選んでください）');
            }
          }}
        >
          {copied ? 'コピーしました！' : 'コードをコピー'}
        </GameButton>
      </ParchmentSheet>

      <div className={styles.sectionPill}>フレンドを探す</div>
      <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            type="text"
            autoCapitalize="characters"
            placeholder="フレンドコード（例 ABCDE-FGH23）"
            aria-label="フレンドコードを入れる"
            value={codeInput}
            maxLength={16}
            onChange={(e) => setCodeInput(e.target.value)}
            className={styles.codeInput}
          />
          <GameButton size="sm" variant="primary-gold" disabled={busy || normalizeFriendCode(codeInput).length !== 10} onClick={sendByCode}>
            申請
          </GameButton>
        </div>
        <form
          style={{ display: 'flex', gap: 6 }}
          onSubmit={(e) => {
            e.preventDefault();
            runSearch();
          }}
        >
          <input
            type="search"
            placeholder="名前で探す（1〜16文字）"
            aria-label="名前で探す"
            value={query}
            maxLength={16}
            onChange={(e) => setQuery(e.target.value)}
            className={styles.codeInput}
          />
          <GameButton size="sm" type="submit" disabled={busy || !query.trim()}>
            検索
          </GameButton>
        </form>
        {results && results.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {results.map((r) => (
              <Row key={r.userId} who={r}>
                {r.isFriend ? (
                  <span style={{ fontSize: 12, fontWeight: 900 }}>フレンド</span>
                ) : r.request === 'outgoing' ? (
                  <span style={{ fontSize: 12, fontWeight: 900 }}>申請中</span>
                ) : r.request === 'incoming' ? (
                  <GameButton
                    size="sm"
                    variant="primary-gold"
                    disabled={busy}
                    onClick={() => act(() => friendsApi.respond(onlineServerUrl, playerName, r.userId, true), `${r.name} さんとフレンドになりました`)}
                  >
                    承認
                  </GameButton>
                ) : (
                  <GameButton
                    size="sm"
                    variant="primary-gold"
                    disabled={busy}
                    onClick={() => act(() => friendsApi.requestById(onlineServerUrl, playerName, r.userId), `${r.name} さんに申請を送りました`)}
                  >
                    申請
                  </GameButton>
                )}
              </Row>
            ))}
          </div>
        )}
      </ParchmentSheet>

      {list.incoming.length > 0 && (
        <>
          <div className={fpStyles.incomingPill}>届いた申請（{list.incoming.length}）</div>
          <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {list.incoming.map((e) => (
              <Row key={e.userId} who={e} incoming sub={dateLabel(e.requestedAt) && `${dateLabel(e.requestedAt)} に届きました`}>
                <GameButton
                  size="sm"
                  variant="primary-gold"
                  disabled={busy}
                  onClick={() => act(() => friendsApi.respond(onlineServerUrl, playerName, e.userId, true), `${e.name} さんとフレンドになりました`)}
                >
                  承認
                </GameButton>
                <GameButton
                  size="sm"
                  variant="normal-stone"
                  disabled={busy}
                  onClick={() => act(() => friendsApi.respond(onlineServerUrl, playerName, e.userId, false), '申請を断りました')}
                >
                  拒否
                </GameButton>
                {confirmButton(e, 'block', 'ブロック')}
              </Row>
            ))}
          </ParchmentSheet>
        </>
      )}

      <div className={styles.sectionPill}>フレンド（{list.friends.length}）</div>
      <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {list.friends.length === 0 ? (
          <div style={mutedStyle}>まだフレンドがいません。コードを教え合うか、名前で探して申請しましょう。</div>
        ) : (
          list.friends.map((e) => (
            <Row
              key={e.userId}
              who={e}
              onOpen={() => setProfileId(e.userId)}
              sub={statusLabel(e.status) ?? (dateLabel(e.addedAt) && `${dateLabel(e.addedAt)} から`)}
              presence={e.status === 'online' || e.status === 'in_match' ? e.status : undefined}
            >
              <GameButton size="sm" variant="primary-gold" disabled={busy} onClick={() => inviteFriend(e)}>
                招待
              </GameButton>
              {confirmButton(e, 'remove', '解除')}
              {confirmButton(e, 'block', 'ブロック')}
            </Row>
          ))
        )}
      </ParchmentSheet>

      {list.outgoing.length > 0 && (
        <>
          <div className={styles.sectionPill}>送った申請（{list.outgoing.length}/{FRIEND_LIMITS.maxOutgoing}）</div>
          <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {list.outgoing.map((e) => (
              <Row key={e.userId} who={e} sub="返事を待っています">
                <GameButton
                  size="sm"
                  variant="normal-stone"
                  disabled={busy}
                  onClick={() => act(() => friendsApi.cancel(onlineServerUrl, playerName, e.userId), '申請を取り消しました')}
                >
                  取り消す
                </GameButton>
              </Row>
            ))}
          </ParchmentSheet>
        </>
      )}

      {list.blocked.length > 0 && (
        <>
          <div className={styles.sectionPill}>ブロック中（{list.blocked.length}）</div>
          <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {list.blocked.map((e) => (
              <Row key={e.userId} who={e}>
                <GameButton
                  size="sm"
                  variant="normal-stone"
                  disabled={busy}
                  onClick={() => act(() => friendsApi.unblock(onlineServerUrl, playerName, e.userId), `${e.name} さんのブロックを解除しました`)}
                >
                  解除
                </GameButton>
              </Row>
            ))}
          </ParchmentSheet>
        </>
      )}

      {profileId && <ProfileSheet targetId={profileId} onClose={() => setProfileId(null)} />}

      {settings && (
        <>
          <div className={styles.sectionPill}>受け取りの設定</div>
          <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {(
              [
                { key: 'acceptRequests', label: 'フレンド申請を受ける', desc: 'OFF にすると、届く申請を断ります（相手には理由を伝えません）' },
                { key: 'searchable', label: '名前検索に出る', desc: 'OFF でも、フレンドコードを知っている人には見つかります' },
                { key: 'acceptInvites', label: '対戦の招待を受ける', desc: 'OFF にすると、フレンドから招待が届きません' },
                { key: 'showOnline', label: 'オンライン状態を見せる', desc: 'OFF にすると、フレンドには「非公開」と出ます' },
              ] as const
            ).map((row) => (
              <div key={row.key} className={styles.settingRow}>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 900 }}>{row.label}</div>
                  <div style={mutedStyle}>{row.desc}</div>
                </div>
                <GameButton
                  size="sm"
                  variant={settings[row.key] ? 'selected-royal' : 'danger-ruby'}
                  disabled={busy}
                  aria-pressed={settings[row.key]}
                  aria-label={row.label}
                  onClick={async () => {
                    setBusy(true);
                    const next = !settings[row.key];
                    const r = await friendsApi.updateSettings(onlineServerUrl, playerName, { [row.key]: next });
                    if (r.ok) {
                      setSettings(r.settings);
                      setNote(`${row.label}：${next ? 'ON' : 'OFF'} にしました`);
                    } else setNote(r.reason);
                    setBusy(false);
                  }}
                >
                  {settings[row.key] ? 'ON' : 'OFF'}
                </GameButton>
              </div>
            ))}
          </ParchmentSheet>
        </>
      )}
    </section>
  );
}
