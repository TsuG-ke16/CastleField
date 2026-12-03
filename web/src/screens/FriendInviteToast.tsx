// フレンドからの対戦の招待を、どの画面にいても知らせる帯。
// サーバーにゲストの記録がある端末だけ、15秒ごとに読む（対戦中・裏にあるときは読まない）。
// 黙ってゲストを作らないよう、loadIdentity がないときは何もしない。
import { useCallback, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useAppStore } from '../stores/useAppStore';
import { loadIdentity } from '../engine/rankedClient';
import { friendsApi, type FriendInvite } from '../engine/friendsClient';
import { GameButton } from '../components/ui/GameButton';
import { FramedAvatar } from '../components/ui/FramedAvatar';
import { soundManager } from '../audio/soundManager';

const POLL_MS = 15_000;

export function FriendInviteToast() {
  const { onlineServerUrl, playerName, inBattle, prepareFriendRoom, setFriendRequestCount } = useAppStore();
  const [invite, setInvite] = useState<FriendInvite | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const poll = useCallback(async () => {
    if (!loadIdentity(onlineServerUrl)) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    const r = await friendsApi.invites(onlineServerUrl, playerName);
    if (!r.ok) return;
    setFriendRequestCount(r.incomingRequests ?? 0);
    const next = r.invites[0] ?? null;
    setInvite((cur) => {
      if (next && cur?.inviteId !== next.inviteId) soundManager.play('tap');
      return next;
    });
  }, [onlineServerUrl, playerName, setFriendRequestCount]);

  useEffect(() => {
    if (inBattle) return;
    void poll();
    const t = window.setInterval(() => void poll(), POLL_MS);
    return () => window.clearInterval(t);
  }, [inBattle, poll]);

  // 期限が来たら消す。期限はサーバーの時計で決まるので、端末の時計（Date.now）とは比べない。
  // 招待が届いた（初めて見えた）ときから、サーバーが決めた有効な長さ（expiresAt − at）だけ数える。
  // 同じ招待を読み直しても数え直さない（inviteId が同じあいだは動かさない）
  const inviteId = invite?.inviteId;
  const ttlMs = invite ? Math.max(0, invite.expiresAt - invite.at) : 0;
  useEffect(() => {
    if (!inviteId) return;
    const t = window.setTimeout(() => setInvite(null), ttlMs);
    return () => window.clearTimeout(t);
  }, [inviteId, ttlMs]);

  useEffect(() => {
    if (!note) return;
    const t = window.setTimeout(() => setNote(null), 3500);
    return () => window.clearTimeout(t);
  }, [note]);

  if (inBattle) return null;

  const answer = async (accept: boolean) => {
    if (!invite || busy) return;
    setBusy(true);
    const r = await friendsApi.respondInvite(onlineServerUrl, playerName, invite.inviteId, accept);
    setBusy(false);
    const from = invite.name;
    setInvite(null);
    if (!r.ok) {
      setNote(r.reason);
      return;
    }
    if (accept && r.passphrase) prepareFriendRoom(r.passphrase, `${from} さんの部屋に参加します。`);
    else setNote('招待を断りました');
  };

  const visible = Boolean(invite || note);

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          key={invite ? `inv-${invite.inviteId}` : `note-${note}`}
          initial={{ opacity: 0, y: -22, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: -16, scale: 0.96 }}
          transition={{ type: 'spring', stiffness: 360, damping: 26 }}
          role={invite ? 'alertdialog' : 'status'}
          aria-label={invite ? '対戦の招待' : undefined}
          style={{
            position: 'absolute',
            top: 8,
            left: 12,
            right: 12,
            zIndex: 60,
            margin: '0 auto',
            maxWidth: 460,
            padding: '8px 10px',
            borderRadius: 14,
            border: '2.5px solid #4a2e1a',
            background: 'linear-gradient(180deg, #fffaf0 0%, #f6e2b0 100%)',
            boxShadow: 'inset 0 1.5px 0 #ffffff, 0 4px 0 rgba(74, 46, 26, 0.3), 0 10px 22px rgba(42, 24, 10, 0.28)',
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            fontWeight: 900,
            overflow: 'hidden',
          }}
        >
          {invite ? (
            <>
              {invite.avatar && (
                <span style={{ padding: invite.iconFrame ? 7 : 0, flexShrink: 0 }}>
                  <FramedAvatar
                    cardType={invite.avatar}
                    frameId={invite.iconFrame}
                    size={34}
                    alt=""
                    style={{ borderRadius: '50%', border: '2px solid #4a2e1a', background: '#fffaf0' }}
                  />
                </span>
              )}
              <div style={{ flex: '1 1 150px', minWidth: 0, fontSize: 13, lineHeight: 1.4 }}>
                {/* 名前は人が入れた文字。React の文字として出す */}
                <span>{invite.name}</span> さんから対戦の招待が届きました
              </div>
              <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
                <GameButton size="sm" variant="primary-gold" disabled={busy} onClick={() => answer(true)}>
                  参加する
                </GameButton>
                <GameButton size="sm" variant="normal-stone" disabled={busy} onClick={() => answer(false)}>
                  断る
                </GameButton>
              </div>
              {ttlMs > 0 && (
                <div
                  style={{
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    bottom: 0,
                    height: 3,
                    background: 'rgba(74, 46, 26, 0.16)',
                  }}
                >
                  <motion.div
                    initial={{ scaleX: 1 }}
                    animate={{ scaleX: 0 }}
                    transition={{ duration: ttlMs / 1000, ease: 'linear' }}
                    style={{
                      width: '100%',
                      height: '100%',
                      transformOrigin: 'left center',
                      background: 'linear-gradient(90deg, #5b8ef2 0%, #ffb833 100%)',
                    }}
                  />
                </div>
              )}
            </>
          ) : (
            <span style={{ fontSize: 12 }}>{note}</span>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
