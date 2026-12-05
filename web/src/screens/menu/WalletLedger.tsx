// メニューの「お財布」節：サーバー保存のときの「出入りの記録」（開閉）。
import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../../stores/useAppStore';
import { economyApi } from '../../engine/economyClient';
import { currencyLabel, formatDateTime, formatDelta, ledgerReasonLabel, recentLedger, type LedgerEntry } from '../../engine/walletView';
import { GameButton } from '../../components/ui/GameButton';
import styles from './PeriodMissions.module.css';

export function WalletLedger() {
  const onlineServerUrl = useAppStore((s) => s.onlineServerUrl);
  const playerName = useAppStore((s) => s.playerName);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<LedgerEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const busyRef = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const toggle = async () => {
    if (open) {
      setOpen(false);
      return;
    }
    if (busyRef.current) return;
    busyRef.current = true;
    setOpen(true);
    setBusy(true);
    setError(null);
    try {
      const w = await economyApi.wallet(onlineServerUrl, playerName);
      if (!alive.current) return;
      if (w.ok) setRows(recentLedger(w.ledger, 30));
      else setError(w.reason);
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(false);
    }
  };

  return (
    <div style={{ borderTop: '1.5px dashed #c9b075', paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <GameButton size="sm" fullWidth variant="normal-stone" onClick={() => void toggle()}>
        {open ? '出入りの記録を閉じる' : '出入りの記録を見る'}
      </GameButton>
      {open && (
        <>
          {busy && <div className={styles.note}>読んでいます…</div>}
          {error && <div className={styles.msg}>{error}</div>}
          {rows && rows.length === 0 && !busy && <div className={styles.note}>まだ記録がありません</div>}
          {rows && rows.length > 0 && (
            <div className={styles.ledgerList}>
              {rows.map((e, i) => (
                <div key={i} className={styles.ledgerRow}>
                  <span>
                    {ledgerReasonLabel(e.reason)}
                    <div className={styles.sub}>
                      {formatDateTime(e.at)} ・ のこり {e.balanceAfter.toLocaleString()} {currencyLabel(e.currency)}
                    </div>
                  </span>
                  <span className={`tabular ${e.delta >= 0 ? styles.plus : styles.minus}`}>
                    {formatDelta(e.delta)} {currencyLabel(e.currency)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
