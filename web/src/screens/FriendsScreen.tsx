import { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { useAppStore } from '../stores/useAppStore';
import { friendsApi, type FriendsList, type SearchResult, type ActionResult } from '../engine/friendsClient';
import { GameButton, RoundButton } from '../components/ui/GameButton';
import { PaintedIcon } from '../components/ui/PaintedIcon';
import { ParchmentSheet } from '../components/ui/Surfaces';
import styles from './FriendsScreen.module.css';

type Tab = 'friends' | 'requests' | 'search' | 'me';
type Data = Extract<FriendsList, { ok: true }>;
type Confirm = { kind: 'remove' | 'block'; userId: string; name: string };

const RESET_NOTE = 'アカウントを作り直しました。以前のフレンドは引き継がれません';
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** フレンド画面：一覧・申請・探す・自分のコード（ホームから開くモーダル） */
export function FriendsScreen({ onClose }: { onClose: () => void }) {
  const { playerName, onlineServerUrl } = useAppStore();
  const s = onlineServerUrl;
  const [tab, setTab] = useState<Tab>('friends');
  const [data, setData] = useState<Data | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [codeInput, setCodeInput] = useState('');
  const [resetNotice, setResetNotice] = useState(false);
  const aliveRef = useRef(true);
  const busyRef = useRef(false);
  const searchSeqRef = useRef(0);
  const reloadSeqRef = useRef(0);
  /** 最後に検索した名前（再取得には入力欄の今の値ではなくこれを使う） */
  const lastQRef = useRef<string | null>(null);
  const flagReset = (r: { identityReset?: boolean }) => {
    if (r.identityReset) setResetNotice(true);
  };

  const reload = useCallback(async () => {
    const seq = ++reloadSeqRef.current;
    try {
      const r = await friendsApi.list(s, playerName);
      if (!aliveRef.current || seq !== reloadSeqRef.current) return; // 古い応答は捨てる
      if (r.identityReset) setResetNotice(true);
      if (r.ok) {
        setData(r);
        setLoadError(null);
      } else setLoadError(r.reason);
    } catch (e) {
      if (aliveRef.current && seq === reloadSeqRef.current) setLoadError(errText(e));
    }
  }, [s, playerName]);

  const loadCode = useCallback(async () => {
    setCodeError(null);
    try {
      const r = await friendsApi.code(s, playerName);
      if (!aliveRef.current) return;
      flagReset(r);
      if (r.ok) setCode(r.code);
      else setCodeError(r.reason);
    } catch (e) {
      if (aliveRef.current) setCodeError(errText(e));
    }
  }, [s, playerName]);

  useEffect(() => {
    aliveRef.current = true;
    void reload();
    void loadCode();
    return () => {
      aliveRef.current = false;
    };
    // 開いたときに1回だけ
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 操作を1つ実行し、断られたら reason を出し、あとで一覧を取り直す */
  const act = async (
    fn: () => Promise<ActionResult>,
    okNote: string | ((r: ActionResult) => string),
    after?: () => void,
  ) => {
    if (busyRef.current) return; // 二重押しは state の反映前でも ref で止める
    busyRef.current = true;
    setBusy(true);
    setNote(null);
    try {
      const r = await fn();
      if (!aliveRef.current) return;
      flagReset(r);
      setNote(r.ok ? (typeof okNote === 'function' ? okNote(r) : okNote) : r.reason);
      if (r.ok) after?.();
      await reload();
    } catch (e) {
      if (aliveRef.current) setNote(errText(e));
    } finally {
      busyRef.current = false;
      if (aliveRef.current) setBusy(false);
    }
  };

  /** 名前で検索する。clearNote=false は再取得用（直前の成功メッセージを消さない） */
  const doSearch = async (q: string, clearNote = true) => {
    const seq = ++searchSeqRef.current;
    lastQRef.current = q;
    setSearching(true);
    if (clearNote) setNote(null);
    try {
      const r = await friendsApi.search(s, playerName, q);
      if (!aliveRef.current || seq !== searchSeqRef.current) return; // 古い応答は捨てる
      flagReset(r);
      if (r.ok) setResults(r.results);
      else {
        setResults(null);
        setNote(r.reason);
      }
    } catch (e) {
      if (aliveRef.current && seq === searchSeqRef.current) setNote(errText(e));
    } finally {
      if (aliveRef.current && seq === searchSeqRef.current) setSearching(false);
    }
  };

  const submitSearch = () => {
    const q = query.trim();
    // クライアントは UTF-16 単位で数える（サーバーは文字数。絵文字などはサーバー側でさらに通る）
    if (q.length < 1 || q.length > 16) {
      setNote('名前は1〜16文字で入れてください');
      return;
    }
    void doSearch(q);
  };

  const refreshSearch = () => {
    if (results && lastQRef.current !== null) void doSearch(lastQRef.current, false);
  };

  const sendRequest = (r: SearchResult) =>
    act(
      () => friendsApi.request(s, playerName, { targetId: r.userId }),
      (res) =>
        res.ok && res.state === 'accepted' ? `${r.name}さんとフレンドになりました` : `${r.name}さんに申請しました`,
      refreshSearch,
    );

  const sendByCode = () => {
    const c = codeInput.trim();
    if (!c) {
      setNote('フレンドコードを入れてください');
      return;
    }
    void act(
      () => friendsApi.request(s, playerName, { code: c }),
      (res) => (res.ok && res.state === 'accepted' ? 'フレンドになりました' : '申請を送りました'),
      () => setCodeInput(''),
    );
  };

  const copyCode = async () => {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setNote(null);
      window.setTimeout(() => aliveRef.current && setCopied(false), 2000);
    } catch {
      setNote(`コピーできませんでした。コードは ${code} です`);
    }
  };

  const runConfirm = () => {
    if (!confirm) return;
    const c = confirm;
    setConfirm(null);
    void act(
      () =>
        c.kind === 'remove' ? friendsApi.remove(s, playerName, c.userId) : friendsApi.block(s, playerName, c.userId),
      c.kind === 'remove' ? `${c.name}さんをフレンドから外しました` : `${c.name}さんをブロックしました`,
      refreshSearch,
    );
  };

  const incomingCount = data?.incoming.length ?? 0;
  const tabs: Array<{ id: Tab; label: string }> = [
    { id: 'friends', label: 'フレンド' },
    {
      id: 'requests',
      label: incomingCount ? `申請(${incomingCount})` : '申請',
    },
    { id: 'search', label: '探す' },
    { id: 'me', label: 'コード' },
  ];

  const status = (r: SearchResult) =>
    r.isFriend ? (
      <span className={styles.badge}>フレンド</span>
    ) : r.request === 'outgoing' ? (
      <span className={styles.badge}>申請中</span>
    ) : r.request === 'incoming' ? (
      <GameButton size="sm" variant="primary-gold" disabled={busy || searching} onClick={() => void sendRequest(r)}>
        承認
      </GameButton>
    ) : (
      <GameButton size="sm" variant="primary-gold" disabled={busy || searching} onClick={() => void sendRequest(r)}>
        申請
      </GameButton>
    );

  return (
    <motion.div
      className={styles.backdrop}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onClick={onClose}
    >
      <motion.div
        initial={{ y: 60, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ type: 'spring', stiffness: 360, damping: 30 }}
        onClick={(e) => e.stopPropagation()}
        className={styles.wrap}
      >
        <ParchmentSheet className={styles.sheet}>
          <div className={styles.header}>
            <h2 className={styles.title}>フレンド</h2>
            <RoundButton onClick={onClose} aria-label="閉じる">
              <PaintedIcon name="close" size={18} />
            </RoundButton>
          </div>

          <div className={styles.tabs} role="tablist">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                className={`${styles.tab} ${tab === t.id ? styles.tabActive : ''}`}
                onClick={() => {
                  setTab(t.id);
                  setNote(null);
                  setConfirm(null);
                }}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className={styles.scroll}>
            {resetNotice && (
              <p className={styles.note} role="status">
                {RESET_NOTE}
              </p>
            )}

            {note && (
              <p className={styles.note} role="status">
                {note}
              </p>
            )}

            {confirm && (
              <div className={styles.confirm} role="alertdialog">
                <p>
                  {confirm.kind === 'remove'
                    ? `${confirm.name}さんをフレンドから外します。よろしいですか？`
                    : `${confirm.name}さんをブロックします。フレンド・申請も消えます。よろしいですか？`}
                </p>
                <div className={styles.row}>
                  <GameButton size="sm" variant="normal-stone" onClick={() => setConfirm(null)}>
                    やめる
                  </GameButton>
                  <GameButton size="sm" variant="danger-ruby" disabled={busy} onClick={runConfirm}>
                    {confirm.kind === 'remove' ? '外す' : 'ブロックする'}
                  </GameButton>
                </div>
              </div>
            )}

            {!data && !loadError ? (
              <p className={styles.empty}>読み込み中…</p>
            ) : loadError && !data ? (
              <div className={styles.errorBox}>
                <p>{loadError}</p>
                <GameButton size="sm" variant="normal-stone" onClick={() => void reload()}>
                  もう一度読み込む
                </GameButton>
              </div>
            ) : data ? (
              <>
                {loadError && <p className={styles.note}>{loadError}</p>}

                {tab === 'friends' && (
                  <ul className={styles.list}>
                    {data.friends.length === 0 && (
                      <li className={styles.empty}>まだフレンドがいません。「探す」か「コード」から申請できます</li>
                    )}
                    {data.friends.map((f) => (
                      <li key={f.userId} className={styles.item}>
                        <span className={styles.name}>{f.name}</span>
                        <GameButton
                          size="sm"
                          variant="normal-stone"
                          disabled={busy}
                          onClick={() =>
                            setConfirm({
                              kind: 'remove',
                              userId: f.userId,
                              name: f.name,
                            })
                          }
                        >
                          解除
                        </GameButton>
                        <GameButton
                          size="sm"
                          variant="danger-ruby"
                          disabled={busy}
                          onClick={() =>
                            setConfirm({
                              kind: 'block',
                              userId: f.userId,
                              name: f.name,
                            })
                          }
                        >
                          ブロック
                        </GameButton>
                      </li>
                    ))}
                  </ul>
                )}

                {tab === 'requests' && (
                  <>
                    <h3 className={styles.sub}>届いた申請</h3>
                    <ul className={styles.list}>
                      {data.incoming.length === 0 && <li className={styles.empty}>届いた申請はありません</li>}
                      {data.incoming.map((r) => (
                        <li key={r.userId} className={styles.item}>
                          <span className={styles.name}>{r.name}</span>
                          <GameButton
                            size="sm"
                            variant="primary-gold"
                            disabled={busy}
                            onClick={() =>
                              void act(
                                () => friendsApi.respond(s, playerName, r.userId, true),
                                `${r.name}さんとフレンドになりました`,
                              )
                            }
                          >
                            承認
                          </GameButton>
                          <GameButton
                            size="sm"
                            variant="normal-stone"
                            disabled={busy}
                            onClick={() =>
                              void act(
                                () => friendsApi.respond(s, playerName, r.userId, false),
                                `${r.name}さんの申請を断りました`,
                              )
                            }
                          >
                            拒否
                          </GameButton>
                        </li>
                      ))}
                    </ul>
                    <h3 className={styles.sub}>送った申請</h3>
                    <ul className={styles.list}>
                      {data.outgoing.length === 0 && <li className={styles.empty}>送った申請はありません</li>}
                      {data.outgoing.map((r) => (
                        <li key={r.userId} className={styles.item}>
                          <span className={styles.name}>{r.name}</span>
                          <GameButton
                            size="sm"
                            variant="normal-stone"
                            disabled={busy}
                            onClick={() =>
                              void act(() => friendsApi.cancel(s, playerName, r.userId), '申請を取り消しました')
                            }
                          >
                            取り消す
                          </GameButton>
                        </li>
                      ))}
                    </ul>
                  </>
                )}

                {tab === 'search' && (
                  <>
                    <form
                      className={styles.row}
                      onSubmit={(e) => {
                        e.preventDefault();
                        submitSearch();
                      }}
                    >
                      <input
                        className={styles.input}
                        value={query}
                        maxLength={16}
                        placeholder="名前で探す（1〜16文字）"
                        aria-label="名前で探す"
                        onChange={(e) => setQuery(e.target.value)}
                      />
                      <GameButton
                        size="sm"
                        variant="primary-gold"
                        type="submit"
                        disabled={searching || query.trim().length === 0}
                      >
                        {searching ? '検索中…' : '探す'}
                      </GameButton>
                    </form>
                    {query.trim().length === 0 && <p className={styles.hint}>名前を入れると「探す」が押せます</p>}
                    {results && (busy || searching) && (
                      <p className={styles.hint}>処理中は押せません。少し待ってください</p>
                    )}
                    {results && (
                      <ul className={styles.list}>
                        {results.length === 0 && <li className={styles.empty}>見つかりませんでした</li>}
                        {results.map((r) => (
                          <li key={r.userId} className={styles.item}>
                            <span className={styles.name}>{r.name}</span>
                            {status(r)}
                          </li>
                        ))}
                      </ul>
                    )}
                    <h3 className={styles.sub}>フレンドコードで申請</h3>
                    <form
                      className={styles.row}
                      onSubmit={(e) => {
                        e.preventDefault();
                        sendByCode();
                      }}
                    >
                      <input
                        className={styles.input}
                        value={codeInput}
                        maxLength={32}
                        placeholder="フレンドコード"
                        aria-label="フレンドコード"
                        autoCapitalize="characters"
                        onChange={(e) => setCodeInput(e.target.value)}
                      />
                      <GameButton
                        size="sm"
                        variant="primary-gold"
                        type="submit"
                        disabled={busy || codeInput.trim().length === 0}
                      >
                        申請
                      </GameButton>
                    </form>
                  </>
                )}

                {tab === 'me' && (
                  <>
                    <div className={styles.codeBox}>
                      <span className={styles.hint}>あなたのフレンドコード</span>
                      <strong className={styles.code}>{code ?? (codeError ? '—' : '読み込み中…')}</strong>
                      {codeError && <span className={styles.note}>{codeError}</span>}
                      {codeError && !code && (
                        <GameButton size="sm" variant="normal-stone" onClick={() => void loadCode()}>
                          もう一度
                        </GameButton>
                      )}
                      <GameButton size="sm" variant="primary-gold" disabled={!code} onClick={() => void copyCode()}>
                        {copied ? 'コピーしました' : 'コピー'}
                      </GameButton>
                      <span className={styles.hint}>
                        相手に教えると、検索しなくても申請してもらえます（ずっと変わりません）
                      </span>
                    </div>
                    <h3 className={styles.sub}>ブロック中</h3>
                    <ul className={styles.list}>
                      {data.blocked.length === 0 && <li className={styles.empty}>ブロックしている人はいません</li>}
                      {data.blocked.map((b) => (
                        <li key={b.userId} className={styles.item}>
                          <span className={styles.name}>{b.name}</span>
                          <GameButton
                            size="sm"
                            variant="normal-stone"
                            disabled={busy}
                            onClick={() =>
                              void act(
                                () => friendsApi.unblock(s, playerName, b.userId),
                                `${b.name}さんのブロックを解除しました`,
                              )
                            }
                          >
                            解除
                          </GameButton>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </>
            ) : null}
          </div>
        </ParchmentSheet>
      </motion.div>
    </motion.div>
  );
}
