// メニューの「アカウント」。自分のプロフィール・公開設定・データの書き出し・アカウントの削除。
// 他人のプロフィールを見るシート（ProfileSheet）もここにある（フレンド画面から開く）。
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAppStore } from '../../stores/useAppStore';
import { GameButton } from '../../components/ui/GameButton';
import { ParchmentSheet } from '../../components/ui/Surfaces';
import { FramedAvatar } from '../../components/ui/FramedAvatar';
import { loadIdentity } from '../../engine/rankedClient';
import {
  STALE_STATUS,
  accountApi,
  exportFileName,
  loadProfileConfig,
  type Privacy,
  type ProfileConfig,
  type ProfileView,
} from '../../engine/accountClient';
import styles from '../MenuScreen.module.css';
import ap from './AccountPanel.module.css';

const PRIVACY_LABELS: Record<string, string> = {
  stats: '戦績',
  history: '対戦履歴',
  decks: '使用デッキ',
  ranking: 'ランキングの名前',
};
const LEVEL_LABELS: Record<string, string> = { public: 'だれでも', friends: 'フレンドだけ', private: '自分だけ' };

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

/** プロフィールの表示（自分用・他人用で共有） */
export function ProfileCard({ profile }: { profile: ProfileView }) {
  const rank = profile.rank;
  return (
    <div className={ap.col}>
      <div className={ap.profileRow}>
        {profile.avatar ? (
          <span style={{ padding: profile.iconFrame ? 10 : 0, flexShrink: 0 }}>
            <FramedAvatar
              cardType={profile.avatar}
              frameId={profile.iconFrame}
              size={56}
              alt=""
              style={{ borderRadius: '50%', border: '2px solid #4a2e1a', background: '#fffaf0' }}
            />
          </span>
        ) : null}
        <div style={{ minWidth: 0, flex: 1 }}>
          {/* 名前は人が入れた文字列。React の文字として出す */}
          <div className={ap.name}>{profile.name}</div>
          <div className={ap.muted}>
            {rank ? `${rank.divisionLabel}・${rank.rp}RP` : 'ランク未参加'}
            {profile.isFriend ? '・フレンド' : ''}
          </div>
        </div>
      </div>
      <div className={ap.statRow}>
        {profile.stats ? (
          <>
            <span className={`${ap.stat} tabular`}>
              <span className={ap.statValue}>{profile.stats.matches}</span>試合
            </span>
            <span className={`${ap.stat} tabular`}>
              <span className={ap.statValue}>{profile.stats.wins}</span>勝
            </span>
          </>
        ) : (
          <span className={ap.stat}>戦績：非公開</span>
        )}
      </div>
    </div>
  );
}

/** 他人（フレンド）のプロフィールをシートで見る。余白・Esc・「とじる」で閉じる */
export function ProfileSheet({ targetId, onClose }: { targetId: string; onClose: () => void }) {
  const { onlineServerUrl, playerName } = useAppStore();
  const [profile, setProfile] = useState<ProfileView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const focusRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // 開く相手が変わったら、前の人の表示を消して読み直す
    setProfile(null);
    setError(null);
    let alive = true;
    accountApi
      .viewOther(onlineServerUrl, playerName, targetId)
      .then((r) => {
        if (!alive) return;
        if (r.ok) setProfile(r.profile);
        else setError(r.reason);
      })
      .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [onlineServerUrl, playerName, targetId]);

  useEffect(() => {
    focusRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // 画面の下のタブより前に出すため、body に出す
  return createPortal(
    <div
      className={ap.backdrop}
      role="dialog"
      aria-modal="true"
      aria-label="プロフィール"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <ParchmentSheet className={ap.sheet}>
        <div className={ap.col} ref={focusRef} tabIndex={-1} style={{ outline: 'none' }}>
          {profile ? <ProfileCard profile={profile} /> : <div className={ap.muted}>{error || '読み込み中…'}</div>}
          <GameButton size="sm" variant="normal-stone" onClick={onClose}>
            とじる
          </GameButton>
        </div>
      </ParchmentSheet>
    </div>,
    document.body
  );
}

export function AccountPanel({ onBack, onDeleted }: { onBack: () => void; onDeleted: () => void }) {
  const { onlineServerUrl, forgetServerAccount } = useAppStore();
  const [hasAccount, setHasAccount] = useState(() => loadIdentity(onlineServerUrl) !== null);
  const [profile, setProfile] = useState<ProfileView | null>(null);
  const [config, setConfig] = useState<ProfileConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [privacy, setPrivacy] = useState<Privacy | null>(null);
  const [loading, setLoading] = useState(hasAccount);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [armedDelete, setArmedDelete] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // 消す確認は5秒で元に戻す（押しっぱなしの画面を残さない）
  useEffect(() => {
    if (!armedDelete) return;
    const t = window.setTimeout(() => setArmedDelete(false), 5000);
    return () => window.clearTimeout(t);
  }, [armedDelete]);

  const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

  /** 失敗の返事を画面に出す。403 は「この端末の登録がもう使えない」 */
  const fail = (r: { reason: string; status?: number }) => {
    if (r.status === STALE_STATUS) setStale(true);
    else setNote(r.reason);
  };

  const loadConfig = useCallback(async () => {
    setConfigError(null);
    try {
      const cfg = await loadProfileConfig();
      if (mounted.current) setConfig(cfg);
    } catch (e) {
      if (mounted.current) setConfigError(errorText(e));
    }
  }, []);

  const loadProfile = useCallback(async () => {
    setLoading(true);
    try {
      const r = await accountApi.view(onlineServerUrl);
      if (!mounted.current) return;
      if (r.ok) {
        setProfile(r.profile);
        setPrivacy(r.profile.privacy ?? null);
      } else fail(r);
    } catch (e) {
      if (mounted.current) setNote(errorText(e));
    }
    if (mounted.current) setLoading(false);
  }, [onlineServerUrl]);

  useEffect(() => {
    if (!hasAccount) return;
    void loadConfig();
    void loadProfile();
  }, [hasAccount, loadConfig, loadProfile]);

  const changePrivacy = async (key: string, level: string) => {
    if (busy || !privacy || privacy[key] === level) return;
    const before = privacy;
    setBusy(true);
    setPrivacy({ ...privacy, [key]: level });
    try {
      const r = await accountApi.setPrivacy(onlineServerUrl, { [key]: level });
      if (!mounted.current) return;
      if (r.ok) {
        setPrivacy(r.privacy);
        setNote(`${PRIVACY_LABELS[key] ?? key}を「${LEVEL_LABELS[level] ?? level}」にしました`);
      } else {
        setPrivacy(before);
        fail(r);
      }
    } catch (e) {
      if (mounted.current) {
        setPrivacy(before);
        setNote(errorText(e));
      }
    }
    if (mounted.current) setBusy(false);
  };

  const exportData = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await accountApi.export(onlineServerUrl);
      if (r.ok) {
        const { ok: _ok, ...data } = r;
        void _ok;
        const fileName = exportFileName();
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        if (mounted.current) setNote(`${fileName} を書き出しました`);
      } else if (mounted.current) fail(r);
    } catch (e) {
      if (mounted.current) setNote(errorText(e));
    }
    if (mounted.current) setBusy(false);
  };

  /** この端末のサーバー登録を外す（後始末はストアの1つの操作。画面が閉じていても必ず行う） */
  const forget = () => {
    forgetServerAccount();
    onDeleted();
  };

  const deleteAccount = async () => {
    if (busy) return;
    if (!armedDelete) {
      setArmedDelete(true);
      return;
    }
    setBusy(true);
    setArmedDelete(false);
    try {
      const r = await accountApi.delete(onlineServerUrl);
      if (r.ok) {
        forget(); // 画面が閉じていても後始末はする
        if (mounted.current) {
          setHasAccount(false);
          setProfile(null);
          setPrivacy(null);
          setNote('アカウントを消しました。この端末のゲスト登録も外しました。この端末のお財布（コイン・スキン）は残っています');
        }
      } else if (mounted.current) fail(r);
    } catch (e) {
      if (mounted.current) setNote(errorText(e));
    }
    if (mounted.current) setBusy(false);
  };

  const header = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
      <GameButton size="sm" variant="normal-stone" onClick={onBack}>
        ← メニュー
      </GameButton>
      <h1 style={titleStyle}>アカウント</h1>
    </div>
  );

  const noteBox = note ? (
    <div role="status" className={ap.note}>
      {note}
    </div>
  ) : null;

  if (stale) {
    return (
      <section className={styles.page} aria-label="アカウント">
        {header}
        <ParchmentSheet>
          <div className={ap.col}>
            <div style={{ fontSize: 13, fontWeight: 800, lineHeight: 1.6 }}>
              この端末の登録は使えなくなっています（引き継ぎで別の端末に移したか、サーバーの記録が消えました）
            </div>
            <GameButton size="sm" variant="danger-ruby" onClick={forget}>
              この端末の登録を外す
            </GameButton>
          </div>
        </ParchmentSheet>
      </section>
    );
  }

  if (!hasAccount) {
    return (
      <section className={styles.page} aria-label="アカウント">
        {header}
        {noteBox}
        <ParchmentSheet>
          <div style={{ fontSize: 13, fontWeight: 800, lineHeight: 1.6 }}>
            サーバーのアカウントはまだありません（ランクマッチ・フレンド・サーバー保存を使うとできます）
          </div>
        </ParchmentSheet>
      </section>
    );
  }

  return (
    <section className={styles.page} aria-label="アカウント">
      {header}
      {noteBox}

      <div className={styles.sectionPill}>あなたのプロフィール</div>
      <ParchmentSheet>
        {profile ? (
          <ProfileCard profile={profile} />
        ) : (
          <div className={ap.col}>
            <div className={ap.muted}>{loading ? '読み込み中…' : 'プロフィールを読めませんでした'}</div>
            {!loading && (
              <GameButton size="sm" variant="normal-stone" onClick={loadProfile}>
                もう一度
              </GameButton>
            )}
          </div>
        )}
      </ParchmentSheet>

      {privacy && (
        <>
          <div className={styles.sectionPill}>公開設定</div>
          <ParchmentSheet>
            {config ? (
              <div className={ap.col}>
                {Object.keys(config.defaultPrivacy).map((key) => (
                  <div key={key} className={ap.privRow}>
                    <div style={{ fontSize: 14, fontWeight: 900 }}>{PRIVACY_LABELS[key] ?? key}</div>
                    <div className={ap.segment} role="group" aria-label={PRIVACY_LABELS[key] ?? key}>
                      {config.privacyLevels.map((level) => (
                        <GameButton
                          key={level}
                          size="sm"
                          variant={privacy[key] === level ? 'selected-royal' : 'normal-stone'}
                          disabled={busy}
                          aria-pressed={privacy[key] === level}
                          onClick={() => changePrivacy(key, level)}
                        >
                          {LEVEL_LABELS[level] ?? level}
                        </GameButton>
                      ))}
                    </div>
                  </div>
                ))}
                <div className={ap.muted}>対戦履歴と使用デッキは、いまのサーバーでは記録していないので、だれにも見えません。</div>
              </div>
            ) : (
              <div className={ap.col}>
                <div className={ap.muted}>{configError || '読み込み中…'}</div>
                {configError && (
                  <GameButton size="sm" variant="normal-stone" onClick={loadConfig}>
                    もう一度
                  </GameButton>
                )}
              </div>
            )}
          </ParchmentSheet>
        </>
      )}

      <div className={styles.sectionPill}>データを書き出す</div>
      <ParchmentSheet>
        <div className={ap.col}>
          <div className={ap.muted}>名前・公開設定・お財布・ランク・フレンドの記録をファイルにします。ログイン用の鍵は入りません。</div>
          <GameButton size="sm" variant="primary-gold" disabled={busy} onClick={exportData}>
            書き出す
          </GameButton>
        </div>
      </ParchmentSheet>

      <div className={styles.sectionPill}>アカウントを消す</div>
      <ParchmentSheet>
        <div className={ap.col}>
          <ul className={ap.danger}>
            <li>元に戻せません</li>
            <li>サーバーのお財布・ランク・フレンド・クラウドのデッキが消えます</li>
            <li>この端末のゲスト登録も外れます</li>
            <li>この端末の保存（今見えているコイン・スキン）は残ります</li>
          </ul>
          <GameButton size="sm" variant={armedDelete ? 'danger-ruby' : 'normal-stone'} disabled={busy} onClick={deleteAccount}>
            {armedDelete ? '本当に消す（もう一度押す）' : 'アカウントを消す'}
          </GameButton>
          {armedDelete && (
            <GameButton size="sm" variant="normal-stone" onClick={() => setArmedDelete(false)}>
              やめる
            </GameButton>
          )}
        </div>
      </ParchmentSheet>
    </section>
  );
}
