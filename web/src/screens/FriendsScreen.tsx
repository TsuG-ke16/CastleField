import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useAppStore } from '../stores/useAppStore';
import {
  FRIEND_LIMITS,
  friendsApi,
  hasFriendIdentity,
  registerGuest,
  type BlockedEntry,
  type FriendEntry,
  type ListResponse,
  type RequestEntry,
  type SearchResult,
} from '../engine/friendsClient';
import { GameButton } from '../components/ui/GameButton';
import { PaintedIcon } from '../components/ui/PaintedIcon';
import { FRIENDS_POLL_MS } from './useFriendsBadge';
import styles from './FriendsScreen.module.css';

type Tab = 'friends' | 'requests' | 'search';
type Phase = 'noIdentity' | 'loading' | 'ready' | 'error';
type Notice = { text: string; tone: 'ok' | 'error' } | null;
/** 確認待ちの操作（解除・ブロックは、1回目のタップでここに入り、2回目で実行する） */
type Armed = { kind: 'remove' | 'block'; userId: string } | null;

const ARM_MS = 5000;
const SEARCH_MAX = 16;

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** フレンド画面：自分のフレンドコード・フレンド一覧・申請・検索・ブロック（サーバー：docs/v2-redesign/09-friends.md） */
export function FriendsScreen({ onBack }: { onBack: () => void }) {
  const playerName = useAppStore((s) => s.playerName);
  const serverUrl = useAppStore((s) => s.onlineServerUrl);
  const setFriendIncoming = useAppStore((s) => s.setFriendIncoming);

  const [phase, setPhase] = useState<Phase>(() => (hasFriendIdentity(serverUrl) ? 'loading' : 'noIdentity'));
  const [fatal, setFatal] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [copied, setCopied] = useState<'none' | 'done' | 'failed'>('none');
  const [list, setList] = useState<ListResponse>({ ok: true });
  const [tab, setTab] = useState<Tab>('friends');
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [armed, setArmed] = useState<Armed>(null);
  const [showBlocked, setShowBlocked] = useState(false);
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState<string | null>(null);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const aliveRef = useRef(true);
  const armTimer = useRef<number | null>(null);
  const noticeTimer = useRef<number | null>(null);
  const copyTimer = useRef<number | null>(null);

  const friends: FriendEntry[] = list.friends ?? [];
  const incoming: RequestEntry[] = list.incoming ?? [];
  const outgoing: RequestEntry[] = list.outgoing ?? [];
  const blocked: BlockedEntry[] = list.blocked ?? [];

  const flash = useCallback((text: string, tone: 'ok' | 'error') => {
    setNotice({ text, tone });
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 4200);
  }, []);

  /** 一覧を読み直す。first のときは失敗を画面全体のエラーにし、それ以外は帯で知らせる（今の表示は残す） */
  const refresh = useCallback(
    async (first = false) => {
      try {
        const [l, c] = await Promise.all([friendsApi.list(serverUrl, playerName), first ? friendsApi.code(serverUrl, playerName) : null]);
        if (!aliveRef.current) return;
        if (!l.ok) {
          if (first) {
            setFatal(l.reason || '読み込めませんでした');
            setPhase('error');
          } else if (l.reason) flash(l.reason, 'error');
          return;
        }
        setList(l);
        setFriendIncoming((l.incoming ?? []).length);
        if (c) {
          if (c.ok && c.code) setCode(c.code);
          else if (first) flash(c.reason || 'フレンドコードを読み込めませんでした', 'error');
        }
        if (first) setPhase('ready');
      } catch (e) {
        if (!aliveRef.current) return;
        if (first) {
          setFatal(errText(e));
          setPhase('error');
        } else flash(errText(e), 'error');
      }
    },
    [serverUrl, playerName, flash, setFriendIncoming]
  );

  const load = useCallback(() => {
    setFatal(null);
    setPhase('loading');
    void refresh(true);
  }, [refresh]);

  useEffect(() => {
    aliveRef.current = true;
    if (hasFriendIdentity(serverUrl)) void refresh(true);
    return () => {
      aliveRef.current = false;
      for (const t of [armTimer, noticeTimer, copyTimer]) if (t.current !== null) window.clearTimeout(t.current);
    };
    // 開いたときに1回だけ
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 開いている間：30秒ごと・画面が見えるようになったとき（見えていないときは読まない）
  useEffect(() => {
    if (phase !== 'ready') return undefined;
    const tick = () => {
      if (document.visibilityState === 'visible') void refresh(false);
    };
    const timer = window.setInterval(tick, FRIENDS_POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [phase, refresh]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onBack();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack]);

  const arm = (kind: 'remove' | 'block', userId: string) => {
    setArmed({ kind, userId });
    if (armTimer.current !== null) window.clearTimeout(armTimer.current);
    armTimer.current = window.setTimeout(() => setArmed(null), ARM_MS);
  };
  const disarm = () => {
    setArmed(null);
    if (armTimer.current !== null) window.clearTimeout(armTimer.current);
  };

  const handleStartGuest = async () => {
    setBusy('guest');
    try {
      await registerGuest(serverUrl, playerName);
      if (!aliveRef.current) return;
      load();
    } catch (e) {
      flash(errText(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleCopy = async () => {
    if (!code) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(code);
      ok = true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = code;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        ok = false;
      }
    }
    setCopied(ok ? 'done' : 'failed');
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied('none'), 2200);
  };

  /** 操作を1つ実行する。成功したら一覧を読み直す。断られたときも、状態が変わっていることがあるので読み直す */
  const act = async (key: string, run: () => Promise<{ ok: boolean; reason?: string }>, okText: string | ((r: { ok: boolean }) => string), after?: () => void) => {
    if (busy) return;
    setBusy(key);
    try {
      const r = await run();
      if (!aliveRef.current) return;
      if (r.ok) {
        flash(typeof okText === 'function' ? okText(r) : okText, 'ok');
        after?.();
      } else {
        flash(r.reason || 'できませんでした', 'error');
      }
      await refresh(false);
    } catch (e) {
      if (aliveRef.current) flash(errText(e), 'error');
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  const doSearch = async (e?: FormEvent) => {
    e?.preventDefault();
    const q = query.trim();
    if (q.length < 1 || q.length > SEARCH_MAX) {
      flash(`名前かフレンドコードを1〜${SEARCH_MAX}文字で入れてください`, 'error');
      return;
    }
    setSearching(true);
    try {
      const r = await friendsApi.search(serverUrl, playerName, q);
      if (!aliveRef.current) return;
      if (!r.ok) {
        flash(r.reason || '検索できませんでした', 'error');
        return;
      }
      setResults(r.results ?? []);
      setSearched(q);
    } catch (err) {
      if (aliveRef.current) flash(errText(err), 'error');
    } finally {
      if (aliveRef.current) setSearching(false);
    }
  };

  const patchResult = (userId: string, patch: Partial<SearchResult>) =>
    setResults((prev) => prev.map((x) => (x.userId === userId ? { ...x, ...patch } : x)));

  const sendRequest = (r: SearchResult) =>
    act(
      `req:${r.userId}`,
      async () => {
        const res = await friendsApi.request(serverUrl, playerName, { targetId: r.userId });
        if (res.ok) patchResult(r.userId, res.state === 'accepted' ? { isFriend: true, request: 'none' } : { request: 'outgoing' });
        return res;
      },
      `${r.name}さんに申請しました`
    );

  const respond = (e: { userId: string; name: string }, accept: boolean) =>
    act(
      `res:${e.userId}`,
      async () => {
        const res = await friendsApi.respond(serverUrl, playerName, e.userId, accept);
        if (res.ok) patchResult(e.userId, accept ? { isFriend: true, request: 'none' } : { request: 'none' });
        return res;
      },
      accept ? `${e.name}さんとフレンドになりました` : '申請を断りました'
    );

  const confirmArmed = (name: string) => {
    if (!armed) return;
    const { kind, userId } = armed;
    disarm();
    if (kind === 'remove') {
      void act(`rm:${userId}`, () => friendsApi.remove(serverUrl, playerName, userId), `${name}さんをフレンドから外しました`, () =>
        patchResult(userId, { isFriend: false })
      );
    } else {
      void act(`bl:${userId}`, () => friendsApi.block(serverUrl, playerName, userId), `${name}さんをブロックしました`, () =>
        setResults((prev) => prev.filter((x) => x.userId !== userId))
      );
    }
  };

  /** 確認の帯（解除・ブロックの2回目のタップ） */
  const confirmBar = (name: string, kind: 'remove' | 'block') => (
    <div className={styles.confirm} role="alertdialog" aria-label={kind === 'remove' ? 'フレンド解除の確認' : 'ブロックの確認'}>
      <p className={styles.confirmText}>
        {kind === 'remove'
          ? `${name}さんをフレンドから外しますか？（相手のフレンド一覧からも消えます）`
          : `${name}さんをブロックしますか？ フレンドや申請は消え、相手はあなたに申請できなくなります。`}
      </p>
      <div className={styles.confirmBtns}>
        <GameButton size="sm" variant="normal-stone" onClick={disarm}>
          やめる
        </GameButton>
        <GameButton size="sm" variant="danger-ruby" disabled={busy !== null} onClick={() => confirmArmed(name)}>
          {kind === 'remove' ? '解除する' : 'ブロックする'}
        </GameButton>
      </div>
    </div>
  );

  const isArmed = (kind: 'remove' | 'block', userId: string) => armed?.kind === kind && armed.userId === userId;

  const renderBody = () => {
    if (phase === 'noIdentity') {
      return (
        <div className={styles.panel} data-testid="friends-no-account">
          <strong className={styles.panelTitle}>フレンドを使うには、アカウントが必要です</strong>
          <p className={styles.text}>
            フレンドは、サーバーに保存するゲスト登録にひもづきます。この端末にはまだ登録がありません。ゲストで始めると、フレンドコードが発行されます（ランクマッチと同じ登録です）。
          </p>
          <GameButton variant="primary-gold" size="lg" fullWidth disabled={busy === 'guest'} onClick={() => void handleStartGuest()}>
            {busy === 'guest' ? '登録中…' : 'ゲストで始める'}
          </GameButton>
        </div>
      );
    }
    if (phase === 'loading') {
      return (
        <div className={styles.panel} role="status" aria-live="polite">
          <p className={styles.text}>読み込み中…</p>
        </div>
      );
    }
    if (phase === 'error') {
      return (
        <div className={styles.panel} role="alert">
          <strong className={styles.panelTitle}>フレンドを読み込めませんでした</strong>
          <p className={styles.text}>{fatal}</p>
          <p className={styles.small}>フレンドは、オンラインサーバー（Rust サーバー）につながっているときに使えます。</p>
          <GameButton variant="primary-gold" fullWidth onClick={load}>
            もう一度読み込む
          </GameButton>
          <GameButton variant="normal-stone" fullWidth onClick={onBack}>
            もどる
          </GameButton>
        </div>
      );
    }

    return (
      <>
        <button type="button" className={styles.codeCard} onClick={() => void handleCopy()} aria-label="フレンドコードをコピー" disabled={!code}>
          <span className={styles.codeLabel}>あなたのフレンドコード</span>
          <span className={`${styles.code} tabular`} data-testid="friend-code">
            {code ? `${code.slice(0, 5)} ${code.slice(5)}` : '——'}
          </span>
          <span className={`${styles.codeHint} ${copied === 'done' ? styles.codeDone : ''}`} role="status" aria-live="polite">
            {copied === 'done' ? (
              <>
                <PaintedIcon name="check" size={16} /> コピーしました
              </>
            ) : copied === 'failed' ? (
              'コピーできませんでした。コードを書き写してください'
            ) : (
              'タップでコピー・相手に送って検索してもらえます'
            )}
          </span>
        </button>

        <div className={styles.tabs} role="tablist" aria-label="フレンドの表示">
          {(
            [
              { id: 'friends', label: 'フレンド', count: friends.length },
              { id: 'requests', label: '申請', count: incoming.length },
              { id: 'search', label: 'さがす', count: 0 },
            ] as Array<{ id: Tab; label: string; count: number }>
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={`${styles.tab} ${tab === t.id ? styles.tabActive : ''}`}
              onClick={() => setTab(t.id)}
            >
              {t.label}
              {t.id === 'requests' && t.count > 0 && <span className={styles.tabBadge}>{t.count}</span>}
            </button>
          ))}
        </div>

        {tab === 'friends' && (
          <section aria-label="フレンド一覧" className={styles.section}>
            <div className={styles.sectionHead}>
              <strong>フレンド</strong>
              <span className={`${styles.small} tabular`}>
                {friends.length}/{FRIEND_LIMITS.friends}人
              </span>
            </div>
            {friends.length === 0 ? (
              <div className={styles.empty}>
                <p>まだフレンドがいません。</p>
                <p className={styles.small}>「さがす」で名前かフレンドコードを入れて、申請してみましょう。</p>
                <GameButton size="sm" variant="primary-gold" onClick={() => setTab('search')}>
                  さがす
                </GameButton>
              </div>
            ) : (
              <ul className={styles.rows}>
                {friends.map((f) => (
                  <li key={f.userId} className={styles.row}>
                    <div className={styles.rowMain}>
                      <span className={styles.avatar}>
                        <PaintedIcon name="friend" size={26} />
                      </span>
                      <span className={styles.name}>{f.name}</span>
                      {!isArmed('remove', f.userId) && !isArmed('block', f.userId) && (
                        <span className={styles.rowBtns}>
                          <GameButton size="sm" variant="normal-stone" disabled={busy !== null} onClick={() => arm('remove', f.userId)}>
                            解除
                          </GameButton>
                          <GameButton size="sm" variant="normal-stone" disabled={busy !== null} onClick={() => arm('block', f.userId)}>
                            ブロック
                          </GameButton>
                        </span>
                      )}
                    </div>
                    {isArmed('remove', f.userId) && confirmBar(f.name, 'remove')}
                    {isArmed('block', f.userId) && confirmBar(f.name, 'block')}
                  </li>
                ))}
              </ul>
            )}

            <button type="button" className={styles.foldBtn} aria-expanded={showBlocked} onClick={() => setShowBlocked((v) => !v)}>
              {showBlocked ? '▲' : '▼'} ブロック中（{blocked.length}人）
            </button>
            {showBlocked &&
              (blocked.length === 0 ? (
                <p className={styles.small}>ブロックしている人はいません。</p>
              ) : (
                <ul className={styles.rows}>
                  {blocked.map((b) => (
                    <li key={b.userId} className={styles.row}>
                      <div className={styles.rowMain}>
                        <span className={styles.name}>{b.name}</span>
                        <GameButton
                          size="sm"
                          variant="normal-stone"
                          disabled={busy !== null}
                          onClick={() => void act(`ub:${b.userId}`, () => friendsApi.unblock(serverUrl, playerName, b.userId), `${b.name}さんのブロックを解除しました`)}
                        >
                          ブロック解除
                        </GameButton>
                      </div>
                    </li>
                  ))}
                </ul>
              ))}
          </section>
        )}

        {tab === 'requests' && (
          <section aria-label="フレンド申請" className={styles.section}>
            <div className={styles.sectionHead}>
              <strong>届いた申請</strong>
              <span className={`${styles.small} tabular`}>
                {incoming.length}/{FRIEND_LIMITS.incoming}件
              </span>
            </div>
            {incoming.length === 0 ? (
              <div className={styles.empty}>
                <p>届いている申請はありません。</p>
              </div>
            ) : (
              <ul className={styles.rows}>
                {incoming.map((r) => (
                  <li key={r.userId} className={styles.row}>
                    <div className={styles.rowMain}>
                      <span className={styles.avatar}>
                        <PaintedIcon name="friend" size={26} />
                      </span>
                      <span className={styles.name}>{r.name}</span>
                    </div>
                    {isArmed('block', r.userId) ? (
                      confirmBar(r.name, 'block')
                    ) : (
                      <div className={styles.rowActions}>
                        <GameButton size="sm" variant="primary-gold" disabled={busy !== null} onClick={() => void respond(r, true)}>
                          承認
                        </GameButton>
                        <GameButton size="sm" variant="normal-stone" disabled={busy !== null} onClick={() => void respond(r, false)}>
                          拒否
                        </GameButton>
                        <button type="button" className={styles.linkBtn} disabled={busy !== null} onClick={() => arm('block', r.userId)}>
                          ブロック
                        </button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}

            <div className={styles.sectionHead}>
              <strong>送った申請</strong>
              <span className={`${styles.small} tabular`}>
                {outgoing.length}/{FRIEND_LIMITS.outgoing}件
              </span>
            </div>
            {outgoing.length === 0 ? (
              <div className={styles.empty}>
                <p>送っている申請はありません。</p>
              </div>
            ) : (
              <ul className={styles.rows}>
                {outgoing.map((r) => (
                  <li key={r.userId} className={styles.row}>
                    <div className={styles.rowMain}>
                      <span className={styles.avatar}>
                        <PaintedIcon name="friend" size={26} />
                      </span>
                      <span className={styles.name}>{r.name}</span>
                      <span className={styles.chip}>返事待ち</span>
                      <GameButton
                        size="sm"
                        variant="normal-stone"
                        disabled={busy !== null}
                        onClick={() => void act(`cx:${r.userId}`, () => friendsApi.cancel(serverUrl, playerName, r.userId), '申請を取り消しました')}
                      >
                        取り消し
                      </GameButton>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {tab === 'search' && (
          <section aria-label="フレンドをさがす" className={styles.section}>
            <form className={styles.searchForm} onSubmit={(e) => void doSearch(e)}>
              <input
                className={styles.input}
                type="search"
                inputMode="search"
                enterKeyHint="search"
                autoComplete="off"
                autoCapitalize="off"
                maxLength={SEARCH_MAX}
                placeholder="名前 または フレンドコード"
                aria-label="名前またはフレンドコード"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <GameButton type="submit" size="sm" variant="primary-gold" disabled={searching || query.trim() === ''}>
                {searching ? '…' : 'さがす'}
              </GameButton>
            </form>
            {searched === null ? (
              <p className={styles.small}>名前の一部、または相手のフレンドコードで探せます（最大20件）。</p>
            ) : results.length === 0 ? (
              <div className={styles.empty}>
                <p>「{searched}」に合う人は見つかりませんでした。</p>
                <p className={styles.small}>コードは10文字です。大文字・小文字はどちらでも大丈夫です。</p>
              </div>
            ) : (
              <ul className={styles.rows} aria-label="検索結果">
                {results.map((r) => (
                  <li key={r.userId} className={styles.row}>
                    <div className={styles.rowMain}>
                      <span className={styles.avatar}>
                        <PaintedIcon name="friend" size={26} />
                      </span>
                      <span className={styles.name}>{r.name}</span>
                      {r.isFriend ? (
                        <span className={`${styles.chip} ${styles.chipGood}`}>フレンド</span>
                      ) : r.request === 'outgoing' ? (
                        <span className={styles.chip}>申請中</span>
                      ) : r.request === 'incoming' ? (
                        <span className={styles.rowBtns}>
                          <GameButton size="sm" variant="primary-gold" disabled={busy !== null} onClick={() => void respond(r, true)}>
                            承認
                          </GameButton>
                          <GameButton size="sm" variant="normal-stone" disabled={busy !== null} onClick={() => void respond(r, false)}>
                            拒否
                          </GameButton>
                        </span>
                      ) : (
                        <GameButton size="sm" variant="primary-gold" disabled={busy !== null} onClick={() => void sendRequest(r)}>
                          申請
                        </GameButton>
                      )}
                    </div>
                    {r.request === 'incoming' && !r.isFriend && <p className={styles.small}>この人から申請が届いています。</p>}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </>
    );
  };

  return (
    <section className={styles.overlay} aria-label="フレンド">
      <header className={styles.header}>
        <GameButton size="sm" variant="normal-stone" onClick={onBack}>
          もどる
        </GameButton>
        <strong className={styles.headTitle}>
          <PaintedIcon name="friend" size={20} />
          <span>フレンド</span>
        </strong>
        <span className={styles.headSpacer} aria-hidden="true" />
      </header>
      {notice && (
        <div className={`${styles.notice} ${notice.tone === 'error' ? styles.noticeError : styles.noticeOk}`} role={notice.tone === 'error' ? 'alert' : 'status'}>
          {notice.text}
        </div>
      )}
      <div className={styles.body}>
        {renderBody()}
      </div>
    </section>
  );
}
