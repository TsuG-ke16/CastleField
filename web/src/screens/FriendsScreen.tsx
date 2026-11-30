import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStore } from '../stores/useAppStore';
import { friendsApi, MAX_FRIENDS, MAX_OUTGOING, type FriendLists, type SearchResult } from '../engine/friendsClient';
import { GameButton } from '../components/ui/GameButton';
import { ParchmentSheet } from '../components/ui/Surfaces';
import { PaintedIcon } from '../components/ui/PaintedIcon';
import styles from './FriendsScreen.module.css';

const EMPTY: FriendLists = { friends: [], incoming: [], outgoing: [], blocked: [] };
const CONFIRM_MS = 3000;

type Reply = { ok: boolean; reason?: string };

export function FriendsScreen({ onBack }: { onBack: () => void }) {
  const { onlineServerUrl, playerName } = useAppStore();
  const server = onlineServerUrl || undefined;

  const [lists, setLists] = useState<FriendLists>(EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [myCode, setMyCode] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [codeInput, setCodeInput] = useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[] | null>(null);
  /** 2回押しの確認中のボタン（"種類:行の場所:相手のID"）。約3秒で元に戻る */
  const [confirmKey, setConfirmKey] = useState<string | null>(null);

  const alive = useRef(true);
  const busyRef = useRef(false);
  const reloadSeq = useRef(0);
  const searchSeq = useRef(0);
  const lastQuery = useRef('');

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!confirmKey) return;
    const t = window.setTimeout(() => setConfirmKey(null), CONFIRM_MS);
    return () => window.clearTimeout(t);
  }, [confirmKey]);

  const say = (text: string, bad = false) => setNote({ text, bad });

  const reload = useCallback(async () => {
    const seq = ++reloadSeq.current;
    const r = await friendsApi.list(server, playerName);
    if (!alive.current || seq !== reloadSeq.current) return;
    if (r.ok) {
      setLists({
        friends: r.friends ?? [],
        incoming: r.incoming ?? [],
        outgoing: r.outgoing ?? [],
        blocked: r.blocked ?? [],
      });
      setLoadError(null);
    } else {
      setLoadError(r.reason || 'フレンドの一覧を読み込めませんでした');
    }
    setLoaded(true);
  }, [server, playerName]);

  const loadCode = useCallback(async () => {
    setCodeError(null);
    const r = await friendsApi.code(server, playerName);
    if (!alive.current) return;
    if (r.ok && r.code) setMyCode(r.code);
    else setCodeError(r.reason || 'フレンドコードを取得できませんでした');
  }, [server, playerName]);

  useEffect(() => {
    void reload();
    void loadCode();
  }, [reload, loadCode]);

  const runSearch = useCallback(
    async (q: string) => {
      const seq = ++searchSeq.current;
      const r = await friendsApi.search(server, playerName, q);
      if (!alive.current || seq !== searchSeq.current) return;
      if (r.ok) setResults(r.results ?? []);
      else say(r.reason || '検索できませんでした', true);
    },
    [server, playerName]
  );

  /** 操作を1つ実行する。二重送信は入口で止め、終わったら一覧と検索結果を読み直す */
  const act = async (fn: () => Promise<Reply>, okText: string | ((r: Reply) => string), okExtra?: () => void) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setConfirmKey(null);
    try {
      const r = await fn();
      if (!alive.current) return;
      if (r.ok) {
        say(typeof okText === 'function' ? okText(r) : okText);
        okExtra?.();
      } else {
        say(r.reason || 'うまくいきませんでした', true);
      }
      await Promise.all([reload(), lastQuery.current ? runSearch(lastQuery.current) : Promise.resolve()]);
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(false);
    }
  };

  const onSearch = async () => {
    const q = query.trim();
    if (!q || busyRef.current) return;
    if ([...q].length > 16) {
      say('検索は16文字までです', true);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setNote(null);
    setConfirmKey(null);
    lastQuery.current = q;
    try {
      await runSearch(q);
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(false);
    }
  };

  const copyCode = async () => {
    if (!myCode) return;
    try {
      await navigator.clipboard.writeText(myCode);
      say('フレンドコードをコピーしました');
    } catch {
      say('コピーできませんでした。コードを長押ししてコピーしてください', true);
    }
  };

  const sendByCode = () => {
    const code = codeInput.replace(/[^a-zA-Z0-9]/g, '');
    if (code.length !== 10) {
      say('フレンドコードは10文字です（記号は入れなくてかまいません）', true);
      return;
    }
    void act(
      () => friendsApi.request(server, playerName, { code }),
      (r) => ((r as { state?: string }).state === 'accepted' ? 'フレンドになりました' : '申請を送りました'),
      () => setCodeInput('')
    );
  };

  const requestTo = (r: SearchResult) =>
    act(() => friendsApi.request(server, playerName, { targetId: r.userId }), `${r.name} さんに申請しました`);

  /** 2回押しで確定する。1回目は確認の表示にして、約3秒で戻る */
  const ask = (key: string, run: () => void) => {
    if (confirmKey === key) run();
    else setConfirmKey(key);
  };
  const blockButton = (where: string, id: string, name: string) => {
    const key = `block:${where}:${id}`;
    return (
      <GameButton
        size="sm"
        variant="danger-ruby"
        disabled={busy}
        onClick={() => ask(key, () => void act(() => friendsApi.block(server, playerName, id), `${name} さんをブロックしました`))}
      >
        {confirmKey === key ? 'もう一度押すとブロック' : 'ブロック'}
      </GameButton>
    );
  };

  return (
    <section className={styles.page} aria-label="フレンド">
      <div className={styles.headerRow}>
        <GameButton size="sm" variant="normal-stone" onClick={onBack}>
          ← メニュー
        </GameButton>
        <h1 className={styles.title}>フレンド</h1>
      </div>

      {note && (
        <div className={`${styles.note} ${note.bad ? styles.noteBad : ''}`} role="status">
          {note.text}
        </div>
      )}

      <div className={styles.group}>
        <div className={styles.sectionPill}>自分のフレンドコード</div>
        <ParchmentSheet className={styles.sheet}>
          <div className={styles.codeRow}>
            {codeError ? (
              <>
                <span className={styles.codeFail} data-testid="code-error">
                  取得できませんでした
                </span>
                <GameButton size="sm" variant="primary-gold" onClick={() => void loadCode()}>
                  再読み込み
                </GameButton>
              </>
            ) : (
              <>
                <span className={styles.myCode} data-testid="my-code">
                  {myCode ?? '…'}
                </span>
                <GameButton size="sm" variant="primary-gold" disabled={!myCode} onClick={() => void copyCode()}>
                  コピー
                </GameButton>
              </>
            )}
          </div>
          {codeError && <div className={styles.hint}>{codeError}</div>}
          <div className={styles.hint}>このコードを相手に伝えると、相手から申請してもらえます。</div>
        </ParchmentSheet>
      </div>

      <div className={styles.group}>
        <div className={styles.sectionPill}>コードで申請・名前で探す</div>
        <ParchmentSheet className={styles.sheet}>
          <div className={styles.inputRow}>
            <input
              className={styles.input}
              placeholder="相手のフレンドコード（10文字）"
              aria-label="相手のフレンドコード"
              value={codeInput}
              maxLength={24}
              onChange={(e) => setCodeInput(e.target.value)}
            />
            <GameButton size="sm" variant="primary-gold" disabled={busy || !codeInput.trim()} onClick={sendByCode}>
              申請
            </GameButton>
          </div>
          <div className={styles.inputRow}>
            <input
              className={styles.input}
              placeholder="名前・コードで探す"
              aria-label="名前かコードで探す"
              value={query}
              maxLength={32}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void onSearch();
              }}
            />
            <GameButton size="sm" variant="normal-stone" disabled={busy || !query.trim()} onClick={() => void onSearch()}>
              検索
            </GameButton>
          </div>
          {results && results.length === 0 && <div className={styles.empty}>見つかりませんでした</div>}
          {results?.map((r) => (
            <div key={r.userId} className={styles.row} data-testid="search-row">
              <span className={styles.name}>{r.name}</span>
              {r.isFriend ? (
                <span className={styles.tag}>フレンド</span>
              ) : r.request === 'outgoing' ? (
                <span className={styles.tag}>申請中</span>
              ) : r.request === 'incoming' ? (
                <GameButton
                  size="sm"
                  variant="primary-gold"
                  disabled={busy}
                  onClick={() => void act(() => friendsApi.respond(server, playerName, r.userId, true), `${r.name} さんとフレンドになりました`)}
                >
                  承認
                </GameButton>
              ) : (
                <GameButton size="sm" variant="primary-gold" disabled={busy} onClick={() => void requestTo(r)}>
                  申請
                </GameButton>
              )}
              {blockButton('search', r.userId, r.name)}
            </div>
          ))}
        </ParchmentSheet>
      </div>

      {lists.incoming.length > 0 && (
        <div className={styles.group}>
          <div className={styles.sectionPill}>届いている申請（{lists.incoming.length}）</div>
          <ParchmentSheet className={styles.sheet}>
            {lists.incoming.map((r) => (
              <div key={r.userId} className={styles.row} data-testid="incoming-row">
                <span className={styles.name}>{r.name}</span>
                <GameButton
                  size="sm"
                  variant="primary-gold"
                  disabled={busy}
                  onClick={() => void act(() => friendsApi.respond(server, playerName, r.userId, true), `${r.name} さんとフレンドになりました`)}
                >
                  承認
                </GameButton>
                <GameButton
                  size="sm"
                  variant="normal-stone"
                  disabled={busy}
                  onClick={() => void act(() => friendsApi.respond(server, playerName, r.userId, false), '申請を断りました')}
                >
                  断る
                </GameButton>
                {blockButton('incoming', r.userId, r.name)}
              </div>
            ))}
          </ParchmentSheet>
        </div>
      )}

      <div className={styles.group}>
        <div className={styles.sectionPill}>フレンド（{lists.friends.length}/{MAX_FRIENDS}）</div>
        <ParchmentSheet className={styles.sheet}>
          {!loaded && <div className={styles.empty}>読み込み中…</div>}
          {loadError && (
            <div className={styles.row} data-testid="load-error">
              <span className={styles.name} style={{ whiteSpace: 'normal' }}>読み込めませんでした</span>
              <GameButton size="sm" variant="primary-gold" onClick={() => void reload()}>
                再試行
              </GameButton>
            </div>
          )}
          {loadError && <div className={styles.hint}>{loadError}</div>}
          {loaded && !loadError && lists.friends.length === 0 && <div className={styles.empty}>まだフレンドがいません。コードを伝えるか、名前で探してみましょう。</div>}
          {lists.friends.map((f) => (
            <div key={f.userId} className={styles.row} data-testid="friend-row">
              <PaintedIcon name="friend" size={22} />
              <span className={styles.name}>{f.name}</span>
              <GameButton
                size="sm"
                variant="normal-stone"
                disabled={busy}
                onClick={() =>
                  ask(`remove:friend:${f.userId}`, () => void act(() => friendsApi.remove(server, playerName, f.userId), `${f.name} さんをフレンドから外しました`))
                }
              >
                {confirmKey === `remove:friend:${f.userId}` ? 'もう一度押すと外す' : '解除'}
              </GameButton>
              {blockButton('friend', f.userId, f.name)}
            </div>
          ))}
        </ParchmentSheet>
      </div>

      {lists.outgoing.length > 0 && (
        <div className={styles.group}>
          <div className={styles.sectionPill}>送った申請（{lists.outgoing.length}/{MAX_OUTGOING}）</div>
          <ParchmentSheet className={styles.sheet}>
            {lists.outgoing.map((r) => (
              <div key={r.userId} className={styles.row} data-testid="outgoing-row">
                <span className={styles.name}>{r.name}</span>
                <span className={styles.tag}>返事待ち</span>
                <GameButton
                  size="sm"
                  variant="normal-stone"
                  disabled={busy}
                  onClick={() => void act(() => friendsApi.cancel(server, playerName, r.userId), '申請を取り消しました')}
                >
                  取り消す
                </GameButton>
              </div>
            ))}
          </ParchmentSheet>
        </div>
      )}

      {lists.blocked.length > 0 && (
        <div className={styles.group}>
          <div className={styles.sectionPill}>ブロック中（{lists.blocked.length}）</div>
          <ParchmentSheet className={styles.sheet}>
            {lists.blocked.map((b) => (
              <div key={b.userId} className={styles.row} data-testid="blocked-row">
                <span className={styles.name}>{b.name}</span>
                <GameButton
                  size="sm"
                  variant="normal-stone"
                  disabled={busy}
                  onClick={() => void act(() => friendsApi.unblock(server, playerName, b.userId), `${b.name} さんのブロックを解除しました`)}
                >
                  解除
                </GameButton>
              </div>
            ))}
          </ParchmentSheet>
        </div>
      )}
    </section>
  );
}
