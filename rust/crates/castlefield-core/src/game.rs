use std::collections::BTreeMap;

use crate::action::{GameAction, LoggedAction};
use crate::data::{CardDef, GameConfig, RulesDef};
use crate::events::GameEvent;
use crate::model::{
    ActionResult, DefenseState, GameStateView, HandCard, Monster, PlayTarget, PlayerView,
    PoisonStatus, Road, Soldier, SpiritView, Statuses, WeatherView,
};
use crate::rng::Mulberry32;

#[derive(Debug, Clone)]
struct PendingDefense {
    defender_id: String,
    attacker_id: String,
    kind: String, // "castle" | "soldiers"
    amount: i32,
    source_kind: String,
    // JS版の pending.spellType に対応。今は読む処理がないが、防御の状態をJS版と同じ形で持っておくために残す（消すと呼び出し側の引数も変わる）
    #[allow(dead_code)]
    spell_type: Option<String>,
    attacker_soldier_id: Option<String>,
    soldier_ids: Vec<String>,
    /// soldier_ids ごとのダメージ（空なら全員 amount。チェーン・ブラストのまわりは半分）
    soldier_amounts: Vec<i32>,
    can_reflect: bool,
    can_decoy: bool,
    /// 城への魔法のあとに続けること（命の簒奪・ヴァンパイアの回復。JS の requestDefense の apply / after）
    after: Option<AfterDefense>,
}

#[derive(Debug, Clone)]
enum AfterDefense {
    /// 命の簒奪：城HPを実際に減らしたぶん healer の城を回復（当たったときだけ。反射されたら回復しない）
    DrainHeal { healer: String },
    /// ヴァンパイア：当たっても・防がれても・反射されても、決着していなければ healer の城を amount 回復
    Heal { healer: String, amount: i32 },
}

#[derive(Debug, Clone)]
struct SpiritSlot {
    spirit_type: String,
    spirit: String,
    amount: i32,
    turns_left: i32,
    target_id: Option<String>,
    /// 呼んだターン（そのターンの終わりには減らない。JS の fresh）
    fresh: bool,
}

#[derive(Debug, Clone)]
struct InternalPlayer {
    castle_hp: i32,
    castle_max_hp: i32,
    hand: Vec<HandCard>,
    played_this_turn: bool,
    coin_cards_this_turn: i32,
    eliminated: bool,
    cards_played_this_turn: usize,
    soldiers_played_this_turn: usize,
    armor: i32,
    coins: i32,
    mp: i32,
    max_mp: i32,
    castle_type: Option<String>,
    max_hand: usize,
    castle_poison: Option<PoisonStatus>,
    soldiers: Vec<Soldier>,
    deck: Vec<String>,
    discard: Vec<String>,
    exhausted: Vec<String>,
    upgrade_counts: BTreeMap<String, u32>,
    army_attack_bonus: i32,
    army_hp_bonus: i32,
    spirits: Vec<SpiritSlot>,
    overdrive: bool,
    /// 運命の祈り：次の draws 枚のドローを、from 以上のレアリティを boost 倍にした排出率で引き当てる（JS の player.luck）
    luck: Option<LuckState>,
    /// 幸運の加護：ドローのたびに chance の確率で、同じように引き当てる（JS の player.permLuck）
    perm_luck: Option<LuckState>,
}

/// 排出率を上げて引き当てる強化の状態（draws は運命の祈りの残り、chance は幸運の加護の確率）
#[derive(Debug, Clone)]
struct LuckState {
    draws: i32,
    chance: f64,
    boost: f64,
    from: String,
}

#[derive(Debug, Clone)]
pub struct Game {
    pub config: GameConfig,
    rng: Mulberry32,
    /// 席順（p1…pN のまま。先攻は first_idx で覚える。道のID・周回の上限の同点判定は席順で決まる。JS と同じ）
    player_order: Vec<String>,
    /// 先攻の席（JS の firstPlayer）。周回はこの席（が抜けていれば、その次から数えて残っている人）のターンで増える
    first_idx: usize,
    /// 忍者（見えない兵士）の兵士ID → 持ち主の陣地。イベントに stealth を付けるのに使う（JS の stealthSides）
    ninja_owner: BTreeMap<String, String>,
    players: BTreeMap<String, InternalPlayer>,
    roads: Vec<Road>,
    monsters: Vec<Monster>,
    shared_deck: Vec<String>,
    shared_discard: Vec<String>,
    shared_exhausted: Vec<String>,
    round: u32,
    turn: u32,
    current_idx: usize,
    phase: String,
    winner: Option<String>,
    stage: String,
    time: String,
    /// 夜の残りの周回（昼なら0）
    night_rounds_left: i32,
    weather: Option<WeatherView>,
    pending_defense: Option<PendingDefense>,
    next_card_seq: u32,
    next_soldier_seq: u32,
    next_monster_seq: u32,
    /// 2人の間（道の組）ごとの、次に魔物が出てよい周回の手前（JS の monsterCooldown：round + monsterCooldownRounds + 1。これより後の周回で出る）
    monster_cooldown: BTreeMap<String, u32>,
    mulligan_done: Vec<String>,
    /// 兵士が城に着いて防御を聞いているあいだ、まだ動いていない兵士（進軍する人・兵士の順）。返事のあとで続きを進める（JS の advanceSoldiers(player, queue)）
    march_resume: Option<(String, Vec<String>)>,
    events: Vec<GameEvent>,
    /// 呼ばれた操作の記録（`enable_action_log` で始める。サーバーが部屋を保存して、再起動のあとにやり直すため）。
    /// None なら記録しない。断られて盤面も変わらなかった操作は残さない。操作の中から呼ぶ操作（play_card → defend など）は記録しない（外から呼んだものだけ）
    action_log: Option<Vec<LoggedAction>>,
    /// いま中にいる、記録つきの操作の深さ（0 なら外）。操作の途中で panic すると 0 に戻らないので、記録が壊れたと分かる
    log_depth: u32,
}

fn beats_element(a: &str, b: &str) -> bool {
    matches!(
        (a, b),
        ("water", "fire") | ("fire", "wind") | ("wind", "earth") | ("earth", "water")
    )
}

impl Game {
    pub fn new(config: GameConfig) -> Result<Self, String> {
        if config.cards.is_empty() {
            return Err("cards must not be empty".into());
        }
        let rules = &config.rules;
        let player_count = rules.player_count.max(2);
        let mut rng = Mulberry32::new(config.seed);

        let player_order: Vec<String> = (1..=player_count).map(|i| format!("p{i}")).collect();
        // 先攻（コイントス）：席順は回さずに、先攻の席だけ覚える（前は席順を回していて、道のID・周回の上限の同点判定が JS とずれた）
        let first_idx = match config.setup.as_ref().and_then(|s| s.first_player.as_ref()) {
            Some(fp) => player_order.iter().position(|id| id == fp).ok_or_else(|| {
                format!(
                    "setup.firstPlayer は {} のどれかにしてください",
                    player_order.join(" / ")
                )
            })?,
            None => 0,
        };
        let lane_count = rules.lane_count.max(1);
        let lane_length = rules.lane_length.max(1);

        let mut roads = Vec::new();
        for i in 0..player_order.len() {
            let j = (i + 1) % player_order.len();
            if player_order.len() == 2 && i > 0 {
                break;
            }
            let a = &player_order[i];
            let b = &player_order[j];
            for lane in 0..lane_count {
                let road_id = if lane_count == 1 {
                    format!("{a}-{b}")
                } else {
                    format!("{a}-{b}#{}", lane + 1)
                };
                roads.push(Road {
                    road_id,
                    players: [a.clone(), b.clone()],
                    length: lane_length,
                    lane,
                });
            }
        }

        let mut next_card_seq = 0u32;
        let mut shared_deck = Vec::new();
        if rules.deck_mode == "shared" {
            shared_deck = shared_deck_types(&config, &mut rng);
            shuffle_vec(&mut shared_deck, &mut rng);
        }

        let mut players = BTreeMap::new();
        for (idx, pid) in player_order.iter().enumerate() {
            let castle_id = config
                .setup
                .as_ref()
                .and_then(|s| s.castles.as_ref())
                .and_then(|c| c.get(idx))
                .cloned()
                .unwrap_or_else(|| "standard".into());
            let castle_def = config.castles.as_ref().and_then(|c| c.get(&castle_id));
            let hp_bonus = castle_def.map(|c| c.hp_bonus).unwrap_or(0);
            let hand_bonus = castle_def.map(|c| c.max_hand_bonus).unwrap_or(0);
            let second_hp = if idx > 0 {
                rules.second_player_castle_bonus
            } else {
                0
            };
            let max_hp = (rules.castle_max_hp + hp_bonus + second_hp).max(1);
            let max_hand = ((rules.max_hand as i32) + hand_bonus).max(2) as usize;

            let mut p_deck = Vec::new();
            if rules.deck_mode != "shared" {
                let deck_id = config
                    .setup
                    .as_ref()
                    .and_then(|s| s.decks.as_ref())
                    .and_then(|d| d.get(idx))
                    .cloned();
                if let Some(did) = deck_id {
                    if let Some(ddef) = config.decks.as_ref().and_then(|d| d.get(&did)) {
                        for (ct, cnt) in &ddef.cards {
                            if config.cards.contains_key(ct) {
                                for _ in 0..*cnt {
                                    p_deck.push(ct.clone());
                                }
                            }
                        }
                    }
                }
                if p_deck.is_empty() {
                    p_deck = build_weighted_deck(&config.cards, 40, &mut rng);
                }
                shuffle_vec(&mut p_deck, &mut rng);
            }

            let p = InternalPlayer {
                castle_hp: max_hp,
                castle_max_hp: max_hp,
                hand: Vec::new(),
                played_this_turn: false,
                coin_cards_this_turn: 0,
                eliminated: false,
                cards_played_this_turn: 0,
                soldiers_played_this_turn: 0,
                armor: 0,
                coins: rules.initial_coins,
                mp: rules.initial_mp.min(rules.max_mp).max(0),
                max_mp: rules.max_mp,
                castle_type: Some(castle_id),
                max_hand,
                castle_poison: None,
                soldiers: Vec::new(),
                deck: p_deck,
                discard: Vec::new(),
                exhausted: Vec::new(),
                upgrade_counts: BTreeMap::new(),
                army_attack_bonus: 0,
                army_hp_bonus: 0,
                spirits: Vec::new(),
                overdrive: false,
                luck: None,
                perm_luck: None,
            };

            players.insert(pid.clone(), p);
        }

        // 初期手札（JS と同じ順）：席順に initialHand 枚ずつ → 先攻以外の人に secondPlayerHandBonus 枚。
        // 後攻の補正（城壁・MP）も先攻以外の人（前は席が2番目以降の人で、p2 が先攻のときに逆になっていた）
        let shared_mode = rules.deck_mode == "shared";
        let mut deal = |p: &mut InternalPlayer,
                        shared_deck: &mut Vec<String>,
                        n: usize,
                        rng: &mut Mulberry32| {
            for _ in 0..n {
                let ct = if shared_mode {
                    draw_from_piles(shared_deck, &mut Vec::new(), rng)
                } else {
                    draw_from_piles(&mut p.deck, &mut Vec::new(), rng)
                };
                let Some(ct) = ct else { break };
                next_card_seq += 1;
                p.hand.push(HandCard {
                    card_id: format!("c{next_card_seq:02}"),
                    card_type: ct,
                });
            }
        };
        for pid in &player_order {
            deal(
                players.get_mut(pid).unwrap(),
                &mut shared_deck,
                rules.initial_hand,
                &mut rng,
            );
        }
        for (idx, pid) in player_order.iter().enumerate() {
            if idx == first_idx {
                continue;
            }
            let p = players.get_mut(pid).unwrap();
            deal(
                p,
                &mut shared_deck,
                rules.second_player_hand_bonus,
                &mut rng,
            );
            if rules.second_player_armor > 0 {
                p.armor = if rules.armor_max > 0 {
                    rules.armor_max.min(rules.second_player_armor)
                } else {
                    rules.second_player_armor
                };
            }
            if rules.second_player_mp > 0 {
                p.mp = (p.mp + rules.second_player_mp).min(p.max_mp);
            }
        }
        // ステージは山札を作ったあとに選ぶ（JS と同じ。ステージを使わないときの山札の並びを変えないため）
        let stage = pick_stage(&config, &mut rng);

        Ok(Self {
            config,
            rng,
            player_order,
            first_idx,
            ninja_owner: BTreeMap::new(),
            players,
            roads,
            monsters: Vec::new(),
            shared_deck,
            shared_discard: Vec::new(),
            shared_exhausted: Vec::new(),
            round: 0,
            turn: 0,
            current_idx: first_idx,
            phase: "ready".into(),
            winner: None,
            stage,
            time: "day".into(),
            night_rounds_left: 0,
            weather: None,
            pending_defense: None,
            next_card_seq,
            next_soldier_seq: 0,
            next_monster_seq: 0,
            monster_cooldown: BTreeMap::new(),
            mulligan_done: Vec::new(),
            march_resume: None,
            events: Vec::new(),
            action_log: None,
            log_depth: 0,
        })
    }

    /// たまったイベントを出す。忍者に関わるイベントは、持ち主の陣地（stealth）を付けた包みにする（JS の emit と同じ。
    /// 相手には visibility.js / サーバーの filter_event_for が送らない）
    pub fn drain_events(&mut self) -> Vec<GameEvent> {
        let evs = std::mem::take(&mut self.events);
        if self.ninja_owner.is_empty() {
            return evs;
        }
        evs.into_iter()
            .map(|e| {
                match e
                    .soldier_ref()
                    .and_then(|sid| self.ninja_owner.get(sid))
                    .cloned()
                {
                    Some(side) => GameEvent::Stealth {
                        stealth: side,
                        event: Box::new(e),
                    },
                    None => e,
                }
            })
            .collect()
    }

    pub fn current_player_id(&self) -> &str {
        &self.player_order[self.current_idx]
    }

    /// 今動く人：防御を選んでいるあいだは守る人、それ以外は手番の人（CPU を動かすときに使う）
    pub fn acting_player_id(&self) -> &str {
        match &self.pending_defense {
            Some(d) if self.phase == "defend" => &d.defender_id,
            _ => self.current_player_id(),
        }
    }

    pub fn phase(&self) -> &str {
        &self.phase
    }

    fn start_inner(&mut self) -> Vec<GameEvent> {
        if self.phase != "ready" {
            return Vec::new();
        }
        if self.config.rules.mulligan {
            self.phase = "mulligan".into();
            self.events.push(GameEvent::MulliganStarted {
                player_ids: self.player_order.clone(),
                first_player: self.player_order[self.first_idx].clone(),
            });
            return self.drain_events();
        }
        self.begin_turn(self.first_idx);
        self.drain_events()
    }

    pub fn get_state(&self, viewer_id: Option<&str>) -> GameStateView {
        let mut pviews = BTreeMap::new();
        for (pid, p) in &self.players {
            let show_hand = viewer_id == Some(pid.as_str());
            // 忍者（見えない兵士）は、味方（同じ陣地＝本人）にしか見せない。viewer が None でも見せない（JS の getState）
            let soldiers: Vec<Soldier> = if show_hand {
                p.soldiers.clone()
            } else {
                p.soldiers
                    .iter()
                    .filter(|s| !is_ninja(s))
                    .cloned()
                    .collect()
            };
            pviews.insert(
                pid.clone(),
                PlayerView {
                    castle_hp: p.castle_hp,
                    castle_max_hp: p.castle_max_hp,
                    hand: if show_hand {
                        Some(p.hand.clone())
                    } else {
                        None
                    },
                    hand_count: p.hand.len(),
                    played_this_turn: p.played_this_turn,
                    eliminated: p.eliminated,
                    cards_played_this_turn: p.cards_played_this_turn,
                    soldiers_played_this_turn: p.soldiers_played_this_turn,
                    armor: p.armor,
                    coins: p.coins,
                    mp: p.mp,
                    max_mp: p.max_mp,
                    castle_poison: p.castle_poison.as_ref().map(|c| c.amount),
                    castle_poison_turns: p.castle_poison.as_ref().and_then(|c| c.turns),
                    castle_type: p.castle_type.clone(),
                    max_hand: p.max_hand,
                    soldiers,
                    spirit: p.spirits.first().map(|sp| SpiritView {
                        spirit_type: sp.spirit_type.clone(),
                        spirit: sp.spirit.clone(),
                        amount: sp.amount,
                        turns: sp.turns_left,
                        target_id: sp.target_id.clone(),
                    }),
                    luck: p.luck.as_ref().map(|l| (l.draws, l.boost)),
                    perm_luck: p.perm_luck.as_ref().map(|l| (l.chance, l.boost)),
                },
            );
        }

        let (deck_count, discard_count, exhausted_count) =
            if self.config.rules.deck_mode == "shared" {
                (
                    Some(self.shared_deck.len()),
                    Some(self.shared_discard.len()),
                    Some(self.shared_exhausted.len()),
                )
            } else if let Some(v) = viewer_id.and_then(|id| self.players.get(id)) {
                (
                    Some(v.deck.len()),
                    Some(v.discard.len()),
                    Some(v.exhausted.len()),
                )
            } else {
                (None, None, None)
            };

        GameStateView {
            deck_mode: self.config.rules.deck_mode.clone(),
            player_order: self.player_order.clone(),
            round: self.round,
            turn: self.turn,
            current_player: self.current_player_id().to_string(),
            phase: self.phase.clone(),
            defense: self.pending_defense.as_ref().map(|d| DefenseState {
                defender_id: d.defender_id.clone(),
                attacker_id: d.attacker_id.clone(),
                kind: d.kind.clone(),
                amount: d.amount,
                soldier_ids: if d.soldier_ids.is_empty() {
                    None
                } else {
                    Some(d.soldier_ids.clone())
                },
            }),
            winner: self.winner.clone(),
            deck_count,
            discard_count,
            exhausted_count,
            stage: self.stage.clone(),
            time: self.time.clone(),
            night_rounds_left: if self.time == "night" {
                self.night_rounds_left
            } else {
                0
            },
            first_player: self.player_order[self.first_idx].clone(),
            mulligan_pending: (self.phase == "mulligan").then(|| {
                self.player_order
                    .iter()
                    .filter(|id| !self.mulligan_done.contains(id))
                    .cloned()
                    .collect()
            }),
            weather: self.weather.clone(),
            monsters: self.monsters.clone(),
            roads: self.roads.clone(),
            players: pviews,
        }
    }

    /// 手番・手札・枚数・MP の決まりを確かめる（JS の checkPlayable と同じ順・同じ文）。出せるなら Ok(())
    fn check_playable(&self, card_id: &str) -> Result<(), ActionResult> {
        match self.phase.as_str() {
            "main" => {}
            "ready" => return Err(ActionResult::err("ゲームがまだ始まっていません")),
            "gameOver" => return Err(ActionResult::err("ゲームは終わっています")),
            "discard" => return Err(ActionResult::err("手札を捨てているところです")),
            "defend" => return Err(ActionResult::err("相手が防御を選んでいます")),
            "mulligan" => return Err(ActionResult::err("最初の手札を選んでいるところです")),
            _ => return Err(ActionResult::err("いまはカードを出せません")),
        }
        let pid = self.current_player_id();
        let Some(player) = self.players.get(pid) else {
            return Err(ActionResult::err("プレイヤーが見つかりません"));
        };
        let Some(hc) = player.hand.iter().find(|c| c.card_id == card_id) else {
            let other = self
                .players
                .iter()
                .any(|(id, p)| id != pid && p.hand.iter().any(|c| c.card_id == card_id));
            return Err(ActionResult::err(if other {
                "あなたの番ではありません"
            } else {
                "そのカードは手札にありません"
            }));
        };
        let Some(def) = self.config.cards.get(&hc.card_type) else {
            return Err(ActionResult::err("不明なカードです"));
        };
        let eff = def.effect.as_deref().unwrap_or("");
        // 適応は合成専用。枠の決まりより先に答える
        if eff == "wild" {
            return Err(ActionResult::err(
                "適応は合成に使うカードです（出せません）",
            ));
        }
        // 兵士は1ターン soldiersPerTurn 枚、メイン（攻撃の魔法など）は1枚。付加（武器）・防御・補助（精霊・コイン・MP など）は何枚でも
        match Self::slot_of(def) {
            "soldier"
                if player.soldiers_played_this_turn >= self.config.rules.soldiers_per_turn =>
            {
                return Err(ActionResult::err(format!(
                    "このターンに出せる兵士は{}枚までです",
                    self.config.rules.soldiers_per_turn
                )));
            }
            "main" if player.played_this_turn => {
                return Err(ActionResult::err(
                    "このターンはもうメインのカードを出しました",
                ));
            }
            _ => {}
        }
        let per_turn = self.config.rules.coin_cards_per_turn;
        if (eff == "gainCoins" || def.dice.as_deref() == Some("coin"))
            && per_turn > 0
            && player.coin_cards_this_turn >= per_turn
        {
            return Err(ActionResult::err(format!(
                "コインのカードは1ターンに{per_turn}枚までです"
            )));
        }
        let mp_cost = self.mp_cost_of(def);
        if mp_cost > player.mp {
            return Err(ActionResult::err(format!(
                "MPが足りません（{}必要・あと{}）",
                mp_cost,
                mp_cost - player.mp
            )));
        }
        Ok(())
    }

    pub fn can_play_card(&self, card_id: &str, target: Option<&PlayTarget>) -> ActionResult {
        if self.phase == "defend" {
            return self.can_defend(card_id, target);
        }
        if let Err(e) = self.check_playable(card_id) {
            return e;
        }
        let pid = self.current_player_id().to_string();
        let def = self.players[&pid]
            .hand
            .iter()
            .find(|c| c.card_id == card_id)
            .and_then(|hc| self.config.cards.get(&hc.card_type))
            .expect("check_playable で確かめた");
        let targets = self.list_targets(card_id);
        if targets.is_empty() {
            return ActionResult::err(self.no_target_reason(&pid, def));
        }
        if target.is_none() && targets.len() > 1 {
            return ActionResult::needs_target("対象を選んでください");
        }
        if let Some(t) = target {
            if !targets.contains(t) {
                return ActionResult::err("その対象には出せません");
            }
        }
        ActionResult::ok()
    }

    /// そのカードを今出せる対象の一覧（読むだけ）。出せないとき（手番・枚数・MP の決まりに合わないときも）は空（JS の getTargets）
    pub fn get_targets(&self, card_id: &str) -> Vec<PlayTarget> {
        if self.phase == "defend" {
            return self.get_defense_targets(card_id);
        }
        if self.check_playable(card_id).is_err() {
            return Vec::new();
        }
        self.list_targets(card_id)
    }

    /// カードを出せる対象の一覧（手番・枚数・MP は見ない。JS の listTargets）
    fn list_targets(&self, card_id: &str) -> Vec<PlayTarget> {
        if self.phase != "main" {
            return Vec::new();
        }
        let pid = self.current_player_id().to_string();
        let Some(player) = self.players.get(&pid) else {
            return Vec::new();
        };
        let Some(hc) = player.hand.iter().find(|c| c.card_id == card_id) else {
            return Vec::new();
        };
        let Some(def) = self.config.cards.get(&hc.card_type) else {
            return Vec::new();
        };
        let eff = def.effect.as_deref().unwrap_or("");
        let enemies: Vec<String> = self
            .player_order
            .iter()
            .filter(|id| *id != &pid && !self.players[*id].eliminated)
            .cloned()
            .collect();

        match def.kind.as_str() {
            "soldier" => {
                let mut out = Vec::new();
                for r in &self.roads {
                    if let Some(opp) = other_on_road(r, &pid) {
                        out.push(PlayTarget {
                            player_id: Some(opp),
                            road_id: Some(r.road_id.clone()),
                            ..Default::default()
                        });
                    }
                }
                out
            }
            "weapon" => player
                .soldiers
                .iter()
                .map(|s| PlayTarget {
                    soldier_id: Some(s.soldier_id.clone()),
                    ..Default::default()
                })
                .collect(),
            "defense" => {
                if eff == "shieldSoldier" {
                    player
                        .soldiers
                        .iter()
                        .map(|s| PlayTarget {
                            soldier_id: Some(s.soldier_id.clone()),
                            ..Default::default()
                        })
                        .collect()
                } else if eff == "armorCastle" && !self.armor_full(&pid, def) {
                    vec![PlayTarget {
                        player_id: Some(pid),
                        ..Default::default()
                    }]
                } else {
                    Vec::new()
                }
            }
            "spell" => match eff {
                "wild" => Vec::new(),
                // 刻の魔法：ムーンライズは昼のとき、ドーンブレイクは夜のときだけ
                "setTime" if def.time.as_deref() == Some(self.time.as_str()) => Vec::new(),
                // 自分の城が落ちるほどのときは出せない（自滅させない）
                "ignitionBurst" if player.castle_hp <= def.self_damage.unwrap_or(6) + 1 => {
                    Vec::new()
                }
                "sacrificeAttack" if player.castle_hp <= def.self_damage.unwrap_or(6) => Vec::new(),
                "armorBlast" if player.armor <= 0 => Vec::new(),
                "curePoison"
                    if player.castle_poison.is_none()
                        && !player.soldiers.iter().any(|x| x.statuses.poison.is_some()) =>
                {
                    Vec::new()
                }
                // 爆発：場に（見える）兵士がだれかいれば出せる。対象は自分
                "damageAllSoldiers" => {
                    let any = self.player_order.iter().any(|id| {
                        !self.players[id].eliminated
                            && self.players[id].soldiers.iter().any(|x| !is_ninja(x))
                    });
                    if any {
                        vec![PlayTarget {
                            player_id: Some(pid),
                            ..Default::default()
                        }]
                    } else {
                        Vec::new()
                    }
                }
                "healOwnCastle" if player.castle_hp >= player.castle_max_hp => Vec::new(),
                "gainMp" if self.config.rules.max_mp <= 0 || player.mp >= player.max_mp => {
                    Vec::new()
                }
                // スライム：城HPと MP のどちらかがまだ増えるなら出せる
                "healCastleOrMp"
                    if player.castle_hp >= player.castle_max_hp
                        && (self.config.rules.max_mp <= 0 || player.mp >= player.max_mp) =>
                {
                    Vec::new()
                }
                // トレント：城の回復か城壁のどちらかが効くなら出せる
                "healAndArmor"
                    if player.castle_hp >= player.castle_max_hp
                        && self.armor_full_amount(&pid, def.armor.unwrap_or(0)) =>
                {
                    Vec::new()
                }
                "healOwnCastle" | "redrawHand" | "gainCoins" | "gainMp" | "curePoison"
                | "setTime" | "changeWeather" | "healAndArmor" | "healCastleOrMp" => {
                    vec![PlayTarget {
                        player_id: Some(pid),
                        ..Default::default()
                    }]
                }
                "damageEnemyCastle" => {
                    let mut out: Vec<PlayTarget> = enemies
                        .iter()
                        .map(|e| PlayTarget {
                            player_id: Some(e.clone()),
                            ..Default::default()
                        })
                        .collect();
                    // 魔物は、自分の道（自分が両はしのどちらか）にいるものだけ。城への魔法ならどれでも狙える（JS と同じ）
                    {
                        for m in self.monsters.iter().filter(|m| {
                            self.roads
                                .iter()
                                .any(|r| r.road_id == m.road_id && r.players.contains(&pid))
                        }) {
                            out.push(PlayTarget {
                                monster_id: Some(m.monster_id.clone()),
                                ..Default::default()
                            });
                        }
                    }
                    out
                }
                // 選んだ1レーンだけに効く魔法：その道に、効き目が変わる相手の兵士がいる道だけ（JS の LANE_SCOPE_EFFECTS）
                "damageEnemySoldiers" | "freezeEnemySoldiers" | "pushBackEnemySoldiers"
                    if def.scope.as_deref() == Some("lane") && self.config.rules.lane_count > 1 =>
                {
                    self.roads
                        .iter()
                        .filter_map(|r| {
                            let opp = other_on_road(r, &pid)?;
                            self.players[&opp]
                                .soldiers
                                .iter()
                                .any(|x| {
                                    !is_ninja(x)
                                        && x.road_id == r.road_id
                                        && self.changes_soldier(def, x)
                                })
                                .then(|| PlayTarget {
                                    player_id: Some(opp),
                                    road_id: Some(r.road_id.clone()),
                                    ..Default::default()
                                })
                        })
                        .collect()
                }
                // 相手の全レーンに効く魔法：効き目が変わる（見える）兵士がいる相手だけ
                "damageEnemySoldiers" | "freezeEnemySoldiers" | "pushBackEnemySoldiers" => enemies
                    .into_iter()
                    .filter(|e| {
                        self.players[e]
                            .soldiers
                            .iter()
                            .any(|x| !is_ninja(x) && self.changes_soldier(def, x))
                    })
                    .map(|e| PlayTarget {
                        player_id: Some(e),
                        ..Default::default()
                    })
                    .collect(),
                // 盗む：手札を持っている相手だけ
                "stealCard" => enemies
                    .into_iter()
                    .filter(|e| !self.players[e].hand.is_empty())
                    .map(|e| PlayTarget {
                        player_id: Some(e),
                        ..Default::default()
                    })
                    .collect(),
                "chainBlast" => {
                    let mut out = Vec::new();
                    for eid in &enemies {
                        // 見えない兵士（忍者・暗殺者）は選べない（JS の visibleSoldiers）
                        for s in self.players[eid].soldiers.iter().filter(|s| !is_ninja(s)) {
                            out.push(PlayTarget {
                                soldier_id: Some(s.soldier_id.clone()),
                                ..Default::default()
                            });
                        }
                    }
                    out
                }
                "stealCoins" => enemies
                    .into_iter()
                    .filter(|e| self.players[e].coins > 0)
                    .map(|e| PlayTarget {
                        player_id: Some(e),
                        ..Default::default()
                    })
                    .collect(),
                "drainMp" => enemies
                    .into_iter()
                    .filter(|e| self.players[e].mp > 0)
                    .map(|e| PlayTarget {
                        player_id: Some(e),
                        ..Default::default()
                    })
                    .collect(),
                // サイコロ：種類ごとに今使える対象（JS の diceTargets。ランダムはコストを払えるときだけ）
                "dice" => {
                    let kind = def.dice.as_deref().unwrap_or("attack");
                    if kind == "random" && self.payable_costs(&pid, def).is_empty() {
                        Vec::new()
                    } else {
                        self.dice_targets(&pid, kind, def.per.unwrap_or(0.0))
                    }
                }
                // 同じカードの精霊が来ているときは呼べない（JS の listTargets）
                "summonSpirit"
                    if player
                        .spirits
                        .first()
                        .is_some_and(|sp| sp.spirit_type == hc.card_type) =>
                {
                    Vec::new()
                }
                // 精霊：火の精霊は城を攻める相手を選ぶ。ほか（水・風・土）は自分（JS と同じ）
                "summonSpirit" if def.spirit.as_deref() != Some("fire") => vec![PlayTarget {
                    player_id: Some(pid),
                    ..Default::default()
                }],
                // 浄化：治すものか、相手の兵士がいれば自分に向けて出せる（JS と同じ）
                "purifyFlare" => {
                    let me = &self.players[&pid];
                    let cures = me.castle_poison.is_some()
                        || me.soldiers.iter().any(|x| {
                            x.statuses.poison.is_some()
                                || x.statuses.burn.is_some()
                                || x.statuses.frozen > 0
                        });
                    let foes = def.amount.unwrap_or(0) > 0
                        && enemies
                            .iter()
                            .any(|e| self.players[e].soldiers.iter().any(|x| !is_ninja(x)));
                    if cures || foes {
                        vec![PlayTarget {
                            player_id: Some(pid),
                            ..Default::default()
                        }]
                    } else {
                        Vec::new()
                    }
                }
                _ => enemies
                    .into_iter()
                    .map(|e| PlayTarget {
                        player_id: Some(e),
                        ..Default::default()
                    })
                    .collect(),
            },
            _ => Vec::new(),
        }
    }

    fn play_card_inner(&mut self, card_id: &str, target: Option<&PlayTarget>) -> ActionResult {
        if self.phase == "defend" {
            return self.defend(card_id, target);
        }
        let check = self.can_play_card(card_id, target);
        if !check.ok {
            return check;
        }
        let targets = self.get_targets(card_id);
        let chosen = target.cloned().unwrap_or_else(|| targets[0].clone());
        let pid = self.current_player_id().to_string();

        let pos = self.players[&pid]
            .hand
            .iter()
            .position(|c| c.card_id == card_id)
            .unwrap();
        let hand_card = self.players.get_mut(&pid).unwrap().hand.remove(pos);
        let def = self.config.cards[&hand_card.card_type].clone();

        let mp_cost = self.mp_cost_of(&def);
        if mp_cost > 0 {
            let p = self.players.get_mut(&pid).unwrap();
            p.mp = (p.mp - mp_cost).max(0);
            let new_mp = p.mp;
            self.events.push(GameEvent::MpChanged {
                player_id: pid.clone(),
                delta: -mp_cost,
                mp: new_mp,
                reason: "cast".into(),
            });
        }

        match Self::slot_of(&def) {
            "main" => self.players.get_mut(&pid).unwrap().played_this_turn = true,
            "soldier" => {
                self.players
                    .get_mut(&pid)
                    .unwrap()
                    .soldiers_played_this_turn += 1
            }
            _ => {}
        }
        self.players.get_mut(&pid).unwrap().cards_played_this_turn += 1;
        // コインのカード（コインを増やすカード・コインサイコロ）は1ターンに coinCardsPerTurn 枚まで（JS の isCoinCard）
        if def.effect.as_deref() == Some("gainCoins")
            || (def.effect.as_deref() == Some("dice") && def.dice.as_deref() == Some("coin"))
        {
            self.players.get_mut(&pid).unwrap().coin_cards_this_turn += 1;
        }

        self.events.push(GameEvent::CardPlayed {
            player_id: pid.clone(),
            card_id: hand_card.card_id.clone(),
            card_type: hand_card.card_type.clone(),
        });

        // Move card to discard or exhausted（倒した魔物のカードも使い切り置き場へ。JS の throwAway と同じ）
        if def.exhaust.unwrap_or(false) || def.monster.is_some() {
            if self.config.rules.deck_mode == "shared" {
                self.shared_exhausted.push(hand_card.card_type.clone());
            } else {
                self.players
                    .get_mut(&pid)
                    .unwrap()
                    .exhausted
                    .push(hand_card.card_type.clone());
            }
        } else if self.config.rules.deck_mode == "shared" {
            self.shared_discard.push(hand_card.card_type.clone());
        } else {
            self.players
                .get_mut(&pid)
                .unwrap()
                .discard
                .push(hand_card.card_type.clone());
        }

        self.resolve_card(&pid, &hand_card.card_type, &def, &chosen);
        self.check_game_over();
        ActionResult::ok()
    }

    pub fn can_defend(&self, card_id: &str, target: Option<&PlayTarget>) -> ActionResult {
        if self.phase != "defend" {
            return ActionResult::err("今は防御する場面ではありません");
        }
        let Some(def_state) = &self.pending_defense else {
            return ActionResult::err("防御待ちがありません");
        };
        let pid = def_state.defender_id.clone();
        let Some(hc) = self.players[&pid]
            .hand
            .iter()
            .find(|c| c.card_id == card_id)
        else {
            return ActionResult::err("そのカードは手札にありません");
        };
        let Some(def) = self.config.cards.get(&hc.card_type) else {
            return ActionResult::err("不明なカード");
        };
        if def.kind != "defense" {
            return ActionResult::err("防御カードだけ出せます");
        }
        let cost = self.mp_cost_of(def);
        if cost > self.players[&pid].mp {
            return ActionResult::err(format!(
                "MPが足りません（{cost}必要・あと{}）",
                cost - self.players[&pid].mp
            ));
        }
        // JS の defenseTargetsFor と同じ順・同じ文
        let eff = def.effect.as_deref().unwrap_or("");
        if def_state.kind == "castle" {
            match eff {
                "reflectSpell" if !def_state.can_reflect => {
                    return ActionResult::err("反射は魔法にしか使えません");
                }
                "nullifySoldier" if !def_state.can_decoy => {
                    return ActionResult::err("身代わりは城に着いた兵士にしか使えません");
                }
                "reflectSpell" | "nullifySoldier" => {}
                "armorCastle" => {
                    if self.armor_full(&def_state.defender_id, def) {
                        return ActionResult::err(if self.config.rules.armor_max > 0 {
                            format!(
                                "城壁がもう上限（{}）まで積んであります",
                                self.config.rules.armor_max
                            )
                        } else {
                            "同じか、より強い城壁がもう置いてあります".to_string()
                        });
                    }
                }
                _ => {
                    return ActionResult::err(
                        "城が攻められています。城を守るカードを出してください",
                    );
                }
            }
        } else {
            if eff != "shieldSoldier" {
                return ActionResult::err("兵士が攻められています。盾のカードを出してください");
            }
            if def_state.soldier_ids.is_empty() {
                return ActionResult::err("守れる兵士がいません");
            }
        }
        if let Some(t) = target {
            let valid = self.get_defense_targets(card_id);
            if !valid.contains(t) {
                return ActionResult::err("対象が正しくありません");
            }
        }
        ActionResult::ok()
    }

    pub fn get_defense_targets(&self, card_id: &str) -> Vec<PlayTarget> {
        if self.phase != "defend" {
            return Vec::new();
        }
        let Some(def_state) = &self.pending_defense else {
            return Vec::new();
        };
        let pid = &def_state.defender_id;
        let Some(hc) = self.players[pid].hand.iter().find(|c| c.card_id == card_id) else {
            return Vec::new();
        };
        let Some(def) = self.config.cards.get(&hc.card_type) else {
            return Vec::new();
        };
        let eff = def.effect.as_deref().unwrap_or("");
        match eff {
            "reflectSpell" | "nullifySoldier" | "armorCastle" => {
                if (eff == "reflectSpell" && !def_state.can_reflect)
                    || (eff == "nullifySoldier" && !def_state.can_decoy)
                    || (eff == "armorCastle" && def_state.kind != "castle")
                {
                    Vec::new()
                } else {
                    vec![PlayTarget {
                        player_id: Some(pid.clone()),
                        ..Default::default()
                    }]
                }
            }
            "shieldSoldier" => def_state
                .soldier_ids
                .iter()
                .map(|sid| PlayTarget {
                    soldier_id: Some(sid.clone()),
                    ..Default::default()
                })
                .collect(),
            _ => Vec::new(),
        }
    }

    fn defend_inner(&mut self, card_id: &str, target: Option<&PlayTarget>) -> ActionResult {
        let check = self.can_defend(card_id, target);
        if !check.ok {
            return check;
        }
        let def_state = self.pending_defense.clone().unwrap();
        let pid = def_state.defender_id.clone();
        let pos = self.players[&pid]
            .hand
            .iter()
            .position(|c| c.card_id == card_id)
            .unwrap();
        let hc = self.players.get_mut(&pid).unwrap().hand.remove(pos);
        let def = self.config.cards[&hc.card_type].clone();
        let eff = def.effect.as_deref().unwrap_or("");

        // mpAllCards のときは防御カードも MP を使う（JS の defend：手札から出す → MP → 置き場 → cardPlayed）
        let mp_cost = self.mp_cost_of(&def);
        if mp_cost > 0 {
            let p = self.players.get_mut(&pid).unwrap();
            let before = p.mp;
            p.mp = (p.mp - mp_cost).max(0);
            let (delta, mp) = (p.mp - before, p.mp);
            if delta != 0 {
                self.events.push(GameEvent::MpChanged {
                    player_id: pid.clone(),
                    delta,
                    mp,
                    reason: "cast".into(),
                });
            }
        }
        // 1人1つの山札なら、その人の置き場へ（前は共通の置き場に入れていて、防御カードが山札に戻らなかった）。
        // 使い切り置き場へ行くのは exhaust と魔物のカードだけ（JS の throwAway。前は身代わりもいつも使い切りにしていた）
        let shared = self.config.rules.deck_mode == "shared";
        if def.exhaust.unwrap_or(false) || def.monster.is_some() {
            if shared {
                self.shared_exhausted.push(hc.card_type.clone());
            } else {
                self.players
                    .get_mut(&pid)
                    .unwrap()
                    .exhausted
                    .push(hc.card_type.clone());
            }
        } else if shared {
            self.shared_discard.push(hc.card_type.clone());
        } else {
            self.players
                .get_mut(&pid)
                .unwrap()
                .discard
                .push(hc.card_type.clone());
        }
        self.events.push(GameEvent::CardPlayed {
            player_id: pid.clone(),
            card_id: hc.card_id.clone(),
            card_type: hc.card_type.clone(),
        });

        if eff == "reflectSpell" {
            self.pending_defense = None;
            self.phase = "main".into();
            self.events.push(GameEvent::DefenseEnded {
                defender_id: pid.clone(),
            });
            self.events.push(GameEvent::SpellReflected {
                defender_id: pid,
                attacker_id: def_state.attacker_id.clone(),
                amount: def_state.amount,
            });
            self.damage_castle(&def_state.attacker_id, def_state.amount, "spell");
            if let Some(after) = def_state.after.clone() {
                self.run_after_defense(after, None);
            }
            self.check_game_over();
            return ActionResult::ok();
        }

        if eff == "nullifySoldier" {
            self.pending_defense = None;
            self.phase = "main".into();
            self.events.push(GameEvent::DefenseEnded {
                defender_id: pid.clone(),
            });
            let sid = def_state.attacker_soldier_id.unwrap_or_default();
            self.events.push(GameEvent::SoldierDecoyed {
                defender_id: pid,
                attacker_id: def_state.attacker_id.clone(),
                soldier_id: sid.clone(),
            });
            // 身代わり：城にダメージは入らず、兵士だけが消える（JS の onNullify）
            if def_state.source_kind == "soldier" {
                self.remove_reached_soldier(&def_state.attacker_id, &sid);
            }
            self.check_game_over();
            self.resume_march();
            return ActionResult::ok();
        }

        if eff == "armorCastle" {
            self.add_armor(&pid, def.amount.unwrap_or(0));
        } else if eff == "shieldSoldier" {
            let amt = def.amount.unwrap_or(0) + self.stage_effect_bonus("shieldSoldier");
            let sid = target
                .and_then(|t| t.soldier_id.clone())
                .or_else(|| def_state.soldier_ids.first().cloned())
                .unwrap_or_default();
            if let Some(s) = self
                .players
                .get_mut(&pid)
                .unwrap()
                .soldiers
                .iter_mut()
                .find(|x| x.soldier_id == sid)
            {
                s.shield += amt;
                let sh = s.shield;
                self.events.push(GameEvent::ShieldAdded {
                    player_id: pid,
                    soldier_id: sid,
                    amount: amt,
                    shield: sh,
                });
            }
        }

        // If defender has no more usable defense cards, resolve automatically
        if !self.has_usable_defense(&def_state.defender_id) {
            return self.pass_defense();
        }
        ActionResult::ok()
    }

    fn pass_defense_inner(&mut self) -> ActionResult {
        if self.phase != "defend" {
            return ActionResult::err("防御の場面ではありません");
        }
        let Some(def_state) = self.pending_defense.take() else {
            return ActionResult::err("防御待ちがありません");
        };
        self.phase = "main".into();
        self.events.push(GameEvent::DefenseEnded {
            defender_id: def_state.defender_id.clone(),
        });
        if def_state.kind == "castle" && def_state.source_kind == "soldier" {
            let sid = def_state.attacker_soldier_id.clone().unwrap_or_default();
            self.soldier_hits_castle(
                &def_state.attacker_id,
                &sid,
                &def_state.defender_id,
                def_state.amount,
            );
        } else if def_state.kind == "castle" {
            let before = self.players[&def_state.defender_id].castle_hp;
            self.damage_castle(
                &def_state.defender_id,
                def_state.amount,
                &def_state.source_kind,
            );
            if let Some(after) = def_state.after.clone() {
                self.run_after_defense(after, Some((def_state.defender_id.clone(), before)));
            }
        } else {
            for (i, sid) in def_state.soldier_ids.iter().enumerate() {
                let amt = def_state
                    .soldier_amounts
                    .get(i)
                    .copied()
                    .unwrap_or(def_state.amount);
                self.damage_soldier(&def_state.defender_id, sid, amt, "spell");
            }
        }
        self.check_game_over();
        self.resume_march();
        ActionResult::ok()
    }

    /// 合成できるか（JS の canFuse と同じ順・同じ文）
    pub fn can_fuse(&self, card_a: &str, card_b: &str) -> ActionResult {
        match self.phase.as_str() {
            "main" => {}
            "ready" => return ActionResult::err("ゲームがまだ始まっていません"),
            "gameOver" => return ActionResult::err("ゲームは終わっています"),
            _ => return ActionResult::err("今は合成できません"),
        }
        if card_a == card_b {
            return ActionResult::err("別々のカードを2枚選んでください");
        }
        let pid = self.current_player_id();
        let hand = &self.players[pid].hand;
        let (Some(ha), Some(hb)) = (
            hand.iter().find(|c| c.card_id == card_a),
            hand.iter().find(|c| c.card_id == card_b),
        ) else {
            return ActionResult::err("そのカードは手札にありません");
        };
        let da = &self.config.cards[&ha.card_type];
        let db = &self.config.cards[&hb.card_type];
        let wild_a = da.effect.as_deref() == Some("wild");
        let wild_b = db.effect.as_deref() == Some("wild");
        if wild_a && wild_b {
            return ActionResult::err("適応どうしは合成できません");
        }
        if !wild_a && !wild_b && ha.card_type != hb.card_type {
            return ActionResult::err("同じ種類のカードどうしでないと合成できません");
        }
        // 適応は、どのカードとでも合成できる（相手のカードを2枚合成したのと同じ結果）
        let base = if wild_a { db } else { da };
        if base.fuse_to.is_none() {
            if base.monster.is_some() {
                return ActionResult::err("魔物のカードは合成できません");
            }
            // いちばん上のレアリティ（スペシャルを除く）だけ「これ以上」。ほかは合成しないカード（fuseTo: null・スペシャル）
            let top = self.config.rarities.as_ref().and_then(|r| {
                r.iter()
                    .filter(|(_, d)| !d.special)
                    .map(|(id, _)| id.clone())
                    .last()
            });
            return ActionResult::err(if base.rarity.is_some() && base.rarity == top {
                "レジェンドはこれ以上合成できません"
            } else {
                "このカードは合成できません"
            });
        }
        ActionResult::ok()
    }

    fn fuse_inner(&mut self, card_a: &str, card_b: &str) -> ActionResult {
        let check = self.can_fuse(card_a, card_b);
        if !check.ok {
            return check;
        }
        let pid = self.current_player_id().to_string();
        let hand = &self.players[&pid].hand;
        let ha = hand.iter().find(|c| c.card_id == card_a).unwrap().clone();
        let hb = hand.iter().find(|c| c.card_id == card_b).unwrap().clone();

        let base_type = if self.config.cards[&ha.card_type].effect.as_deref() == Some("wild") {
            hb.card_type.clone()
        } else {
            ha.card_type.clone()
        };
        let to_type = self.config.cards[&base_type].fuse_to.clone().unwrap();

        let p = self.players.get_mut(&pid).unwrap();
        p.hand
            .retain(|c| c.card_id != card_a && c.card_id != card_b);
        self.next_card_seq += 1;
        let new_id = format!("c{:02}", self.next_card_seq);
        p.hand.push(HandCard {
            card_id: new_id.clone(),
            card_type: to_type.clone(),
        });

        self.events.push(GameEvent::CardsFused {
            player_id: pid,
            card_ids: [card_a.to_string(), card_b.to_string()],
            card_id: new_id,
            from: base_type,
            to: to_type,
        });
        ActionResult::ok()
    }

    /// 次に買うときの値段（costs があれば買った回数番目。配列より多ければ最後の値段。JS の upgradeCostOf）
    fn upgrade_cost_of(&self, pid: &str, up: &crate::data::UpgradeDef, upgrade_id: &str) -> i32 {
        let used = *self.players[pid]
            .upgrade_counts
            .get(upgrade_id)
            .unwrap_or(&0) as usize;
        match up.costs.as_ref() {
            Some(v) if !v.is_empty() => v[used.min(v.len() - 1)],
            _ => up.cost,
        }
    }

    /// 強化を今買えるか（JS の canBuyUpgrade と同じ順・同じ文）
    pub fn can_buy_upgrade(&self, upgrade_id: &str) -> ActionResult {
        match self.phase.as_str() {
            "main" => {}
            "ready" => return ActionResult::err("ゲームがまだ始まっていません"),
            "gameOver" => return ActionResult::err("ゲームは終わっています"),
            _ => return ActionResult::err("今は買えません"),
        }
        let Some(up) = self
            .config
            .upgrades
            .as_ref()
            .and_then(|u| u.get(upgrade_id))
        else {
            return ActionResult::err("その強化はありません");
        };
        let pid = self.current_player_id();
        let p = &self.players[pid];
        let used = *p.upgrade_counts.get(upgrade_id).unwrap_or(&0);
        if let Some(lim) = up.limit {
            if used >= lim {
                return ActionResult::err(format!("この強化は1試合に{lim}回までです"));
            }
        }
        let cost = self.upgrade_cost_of(pid, up, upgrade_id);
        if p.coins < cost {
            return ActionResult::err(format!("コインが足りません（あと{}枚）", cost - p.coins));
        }
        match up.effect.as_str() {
            "repairCastle" if p.castle_hp >= p.castle_max_hp => {
                return ActionResult::err("城のHPが満タンです");
            }
            "drawCards" => {
                let left = if self.config.rules.deck_mode == "shared" {
                    self.shared_deck.len() + self.shared_discard.len()
                } else {
                    p.deck.len() + p.discard.len()
                };
                if left == 0 {
                    return ActionResult::err("山札も捨て札もありません");
                }
            }
            "gainCard" | "permanentLuck" | "boostDrops" if self.config.rarities.is_none() => {
                return ActionResult::err("レアリティを使っていないので買えません");
            }
            "gainCard" => {
                let rarity = up.rarity.as_deref();
                if !self
                    .config
                    .cards
                    .values()
                    .any(|d| d.rarity.as_deref() == rarity && d.weight.unwrap_or(1.0) > 0.0)
                {
                    return ActionResult::err("その強化はありません");
                }
            }
            "permanentLuck" | "boostDrops" => {
                let known = up.from_rarity.as_ref().is_some_and(|f| {
                    self.config
                        .rarities
                        .as_ref()
                        .is_some_and(|r| r.get(f.as_str()).is_some())
                });
                if !known {
                    return ActionResult::err("その強化はありません");
                }
                if up.effect == "boostDrops" && p.luck.is_some() {
                    return ActionResult::err("運命の祈りがもう効いています");
                }
            }
            "sharpenSoldiers" if p.soldiers.is_empty() => {
                return ActionResult::err("道の上に自分の兵士がいません");
            }
            _ => {}
        }
        ActionResult::ok()
    }

    fn buy_upgrade_inner(&mut self, upgrade_id: &str) -> ActionResult {
        let check = self.can_buy_upgrade(upgrade_id);
        if !check.ok {
            return check;
        }
        let up = self.config.upgrades.as_ref().unwrap()[upgrade_id].clone();
        let pid = self.current_player_id().to_string();
        let cost = self.upgrade_cost_of(&pid, &up, upgrade_id);

        {
            let p = self.players.get_mut(&pid).unwrap();
            p.coins -= cost;
            *p.upgrade_counts.entry(upgrade_id.to_string()).or_insert(0) += 1;
        }
        let rem = self.players[&pid].coins;
        self.events.push(GameEvent::CoinsChanged {
            player_id: pid.clone(),
            delta: -cost,
            coins: rem,
            reason: "upgrade".into(),
        });
        self.events.push(GameEvent::UpgradeBought {
            player_id: pid.clone(),
            upgrade_id: upgrade_id.to_string(),
            cost,
        });

        match up.effect.as_str() {
            "repairCastle" => self.heal_castle(&pid, up.amount),
            "gainCard" => {
                let rarity = up.rarity.clone().unwrap_or_default();
                let mut ids = Vec::new();
                for _ in 0..up.amount.max(0) {
                    if let Some(t) = self.sample_type_of_rarity(&rarity) {
                        ids.push(self.add_to_hand(&pid, t));
                    }
                }
                self.events.push(GameEvent::CardDrawn {
                    player_id: pid.clone(),
                    card_ids: ids,
                });
            }
            "permanentLuck" => {
                // 買うたびに、引き当てる確率が amount% ずつ増える（最大100%）。倍率とレアリティは最後に買ったもの
                let p = self.players.get_mut(&pid).unwrap();
                let chance = (p.perm_luck.as_ref().map(|l| l.chance).unwrap_or(0.0)
                    + up.amount as f64 / 100.0)
                    .min(1.0);
                p.perm_luck = Some(LuckState {
                    draws: 0,
                    chance,
                    boost: up.boost.unwrap_or(1) as f64,
                    from: up.from_rarity.clone().unwrap_or_default(),
                });
            }
            "boostDrops" => {
                self.players.get_mut(&pid).unwrap().luck = Some(LuckState {
                    draws: up.amount,
                    chance: 0.0,
                    boost: up.boost.unwrap_or(1) as f64,
                    from: up.from_rarity.clone().unwrap_or_default(),
                });
            }
            "drawCards" => self.draw_cards(&pid, up.amount.max(0) as usize),
            "sharpenSoldiers" => {
                let mut buffed = Vec::new();
                for s in &mut self.players.get_mut(&pid).unwrap().soldiers {
                    s.attack += up.amount;
                    buffed.push((s.soldier_id.clone(), s.attack));
                }
                for (sid, atk) in buffed {
                    self.events.push(GameEvent::SoldierBuffed {
                        player_id: pid.clone(),
                        soldier_id: sid,
                        attack: atk,
                    });
                }
            }
            "trainArmy" => {
                let p = self.players.get_mut(&pid).unwrap();
                p.army_attack_bonus += up.amount;
                for s in &mut p.soldiers {
                    s.attack += up.amount;
                }
            }
            "fortifyArmy" => {
                let p = self.players.get_mut(&pid).unwrap();
                p.army_hp_bonus += up.amount;
                for s in &mut p.soldiers {
                    s.hp += up.amount;
                    s.max_hp += up.amount;
                }
            }
            _ => {}
        }
        ActionResult::ok()
    }

    fn discard_inner(&mut self, card_ids: &[String]) -> ActionResult {
        if self.phase != "discard" {
            return ActionResult::err("捨てる場面ではありません");
        }
        let pid = self.current_player_id().to_string();
        let p = &self.players[&pid];
        let need = p.hand.len().saturating_sub(p.max_hand);
        if card_ids.len() != need {
            return ActionResult::err(format!("{need}枚ちょうど選んでください"));
        }
        let mut uniq = card_ids.to_vec();
        uniq.sort();
        uniq.dedup();
        if uniq.len() != card_ids.len() {
            return ActionResult::err("同じカードが重複しています");
        }
        if !card_ids
            .iter()
            .all(|id| p.hand.iter().any(|h| &h.card_id == id))
        {
            return ActionResult::err("手札にないカードが含まれています");
        }

        // 捨て札には、選んだ順に入れる（JS の discard と同じ。手札の順ではない。山札を作り直すときの順に効く）
        let mut removed = Vec::new();
        {
            let pm = self.players.get_mut(&pid).unwrap();
            for cid in card_ids {
                if let Some(i) = pm.hand.iter().position(|h| &h.card_id == cid) {
                    removed.push(pm.hand.remove(i).card_type);
                }
            }
        }
        // 倒した魔物のカードは、捨てても使い切り置き場へ（山札に混ざらないように。JS の throwAway と同じ）
        let (gone, removed): (Vec<String>, Vec<String>) = removed.into_iter().partition(|t| {
            self.config
                .cards
                .get(t)
                .is_some_and(|d| d.monster.is_some())
        });
        if self.config.rules.deck_mode == "shared" {
            self.shared_discard.extend(removed);
            self.shared_exhausted.extend(gone);
        } else {
            let pm = self.players.get_mut(&pid).unwrap();
            pm.discard.extend(removed);
            pm.exhausted.extend(gone);
        }

        self.events.push(GameEvent::CardDiscarded {
            player_id: pid,
            card_ids: card_ids.to_vec(),
        });
        self.advance_to_next_player();
        ActionResult::ok()
    }

    fn end_turn_inner(&mut self) -> ActionResult {
        if self.phase != "main" {
            return ActionResult::err("今はターンを終えられません");
        }
        let pid = self.current_player_id().to_string();
        // 溶岩のステージ：ターンの終わりの灼熱・やけど（手札を捨てる前。JS の endTurn）
        self.stage_turn_end(&pid);
        let hand_len = self.players[&pid].hand.len();
        let max_hand = self.players[&pid].max_hand;
        if hand_len > max_hand {
            let need = hand_len - max_hand;
            self.phase = "discard".into();
            self.events.push(GameEvent::DiscardRequired {
                player_id: pid,
                count: need,
            });
            return ActionResult::err(format!("手札上限を超えています（{need}枚捨ててください）"));
        }
        self.advance_to_next_player();
        ActionResult::ok()
    }

    fn surrender_inner(&mut self, player_id: &str) -> ActionResult {
        if self.phase == "gameOver" {
            return ActionResult::err("試合はすでに終了しています");
        }
        let winner = self
            .player_order
            .iter()
            .find(|id| id.as_str() != player_id && !self.players[*id].eliminated)
            .cloned();
        self.phase = "gameOver".into();
        self.winner = winner.clone();
        self.events.push(GameEvent::GameOver {
            winner,
            reason: "surrender".into(),
        });
        ActionResult::ok()
    }

    fn mulligan_inner(&mut self, player_id: &str, card_ids: &[String]) -> ActionResult {
        // マリガンのないルールで始める前に呼ばれたら、そのまま先攻のターン1を始める（画面の互換のため。JS にはない）
        if self.phase == "ready" {
            self.begin_turn(self.first_idx);
            return ActionResult::ok();
        }
        // 断る文と順番は JS の Game.mulligan と同じ
        if self.phase != "mulligan" {
            return ActionResult::err("今は手札を引き直す場面ではありません");
        }
        if !self.players.contains_key(player_id)
            || self.mulligan_done.iter().any(|p| p == player_id)
        {
            return ActionResult::err("手札の引き直しはもう選びました");
        }
        let mut seen = std::collections::HashSet::new();
        if !card_ids.iter().all(|c| seen.insert(c.as_str())) {
            return ActionResult::err("同じカードを2回選んでいます");
        }
        let hand_has = |cid: &String| {
            self.players[player_id]
                .hand
                .iter()
                .any(|c| &c.card_id == cid)
        };
        if !card_ids.iter().all(hand_has) {
            return ActionResult::err("そのカードは手札にありません");
        }

        let shared = self.config.rules.deck_mode == "shared";
        let mut swapped = 0usize;
        let mut drawn_ids: Vec<String> = Vec::new();
        if !card_ids.is_empty() {
            let mut returned_types = Vec::new();
            if let Some(p) = self.players.get_mut(player_id) {
                for cid in card_ids {
                    if let Some(idx) = p.hand.iter().position(|c| &c.card_id == cid) {
                        let hc = p.hand.remove(idx);
                        returned_types.push(hc.card_type);
                        swapped += 1;
                    }
                }
                if !shared {
                    p.deck.append(&mut returned_types);
                    shuffle_vec(&mut p.deck, &mut self.rng);
                }
            }
            if shared && !returned_types.is_empty() {
                self.shared_deck.extend(returned_types);
                shuffle_vec(&mut self.shared_deck, &mut self.rng);
            }
            if swapped > 0 {
                // 引いたカードは cardDrawn ではなく mulliganDone の cardIds で知らせる（JS と同じ）
                let before = self.events.len();
                self.draw_cards(player_id, swapped);
                let mut kept = Vec::new();
                for ev in self.events.drain(before..) {
                    match ev {
                        GameEvent::CardDrawn { card_ids, .. } => drawn_ids.extend(card_ids),
                        other => kept.push(other),
                    }
                }
                self.events.extend(kept);
            }
        }

        self.mulligan_done.push(player_id.to_string());
        self.events.push(GameEvent::MulliganDone {
            player_id: player_id.to_string(),
            count: swapped,
            returned_ids: card_ids.to_vec(),
            card_ids: drawn_ids,
        });
        if self.mulligan_done.len() >= self.player_order.len() {
            self.begin_turn(self.first_idx);
        }
        ActionResult::ok()
    }

    // ---- Internal helpers ----

    /// 自分のターンを終えて、次の人のターンへ（JS の passTurn：精霊の残りを減らす → 次の人の beginTurn）
    fn advance_to_next_player(&mut self) {
        if self.phase == "gameOver" {
            return;
        }
        let cur = self.current_player_id().to_string();
        self.tick_spirit(&cur);
        let total = self.player_order.len();
        let nxt = (1..=total)
            .map(|step| (self.current_idx + step) % total)
            .find(|&i| !self.players[&self.player_order[i]].eliminated)
            .unwrap_or(self.current_idx);
        self.begin_turn(nxt);
    }

    /// 周回を始める席（先攻から席順に数えて、まだ負けていない最初の人。JS の roundLeader）
    fn round_leader_idx(&self) -> usize {
        let n = self.player_order.len();
        (0..n)
            .map(|i| (self.first_idx + i) % n)
            .find(|&i| !self.players[&self.player_order[i]].eliminated)
            .unwrap_or(self.first_idx)
    }

    /// ターン開始（JS の beginTurn と同じ順）：turnStarted →（周回の始め：roundStarted → 天候 → 夜 → 雷・砂嵐 → 魔物の城への攻撃 → 魔物の出現）
    /// → 城壁が消える → 城の毒 → コイン → MP → ドロー → 精霊（火・水）→ 進軍
    fn begin_turn(&mut self, idx: usize) {
        let is_round_start = idx == self.round_leader_idx();
        // 周回の上限：その周回を全員が終えたら決着（手番もターン数も進めない。0 は上限なし）
        let max_rounds = self.config.rules.max_rounds;
        if is_round_start && max_rounds > 0 && self.round >= max_rounds {
            self.resolve_round_limit();
            return;
        }
        self.current_idx = idx;
        self.turn += 1;
        self.phase = "main".into();
        let pid = self.current_player_id().to_string();

        // 前のターンに出した枚数（rules.drawPerPlayed のとき、その枚数ぶん引く。JS の Game.js と同じ）
        let played_last_turn = self.players[&pid].cards_played_this_turn;
        {
            let p = self.players.get_mut(&pid).unwrap();
            p.played_this_turn = false;
            p.coin_cards_this_turn = 0;
            p.cards_played_this_turn = 0;
            p.soldiers_played_this_turn = 0;
        }

        self.events.push(GameEvent::TurnStarted {
            player_id: pid.clone(),
            turn: self.turn,
        });

        if is_round_start {
            self.round += 1;
            self.events
                .push(GameEvent::RoundStarted { round: self.round });
            self.tick_weather();
            self.tick_night();
            // 天候の雷・砂嵐で城が落ちたら、そこで止める
            if self.weather_round_effects() {
                self.check_game_over();
                if self.phase == "gameOver" {
                    return;
                }
            }
            self.stage_eruption();
            self.tick_monsters();
            if self.phase == "gameOver" {
                return;
            }
            self.maybe_spawn_monster();
        }

        // 城壁は、自分の次のターンの始めに消える（armorMax があるときは永続。消えたら armorExpired）
        if self.config.rules.armor_max <= 0 && self.players[&pid].armor > 0 {
            self.players.get_mut(&pid).unwrap().armor = 0;
            self.events.push(GameEvent::ArmorExpired {
                player_id: pid.clone(),
            });
        }

        // 毒の城：自分のターンの始めに毒のダメージ（城壁は効かない）。期限があれば、ダメージのたびに残りが1減り、0で治る。城が落ちたら止める
        if let Some(poison) = self.players[&pid].castle_poison.clone() {
            let p = self.players.get_mut(&pid).unwrap();
            p.castle_hp = (p.castle_hp - poison.amount).max(0);
            let hp = p.castle_hp;
            let cured = match p.castle_poison.as_mut().and_then(|c| c.turns.as_mut()) {
                Some(t) => {
                    *t -= 1;
                    *t <= 0 && hp > 0
                }
                None => false,
            };
            if cured {
                p.castle_poison = None;
            }
            self.events.push(GameEvent::CastleDamaged {
                player_id: pid.clone(),
                amount: poison.amount,
                blocked: 0,
                hp,
                source_kind: "poison".into(),
            });
            self.update_overdrive();
            if cured {
                self.events.push(GameEvent::CastleCured {
                    player_id: pid.clone(),
                });
            }
            self.check_game_over();
            if self.phase == "gameOver" {
                return;
            }
        }

        // コイン：自分のターンの始めに coinPerTurn 枚。コインの雨ならさらに（reason は "weather"）
        if self.config.rules.coin_per_turn > 0 {
            self.change_coins(&pid, self.config.rules.coin_per_turn, "turn");
        }
        let rain = self
            .weather_def()
            .and_then(|w| w.coin_per_turn)
            .unwrap_or(0);
        if rain > 0 {
            self.change_coins(&pid, rain, "weather");
        }
        // MP の自然回復（mpPerTurn。上限まで。maxMp が0なら使わない）と、古代遺跡の MP
        let mp_gain = self.config.rules.mp_per_turn.unwrap_or(0);
        if mp_gain > 0 && self.config.rules.max_mp > 0 {
            self.change_mp(&pid, mp_gain, "turn");
        }
        let stage_mp = self.stage_def().and_then(|d| d.mp_per_turn).unwrap_or(0);
        if stage_mp > 0 && self.config.rules.max_mp > 0 {
            self.change_mp(&pid, stage_mp, "stage");
        }

        // ドロー
        let draw_cnt = if self.turn == 1 {
            self.config.rules.first_turn_draw
        } else {
            self.config.rules.draw_per_turn
        };
        let target_min = self.config.rules.draw_until_hand.unwrap_or(0);
        let cur_len = self.players[&pid].hand.len();
        let per_played = if self.config.rules.draw_per_played {
            played_last_turn
        } else {
            0
        };
        let actual_draw = draw_cnt
            .max(target_min.saturating_sub(cur_len))
            .max(per_played);
        self.draw_cards(&pid, actual_draw);

        // 精霊：火（相手の城を攻める）・水（自分の城を回復）が効く。火で城が落ちたら、そこで止める（進軍しない）
        if self.trigger_spirit(&pid) {
            return;
        }

        self.march_soldiers(&pid);
        self.check_game_over();
    }

    /// 自分の兵士の毒（frozen なら凍結も）と城の毒を治す。治したものごとに statusCleared・castleCured（JS の curePoison / purifyFlare）
    fn cure_own(&mut self, pid: &str, frozen: bool) {
        let mut cleared = Vec::new();
        for s in self.players.get_mut(pid).unwrap().soldiers.iter_mut() {
            if s.statuses.poison.take().is_some() {
                cleared.push((s.soldier_id.clone(), "poison"));
            }
            // やけどは浄化（purifyFlare）だけで治る（解毒薬は毒だけ）
            if frozen && s.statuses.burn.take().is_some() {
                cleared.push((s.soldier_id.clone(), "burn"));
            }
            if frozen && s.statuses.frozen > 0 {
                s.statuses.frozen = 0;
                cleared.push((s.soldier_id.clone(), "frozen"));
            }
        }
        for (sid, status) in cleared {
            self.events.push(GameEvent::StatusCleared {
                player_id: pid.into(),
                soldier_id: sid,
                status: status.into(),
            });
        }
        if self
            .players
            .get_mut(pid)
            .unwrap()
            .castle_poison
            .take()
            .is_some()
        {
            self.events.push(GameEvent::CastleCured {
                player_id: pid.into(),
            });
        }
    }

    fn change_coins(&mut self, pid: &str, delta: i32, reason: &str) {
        let p = self.players.get_mut(pid).unwrap();
        p.coins += delta;
        let coins = p.coins;
        self.events.push(GameEvent::CoinsChanged {
            player_id: pid.into(),
            delta,
            coins,
            reason: reason.into(),
        });
    }

    /// MP を増減する（0〜上限）。変わったときだけ mpChanged を出す（JS の changeMp）。実際に変わった量を返す
    fn change_mp(&mut self, pid: &str, delta: i32, reason: &str) -> i32 {
        let p = self.players.get_mut(pid).unwrap();
        let before = p.mp;
        p.mp = (p.mp + delta).clamp(0, p.max_mp.max(0));
        let (d, mp) = (p.mp - before, p.mp);
        if d != 0 {
            self.events.push(GameEvent::MpChanged {
                player_id: pid.into(),
                delta: d,
                mp,
                reason: reason.into(),
            });
        }
        d
    }

    /// ターンの始め：火・水の精霊が効く（呼んだターンは効かない。JS の triggerSpirit）。城が落ちて決着したら true
    fn trigger_spirit(&mut self, pid: &str) -> bool {
        let Some(sp) = self.players[pid].spirits.first().cloned() else {
            return false;
        };
        if sp.fresh {
            return false;
        }
        match sp.spirit.as_str() {
            "water" => {
                let amount = sp.amount + self.weather_element_bonus(Some("water"));
                let p = self.players.get_mut(pid).unwrap();
                let before = p.castle_hp;
                p.castle_hp = (p.castle_hp + amount).min(p.castle_max_hp);
                let (healed, hp) = (p.castle_hp - before, p.castle_hp);
                if healed > 0 {
                    // amount は実際に回復した量（天候の上乗せ込み。上限で止まったぶんは含まない）
                    self.events.push(GameEvent::SpiritTriggered {
                        player_id: pid.into(),
                        spirit_type: sp.spirit_type.clone(),
                        spirit: "water".into(),
                        amount: healed,
                        target_id: None,
                    });
                    self.events.push(GameEvent::CastleHealed {
                        player_id: pid.into(),
                        amount: healed,
                        hp,
                    });
                    self.update_overdrive();
                }
                false
            }
            "fire" => {
                // 狙った相手が抜けていたら、残っている最初の相手を攻める（JS と同じ）
                let foes: Vec<String> = self
                    .player_order
                    .iter()
                    .filter(|id| id.as_str() != pid && !self.players[*id].eliminated)
                    .cloned()
                    .collect();
                let Some(target) = foes
                    .iter()
                    .find(|id| Some(id.as_str()) == sp.target_id.as_deref())
                    .or(foes.first())
                    .cloned()
                else {
                    return false;
                };
                let amount = sp.amount + self.weather_element_bonus(Some("fire"));
                self.events.push(GameEvent::SpiritTriggered {
                    player_id: pid.into(),
                    spirit_type: sp.spirit_type.clone(),
                    spirit: "fire".into(),
                    amount,
                    target_id: Some(target.clone()),
                });
                self.damage_castle(&target, amount, "spirit");
                self.check_game_over();
                self.phase == "gameOver"
            }
            _ => false,
        }
    }

    /// 自分のターンの終わり：精霊の残りを1つ減らす（呼んだターンは減らさない）。0で消える（spiritEnded "expired"。JS の tickSpirit）
    fn tick_spirit(&mut self, pid: &str) {
        let Some(p) = self.players.get_mut(pid) else {
            return;
        };
        let Some(sp) = p.spirits.first_mut() else {
            return;
        };
        if sp.fresh {
            sp.fresh = false;
            return;
        }
        sp.turns_left -= 1;
        if sp.turns_left <= 0 {
            let ty = sp.spirit_type.clone();
            p.spirits.clear();
            self.events.push(GameEvent::SpiritEnded {
                player_id: pid.into(),
                spirit_type: ty,
                reason: "expired".into(),
            });
        }
    }

    /// ステージに合う属性の武器を持った兵士なら、ダメージを elementMultiplier 倍（小数は切り上げ。JS の stageBoost）
    fn stage_boost(&self, s: &Soldier, amount: i32) -> i32 {
        let Some(def) = self.stage_def() else {
            return amount;
        };
        match (&def.element, &s.weapon, &s.element) {
            (Some(el), Some(_), Some(se)) if el == se && amount > 0 => {
                (amount as f64 * def.element_multiplier.unwrap_or(1.0)).ceil() as i32
            }
            _ => amount,
        }
    }

    /// やけどにする（重ねがけでは増えない：量・残りの回数を大きい方にそろえる。JS の applyBurn）
    fn apply_burn(&mut self, pid: &str, sid: &str) {
        let Some((amount, turns)) = self.stage_def().and_then(|d| d.burn) else {
            return;
        };
        let Some(s) = self
            .players
            .get_mut(pid)
            .unwrap()
            .soldiers
            .iter_mut()
            .find(|x| x.soldier_id == sid)
        else {
            return;
        };
        let old = s.statuses.burn.clone();
        let turns = turns.max(old.as_ref().and_then(|b| b.turns).unwrap_or(0));
        let amount = amount.max(old.map(|b| b.amount).unwrap_or(0));
        s.statuses.burn = Some(PoisonStatus {
            amount,
            turns: Some(turns),
        });
        self.events.push(GameEvent::StatusApplied {
            player_id: pid.into(),
            soldier_id: sid.into(),
            status: "burn".into(),
            turns: Some(turns),
        });
    }

    /// 進軍の前のやけどのダメージ。倒れたら true（その兵士は動かない）
    fn tick_burn(&mut self, pid: &str, sid: &str) -> bool {
        let Some(s) = self
            .players
            .get_mut(pid)
            .unwrap()
            .soldiers
            .iter_mut()
            .find(|x| x.soldier_id == sid)
        else {
            return false;
        };
        let Some(burn) = s.statuses.burn.as_mut() else {
            return false;
        };
        let amount = burn.amount;
        let left = burn.turns.unwrap_or(0) - 1;
        burn.turns = Some(left);
        s.hp -= amount;
        let hp = s.hp.max(0);
        let dead = s.hp <= 0;
        self.events.push(GameEvent::SoldierDamaged {
            player_id: pid.into(),
            soldier_id: sid.into(),
            amount,
            hp,
            cause: "burn".into(),
            blocked: 0,
        });
        if dead {
            self.remove_if_dead(pid, sid);
            return true;
        }
        if left <= 0 {
            if let Some(s) = self
                .players
                .get_mut(pid)
                .unwrap()
                .soldiers
                .iter_mut()
                .find(|x| x.soldier_id == sid)
            {
                s.statuses.burn = None;
            }
            self.events.push(GameEvent::StatusCleared {
                player_id: pid.into(),
                soldier_id: sid.into(),
                status: "burn".into(),
            });
        }
        false
    }

    /// 溶岩：ターンの終わりに、手番の人の兵士全員に灼熱のダメージ。溶岩マスにいる兵士はやけど（JS の stageTurnEnd）
    fn stage_turn_end(&mut self, pid: &str) {
        let Some((heat, lava)) = self.stage_def().map(|d| (d.heat, d.lava_squares.clone())) else {
            return;
        };
        if heat <= 0 && lava.is_empty() {
            return;
        }
        let list: Vec<(String, usize)> = self.players[pid]
            .soldiers
            .iter()
            .map(|s| (s.soldier_id.clone(), s.position))
            .collect();
        for (sid, pos) in list {
            if heat > 0 {
                self.damage_soldier(pid, &sid, heat, "heat");
                if !self.players[pid]
                    .soldiers
                    .iter()
                    .any(|x| x.soldier_id == sid)
                {
                    continue;
                }
            }
            if lava.contains(&pos) {
                self.apply_burn(pid, &sid);
            }
        }
    }

    /// 溶岩：周回の始めに、eruption の確率で、どこかの道の1マス（城の前のマス以外）が噴火する（JS の stageEruption）
    fn stage_eruption(&mut self) {
        let Some((chance, amount)) = self.stage_def().and_then(|d| d.eruption) else {
            return;
        };
        if self.rng.next_f64() >= chance {
            return;
        }
        let lane_len = self.config.rules.lane_length.max(1);
        let span = lane_len.saturating_sub(2).max(1);
        let square = 1 + (self.rng.next_f64() * span as f64).floor() as usize;
        let ri = self.rng.pick_index(self.roads.len());
        let road = self.roads[ri].clone();
        self.events.push(GameEvent::StageEruption {
            road_id: road.road_id.clone(),
            square,
            amount,
        });
        let ids: Vec<String> = self
            .player_order
            .iter()
            .filter(|id| !self.players[*id].eliminated)
            .cloned()
            .collect();
        for id in ids {
            let here: Vec<String> = self.players[&id]
                .soldiers
                .iter()
                .filter(|x| {
                    x.road_id == road.road_id && {
                        let sq = if road.players[0] == id {
                            x.position
                        } else {
                            (lane_len - 1).saturating_sub(x.position)
                        };
                        sq == square
                    }
                })
                .map(|x| x.soldier_id.clone())
                .collect();
            for sid in here {
                self.damage_soldier(&id, &sid, amount, "eruption");
                if self.players[&id]
                    .soldiers
                    .iter()
                    .any(|x| x.soldier_id == sid)
                {
                    self.apply_burn(&id, &sid);
                }
            }
        }
    }

    /// ステージで、カードの効果の数値（amount。凍結は turns）に足す量（JS の stageEffectBonus）
    fn stage_effect_bonus(&self, effect: &str) -> i32 {
        self.stage_def()
            .and_then(|d| d.effect_bonus.get(effect).copied())
            .unwrap_or(0)
    }

    fn stage_def(&self) -> Option<&crate::data::StageDef> {
        self.config.stages.as_ref()?.get(&self.stage)
    }

    fn weather_def(&self) -> Option<&crate::data::WeatherDef> {
        let w = self.weather.as_ref()?;
        self.config.weather.as_ref()?.get(&w.id)
    }

    /// 今の天候で、その属性のダメージ・回復に足される量（JS の weatherElementBonus）
    fn weather_element_bonus(&self, element: Option<&str>) -> i32 {
        match (element, self.weather_def()) {
            (Some(e), Some(w)) => w.element_bonus.get(e).copied().unwrap_or(0),
            _ => 0,
        }
    }

    /// 霧のとき、攻撃が外れるか（霧でなければ乱数を使わない。JS の rollMiss）
    fn roll_miss(&mut self) -> bool {
        let chance = self
            .weather_def()
            .and_then(|w| w.miss_chance)
            .unwrap_or(0.0);
        chance > 0.0 && self.rng.next_f64() < chance
    }

    fn emit_miss(
        &mut self,
        player_id: Option<&str>,
        kind: &str,
        soldier_id: Option<&str>,
        monster_id: Option<&str>,
        spell_type: Option<&str>,
    ) {
        self.events.push(GameEvent::AttackMissed {
            player_id: player_id.map(String::from),
            kind: kind.into(),
            soldier_id: soldier_id.map(String::from),
            monster_id: monster_id.map(String::from),
            spell_type: spell_type.map(String::from),
        });
    }

    /// 攻撃の魔法が霧で外れたら、attackMissed を出して true
    fn spell_misses(&mut self, pid: &str, card_type: &str) -> bool {
        if self.roll_miss() {
            self.emit_miss(Some(pid), "spell", None, None, Some(card_type));
            true
        } else {
            false
        }
    }

    /// 天候を変える（None ならふつうの天気に戻す）。続く周回は rounds の範囲でランダム（最短＝最長なら乱数を使わない）。weatherChanged を出す
    fn set_weather(&mut self, ty: Option<String>, cause: &str, player_id: Option<String>) {
        let previous = self.weather.as_ref().map(|w| w.id.clone());
        let defs = self.config.weather.clone().unwrap_or_default();
        let mut rounds = 0u32;
        if let Some(t) = &ty {
            let [min, max] = defs.get(t).and_then(|d| d.rounds).unwrap_or([1, 1]);
            rounds = if min >= max {
                min
            } else {
                min + (self.rng.next_f64() * (max - min + 1) as f64).floor() as u32
            };
        }
        let name = ty
            .as_ref()
            .and_then(|t| defs.get(t))
            .map(|d| d.name.clone());
        let previous_name = previous
            .as_ref()
            .and_then(|t| defs.get(t))
            .map(|d| d.name.clone());
        self.weather = ty.as_ref().map(|t| WeatherView {
            id: t.clone(),
            name: name.clone().unwrap_or_default(),
            remaining: rounds,
        });
        self.events.push(GameEvent::WeatherChanged {
            weather: ty,
            previous,
            rounds,
            cause: cause.into(),
            player_id,
            name,
            previous_name,
        });
    }

    /// 重みで天候を1つ選ぶ（exclude は除く。砂漠は weatherWeights の倍率。JS の pickWeather）
    fn pick_weather(&mut self, exclude: Option<&str>) -> Option<String> {
        let defs = self.config.weather.as_ref()?;
        let stage_w = self
            .stage_def()
            .map(|d| d.weather_weights.clone())
            .unwrap_or_default();
        let types: Vec<(String, f64)> = defs
            .iter()
            .filter(|(k, _)| Some(k.as_str()) != exclude)
            .map(|(k, d)| {
                (
                    k.clone(),
                    d.weight.unwrap_or(1.0) * stage_w.get(k).copied().unwrap_or(1.0),
                )
            })
            .collect();
        if types.is_empty() {
            return None;
        }
        let total: f64 = types.iter().map(|(_, w)| w).sum();
        let mut r = self.rng.next_f64() * total;
        for (t, w) in &types {
            r -= w;
            if r < 0.0 {
                return Some(t.clone());
            }
        }
        types.last().map(|(t, _)| t.clone())
    }

    /// 周回の始め：天候の残りを1つ減らし、終わったらふつうの天気に。ふつうの天気なら、確率で新しい天候になる（JS の tickWeather）
    fn tick_weather(&mut self) {
        if self.config.weather.is_none() {
            return;
        }
        if let Some(w) = self.weather.as_mut() {
            w.remaining = w.remaining.saturating_sub(1);
            if w.remaining > 0 {
                return;
            }
            self.set_weather(None, "natural", None);
            return;
        }
        if self.round < self.config.rules.weather_first_round {
            return;
        }
        let chance = self.config.rules.weather_change_chance;
        if chance > 0.0 && self.rng.next_f64() < chance {
            let t = self.pick_weather(None);
            self.set_weather(t, "natural", None);
        }
    }

    /// 周回の始め：大雨の雷・砂嵐のダメージ。何か起きたら true（JS の weatherRoundEffects）
    fn weather_round_effects(&mut self) -> bool {
        let Some(def) = self.weather_def().cloned() else {
            return false;
        };
        let mut acted = false;
        if let Some(amount) = def.lightning.filter(|&n| n > 0) {
            let sides: Vec<String> = self
                .player_order
                .iter()
                .filter(|id| !self.players[*id].eliminated)
                .cloned()
                .collect();
            // JS は人数が1でも乱数を使う（Math.floor(rng() * n)）
            let victim = sides[self.rng.pick_index(sides.len())].clone();
            self.events.push(GameEvent::WeatherLightning {
                player_id: victim.clone(),
                amount,
            });
            self.damage_castle(&victim, amount, "weather");
            acted = true;
        }
        if let Some(sand) = def.sand_damage.filter(|&n| n > 0) {
            let sides: Vec<String> = self
                .player_order
                .iter()
                .filter(|id| !self.players[*id].eliminated)
                .cloned()
                .collect();
            for id in &sides {
                // 砂嵐では城を落とさない（HPは1で止まる）
                let p = self.players.get_mut(id).unwrap();
                let amount = sand.min(p.castle_hp - 1);
                if amount <= 0 {
                    continue;
                }
                p.castle_hp -= amount;
                let hp = p.castle_hp;
                self.events.push(GameEvent::CastleDamaged {
                    player_id: id.clone(),
                    amount,
                    blocked: 0,
                    hp,
                    source_kind: "weather".into(),
                });
                self.update_overdrive();
            }
            for id in &sides {
                let sids: Vec<String> = self.players[id]
                    .soldiers
                    .iter()
                    .map(|x| x.soldier_id.clone())
                    .collect();
                for sid in sids {
                    self.damage_soldier(id, &sid, sand, "weather");
                }
            }
            acted = true;
        }
        acted
    }

    /// 夜になる確率（ステージの nightChance が優先）と、夜が続く周回の数（闇の森は長い）
    fn night_chance(&self) -> f64 {
        self.stage_def()
            .and_then(|d| d.night_chance)
            .unwrap_or(self.config.rules.night_chance)
    }

    fn night_length(&self) -> i32 {
        self.config.rules.night_rounds + self.stage_def().map(|d| d.night_rounds_bonus).unwrap_or(0)
    }

    /// 昼と夜を変える。timeChanged を出す（JS の setTime）
    fn set_time(&mut self, time: &str, cause: &str, player_id: Option<String>) {
        let previous = self.time.clone();
        let rounds = if time == "night" {
            self.night_length()
        } else {
            0
        };
        self.time = time.into();
        self.night_rounds_left = rounds;
        self.events.push(GameEvent::TimeChanged {
            time: time.into(),
            previous,
            rounds,
            cause: cause.into(),
            player_id,
        });
    }

    /// 周回の始め：夜の残りを1つ減らし、終わったら昼に。昼なら、確率で夜になる（確率が0なら乱数を使わない。JS の tickNight）
    fn tick_night(&mut self) {
        if self.time == "night" {
            self.night_rounds_left -= 1;
            if self.night_rounds_left <= 0 {
                self.set_time("day", "natural", None);
            }
            return;
        }
        if (self.round as i32) < self.config.rules.night_first_round {
            return;
        }
        let chance = self.night_chance();
        if chance > 0.0 && self.rng.next_f64() < chance {
            self.set_time("night", "natural", None);
        }
    }

    fn draw_cards(&mut self, pid: &str, count: usize) {
        if count == 0 {
            return;
        }
        let mut drawn_ids = Vec::new();
        let shared = self.config.rules.deck_mode == "shared";
        for _ in 0..count {
            // 運命の祈り・幸運の加護：山札からではなく、排出率を上げて引き当てる（山札は減らない）
            if let Some(t) = self.lucky_draw(pid) {
                drawn_ids.push(self.add_to_hand(pid, t));
                continue;
            }
            let ct = if shared {
                let was_empty = self.shared_deck.is_empty();
                let res = draw_from_piles(
                    &mut self.shared_deck,
                    &mut self.shared_discard,
                    &mut self.rng,
                );
                if was_empty && res.is_some() {
                    self.events.push(GameEvent::DeckShuffled {
                        deck_count: self.shared_deck.len(),
                        player_id: None,
                    });
                }
                res
            } else {
                let p = self.players.get_mut(pid).unwrap();
                let was_empty = p.deck.is_empty();
                let res = draw_from_piles(&mut p.deck, &mut p.discard, &mut self.rng);
                if was_empty && res.is_some() {
                    let dc = p.deck.len();
                    self.events.push(GameEvent::DeckShuffled {
                        deck_count: dc,
                        player_id: Some(pid.to_string()),
                    });
                }
                res
            };
            // 山札も捨て札も空なら、そこでやめる（JS と同じく、残りの運命の祈りも使わない）
            let Some(card_type) = ct else {
                break;
            };
            drawn_ids.push(self.add_to_hand(pid, card_type));
        }
        if !drawn_ids.is_empty() {
            self.events.push(GameEvent::CardDrawn {
                player_id: pid.to_string(),
                card_ids: drawn_ids,
            });
        }
    }

    fn resolve_card(&mut self, pid: &str, card_type: &str, def: &CardDef, target: &PlayTarget) {
        let eff = def.effect.as_deref().unwrap_or("");
        match def.kind.as_str() {
            "soldier" => {
                let road_id = target
                    .road_id
                    .clone()
                    .or_else(|| self.roads.first().map(|r| r.road_id.clone()))
                    .unwrap_or_else(|| "p1-p2".into());
                let target_id = target
                    .player_id
                    .clone()
                    .or_else(|| {
                        self.roads
                            .iter()
                            .find(|r| r.road_id == road_id)
                            .and_then(|r| other_on_road(r, pid))
                    })
                    .unwrap_or_else(|| "p2".into());
                self.next_soldier_seq += 1;
                let sid = format!("s{:02}", self.next_soldier_seq);
                let p = &self.players[pid];
                let hp = (def.hp.unwrap_or(1) + p.army_hp_bonus).max(1);
                // 背水の陣は出したときの攻撃に入れない（戦う・撃つ・城を攻めるときに attack_of で足す。JS と同じ）
                let atk = (def.attack.unwrap_or(1) + p.army_attack_bonus).max(1);
                let soldier = Soldier {
                    soldier_id: sid.clone(),
                    soldier_type: card_type.to_string(),
                    hp,
                    max_hp: hp,
                    attack: atk,
                    speed: def.speed.unwrap_or(1),
                    range: def.range.unwrap_or(1),
                    role: def.role.clone(),
                    stay_left: def.stay,
                    position: 0,
                    road_id: road_id.clone(),
                    target_id: target_id.clone(),
                    weapon: None,
                    element: def.element.clone(),
                    shield: 0,
                    statuses: Statuses::default(),
                    name: def.name.clone(),
                };
                if is_ninja(&soldier) {
                    self.ninja_owner.insert(sid.clone(), pid.to_string());
                }
                self.players.get_mut(pid).unwrap().soldiers.push(soldier);
                self.events.push(GameEvent::SoldierDeployed {
                    player_id: pid.to_string(),
                    soldier_id: sid,
                    soldier_type: card_type.to_string(),
                    road_id,
                    target_id,
                    position: 0,
                    hp,
                    attack: atk,
                });
            }
            "weapon" => {
                let sid = target.soldier_id.clone().unwrap_or_default();
                let bonus = def.attack_bonus.unwrap_or(0);
                if let Some(s) = self
                    .players
                    .get_mut(pid)
                    .unwrap()
                    .soldiers
                    .iter_mut()
                    .find(|x| x.soldier_id == sid)
                {
                    s.attack += bonus;
                    s.weapon = Some(card_type.to_string());
                    // 属性は上書き（属性なしの武器なら属性が消える。JS の playSupport。前は属性なしの武器で前の属性が残っていた）
                    s.element = def.element.clone();
                    let atk = s.attack;
                    let elem = s.element.clone();
                    self.events.push(GameEvent::WeaponEquipped {
                        player_id: pid.to_string(),
                        soldier_id: sid,
                        weapon_type: card_type.to_string(),
                        attack: atk,
                        element: elem,
                    });
                }
            }
            "defense" => {
                // 氷のステージ：盾が厚くなる（城壁には足さない。JS の playSupport）
                let amt = def.amount.unwrap_or(0)
                    + if eff == "shieldSoldier" {
                        self.stage_effect_bonus(eff)
                    } else {
                        0
                    };
                if eff == "shieldSoldier" {
                    let sid = target.soldier_id.clone().unwrap_or_default();
                    if let Some(s) = self
                        .players
                        .get_mut(pid)
                        .unwrap()
                        .soldiers
                        .iter_mut()
                        .find(|x| x.soldier_id == sid)
                    {
                        s.shield += amt;
                        let sh = s.shield;
                        self.events.push(GameEvent::ShieldAdded {
                            player_id: pid.to_string(),
                            soldier_id: sid,
                            amount: amt,
                            shield: sh,
                        });
                    }
                } else if eff == "armorCastle" {
                    self.add_armor(pid, amt);
                }
            }
            "spell" => self.resolve_spell(pid, card_type, def, target),
            _ => {}
        }
    }

    fn resolve_spell(&mut self, pid: &str, card_type: &str, def: &CardDef, target: &PlayTarget) {
        let eff = def.effect.as_deref().unwrap_or("");
        let opp_id = target
            .player_id
            .clone()
            .unwrap_or_else(|| self.first_enemy_of(pid));

        match eff {
            "damageEnemyCastle" => {
                let amt = def.amount.unwrap_or(0) + self.stage_effect_bonus(eff);
                if let Some(mid) = &target.monster_id {
                    self.events.push(GameEvent::SpellCast {
                        player_id: pid.into(),
                        spell_type: card_type.into(),
                        target: mid.clone(),
                        target_kind: "monster".into(),
                        road_id: None,
                    });
                    if !self.spell_misses(pid, card_type) {
                        self.damage_monster(mid, amt, pid);
                    }
                } else {
                    self.events.push(GameEvent::SpellCast {
                        player_id: pid.into(),
                        spell_type: card_type.into(),
                        target: opp_id.clone(),
                        target_kind: "player".into(),
                        road_id: None,
                    });
                    if !self.spell_misses(pid, card_type) {
                        self.request_or_damage_castle(
                            &opp_id,
                            pid,
                            amt,
                            "spell",
                            Some(card_type.into()),
                            true,
                        );
                    }
                }
            }
            "damageEnemySoldiers" => {
                let amt = def.amount.unwrap_or(0) + self.stage_effect_bonus(eff);
                self.events.push(GameEvent::SpellCast {
                    player_id: pid.into(),
                    spell_type: card_type.into(),
                    target: opp_id.clone(),
                    target_kind: "player".into(),
                    road_id: target.road_id.clone(),
                });
                // 見える兵士だけ（忍者には当たらない。JS の visibleSoldiers）
                let sids: Vec<String> = self.players[&opp_id]
                    .soldiers
                    .iter()
                    .filter(|s| {
                        !is_ninja(s)
                            && target
                                .road_id
                                .as_ref()
                                .map(|r| r == &s.road_id)
                                .unwrap_or(true)
                    })
                    .map(|s| s.soldier_id.clone())
                    .collect();
                if self.spell_misses(pid, card_type) {
                    return;
                }
                // 兵士を狙われた人は、当たる前に盾を出せる（CLAUDE.md「攻撃を受けたときの防御」。JS の Game.js と同じ）
                if self.config.rules.defense_reaction
                    && !sids.is_empty()
                    && self.has_usable_defense_for_kind(&opp_id, "soldiers", false, false)
                {
                    self.phase = "defend".into();
                    self.pending_defense = Some(PendingDefense {
                        defender_id: opp_id.clone(),
                        attacker_id: pid.into(),
                        kind: "soldiers".into(),
                        amount: amt,
                        source_kind: "spell".into(),
                        spell_type: Some(card_type.into()),
                        attacker_soldier_id: None,
                        soldier_ids: sids.clone(),
                        soldier_amounts: Vec::new(),
                        can_reflect: false,
                        can_decoy: false,
                        after: None,
                    });
                    self.events.push(GameEvent::DefenseRequested {
                        defender_id: opp_id.clone(),
                        attacker_id: pid.into(),
                        kind: "soldiers".into(),
                        amount: amt,
                        soldier_ids: Some(sids),
                    });
                } else {
                    for sid in sids {
                        self.damage_soldier(&opp_id, &sid, amt, "spell");
                    }
                }
            }
            "healOwnCastle" => {
                let amt = def.amount.unwrap_or(0);
                self.events.push(GameEvent::SpellCast {
                    player_id: pid.into(),
                    spell_type: card_type.into(),
                    target: pid.into(),
                    target_kind: "player".into(),
                    road_id: None,
                });
                self.heal_castle(pid, amt);
            }
            "poisonEnemy" => {
                let amt = def.amount.unwrap_or(1);
                // 毒の回数：カードの turns か rules.poisonTurns（0・省略は永続＝None）。上限は rules.poisonMax があるときだけ（JS と同じ）
                let turns = def
                    .turns
                    .or(self.config.rules.poison_turns)
                    .filter(|&t| t > 0);
                let cap = |n: i32, mx: Option<i32>| match mx.filter(|&m| m > 0) {
                    Some(m) => n.min(m),
                    None => n,
                };
                let poison_max = self.config.rules.poison_max;
                // 見える兵士だけ（忍者には当たらない。JS の visibleSoldiers）
                let sids: Vec<String> = self.players[&opp_id]
                    .soldiers
                    .iter()
                    .filter(|s| s.role.as_deref() != Some("ninja"))
                    .map(|s| s.soldier_id.clone())
                    .collect();
                for sid in sids {
                    if let Some(s) = self
                        .players
                        .get_mut(&opp_id)
                        .unwrap()
                        .soldiers
                        .iter_mut()
                        .find(|x| x.soldier_id == sid)
                    {
                        let cur = s.statuses.poison.as_ref().map(|p| p.amount).unwrap_or(0);
                        s.statuses.poison = Some(PoisonStatus {
                            amount: cap(cur + amt, poison_max),
                            turns,
                        });
                        self.events.push(GameEvent::StatusApplied {
                            player_id: opp_id.clone(),
                            soldier_id: sid,
                            status: "poison".into(),
                            turns,
                        });
                    }
                }
                // 城も毒にする（重ねがけは足し算・上限 poisonMax。残りの回数は poisonTurns に戻る。JS と同じ）
                let p = self.players.get_mut(&opp_id).unwrap();
                let total = cap(
                    p.castle_poison.as_ref().map(|c| c.amount).unwrap_or(0) + amt,
                    poison_max,
                );
                p.castle_poison = Some(PoisonStatus {
                    amount: total,
                    turns,
                });
                self.events.push(GameEvent::CastlePoisoned {
                    player_id: opp_id.clone(),
                    amount: total,
                });
            }
            "freezeEnemySoldiers" => {
                let turns = def.turns.unwrap_or(1) + self.stage_effect_bonus(eff);
                let sids: Vec<String> = self.players[&opp_id]
                    .soldiers
                    .iter()
                    .filter(|s| {
                        !is_ninja(s)
                            && target
                                .road_id
                                .as_ref()
                                .map(|r| r == &s.road_id)
                                .unwrap_or(true)
                    })
                    .map(|s| s.soldier_id.clone())
                    .collect();
                for sid in sids {
                    if let Some(s) = self
                        .players
                        .get_mut(&opp_id)
                        .unwrap()
                        .soldiers
                        .iter_mut()
                        .find(|x| x.soldier_id == sid)
                    {
                        // 重ねがけでは増えない：残りの回数を長い方にそろえる（JS と同じ）
                        s.statuses.frozen = s.statuses.frozen.max(turns);
                        self.events.push(GameEvent::StatusApplied {
                            player_id: opp_id.clone(),
                            soldier_id: sid,
                            status: "frozen".into(),
                            turns: Some(turns),
                        });
                    }
                }
            }
            "summonSpirit" => {
                let spirit = def.spirit.clone().unwrap_or_else(|| "fire".into());
                let amt = def.amount.unwrap_or(1);
                let turns = def.turns.unwrap_or(3);
                // 1人1体まで。新しく呼ぶと入れ替わる（JS と同じ）
                if let Some(old) = self.players[pid]
                    .spirits
                    .first()
                    .map(|x| x.spirit_type.clone())
                {
                    self.events.push(GameEvent::SpiritEnded {
                        player_id: pid.into(),
                        spirit_type: old,
                        reason: "replaced".into(),
                    });
                }
                let p = self.players.get_mut(pid).unwrap();
                p.spirits.clear();
                p.spirits.push(SpiritSlot {
                    spirit_type: card_type.into(),
                    spirit: spirit.clone(),
                    amount: amt,
                    turns_left: turns,
                    target_id: if spirit == "fire" { Some(opp_id) } else { None },
                    fresh: true,
                });
                self.events.push(GameEvent::SpiritSummoned {
                    player_id: pid.into(),
                    spirit_type: card_type.into(),
                    spirit,
                    amount: amt,
                    turns,
                });
            }
            "gainCoins" => {
                let amt = def.amount.unwrap_or(0);
                let p = self.players.get_mut(pid).unwrap();
                p.coins += amt;
                let c = p.coins;
                self.events.push(GameEvent::CoinsChanged {
                    player_id: pid.into(),
                    delta: amt,
                    coins: c,
                    reason: "card".into(),
                });
            }
            "gainMp" => {
                let amt = def.amount.unwrap_or(0);
                let p = self.players.get_mut(pid).unwrap();
                let before = p.mp;
                p.mp = (p.mp + amt).min(p.max_mp);
                let delta = p.mp - before;
                let cur = p.mp;
                self.events.push(GameEvent::MpChanged {
                    player_id: pid.into(),
                    delta,
                    mp: cur,
                    reason: "card".into(),
                });
            }
            "redrawHand" => {
                // 先に同じ枚数を引いてから、元の手札を捨てる（捨てたカードをすぐ引き戻さないように。JS と同じ）
                let old: Vec<HandCard> = self.players[pid].hand.clone();
                self.draw_cards(pid, old.len());
                let old_ids: Vec<String> = old.iter().map(|h| h.card_id.clone()).collect();
                self.players
                    .get_mut(pid)
                    .unwrap()
                    .hand
                    .retain(|h| !old_ids.contains(&h.card_id));
                for h in old {
                    let gone = self
                        .config
                        .cards
                        .get(&h.card_type)
                        .is_some_and(|d| d.monster.is_some());
                    match (self.config.rules.deck_mode == "shared", gone) {
                        (true, false) => self.shared_discard.push(h.card_type),
                        (true, true) => self.shared_exhausted.push(h.card_type),
                        (false, false) => {
                            self.players.get_mut(pid).unwrap().discard.push(h.card_type)
                        }
                        (false, true) => self
                            .players
                            .get_mut(pid)
                            .unwrap()
                            .exhausted
                            .push(h.card_type),
                    }
                }
                self.events.push(GameEvent::CardDiscarded {
                    player_id: pid.into(),
                    card_ids: old_ids,
                });
            }
            "stealCard" => {
                let count = def.amount.unwrap_or(1) as usize;
                for _ in 0..count {
                    let opp_len = self.players[&opp_id].hand.len();
                    if opp_len == 0 {
                        break;
                    }
                    // 1枚なら乱数を使わない（JS と同じ）
                    let idx = if opp_len == 1 {
                        0
                    } else {
                        self.rng.next_usize(opp_len)
                    };
                    let stolen = self.players.get_mut(&opp_id).unwrap().hand.remove(idx);
                    let cid = stolen.card_id.clone();
                    self.players.get_mut(pid).unwrap().hand.push(stolen);
                    self.events.push(GameEvent::CardStolen {
                        player_id: pid.into(),
                        victim_id: opp_id.clone(),
                        card_id: cid,
                    });
                }
            }
            "stealCoins" => {
                let want = def.amount.unwrap_or(5);
                let take = self.players[&opp_id].coins.min(want);
                if take > 0 {
                    self.players.get_mut(&opp_id).unwrap().coins -= take;
                    self.players.get_mut(pid).unwrap().coins += take;
                    let c = self.players[pid].coins;
                    self.events.push(GameEvent::CoinsChanged {
                        player_id: pid.into(),
                        delta: take,
                        coins: c,
                        reason: "steal".into(),
                    });
                }
            }
            "drainMp" => {
                let want = def.amount.unwrap_or(4);
                let take = self.players[&opp_id].mp.min(want);
                if take > 0 {
                    self.players.get_mut(&opp_id).unwrap().mp -= take;
                    let p = self.players.get_mut(pid).unwrap();
                    p.mp = (p.mp + take).min(p.max_mp);
                }
            }
            "drainCastle" => {
                let amt = def.amount.unwrap_or(8);
                if self.spell_misses(pid, card_type) {
                    return;
                }
                // 防御を聞く。当たったら、城HPを実際に減らしたぶん回復（相手の城が落ちたら回復せずに決着。JS と同じ）
                let before = self.players[&opp_id].castle_hp;
                self.request_or_damage_castle(
                    &opp_id,
                    pid,
                    amt,
                    "spell",
                    Some(card_type.into()),
                    true,
                );
                if self.phase == "defend" {
                    if let Some(p) = self.pending_defense.as_mut() {
                        p.after = Some(AfterDefense::DrainHeal { healer: pid.into() });
                    }
                } else {
                    self.run_after_defense(
                        AfterDefense::DrainHeal { healer: pid.into() },
                        Some((opp_id.clone(), before)),
                    );
                }
            }
            "sacrificeAttack" => {
                let self_dmg = def.self_damage.unwrap_or(6);
                let amt = def.amount.unwrap_or(20);
                let p = self.players.get_mut(pid).unwrap();
                p.castle_hp = (p.castle_hp - self_dmg).max(0);
                let hp = p.castle_hp;
                self.events.push(GameEvent::CastleDamaged {
                    player_id: pid.into(),
                    amount: self_dmg,
                    blocked: 0,
                    hp,
                    source_kind: "sacrifice".into(),
                });
                self.update_overdrive();
                if !self.spell_misses(pid, card_type) {
                    self.request_or_damage_castle(
                        &opp_id,
                        pid,
                        amt,
                        "spell",
                        Some(card_type.into()),
                        true,
                    );
                }
            }
            "ignitionBurst" => {
                let self_dmg = def.self_damage.unwrap_or(6);
                let amt = def.amount.unwrap_or(7);
                self.damage_castle(pid, self_dmg, "self");
                if self.spell_misses(pid, card_type) {
                    return;
                }
                let sids: Vec<String> = self.players[&opp_id]
                    .soldiers
                    .iter()
                    .filter(|s| !is_ninja(s))
                    .map(|s| s.soldier_id.clone())
                    .collect();
                for sid in sids {
                    self.damage_soldier(&opp_id, &sid, amt, "spell");
                }
                self.damage_castle(&opp_id, amt, "spell");
            }
            "armorBlast" => {
                // 城壁を全部ぶつける（城壁は0になる）。城に当たる魔法なので、相手は防御（反射など）を出せる（JS と同じ）
                let amt = self.players[pid].armor;
                self.players.get_mut(pid).unwrap().armor = 0;
                self.events.push(GameEvent::SpellCast {
                    player_id: pid.into(),
                    spell_type: card_type.into(),
                    target: opp_id.clone(),
                    target_kind: "player".into(),
                    road_id: None,
                });
                self.events.push(GameEvent::CastleArmored {
                    player_id: pid.into(),
                    armor: 0,
                });
                if !self.spell_misses(pid, card_type) {
                    self.request_or_damage_castle(
                        &opp_id,
                        pid,
                        amt,
                        "spell",
                        Some(card_type.into()),
                        true,
                    );
                }
            }
            "pushBackEnemySoldiers" => {
                let amt = def.amount.unwrap_or(2) as usize;
                let mut moves = Vec::new();
                for s in self
                    .players
                    .get_mut(&opp_id)
                    .unwrap()
                    .soldiers
                    .iter_mut()
                    .filter(|s| !is_ninja(s))
                {
                    let from = s.position;
                    s.position = s.position.saturating_sub(amt);
                    if s.position != from {
                        moves.push((s.soldier_id.clone(), s.road_id.clone(), from, s.position));
                    }
                }
                for (sid, rid, from, to) in moves {
                    self.events.push(GameEvent::SoldierMoved {
                        player_id: opp_id.clone(),
                        soldier_id: sid,
                        road_id: rid,
                        from,
                        to,
                        cause: Some("pushed".into()),
                        slipped: false,
                    });
                }
            }
            "chainBlast" => {
                // 狙った兵士に amount、同じ道の前後1マス（同じマスも）と、となりのレーンの同じマスの兵士に半分（切り上げ）。JS と同じ
                let amt = def.amount.unwrap_or(4);
                let half = (amt + 1) / 2;
                let sid = target.soldier_id.clone().unwrap_or_default();
                let owner = self
                    .player_order
                    .iter()
                    .find(|id| {
                        self.players[*id]
                            .soldiers
                            .iter()
                            .any(|x| x.soldier_id == sid)
                    })
                    .cloned()
                    .unwrap_or(opp_id.clone());
                let mut ids = vec![sid.clone()];
                let mut amounts = vec![amt];
                if let Some(center) = self.players[&owner]
                    .soldiers
                    .iter()
                    .find(|x| x.soldier_id == sid)
                    .cloned()
                {
                    let road = self
                        .roads
                        .iter()
                        .find(|r| r.road_id == center.road_id)
                        .cloned();
                    let sq = self.to_road_square(&owner, &center.road_id, center.position) as i64;
                    for x in self.players[&owner]
                        .soldiers
                        .iter()
                        .filter(|x| x.soldier_id != sid && x.role.as_deref() != Some("ninja"))
                    {
                        let Some(r) = self.roads.iter().find(|r| r.road_id == x.road_id) else {
                            continue;
                        };
                        let xsq = self.to_road_square(&owner, &x.road_id, x.position) as i64;
                        let same_road = r.road_id == center.road_id && (xsq - sq).abs() <= 1;
                        let next_lane = road.as_ref().is_some_and(|c| {
                            c.players == r.players && (c.lane as i64 - r.lane as i64).abs() == 1
                        }) && xsq == sq;
                        if same_road || next_lane {
                            ids.push(x.soldier_id.clone());
                            amounts.push(half);
                        }
                    }
                }
                if self.spell_misses(pid, card_type) {
                    return;
                }
                if self.config.rules.defense_reaction
                    && self.has_usable_defense_for_kind(&owner, "soldiers", false, false)
                {
                    self.phase = "defend".into();
                    self.pending_defense = Some(PendingDefense {
                        defender_id: owner.clone(),
                        attacker_id: pid.into(),
                        kind: "soldiers".into(),
                        amount: amt,
                        source_kind: "spell".into(),
                        spell_type: Some(card_type.into()),
                        attacker_soldier_id: None,
                        soldier_ids: ids.clone(),
                        soldier_amounts: amounts,
                        can_reflect: false,
                        can_decoy: false,
                        after: None,
                    });
                    self.events.push(GameEvent::DefenseRequested {
                        defender_id: owner,
                        attacker_id: pid.into(),
                        kind: "soldiers".into(),
                        amount: amt,
                        soldier_ids: Some(ids),
                    });
                } else {
                    for (i, id) in ids.iter().enumerate() {
                        self.damage_soldier(&owner, id, amounts[i], "spell");
                    }
                }
            }
            "purifyFlare" => {
                // 対象は自分なので、相手は別に求める
                let opp_id = self
                    .player_order
                    .iter()
                    .find(|x| x.as_str() != pid && !self.players[*x].eliminated)
                    .cloned()
                    .unwrap_or(opp_id);
                self.cure_own(pid, true);
                let sids: Vec<String> = self.players[&opp_id]
                    .soldiers
                    .iter()
                    .filter(|s| !is_ninja(s))
                    .map(|s| s.soldier_id.clone())
                    .collect();
                for sid in sids {
                    self.damage_soldier(&opp_id, &sid, def.amount.unwrap_or(1), "spell");
                }
            }
            "curePoison" => self.cure_own(pid, false),
            "setTime" => {
                // 夜は nightRounds（＋ステージの nightRoundsBonus）周続く。timeChanged の cause は "card"（JS の setTime）
                let t = def.time.clone().unwrap_or_else(|| "day".into());
                self.set_time(&t, "card", Some(pid.into()));
            }
            "changeWeather" => {
                // 今と違う天候に、重みでランダムに変える（JS の pickWeather(今の天候) → setWeather）
                let cur = self.weather.as_ref().map(|w| w.id.clone());
                let t = self.pick_weather(cur.as_deref());
                if t.is_some() {
                    self.set_weather(t, "card", Some(pid.into()));
                }
            }
            "damageAllSoldiers" => {
                let amt = def.amount.unwrap_or(8);
                if self.spell_misses(pid, card_type) {
                    return;
                }
                let all_ids: Vec<(String, String)> = self
                    .player_order
                    .iter()
                    .flat_map(|id| {
                        self.players[id]
                            .soldiers
                            .iter()
                            .filter(|s| s.role.as_deref() != Some("ninja"))
                            .map(move |s| (id.clone(), s.soldier_id.clone()))
                    })
                    .collect();
                for (owner, sid) in all_ids {
                    self.damage_soldier(&owner, &sid, amt, "spell");
                }
            }
            "healAndArmor" => {
                self.heal_castle(pid, def.amount.unwrap_or(10));
                // 城壁の決まりは城壁のカードと同じ（もう置けなければ置かない。JS の healAndArmor）
                let add = def.armor.unwrap_or(5);
                if !self.armor_full_amount(pid, add) {
                    self.add_armor(pid, add);
                }
            }
            "healCastleOrMp" => {
                // スライム：城HPか MP のどちらかをランダムに回復（満タンの方は選ばない。片方だけなら乱数を使わない。JS と同じ）
                let amt = def.amount.unwrap_or(5);
                let p = &self.players[pid];
                let mut options = Vec::new();
                if p.castle_hp < p.castle_max_hp {
                    options.push("hp");
                }
                if self.config.rules.max_mp > 0 && p.mp < p.max_mp {
                    options.push("mp");
                }
                let pick = match options.len() {
                    0 => "hp",
                    1 => options[0],
                    n => options[self.rng.next_usize(n)],
                };
                if pick == "hp" {
                    self.heal_castle(pid, amt);
                } else {
                    let p = self.players.get_mut(pid).unwrap();
                    let before = p.mp;
                    p.mp = (p.mp + amt).min(p.max_mp);
                    let (delta, mp) = (p.mp - before, p.mp);
                    if delta != 0 {
                        self.events.push(GameEvent::MpChanged {
                            player_id: pid.into(),
                            delta,
                            mp,
                            reason: "card".into(),
                        });
                    }
                }
            }
            "damageCastleAndHeal" => {
                // 外れても回復は起きる。相手の城が落ちたら回復せずに決着（JS と同じ）
                let heal = AfterDefense::Heal {
                    healer: pid.into(),
                    amount: def.heal.unwrap_or(10),
                };
                if self.spell_misses(pid, card_type) {
                    self.run_after_defense(heal, None);
                } else {
                    self.request_castle_hit_then(
                        &opp_id,
                        pid,
                        def.amount.unwrap_or(10),
                        card_type,
                        heal,
                    );
                }
            }
            "damageEnemyAll" => {
                let amt = def.amount.unwrap_or(15);
                if self.spell_misses(pid, card_type) {
                    return;
                }
                let sids: Vec<String> = self.players[&opp_id]
                    .soldiers
                    .iter()
                    .filter(|s| !is_ninja(s))
                    .map(|s| s.soldier_id.clone())
                    .collect();
                for sid in sids {
                    self.damage_soldier(&opp_id, &sid, amt, "spell");
                }
                // 城は防御を聞く（JS と同じ）
                self.request_or_damage_castle(
                    &opp_id,
                    pid,
                    amt,
                    "spell",
                    Some(card_type.into()),
                    true,
                );
            }
            "dice" => self.roll_dice(pid, card_type, def, target, &opp_id),
            _ => {}
        }
    }

    /// サイコロの種類 kind に掛ける数（その種類のサイコロのカードの per。JS の rollGodDice の pers）
    fn dice_per(&self, kind: &str) -> f64 {
        self.config
            .cards
            .values()
            .find(|d| d.effect.as_deref() == Some("dice") && d.dice.as_deref() == Some(kind))
            .and_then(|d| d.per)
            .unwrap_or(0.0)
    }

    /// サイコロの種類 kind を今使える対象（JS の diceTargets）
    fn dice_targets(&self, pid: &str, kind: &str, per: f64) -> Vec<PlayTarget> {
        let me = &self.players[pid];
        let self_t = || {
            vec![PlayTarget {
                player_id: Some(pid.to_string()),
                ..Default::default()
            }]
        };
        match kind {
            "attack" | "god" => self
                .player_order
                .iter()
                .filter(|id| id.as_str() != pid && !self.players[*id].eliminated)
                .map(|e| PlayTarget {
                    player_id: Some(e.clone()),
                    ..Default::default()
                })
                .collect(),
            "heal" if me.castle_hp < me.castle_max_hp => self_t(),
            "mana" if self.config.rules.max_mp > 0 && me.mp < me.max_mp => self_t(),
            "coin" => self_t(),
            "shield" if !self.armor_full_amount(pid, (6.0 * per).ceil() as i32) => self_t(),
            "buff" => me
                .soldiers
                .iter()
                .map(|s| PlayTarget {
                    soldier_id: Some(s.soldier_id.clone()),
                    ..Default::default()
                })
                .collect(),
            "random" if !self.random_dice_kinds(pid).is_empty() => self_t(),
            _ => Vec::new(),
        }
    }

    /// ランダムサイコロが選べる種類（BASIC_DICE の順のうち、今使えるもの）
    fn random_dice_kinds(&self, pid: &str) -> Vec<(&'static str, f64)> {
        ["attack", "heal", "mana", "coin", "shield", "buff"]
            .into_iter()
            .filter(|k| {
                self.config
                    .cards
                    .values()
                    .any(|d| d.effect.as_deref() == Some("dice") && d.dice.as_deref() == Some(*k))
            })
            .map(|k| (k, self.dice_per(k)))
            .filter(|(k, per)| !self.dice_targets(pid, k, *per).is_empty())
            .collect()
    }

    /// ランダムサイコロのコストのうち、今払えるもの（城HPは払っても落ちないときだけ。JS の payableCosts）。コストがなければ [None]
    fn payable_costs(&self, pid: &str, def: &CardDef) -> Vec<Option<(&'static str, i32)>> {
        let Some(c) = &def.random_cost else {
            return vec![None];
        };
        let me = &self.players[pid];
        let mut out = Vec::new();
        if c.0 > 0 && me.castle_hp > c.0 {
            out.push(Some(("hp", c.0)));
        }
        if c.1 > 0 && me.coins >= c.1 {
            out.push(Some(("coins", c.1)));
        }
        if c.2 > 0 && self.config.rules.max_mp > 0 && me.mp >= c.2 {
            out.push(Some(("mp", c.2)));
        }
        out
    }

    /// サイコロを振る（JS の rollDice / rollGodDice）。diceRolled を出してから効果を起こす
    fn roll_dice(
        &mut self,
        pid: &str,
        card_type: &str,
        def: &CardDef,
        target: &PlayTarget,
        opp_id: &str,
    ) {
        let kind0 = def.dice.clone().unwrap_or_else(|| "attack".into());
        if kind0 == "god" {
            // 1回振って、6つのサイコロの効果を全部（使えないものは飛ばす）。攻撃は防御を聞くのでいちばん最後
            let value = self.rng.roll_d6();
            let amt = |k: &str, g: &Self| ((value as f64) * g.dice_per(k)).ceil() as i32;
            self.events.push(GameEvent::DiceRolled {
                player_id: pid.into(),
                dice_type: "god".into(),
                value,
                amount: amt("attack", self),
            });
            for k in ["heal", "mana", "coin", "shield"] {
                let a = amt(k, self);
                if a > 0 && !self.dice_targets(pid, k, self.dice_per(k)).is_empty() {
                    self.apply_dice(
                        pid,
                        card_type,
                        k,
                        a,
                        &PlayTarget {
                            player_id: Some(pid.into()),
                            ..Default::default()
                        },
                    );
                }
            }
            let buff = amt("buff", self);
            if buff > 0 {
                let sids: Vec<String> = self.players[pid]
                    .soldiers
                    .iter()
                    .map(|s| s.soldier_id.clone())
                    .collect();
                for sid in sids {
                    self.apply_dice(
                        pid,
                        card_type,
                        "buff",
                        buff,
                        &PlayTarget {
                            soldier_id: Some(sid),
                            ..Default::default()
                        },
                    );
                }
            }
            let atk = amt("attack", self);
            if atk > 0 {
                let t = if target.player_id.is_some() {
                    target.clone()
                } else {
                    PlayTarget {
                        player_id: Some(opp_id.into()),
                        ..Default::default()
                    }
                };
                self.apply_dice(pid, card_type, "attack", atk, &t);
            }
            return;
        }
        let (kind, per, value, target) = if kind0 == "random" {
            // 先にコストを払う（払えるものから1つランダム。1つなら乱数を使わない）
            let options = self.payable_costs(pid, def);
            let cost = if options.len() == 1 {
                options[0]
            } else {
                options[self.rng.next_usize(options.len())]
            };
            match cost {
                Some(("hp", n)) => {
                    let p = self.players.get_mut(pid).unwrap();
                    p.castle_hp = (p.castle_hp - n).max(0);
                    let hp = p.castle_hp;
                    self.events.push(GameEvent::CastleDamaged {
                        player_id: pid.into(),
                        amount: n,
                        blocked: 0,
                        hp,
                        source_kind: "sacrifice".into(),
                    });
                    self.update_overdrive();
                }
                Some(("coins", n)) => self.change_coins(pid, -n, "cost"),
                Some((_, n)) => {
                    self.change_mp(pid, -n, "cast");
                }
                None => {}
            }
            let usable = self.random_dice_kinds(pid);
            let first = self.rng.roll_d6();
            let (kind, per) = usable[(first as usize - 1) % usable.len()];
            let value = 4 + self.rng.pick_index(3) as u32;
            let targets = self.dice_targets(pid, kind, per);
            let t = if targets.len() == 1 {
                targets[0].clone()
            } else {
                targets[self.rng.next_usize(targets.len())].clone()
            };
            (kind.to_string(), per, value, t)
        } else {
            (
                kind0.clone(),
                def.per.unwrap_or(2.0),
                self.rng.roll_d6(),
                target.clone(),
            )
        };
        let amount = ((value as f64) * per).ceil() as i32;
        self.events.push(GameEvent::DiceRolled {
            player_id: pid.into(),
            dice_type: kind.clone(),
            value,
            amount,
        });
        self.apply_dice(pid, card_type, &kind, amount, &target);
    }

    /// サイコロ1つぶんの効果（JS の applyDice）
    fn apply_dice(
        &mut self,
        pid: &str,
        card_type: &str,
        kind: &str,
        amount: i32,
        target: &PlayTarget,
    ) {
        match kind {
            "attack" => {
                let enemy = target
                    .player_id
                    .clone()
                    .unwrap_or_else(|| self.first_enemy_of(pid));
                if !self.spell_misses(pid, card_type) {
                    self.request_or_damage_castle(
                        &enemy,
                        pid,
                        amount,
                        "spell",
                        Some(card_type.into()),
                        true,
                    );
                }
            }
            "heal" => self.heal_castle(pid, amount),
            "mana" => {
                self.change_mp(pid, amount, "card");
            }
            "coin" => self.change_coins(pid, amount, "card"),
            "shield" => self.add_armor(pid, amount),
            "buff" => {
                let sid = target.soldier_id.clone().unwrap_or_default();
                if let Some(s) = self
                    .players
                    .get_mut(pid)
                    .unwrap()
                    .soldiers
                    .iter_mut()
                    .find(|x| x.soldier_id == sid)
                {
                    s.attack += amount;
                    let attack = s.attack;
                    self.events.push(GameEvent::SoldierBuffed {
                        player_id: pid.into(),
                        soldier_id: sid,
                        attack,
                    });
                }
            }
            _ => {}
        }
    }

    fn march_soldiers(&mut self, pid: &str) {
        let sids: Vec<String> = self.players[pid]
            .soldiers
            .iter()
            .map(|s| s.soldier_id.clone())
            .collect();
        self.march_list(pid, sids);
    }

    /// sids の兵士を順に進める。城に着いた兵士で防御を聞くときは、残りを march_resume に置いて止まる
    fn march_list(&mut self, pid: &str, sids: Vec<String>) {
        let lane_len = self.config.rules.lane_length.max(1);
        for (idx, sid) in sids.iter().cloned().enumerate() {
            if self.phase == "gameOver" {
                break;
            }
            let Some(s) = self.players[pid]
                .soldiers
                .iter()
                .find(|x| x.soldier_id == sid)
                .cloned()
            else {
                continue;
            };

            // 毒（盾は効かない）。ダメージのたびに残りが1減り、0で治る（JS と同じ）
            if let Some(poison) = s.statuses.poison.clone() {
                let mut dead = false;
                if let Some(sm) = self
                    .players
                    .get_mut(pid)
                    .unwrap()
                    .soldiers
                    .iter_mut()
                    .find(|x| x.soldier_id == sid)
                {
                    sm.hp -= poison.amount;
                    let hp = sm.hp.max(0);
                    // turns が None の毒は永続（解毒薬か、倒れるまで続く）
                    if let Some(t) = sm.statuses.poison.as_mut().and_then(|pz| pz.turns.as_mut()) {
                        *t -= 1;
                    }
                    dead = sm.hp <= 0;
                    self.events.push(GameEvent::SoldierDamaged {
                        player_id: pid.into(),
                        soldier_id: sid.clone(),
                        amount: poison.amount,
                        hp,
                        cause: "poison".into(),
                        blocked: 0,
                    });
                }
                if dead {
                    self.players
                        .get_mut(pid)
                        .unwrap()
                        .soldiers
                        .retain(|x| x.soldier_id != sid);
                    self.events.push(GameEvent::SoldierDestroyed {
                        player_id: pid.into(),
                        soldier_id: sid.clone(),
                        reason: "killed".into(),
                    });
                    continue;
                }
                let cleared = self
                    .players
                    .get_mut(pid)
                    .unwrap()
                    .soldiers
                    .iter_mut()
                    .find(|x| x.soldier_id == sid)
                    .map(|sm| {
                        if sm
                            .statuses
                            .poison
                            .as_ref()
                            .is_some_and(|pz| pz.turns.is_some_and(|t| t <= 0))
                        {
                            sm.statuses.poison = None;
                            true
                        } else {
                            false
                        }
                    });
                if cleared == Some(true) {
                    self.events.push(GameEvent::StatusCleared {
                        player_id: pid.into(),
                        soldier_id: sid.clone(),
                        status: "poison".into(),
                    });
                }
            }

            // やけど（盾は効かない。毒と同じく、回数が来たら治る。JS の advanceSoldiers）
            if self.tick_burn(pid, &sid) {
                continue;
            }

            // Frozen check
            if s.statuses.frozen > 0 {
                if let Some(sm) = self
                    .players
                    .get_mut(pid)
                    .unwrap()
                    .soldiers
                    .iter_mut()
                    .find(|x| x.soldier_id == sid)
                {
                    sm.statuses.frozen -= 1;
                    if sm.statuses.frozen == 0 {
                        self.events.push(GameEvent::StatusCleared {
                            player_id: pid.into(),
                            soldier_id: sid.clone(),
                            status: "frozen".into(),
                        });
                    }
                }
                // 凍った弓兵・魔法使い・護衛は動けないが、ターンは過ぎる（JS と同じ）
                if is_stationary(&s) {
                    self.tick_stay(pid, &sid);
                }
                continue;
            }

            // 嵐：進む兵士は動かない（弓兵・魔法使いは撃てる・護衛のターンは過ぎる。毒・凍結は上でいつもどおり。JS と同じ）
            if !is_stationary(&s)
                && self
                    .weather_def()
                    .and_then(|w| w.stop_march)
                    .unwrap_or(false)
            {
                continue;
            }

            // 弓兵・魔法使いは動かずに撃つ
            if matches!(s.role.as_deref(), Some("archer") | Some("mage")) {
                self.resolve_ranged_shot(pid, &s);
                if self.phase == "gameOver" {
                    return;
                }
                self.tick_stay(pid, &sid);
                continue;
            }
            // 護衛（ゴーレム）は動かずに守る。自分から戦いには行かず、ターンが過ぎるだけ（stay で帰る）
            if s.role.as_deref() == Some("guard") {
                self.tick_stay(pid, &sid);
                continue;
            }

            // 進む（JS の Game.js の advanceSoldiers と同じ）：進む前と1マス進むごとに、同じマスか1つ先に
            // 相手の兵士（いちばん近い・先に出された方）か魔物がいないか確かめ、いたら止まって戦う。
            // soldierMoved は止まったマスまでの1回（城に着いたら to は laneLength）
            let speed = self.speed_of(pid, &s).max(0) as usize;
            let mut steps = 0usize;
            let mut reached = false;
            let mut monster: Option<String> = None;
            while let Some(cur) = self.players[pid]
                .soldiers
                .iter()
                .find(|x| x.soldier_id == sid)
                .cloned()
            {
                let from = cur.position;
                let mut pos = cur.position;
                let mut opponent = self.find_clash_target(pid, &cur, pos);
                monster = if opponent.is_some() {
                    None
                } else {
                    self.find_monster_near(pid, &cur, pos)
                };
                let mut moved = 0usize;
                while opponent.is_none() && monster.is_none() && steps < speed {
                    pos += 1;
                    steps += 1;
                    moved += 1;
                    if pos >= lane_len {
                        break;
                    }
                    opponent = self.find_clash_target(pid, &cur, pos);
                    if opponent.is_none() {
                        monster = self.find_monster_near(pid, &cur, pos);
                    }
                }
                // 氷のステージ：止められずに歩き切ったら、滑って1マス余分に進むことがある（JS と同じく、条件がそろったときだけ乱数を使う）
                let mut slipped = false;
                let slip = self.stage_def().and_then(|d| d.slip_chance).unwrap_or(0.0);
                if slip > 0.0
                    && moved > 0
                    && steps >= speed
                    && opponent.is_none()
                    && monster.is_none()
                    && pos < lane_len
                    && self.rng.next_f64() < slip
                {
                    pos += 1;
                    moved += 1;
                    slipped = true;
                    if pos < lane_len {
                        opponent = self.find_clash_target(pid, &cur, pos);
                        if opponent.is_none() {
                            monster = self.find_monster_near(pid, &cur, pos);
                        }
                    }
                }
                reached = pos >= lane_len;
                if moved > 0 {
                    if let Some(sm) = self
                        .players
                        .get_mut(pid)
                        .unwrap()
                        .soldiers
                        .iter_mut()
                        .find(|x| x.soldier_id == sid)
                    {
                        sm.position = pos.min(lane_len);
                    }
                    self.events.push(GameEvent::SoldierMoved {
                        player_id: pid.into(),
                        soldier_id: sid.clone(),
                        road_id: cur.road_id.clone(),
                        from,
                        to: if reached { lane_len } else { pos },
                        cause: None,
                        slipped,
                    });
                }
                let Some((opp_id, opp_sid)) = opponent else {
                    break;
                };
                let road_sq = self.to_road_square(pid, &cur.road_id, pos);
                self.clash_soldiers(pid, &sid, &opp_id, &opp_sid, &cur.road_id, road_sq);
                let opp_dead = !self.players[&opp_id]
                    .soldiers
                    .iter()
                    .any(|x| x.soldier_id == opp_sid);
                let me_alive = self.players[pid]
                    .soldiers
                    .iter()
                    .any(|x| x.soldier_id == sid);
                if !(self.config.rules.advance_after_win && opp_dead && me_alive && steps < speed) {
                    break;
                }
            }
            if let Some(mid) = monster {
                // 魔物と戦う（JS の fightMonster）：お互いに同時に与える（属性も効く）。魔物を倒すのは、兵士が受けたあと
                if let Some(me) = self.players[pid]
                    .soldiers
                    .iter()
                    .find(|x| x.soldier_id == sid)
                    .cloned()
                {
                    if let Some(mon) = self.monsters.iter().find(|m| m.monster_id == mid).cloned() {
                        let square = self.to_road_square(pid, &me.road_id, me.position);
                        self.events.push(GameEvent::MonsterClashed {
                            player_id: pid.into(),
                            soldier_id: sid.clone(),
                            monster_id: mid.clone(),
                            road_id: me.road_id.clone(),
                            square,
                        });
                        // 霧：お互いに外れることがある（兵士 → 魔物の順に確かめる。JS の fightMonster）
                        let miss_m = self.roll_miss();
                        let miss_s = self.roll_miss();
                        if miss_m {
                            self.emit_miss(Some(pid), "fight", Some(&sid), None, None);
                        }
                        if miss_s {
                            self.emit_miss(None, "fight", None, Some(&mid), None);
                        }
                        let to_monster = if miss_m {
                            0
                        } else {
                            self.stage_boost(
                                &me,
                                self.attack_of(pid, &me)
                                    + self.element_bonus(
                                        me.element.as_deref(),
                                        mon.element.as_deref(),
                                    ),
                            )
                        };
                        let to_soldier = if miss_s {
                            0
                        } else {
                            mon.attack
                                + self.element_bonus(mon.element.as_deref(), me.element.as_deref())
                        };
                        self.damage_monster_only(&mid, to_monster);
                        self.damage_soldier_keep(pid, &sid, to_soldier, "fight");
                        self.defeat_monster_if_dead(&mid, pid);
                        self.remove_if_dead(pid, &sid);
                    }
                }
                continue;
            }
            if !reached {
                continue;
            }
            let Some(cur) = self.players[pid]
                .soldiers
                .iter()
                .find(|x| x.soldier_id == sid)
                .cloned()
            else {
                continue;
            };
            let dmg = self.stage_boost(&cur, self.attack_of(pid, &cur))
                * self.config.rules.soldier_castle_damage_multiplier;
            let target = cur.target_id.clone();
            // 城を攻められる人は、ここで防御カード（城壁・身代わり）を出せる。返事が来てから続きを進める（JS の requestDefense）
            if self.config.rules.defense_reaction
                && !self.players[&target].eliminated
                && self.has_usable_defense_for_kind(&target, "castle", false, true)
            {
                self.phase = "defend".into();
                self.pending_defense = Some(PendingDefense {
                    defender_id: target.clone(),
                    attacker_id: pid.into(),
                    kind: "castle".into(),
                    amount: dmg,
                    source_kind: "soldier".into(),
                    spell_type: None,
                    attacker_soldier_id: Some(sid.clone()),
                    soldier_ids: Vec::new(),
                    soldier_amounts: Vec::new(),
                    can_reflect: false,
                    can_decoy: true,
                    after: None,
                });
                self.events.push(GameEvent::DefenseRequested {
                    defender_id: target,
                    attacker_id: pid.into(),
                    kind: "castle".into(),
                    amount: dmg,
                    soldier_ids: None,
                });
                self.march_resume = Some((pid.to_string(), sids[idx + 1..].to_vec()));
                return;
            }
            self.soldier_hits_castle(pid, &sid, &target, dmg);
            // 城が落ちた瞬間に止める（残りの兵士は動かさない）
            self.check_game_over();
        }
    }

    /// 城に着いた兵士が城を攻めて消える（JS の advanceSoldiers の hit：城へのダメージ → soldierDestroyed）
    fn soldier_hits_castle(&mut self, pid: &str, sid: &str, target: &str, dmg: i32) {
        self.damage_castle(target, dmg, "soldier");
        self.remove_reached_soldier(pid, sid);
    }

    fn remove_reached_soldier(&mut self, pid: &str, sid: &str) {
        self.players
            .get_mut(pid)
            .unwrap()
            .soldiers
            .retain(|x| x.soldier_id != sid);
        self.events.push(GameEvent::SoldierDestroyed {
            player_id: pid.into(),
            soldier_id: sid.into(),
            reason: "reachedCastle".into(),
        });
    }

    /// 防御の返事のあと、止めていた進軍の続きを進める
    fn resume_march(&mut self) {
        if let Some((pid, rest)) = self.march_resume.take() {
            if self.phase != "gameOver" {
                self.march_list(&pid, rest);
                self.check_game_over();
            }
        }
    }

    /// 戦う・撃つ・城を攻めるときの攻撃力（兵士の attack ＋ 背水の陣。state の attack には足さない。JS の attackOf と同じ）
    fn attack_of(&self, pid: &str, s: &Soldier) -> i32 {
        let mut bonus = if self.players[pid].overdrive {
            self.config.rules.overdrive_attack.unwrap_or(0)
        } else {
            0
        };
        // 夜：獣（魔物の駒と beast の兵士）と、暗殺者・忍者が強くなる（JS の attackOf）
        if self.time == "night" {
            let def = self.config.cards.get(&s.soldier_type);
            if def.is_some_and(|d| d.monster.is_some() || d.beast) {
                bonus += self.config.rules.night_beast_attack;
            }
            if is_ninja(s) {
                bonus += self.config.rules.night_stealth_attack;
            }
        }
        s.attack + bonus
    }

    /// 弓兵・魔法使い：自分のターンごとに残りが1減り、0で帰る（soldierDestroyed の reason は returned）
    fn tick_stay(&mut self, pid: &str, sid: &str) {
        let Some(left) = self.players[pid]
            .soldiers
            .iter()
            .find(|x| x.soldier_id == sid)
            .and_then(|x| x.stay_left)
        else {
            return;
        };
        let nl = left - 1;
        if nl <= 0 {
            self.players
                .get_mut(pid)
                .unwrap()
                .soldiers
                .retain(|x| x.soldier_id != sid);
            self.events.push(GameEvent::SoldierDestroyed {
                player_id: pid.into(),
                soldier_id: sid.into(),
                reason: "returned".into(),
            });
        } else if let Some(sm) = self
            .players
            .get_mut(pid)
            .unwrap()
            .soldiers
            .iter_mut()
            .find(|x| x.soldier_id == sid)
        {
            sm.stay_left = Some(nl);
        }
    }

    /// 進む兵士が戦う相手：同じ道の、狙った相手の見える兵士のうち、同じマスか1つ先にいるもの（同じなら先に出された方）
    fn find_clash_target(&self, pid: &str, s: &Soldier, pos: usize) -> Option<(String, String)> {
        if s.role.as_deref() == Some("ninja") {
            return None;
        }
        let last = self
            .roads
            .iter()
            .find(|r| r.road_id == s.road_id)?
            .length
            .saturating_sub(1);
        let num = |id: &str| {
            id.trim_start_matches(|c: char| !c.is_ascii_digit())
                .parse::<u32>()
                .unwrap_or(u32::MAX)
        };
        let tid = &s.target_id;
        let _ = pid;
        self.players[tid]
            .soldiers
            .iter()
            .filter(|e| {
                !is_ninja(e) && (e.road_id == s.road_id || self.guard_covers(e, &s.road_id))
            })
            .map(|e| (last.saturating_sub(e.position), e))
            .filter(|(q, _)| *q >= pos && *q <= pos + 1)
            .min_by_key(|(_, e)| num(&e.soldier_id))
            .map(|(_, e)| (tid.clone(), e.soldier_id.clone()))
    }

    /// 進む兵士の、同じマスか1つ先にいる魔物
    fn find_monster_near(&self, pid: &str, s: &Soldier, pos: usize) -> Option<String> {
        let road = self.roads.iter().find(|r| r.road_id == s.road_id)?;
        let last = road.length.saturating_sub(1);
        self.monsters
            .iter()
            .filter(|m| m.road_id == s.road_id)
            .find(|m| {
                let q = if road.players[0] == pid {
                    m.square
                } else {
                    last.saturating_sub(m.square)
                };
                q == pos || q == pos + 1
            })
            .map(|m| m.monster_id.clone())
    }

    /// 弓兵・魔法使い：動かずに撃つ。自分のマスから range マス先までの、相手の兵士（いちばん近い1体。
    /// 同じ近さなら先に出された方）→ 魔物 →（魔法使いだけ）狙った相手の城 の順に1つを撃つ（JS の Game.js の shoot と同じ。前は射程を見ず、道のどこにいても撃っていた）
    fn resolve_ranged_shot(&mut self, pid: &str, s: &Soldier) {
        let tid = s.target_id.clone();
        let Some(road) = self.roads.iter().find(|r| r.road_id == s.road_id).cloned() else {
            return;
        };
        let last = road.length.saturating_sub(1);
        let here = s.position;
        // 砂漠のステージ：射程が短くなる（最低1。JS の shoot）
        let penalty = self.stage_def().map(|d| d.range_penalty).unwrap_or(0);
        let range = (s.range - penalty).max(1) as usize;
        let in_range = |q: usize| q >= here && q <= here + range;
        let num = |id: &str| {
            id.trim_start_matches(|c: char| !c.is_ascii_digit())
                .parse::<u32>()
                .unwrap_or(u32::MAX)
        };
        let mut foes: Vec<(usize, u32, String, Option<String>)> = self.players[&tid]
            .soldiers
            .iter()
            .filter(|e| {
                !is_ninja(e) && (e.road_id == s.road_id || self.guard_covers(e, &s.road_id))
            })
            .map(|e| {
                (
                    last.saturating_sub(e.position),
                    num(&e.soldier_id),
                    e.soldier_id.clone(),
                    e.element.clone(),
                )
            })
            .filter(|(q, ..)| in_range(*q))
            .collect();
        foes.sort_by_key(|(q, n, ..)| (*q, *n));
        if let Some((_, _, target_sid, target_el)) = foes.into_iter().next() {
            let miss = self.roll_miss();
            let amount = if miss {
                0
            } else {
                self.stage_boost(
                    s,
                    self.attack_of(pid, s)
                        + self.element_bonus(s.element.as_deref(), target_el.as_deref()),
                )
            };
            self.events.push(GameEvent::SoldierShot {
                player_id: pid.into(),
                soldier_id: s.soldier_id.clone(),
                amount,
            });
            if miss {
                self.emit_miss(Some(pid), "shot", Some(&s.soldier_id), None, None);
            } else {
                self.damage_soldier(&tid, &target_sid, amount, "shot");
            }
            return;
        }
        let to_pos = |sq: usize| {
            if road.players[0] == pid {
                sq
            } else {
                last.saturating_sub(sq)
            }
        };
        if let Some(mid) = self
            .monsters
            .iter()
            .find(|m| m.road_id == s.road_id && in_range(to_pos(m.square)))
            .map(|m| m.monster_id.clone())
        {
            let mon_el = self
                .monsters
                .iter()
                .find(|m| m.monster_id == mid)
                .and_then(|m| m.element.clone());
            let miss = self.roll_miss();
            let amount = if miss {
                0
            } else {
                self.stage_boost(
                    s,
                    self.attack_of(pid, s)
                        + self.element_bonus(s.element.as_deref(), mon_el.as_deref()),
                )
            };
            self.events.push(GameEvent::SoldierShot {
                player_id: pid.into(),
                soldier_id: s.soldier_id.clone(),
                amount,
            });
            if miss {
                self.emit_miss(Some(pid), "shot", Some(&s.soldier_id), None, None);
            } else {
                self.damage_monster(&mid, amount, pid);
            }
        } else if s.role.as_deref() == Some("mage") {
            // 城を撃つときも、天候の属性ボーナスは効く
            let miss = self.roll_miss();
            let amount = self.stage_boost(
                s,
                self.attack_of(pid, s) + self.weather_element_bonus(s.element.as_deref()),
            );
            self.events.push(GameEvent::SoldierShot {
                player_id: pid.into(),
                soldier_id: s.soldier_id.clone(),
                amount: if miss { 0 } else { amount },
            });
            if miss {
                self.emit_miss(Some(pid), "shot", Some(&s.soldier_id), None, None);
            } else {
                self.damage_castle(&tid, amount, "soldier");
                self.check_game_over();
            }
        }
        // 撃つ相手がいなければ、撃たずに待つ
    }

    fn clash_soldiers(
        &mut self,
        att_pid: &str,
        att_sid: &str,
        def_pid: &str,
        def_sid: &str,
        road_id: &str,
        square: usize,
    ) {
        self.events.push(GameEvent::SoldiersClashed {
            road_id: road_id.into(),
            square,
        });
        let att = self.players[att_pid]
            .soldiers
            .iter()
            .find(|x| x.soldier_id == att_sid)
            .cloned();
        let def = self.players[def_pid]
            .soldiers
            .iter()
            .find(|x| x.soldier_id == def_sid)
            .cloned();
        let (Some(a), Some(d)) = (att, def) else {
            return;
        };
        // 霧：お互いに外れることがある（攻める側 → 守る側の順に確かめる。JS の fight）
        let miss_d = self.roll_miss();
        let miss_a = self.roll_miss();
        if miss_d {
            self.emit_miss(Some(att_pid), "fight", Some(att_sid), None, None);
        }
        if miss_a {
            self.emit_miss(Some(def_pid), "fight", Some(def_sid), None, None);
        }
        let a_dmg = if miss_d {
            0
        } else {
            self.stage_boost(
                &a,
                self.attack_of(att_pid, &a)
                    + self.element_bonus(a.element.as_deref(), d.element.as_deref()),
            )
        };
        let d_dmg = if miss_a {
            0
        } else {
            self.stage_boost(
                &d,
                self.attack_of(def_pid, &d)
                    + self.element_bonus(d.element.as_deref(), a.element.as_deref()),
            )
        };
        // 同時に与える：soldierDamaged（守る側 → 攻める側）のあとで、倒れた兵士を同じ順に消す（JS と同じ）
        self.damage_soldier_keep(def_pid, def_sid, a_dmg, "fight");
        self.damage_soldier_keep(att_pid, att_sid, d_dmg, "fight");
        self.remove_if_dead(def_pid, def_sid);
        self.remove_if_dead(att_pid, att_sid);
    }

    fn request_or_damage_castle(
        &mut self,
        defender_id: &str,
        attacker_id: &str,
        amount: i32,
        source_kind: &str,
        spell_type: Option<String>,
        can_reflect: bool,
    ) {
        // 守るのがだれでも聞く（前は p1 のときだけ聞いていて、オンラインの p2 は防御を出せなかった。JS の Game.js と同じに）
        if self.config.rules.defense_reaction
            && self.has_usable_defense_for_kind(defender_id, "castle", can_reflect, false)
        {
            self.phase = "defend".into();
            self.pending_defense = Some(PendingDefense {
                defender_id: defender_id.into(),
                attacker_id: attacker_id.into(),
                kind: "castle".into(),
                amount,
                source_kind: source_kind.into(),
                spell_type,
                attacker_soldier_id: None,
                soldier_ids: Vec::new(),
                soldier_amounts: Vec::new(),
                can_reflect,
                can_decoy: false,
                after: None,
            });
            self.events.push(GameEvent::DefenseRequested {
                defender_id: defender_id.into(),
                attacker_id: attacker_id.into(),
                kind: "castle".into(),
                amount,
                soldier_ids: None,
            });
            return;
        }
        self.damage_castle(defender_id, amount, source_kind);
    }

    /// 城への魔法を当てる（防御を聞く）。after は当たったあと（防御を待ったときは返事のあと）に続けること
    fn request_castle_hit_then(
        &mut self,
        defender_id: &str,
        attacker_id: &str,
        amount: i32,
        spell_type: &str,
        after: AfterDefense,
    ) {
        self.request_or_damage_castle(
            defender_id,
            attacker_id,
            amount,
            "spell",
            Some(spell_type.into()),
            true,
        );
        if let Some(p) = self.pending_defense.as_mut() {
            if self.phase == "defend" {
                p.after = Some(after);
                return;
            }
        }
        // 待たなかったとき：もう当たっている（命の簒奪は当たる前の城HPが要るので、ここでは呼ばない）
        self.run_after_defense(after, None);
    }

    /// 防御のあとに続けること。hit_before は当たる前の城HP（当たったときだけ。反射・待たなかった命の簒奪は None）
    fn run_after_defense(&mut self, after: AfterDefense, hit: Option<(String, i32)>) {
        match after {
            AfterDefense::DrainHeal { healer } => {
                if let Some((victim, before)) = hit {
                    let taken = (before - self.players[&victim].castle_hp).max(0);
                    if taken > 0 && self.players[&victim].castle_hp > 0 {
                        self.heal_castle_if_any(&healer, taken);
                    }
                }
            }
            AfterDefense::Heal { healer, amount } => {
                self.check_game_over();
                if self.phase != "gameOver" {
                    self.heal_castle_if_any(&healer, amount);
                }
            }
        }
    }

    /// 回復して、増えたときだけ castleHealed を出す（JS の `if (healed > 0) emit`）
    fn heal_castle_if_any(&mut self, pid: &str, amount: i32) {
        let p = self.players.get_mut(pid).unwrap();
        let before = p.castle_hp;
        p.castle_hp = (p.castle_hp + amount).min(p.castle_max_hp);
        let (gained, hp) = (p.castle_hp - before, p.castle_hp);
        if gained > 0 {
            self.events.push(GameEvent::CastleHealed {
                player_id: pid.into(),
                amount: gained,
                hp,
            });
            self.update_overdrive();
        }
    }

    /// 土の精霊：自分の城と兵士が受けるダメージが軽くなる（最低1。0のダメージはそのまま。JS の reduceDamage）
    fn earth_reduce(&self, pid: &str, amount: i32) -> i32 {
        match self.players[pid]
            .spirits
            .iter()
            .find(|sp| sp.spirit == "earth")
        {
            Some(sp) if amount > 0 => (amount - sp.amount).max(1),
            _ => amount,
        }
    }

    /// 風の精霊：自分の兵士の速さが、最低でもその値になる（JS の speedOf）
    fn speed_of(&self, pid: &str, s: &Soldier) -> i32 {
        match self.players[pid]
            .spirits
            .iter()
            .find(|sp| sp.spirit == "wind")
        {
            Some(sp) => s.speed.max(sp.amount),
            None => s.speed,
        }
    }

    fn damage_castle(&mut self, pid: &str, amount: i32, source_kind: &str) {
        // 土の精霊で軽くする（JS の damageCastle は自分の城へのイグニッションも軽くする。捨て身の支払いはここを通らない）
        let amount = self.earth_reduce(pid, amount);
        let p = self.players.get_mut(pid).unwrap();
        let blocked = p.armor.min(amount);
        p.armor -= blocked;
        let net = (amount - blocked).max(0);
        p.castle_hp = (p.castle_hp - net).max(0);
        let hp = p.castle_hp;
        self.events.push(GameEvent::CastleDamaged {
            player_id: pid.into(),
            amount,
            blocked,
            hp,
            source_kind: source_kind.into(),
        });
        self.update_overdrive();
        // 決着は呼んだ側が確かめる（JS の damageCastle と同じ。城に着いた兵士の soldierDestroyed は gameOver より前に出る）
    }

    fn heal_castle(&mut self, pid: &str, amount: i32) {
        let p = self.players.get_mut(pid).unwrap();
        let before = p.castle_hp;
        p.castle_hp = (p.castle_hp + amount).min(p.castle_max_hp);
        let gained = p.castle_hp - before;
        let hp = p.castle_hp;
        self.events.push(GameEvent::CastleHealed {
            player_id: pid.into(),
            amount: gained,
            hp,
        });
        self.update_overdrive();
    }

    // ================= デバッグ用（`?debug=1` のときだけ画面が使う。CLAUDE.md「デバッグ用」・JS の debugSet*） =================
    // どれもイベントは出さない（呼んだあとは get_state を読み直して描き直す）

    /// 城HPを変える（1〜その城の上限の整数）。背水の陣も合わせる（イベントなし）
    pub fn debug_set_castle_hp(&mut self, player_id: &str, hp: i64) -> ActionResult {
        let Some(p) = self.players.get(player_id) else {
            return ActionResult::err("そのプレイヤーはいません");
        };
        if self.phase == "gameOver" {
            return ActionResult::err("ゲームは終わっています");
        }
        let max = p.castle_max_hp;
        if hp < 1 || hp > max as i64 {
            return ActionResult::err(format!("HPは1〜{max}の整数にしてください"));
        }
        let ratio = self.config.rules.overdrive_hp_ratio.unwrap_or(0.0);
        let atk = self.config.rules.overdrive_attack.unwrap_or(0);
        let p = self.players.get_mut(player_id).unwrap();
        p.castle_hp = hp as i32;
        if ratio > 0.0 && atk > 0 {
            let line = ((p.castle_max_hp as f64) * ratio).round() as i32;
            p.overdrive = p.castle_hp <= line;
        }
        ActionResult::ok()
    }

    /// 知らないカード種類があれば、その理由（JS の findUnknownType）
    fn find_unknown_type(&self, types: &[String]) -> Option<String> {
        types
            .iter()
            .find(|t| !self.config.cards.contains_key(t.as_str()))
            .map(|t| format!("\"{t}\" というカードはありません"))
    }

    /// 手札をカード種類の並びで作り直す（例: ["infantry", "fireball"]）。カードIDは新しく振り、元の手札はゲームから消える
    pub fn debug_set_hand(&mut self, player_id: &str, types: &[String]) -> ActionResult {
        if !self.players.contains_key(player_id) {
            return ActionResult::err("そのプレイヤーはいません");
        }
        if self.phase == "discard" {
            return ActionResult::err("手札を捨てている途中は変えられません");
        }
        if let Some(bad) = self.find_unknown_type(types) {
            return ActionResult::err(bad);
        }
        self.players.get_mut(player_id).unwrap().hand.clear();
        for t in types {
            self.add_to_hand(player_id, t.clone());
        }
        ActionResult::ok()
    }

    /// 山札をカード種類の並びで作り直す（先頭から順に引かれる）。1人1つの山札なら player_id の山札（省略すると手番の人）、
    /// 全員共通の山札なら共通の山札。元の山札はゲームから消える
    pub fn debug_set_deck(&mut self, types: &[String], player_id: Option<&str>) -> ActionResult {
        if let Some(bad) = self.find_unknown_type(types) {
            return ActionResult::err(bad);
        }
        let owner = player_id
            .map(String::from)
            .unwrap_or_else(|| self.current_player_id().to_string());
        if !self.players.contains_key(&owner) {
            return ActionResult::err("そのプレイヤーはいません");
        }
        if self.config.rules.deck_mode == "shared" {
            self.shared_deck = types.to_vec();
        } else {
            self.players.get_mut(&owner).unwrap().deck = types.to_vec();
        }
        ActionResult::ok()
    }

    /// 背水の陣：城HPが「上限 × overdriveHpRatio（四捨五入）」以下（0 より上）なら入り、上がったら抜ける。
    /// 城HPが変わったあとに呼ぶ（JS の updateOverdrive と同じ。前は線が四捨五入されず、回復・毒では確かめていなかった）
    fn update_overdrive(&mut self) {
        let ratio = self.config.rules.overdrive_hp_ratio.unwrap_or(0.0);
        let atk = self.config.rules.overdrive_attack.unwrap_or(0);
        if ratio <= 0.0 || atk <= 0 {
            return;
        }
        let ids: Vec<String> = self.player_order.clone();
        for id in ids {
            let p = self.players.get_mut(&id).unwrap();
            if p.eliminated {
                continue;
            }
            let line = ((p.castle_max_hp as f64) * ratio).round() as i32;
            let on = p.castle_hp > 0 && p.castle_hp <= line;
            if on != p.overdrive {
                p.overdrive = on;
                self.events.push(GameEvent::OverdriveChanged {
                    player_id: id,
                    active: on,
                });
            }
        }
    }

    /// 兵士にダメージ（倒れたらすぐ消す）
    fn damage_soldier(&mut self, pid: &str, sid: &str, amount: i32, cause: &str) {
        self.damage_soldier_keep(pid, sid, amount, cause);
        self.remove_if_dead(pid, sid);
    }

    /// HPが0以下なら消す（soldierDestroyed "killed"）
    fn remove_if_dead(&mut self, pid: &str, sid: &str) {
        let dead = self.players[pid]
            .soldiers
            .iter()
            .any(|x| x.soldier_id == sid && x.hp <= 0);
        if dead {
            self.players
                .get_mut(pid)
                .unwrap()
                .soldiers
                .retain(|x| x.soldier_id != sid);
            self.events.push(GameEvent::SoldierDestroyed {
                player_id: pid.into(),
                soldier_id: sid.into(),
                reason: "killed".into(),
            });
        }
    }

    /// 兵士にダメージだけ与える（盾が先に受ける・土の精霊で軽く。消すのは remove_if_dead）
    fn damage_soldier_keep(&mut self, pid: &str, sid: &str, amount: i32, cause: &str) {
        let amount = self.earth_reduce(pid, amount);
        if let Some(s) = self
            .players
            .get_mut(pid)
            .unwrap()
            .soldiers
            .iter_mut()
            .find(|x| x.soldier_id == sid)
        {
            let blocked = s.shield.min(amount);
            s.shield -= blocked;
            let net = (amount - blocked).max(0);
            s.hp -= net;
            let hp = s.hp.max(0);
            self.events.push(GameEvent::SoldierDamaged {
                player_id: pid.into(),
                soldier_id: sid.into(),
                amount,
                hp,
                cause: cause.into(),
                blocked,
            });
        }
    }

    /// 魔物にダメージを与えて、0になったら倒す（魔法・射撃。兵士との戦いは damage_monster_only → 兵士の受けるダメージ → defeat_monster_if_dead の順）
    fn damage_monster(&mut self, mid: &str, amount: i32, killer_pid: &str) {
        self.damage_monster_only(mid, amount);
        self.defeat_monster_if_dead(mid, killer_pid);
    }

    fn damage_monster_only(&mut self, mid: &str, amount: i32) {
        if let Some(m) = self.monsters.iter_mut().find(|x| x.monster_id == mid) {
            m.hp = (m.hp - amount).max(0);
            self.events.push(GameEvent::MonsterDamaged {
                monster_id: mid.into(),
                amount,
                hp: m.hp,
            });
        }
    }

    /// 魔物のHPが0なら倒す（JS の defeatMonsterIfDead）：しばらくその2人の間には出ない。ごほうび（ラッキーなら1つ上のレアリティ）のカードと、
    /// 魔物のカード（cards.json の monster がその魔物のカード）が、とどめを刺した人の手札に入る
    fn defeat_monster_if_dead(&mut self, mid: &str, killer_pid: &str) {
        let Some(i) = self
            .monsters
            .iter()
            .position(|m| m.monster_id == mid && m.hp <= 0)
        else {
            return;
        };
        let m = self.monsters.remove(i);
        if let Some(road) = self.roads.iter().find(|r| r.road_id == m.road_id) {
            let pair = Self::pair_id(road);
            self.monster_cooldown.insert(
                pair,
                self.round + self.config.rules.monster_cooldown_rounds + 1,
            );
        }
        let base = m.reward_rarity.clone();
        let mut reward_rarity = base.clone();
        let mut lucky = false;
        let chance = self.config.rules.reward_lucky_chance;
        if let Some(b) = &base {
            if self.config.rarities.is_some() && chance > 0.0 {
                if let Some(next) = self.next_rarity_with_cards(b) {
                    if self.rng.next_f64() < chance {
                        reward_rarity = Some(next);
                        lucky = true;
                    }
                }
            }
        }
        let piece_type = self
            .config
            .cards
            .iter()
            .find(|(_, d)| d.monster.as_deref() == Some(m.monster_type.as_str()))
            .map(|(k, _)| k.clone());
        self.events.push(GameEvent::MonsterDefeated {
            monster_id: mid.into(),
            player_id: killer_pid.into(),
            reward: m.reward,
            reward_rarity: reward_rarity.clone(),
            base_rarity: base,
            lucky,
            piece_type: piece_type.clone(),
        });
        if let Some(pt) = piece_type {
            self.give_card(killer_pid, pt);
        }
        if m.reward > 0 {
            let p = self.players.get_mut(killer_pid).unwrap();
            p.coins += m.reward;
            let coins = p.coins;
            self.events.push(GameEvent::CoinsChanged {
                player_id: killer_pid.into(),
                delta: m.reward,
                coins,
                reason: "reward".into(),
            });
        }
        if let Some(r) = reward_rarity {
            if let Some(t) = self.sample_type_of_rarity(&r) {
                self.give_card(killer_pid, t);
            }
        }
    }

    /// 山札を通さずに1枚手札に入れる（cardDrawn を出す）
    fn give_card(&mut self, pid: &str, card_type: String) {
        let cid = self.add_to_hand(pid, card_type);
        self.events.push(GameEvent::CardDrawn {
            player_id: pid.into(),
            card_ids: vec![cid],
        });
    }

    /// 新しいカードIDを振って手札に入れる（イベントは出さない）。カードIDを返す
    fn add_to_hand(&mut self, pid: &str, card_type: String) -> String {
        self.next_card_seq += 1;
        let cid = format!("c{:02}", self.next_card_seq);
        self.players.get_mut(pid).unwrap().hand.push(HandCard {
            card_id: cid.clone(),
            card_type,
        });
        cid
    }

    /// 排出率どおりに1種類を引き当てる。from 以上のレアリティの割合を boost 倍にする（JS の sampleType）
    fn sample_boosted_type(&mut self, from: &str, boost: f64) -> Option<String> {
        let rarities = self.config.rarities.as_ref()?;
        sample_type(
            &self.config.cards,
            rarities,
            &mut self.rng,
            Some((from, boost)),
        )
    }

    /// 運命の祈り・幸運の加護で、山札からではなく引き当てるなら、そのカードの種類（JS の drawCards の先頭と同じ順で乱数を使う）
    fn lucky_draw(&mut self, pid: &str) -> Option<String> {
        self.config.rarities.as_ref()?;
        if let Some(l) = self.players[pid].luck.clone() {
            let t = self.sample_boosted_type(&l.from, l.boost);
            let p = self.players.get_mut(pid).unwrap();
            let left = l.draws - 1;
            p.luck = if left <= 0 {
                None
            } else {
                Some(LuckState { draws: left, ..l })
            };
            return t;
        }
        if let Some(l) = self.players[pid].perm_luck.clone() {
            if self.rng.next_f64() < l.chance {
                return self.sample_boosted_type(&l.from, l.boost);
            }
        }
        None
    }

    /// 戦いのダメージ：攻撃力 ＋ 属性が強ければ elementBonus（JS の fightDamage。ステージの倍率は stage_boost で、この値に掛ける）
    fn element_bonus(&self, a: Option<&str>, b: Option<&str>) -> i32 {
        let strong = match (a, b) {
            (Some(x), Some(y)) if beats_element(x, y) => self.config.rules.element_bonus,
            _ => 0,
        };
        // 天候（晴れ・雨）：攻める側の属性のダメージが増える（JS の fightDamage）
        strong + self.weather_element_bonus(a)
    }

    /// 護衛の兵士 guard が、道 road_id の城の前も守っているか（同じ2人の間の道で、lane が1つ以内。JS の guardCovers）
    fn guard_covers(&self, guard: &Soldier, road_id: &str) -> bool {
        if guard.role.as_deref() != Some("guard") {
            return false;
        }
        let a = self.roads.iter().find(|r| r.road_id == guard.road_id);
        let b = self.roads.iter().find(|r| r.road_id == road_id);
        match (a, b) {
            (Some(a), Some(b)) => {
                a.players == b.players && (a.lane as i64 - b.lane as i64).abs() <= 1
            }
            _ => false,
        }
    }

    /// 放置された魔物は attackEvery 周ごとに、道の両はしのどちらか1つの城を攻める（城壁は効かない。castleDamaged は出さない。JS の monstersAttackCastles）。
    /// ダメージは攻めるたびに growth ずつ重くなり、夜は nightMonsterAttack が乗る
    fn tick_monsters(&mut self) {
        let ids: Vec<String> = self.monsters.iter().map(|m| m.monster_id.clone()).collect();
        for mid in ids {
            let Some(i) = self.monsters.iter().position(|m| m.monster_id == mid) else {
                continue;
            };
            let m = &mut self.monsters[i];
            m.attack_in = m.attack_in.saturating_sub(1);
            if m.attack_in > 0 {
                continue;
            }
            m.attack_in = m.attack_every.max(1);
            let rid = m.road_id.clone();
            let targets = self
                .roads
                .iter()
                .find(|r| r.road_id == rid)
                .map(|r| r.players.clone())
                .unwrap_or_else(|| ["p1".into(), "p2".into()]);
            let pid = targets[self.rng.next_usize(2)].clone();
            let night = if self.time == "night" {
                self.config.rules.night_monster_attack
            } else {
                0
            };
            let m = &mut self.monsters[i];
            let dmg = m.next_castle_attack() + night;
            m.attack_count += 1;
            m.castle_attack = m.next_castle_attack();
            let p = self.players.get_mut(&pid).unwrap();
            let before = p.castle_hp;
            p.castle_hp = (p.castle_hp - dmg).max(0);
            let hp = p.castle_hp;
            self.events.push(GameEvent::MonsterAttackedCastle {
                monster_id: mid.clone(),
                player_id: pid,
                amount: before - hp,
                hp,
            });
            self.update_overdrive();
            self.check_game_over();
            if self.phase == "gameOver" {
                return;
            }
        }
    }

    /// 道の組のID（同じ2人の間のレーンは同じ組。JS の road.pairId）
    fn pair_id(road: &Road) -> String {
        format!("{}-{}", road.players[0], road.players[1])
    }

    /// rarities.json のうち、合成・ラッキーの並び（スペシャルを除く。低い順。JS の chainOrder）
    fn chain_order(&self) -> Vec<String> {
        self.config
            .rarities
            .as_ref()
            .map(|r| {
                r.iter()
                    .filter(|(_, d)| !d.special)
                    .map(|(k, _)| k.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    /// base の1つ上のレアリティ（そのレアリティのカードがあるものだけ。JS の nextRarityWithCards）
    fn next_rarity_with_cards(&self, base: &str) -> Option<String> {
        let order = self.chain_order();
        let i = order.iter().position(|r| r == base)?;
        let next = order.get(i + 1)?;
        self.config
            .cards
            .values()
            .any(|d| d.rarity.as_deref() == Some(next.as_str()) && d.weight.unwrap_or(1.0) > 0.0)
            .then(|| next.clone())
    }

    /// そのレアリティのカードを、weight の重みで1枚選ぶ（cards.json の順。JS の sampleTypeOfRarity）
    fn sample_type_of_rarity(&mut self, rarity: &str) -> Option<String> {
        let entries: Vec<(String, f64)> = self
            .config
            .cards
            .iter()
            .filter(|(_, d)| d.rarity.as_deref() == Some(rarity) && d.weight.unwrap_or(1.0) > 0.0)
            .map(|(k, d)| (k.clone(), d.weight.unwrap_or(1.0)))
            .collect();
        let total: f64 = entries.iter().map(|(_, w)| w).sum();
        if total <= 0.0 {
            return None;
        }
        let mut x = self.rng.next_f64() * total;
        for (t, w) in &entries {
            x -= w;
            if x < 0.0 {
                return Some(t.clone());
            }
        }
        entries.last().map(|(t, _)| t.clone())
    }

    /// 魔物の種類の今の出やすさ（後半ほど、ごほうびのレアリティが高い魔物が出やすい。JS の monsterWeight）
    fn monster_weight(&self, def: &crate::data::MonsterDef) -> f64 {
        let order = self.chain_order();
        let rank = def
            .reward_rarity
            .as_ref()
            .and_then(|r| order.iter().position(|x| x == r))
            .unwrap_or(0) as f64;
        let late = (self.round as f64 - self.config.rules.monster_first_round as f64).max(0.0);
        def.weight.unwrap_or(1.0) * (1.0 + self.config.rules.monster_late_bias * rank * late)
    }

    /// 放置された魔物は monsterEvolveEvery 周ごとに育つ（JS の evolveMonsters。魔物の出現の前）
    fn evolve_monsters(&mut self) {
        let every = self.config.rules.monster_evolve_every;
        if every == 0 {
            return;
        }
        let mult = self.config.rules.monster_evolve_multiplier;
        for i in 0..self.monsters.len() {
            self.monsters[i].age += 1;
            if !self.monsters[i].age.is_multiple_of(every) {
                continue;
            }
            let next = match &self.monsters[i].reward_rarity {
                Some(r) if self.config.rarities.is_some() => {
                    self.next_rarity_with_cards(&r.clone())
                }
                _ => None,
            };
            let m = &mut self.monsters[i];
            m.evolve(mult, next);
            self.events.push(GameEvent::MonsterEvolved {
                monster_id: m.monster_id.clone(),
                reward_rarity: m.reward_rarity.clone(),
                hp: m.hp,
                max_hp: m.max_hp,
                attack: m.attack,
                castle_attack: m.castle_attack,
                count: m.evolve_count,
            });
        }
    }

    /// 周回の始め：魔物を育ててから、魔物がいない2人の間ごとに monsterSpawnChance の確率で1体出す（JS の spawnMonsters）
    fn maybe_spawn_monster(&mut self) {
        self.evolve_monsters();
        let chance = self.config.rules.monster_spawn_chance;
        // 確率が0なら乱数を使わない（JS と同じ。使うと、そのあとの山札の混ぜ方などがずれる）
        if self.round < self.config.rules.monster_first_round || chance <= 0.0 {
            return;
        }
        let Some(monsters) = self.config.monsters.clone() else {
            return;
        };
        if monsters.is_empty() {
            return;
        }
        let mut pair_ids: Vec<String> = Vec::new();
        for r in &self.roads {
            let id = Self::pair_id(r);
            if !pair_ids.contains(&id) {
                pair_ids.push(id);
            }
        }
        for pair in pair_ids {
            let lanes: Vec<Road> = self
                .roads
                .iter()
                .filter(|r| Self::pair_id(r) == pair)
                .cloned()
                .collect();
            if self
                .monsters
                .iter()
                .any(|m| lanes.iter().any(|r| r.road_id == m.road_id))
            {
                continue;
            }
            // 魔物を倒したところには、しばらく出ない
            if self.monster_cooldown.get(&pair).copied().unwrap_or(0) > self.round {
                continue;
            }
            if self.rng.next_f64() >= chance {
                continue;
            }
            let total: f64 = monsters.values().map(|d| self.monster_weight(d)).sum();
            let mut x = self.rng.next_f64() * total;
            let mut mkey = monsters.keys().last().cloned().unwrap_or_default();
            for (k, d) in monsters.iter() {
                x -= self.monster_weight(d);
                if x < 0.0 {
                    mkey = k.clone();
                    break;
                }
            }
            let mdef = monsters[&mkey].clone();
            self.next_monster_seq += 1;
            let mid = format!("m{:02}", self.next_monster_seq);
            // 出る道はランダム（道が1本のときは乱数を使わない）
            let road = if lanes.len() == 1 {
                lanes[0].clone()
            } else {
                lanes[self.rng.next_usize(lanes.len())].clone()
            };
            let sq = self.config.rules.lane_length / 2;
            let mut mon = Monster {
                monster_id: mid.clone(),
                monster_type: mkey.clone(),
                road_id: road.road_id.clone(),
                square: sq,
                hp: mdef.hp,
                max_hp: mdef.hp,
                attack: mdef.attack,
                element: mdef.element.clone(),
                attack_in: mdef.attack_every.max(1),
                attack_every: mdef.attack_every.max(1),
                reward: mdef.reward.unwrap_or(0),
                castle_attack: mdef.castle_attack,
                attack_count: 0,
                growth: self.config.rules.monster_attack_growth,
                reward_rarity: mdef.reward_rarity.clone(),
                evolve_count: 0,
                age: 0,
                power: 1.0,
                base_castle_attack: mdef.castle_attack,
            };
            mon.castle_attack = mon.next_castle_attack();
            self.events.push(GameEvent::MonsterAppeared {
                monster_id: mid,
                monster_type: mkey.clone(),
                road_id: road.road_id.clone(),
                square: sq,
                hp: mdef.hp,
                attack: mdef.attack,
            });
            self.monsters.push(mon);
        }
    }

    fn to_road_square(&self, pid: &str, road_id: &str, pos: usize) -> usize {
        let Some(r) = self.roads.iter().find(|x| x.road_id == road_id) else {
            return pos;
        };
        if r.players[0] == pid {
            pos
        } else {
            r.length.saturating_sub(1).saturating_sub(pos)
        }
    }

    fn first_enemy_of(&self, pid: &str) -> String {
        self.player_order
            .iter()
            .find(|id| id.as_str() != pid && !self.players[*id].eliminated)
            .cloned()
            .unwrap_or_else(|| "p2".into())
    }

    /// カードの出し方の枠（JS の Card.js の slot と同じ）：soldier（兵士）／main（攻撃の魔法など。1ターン1枚）／
    /// support（精霊・コイン・MP・解毒と、マナ・コイン・シールド・バフのサイコロ。何枚でも）／addon（武器）／defense（防御）
    pub fn slot_of(def: &CardDef) -> &'static str {
        match def.kind.as_str() {
            "soldier" => "soldier",
            "weapon" => "addon",
            "defense" => "defense",
            _ => {
                let support_effect = matches!(
                    def.effect.as_deref(),
                    Some("summonSpirit") | Some("gainCoins") | Some("gainMp") | Some("curePoison")
                );
                let support_dice = def.effect.as_deref() == Some("dice")
                    && matches!(
                        def.dice.as_deref(),
                        Some("mana") | Some("coin") | Some("shield") | Some("buff")
                    );
                if support_effect || support_dice {
                    "support"
                } else {
                    "main"
                }
            }
        }
    }

    /// そのカードを出すのに必要な MP（JS の mpCostOf と同じ）。MP を使わない設定（maxMp 0）・魔物のカードは 0。
    /// 攻撃の魔法・精霊・攻撃サイコロは、カードの mpCost かレアリティの mpCost。mpAllCards なら、ほかのカードもカードの mpCost（サイコロ・マナ回復は除く）
    fn mp_cost_of(&self, def: &CardDef) -> i32 {
        if self.config.rules.max_mp <= 0 || def.monster.is_some() {
            return 0;
        }
        const MP_EFFECTS: [&str; 22] = [
            "damageEnemyCastle",
            "damageEnemySoldiers",
            "poisonEnemySoldiers",
            "poisonEnemy",
            "freezeEnemySoldiers",
            "pushBackEnemySoldiers",
            "chainBlast",
            "singleDamage",
            "weakenAttack",
            "randomElementDamage",
            "ignitionBurst",
            "armorBlast",
            "purifyFlare",
            "summonSpirit",
            "drainCastle",
            "sacrificeAttack",
            "damageAllSoldiers",
            "breathAttack",
            "poisonEnemyCastle",
            "vulnerableCastle",
            "bloodPact",
            "sealMp",
        ];
        let eff = def.effect.as_deref().unwrap_or("");
        let attack_dice = eff == "dice" && def.dice.as_deref() == Some("attack");
        let mp_spell = def.kind == "spell" && (MP_EFFECTS.contains(&eff) || attack_dice);
        if self.config.rules.mp_all_cards && !mp_spell && eff != "dice" && eff != "gainMp" {
            return def.mp_cost.unwrap_or(0);
        }
        if !mp_spell {
            return 0;
        }
        def.mp_cost
            .or_else(|| {
                def.rarity
                    .as_deref()
                    .and_then(|rk| self.config.rarities.as_ref()?.get(rk))
                    .and_then(|r| r.mp_cost)
            })
            .unwrap_or(0)
    }

    fn has_usable_defense(&self, pid: &str) -> bool {
        let Some(d) = &self.pending_defense else {
            return false;
        };
        self.has_usable_defense_for_kind(pid, &d.kind, d.can_reflect, d.can_decoy)
    }

    /// 城壁をもう置けないか（JS の armorFull と同じ。armorMax があれば上限まで積んだか、なければ同じか強い城壁があるか）
    /// その魔法で、兵士 x の状態が変わるか（凍結：もう同じか長く凍っているなら変わらない。押し戻し：城の前の兵士は下がれない。JS の changesSoldier）
    fn changes_soldier(&self, def: &CardDef, x: &Soldier) -> bool {
        match def.effect.as_deref() {
            Some("freezeEnemySoldiers") => {
                x.statuses.frozen
                    < def.turns.unwrap_or(1) + self.stage_effect_bonus("freezeEnemySoldiers")
            }
            Some("pushBackEnemySoldiers") => x.position > 0,
            _ => true,
        }
    }

    /// 出せる対象がないときの理由（JS の listTargets の reason と同じ文）
    fn no_target_reason(&self, pid: &str, def: &CardDef) -> String {
        let eff = def.effect.as_deref().unwrap_or("");
        let enemy_has_soldiers = self.player_order.iter().any(|id| {
            id != pid
                && !self.players[id].eliminated
                && self.players[id].soldiers.iter().any(|x| !is_ninja(x))
        });
        let self_damage = def.self_damage.unwrap_or(6);
        let custom = match eff {
            "ignitionBurst" => Some(format!("城のHPが足りません（{}以上必要）", self_damage + 2)),
            "sacrificeAttack" => Some(format!(
                "城のHPが足りません（{self_damage}より多く必要です）"
            )),
            "armorCastle" if self.config.rules.armor_max > 0 => Some(format!(
                "城壁がもう上限（{}）まで積んであります",
                self.config.rules.armor_max
            )),
            _ => None,
        };
        if let Some(r) = custom {
            return r;
        }
        if def.kind == "weapon" {
            return "道の上に自分の兵士がいません".into();
        }
        if eff == "dice" {
            let kind = def.dice.as_deref().unwrap_or("attack");
            return match kind {
                "attack" => "相手がいません".into(),
                "heal" => "城のHPが満タンです".into(),
                "mana" if self.config.rules.max_mp <= 0 => "このルールではMPを使いません".into(),
                "mana" => "MPが満タンです".into(),
                "shield" if self.config.rules.armor_max > 0 => format!(
                    "城壁がもう上限（{}）まで積んであります",
                    self.config.rules.armor_max
                ),
                "shield" => "同じか、より強い城壁がもう置いてあります".into(),
                "buff" => "道の上に自分の兵士がいません".into(),
                "random"
                    if self
                        .dice_targets(pid, "random", def.per.unwrap_or(0.0))
                        .is_empty() =>
                {
                    "今使えるサイコロがありません".into()
                }
                "random" => "払えるコストがありません".into(),
                _ => "このカードは出せません".into(),
            };
        }
        let reason = match eff {
            "setTime" if def.time.as_deref() == Some("night") => "もう夜です",
            "setTime" => "もう昼です",
            "armorBlast" => "城壁がありません",
            "curePoison" => "毒にかかっているものがありません",
            "shieldSoldier" => "道の上に自分の兵士がいません",
            "armorCastle" => "同じか、より強い城壁がもう置いてあります",
            "reflectSpell" | "nullifySoldier" => "攻撃を受けたときにだけ使えます",
            "summonSpirit" => "同じ精霊がもう来ています",
            "purifyFlare" => "治すものも、相手の兵士もいません",
            "chainBlast" => "道の上に相手の兵士がいません",
            "damageEnemySoldiers" | "freezeEnemySoldiers" | "pushBackEnemySoldiers" => {
                if !enemy_has_soldiers || eff == "damageEnemySoldiers" {
                    "道の上に相手の兵士がいません"
                } else if eff == "pushBackEnemySoldiers" {
                    "押し戻せる兵士がいません（みんな城の前にいます）"
                } else {
                    "もう同じ状態になっています"
                }
            }
            "damageAllSoldiers" => "場に兵士がいません",
            "healOwnCastle" => "城のHPが満タンです",
            "gainMp" if self.config.rules.max_mp <= 0 => "このルールではMPを使いません",
            "gainMp" => "MPが満タンです",
            "healCastleOrMp" => "城のHPもMPも満タンです",
            "healAndArmor" => "城のHPが満タンで、城壁も上限です",
            "stealCard" => "手札を持っている相手がいません",
            "stealCoins" => "相手のコインがありません",
            "drainMp" => "相手のMPがありません",
            _ => "出せる対象がいません",
        };
        reason.to_string()
    }

    fn armor_full(&self, pid: &str, def: &CardDef) -> bool {
        let armor = self.players[pid].armor;
        if self.config.rules.armor_max > 0 {
            armor >= self.config.rules.armor_max
        } else {
            armor >= def.amount.unwrap_or(0)
        }
    }

    /// 城壁を amount 置いても何も増えないか（JS の armorFull(player, { amount })）
    fn armor_full_amount(&self, pid: &str, amount: i32) -> bool {
        let armor = self.players[pid].armor;
        if self.config.rules.armor_max > 0 {
            armor >= self.config.rules.armor_max
        } else {
            armor >= amount
        }
    }

    /// 城壁を置く（JS の playSupport の armorCastle）：armorMax があれば足し算で上限まで。
    /// なければ重ならない（今より多いときだけ入れかわる。前は min(0) で城壁が消えていた）。castleArmored を出す
    fn add_armor(&mut self, pid: &str, amount: i32) {
        let max = self.config.rules.armor_max;
        let p = self.players.get_mut(pid).unwrap();
        p.armor = if max > 0 {
            (p.armor + amount).min(max)
        } else {
            p.armor.max(amount)
        };
        let armor = p.armor;
        self.events.push(GameEvent::CastleArmored {
            player_id: pid.to_string(),
            armor,
        });
    }

    fn has_usable_defense_for_kind(
        &self,
        pid: &str,
        kind: &str,
        can_reflect: bool,
        can_decoy: bool,
    ) -> bool {
        self.players[pid].hand.iter().any(|hc| {
            let Some(def) = self.config.cards.get(&hc.card_type) else {
                return false;
            };
            if def.kind != "defense" {
                return false;
            }
            // mpAllCards のとき、MP が足りない防御カードは出せるカードに数えない（JS の defenseTargetsFor）
            if self.mp_cost_of(def) > self.players[pid].mp {
                return false;
            }
            match def.effect.as_deref() {
                Some("reflectSpell") => can_reflect,
                Some("nullifySoldier") => can_decoy,
                // 城壁がもう上限なら出せないので、聞かない（JS と同じ）
                Some("armorCastle") => kind == "castle" && !self.armor_full(pid, def),
                Some("shieldSoldier") => kind == "soldiers",
                _ => false,
            }
        })
    }

    fn check_game_over(&mut self) {
        if self.phase == "gameOver" {
            return;
        }
        let alive: Vec<String> = self
            .player_order
            .iter()
            .filter(|id| self.players[*id].castle_hp > 0 && !self.players[*id].eliminated)
            .cloned()
            .collect();
        if alive.len() <= 1 {
            self.phase = "gameOver".into();
            self.winner = alive.first().cloned();
            self.events.push(GameEvent::GameOver {
                winner: self.winner.clone(),
                reason: "castleDestroyed".into(),
            });
        }
    }

    /// 周回の上限：城HPの割合 → 城HP → 席順が後ろ、の順にいちばんの人の勝ち（JS の finishByRoundLimit）
    fn resolve_round_limit(&mut self) {
        let mut best: Option<(usize, &String)> = None;
        for (seat, id) in self.player_order.iter().enumerate() {
            let p = &self.players[id];
            if p.eliminated {
                continue;
            }
            let better = match best {
                None => true,
                Some((_, b)) => {
                    let q = &self.players[b];
                    // 割合は掛け算で比べる（hp/max を小数にしない）。同じなら城HP、それも同じなら後ろの席（後から見た方が勝つ）
                    let (lhs, rhs) = (
                        p.castle_hp as i64 * q.castle_max_hp.max(1) as i64,
                        q.castle_hp as i64 * p.castle_max_hp.max(1) as i64,
                    );
                    lhs > rhs || (lhs == rhs && p.castle_hp >= q.castle_hp)
                }
            };
            if better {
                best = Some((seat, id));
            }
        }
        let best = best.map(|(_, id)| id.clone());
        self.phase = "gameOver".into();
        self.winner = best.clone();
        self.events.push(GameEvent::GameOver {
            winner: best,
            reason: "roundLimit".into(),
        });
    }
}

/// 忍者・暗殺者（role "ninja"）：相手から見えず、敵の兵士をすり抜ける
fn is_ninja(s: &Soldier) -> bool {
    s.role.as_deref() == Some("ninja")
}

/// 動かない兵士（弓兵・魔法使い・護衛。JS の isStationary）
fn is_stationary(s: &Soldier) -> bool {
    matches!(
        s.role.as_deref(),
        Some("archer") | Some("mage") | Some("guard")
    )
}

fn other_on_road(road: &Road, pid: &str) -> Option<String> {
    if road.players[0] == pid {
        Some(road.players[1].clone())
    } else if road.players[1] == pid {
        Some(road.players[0].clone())
    } else {
        None
    }
}

fn pick_stage(config: &GameConfig, rng: &mut Mulberry32) -> String {
    let want = config
        .setup
        .as_ref()
        .and_then(|s| s.stage.as_deref())
        .unwrap_or("random");
    if want != "random" {
        return want.to_string();
    }
    // 重みでランダム（JS の pickStage。前は重みを見ずに等しく選んでいた）
    if let Some(stages) = &config.stages {
        let entries: Vec<(&String, f64)> = stages
            .iter()
            .map(|(k, d)| (k, d.weight.unwrap_or(1.0)))
            .collect();
        if !entries.is_empty() {
            let total: f64 = entries.iter().map(|(_, w)| w).sum();
            let mut r = rng.next_f64() * total;
            for (k, w) in &entries {
                r -= w;
                if r < 0.0 {
                    return (*k).clone();
                }
            }
            return entries.last().unwrap().0.clone();
        }
    }
    "meadow".to_string()
}

/// 排出率どおりに1種類を引き当てる（JS の Setup.js の dropRates・sampleType）。
/// boost = Some((from, 倍率)) なら、from 以上のレアリティ（スペシャルを除く並び）の割合を倍にして、全体を100%に直す
fn sample_type(
    cards: &crate::data::OrderedMap<CardDef>,
    rarities: &crate::data::OrderedMap<crate::data::RarityDef>,
    rng: &mut Mulberry32,
    boost: Option<(&str, f64)>,
) -> Option<String> {
    let order: Vec<&String> = rarities
        .iter()
        .filter(|(_, d)| !d.special)
        .map(|(k, _)| k)
        .collect();
    let from_idx = boost.and_then(|(f, _)| order.iter().position(|x| x.as_str() == f));
    let factor = |id: &str| -> f64 {
        match (order.iter().position(|x| x.as_str() == id), from_idx, boost) {
            (Some(i), Some(f), Some((_, m))) if i >= f => m,
            _ => 1.0,
        }
    };
    let mut sums: BTreeMap<String, f64> = BTreeMap::new();
    for d in cards.values() {
        if let Some(r) = &d.rarity {
            *sums.entry(r.clone()).or_insert(0.0) += d.weight.unwrap_or(1.0);
        }
    }
    let total: f64 = rarities
        .iter()
        .filter(|(id, _)| sums.get(*id).copied().unwrap_or(0.0) > 0.0)
        .map(|(id, r)| r.drop_rate.unwrap_or(0.0) * factor(id))
        .sum();
    if total <= 0.0 {
        return None;
    }
    let entries: Vec<(String, f64)> = cards
        .iter()
        .filter_map(|(k, d)| {
            let r = d.rarity.as_ref()?;
            let sum = sums.get(r).copied().unwrap_or(0.0);
            let rate = rarities.get(r.as_str())?.drop_rate.unwrap_or(0.0);
            let v = if sum > 0.0 {
                ((rate * factor(r) / total) * 100.0 * d.weight.unwrap_or(1.0)) / sum
            } else {
                0.0
            };
            (v > 0.0).then(|| (k.clone(), v))
        })
        .collect();
    let all: f64 = entries.iter().map(|(_, v)| v).sum();
    let mut x = rng.next_f64() * all;
    for (t, v) in &entries {
        x -= v;
        if x < 0.0 {
            return Some(t.clone());
        }
    }
    entries.last().map(|(t, _)| t.clone())
}

/// 全員共通の山札に入るカード種類の並び（混ぜる前。JS の buildDeckTypes）。
/// rarities を渡したときは、排出率で rules.deckSize 枚を引き当てる。渡さないときは count 枚ずつ（書かれた順）
fn shared_deck_types(config: &GameConfig, rng: &mut Mulberry32) -> Vec<String> {
    if let Some(rarities) = &config.rarities {
        return (0..config.rules.deck_size)
            .filter_map(|_| sample_type(&config.cards, rarities, rng, None))
            .collect();
    }
    let mut out = Vec::new();
    for (k, def) in &config.cards {
        for _ in 0..def.count.unwrap_or(0) {
            out.push(k.clone());
        }
    }
    out
}

fn build_weighted_deck(
    cards: &crate::data::OrderedMap<CardDef>,
    deck_size: usize,
    rng: &mut Mulberry32,
) -> Vec<String> {
    let mut pool = Vec::new();
    for (k, def) in cards {
        let cnt = def.count.unwrap_or(0);
        for _ in 0..cnt {
            pool.push(k.clone());
        }
    }
    if pool.is_empty() {
        pool = cards.keys().cloned().collect();
    }
    let mut out = Vec::with_capacity(deck_size);
    while out.len() < deck_size {
        let mut chunk = pool.clone();
        shuffle_vec(&mut chunk, rng);
        for item in chunk {
            if out.len() >= deck_size {
                break;
            }
            out.push(item);
        }
    }
    out
}

fn shuffle_vec<T>(v: &mut [T], rng: &mut Mulberry32) {
    for i in (1..v.len()).rev() {
        let j = rng.next_usize(i + 1);
        v.swap(i, j);
    }
}

fn draw_from_piles(
    deck: &mut Vec<String>,
    discard: &mut Vec<String>,
    rng: &mut Mulberry32,
) -> Option<String> {
    if deck.is_empty() && !discard.is_empty() {
        deck.append(discard);
        shuffle_vec(deck, rng);
    }
    // 山札の上（先頭）から引く（JS の Game.js の pile.deck.shift() と同じ。前は末尾から引いていて、同じ種でも引く順が違った）
    if deck.is_empty() {
        None
    } else {
        Some(deck.remove(0))
    }
}

impl RulesDef {
    pub fn default_test_rules() -> Self {
        Self::default()
    }
}

/// 外から呼ぶ操作（記録つき）。中身は `*_inner`。記録は `action_log` が Some のときだけ、いちばん外の呼び出しだけ残す
impl Game {
    /// 操作の記録を始める（それまでの記録は捨てる）
    pub fn enable_action_log(&mut self) {
        self.action_log = Some(Vec::new());
    }

    /// たまった操作の記録を出す（記録は続ける。記録していなければ空）
    pub fn take_action_log(&mut self) -> Vec<LoggedAction> {
        match self.action_log.as_mut() {
            Some(log) => std::mem::take(log),
            None => Vec::new(),
        }
    }

    /// 操作の記録が信じられるか（記録していて、途中で panic した操作がない）。false なら、記録を保存してはいけない
    pub fn action_log_intact(&self) -> bool {
        self.action_log.is_some() && self.log_depth == 0
    }

    fn logged<R>(
        &mut self,
        action: impl FnOnce() -> GameAction,
        ok_of: impl FnOnce(&R) -> bool,
        f: impl FnOnce(&mut Self) -> R,
    ) -> R {
        if self.action_log.is_none() {
            return f(self);
        }
        // 中から呼ばれた操作は深さが 1 以上なので記録しない。途中で panic したら深さが戻らず、action_log_intact が false になる
        let outer = self.log_depth == 0;
        let before = if outer { self.state_fingerprint() } else { 0 };
        self.log_depth += 1;
        let r = f(self);
        self.log_depth -= 1;
        if outer {
            // 断られた操作（ok: false）は、盤面が変わらなければ残さない（記録が限りなく増えないように）。
            // 断られても盤面が変わる操作がある（手札が多すぎるときの end_turn は、捨てる場面に進んで ok: false）ので、そのときは残す
            let ok = ok_of(&r);
            if ok || self.state_fingerprint() != before {
                if let Some(log) = self.action_log.as_mut() {
                    log.push(LoggedAction {
                        action: action(),
                        ok,
                    });
                }
            }
        }
        r
    }

    /// 盤面（設定・イベント・記録を除く、変わりうる中身すべて）の指紋。同じプロセスの中で、操作の前とあとを比べるだけに使う
    fn state_fingerprint(&self) -> u64 {
        use std::fmt::Write as _;
        use std::hash::Hasher as _;
        struct H(std::collections::hash_map::DefaultHasher);
        impl std::fmt::Write for H {
            fn write_str(&mut self, s: &str) -> std::fmt::Result {
                self.0.write(s.as_bytes());
                Ok(())
            }
        }
        // フィールドを足したら、ここで止まる（指紋に入れ忘れないように）
        let Game {
            config: _,
            rng,
            player_order,
            first_idx,
            ninja_owner,
            players,
            roads,
            monsters,
            shared_deck,
            shared_discard,
            shared_exhausted,
            round,
            turn,
            current_idx,
            phase,
            winner,
            stage,
            time,
            night_rounds_left,
            weather,
            pending_defense,
            next_card_seq,
            next_soldier_seq,
            next_monster_seq,
            monster_cooldown,
            mulligan_done,
            march_resume,
            events: _,
            action_log: _,
            log_depth: _,
        } = self;
        let mut h = H(std::collections::hash_map::DefaultHasher::new());
        let _ = write!(
            h,
            "{rng:?}|{player_order:?}|{first_idx}|{ninja_owner:?}|{players:?}|{roads:?}|{monsters:?}|{shared_deck:?}|{shared_discard:?}|{shared_exhausted:?}"
        );
        let _ = write!(
            h,
            "|{round}|{turn}|{current_idx}|{phase}|{winner:?}|{stage}|{time}|{night_rounds_left}|{weather:?}|{pending_defense:?}"
        );
        let _ = write!(
            h,
            "|{next_card_seq}|{next_soldier_seq}|{next_monster_seq}|{monster_cooldown:?}|{mulligan_done:?}|{march_resume:?}"
        );
        h.0.finish()
    }

    /// 記録した操作を、もう一度当てる（再起動のあとに部屋を作り直す）。当てた結果の ok を返す（記録したときと違えば、データが変わった）
    pub fn apply_action(&mut self, action: &GameAction) -> bool {
        match action {
            GameAction::Start => {
                let was_ready = self.phase == "ready";
                let _ = self.start();
                was_ready
            }
            GameAction::PlayCard { card_id, target } => self.play_card(card_id, target.as_ref()).ok,
            GameAction::Defend { card_id, target } => self.defend(card_id, target.as_ref()).ok,
            GameAction::PassDefense => self.pass_defense().ok,
            GameAction::Fuse { card_a, card_b } => self.fuse(card_a, card_b).ok,
            GameAction::BuyUpgrade { upgrade_id } => self.buy_upgrade(upgrade_id).ok,
            GameAction::Discard { card_ids } => self.discard(card_ids).ok,
            GameAction::EndTurn => self.end_turn().ok,
            GameAction::Surrender { player_id } => self.surrender(player_id).ok,
            GameAction::Mulligan {
                player_id,
                card_ids,
            } => self.mulligan(player_id, card_ids).ok,
        }
    }

    pub fn start(&mut self) -> Vec<GameEvent> {
        // 始まる前（ready）でなければ何もしないので、記録もしない
        let was_ready = self.phase == "ready";
        self.logged(
            || GameAction::Start,
            move |_| was_ready,
            |g| g.start_inner(),
        )
    }

    pub fn play_card(&mut self, card_id: &str, target: Option<&PlayTarget>) -> ActionResult {
        self.logged(
            || GameAction::PlayCard {
                card_id: card_id.to_string(),
                target: target.cloned(),
            },
            |r: &ActionResult| r.ok,
            |g| g.play_card_inner(card_id, target),
        )
    }

    pub fn defend(&mut self, card_id: &str, target: Option<&PlayTarget>) -> ActionResult {
        self.logged(
            || GameAction::Defend {
                card_id: card_id.to_string(),
                target: target.cloned(),
            },
            |r: &ActionResult| r.ok,
            |g| g.defend_inner(card_id, target),
        )
    }

    pub fn pass_defense(&mut self) -> ActionResult {
        self.logged(
            || GameAction::PassDefense,
            |r: &ActionResult| r.ok,
            |g| g.pass_defense_inner(),
        )
    }

    pub fn fuse(&mut self, card_a: &str, card_b: &str) -> ActionResult {
        self.logged(
            || GameAction::Fuse {
                card_a: card_a.to_string(),
                card_b: card_b.to_string(),
            },
            |r: &ActionResult| r.ok,
            |g| g.fuse_inner(card_a, card_b),
        )
    }

    pub fn buy_upgrade(&mut self, upgrade_id: &str) -> ActionResult {
        self.logged(
            || GameAction::BuyUpgrade {
                upgrade_id: upgrade_id.to_string(),
            },
            |r: &ActionResult| r.ok,
            |g| g.buy_upgrade_inner(upgrade_id),
        )
    }

    pub fn discard(&mut self, card_ids: &[String]) -> ActionResult {
        self.logged(
            || GameAction::Discard {
                card_ids: card_ids.to_vec(),
            },
            |r: &ActionResult| r.ok,
            |g| g.discard_inner(card_ids),
        )
    }

    pub fn end_turn(&mut self) -> ActionResult {
        self.logged(
            || GameAction::EndTurn,
            |r: &ActionResult| r.ok,
            |g| g.end_turn_inner(),
        )
    }

    pub fn surrender(&mut self, player_id: &str) -> ActionResult {
        self.logged(
            || GameAction::Surrender {
                player_id: player_id.to_string(),
            },
            |r: &ActionResult| r.ok,
            |g| g.surrender_inner(player_id),
        )
    }

    pub fn mulligan(&mut self, player_id: &str, card_ids: &[String]) -> ActionResult {
        self.logged(
            || GameAction::Mulligan {
                player_id: player_id.to_string(),
                card_ids: card_ids.to_vec(),
            },
            |r: &ActionResult| r.ok,
            |g| g.mulligan_inner(player_id, card_ids),
        )
    }
}
