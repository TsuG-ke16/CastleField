// メニューの「ランキング・実績ミッション」にサーバー保存のときだけ足す、今日・今週・シーズンのミッション。
// 進み具合はサーバーが数える（合言葉対戦とランクマッチだけ）。docs/v2-redesign/08-server-wallet.md「期間つきのミッション」
import { useEffect, useRef, useState } from 'react';
import { soundManager } from '../../audio/soundManager';
import { useAppStore } from '../../stores/useAppStore';
import { economyApi, type MissionPeriod } from '../../engine/economyClient';
import { earliestReset, formatRemaining, progressPercent } from '../../engine/walletView';
import { GameButton } from '../../components/ui/GameButton';
import { PaintedIcon } from '../../components/ui/PaintedIcon';
import { ParchmentSheet } from '../../components/ui/Surfaces';
import styles from './PeriodMissions.module.css';

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * メニューを開いたときに、期間ミッションを store に読む（サーバー保存のときだけ）。
 * いちばん早い切り替わりの時刻にも読み直す（バッジが古いままにならないように）。
 */
export function usePeriodMissionsOnOpen(): void {
  const walletMode = useAppStore((s) => s.walletMode);
  const loadPeriodMissions = useAppStore((s) => s.loadPeriodMissions);
  const periodMissions = useAppStore((s) => s.periodMissions);
  useEffect(() => {
    if (walletMode === 'server') void loadPeriodMissions();
  }, [walletMode, loadPeriodMissions]);
  const next = periodMissions ? earliestReset([periodMissions.daily, periodMissions.weekly, periodMissions.season]) : null;
  useEffect(() => {
    if (walletMode !== 'server' || next === null) return;
    // setTimeout の上限（約24.8日）を超える分は、上限で切って読み直す
    const wait = Math.min(Math.max(next - Date.now(), 0) + 1500, 2_000_000_000);
    const t = window.setTimeout(() => void loadPeriodMissions(), wait);
    return () => window.clearTimeout(t);
  }, [walletMode, next, loadPeriodMissions]);
}

const PERIODS: Array<{ key: 'daily' | 'weekly' | 'season'; title: string }> = [
  { key: 'daily', title: '今日のミッション' },
  { key: 'weekly', title: '今週のミッション' },
  { key: 'season', title: 'シーズンのミッション' },
];

export function PeriodMissions({ onClaimed }: { onClaimed?: (text: string) => void }) {
  const onlineServerUrl = useAppStore((s) => s.onlineServerUrl);
  const playerName = useAppStore((s) => s.playerName);
  const data = useAppStore((s) => s.periodMissions);
  const status = useAppStore((s) => s.periodMissionsStatus);
  const loadError = useAppStore((s) => s.periodMissionsError);
  const loadPeriodMissions = useAppStore((s) => s.loadPeriodMissions);
  const setPeriodMissions = useAppStore((s) => s.setPeriodMissions);
  const setServerCoins = useAppStore((s) => s.setServerCoins);
  const refreshWallet = useAppStore((s) => s.refreshWallet);
  const [busyId, setBusyId] = useState<string | null>(null);
  const busyRef = useRef(false);
  const [message, setMessage] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // 残り時間は1分ごとに進める
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(t);
  }, []);

  const claim = async (id: string, name: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(id);
    setMessage(null);
    try {
      const r = await economyApi.claimMission(onlineServerUrl, playerName, id);
      if (r.ok) {
        // 返事の中身（コインと新しい一覧）をそのまま使う。読み直しは失敗しても困らない補助
        setPeriodMissions({ daily: r.daily, weekly: r.weekly, season: r.season });
        setServerCoins(r.coins);
        soundManager.play('coin');
        onClaimed?.(`「${name}」の報酬 +${r.granted.toLocaleString()} コインを受け取りました！`);
        void refreshWallet();
      } else {
        setMessage(r.reason);
        void loadPeriodMissions();
      }
    } catch (e) {
      setMessage(errText(e));
    } finally {
      busyRef.current = false;
      setBusyId(null);
      setNow(Date.now());
    }
  };

  return (
    <>
      <ParchmentSheet>
        <div className={styles.note}>ここでは、合言葉対戦とランクマッチだけを数えます。ひとりで遊ぶ・同じ端末の試合は数えません。</div>
      </ParchmentSheet>
      {message && (
        <div role="status" className={styles.msg}>
          {message}
        </div>
      )}
      {!data && (
        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div className={styles.note}>
            {status === 'error'
              ? `${loadError === 'サーバーにつながりません' || !loadError ? 'サーバーにつながりません。' : `${loadError}。`}期間ミッションは表示できません`
              : '読んでいます…'}
          </div>
          {status === 'error' && (
            <GameButton size="sm" variant="normal-stone" onClick={() => void loadPeriodMissions()}>
              読み直す
            </GameButton>
          )}
        </ParchmentSheet>
      )}
      {PERIODS.map(({ key, title }) => {
        const p: MissionPeriod | undefined = data?.[key];
        if (!p) return null;
        const expired = now >= p.resetsAt;
        return (
          <div key={key} className={styles.group}>
            <div className={styles.groupHead}>
              <span className={styles.groupTitle}>{title}</span>
              <span className={styles.remain}>{formatRemaining(p.resetsAt, now)}</span>
            </div>
            {p.missions.map((m) => {
              const done = m.completed;
              const claimable = done && !m.claimed && !expired;
              return (
                <ParchmentSheet
                  key={m.id}
                  className={`${styles.card} ${claimable ? styles.cardClaimable : ''} ${m.claimed ? styles.cardClaimed : ''}`}
                >
                  <div className={styles.row}>
                    <strong className={styles.name}>{m.name}</strong>
                    <span className={`${styles.count} tabular`}>
                      {Math.min(m.progress, m.target)}/{m.target}
                    </span>
                  </div>
                  <div className={styles.bar}>
                    <div className={`${styles.fill} ${done ? styles.fillDone : ''}`} style={{ width: `${progressPercent(m.progress, m.target)}%` }} />
                  </div>
                  <div className={styles.row}>
                    <span className={`${styles.reward} tabular`}>
                      <span>報酬:</span>
                      <PaintedIcon name="coin" size={14} />
                      <span>{m.coins.toLocaleString()}</span>
                    </span>
                    <GameButton
                      size="sm"
                      variant={claimable ? 'primary-gold' : 'normal-stone'}
                      disabled={!claimable || busyId !== null}
                      onClick={() => void claim(m.id, m.name)}
                    >
                      {m.claimed ? '受取済み' : expired ? '期限切れ' : done ? '報酬を受け取る' : '未達成'}
                    </GameButton>
                  </div>
                </ParchmentSheet>
              );
            })}
          </div>
        );
      })}
    </>
  );
}
