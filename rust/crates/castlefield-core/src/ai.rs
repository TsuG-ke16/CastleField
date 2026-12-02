//! CPU の戦い方（JS の js/game/strategies.js を移したもの。シミュレーション・ひとりで遊ぶ・オンラインの CPU が使う）。
//!
//! Game の公開メソッド（get_state / can_play_card / get_targets / play_card / can_defend / defend …）だけを使い、
//! 自分の手札しか見ない（ずるをしない）。同じ乱数・同じ状態なら、JS の戦い方と同じ手を同じ順で選ぶ
//! （同点のときの乱数の使い方・並べ替えの順まで同じ。`rust/tests/js_vs_rust_cpu.test.mjs` が確かめる）。
//!
//! 通常モード（data/cards.json）で使う分岐だけを移した。4陣営（魔族・切り札・身代わり・竜血の雫など）と
//! スキルツリー（クラシック）にしかない分岐は、Rust にそのモードがまだないので入れていない。
use crate::data::{CardDef, OrderedMap, UpgradeDef};
use crate::game::Game;
use crate::model::{GameStateView, HandCard, PlayTarget, PlayerView, Soldier};
use crate::rng::Mulberry32;

/// 戦い方（JS の STRATEGIES のキー）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CpuStrategy {
    Random,
    Aggro,
    Smart,
    Defensive,
    Rush,
    Pass,
    Guard,
}

impl CpuStrategy {
    /// CPU の強さ（easy / normal / hard）か、戦い方の名前から。強さの割り当ては CLAUDE.md「ひとりで遊ぶ」
    /// （よわい＝defensive・ふつう＝rush・つよい＝smart。js/ui/config.js の UI_CONFIG.cpuLevels と同じ）
    pub fn from_level(level: &str) -> Self {
        match level {
            "easy" | "defensive" => Self::Defensive,
            "hard" | "smart" => Self::Smart,
            "random" => Self::Random,
            "aggro" => Self::Aggro,
            "pass" => Self::Pass,
            "guard" => Self::Guard,
            _ => Self::Rush,
        }
    }

    /// 攻撃を受けたときの返事の方針（JS の respond）
    fn policy(self) -> Policy {
        match self {
            Self::Random => Policy::Random,
            Self::Aggro | Self::Rush | Self::Pass => Policy::Never,
            Self::Smart | Self::Guard => Policy::Smart,
            Self::Defensive => Policy::Always,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Policy {
    Never,
    Always,
    Smart,
    Random,
}

/// 対象を選ぶもの（JS の playWith の chooseTarget）
type Choose<'a> = &'a dyn Fn(&Game, &[PlayTarget], &mut Mulberry32) -> Option<PlayTarget>;

/// 攻撃が防御待ちになったとき、続きを進める前に呼ぶもの（JS の ctx.onDefense）
pub type OnDefense<'a> = &'a mut dyn FnMut(&mut Game, &mut Mulberry32);

/// 4属性の輪（JS の strategies.js の ELEMENT_BEATS）
fn element_beats(e: &str) -> Option<&'static str> {
    match e {
        "water" => Some("fire"),
        "fire" => Some("wind"),
        "wind" => Some("earth"),
        "earth" => Some("water"),
        _ => None,
    }
}

/// JS の Array.prototype.sort（V8）と同じ並べ替え。V8 は長さ64未満なら二分挿入ソートなので、それを写した。
/// 比べた値が NaN なら0（同じ）とみなす（JS の決まり）。比べる関数が一貫しなくても、JS と同じ順になる
fn js_sort<T: Clone>(v: &mut Vec<T>, cmp: impl Fn(&T, &T) -> f64) {
    debug_assert!(
        v.len() < 64,
        "V8 の二分挿入ソートを写したのは長さ64未満だけ"
    );
    for i in 1..v.len() {
        let pivot = v[i].clone();
        let (mut left, mut right) = (0usize, i);
        while left < right {
            let mid = left + ((right - left) >> 1);
            let order = cmp(&pivot, &v[mid]);
            let order = if order.is_nan() { 0.0 } else { order };
            if order < 0.0 {
                right = mid;
            } else {
                left = mid + 1;
            }
        }
        let item = v.remove(i);
        v.insert(left, item);
    }
}

/// JS の `arr[Math.floor(rng() * arr.length)]`（長さ1でも乱数を使う。空なら乱数を使って None）
fn pick<T: Clone>(arr: &[T], rng: &mut Mulberry32) -> Option<T> {
    let i = (rng.next_f64() * arr.len() as f64).floor() as usize;
    arr.get(i).cloned()
}

fn playable_result(game: &Game, card_id: &str) -> bool {
    let r = game.can_play_card(card_id, None);
    r.ok || r.needs_target == Some(true)
}

/// 自分から見た今の様子（JS の view）
struct View {
    state: GameStateView,
    me: PlayerView,
    /// 相手（席順）。2人なら1人
    enemies: Vec<(String, PlayerView)>,
    playable: Vec<HandCard>,
}

/// 1手番ぶんの CPU（JS の takeTurn の中の tieRng・curCards・curCtx にあたるものを持つ）
struct Cpu<'a> {
    rng: &'a mut Mulberry32,
    on_defense: OnDefense<'a>,
    cards: OrderedMap<CardDef>,
    upgrades: OrderedMap<UpgradeDef>,
    lane_length: usize,
}

impl Cpu<'_> {
    fn card(&self, t: &str) -> Option<&CardDef> {
        self.cards.get(t)
    }

    fn amount(&self, t: &str) -> Option<i32> {
        self.card(t).and_then(|d| d.amount)
    }

    fn types_with_effect(&self, effect: &str) -> Vec<String> {
        self.cards
            .iter()
            .filter(|(_, d)| d.effect.as_deref() == Some(effect))
            .map(|(k, _)| k.clone())
            .collect()
    }

    /// 兵士カードを「強い順」に並べる（攻撃力＋速さ。速さのない弓兵・魔法使いは NaN になり、JS の並べ替えのまま）
    fn soldier_types(&self) -> Vec<String> {
        let mut v: Vec<(String, f64)> = self
            .cards
            .iter()
            .filter(|(_, d)| d.kind == "soldier")
            .map(|(k, d)| {
                let a = d.attack.map(|x| x as f64).unwrap_or(f64::NAN);
                let s = d.speed.map(|x| x as f64).unwrap_or(f64::NAN);
                (k.clone(), a + s)
            })
            .collect();
        js_sort(&mut v, |a, b| b.1 - a.1);
        v.into_iter().map(|(k, _)| k).collect()
    }

    fn view(&self, game: &Game, pid: &str) -> View {
        let state = game.get_state(Some(pid));
        let me = state.players[pid].clone();
        let enemies: Vec<(String, PlayerView)> = state
            .players
            .iter()
            .filter(|(id, _)| id.as_str() != pid)
            .map(|(id, p)| (id.clone(), p.clone()))
            .collect();
        let playable = me
            .hand
            .clone()
            .unwrap_or_default()
            .into_iter()
            .filter(|c| playable_result(game, &c.card_id))
            .collect();
        View {
            state,
            me,
            enemies,
            playable,
        }
    }

    /// いちばん城HPの割合が少ない相手（1割以内の差は同じくらいとみなし、乱数で選ぶ。JS の weakest）
    fn weakest(&mut self, game: &Game, targets: &[PlayTarget]) -> Option<PlayTarget> {
        let players: Vec<&PlayTarget> = targets.iter().filter(|t| t.player_id.is_some()).collect();
        if players.is_empty() {
            return targets.first().cloned();
        }
        let st = game.get_state(None);
        let ratio = |t: &PlayTarget| {
            let p = &st.players[t.player_id.as_deref().unwrap()];
            p.castle_hp as f64 / p.castle_max_hp as f64
        };
        let min = players
            .iter()
            .map(|t| ratio(t))
            .fold(f64::INFINITY, f64::min);
        let ties: Vec<PlayTarget> = players
            .iter()
            .filter(|t| ratio(t) - min < 0.1)
            .map(|t| (*t).clone())
            .collect();
        if ties.len() == 1 {
            return ties.into_iter().next();
        }
        pick(&ties, self.rng)
    }

    /// 道（レーン）を選ぶ（JS の pickLane）
    fn pick_lane(
        &mut self,
        game: &Game,
        pid: &str,
        card_id: &str,
        targets: &[PlayTarget],
    ) -> Option<PlayTarget> {
        let with_road: Vec<PlayTarget> = targets
            .iter()
            .filter(|t| t.road_id.is_some())
            .cloned()
            .collect();
        if with_road.len() < 2 {
            return with_road
                .first()
                .cloned()
                .or_else(|| targets.first().cloned());
        }
        let st = game.get_state(Some(pid));
        let ty = st.players[pid]
            .hand
            .as_ref()
            .and_then(|h| h.iter().find(|c| c.card_id == card_id))
            .map(|c| c.card_type.clone())
            .unwrap_or_default();
        let def = self.card(&ty);
        let is_soldier = def.is_some_and(|d| d.kind == "soldier");
        let foe_soldiers = |road: &str| -> Vec<&Soldier> {
            st.players
                .iter()
                .filter(|(id, _)| id.as_str() != pid)
                .flat_map(|(_, p)| p.soldiers.iter().filter(move |x| x.road_id == road))
                .collect()
        };
        // 城への魔法が先頭の兵士に当たるルール：相手の兵士がいちばん先頭まで来ている道へ（だれもいなければ最初の道）
        if def.and_then(|d| d.effect.as_deref()) == Some("damageEnemyCastle") {
            let front = |road: &str| {
                foe_soldiers(road)
                    .iter()
                    .map(|x| x.position as i64)
                    .fold(-1i64, i64::max)
            };
            let best = with_road
                .iter()
                .map(|t| front(t.road_id.as_deref().unwrap()))
                .fold(i64::MIN, i64::max);
            return if best < 0 {
                with_road.first().cloned()
            } else {
                with_road
                    .iter()
                    .find(|t| front(t.road_id.as_deref().unwrap()) == best)
                    .cloned()
            };
        }
        let score = |t: &PlayTarget| -> i64 {
            let road = t.road_id.as_deref().unwrap();
            let count = foe_soldiers(road).len() as i64;
            let monster = i64::from(st.monsters.iter().any(|m| m.road_id == road));
            if is_soldier {
                count * 2 + monster
            } else {
                count
            }
        };
        let best = with_road.iter().map(score).max().unwrap_or(0);
        let ties: Vec<PlayTarget> = with_road
            .iter()
            .filter(|t| score(t) == best)
            .cloned()
            .collect();
        pick(&ties, self.rng)
    }

    /// 対象を選んで出す（JS の playWith）。choose が None なら、いちばん城HPの割合が少ない相手（道は pick_lane）
    fn play_with(&mut self, game: &mut Game, card_id: &str, choose: Option<Choose>) -> bool {
        let targets = game.get_targets(card_id);
        if targets.is_empty() {
            return false;
        }
        let t = match choose {
            Some(f) => f(game, &targets, self.rng),
            None => {
                let mut t = self.weakest(game, &targets);
                if let Some(p) = t.as_ref().and_then(|x| x.player_id.clone()) {
                    let lanes: Vec<PlayTarget> = targets
                        .iter()
                        .filter(|x| {
                            x.player_id.as_deref() == Some(p.as_str()) && x.road_id.is_some()
                        })
                        .cloned()
                        .collect();
                    if !lanes.is_empty() {
                        let cur = game.current_player_id().to_string();
                        t = self.pick_lane(game, &cur, card_id, &lanes);
                    }
                }
                t
            }
        };
        let Some(t) = t else {
            return false;
        };
        let ok = game.play_card(card_id, Some(&t)).ok;
        // 相手が防御を選ぶ場面になったら、続きを進める前に返事をしてもらう
        if ok && game.phase() == "defend" {
            (self.on_defense)(game, self.rng);
        }
        ok
    }

    /// 対象を決めた1つのカードを出す（choose が「その兵士」などを返す形）
    fn play_on(
        &mut self,
        game: &mut Game,
        card_id: &str,
        want: impl Fn(&PlayTarget) -> bool,
    ) -> bool {
        let f = move |_: &Game, ts: &[PlayTarget], _: &mut Mulberry32| {
            ts.iter().find(|t| want(t)).cloned()
        };
        self.play_with(game, card_id, Some(&f))
    }

    /// 種類の優先順に、出せる最初のカードを出す（JS の playFirst）
    fn play_first(&mut self, game: &mut Game, playable: &[HandCard], types: &[String]) -> bool {
        for t in types {
            if let Some(c) = playable.iter().find(|x| &x.card_type == t) {
                if self.play_with(game, &c.card_id, None) {
                    return true;
                }
            }
        }
        false
    }

    /// 出せる順の優先度に従って、出せなくなるまで続けて出す（JS の playRepeat）
    fn play_repeat(&mut self, game: &mut Game, pid: &str, types: &[String]) {
        for _ in 0..15 {
            let playable = self.view(game, pid).playable;
            if !self.play_first(game, &playable, types) {
                return;
            }
        }
    }

    /// メイン以外（付加・防御）のカードを、役に立つときに出す（JS の playSupports。通常モードの武器・盾・城壁）
    fn play_supports(&mut self, game: &mut Game, pid: &str, charge_armor: bool) {
        for _ in 0..20 {
            let v = self.view(game, pid);
            let support: Vec<HandCard> = v
                .playable
                .iter()
                .filter(|c| {
                    self.card(&c.card_type)
                        .is_some_and(|d| d.kind != "soldier" && d.kind != "spell")
                })
                .cloned()
                .collect();
            if support.is_empty() {
                return;
            }
            let mut front = v.me.soldiers.clone();
            js_sort(&mut front, |a, b| b.position as f64 - a.position as f64);
            let enemy_soldiers: Vec<Soldier> = v
                .enemies
                .iter()
                .flat_map(|(_, e)| e.soldiers.clone())
                .collect();
            let mut played = false;
            for c in &support {
                let def = self.card(&c.card_type).cloned().unwrap();
                if def.kind == "weapon" {
                    // 近くの相手の属性に負ける属性は避ける。まだ武器のない、いちばん前の兵士に
                    let bad = enemy_soldiers
                        .iter()
                        .filter_map(|s| s.element.as_deref())
                        .any(|e| {
                            element_beats(e).is_some() && element_beats(e) == def.element.as_deref()
                        });
                    if let Some(target) = front
                        .iter()
                        .find(|s| s.weapon.is_none())
                        .map(|s| s.soldier_id.clone())
                    {
                        if !bad {
                            played = self.play_on(game, &c.card_id, |t| {
                                t.soldier_id.as_deref() == Some(&target)
                            });
                        }
                    }
                } else if def.effect.as_deref() == Some("shieldSoldier") {
                    if let Some(target) = front.first().map(|s| s.soldier_id.clone()) {
                        played = self.play_on(game, &c.card_id, |t| {
                            t.soldier_id.as_deref() == Some(&target)
                        });
                    }
                } else if def.effect.as_deref() == Some("armorCastle") {
                    // 城壁は城HPが半分以下のときだけ（JS の chargeArmor は、城への魔法が先頭の兵士に当たるルール
                    // castleSpellHitsFront のときだけ効く。Rust にはまだそのルールがないので、貯めない）
                    let _ = charge_armor;
                    if v.me.castle_hp * 2 <= v.me.castle_max_hp {
                        played = self.play_with(game, &c.card_id, None);
                    }
                }
                if played {
                    break;
                }
            }
            if !played {
                return;
            }
        }
    }

    /// コインで強化を買う：城HPが半分より少なければ修理、兵士がいればとぎ石、余れば補充（JS の buyUpgrades）
    fn buy_upgrades(&mut self, game: &mut Game, pid: &str) {
        if self.upgrades.is_empty() {
            return;
        }
        let by = |effect: &str| -> Vec<String> {
            self.upgrades
                .iter()
                .filter(|(_, u)| u.effect == effect)
                .map(|(k, _)| k.clone())
                .collect()
        };
        for _ in 0..10 {
            let me = game.get_state(Some(pid)).players[pid].clone();
            let mut order = Vec::new();
            if (me.castle_hp as f64) < me.castle_max_hp as f64 / 2.0 {
                order.extend(by("repairCastle"));
            }
            order.extend(by("sharpenSoldiers"));
            order.extend(by("trainArmy"));
            order.extend(by("fortifyArmy"));
            let mut tickets = by("gainCard");
            js_sort(&mut tickets, |a, b| {
                (self.upgrades[b].cost - self.upgrades[a].cost) as f64
            });
            order.extend(tickets);
            order.extend(by("permanentLuck"));
            order.extend(by("boostDrops"));
            order.extend(by("drawCards"));
            let Some(id) = order.into_iter().find(|u| game.can_buy_upgrade(u).ok) else {
                return;
            };
            game.buy_upgrade(&id);
        }
    }

    /// 手札に同じカードが2枚あれば合成する。そのあと適応は、合成先がある中でいちばん高いレアリティのカードと（JS の fuseAll）
    fn fuse_all(&mut self, game: &mut Game, pid: &str) {
        let is_wild = |cards: &OrderedMap<CardDef>, c: &HandCard| {
            cards.get(&c.card_type).and_then(|d| d.effect.as_deref()) == Some("wild")
        };
        // JS は ctx.rarities を渡さないので、いつもこの並び（スペシャルは -1）
        let order = ["common", "uncommon", "rare", "epic", "legendary"];
        for _ in 0..20 {
            let hand = game.get_state(Some(pid)).players[pid]
                .hand
                .clone()
                .unwrap_or_default();
            let mut done = false;
            for a in 0..hand.len() {
                if done {
                    break;
                }
                if is_wild(&self.cards, &hand[a]) {
                    continue;
                }
                if let Some(b) =
                    (a + 1..hand.len()).find(|&j| hand[j].card_type == hand[a].card_type)
                {
                    if game.fuse(&hand[a].card_id, &hand[b].card_id).ok {
                        done = true;
                    }
                }
            }
            if done {
                continue;
            }
            let Some(wild) = hand.iter().find(|c| is_wild(&self.cards, c)) else {
                return;
            };
            let rank = |c: &HandCard| -> f64 {
                let r = self.card(&c.card_type).and_then(|d| d.rarity.as_deref());
                order
                    .iter()
                    .position(|x| Some(*x) == r)
                    .map(|i| i as f64)
                    .unwrap_or(-1.0)
            };
            let mut partners: Vec<HandCard> = hand
                .iter()
                .filter(|c| {
                    !is_wild(&self.cards, c)
                        && self
                            .card(&c.card_type)
                            .and_then(|d| d.fuse_to.as_ref())
                            .is_some_and(|f| !f.is_empty())
                })
                .cloned()
                .collect();
            js_sort(&mut partners, |x, y| rank(y) - rank(x));
            let Some(p) = partners.first() else {
                return;
            };
            if !game.fuse(&wild.card_id, &p.card_id).ok {
                return;
            }
        }
    }

    /// 1枚出す（出せたら true。JS の smartStep。通常モードで使う分岐）
    fn smart_step(&mut self, game: &mut Game, pid: &str) -> bool {
        self.fuse_all(game, pid);
        let v = self.view(game, pid);
        let me = v.me.clone();
        let enemy = v.enemies.first().map(|(_, e)| e.clone());
        let playable = v.playable.clone();
        let castle_spells = self.types_with_effect("damageEnemyCastle");
        let l = self.lane_length;

        // 自分の道の、ごほうびの多い魔物（5コイン以上か、レア以上のカード）にとどめを刺せるなら、魔物を狙う
        for c in playable
            .iter()
            .filter(|x| castle_spells.contains(&x.card_type))
        {
            let ms: Vec<PlayTarget> = game
                .get_targets(&c.card_id)
                .into_iter()
                .filter(|t| t.monster_id.is_some())
                .collect();
            let st = game.get_state(Some(pid));
            let amount = self.amount(&c.card_type);
            let kill = ms.into_iter().find(|t| {
                let m = st
                    .monsters
                    .iter()
                    .find(|x| Some(&x.monster_id) == t.monster_id.as_ref())
                    .unwrap();
                amount.is_some_and(|a| m.hp <= a)
                    && (m.reward >= 5
                        || matches!(
                            m.reward_rarity.as_deref(),
                            Some("rare" | "epic" | "legendary")
                        ))
            });
            if let Some(k) = kill {
                if game.play_card(&c.card_id, Some(&k)).ok {
                    return true;
                }
            }
        }
        // とどめになるなら城への魔法
        for t in &castle_spells {
            if let Some(e) = &enemy {
                if self.amount(t).is_some_and(|a| a >= e.castle_hp)
                    && self.play_first(game, &playable, std::slice::from_ref(t))
                {
                    return true;
                }
            }
        }
        // 毒にかかっていれば、解毒薬で治す
        if self.play_first(game, &playable, &self.types_with_effect("curePoison")) {
            return true;
        }
        if (me.castle_hp as f64) < me.castle_max_hp as f64 / 2.0 {
            let mut heals = self.types_with_effect("healOwnCastle");
            heals.extend(self.types_with_effect("healCastleAndSoldiers"));
            if self.play_first(game, &playable, &heals) {
                return true;
            }
        }
        // 永続の毒は早く入れるほど効く。強い毒から
        let mut toxins = self.types_with_effect("poisonEnemy");
        js_sort(&mut toxins, |a, b| {
            (self.amount(b).unwrap_or(0) - self.amount(a).unwrap_or(0)) as f64
        });
        if enemy.is_some() && self.play_first(game, &playable, &toxins) {
            return true;
        }
        // 自分の兵士・城が毒・やけど・凍結なら、浄化の炎で治す
        let ailing = me.castle_poison.is_some()
            || me.soldiers.iter().any(|s| {
                s.statuses.poison.is_some() || s.statuses.burn.is_some() || s.statuses.frozen > 0
            });
        if ailing && self.play_first(game, &playable, &self.types_with_effect("purifyFlare")) {
            return true;
        }
        // シールド・ブラスト：城壁が10以上か、相手の城を落とせるなら
        if let Some(e) = &enemy {
            if (me.armor >= 10 || me.armor >= e.castle_hp)
                && self.play_first(game, &playable, &self.types_with_effect("armorBlast"))
            {
                return true;
            }
        }
        // イグニッション・バースト：自分の城に余裕があり、相手の兵士が2体以上か、相手の城を落とせるなら
        for t in self.types_with_effect("ignitionBurst") {
            let roomy = me.castle_hp as f64 > me.castle_max_hp as f64 / 2.0;
            if let Some(e) = &enemy {
                if roomy
                    && (e.soldiers.len() >= 2 || self.amount(&t).is_some_and(|a| a >= e.castle_hp))
                    && self.play_first(game, &playable, std::slice::from_ref(&t))
                {
                    return true;
                }
            }
        }
        // チェーン・ブラスト：いちばん前まで来ている相手の兵士を狙う
        if enemy.as_ref().is_some_and(|e| !e.soldiers.is_empty()) {
            let all: Vec<Soldier> = v
                .enemies
                .iter()
                .flat_map(|(_, e)| e.soldiers.clone())
                .collect();
            let front = move |_: &Game, ts: &[PlayTarget], _: &mut Mulberry32| {
                let pos = |t: &PlayTarget| {
                    all.iter()
                        .find(|s| Some(&s.soldier_id) == t.soldier_id.as_ref())
                        .map(|s| s.position as f64)
                        .unwrap_or(-1.0)
                };
                let mut v = ts.to_vec();
                js_sort(&mut v, |a, b| pos(b) - pos(a));
                v.into_iter().next()
            };
            let chains: Vec<HandCard> = playable
                .iter()
                .filter(|x| {
                    self.card(&x.card_type).and_then(|d| d.effect.as_deref()) == Some("chainBlast")
                })
                .cloned()
                .collect();
            for c in &chains {
                if self.play_with(game, &c.card_id, Some(&front)) {
                    return true;
                }
            }
        }
        if enemy.as_ref().is_some_and(|e| e.soldiers.len() >= 2)
            && self.play_first(
                game,
                &playable,
                &self.types_with_effect("damageEnemySoldiers"),
            )
        {
            return true;
        }
        // 次の進軍で城に着きそうな相手の兵士がいれば、凍結で止める（凍結がなければ、突風で押し戻す）
        let threat = enemy.as_ref().is_some_and(|e| {
            e.soldiers.iter().any(|s| {
                let speed = self
                    .card(&s.soldier_type)
                    .and_then(|d| d.speed)
                    .unwrap_or(0);
                s.position as i64 + speed as i64 >= l as i64
            })
        });
        if threat
            && self.play_first(
                game,
                &playable,
                &self.types_with_effect("freezeEnemySoldiers"),
            )
        {
            return true;
        }
        if threat
            && self.play_first(
                game,
                &playable,
                &self.types_with_effect("pushBackEnemySoldiers"),
            )
        {
            return true;
        }
        if enemy.as_ref().is_some_and(|e| e.soldiers.len() >= 2)
            && self.play_first(
                game,
                &playable,
                &self.types_with_effect("poisonEnemySoldiers"),
            )
        {
            return true;
        }
        let mut list = self.soldier_types();
        list.extend(castle_spells.iter().cloned());
        list.extend(self.types_with_effect("breathAttack"));
        list.extend(self.types_with_effect("damageEnemySoldiers"));
        list.extend(self.types_with_effect("healOwnCastle"));
        if self.play_first(game, &playable, &list) {
            return true;
        }
        // 蘇生：ほかに出す兵士がないとき
        if self.play_first(game, &playable, &self.types_with_effect("reviveFallen")) {
            return true;
        }
        // 出すものがないとき、コインを増やすカード
        if self.play_first(game, &playable, &self.types_with_effect("gainCoins")) {
            return true;
        }
        // 刻の魔法：自分に獣（魔物の駒）・暗殺者がいれば夜に。夜で相手に獣が見えるか、魔物がいれば昼に戻す
        {
            let v2 = self.view(game, pid);
            let cards = &self.cards;
            let night_lover = |s: &Soldier| {
                cards.get(&s.soldier_type).is_some_and(|d| {
                    d.monster.is_some() || d.beast || d.role.as_deref() == Some("ninja")
                })
            };
            let time_spells = self.types_with_effect("setTime");
            let of_time = |want: &str| -> Vec<String> {
                time_spells
                    .iter()
                    .filter(|t| cards.get(t.as_str()).and_then(|d| d.time.as_deref()) == Some(want))
                    .cloned()
                    .collect()
            };
            let mine = me.soldiers.iter().any(night_lover);
            let theirs = v
                .enemies
                .iter()
                .any(|(_, e)| e.soldiers.iter().any(night_lover));
            let night = of_time("night");
            let day = of_time("day");
            if v2.state.time == "day" && mine && self.play_first(game, &playable, &night) {
                return true;
            }
            if v2.state.time == "night"
                && !mine
                && (theirs || !v2.state.monsters.is_empty())
                && self.play_first(game, &playable, &day)
            {
                return true;
            }
        }
        // 精霊：今いなければ、1体呼ぶ（大精霊は使い切りなので、城HPが半分を切ったときだけ）
        if me.spirit.is_none() {
            let spirits: Vec<String> = self
                .types_with_effect("summonSpirit")
                .into_iter()
                .filter(|t| {
                    !self.card(t).and_then(|d| d.exhaust).unwrap_or(false)
                        || me.castle_hp * 2 < me.castle_max_hp
                })
                .collect();
            if self.play_first(game, &playable, &spirits) {
                return true;
            }
        }
        if enemy.as_ref().is_some_and(|e| e.hand_count >= 3)
            && self.play_first(game, &playable, &self.types_with_effect("stealCard"))
        {
            return true;
        }
        if me.hand.as_ref().map(|h| h.len()).unwrap_or(0) >= 4
            && self.play_first(game, &playable, &self.types_with_effect("redrawHand"))
        {
            return true;
        }
        self.play_first(game, &playable, &self.types_with_effect("randomEffect"))
    }

    fn smart_turn(&mut self, game: &mut Game, pid: &str) {
        for _ in 0..15 {
            if !self.smart_step(game, pid) {
                return;
            }
        }
    }

    /// MP が少ないとき、マナ回復のカードを出す（JS の refillMp）
    fn refill_mp(&mut self, game: &mut Game, pid: &str) {
        let max_mp = game.get_state(None).players[pid].max_mp;
        if max_mp == 0 {
            return;
        }
        let mut types = self.types_with_effect("gainMp");
        js_sort(&mut types, |a, b| {
            (self.amount(a).unwrap_or(0) - self.amount(b).unwrap_or(0)) as f64
        });
        if types.is_empty() {
            return;
        }
        for _ in 0..6 {
            let me = game.get_state(Some(pid)).players[pid].clone();
            if me.mp as f64 > max_mp as f64 / 2.0 {
                return;
            }
            let room = max_mp - me.mp;
            let hand: Vec<HandCard> = me
                .hand
                .unwrap_or_default()
                .into_iter()
                .filter(|c| types.contains(&c.card_type) && game.can_play_card(&c.card_id, None).ok)
                .collect();
            let amt = |c: &HandCard| self.amount(&c.card_type).unwrap_or(0);
            let mut fits: Vec<HandCard> = hand.iter().filter(|c| amt(c) <= room).cloned().collect();
            js_sort(&mut fits, |a, b| (amt(b) - amt(a)) as f64);
            let card = match fits.first() {
                Some(c) => Some(c.clone()),
                None => {
                    let mut h = hand.clone();
                    js_sort(&mut h, |a, b| (amt(a) - amt(b)) as f64);
                    h.first().cloned()
                }
            };
            let Some(card) = card else {
                return;
            };
            if !game.play_card(&card.card_id, None).ok {
                return;
            }
        }
    }
}

fn new_cpu<'a>(game: &Game, rng: &'a mut Mulberry32, on_defense: OnDefense<'a>) -> Cpu<'a> {
    Cpu {
        rng,
        on_defense,
        cards: game.config.cards.clone(),
        upgrades: game.config.upgrades.clone().unwrap_or_default(),
        lane_length: game.config.rules.lane_length,
    }
}

/// メインでカードを出す（出さなくてもよい。ターンは終えない）。JS の STRATEGIES[name].takeTurn と同じ
pub fn take_turn(
    game: &mut Game,
    pid: &str,
    strategy: CpuStrategy,
    rng: &mut Mulberry32,
    on_defense: OnDefense,
) {
    let mut cpu = new_cpu(game, rng, on_defense);
    if strategy == CpuStrategy::Pass {
        return;
    }
    cpu.refill_mp(game, pid);
    let castle_spells = cpu.types_with_effect("damageEnemyCastle");
    match strategy {
        CpuStrategy::Random => {
            // 出せるカードからランダムに出す。メインを出したら、あとは半分の確率で続ける
            for _ in 0..10 {
                let playable = cpu.view(game, pid).playable;
                if playable.is_empty() {
                    return;
                }
                let c = pick(&playable, cpu.rng).unwrap();
                let any = |_: &Game, ts: &[PlayTarget], r: &mut Mulberry32| pick(ts, r);
                cpu.play_with(game, &c.card_id, Some(&any));
                if game.get_state(Some(pid)).players[pid].played_this_turn
                    && cpu.rng.next_f64() < 0.5
                {
                    return;
                }
            }
        }
        CpuStrategy::Aggro => {
            let mut list = castle_spells;
            list.extend(cpu.soldier_types());
            cpu.play_repeat(game, pid, &list);
        }
        CpuStrategy::Smart => {
            cpu.buy_upgrades(game, pid);
            cpu.smart_turn(game, pid);
            cpu.play_supports(game, pid, true);
        }
        CpuStrategy::Defensive => {
            cpu.play_supports(game, pid, false);
            let mut list = cpu.types_with_effect("healOwnCastle");
            list.extend(cpu.types_with_effect("damageEnemySoldiers"));
            list.extend(cpu.soldier_types());
            list.extend(castle_spells);
            cpu.play_repeat(game, pid, &list);
        }
        CpuStrategy::Rush => {
            cpu.buy_upgrades(game, pid);
            let mut list = castle_spells;
            list.extend(cpu.soldier_types());
            cpu.play_repeat(game, pid, &list);
            cpu.play_supports(game, pid, false);
        }
        CpuStrategy::Guard => {
            // 兵士で守る：相手の兵士が自分の城から2マス以内に来たら兵士を出す。それ以外は smart
            let v = cpu.view(game, pid);
            let l = cpu.lane_length as i64;
            let near = v
                .enemies
                .iter()
                .any(|(_, e)| e.soldiers.iter().any(|s| s.position as i64 >= l - 3));
            cpu.buy_upgrades(game, pid);
            let soldiers = cpu.soldier_types();
            if !(near && cpu.play_first(game, &v.playable, &soldiers)) {
                cpu.smart_turn(game, pid);
            }
            cpu.play_supports(game, pid, true);
        }
        CpuStrategy::Pass => {}
    }
}

/// 攻撃を受けたときの返事（防御カードを出す。出さなくてもよい。最後は必ず受ける）。JS の respondDefense
pub fn respond(game: &mut Game, pid: &str, strategy: CpuStrategy, rng: &mut Mulberry32) {
    let policy = strategy.policy();
    let cards = game.config.cards.clone();
    let amount_of = |c: &HandCard| cards.get(&c.card_type).and_then(|d| d.amount).unwrap_or(0);
    for _ in 0..20 {
        let st = game.get_state(Some(pid));
        let Some(d) = st.defense.clone() else {
            return;
        };
        if st.phase != "defend" || d.defender_id != pid {
            return;
        }
        if policy == Policy::Never {
            break;
        }
        let me = st.players[pid].clone();
        let mut options: Vec<HandCard> = me
            .hand
            .clone()
            .unwrap_or_default()
            .into_iter()
            .filter(|c| {
                game.can_defend(&c.card_id, None).ok
                    || game.can_defend(&c.card_id, None).needs_target == Some(true)
            })
            .collect();
        js_sort(&mut options, |a, b| (amount_of(b) - amount_of(a)) as f64);
        if options.is_empty() {
            break;
        }
        let card: HandCard;
        let mut target: Option<PlayTarget> = None;
        if policy == Policy::Random {
            if rng.next_f64() >= 0.5 {
                break;
            }
            card = pick(&options, rng).unwrap();
            target = pick(&game.get_defense_targets(&card.card_id), rng);
        } else if d.kind == "castle" {
            // 城：城HPが半分を切りそうなとき、または大きなダメージのときに城壁を出す（反射・身代わりを先に）
            let worth = policy == Policy::Always
                || d.amount >= 6
                || (me.castle_hp - d.amount) as f64 <= me.castle_max_hp as f64 / 2.0;
            if !worth {
                break;
            }
            let counter = options.iter().find(|c| {
                matches!(
                    cards.get(&c.card_type).and_then(|x| x.effect.as_deref()),
                    Some("reflectSpell" | "nullifySoldier")
                )
            });
            card = counter.cloned().unwrap_or_else(|| options[0].clone());
        } else {
            // 兵士：やられそうな兵士（いちばん強いもの）に、それを守れる盾を出す
            let ids = d.soldier_ids.clone().unwrap_or_default();
            let mut victims: Vec<Soldier> = me
                .soldiers
                .iter()
                .filter(|x| ids.contains(&x.soldier_id))
                .cloned()
                .collect();
            js_sort(&mut victims, |a, b| (b.attack - a.attack) as f64);
            let dying = victims
                .iter()
                .find(|x| x.hp + x.shield <= d.amount)
                .cloned();
            let v = if policy == Policy::Always {
                victims.first().cloned()
            } else {
                dying
            };
            let Some(v) = v else {
                break;
            };
            let saves: Vec<HandCard> = options
                .iter()
                .filter(|c| v.hp + v.shield + amount_of(c) > d.amount)
                .cloned()
                .collect();
            card = saves.last().cloned().unwrap_or_else(|| options[0].clone());
            target = Some(PlayTarget {
                soldier_id: Some(v.soldier_id.clone()),
                ..Default::default()
            });
        }
        if !game.defend(&card.card_id, target.as_ref()).ok {
            break;
        }
    }
    if game.phase() == "defend" {
        let _ = game.pass_defense();
    }
}

/// 捨てるカード（count 枚。ランダム。JS の randomDiscard）
pub fn choose_discard(game: &Game, pid: &str, rng: &mut Mulberry32, count: usize) -> Vec<String> {
    let mut hand = game.get_state(Some(pid)).players[pid]
        .hand
        .clone()
        .unwrap_or_default();
    let mut out = Vec::new();
    for _ in 0..count {
        if hand.is_empty() {
            break;
        }
        let i = ((rng.next_f64() * hand.len() as f64).floor() as usize).min(hand.len() - 1);
        out.push(hand.remove(i).card_id);
    }
    out
}

/// マリガンで戻すカード：兵士が1枚もない手札なら全部、それ以外は戻さない（JS の mulliganChoice。スキルなし）
pub fn mulligan_choice(game: &Game, pid: &str) -> Vec<String> {
    let hand = game.get_state(Some(pid)).players[pid]
        .hand
        .clone()
        .unwrap_or_default();
    let has_soldier = hand.iter().any(|c| {
        game.config
            .cards
            .get(&c.card_type)
            .is_some_and(|d| d.kind == "soldier")
    });
    if has_soldier {
        Vec::new()
    } else {
        hand.into_iter().map(|c| c.card_id).collect()
    }
}

/// 攻撃を受けている人（CPU）の返事を、防御待ちがなくなるまで進める（JS の sim.js の settleDefense）
pub fn settle_defense(
    game: &mut Game,
    rng: &mut Mulberry32,
    strategy_of: &dyn Fn(&str) -> CpuStrategy,
) {
    for _ in 0..50 {
        if game.phase() != "defend" {
            return;
        }
        let Some(defender) = game.get_state(None).defense.map(|d| d.defender_id) else {
            return;
        };
        respond(game, &defender, strategy_of(&defender), rng);
    }
}

/// CPU の1手番（オンラインのサーバー・ひとりで遊ぶの wasm が使う）。
/// 自分が防御を選ぶ番なら返事をする。自分のメインなら戦い方どおりに出して、ターンを終える（手札が多ければ捨てる）。
/// 相手（人）が防御を選んでいるあいだは何もしない（人の返事を待つ）
pub fn run_cpu_turn(game: &mut Game, pid: &str, strategy: CpuStrategy, rng: &mut Mulberry32) {
    if game.phase() == "defend" {
        let defender = game.get_state(None).defense.map(|d| d.defender_id);
        if defender.as_deref() == Some(pid) {
            respond(game, pid, strategy, rng);
        }
        return;
    }
    if game.phase() == "discard" && game.current_player_id() == pid {
        discard_over(game, pid, rng);
        return;
    }
    if game.phase() != "main" || game.current_player_id() != pid {
        return;
    }
    let mut wait = |_: &mut Game, _: &mut Mulberry32| {};
    take_turn(game, pid, strategy, rng, &mut wait);
    if game.phase() == "main" && game.current_player_id() == pid {
        let _ = game.end_turn();
        if game.phase() == "discard" {
            discard_over(game, pid, rng);
        }
    }
}

fn discard_over(game: &mut Game, pid: &str, rng: &mut Mulberry32) {
    let st = game.get_state(Some(pid));
    let me = &st.players[pid];
    let need = me
        .hand
        .as_ref()
        .map(|h| h.len())
        .unwrap_or(0)
        .saturating_sub(me.max_hand);
    let chosen = choose_discard(game, pid, rng, need);
    let _ = game.discard(&chosen);
}

/// シミュレーションの1歩（JS の tests/sim/sim.js の runMatch のループの中身と同じ。決着していれば何もしない）。
/// 防御待ちなら受ける人が返事、捨てる場面なら捨てる、メインなら戦い方どおりに出してターンを終える
pub fn sim_step(game: &mut Game, rng: &mut Mulberry32, strategy_of: &dyn Fn(&str) -> CpuStrategy) {
    match game.phase() {
        "gameOver" => {}
        "defend" => settle_defense(game, rng, strategy_of),
        "discard" => {
            let pid = game.current_player_id().to_string();
            discard_over(game, &pid, rng);
        }
        _ => {
            let pid = game.current_player_id().to_string();
            let mut settle = |g: &mut Game, r: &mut Mulberry32| settle_defense(g, r, strategy_of);
            take_turn(game, &pid, strategy_of(&pid), rng, &mut settle);
            if game.phase() == "gameOver" {
                return;
            }
            let _ = game.end_turn();
        }
    }
}
