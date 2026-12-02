use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use castlefield_core::ai::{run_cpu_turn, CpuStrategy};
use castlefield_core::data::{
    parse_map_str, CardDef, CastleDef, DeckDef, GameConfig, GameSetup, MonsterDef, RarityDef,
    RulesDef, StageDef, UpgradeDef, WeatherDef,
};
use castlefield_core::game::Game;
use castlefield_core::json::parse_json;
use castlefield_core::model::PlayTarget;
use castlefield_core::rng::Mulberry32;
use castlefield_core::sim::run_simulation;

fn data_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("data")
}

fn load_real_config(seed: u32) -> GameConfig {
    let dir = data_dir();
    let cards = parse_map_str(&fs::read_to_string(dir.join("cards.json")).unwrap(), CardDef::from_json).unwrap();
    let mut rules = RulesDef::from_json(&parse_json(&fs::read_to_string(dir.join("rules.json")).unwrap()).unwrap());
    rules.mulligan = false;
    let monsters = parse_map_str(&fs::read_to_string(dir.join("monsters.json")).unwrap(), MonsterDef::from_json).unwrap();
    let upgrades = parse_map_str(&fs::read_to_string(dir.join("upgrades.json")).unwrap(), UpgradeDef::from_json).unwrap();
    let castles = parse_map_str(&fs::read_to_string(dir.join("castles.json")).unwrap(), CastleDef::from_json).unwrap();
    let decks = parse_map_str(&fs::read_to_string(dir.join("decks.json")).unwrap(), DeckDef::from_json).unwrap();
    let rarities = parse_map_str(&fs::read_to_string(dir.join("rarities.json")).unwrap(), RarityDef::from_json).unwrap();
    let stages = parse_map_str(&fs::read_to_string(dir.join("stages.json")).unwrap(), StageDef::from_json).unwrap();
    let weather = parse_map_str(&fs::read_to_string(dir.join("weather.json")).unwrap(), WeatherDef::from_json).unwrap();

    GameConfig {
        cards,
        rules,
        monsters: Some(monsters),
        upgrades: Some(upgrades),
        castles: Some(castles),
        decks: Some(decks),
        rarities: Some(rarities),
        stages: Some(stages),
        weather: Some(weather),
        setup: Some(GameSetup {
            stage: Some("meadow".into()),
            first_player: Some("p1".into()),
            castles: Some(vec!["standard".into(), "standard".into()]),
            decks: Some(vec!["costBalance".into(), "costAssault".into()]),
        }),
        seed,
    }
}

#[test]
fn loads_all_real_json_data_and_starts_cleanly() {
    let cfg = load_real_config(42);
    assert!(cfg.cards.len() >= 120);
    let mut game = Game::new(cfg).expect("Game::new succeeds");
    let events = game.start();
    assert!(!events.is_empty());
    let st = game.get_state(Some("p1"));
    assert_eq!(st.phase, "main");
    assert_eq!(st.current_player, "p1");
    assert!(st.players["p1"].hand.as_ref().unwrap().len() >= 5);
    assert!(st.players["p2"].hand.is_none());
}

#[test]
fn deterministic_replay_matches_identically() {
    let run = |seed: u32| {
        let mut g = Game::new(load_real_config(seed)).unwrap();
        let mut rng = Mulberry32::new(seed ^ 0x9E37_79B9);
        g.start();
        for _ in 0..24 {
            if g.phase() == "gameOver" {
                break;
            }
            let pid = g.current_player_id().to_string();
            run_cpu_turn(&mut g, &pid, CpuStrategy::Smart, &mut rng);
        }
        g.get_state(None).to_json_string()
    };

    assert_eq!(run(12345), run(12345));
    assert_ne!(run(12345), run(99999));
}

#[test]
fn soldier_deploy_fusion_and_surrender_work() {
    let mut cfg = load_real_config(7);
    cfg.rules.deck_mode = "shared".into();
    let mut g = Game::new(cfg).unwrap();
    g.start();

    let st = g.get_state(Some("p1"));
    let p1_hand = st.players["p1"].hand.as_ref().unwrap();
    for hc in p1_hand {
        let chk = g.can_play_card(&hc.card_id, None);
        if chk.ok || chk.needs_target == Some(true) {
            let tgts = g.get_targets(&hc.card_id);
            let res = g.play_card(&hc.card_id, tgts.first());
            assert!(res.ok, "play_card failed: {:?}", res.reason);
            break;
        }
    }

    let sur = g.surrender("p1");
    assert!(sur.ok);
    let final_st = g.get_state(None);
    assert_eq!(final_st.phase, "gameOver");
    assert_eq!(final_st.winner.as_deref(), Some("p2"));
}

#[test]
fn defense_reflection_blocks_and_reflects_damage() {
    let mut cfg = load_real_config(77);
    cfg.rules.defense_reaction = true;
    let mut p1_cards = BTreeMap::new();
    p1_cards.insert("reflect".into(), 10);
    let mut p2_cards = BTreeMap::new();
    p2_cards.insert("fireball".into(), 10);
    cfg.decks.as_mut().unwrap().insert(
        "testP1".into(),
        DeckDef { name: "p1".into(), cards: p1_cards, cost_deck: false },
    );
    cfg.decks.as_mut().unwrap().insert(
        "testP2".into(),
        DeckDef { name: "p2".into(), cards: p2_cards, cost_deck: false },
    );
    cfg.rules.deck_mode = "own".into();
    cfg.setup.as_mut().unwrap().decks = Some(vec!["testP1".into(), "testP2".into()]);

    let mut g = Game::new(cfg).unwrap();
    g.start();
    assert!(g.end_turn().ok);
    let p2_hand = g.get_state(Some("p2")).players["p2"].hand.clone().unwrap();
    let fb = p2_hand[0].card_id.clone();
    let res = g.play_card(&fb, Some(&PlayTarget { player_id: Some("p1".into()), ..Default::default() }));
    assert!(res.ok);
    assert_eq!(g.phase(), "defend");

    let p1_hand = g.get_state(Some("p1")).players["p1"].hand.clone().unwrap();
    let ref_id = p1_hand[0].card_id.clone();
    assert!(g.defend(&ref_id, None).ok);
    let st = g.get_state(None);
    assert_eq!(st.players["p1"].castle_hp, st.players["p1"].castle_max_hp);
    assert!(st.players["p2"].castle_hp + st.players["p2"].armor < st.players["p2"].castle_max_hp + 5);
}

#[test]
fn fast_simulation_completes_200_games_without_panics() {
    let mut cfg = load_real_config(1);
    cfg.rules.deck_mode = "cost".into();
    let summary = run_simulation(&cfg, 200, 100);
    assert_eq!(summary.games, 200);
    assert!(summary.p1_wins + summary.p2_wins > 180);
    assert!(summary.avg_turns > 3.0);
}

// ---- デバッグ用の操作（debug_set_*） ----

fn started_game(seed: u32, shared: bool) -> Game {
    let mut cfg = load_real_config(seed);
    cfg.rules.deck_mode = if shared { "shared".into() } else { "cost".into() };
    let mut g = Game::new(cfg).unwrap();
    g.start();
    g.drain_events();
    g
}

fn types(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

#[test]
fn debug_set_castle_hp_validates_range_and_updates_state() {
    let mut g = started_game(5, true);
    let max = g.get_state(None).players["p2"].castle_max_hp;
    assert!(g.debug_set_castle_hp("p2", 1.0).ok);
    assert_eq!(g.get_state(None).players["p2"].castle_hp, 1);
    assert!(g.debug_set_castle_hp("p2", max as f64).ok);
    assert_eq!(g.get_state(None).players["p2"].castle_hp, max);
    for bad in [0.0f64, -3.0, max as f64 + 1.0, 2.5, f64::NAN] {
        let r = g.debug_set_castle_hp("p2", bad);
        assert!(!r.ok, "{bad} は拒否されるはず");
        assert!(r.reason.unwrap().contains(&format!("1〜{max}")));
    }
    assert_eq!(g.get_state(None).players["p2"].castle_hp, max);
    assert!(!g.debug_set_castle_hp("p9", 5.0).ok);
    assert!(g.drain_events().is_empty(), "イベントは出さない");
}

#[test]
fn debug_set_castle_hp_rejected_after_game_over() {
    let mut g = started_game(5, true);
    g.surrender("p1");
    let r = g.debug_set_castle_hp("p1", 5.0);
    assert!(!r.ok);
    assert_eq!(r.reason.as_deref(), Some("ゲームは終わっています"));
}

#[test]
fn debug_set_hand_replaces_hand_keeping_ids_of_kept_cards() {
    let mut g = started_game(5, true);
    assert!(g.debug_set_hand("p1", &types(&["infantry", "knight", "infantry"])).ok);
    let hand_of = |g: &Game| -> Vec<(String, String)> {
        g.get_state(Some("p1")).players["p1"]
            .hand
            .as_ref()
            .unwrap()
            .iter()
            .map(|c| (c.card_id.clone(), c.card_type.clone()))
            .collect()
    };
    let first = hand_of(&g);
    let kinds: Vec<&str> = first.iter().map(|(_, t)| t.as_str()).collect();
    assert_eq!(kinds, vec!["infantry", "knight", "infantry"]);
    let mut ids: Vec<&String> = first.iter().map(|(i, _)| i).collect();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), 3, "ID は重ならない");

    // knight と infantry を1枚ずつ残し、fireball を足す
    assert!(g.debug_set_hand("p1", &types(&["knight", "fireball", "infantry"])).ok);
    let second = hand_of(&g);
    assert_eq!(second[0], first[1], "knight は元の ID");
    assert_eq!(second[2], first[0], "infantry は先に見つかった ID");
    assert!(!first.iter().any(|(i, _)| i == &second[1].0), "fireball は新しい ID");
    assert_eq!(second[1].1, "fireball");

    assert!(g.debug_set_hand("p1", &[]).ok);
    assert_eq!(g.get_state(Some("p1")).players["p1"].hand_count, 0);
    assert!(g.drain_events().is_empty());
}

#[test]
fn debug_set_hand_removing_one_card_keeps_other_ids() {
    let mut g = started_game(5, true);
    let before: Vec<(String, String)> = g.get_state(Some("p1")).players["p1"]
        .hand
        .as_ref()
        .unwrap()
        .iter()
        .map(|c| (c.card_id.clone(), c.card_type.clone()))
        .collect();
    let rest: Vec<String> = before.iter().skip(1).map(|(_, t)| t.clone()).collect();
    assert!(g.debug_set_hand("p1", &rest).ok);
    let after: Vec<(String, String)> = g.get_state(Some("p1")).players["p1"]
        .hand
        .as_ref()
        .unwrap()
        .iter()
        .map(|c| (c.card_id.clone(), c.card_type.clone()))
        .collect();
    // 同じ種類が複数あっても、残りの枚数は元の ID（外した1枚のぶんの ID だけが消える）
    assert_eq!(after.len(), before.len() - 1);
    for (id, t) in &after {
        assert!(before.iter().any(|(bi, bt)| bi == id && bt == t), "{id} は元の手札の ID のはず");
    }
}

#[test]
fn debug_set_hand_fresh_ids_for_added_cards_and_limit() {
    let mut g = started_game(5, true);
    let before: Vec<String> = g.get_state(Some("p1")).players["p1"]
        .hand
        .as_ref()
        .unwrap()
        .iter()
        .map(|c| c.card_id.clone())
        .collect();
    assert!(g.debug_set_hand("p1", &types(&["zzz_none"])).reason.is_some());
    assert!(g.debug_set_hand("p1", &types(&["knight"])).ok);
    let st = g.get_state(Some("p1"));
    let id = st.players["p1"].hand.as_ref().unwrap()[0].card_id.clone();
    assert!(!before.contains(&id), "足したカードは新しい ID");
    let many = vec!["infantry"; Game::DEBUG_MAX_CARDS + 1];
    assert!(!g.debug_set_hand("p1", &types(&many)).ok);
    assert!(!g.debug_set_deck(&types(&many), Some("p1")).ok);
    let max_ok = vec!["infantry"; Game::DEBUG_MAX_CARDS];
    assert!(g.debug_set_deck(&types(&max_ok), Some("p1")).ok);
}

#[test]
fn debug_set_hand_rejects_unknown_card_and_discard_phase() {
    let mut g = started_game(5, true);
    let r = g.debug_set_hand("p1", &types(&["infantry", "nope"]));
    assert!(!r.ok);
    assert!(r.reason.unwrap().contains("nope"));
    assert!(!g.debug_set_hand("p9", &types(&["infantry"])).ok);
    let many = vec!["infantry"; 12];
    assert!(g.debug_set_hand("p1", &types(&many)).ok);
    assert!(!g.end_turn().ok);
    assert_eq!(g.phase(), "discard");
    let r = g.debug_set_hand("p1", &types(&["infantry"]));
    assert!(!r.ok);
    assert_eq!(r.reason.as_deref(), Some("手札を捨てている途中は変えられません"));
}

#[test]
fn debug_set_deck_draws_in_given_order() {
    // 1人1つの山札：自分の番に先頭から引く（2枚目以降の順まで）
    let mut g = started_game(9, false);
    assert!(g.debug_set_hand("p1", &[]).ok);
    let r = g.debug_set_deck(&types(&["knight", "infantry", "fireball"]), Some("p1"));
    assert!(r.ok, "{:?}", r.reason);
    assert_eq!(g.get_state(Some("p1")).deck_count, Some(3));
    assert!(g.end_turn().ok);
    assert!(g.end_turn().ok);
    let st = g.get_state(Some("p1"));
    let kinds: Vec<String> = st.players["p1"].hand.as_ref().unwrap().iter().map(|c| c.card_type.clone()).collect();
    assert_eq!(kinds, types(&["knight", "infantry", "fireball"]), "{kinds:?}");

    // 共通の山札：次に引く人（p2）が、増えた札として先頭から順に引く
    let mut g = started_game(9, true);
    let ids_of = |g: &Game| -> Vec<(String, String)> {
        g.get_state(Some("p2")).players["p2"]
            .hand
            .as_ref()
            .unwrap()
            .iter()
            .map(|c| (c.card_id.clone(), c.card_type.clone()))
            .collect()
    };
    let before = ids_of(&g);
    assert!(g.debug_set_deck(&types(&["knight", "infantry", "fireball"]), None).ok);
    assert!(g.end_turn().ok);
    let after = ids_of(&g);
    let added: Vec<String> = after
        .iter()
        .filter(|(id, _)| !before.iter().any(|(b, _)| b == id))
        .map(|(_, t)| t.clone())
        .collect();
    assert!(!added.is_empty());
    assert_eq!(added[0], "knight", "増えた札: {added:?}");
    assert_eq!(added, types(&["knight", "infantry", "fireball"])[..added.len()].to_vec());
}

#[test]
fn debug_set_deck_rejects_unknown_and_defaults_to_current_player() {
    let mut g = started_game(9, false);
    assert!(!g.debug_set_deck(&types(&["zzz"]), None).ok);
    assert!(!g.debug_set_deck(&types(&["infantry"]), Some("p7")).ok);
    assert!(g.debug_set_deck(&types(&["infantry"]), None).ok);
    assert_eq!(g.get_state(Some("p1")).deck_count, Some(1));
}

#[test]
fn failed_debug_calls_do_not_change_the_game() {
    let run = |poke: bool| {
        let mut g = Game::new(load_real_config(31)).unwrap();
        let mut rng = Mulberry32::new(77);
        g.start();
        if poke {
            let _ = g.debug_set_castle_hp("p1", 0.0);
            let _ = g.debug_set_hand("p1", &types(&["nope"]));
            let _ = g.debug_set_deck(&types(&["nope"]), None);
        }
        for _ in 0..20 {
            if g.phase() == "gameOver" {
                break;
            }
            let pid = g.current_player_id().to_string();
            run_cpu_turn(&mut g, &pid, CpuStrategy::Smart, &mut rng);
        }
        g.get_state(None).to_json_string()
    };
    assert_eq!(run(false), run(true));
}

#[test]
fn debug_changes_before_start_survive_start() {
    let mut cfg = load_real_config(11);
    cfg.rules.deck_mode = "cost".into();
    let mut g = Game::new(cfg).unwrap();
    assert_eq!(g.phase(), "ready");
    assert!(g.debug_set_hand("p1", &types(&["knight", "knight"])).ok);
    assert!(g.debug_set_castle_hp("p1", 5.0).ok);
    assert!(g.debug_set_deck(&types(&["fireball", "fireball", "fireball"]), Some("p1")).ok);
    g.start();
    let st = g.get_state(Some("p1"));
    let kinds: Vec<String> = st.players["p1"].hand.as_ref().unwrap().iter().map(|c| c.card_type.clone()).collect();
    assert!(kinds.starts_with(&types(&["knight", "knight"])), "{kinds:?}");
    assert_eq!(st.players["p1"].castle_hp, 5);
}

#[test]
fn debug_hand_and_deck_allowed_after_game_over_but_hp_is_not() {
    let mut g = started_game(5, true);
    g.surrender("p1");
    assert_eq!(g.phase(), "gameOver");
    assert!(g.debug_set_hand("p1", &types(&["infantry"])).ok);
    assert!(g.debug_set_deck(&types(&["infantry"]), None).ok);
    assert!(!g.debug_set_castle_hp("p1", 5.0).ok);
}

#[test]
fn debug_set_deck_unknown_player_fails_in_shared_mode_too() {
    let mut g = started_game(5, true);
    let r = g.debug_set_deck(&types(&["infantry"]), Some("p9"));
    assert!(!r.ok);
    assert_eq!(r.reason.as_deref(), Some("そのプレイヤーはいません"));
}

#[test]
fn debug_set_hand_during_mulligan_is_allowed_and_mulligan_continues() {
    let mut cfg = load_real_config(13);
    cfg.rules.mulligan = true;
    let mut g = Game::new(cfg).unwrap();
    g.start();
    assert_eq!(g.phase(), "mulligan");
    assert!(g.debug_set_hand("p1", &types(&["knight", "infantry"])).ok);
    let st = g.get_state(Some("p1"));
    let ids: Vec<String> = st.players["p1"].hand.as_ref().unwrap().iter().map(|c| c.card_id.clone()).collect();
    assert_eq!(ids.len(), 2);
    // 新しい ID でマリガンできる
    assert!(g.mulligan("p1", &ids[..1]).ok);
    assert!(g.mulligan("p2", &[]).ok);
    assert_eq!(g.phase(), "main");
}

#[test]
fn debug_set_castle_hp_updates_overdrive_in_state() {
    let mut g = started_game(5, true);
    let max = g.get_state(None).players["p2"].castle_max_hp;
    assert!(!g.get_state(None).players["p2"].overdrive);
    assert!(g.debug_set_castle_hp("p2", 1.0).ok);
    assert!(g.get_state(None).players["p2"].overdrive);
    assert!(g.debug_set_castle_hp("p2", max as f64).ok);
    assert!(!g.get_state(None).players["p2"].overdrive);
}
