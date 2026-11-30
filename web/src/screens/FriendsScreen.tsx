import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStore } from '../stores/useAppStore';
import { friendsApi, type FriendLists, type SearchResult } from '../engine/friendsClient';
import { GameButton } from '../components/ui/GameButton';
import { ParchmentSheet } from '../components/ui/Surfaces';
import { PaintedIcon } from '../components/ui/PaintedIcon';
import styles from './FriendsScreen.module.css';

const EMPTY: FriendLists = { friends: [], incoming: [], outgoing: [], blocked: [] };

/** 同じ操作を2回押して確定する（解除・ブロックの押し間違い防止） */
type Confirm = { kind: 'remove' | 'block'; id: string } | null;

export function FriendsScreen({ onBack }: { onBack: () => void }) {
  const { onlineServerUrl, playerName } = useAppStore();
  const server = onlineServerUrl || undefined;

  const [lists, setLists] = useState<FriendLists>(EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [myCode, setMyCode] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [codeInput, setCodeInput] = useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[] | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const say = (text: string, bad = false) => setNote({ text, bad });

  const reload = useCallback(async () => {
    const r = await friendsApi.list(server, playerName);
    if (!alive.current) return;
    if (r.ok) {
      setLists({
        friends: r.friends ?? [],
        incoming: r.incoming ?? [],
        outgoing: r.outgoing ?? [],
        blocked: r.blocked ?? [],
      });
    } else {
      setNote({ text: r.reason || 'フレンドの一覧を読み込めませんでした', bad: true });
    }
    setLoaded(true);
  }, [server, playerName]);

  useEffect(() => {
    void reload();
    void friendsApi.code(server, playerName).then((r) => {
      if (alive.current && r.ok && r.code) setMyCode(r.code);
    });
  }, [reload, server, playerName]);

  /** 操作を1つ実行して、結果の文を出し、一覧を読み直す */
  const act = async (fn: () => Promise<{ ok: boolean; reason?: string }>, okText: string, refreshSearch = false) => {
    if (busy) return;
    setBusy(true);
    setConfirm(null);
    const r = await fn();
    if (!alive.current) return;
    say(r.ok ? okText : r.reason || 'うまくいきませんでした', !r.ok);
    await reload();
    if (refreshSearch && query.trim()) await runSearch(query);
    if (alive.current) setBusy(false);
  };

  const runSearch = async (q: string) => {
    const r = await friendsApi.search(server, playerName, q.trim());
    if (!alive.current) return;
    if (r.ok) setResults(r.results ?? []);
    else say(r.reason || '検索できませんでした', true);
  };

  const onSearch = async () => {
    const q = query.trim();
    if (!q || busy) return;
    if (q.length > 16) {
      say('検索は16文字までです', true);
      return;
    }
    setBusy(true);
    setNote(null);
    await runSearch(q);
    if (alive.current) setBusy(false);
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
    if (code.length < 10) {
      say('フレンドコードは10文字です', true);
      return;
    }
    void (async () => {
      if (busy) return;
      setBusy(true);
      const r = await friendsApi.request(server, playerName, { code });
      if (!alive.current) return;
      if (r.ok) {
        say(r.state === 'accepted' ? 'フレンドになりました' : '申請を送りました');
        setCodeInput('');
      } else {
        say(r.reason || '申請できませんでした', true);
      }
      await reload();
      if (alive.current) setBusy(false);
    })();
  };

  const requestTo = (r: SearchResult) =>
    act(
      async () => {
        const res = await friendsApi.request(server, playerName, { targetId: r.userId });
        return res;
      },
      `${r.name} さんに申請しました`,
      true
    );

  const ask = (kind: 'remove' | 'block', id: string, run: () => void) => {
    if (confirm && confirm.kind === kind && confirm.id === id) run();
    else setConfirm({ kind, id });
  };
  const isAsking = (kind: 'remove' | 'block', id: string) => confirm?.kind === kind && confirm.id === id;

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
            <span className={styles.myCode} data-testid="my-code">
              {myCode ?? '…'}
            </span>
            <GameButton size="sm" variant="primary-gold" disabled={!myCode} onClick={() => void copyCode()}>
              コピー
            </GameButton>
          </div>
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
              maxLength={16}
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
              maxLength={16}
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
                  onClick={() => void act(() => friendsApi.respond(server, playerName, r.userId, true), `${r.name} さんとフレンドになりました`, true)}
                >
                  承認
                </GameButton>
              ) : (
                <GameButton size="sm" variant="primary-gold" disabled={busy} onClick={() => void requestTo(r)}>
                  申請
                </GameButton>
              )}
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
              </div>
            ))}
          </ParchmentSheet>
        </div>
      )}

      <div className={styles.group}>
        <div className={styles.sectionPill}>フレンド（{lists.friends.length}/50）</div>
        <ParchmentSheet className={styles.sheet}>
          {!loaded && <div className={styles.empty}>読み込み中…</div>}
          {loaded && lists.friends.length === 0 && <div className={styles.empty}>まだフレンドがいません。コードを伝えるか、名前で探してみましょう。</div>}
          {lists.friends.map((f) => (
            <div key={f.userId} className={styles.row} data-testid="friend-row">
              <PaintedIcon name="friend" size={22} />
              <span className={styles.name}>{f.name}</span>
              <GameButton
                size="sm"
                variant="normal-stone"
                disabled={busy}
                onClick={() =>
                  ask('remove', f.userId, () => void act(() => friendsApi.remove(server, playerName, f.userId), `${f.name} さんをフレンドから外しました`))
                }
              >
                {isAsking('remove', f.userId) ? '本当に外す' : '解除'}
              </GameButton>
              <GameButton
                size="sm"
                variant="danger-ruby"
                disabled={busy}
                onClick={() =>
                  ask('block', f.userId, () => void act(() => friendsApi.block(server, playerName, f.userId), `${f.name} さんをブロックしました`))
                }
              >
                {isAsking('block', f.userId) ? '本当に' : 'ブロック'}
              </GameButton>
            </div>
          ))}
        </ParchmentSheet>
      </div>

      {lists.outgoing.length > 0 && (
        <div className={styles.group}>
          <div className={styles.sectionPill}>送った申請（{lists.outgoing.length}/20）</div>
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
