import { useEffect } from 'react';
import { useAppStore } from '../stores/useAppStore';
import { peekIncomingCount } from '../engine/friendsClient';

export const FRIENDS_POLL_MS = 30_000;

/**
 * 未処理のフレンド申請の数を、起動したとき・30秒ごと・画面が見えるようになったときに読む（App で1つだけ使う）。
 * 画面が隠れているあいだは読まない。フレンド画面を開いているあいだ（paused）は、画面が自分で読み直す。
 * ゲスト登録がない端末は、サーバーに問い合わせない。
 */
export function useFriendsBadge(paused: boolean): void {
  const serverUrl = useAppStore((s) => s.onlineServerUrl);
  const setFriendIncoming = useAppStore((s) => s.setFriendIncoming);

  useEffect(() => {
    if (paused) return undefined;
    let alive = true;
    const tick = async () => {
      if (document.visibilityState !== 'visible') return;
      const n = await peekIncomingCount(serverUrl);
      if (alive && n !== null) setFriendIncoming(n);
    };
    void tick();
    const timer = window.setInterval(() => void tick(), FRIENDS_POLL_MS);
    const onVisible = () => void tick();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [serverUrl, paused, setFriendIncoming]);
}
