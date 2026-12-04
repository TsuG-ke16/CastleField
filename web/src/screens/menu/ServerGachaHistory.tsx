// ガチャ画面の「履歴」（サーバー保存のとき）：直近30件を、同じ1回・10連ごとにまとめて出す。
import { useEffect, useState } from 'react';
import { useAppStore } from '../../stores/useAppStore';
import { economyApi } from '../../engine/economyClient';
import { formatDateTime, groupGachaHistory, type GachaHistoryGroup } from '../../engine/walletView';
import styles from './PeriodMissions.module.css';

const RARITY_LABEL: Record<string, string> = { common: 'コモン', uncommon: 'アンコモン', rare: 'レア', epic: 'エピック', legendary: 'レジェンド' };

export function ServerGachaHistory() {
  const onlineServerUrl = useAppStore((s) => s.onlineServerUrl);
  const playerName = useAppStore((s) => s.playerName);
  const [groups, setGroups] = useState<GachaHistoryGroup[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    economyApi
      .gachaHistory(onlineServerUrl, playerName, 30)
      .then((r) => {
        if (!alive) return;
        if (r.ok) setGroups(groupGachaHistory(r.history, 30));
        else setError(r.reason);
      })
      .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [onlineServerUrl, playerName]);

  if (error) return <div className={styles.msg}>{error}</div>;
  if (!groups) return <div className={styles.note}>読んでいます…</div>;
  if (groups.length === 0) return <div className={styles.note}>まだ履歴がありません</div>;
  return (
    <div style={{ maxHeight: 320, overflowY: 'auto' }}>
      {groups.map((g) => (
        <div key={g.group} className={styles.histGroup}>
          <div className={styles.histHead}>
            <span>{g.label}</span>
            <span className={styles.sub}>{formatDateTime(g.at)}</span>
          </div>
          {g.entries.map((h, i) => (
            <div key={i} className={styles.histItem}>
              <span>
                {h.name}（{RARITY_LABEL[h.rarity] || h.rarity}）
              </span>
              {h.duplicate && <span className="tabular">重複 +{h.pointsGained}pt</span>}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
