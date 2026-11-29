import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useAppStore } from '../stores/useAppStore';
import {
  FRIEND_LIMITS,
  FriendsAuthError,
  friendIdentityState,
  friendsApi,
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
import { SEARCH_MAX, charLength, createArmer, createLatestGate, escapeShouldClose, reconcileResults } from './friendsLogic';
import styles from './FriendsScreen.module.css';

type Tab = 'friends' | 'requests' | 'search';
/** noIdentity: 登録なし／otherServer: 別サーバー用の鍵／rejected: サーバーが本人を知らない（403） */
type Phase = 'noIdentity' | 'otherServer' | 'rejected' | 'loading' | 'ready' | 'error';
type Notice = { text: string; tone: 'ok' | 'error' } | null;
/** 確認待ちの操作（解除・ブロックは、1回目のタップでここに入り、2回目で実行する） */
type Armed = { kind: 'remove' | 'block'; userId: string };

const ARM_MS = 5000;

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function initialPhase(serverUrl: string): Phase {
  const s = friendIdentityState(serverUrl);
  return s === 'ok' ? 'loading' : s === 'otherServer' ? 'otherServer' : 'noIdentity';
}

/** フレンド画面：自分のフレンドコード・フレンド一覧・申請・検索・ブロック（サーバー：docs/v2-redesign/09-friends.md） */
export function FriendsScreen({ onBack }: { onBack: () => void }) {
  const playerName = useAppStore((s) => s.playerName);
  const serverUrl = useAppStore((s) => s.onlineServerUrl);
  const setFriendIncoming = useAppStore((s) => s.setFriendIncoming);

  const [phase, setPhase] = useState<Phase>(() => initialPhase(serverUrl));
  const [fatal, setFatal] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [copied, setCopied] = useState<'none' | 'done' | 'failed'>('none');
  const [list, setList] = useState<ListResponse>({ ok: true });
  const [tab, setTab] = useState<Tab>('friends');
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [armed, setArmed] = useState<Armed | null>(null);
  const [restartArmed, setRestartArmed] = useState(false);
  const [showBlocked, setShowBlocked] = useState(false);
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState<string | null>(null);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  // 二重送信の判定は state ではなく ref（同じ描画の中で2回押されても止める）
  const busyRef = useRef(false);
  const gate = useRef(createLatestGate());
  const armer = useRef(createArmer<Armed>(ARM_MS, setArmed));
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

  /** 本人確認の問題は画面全体で案内する（勝手に登録し直さない）。それ以外は first なら全体のエラー、そうでなければ帯 */
  const handleError = useCallback(
    (e: unknown, first: boolean) => {
      if (e instanceof FriendsAuthError) {
        setFatal(e.message);
        setRestartArmed(false);
        setPhase(e.kind);
      } else if (first) {
        setFatal(errText(e));
        setPhase('error');
      } else flash(errText(e), 'error');
    },
    [flash]
  );

  /** 一覧を読み直す。連番で、最後に送った読み込みの結果だけを反映する（古い応答で上書きしない） */
  const refresh = useCallback(
    async (first = false) => {
      const isCurrent = gate.current.begin();
      try {
        const [l, c] = await Promise.all([friendsApi.list(serverUrl), first ? friendsApi.code(serverUrl) : null]);
        if (!isCurrent()) return;
        if (!l.ok) {
          if (first) {
            setFatal(l.reason || '読み込めませんでした');
            setPhase('error');
          } else if (l.reason) flash(l.reason, 'error');
          return;
        }
        setList(l);
        setResults((prev) => reconcileResults(prev, l));
        setFriendIncoming((l.incoming ?? []).length);
        if (c) {
          if (c.ok && c.code) setCode(c.code);
          else if (first) flash(c.reason || 'フレンドコードを読み込めませんでした', 'error');
        }
        if (first) setPhase('ready');
      } catch (e) {
        if (!isCurrent()) return;
        handleError(e, first);
      }
    },
    [serverUrl, flash, setFriendIncoming, handleError]
  );

  const load = useCallback(() => {
    setFatal(null);
    setPhase('loading');
    void refresh(true);
  }, [refresh]);

  useEffect(() => {
    const g = gate.current;
    const a = armer.current;
    g.revive();
    if (friendIdentityState(serverUrl) === 'ok') void refresh(true);
    return () => {
      g.dispose();
      a.dispose();
      for (const t of [noticeTimer, copyTimer]) if (t.current !== null) window.clearTimeout(t.current);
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
      const el = e.target instanceof HTMLElement ? e.target : null;
      if (escapeShouldClose(e.key, el?.tagName ?? null, el?.isContentEditable ?? false)) onBack();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack]);

  const arm = (kind: 'remove' | 'block', userId: string) => armer.current.arm({ kind, userId });
  const disarm = () => armer.current.cancel();

  /** 「ゲストで始める／始め直す」。押されたときだけ作る（古い鍵は別キーへ退避される） */
  const handleStartGuest = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy('guest');
    const isCurrent = gate.current.begin();
    try {
      await registerGuest(serverUrl, playerName);
      // お財布をサーバーで持っているなら、新しいゲストの値に読み直す
      if (useAppStore.getState().walletMode === 'server') void useAppStore.getState().refreshWallet();
      if (!isCurrent()) return;
      load();
    } catch (e) {
      flash(errText(e), 'error');
    } finally {
      busyRef.current = false;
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
  const act = async (key: string, run: () => Promise<{ ok: boolean; reason?: string }>, okText: () => string, after?: () => void) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(key);
    try {
      const r = await run();
      if (r.ok) {
        flash(okText(), 'ok');
        after?.();
      } else {
        flash(r.reason || 'できませんでした', 'error');
      }
      await refresh(false);
    } catch (e) {
      handleError(e, false);
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const doSearch = async (e?: FormEvent) => {
    e?.preventDefault();
    const q = query.trim();
    const n = charLength(q);
    if (n < 1 || n > SEARCH_MAX) {
      flash(`名前かフレンドコードを1〜${SEARCH_MAX}文字で入れてください`, 'error');
      return;
    }
    setSearching(true);
    const isCurrent = gate.current.begin();
    try {
      const r = await friendsApi.search(serverUrl, q);
      if (!isCurrent()) return;
      if (!r.ok) {
        flash(r.reason || '検索できませんでした', 'error');
        return;
      }
      setResults(r.results ?? []);
      setSearched(q);
    } catch (err) {
      if (isCurrent()) handleError(err, false);
    } finally {
      setSearching(false);
    }
  };

  const sendRequest = (r: SearchResult) => {
    let accepted = false;
    return act(
      `req:${r.userId}`,
      async () => {
        const res = await friendsApi.request(serverUrl, { targetId: r.userId });
        accepted = res.ok && res.state === 'accepted';
        return res;
      },
      () => (accepted ? `${r.name}さんとフレンドになりました（相手からも申請が届いていました）` : `${r.name}さんに申請しました`)
    );
  };

  const respond = (e: { userId: string; name: string }, accept: boolean) =>
    act(`res:${e.userId}`, () => friendsApi.respond(serverUrl, e.userId, accept), () => (accept ? `${e.name}さんとフレンドになりました` : '申請を断りました'));

  const confirmArmed = (name: string) => {
    const a = armer.current.take();
    if (!a) return;
    if (a.kind === 'remove') {
      void act(`rm:${a.userId}`, () => friendsApi.remove(serverUrl, a.userId), () => `${name}さんをフレンドから外しました`);
    } else {
      void act(`bl:${a.userId}`, () => friendsApi.block(serverUrl, a.userId), () => `${name}さんをブロックしました`);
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

  /** 登録なし・別サーバー用・403 のときの案内。登録し直すのは、確認のあとに押されたときだけ */
  const restartPanel = () => {
    const replacing = phase !== 'noIdentity';
    return (
      <div className={styles.panel} data-testid="friends-no-account" role={replacing ? 'alert' : undefined}>
        <strong className={styles.panelTitle}>
          {phase === 'noIdentity' ? 'フレンドを使うには、アカウントが必要です' : 'この端末の登録でフレンドを使えません'}
        </strong>
        {phase === 'noIdentity' ? (
          <p className={styles.text}>
            フレンドは、サーバーに保存するゲスト登録にひもづきます。この端末にはまだ登録がありません。ゲストで始めると、フレンドコードが発行されます（ランクマッチと同じ登録です）。
          </p>
        ) : (
          <p className={styles.text}>{fatal}</p>
        )}
        {replacing && (
          <p className={styles.small}>
            ゲストで始め直すと、新しい登録を作ります。今の登録は消さず、この端末の中に控えとして残しますが、今のフレンドは引き継がれません。
          </p>
        )}
        {!replacing || restartArmed ? (
          <GameButton variant="primary-gold" size="lg" fullWidth disabled={busy === 'guest'} onClick={() => void handleStartGuest()}>
            {busy === 'guest' ? '登録中…' : replacing ? '新しいゲストを作る' : 'ゲストで始める'}
          </GameButton>
        ) : (
          <GameButton variant="primary-gold" fullWidth onClick={() => setRestartArmed(true)}>
            ゲストで始め直す
          </GameButton>
        )}
        {replacing && (
          <GameButton variant="normal-stone" fullWidth onClick={onBack}>
            もどる
          </GameButton>
        )}
      </div>
    );
  };

  const renderBody = () => {
    if (phase === 'noIdentity' || phase === 'otherServer' || phase === 'rejected') return restartPanel();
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
                          onClick={() => void act(`ub:${b.userId}`, () => friendsApi.unblock(serverUrl, b.userId), () => `${b.name}さんのブロックを解除しました`)}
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
                        onClick={() => void act(`cx:${r.userId}`, () => friendsApi.cancel(serverUrl, r.userId), () => '申請を取り消しました')}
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
