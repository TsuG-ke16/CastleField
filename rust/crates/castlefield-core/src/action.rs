//! Game に外から呼んだ操作の記録。サーバーは部屋ごとに「試合の作り方（設定・シード）＋この記録」を保存し、
//! 再起動のあとに同じ順で当て直して、同じ盤面を作り直す（同じデータ＋同じシード＋同じ操作 → 同じ結果）。
//! CPU が選んだ操作も、Game を通るので同じように記録される（当て直すときは AI を動かさない）。

use crate::json::{obj, parse_json, JsonValue};
use crate::model::PlayTarget;

/// Game の状態を変える、外から呼べる操作（メソッドと引数）
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GameAction {
    Start,
    PlayCard {
        card_id: String,
        target: Option<PlayTarget>,
    },
    Defend {
        card_id: String,
        target: Option<PlayTarget>,
    },
    PassDefense,
    Fuse {
        card_a: String,
        card_b: String,
    },
    BuyUpgrade {
        upgrade_id: String,
    },
    Discard {
        card_ids: Vec<String>,
    },
    EndTurn,
    Surrender {
        player_id: String,
    },
    Mulligan {
        player_id: String,
        card_ids: Vec<String>,
    },
}

/// 記録した1つの操作と、そのときの結果（ok）。断られて盤面も変わらなかった操作は記録しない。
/// 当て直しで結果が変わったら、データが変わったと分かる
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoggedAction {
    pub action: GameAction,
    pub ok: bool,
}

fn s(v: &str) -> JsonValue {
    JsonValue::String(v.to_string())
}

fn strs(v: &[String]) -> JsonValue {
    JsonValue::Array(v.iter().map(|x| s(x)).collect())
}

fn target_json(t: &Option<PlayTarget>) -> JsonValue {
    t.as_ref().map(|t| t.to_json()).unwrap_or(JsonValue::Null)
}

impl GameAction {
    /// `{ "m": "playCard", "cardId": …, "target": … }` の形
    pub fn to_json(&self) -> JsonValue {
        match self {
            GameAction::Start => obj(vec![("m", s("start"))]),
            GameAction::PlayCard { card_id, target } => obj(vec![
                ("m", s("playCard")),
                ("cardId", s(card_id)),
                ("target", target_json(target)),
            ]),
            GameAction::Defend { card_id, target } => obj(vec![
                ("m", s("defend")),
                ("cardId", s(card_id)),
                ("target", target_json(target)),
            ]),
            GameAction::PassDefense => obj(vec![("m", s("passDefense"))]),
            GameAction::Fuse { card_a, card_b } => {
                obj(vec![("m", s("fuse")), ("a", s(card_a)), ("b", s(card_b))])
            }
            GameAction::BuyUpgrade { upgrade_id } => {
                obj(vec![("m", s("buyUpgrade")), ("upgradeId", s(upgrade_id))])
            }
            GameAction::Discard { card_ids } => {
                obj(vec![("m", s("discard")), ("cardIds", strs(card_ids))])
            }
            GameAction::EndTurn => obj(vec![("m", s("endTurn"))]),
            GameAction::Surrender { player_id } => {
                obj(vec![("m", s("surrender")), ("playerId", s(player_id))])
            }
            GameAction::Mulligan {
                player_id,
                card_ids,
            } => obj(vec![
                ("m", s("mulligan")),
                ("playerId", s(player_id)),
                ("cardIds", strs(card_ids)),
            ]),
        }
    }

    pub fn from_json(v: &JsonValue) -> Result<Self, String> {
        let text = |k: &str| -> Result<String, String> {
            v.get(k)
                .and_then(|x| x.as_str())
                .map(|x| x.to_string())
                .ok_or_else(|| format!("操作の {k} がありません"))
        };
        let list = |k: &str| -> Result<Vec<String>, String> {
            v.get(k)
                .and_then(|x| x.as_array())
                .ok_or_else(|| format!("操作の {k} がありません"))?
                .iter()
                .map(|x| {
                    x.as_str()
                        .map(|x| x.to_string())
                        .ok_or_else(|| format!("操作の {k} が文字の配列ではありません"))
                })
                .collect()
        };
        let target = || -> Option<PlayTarget> {
            match v.get("target") {
                None | Some(JsonValue::Null) => None,
                Some(t) => PlayTarget::from_json_str(&t.to_json_string()),
            }
        };
        Ok(match text("m")?.as_str() {
            "start" => GameAction::Start,
            "playCard" => GameAction::PlayCard {
                card_id: text("cardId")?,
                target: target(),
            },
            "defend" => GameAction::Defend {
                card_id: text("cardId")?,
                target: target(),
            },
            "passDefense" => GameAction::PassDefense,
            "fuse" => GameAction::Fuse {
                card_a: text("a")?,
                card_b: text("b")?,
            },
            "buyUpgrade" => GameAction::BuyUpgrade {
                upgrade_id: text("upgradeId")?,
            },
            "discard" => GameAction::Discard {
                card_ids: list("cardIds")?,
            },
            "endTurn" => GameAction::EndTurn,
            "surrender" => GameAction::Surrender {
                player_id: text("playerId")?,
            },
            "mulligan" => GameAction::Mulligan {
                player_id: text("playerId")?,
                card_ids: list("cardIds")?,
            },
            other => return Err(format!("知らない操作です: {other}")),
        })
    }
}

impl LoggedAction {
    /// `{ "a": 操作, "ok": true }` の1行の JSON
    pub fn to_json_string(&self) -> String {
        obj(vec![
            ("a", self.action.to_json()),
            ("ok", JsonValue::Bool(self.ok)),
        ])
        .to_json_string()
    }

    pub fn from_json_str(text: &str) -> Result<Self, String> {
        let v = parse_json(text)?;
        let action = GameAction::from_json(v.get("a").ok_or("操作がありません")?)?;
        let ok = v
            .get("ok")
            .and_then(|x| x.as_bool())
            .ok_or("操作の ok がありません")?;
        Ok(Self { action, ok })
    }
}
