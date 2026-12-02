//! JS の Game.js と同じ動きにした所の単体テスト（忍者・先攻・ターン開始の順・城壁・身代わり・毒・夜・天候・護衛・防御・精霊）。
//! 山札は1種類か数種類のカードだけにして、何を引いても同じ動きになるようにする。
use std::fs;
use std::path::PathBuf;

use castlefield_core::data::{
    parse_map_str, CardDef, CastleDef, DeckDef, GameConfig, GameSetup, MonsterDef, RarityDef,
    RulesDef, StageDef, UpgradeDef, WeatherDef,
};
use castlefield_core::events::GameEvent;
use castlefield_core::game::Game;
use castlefield_core::json::parse_json;
use castlefield_core::model::PlayTarget;

fn data_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../data")
}

fn read(name: &str) -> String {
    fs::read_to_string(data_dir().join(name)).unwrap()
}

/// p1 は deck_a、p2 は deck_b の山札（1人1つ）。魔物・天候・夜は出さない（tweak で変える）
fn config(
    deck_a: &[&str],
    deck_b: &[&str],
    first: &str,
    tweak: impl FnOnce(&mut GameConfig),
) -> GameConfig {
    let mut rules = RulesDef::from_json(&parse_json(&read("rules.json")).unwrap());
    rules.mulligan = false;
    rules.deck_mode = "own".into();
    rules.monster_spawn_chance = 0.0;
    rules.weather_change_chance = 0.0;
    rules.night_chance = 0.0;
    let mut decks = parse_map_str(&read("decks.json"), DeckDef::from_json).unwrap();
    let deck = |types: &[&str]| DeckDef {
        name: "t".into(),
        cards: types
            .iter()
            .map(|t| (t.to_string(), (30 / types.len()) as u32))
            .collect(),
        cost_deck: false,
    };
    decks.insert("dA".into(), deck(deck_a));
    decks.insert("dB".into(), deck(deck_b));
    let mut cfg = GameConfig {
        cards: parse_map_str(&read("cards.json"), CardDef::from_json).unwrap(),
        rules,
        monsters: Some(parse_map_str(&read("monsters.json"), MonsterDef::from_json).unwrap()),
        upgrades: Some(parse_map_str(&read("upgrades.json"), UpgradeDef::from_json).unwrap()),
        castles: Some(parse_map_str(&read("castles.json"), CastleDef::from_json).unwrap()),
        decks: Some(decks),
        rarities: Some(parse_map_str(&read("rarities.json"), RarityDef::from_json).unwrap()),
        stages: Some(parse_map_str(&read("stages.json"), StageDef::from_json).unwrap()),
        weather: Some(parse_map_str(&read("weather.json"), WeatherDef::from_json).unwrap()),
        setup: Some(GameSetup {
            stage: Some("meadow".into()),
            first_player: Some(first.into()),
            castles: Some(vec!["standard".into(), "standard".into()]),
            decks: Some(vec!["dA".into(), "dB".into()]),
        }),
        seed: 5,
    };
    tweak(&mut cfg);
    cfg
}

fn hand_of(g: &Game, pid: &str) -> Vec<(String, String)> {
    g.get_state(Some(pid)).players[pid]
        .hand
        .clone()
        .unwrap()
        .into_iter()
        .map(|c| (c.card_id, c.card_type))
        .collect()
}

/// 手番の人が、出せるカードを手札の左から（pick で対象を選んで）出す。なければターンを終える。
/// 防御を聞かれたら、出せる防御カードを左から出す（defend が false なら受ける）。捨てるときは左から
fn step(
    g: &mut Game,
    defend: bool,
    pick: &dyn Fn(&str, &[PlayTarget]) -> Option<PlayTarget>,
) -> Vec<GameEvent> {
    match g.phase() {
        "defend" => {
            let pid = g.acting_player_id().to_string();
            let used = defend
                && hand_of(g, &pid).iter().any(|(cid, _)| {
                    let t = g.get_defense_targets(cid);
                    !t.is_empty() && g.defend(cid, Some(&t[0])).ok
                });
            if !used {
                g.pass_defense();
            }
        }
        "discard" => {
            let pid = g.current_player_id().to_string();
            let st = g.get_state(Some(&pid));
            let n = st.players[&pid].hand_count - st.players[&pid].max_hand;
            let ids: Vec<String> = hand_of(g, &pid)
                .into_iter()
                .take(n)
                .map(|(c, _)| c)
                .collect();
            g.discard(&ids);
        }
        "main" => {
            let pid = g.current_player_id().to_string();
            let played = hand_of(g, &pid).iter().any(|(cid, ty)| {
                let t = g.get_targets(cid);
                match pick(ty, &t) {
                    Some(target) => g.play_card(cid, Some(&target)).ok,
                    None => false,
                }
            });
            if !played {
                g.end_turn();
            }
        }
        _ => {}
    }
    g.drain_events()
}

fn first_target(_: &str, t: &[PlayTarget]) -> Option<PlayTarget> {
    t.first().cloned()
}

fn json_of(e: &GameEvent) -> String {
    e.to_json().to_json_string()
}

#[test]
fn ninja_is_hidden_from_the_opponent_and_its_events_carry_stealth() {
    let mut g = Game::new(config(&["assassin"], &["heal"], "p1", |_| {})).unwrap();
    g.start();
    g.drain_events();
    let cid = hand_of(&g, "p1")[0].0.clone();
    assert!(g.play_card(&cid, None).ok || g.play_card(&cid, Some(&g.get_targets(&cid)[0])).ok);
    let evs = g.drain_events();
    assert_eq!(
        g.get_state(Some("p1")).players["p1"].soldiers.len(),
        1,
        "持ち主には見える"
    );
    assert!(
        g.get_state(Some("p2")).players["p1"].soldiers.is_empty(),
        "相手には見えない"
    );
    assert!(
        g.get_state(None).players["p1"].soldiers.is_empty(),
        "だれでもない人にも見えない"
    );
    let deployed = evs
        .iter()
        .find(|e| matches!(e.inner(), GameEvent::SoldierDeployed { .. }))
        .unwrap();
    assert_eq!(deployed.stealth(), Some("p1"));
    assert!(json_of(deployed).contains("\"stealth\":\"p1\""));
    // カードを出したことは見える
    let played = evs
        .iter()
        .find(|e| matches!(e, GameEvent::CardPlayed { .. }))
        .unwrap();
    assert_eq!(played.stealth(), None);
}

#[test]
fn second_seat_can_go_first_without_rotating_the_seat_order() {
    let mut g = Game::new(config(&["infantry"], &["infantry"], "p2", |_| {})).unwrap();
    let st = g.get_state(None);
    assert_eq!(st.player_order, vec!["p1", "p2"]);
    assert_eq!(st.first_player, "p2");
    assert_eq!(st.roads[0].road_id, "p1-p2#1", "道のIDは席順のまま");
    // 後攻（p1）が補正をもらう：手札+1・城壁
    assert_eq!(st.players["p1"].hand_count, 6);
    assert_eq!(st.players["p2"].hand_count, 5);
    assert_eq!(st.players["p1"].armor, 5);
    assert_eq!(st.players["p2"].armor, 0);
    g.start();
    assert_eq!(g.get_state(None).current_player, "p2");
    assert_eq!(g.get_state(None).round, 1);
    g.end_turn();
    let st = g.get_state(None);
    assert_eq!(
        (st.current_player.as_str(), st.round),
        ("p1", 1),
        "p1 の番は同じ周回"
    );
    while g.phase() == "discard" || g.current_player_id() == "p1" {
        step(&mut g, false, &|_, _| None);
    }
    assert_eq!(g.get_state(None).round, 2, "先攻（p2）の番で周回が増える");
    assert!(Game::new(config(&["infantry"], &["infantry"], "p9", |_| {})).is_err());
}

#[test]
fn turn_start_follows_js_order_and_armor_expires_without_armor_max() {
    let cfg = config(&["infantry"], &["infantry"], "p1", |c| {
        c.rules.armor_max = 0;
        c.rules.mp_per_turn = Some(3);
        c.rules.initial_mp = 5;
    });
    let mut g = Game::new(cfg).unwrap();
    g.start();
    g.drain_events();
    g.end_turn();
    let evs = g.drain_events();
    let kinds: Vec<String> = evs
        .iter()
        .map(|e| {
            parse_json(&json_of(e))
                .unwrap()
                .get("type")
                .unwrap()
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect();
    let at = |k: &str| {
        kinds
            .iter()
            .position(|x| x == k)
            .unwrap_or_else(|| panic!("{k} がない: {kinds:?}"))
    };
    assert!(at("turnStarted") < at("armorExpired"));
    assert!(at("armorExpired") < at("coinsChanged"));
    assert!(at("coinsChanged") < at("mpChanged"));
    assert!(at("mpChanged") < at("cardDrawn"));
    assert!(evs.iter().any(|e| matches!(e, GameEvent::MpChanged { player_id, reason, delta: 3, .. } if player_id == "p2" && reason == "turn")));
    assert_eq!(g.get_state(None).players["p2"].armor, 0);

    // armorMax があれば城壁は永続（armorExpired は出ない）
    let mut g = Game::new(config(&["infantry"], &["infantry"], "p1", |_| {})).unwrap();
    g.start();
    g.end_turn();
    assert!(!g
        .drain_events()
        .iter()
        .any(|e| matches!(e, GameEvent::ArmorExpired { .. })));
    assert_eq!(g.get_state(None).players["p2"].armor, 5);
}

#[test]
fn wall_without_armor_max_replaces_instead_of_vanishing() {
    let mut g = Game::new(config(&["wall"], &["infantry"], "p1", |c| {
        c.rules.armor_max = 0
    }))
    .unwrap();
    g.start();
    let cid = hand_of(&g, "p1")[0].0.clone();
    assert!(g.play_card(&cid, None).ok);
    assert_eq!(
        g.get_state(None).players["p1"].armor,
        5,
        "前は min(0) で 0 になっていた"
    );
    let cid = hand_of(&g, "p1")[0].0.clone();
    assert!(
        !g.can_play_card(&cid, None).ok,
        "同じ強さの城壁はもう置けない"
    );
}

#[test]
fn decoy_goes_to_the_discard_pile_and_defend_emits_card_played_with_mp() {
    // 身代わり：使い切りではないので捨て札へ（前はいつも使い切り置き場へ行っていた）
    let mut g = Game::new(config(&["knight"], &["decoy"], "p1", |_| {})).unwrap();
    g.start();
    let mut seen = Vec::new();
    for _ in 0..60 {
        let evs = step(&mut g, true, &first_target);
        let done = evs
            .iter()
            .any(|e| matches!(e, GameEvent::SoldierDecoyed { .. }));
        seen.extend(evs);
        if done {
            break;
        }
    }
    let i = seen
        .iter()
        .position(|e| matches!(e, GameEvent::SoldierDecoyed { .. }))
        .expect("身代わりを使った");
    assert!(seen[..i].iter().rev().take(3).any(|e| matches!(e, GameEvent::CardPlayed { player_id, card_type, .. } if player_id == "p2" && card_type == "decoy")));
    let st = g.get_state(Some("p2"));
    assert_eq!(st.exhausted_count, Some(0));
    assert!(st.discard_count.unwrap() >= 1);

    // mpAllCards なら防御カードも MP を使う
    let mut g = Game::new(config(&["fireball"], &["wall"], "p1", |c| {
        c.rules.mp_all_cards = true;
        c.rules.armor_max = 0;
        c.rules.second_player_armor = 0;
        c.cards.get_mut("wall").unwrap().mp_cost = Some(2);
    }))
    .unwrap();
    g.start();
    let cid = hand_of(&g, "p1")[0].0.clone();
    assert!(g.play_card(&cid, None).ok);
    assert_eq!(g.phase(), "defend");
    g.drain_events();
    let wid = hand_of(&g, "p2")[0].0.clone();
    assert!(g.defend(&wid, None).ok);
    let evs = g.drain_events();
    assert!(
        matches!(&evs[0], GameEvent::MpChanged { player_id, delta: -2, reason, .. } if player_id == "p2" && reason == "cast")
    );
    assert!(matches!(&evs[1], GameEvent::CardPlayed { player_id, .. } if player_id == "p2"));
}

#[test]
fn poison_turns_zero_means_permanent_poison() {
    let mut g = Game::new(config(&["poisonMist"], &["heal"], "p1", |c| {
        c.rules.poison_turns = Some(0);
        c.rules.poison_max = None;
    }))
    .unwrap();
    g.start();
    let cid = hand_of(&g, "p1")[0].0.clone();
    assert!(g.play_card(&cid, None).ok);
    assert_eq!(g.get_state(None).players["p2"].castle_poison, Some(1));
    assert_eq!(g.get_state(None).players["p2"].castle_poison_turns, None);
    for _ in 0..20 {
        step(&mut g, false, &|_, _| None);
    }
    let st = g.get_state(None);
    assert!(st.turn >= 6);
    assert_eq!(
        st.players["p2"].castle_poison,
        Some(1),
        "0 は永続（1回で治らない）"
    );
}

#[test]
fn night_raises_beast_and_ninja_attacks() {
    let night = |c: &mut GameConfig| {
        c.rules.night_chance = 1.0;
        c.rules.night_first_round = 1;
        c.rules.night_rounds = 99;
        c.rules.second_player_armor = 0;
    };
    for (card, atk) in [("assassin", 4), ("beast_goblin", 3), ("infantry", 5)] {
        let mut g = Game::new(config(&[card], &["heal"], "p1", night)).unwrap();
        let evs = g.start();
        assert!(evs.iter().any(|e| matches!(e, GameEvent::TimeChanged { time, cause, .. } if time == "night" && cause == "natural")));
        let mut hit = None;
        for _ in 0..60 {
            let evs = step(&mut g, false, &first_target);
            hit = evs.iter().find_map(|e| match e.inner() {
                GameEvent::CastleDamaged {
                    player_id,
                    amount,
                    source_kind,
                    ..
                } if player_id == "p2" && source_kind == "soldier" => Some(*amount),
                _ => None,
            });
            if hit.is_some() {
                break;
            }
        }
        let bonus = if card == "infantry" { 0 } else { 2 };
        assert_eq!(hit, Some((atk + bonus) * 2), "{card}");
    }
}

#[test]
fn golem_guards_neighbor_lanes_and_returns_after_its_stay() {
    let mut g = Game::new(config(&["infantry"], &["beast_golem"], "p2", |_| {})).unwrap();
    g.start();
    // p2：ゴーレムを真ん中の道（#2）に出す
    let gid = hand_of(&g, "p2")[0].0.clone();
    let t = g
        .get_targets(&gid)
        .into_iter()
        .find(|t| t.road_id.as_deref() == Some("p1-p2#2"))
        .unwrap();
    assert!(g.play_card(&gid, Some(&t)).ok);
    g.end_turn();
    g.drain_events();
    let golem = g.get_state(None).players["p2"].soldiers[0]
        .soldier_id
        .clone();
    // p1：歩兵を1本目の道（#1）に出す。となりの道のゴーレムとぶつかる
    let lane1 = |_: &str, t: &[PlayTarget]| {
        t.iter()
            .find(|t| t.road_id.as_deref() == Some("p1-p2#1"))
            .cloned()
    };
    let mut all = Vec::new();
    for _ in 0..40 {
        if g.phase() == "gameOver" {
            break;
        }
        if g.current_player_id() == "p2" && g.phase() == "main" {
            g.end_turn();
            all.extend(g.drain_events());
            continue;
        }
        let pick: &dyn Fn(&str, &[PlayTarget]) -> Option<PlayTarget> =
            if all.is_empty() { &lane1 } else { &|_, _| None };
        all.extend(step(&mut g, false, pick));
    }
    assert!(all.iter().any(|e| matches!(e, GameEvent::SoldierDamaged { soldier_id, cause, .. } if *soldier_id == golem && cause == "fight")), "となりの道を守る");
    assert!(all.iter().any(|e| matches!(e, GameEvent::SoldierDestroyed { soldier_id, reason, .. } if *soldier_id == golem && reason == "returned")), "stay で帰る");
    assert!(
        !all.iter().any(
            |e| matches!(e, GameEvent::SoldierMoved { soldier_id, .. } if *soldier_id == golem)
        ),
        "動かない"
    );
}

#[test]
fn storm_stops_only_marching_soldiers() {
    let storm = |c: &mut GameConfig| {
        c.rules.weather_change_chance = 1.0;
        c.rules.weather_first_round = 1;
        let w = c.weather.as_mut().unwrap();
        let only = w.get("storm").unwrap().clone();
        let mut m = castlefield_core::data::OrderedMap::new();
        let mut only = only;
        only.rounds = Some([9, 9]);
        m.insert("storm".into(), only);
        *w = m;
    };
    let mut g = Game::new(config(&["infantry"], &["archer"], "p1", storm)).unwrap();
    let evs = g.start();
    assert!(evs
        .iter()
        .any(|e| matches!(e, GameEvent::WeatherChanged { weather: Some(w), .. } if w == "storm")));
    let mut all = Vec::new();
    for _ in 0..40 {
        all.extend(step(&mut g, false, &first_target));
    }
    assert!(
        !all.iter().any(
            |e| matches!(e.inner(), GameEvent::SoldierMoved { player_id, .. } if player_id == "p1")
        ),
        "嵐で進む兵士は動かない"
    );
    assert!(all.iter().any(|e| matches!(e, GameEvent::SoldierDestroyed { player_id, reason, .. } if player_id == "p2" && reason == "returned")), "弓兵のターンは過ぎる");
}

#[test]
fn spirit_end_events_and_water_amount_is_actual_heal() {
    let mut g = Game::new(config(&["fireSpirit"], &["heal"], "p1", |_| {})).unwrap();
    g.start();
    let cid = hand_of(&g, "p1")[0].0.clone();
    assert!(g.play_card(&cid, None).ok);
    let cid2 = hand_of(&g, "p1")[0].0.clone();
    assert!(!g.can_play_card(&cid2, None).ok, "同じ精霊がもう来ています");
    let mut all = Vec::new();
    for _ in 0..30 {
        all.extend(step(&mut g, false, &|_, _| None));
    }
    let end = all
        .iter()
        .position(|e| matches!(e, GameEvent::SpiritEnded { reason, .. } if reason == "expired"))
        .expect("expired");
    let fired = all[..end]
        .iter()
        .filter(|e| matches!(e, GameEvent::SpiritTriggered { target_id: Some(t), .. } if t == "p2"))
        .count();
    assert_eq!(fired, 3);

    // 入れ替わり（replaced）
    let mut g = Game::new(config(
        &["fireSpirit", "earthSpirit"],
        &["heal"],
        "p1",
        |_| {},
    ))
    .unwrap();
    g.start();
    let mut all = Vec::new();
    for _ in 0..40 {
        all.extend(step(&mut g, false, &first_target));
    }
    assert!(all
        .iter()
        .any(|e| matches!(e, GameEvent::SpiritEnded { reason, .. } if reason == "replaced")));

    // 水の精霊：amount は実際に回復した量（上限で止まったぶんは含まない。満タンなら出ない）
    let mut g = Game::new(config(&["waterSpirit"], &["fireball"], "p1", |c| {
        c.rules.second_player_armor = 0
    }))
    .unwrap();
    g.start();
    let mut all = Vec::new();
    for _ in 0..40 {
        all.extend(step(&mut g, false, &first_target));
    }
    let mut n = 0;
    for (i, e) in all.iter().enumerate() {
        if let GameEvent::SpiritTriggered { spirit, amount, .. } = e {
            if spirit == "water" {
                n += 1;
                assert!(
                    matches!(&all[i + 1], GameEvent::CastleHealed { amount: h, .. } if h == amount)
                );
                assert!(*amount > 0 && *amount <= 2);
            }
        }
    }
    assert!(n > 0);
}
