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
    let cards = parse_map_str(
        &fs::read_to_string(dir.join("cards.json")).unwrap(),
        CardDef::from_json,
    )
    .unwrap();
    let mut rules = RulesDef::from_json(
        &parse_json(&fs::read_to_string(dir.join("rules.json")).unwrap()).unwrap(),
    );
    rules.mulligan = false;
    let monsters = parse_map_str(
        &fs::read_to_string(dir.join("monsters.json")).unwrap(),
        MonsterDef::from_json,
    )
    .unwrap();
    let upgrades = parse_map_str(
        &fs::read_to_string(dir.join("upgrades.json")).unwrap(),
        UpgradeDef::from_json,
    )
    .unwrap();
    let castles = parse_map_str(
        &fs::read_to_string(dir.join("castles.json")).unwrap(),
        CastleDef::from_json,
    )
    .unwrap();
    let decks = parse_map_str(
        &fs::read_to_string(dir.join("decks.json")).unwrap(),
        DeckDef::from_json,
    )
    .unwrap();
    let rarities = parse_map_str(
        &fs::read_to_string(dir.join("rarities.json")).unwrap(),
        RarityDef::from_json,
    )
    .unwrap();
    let stages = parse_map_str(
        &fs::read_to_string(dir.join("stages.json")).unwrap(),
        StageDef::from_json,
    )
    .unwrap();
    let weather = parse_map_str(
        &fs::read_to_string(dir.join("weather.json")).unwrap(),
        WeatherDef::from_json,
    )
    .unwrap();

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
            let pid = g.acting_player_id().to_string();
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
        DeckDef {
            name: "p1".into(),
            cards: p1_cards.into_iter().collect(),
            cost_deck: false,
        },
    );
    cfg.decks.as_mut().unwrap().insert(
        "testP2".into(),
        DeckDef {
            name: "p2".into(),
            cards: p2_cards.into_iter().collect(),
            cost_deck: false,
        },
    );
    cfg.rules.deck_mode = "own".into();
    cfg.setup.as_mut().unwrap().decks = Some(vec!["testP1".into(), "testP2".into()]);

    let mut g = Game::new(cfg).unwrap();
    g.start();
    assert!(g.end_turn().ok);
    let p2_hand = g.get_state(Some("p2")).players["p2"].hand.clone().unwrap();
    let fb = p2_hand[0].card_id.clone();
    let res = g.play_card(
        &fb,
        Some(&PlayTarget {
            player_id: Some("p1".into()),
            ..Default::default()
        }),
    );
    assert!(res.ok);
    assert_eq!(g.phase(), "defend");

    let p1_hand = g.get_state(Some("p1")).players["p1"].hand.clone().unwrap();
    let ref_id = p1_hand[0].card_id.clone();
    assert!(g.defend(&ref_id, None).ok);
    let st = g.get_state(None);
    assert_eq!(st.players["p1"].castle_hp, st.players["p1"].castle_max_hp);
    assert!(
        st.players["p2"].castle_hp + st.players["p2"].armor < st.players["p2"].castle_max_hp + 5
    );
}

/// p1 は城壁だけ、p2 はファイアボールだけの山札（防御を聞く場面を作る）
fn wall_vs_fireball_config(seed: u32) -> GameConfig {
    let mut cfg = load_real_config(seed);
    cfg.rules.defense_reaction = true;
    cfg.rules.monster_spawn_chance = 0.0;
    let mut p1_cards = BTreeMap::new();
    p1_cards.insert("wall".into(), 10);
    let mut p2_cards = BTreeMap::new();
    p2_cards.insert("fireball".into(), 10);
    let decks = cfg.decks.as_mut().unwrap();
    decks.insert(
        "testP1".into(),
        DeckDef {
            name: "p1".into(),
            cards: p1_cards.into_iter().collect(),
            cost_deck: false,
        },
    );
    decks.insert(
        "testP2".into(),
        DeckDef {
            name: "p2".into(),
            cards: p2_cards.into_iter().collect(),
            cost_deck: false,
        },
    );
    cfg.rules.deck_mode = "own".into();
    cfg.setup.as_mut().unwrap().decks = Some(vec!["testP1".into(), "testP2".into()]);
    cfg
}

/// CPU の番に人が防御を選んでいるとき、CPU を動かしても人の防御を勝手に終わらせない（画面の CPU は手番の人を動かすため）
#[test]
fn cpu_does_not_pass_the_humans_defense() {
    let mut g = Game::new(wall_vs_fireball_config(5)).unwrap();
    g.start();
    assert!(g.end_turn().ok);
    let fb = g.get_state(Some("p2")).players["p2"].hand.clone().unwrap()[0]
        .card_id
        .clone();
    assert!(
        g.play_card(
            &fb,
            Some(&PlayTarget {
                player_id: Some("p1".into()),
                ..Default::default()
            })
        )
        .ok
    );
    assert_eq!(g.phase(), "defend");
    assert_eq!(g.acting_player_id(), "p1");
    let mut rng = Mulberry32::new(1);
    run_cpu_turn(&mut g, "p2", CpuStrategy::Smart, &mut rng);
    assert_eq!(g.phase(), "defend", "CPU（p2）が p1 の防御を終わらせた");
    run_cpu_turn(&mut g, "p1", CpuStrategy::Smart, &mut rng);
    assert_eq!(g.phase(), "main");
}

/// maxRounds が 0 なら周回の上限はない（前は 1周目で決着していた）。上限があるときは、その周回を全員が終えてから決着し、手番もターン数も進めない
#[test]
fn round_limit_zero_means_no_limit_and_limit_ends_after_full_round() {
    let mut cfg = load_real_config(3);
    cfg.rules.max_rounds = 0;
    cfg.rules.monster_spawn_chance = 0.0;
    let mut g = Game::new(cfg).unwrap();
    g.start();
    for _ in 0..10 {
        while g.phase() == "discard" {
            let st = g.get_state(Some(g.current_player_id()));
            let me = &st.players[g.current_player_id()];
            let hand = me.hand.clone().unwrap();
            let n = hand.len() - me.max_hand;
            let ids: Vec<String> = hand.iter().take(n).map(|c| c.card_id.clone()).collect();
            assert!(g.discard(&ids).ok);
        }
        assert!(g.end_turn().ok || g.phase() == "discard");
    }
    assert_ne!(g.phase(), "gameOver");

    let mut cfg = load_real_config(3);
    cfg.rules.max_rounds = 2;
    cfg.rules.monster_spawn_chance = 0.0;
    let mut g = Game::new(cfg).unwrap();
    g.start();
    let mut guard = 0;
    while g.phase() != "gameOver" && guard < 20 {
        guard += 1;
        if g.phase() == "discard" {
            let st = g.get_state(Some(g.current_player_id()));
            let me = &st.players[g.current_player_id()];
            let hand = me.hand.clone().unwrap();
            let ids: Vec<String> = hand
                .iter()
                .take(hand.len() - me.max_hand)
                .map(|c| c.card_id.clone())
                .collect();
            assert!(g.discard(&ids).ok);
        } else {
            let _ = g.end_turn();
        }
    }
    let st = g.get_state(None);
    assert_eq!(g.phase(), "gameOver");
    // 2周 × 2人 = 4ターンで決着（5ターン目は始まらない）
    assert_eq!(st.turn, 4);
    assert_eq!(st.current_player, "p2");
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

/// 操作の記録（action_log）：CPU どうしの試合を記録して、新しい Game に当て直すと、同じ盤面になる。
/// 中から呼ばれた操作（play_card → defend など）は記録しない。JSON にしても同じ操作に戻る
#[test]
fn action_log_replays_to_the_same_board() {
    use castlefield_core::action::LoggedAction;
    for seed in [3u32, 11, 20261127] {
        let mut cfg = load_real_config(seed);
        cfg.rules.mulligan = true;
        cfg.rules.deck_mode = "cost".into();
        if let Some(setup) = cfg.setup.as_mut() {
            setup.decks = Some(vec!["costBalance".into(), "costAssault".into()]);
        }
        let mut game = Game::new(cfg.clone()).unwrap();
        game.enable_action_log();
        let _ = game.start();
        let mut rng = Mulberry32::new(seed ^ 777);
        for pid in ["p1", "p2"] {
            let ids = castlefield_core::ai::mulligan_choice(&game, pid);
            let _ = game.mulligan(pid, &ids);
        }
        // 断られて盤面も変わらない操作（ok: false）・始まったあとの start は記録しない（記録が限りなく増えないように）
        let n = game.take_action_log();
        assert!(!game.play_card("no_such_card", None).ok);
        assert!(!game.mulligan("p1", &[]).ok);
        let _ = game.start();
        assert!(game.take_action_log().is_empty());
        assert!(game.action_log_intact());
        let mut log_head = n;
        let mut steps = 0;
        while game.phase() != "gameOver" && steps < 400 {
            let pid = game.acting_player_id().to_string();
            run_cpu_turn(&mut game, &pid, CpuStrategy::Smart, &mut rng);
            steps += 1;
        }
        log_head.extend(game.take_action_log());
        let log = log_head;
        assert!(log.len() > 10, "{}", log.len());
        // 断られても盤面が変わった操作（手札が多すぎるときの end_turn は、捨てる場面に進む）は ok: false のまま残り、当て直しでも同じ結果になる
        assert!(game.take_action_log().is_empty(), "出したら空になる");

        let mut again = Game::new(cfg).unwrap();
        for a in &log {
            let back = LoggedAction::from_json_str(&a.to_json_string()).unwrap();
            assert_eq!(&back, a);
            assert_eq!(again.apply_action(&back.action), a.ok, "{a:?}");
        }
        for viewer in [None, Some("p1"), Some("p2")] {
            assert_eq!(
                game.get_state(viewer).to_json_string(),
                again.get_state(viewer).to_json_string(),
                "seed {seed}"
            );
        }
        // 記録していない Game は、何も残さない
        assert!(again.take_action_log().is_empty());
    }
}
