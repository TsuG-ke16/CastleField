import { lazy, Suspense, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { resolveProgression, useAppStore } from './stores/useAppStore';
import { levelLabel, xpFraction, xpLabel } from './engine/progression';
import { cardTypeToImagePath } from './engine/dataLoader';
import { soundManager } from './audio/soundManager';
import { TopBar, BottomNav } from './components/nav/NavChrome';
import { HomeBackdrop } from './scene3d/HomeBackdrop';
import { HomeScreen } from './screens/HomeScreen';
import { PaintedIcon } from './components/ui/PaintedIcon';
import { ParchmentSheet } from './components/ui/Surfaces';
import { GameButton, RoundButton } from './components/ui/GameButton';
import { FramedAvatar, iconFrameImage } from './components/ui/FramedAvatar';
import { rankedApi } from './engine/rankedClient';
import { FriendInviteToast } from './screens/FriendInviteToast';
import { findResumableRanked, findResumableRoom } from './engine/onlineResume';
import { PLAYER_NAME_MAX } from './engine/nameRules';

const BattleScreen = lazy(() => import('./screens/BattleScreen').then((m) => ({ default: m.BattleScreen })));
const DeckScreen = lazy(() => import('./screens/DeckScreen').then((m) => ({ default: m.DeckScreen })));
const GachaScreen = lazy(() => import('./screens/GachaScreen').then((m) => ({ default: m.GachaScreen })));
const ShopScreen = lazy(() => import('./screens/ShopScreen').then((m) => ({ default: m.ShopScreen })));
const MenuScreen = lazy(() => import('./screens/MenuScreen').then((m) => ({ default: m.MenuScreen })));
const SkillTreeScreen = lazy(() => import('./screens/SkillTreeScreen').then((m) => ({ default: m.SkillTreeScreen })));

const AVATAR_CHOICES = [
  'infantry',
  'knight',
  'archer',
  'mage',
  'paladin',
  'hero',
  'dragonKnight',
  'sage',
];

function RouteFallback() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
      <span
        style={{
          padding: '8px 18px',
          borderRadius: 999,
          border: '2px solid #4a2e1a',
          background: 'linear-gradient(180deg, rgba(255, 252, 240, 0.96) 0%, rgba(246, 230, 188, 0.96) 100%)',
          boxShadow: 'inset 0 1.5px 0 #ffffff, 0 3px 0 rgba(74, 46, 26, 0.25)',
          fontWeight: 900,
          fontSize: 13,
        }}
      >
        読み込み中…
      </span>
    </div>
  );
}

export function App() {
  const {
    init,
    loading,
    error,
    tab,
    mode,
    quality,
    reducedMotion,
    inBattle,
    playerName,
    avatarCardType,
    stats,
    setPlayerName,
    setAvatarCardType,
    ownedSkins,
    selectedIconFrame,
    equipSkin,
    data,
    onlineServerUrl,
    refreshWallet,
    syncDecks,
    deckStorageChanged,
    flushDecksOnHide,
    resumeDecksOnShow,
    walletMode,
    serverProgress,
    levelRewards,
    claimingLevel,
    serverRecord,
    claimLevelRewards,
    walletMessage,
    setWalletMessage,
    setPlayMode,
    setOnlinePassphrase,
    setSelectedStageId,
    invitedRoom,
    setInvitedRoom,
  } = useAppStore();
  const [skillTreeOpen, setSkillTreeOpen] = useState(false);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState(playerName);
  const [claimNote, setClaimNote] = useState<string | null>(null);
  const shopItems = (data?.shop as { items?: Record<string, { name?: string; slot?: string }> } | undefined)?.items;
  const shopName = (id: string) => (shopItems && !Array.isArray(shopItems) && shopItems[id]?.name) || id;
  // 持っているアイコンフレーム（絵のあるものだけ）
  const ownedFrames = ownedSkins.filter((id) => iconFrameImage(id) !== null);

  // アバター・フレーム・名前を変えたら、サーバーにも伝える（ランクマッチの相手・ランキングに見える）。
  // まだランクマッチを遊んでいない端末（ゲスト登録なし）は何もしない。フレームはサーバーの所持品にあるものだけ通る
  useEffect(() => {
    const t = window.setTimeout(() => {
      void (async () => {
        try {
          await rankedApi.updateProfile(onlineServerUrl, playerName, { avatar: avatarCardType });
          await rankedApi.updateProfile(onlineServerUrl, playerName, { iconFrame: selectedIconFrame });
        } catch {
          // つながらないときは、次に変えたときに送る
        }
      })();
    }, 600);
    return () => window.clearTimeout(t);
  }, [onlineServerUrl, playerName, avatarCardType, selectedIconFrame]);

  useEffect(() => {
    init();
  }, [init]);

  // お財布をサーバーで持っているなら、起動したときに読み直し、装備もサーバーのものを使う（サーバーが正）。マイデッキもクラウドと合わせる（端末保存なら何もしない）
  useEffect(() => {
    if (loading) return;
    void refreshWallet().then(() => useAppStore.getState().loadEquipmentFromServer());
    void syncDecks('start');
  }, [loading, refreshWallet, syncDecks]);

  // マイデッキ：ほかのタブが書いたら読み直す。ページを閉じるときは、待っている送信を送る（keepalive）
  useEffect(() => {
    const onStorage = (e: StorageEvent) => deckStorageChanged(e.key);
    const onHide = () => flushDecksOnHide();
    // bfcache から戻った：閉じるときに送った分を確かめ直す
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) resumeDecksOnShow();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('pageshow', onShow);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('pageshow', onShow);
    };
  }, [deckStorageChanged, flushDecksOnHide, resumeDecksOnShow]);

  // お財布の知らせ（失敗の理由・上限）は少し出して消す
  useEffect(() => {
    if (!walletMessage) return;
    const t = window.setTimeout(() => setWalletMessage(null), 3200);
    return () => window.clearTimeout(t);
  }, [walletMessage, setWalletMessage]);

  // 同じタブでページを読み直したとき、合言葉の部屋の試合が続いていれば、元の席につなぎ直す
  const resumeCasualBattle = useAppStore((st) => st.resumeCasualBattle);
  useEffect(() => {
    if (loading) return;
    let alive = true;
    void (async () => {
      const { onlineServerUrl: url, playerName: name } = useAppStore.getState();
      const room = await findResumableRoom(url);
      if (!alive || useAppStore.getState().inBattle) return;
      if (room) {
        resumeCasualBattle(room);
        return;
      }
      const ranked = await findResumableRanked(url, name);
      if (alive && ranked && !useAppStore.getState().inBattle) {
        useAppStore.getState().startRankedBattle({
          token: ranked.token,
          playerId: ranked.playerId,
          opponentName: ranked.opponentName,
          opponent: ranked.opponent ?? null,
          state: ranked.gameState,
          resumed: true,
        });
      }
    })();
    return () => {
      alive = false;
    };
  }, [loading, resumeCasualBattle]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const room = params.get('room')?.trim();
    const stage = params.get('stage')?.trim();
    if (room) {
      setPlayMode('casual');
      setOnlinePassphrase(room);
      if (stage) setSelectedStageId(stage);
      setInvitedRoom({ passphrase: room, label: `招待ルーム「${room}」準備OK！` });
    }
  }, [setPlayMode, setOnlinePassphrase, setSelectedStageId, setInvitedRoom]);

  useEffect(() => {
    if (!loading) {
      soundManager.setBgmMode(inBattle ? 'battle' : 'home');
    }
  }, [loading, inBattle]);

  useEffect(() => {
    if (profileOpen) setNameDraft(playerName);
  }, [profileOpen, playerName]);

  useEffect(() => {
    if (!profileOpen && !noticeOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (noticeOpen) setNoticeOpen(false);
        else if (profileOpen) setProfileOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [profileOpen, noticeOpen]);

  if (loading) {
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100%',
          gap: 12,
          background: 'radial-gradient(circle at 50% 42%, #fff8e2 0%, #bfe6ff 58%, #7ec7ff 100%)',
        }}
      >
        <div
          style={{
            width: 132,
            height: 132,
            borderRadius: '50%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'radial-gradient(circle, rgba(255, 232, 140, 0.78) 0%, rgba(255, 250, 240, 0.16) 70%, transparent 100%)',
          }}
        >
          <img
            src="/assets/v2/icons/emblem-castlefield.webp"
            alt=""
            style={{
              width: 112,
              height: 112,
              objectFit: 'contain',
              filter: 'drop-shadow(0 4px 0 rgba(74, 46, 26, 0.34)) drop-shadow(0 8px 16px rgba(255, 214, 102, 0.45))',
            }}
          />
        </div>
        <span
          style={{
            fontSize: 11,
            fontWeight: 900,
            letterSpacing: '0.16em',
            color: '#ffe896',
            background: 'linear-gradient(180deg, #2b54b2 0%, #1b3982 100%)',
            border: '1.5px solid #ffd98a',
            borderRadius: 999,
            padding: '3px 12px',
            boxShadow: '0 2px 0 rgba(74, 46, 26, 0.35)',
          }}
        >
          CASTLE FIELD
        </span>
        <strong
          style={{
            fontSize: 18,
            color: '#fffaf0',
            WebkitTextStroke: '3px #4a2e1a',
            paintOrder: 'stroke fill',
            textShadow: '0 2px 0 #4a2e1a',
          }}
        >
          読み込み中…
        </strong>
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', padding: 20 }}>
        <ParchmentSheet>
          <strong>読み込みエラー</strong>
          <p>{error}</p>
        </ParchmentSheet>
      </div>
    );
  }

  if (inBattle) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <BattleScreen />
      </Suspense>
    );
  }

  const prog = resolveProgression({ data, stats, walletMode, serverProgress, onlineServerUrl });
  // 勝率：サーバー保存のときはお財布の戦績（サーバーが数えたもの）
  const record = walletMode === 'server' && serverRecord ? { played: serverRecord.matches, wins: serverRecord.wins } : { played: stats.matchesPlayed, wins: stats.wins };
  const winRate = record.played > 0 ? Math.round((record.wins / record.played) * 100) : 0;

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <TopBar onOpenNotice={() => setNoticeOpen(true)} onOpenProfile={() => setProfileOpen(true)} />

      <main style={{ position: 'relative', flex: 1, minHeight: 0, overflow: 'hidden' }}>
        <FriendInviteToast />
        <HomeBackdrop tab={tab} mode={mode} quality={quality} />

        {tab === 'battle' && invitedRoom && (
          <div
            style={{
              position: 'absolute',
              top: 58,
              left: 12,
              right: 12,
              zIndex: 25,
              margin: '0 auto',
              maxWidth: 460,
              padding: '6px 12px',
              background: '#fff3cd',
              border: '2px solid #4a2e1a',
              borderRadius: 12,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              fontSize: 12,
              fontWeight: 900,
            }}
          >
            <span>{invitedRoom.label}「出陣する！」で入室できます</span>
            <button
              type="button"
              onClick={() => setInvitedRoom(null)}
              style={{ background: 'none', border: 'none', fontWeight: 900, cursor: 'pointer' }}
              aria-label="招待バナーを閉じる"
            >
              ×
            </button>
          </div>
        )}

        <motion.div
          key={tab}
          initial={reducedMotion ? false : { opacity: 0.72, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.14 }}
          style={{
            position: 'relative',
            zIndex: 10,
            width: '100%',
            height: '100%',
          }}
        >
          {tab === 'battle' && <HomeScreen onOpenSkillTree={() => setSkillTreeOpen(true)} />}
          <Suspense fallback={<RouteFallback />}>
            {tab === 'deck' && <DeckScreen />}
            {tab === 'gacha' && <GachaScreen />}
            {tab === 'shop' && <ShopScreen />}
            {tab === 'menu' && <MenuScreen onOpenSkillTree={() => setSkillTreeOpen(true)} />}
          </Suspense>
        </motion.div>
      </main>

      <BottomNav />

      {skillTreeOpen && (
        <Suspense fallback={<RouteFallback />}>
          <SkillTreeScreen onBack={() => setSkillTreeOpen(false)} />
        </Suspense>
      )}

      <AnimatePresence>
        {walletMessage && (
          <motion.div
            key={walletMessage}
            role="status"
            initial={{ opacity: 0, y: 12, x: '-50%' }}
            animate={{ opacity: 1, y: 0, x: '-50%' }}
            exit={{ opacity: 0, y: 8, x: '-50%' }}
            transition={{ type: 'spring', stiffness: 420, damping: 30 }}
            style={{
              position: 'fixed',
              left: '50%',
              bottom: 'calc(92px + var(--cf-safe-bottom, 0px))',
              zIndex: 80,
              maxWidth: 'calc(100% - 32px)',
              padding: '8px 14px',
              borderRadius: 12,
              border: '2px solid #4a2e1a',
              background: 'linear-gradient(180deg, #fffdf5 0%, #f6e4ba 100%)',
              fontSize: 13,
              fontWeight: 900,
              boxShadow: 'inset 0 1.5px 0 #ffffff, var(--cf-shadow-float)',
            }}
          >
            {walletMessage}
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {profileOpen && (
          <motion.div
            key="profile-modal"
            role="dialog"
            aria-modal="true"
            aria-label="領主プロフィール"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 60,
              background: 'rgba(28,17,8,0.58)',
              backdropFilter: 'blur(4px)',
              WebkitBackdropFilter: 'blur(4px)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 16,
            }}
            onClick={() => setProfileOpen(false)}
          >
            <motion.div
              initial={{ scale: 0.92, y: 16, opacity: 0 }}
              animate={{ scale: 1, y: 0, opacity: 1 }}
              exit={{ scale: 0.94, y: 12, opacity: 0 }}
              transition={{ type: 'spring', stiffness: 420, damping: 30 }}
              style={{ width: '100%', maxWidth: 420 }}
              onClick={(e) => e.stopPropagation()}
            >
              <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: 17 }}>領主プロフィール</strong>
                  <RoundButton onClick={() => setProfileOpen(false)} aria-label="閉じる">
                    <PaintedIcon name="close" size={16} />
                  </RoundButton>
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 12,
                    background: 'linear-gradient(180deg, #fffdf6 0%, #f7e9c8 100%)',
                    padding: 10,
                    borderRadius: 12,
                    border: '1.5px solid #c9a25e',
                    boxShadow: 'inset 0 1.5px 0 #ffffff, 0 2px 0 rgba(74, 46, 26, 0.16)',
                  }}
                >
                  <span style={{ padding: selectedIconFrame ? 12 : 0 }}>
                    <FramedAvatar
                      cardType={avatarCardType}
                      frameId={selectedIconFrame}
                      size={56}
                      style={{ borderRadius: 12, border: '2px solid #4a2e1a', background: '#fffaf0' }}
                    />
                  </span>
                  <div style={{ flex: 1, fontSize: 12, fontWeight: 900 }}>
                    <div style={{ fontSize: 15 }}>{levelLabel(prog)}</div>
                    <div className="tabular">総XP: {prog.loading ? '–' : prog.xp} ・ {xpLabel(prog)} ・ 勝率 {winRate}% ({record.wins}/{record.played})</div>
                    <div style={{ marginTop: 4, height: 8, borderRadius: 999, background: '#dfca9f', border: '1.5px solid #4a2e1a', boxShadow: 'inset 0 1px 2px rgba(74, 46, 26, 0.22)', overflow: 'hidden' }}>
                      <motion.div
                        initial={{ width: 0 }}
                        animate={{
                          width: `${Math.round(xpFraction(prog) * 100)}%`,
                        }}
                        transition={{ duration: 0.55, ease: [0.22, 1, 0.36, 1] }}
                        style={{ height: '100%', background: 'linear-gradient(90deg, #5b8ef2 0%, #3465cc 100%)', boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.55)' }}
                      />
                    </div>
                  </div>
                </div>

                {walletMode === 'server' && levelRewards.length > 0 && (
                  <GameButton
                    variant="primary-gold"
                    fullWidth
                    disabled={claimingLevel}
                    onClick={() => {
                      void claimLevelRewards().then((r) => {
                        if (r.ok && r.coinsGained) {
                          setClaimNote(`コイン+${r.coinsGained}`);
                          window.setTimeout(() => setClaimNote(null), 3000);
                        }
                      });
                    }}
                  >
                    {claimingLevel ? '受け取り中…' : `レベル報酬を受け取る（${levelRewards.length}つ・コイン${levelRewards.reduce((n, r) => n + r.coins, 0)}）`}
                  </GameButton>
                )}
                {claimNote && (
                  <div role="status" style={{ textAlign: 'center', fontSize: 13, fontWeight: 900, color: '#b8860b' }}>{claimNote}</div>
                )}

                <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, fontWeight: 900 }}>
                  表示名
                  <input
                    type="text"
                    maxLength={PLAYER_NAME_MAX}
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    style={{ padding: '8px 10px', borderRadius: 10, border: '2px solid #4a2e1a', background: '#fffdf7', fontSize: 14, fontWeight: 800 }}
                  />
                </label>

                <div>
                  <div style={{ fontSize: 12, fontWeight: 900, marginBottom: 6 }}>アイコンフレーム</div>
                  {ownedFrames.length === 0 ? (
                    <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
                      ランクマッチのシーズン報酬でもらえます（最高到達ランクのフレーム）
                    </div>
                  ) : (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: 6 }}>
                      {[null, ...ownedFrames].map((fid) => (
                        <button
                          key={fid ?? 'none'}
                          type="button"
                          onClick={() => equipSkin('frame', fid)}
                          aria-label={fid ? shopName(fid) : 'フレームなし'}
                          aria-pressed={selectedIconFrame === fid}
                          style={{
                            padding: 4,
                            borderRadius: 10,
                            border: selectedIconFrame === fid ? '2.5px solid #3465cc' : '2px solid #c9b075',
                            background: selectedIconFrame === fid ? '#ebf2ff' : '#fffdf6',
                            cursor: 'pointer',
                            fontSize: 10,
                            fontWeight: 900,
                            minHeight: 48,
                          }}
                        >
                          {fid ? (
                            <img src={iconFrameImage(fid) ?? ''} alt="" style={{ width: '100%', height: 40, objectFit: 'contain' }} />
                          ) : (
                            'なし'
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <div style={{ fontSize: 12, fontWeight: 900, marginBottom: 6 }}>アバターを選択</div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 6 }}>
                    {AVATAR_CHOICES.map((cid) => (
                      <button
                        key={cid}
                        type="button"
                        onClick={() => setAvatarCardType(cid)}
                        aria-label={cid}
                        style={{
                          padding: 4,
                          borderRadius: 10,
                          border: avatarCardType === cid ? '2.5px solid #3465cc' : '2px solid #c9b075',
                          background: avatarCardType === cid ? '#ebf2ff' : '#fffdf6',
                          cursor: 'pointer',
                        }}
                      >
                        <img src={cardTypeToImagePath(cid)} alt={cid} style={{ width: '100%', height: 42, objectFit: 'contain' }} />
                      </button>
                    ))}
                  </div>
                </div>

                <GameButton
                  variant="primary-gold"
                  fullWidth
                  onClick={() => {
                    setPlayerName(nameDraft);
                    setProfileOpen(false);
                  }}
                >
                  保存して閉じる
                </GameButton>
              </ParchmentSheet>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {noticeOpen && (
          <motion.div
            key="notice-modal"
            role="dialog"
            aria-modal="true"
            aria-label="王国のお知らせ"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 60,
              background: 'rgba(28,17,8,0.55)',
              backdropFilter: 'blur(4px)',
              WebkitBackdropFilter: 'blur(4px)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 16,
            }}
            onClick={() => setNoticeOpen(false)}
          >
            <motion.div
              initial={{ scale: 0.92, y: 16, opacity: 0 }}
              animate={{ scale: 1, y: 0, opacity: 1 }}
              exit={{ scale: 0.94, y: 12, opacity: 0 }}
              transition={{ type: 'spring', stiffness: 420, damping: 30 }}
              style={{ width: '100%', maxWidth: 400 }}
              onClick={(e) => e.stopPropagation()}
            >
              <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: '80dvh', overflowY: 'auto' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: 17 }}>王国のお知らせ（v2 更新情報）</strong>
                  <RoundButton onClick={() => setNoticeOpen(false)} aria-label="閉じる">
                    <PaintedIcon name="close" size={16} />
                  </RoundButton>
                </div>
                <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, fontWeight: 700, lineHeight: 1.65, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <li>手描きの専用背景イラスト・王宮紋章エンブレム・SR/URカード光沢＆属性バトル演出を追加！</li>
                  <li>ホーム・戦場・ガチャは軽量な 2D 描画に統一され、カード鑑賞は 3D ビューアで 360° 眺められます。</li>
                  <li>マイデッキ4枠（コピー・名前変更・採用中絞り込み・レアリティ分布グラフ）に対応。</li>
                  <li>バトル終了後に自動記録される対戦履歴（直近12戦・ログ展開）＆リザルト XP/ログ確認。</li>
                  <li>ショップ並び替え・レア度色分け＆ガチャ獲得時の1タップ装備を追加。</li>
                  <li>PC操作：<code>1</code>〜<code>9</code> 手札選択 / <code>Space</code>・<code>Enter</code> ターン終了 / <code>Esc</code> メニュー。</li>
                </ul>
                <GameButton variant="primary-gold" fullWidth onClick={() => setNoticeOpen(false)}>
                  わかった
                </GameButton>
              </ParchmentSheet>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
export default App;
