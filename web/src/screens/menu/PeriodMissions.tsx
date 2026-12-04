// メニューの「ランキング・実績ミッション」にサーバー保存のときだけ足す、今日・今週・シーズンのミッション。
// 進み具合はサーバーが数える（合言葉対戦とランクマッチだけ）。docs/v2-redesign/08-server-wallet.md「期間つきのミッション」
import { useCallback, useEffect, useState } from 'react';
import { useAppStore } from '../../stores/useAppStore';
import { economyApi, type MissionPeriod, type PeriodMissionsResult } from '../../engine/economyClient';
import { countClaimable, formatRemaining, progressPercent } from '../../engine/walletView';
import { GameButton } from '../../components/ui/GameButton';
import { PaintedIcon } from '../../components/ui/PaintedIcon';
import { ParchmentSheet } from '../../components/ui/Surfaces';
import styles from './PeriodMissions.module.css';

type Loaded = Extract<PeriodMissionsResult, { ok: true }>;

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** メニューの行のバッジ用：受け取れる期間ミッションの数（サーバー保存のときに1回だけ読む。読めなければ 0） */
export function usePeriodClaimableCount(): number {
  const walletMode = useAppStore((s) => s.walletMode);
  const onlineServerUrl = useAppStore((s) => s.onlineServerUrl);
  const playerName = useAppStore((s) => s.playerName);
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (walletMode !== 'server') {
      setCount(0);
      return;
    }
    let alive = true;
    economyApi
      .missions(onlineServerUrl, playerName)
      .then((r) => {
        if (alive && r.ok) setCount(countClaimable([r.daily, r.weekly, r.season]));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [walletMode, onlineServerUrl, playerName]);
  return count;
}

const PERIODS: Array<{ key: 'daily' | 'weekly' | 'season'; title: string }> = [
  { key: 'daily', title: '今日のミッション' },
  { key: 'weekly', title: '今週のミッション' },
  { key: 'season', title: 'シーズンのミッション' },
];

export function PeriodMissions({ onClaimed }: { onClaimed?: (text: string) => void }) {
  const onlineServerUrl = useAppStore((s) => s.onlineServerUrl);
  const playerName = useAppStore((s) => s.playerName);
  const refreshWallet = useAppStore((s) => s.refreshWallet);
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    try {
      const r = await economyApi.missions(onlineServerUrl, playerName);
      if (r.ok) {
        setData(r);
        setError(null);
        setNow(Date.now());
      } else setError(r.reason);
    } catch (e) {
      setError(errText(e));
    }
  }, [onlineServerUrl, playerName]);

  useEffect(() => {
    void load();
  }, [load]);

  const claim = async (id: string, name: string) => {
    if (busyId) return;
    setBusyId(id);
    setMessage(null);
    try {
      const r = await economyApi.claimMission(onlineServerUrl, playerName, id);
      if (r.ok) {
        const text = `「${name}」の報酬 +${r.granted.toLocaleString()} コインを受け取りました！`;
        setMessage(text);
        onClaimed?.(text);
        await refreshWallet();
      } else {
        setMessage(r.reason);
      }
      await load();
    } catch (e) {
      setMessage(errText(e));
    } finally {
      setBusyId(null);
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
      {error && !data && <div className={styles.msg}>{error}</div>}
      {PERIODS.map(({ key, title }) => {
        const p: MissionPeriod | undefined = data?.[key];
        if (!p) return null;
        return (
          <div key={key} className={styles.group}>
            <div className={styles.groupHead}>
              <span className={styles.groupTitle}>{title}</span>
              <span className={styles.remain}>{formatRemaining(p.resetsAt, now)}</span>
            </div>
            {p.missions.map((m) => {
              const done = m.completed;
              const claimable = done && !m.claimed;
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
                      {m.claimed ? '受取済み' : done ? '報酬を受け取る' : '未達成'}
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
