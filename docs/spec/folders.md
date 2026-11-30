# フォルダ構成

> 3D（three.js・Blender のモデル）を使うファイルは、やめることにした（CLAUDE.md の「決めたこと」）。消すまでは載せておく。

## フォルダ構成

```
index.html
sw.js              … サービスワーカー（オフライン。PWA。UI担当）
manifest.webmanifest … ホーム画面に追加するときの情報（UI担当）
README.md          … このリポジトリの入口（遊び方・起動・フォルダ）
.gitignore
css/               … 画面のスタイル。style.css が土台、theme.css・step5.css などが上に重なる
js/
  main.js          … 起動。Game と UI をつなぐ（UI担当）
  game/            … ゲームロジック（DOMを使わない）
    Game.js
    Player.js
    Castle.js
    Card.js
    Soldier.js
    Road.js        … 道（となりの席どうし・広場の通り道）
    Monster.js     … 魔物と、強化のデータのチェック
    Weather.js     … 天候のデータのチェック
    Stage.js       … ステージ（マップ）のデータのチェックと選び方
    SkillTree.js   … スキルツリー（クラシック。200ノードのグラフ）のデータのチェック・取得/解除の判定・保存・初期値系の効果の合計
    Setup.js       … 城の種類・デッキのデータのチェックと、山札1組（Pile）
    visibility.js  … オンラインで、イベントをプレイヤーごとに隠す決まり
    strategies.js  … 戦い方（random / aggro / smart / defensive / rush / guard / pass）。シミュレーションと CPU が使う
  ui/              … 画面表示と入力
    Renderer.js    … 盤面（道・広場・城・兵士・魔物）
    HandView.js    … 手札
    Animations.js  … 演出
    RoomView.js・LocalSetup.js … 部屋・ひとりで遊ぶの設定
    Tutorial.js・HelpView.js・CardGuide.js … 案内・遊び方・図鑑
    Settings.js・Sound.js・Music.js … 設定・効果音・BGM
    MatchStats.js  … 結果のまとめと戦績
    ChatView.js    … チャットとスタンプ（💬ボタン・吹き出し）
    DeckEditor.js・DeckStore.js … デッキ編成の画面と、マイデッキの保存（この端末の localStorage）
    CardZoom.js    … デッキ編成・図鑑でカードを長押しすると拡大（傾き・偏光・360度回転）
    CardGL.js      … 拡大表示のカードを、Blender 製の板（assets/models/card-slab.glb）と three.js で描く。凹凸は枠の高さの地図から作った本物のメッシュ（光・影・金属の映り込みは three.js）。宝石は内側から光り、金属・宝石の上に向きと時間で瞬く星形の粒（キラキラ）を散らす。ランク報酬の裏（`assets/skins/back-rank-*-relief.png`）も同じくメッシュ。偏光は CardRelief.js と同じ色。読めないときは Card3D.js（CSS の 3D）のまま。`?card3d=css` か `?fx=lite` で CSS に固定
    stories.js     … 図鑑で読むカードのストーリー（画面だけで使う文。カードを増やしたら1つ足す。ui-tests/stories.js が確かめる）
    card-shapes.js … カードの枠・ランクの裏の凹凸を、色ではなく形の部品（外形・はみ出す飾り・帯・メダル・宝石のカット・紋章の輪と葉）で組み立てる。位置は絵を測って書いた。build-card-relief.js が使う（宝石を足した・動かしたときはここを直す）
    art.js・config.js … 画像の割り当てと、UIの数値（CPUの強さの割り当ても）
    precache.js    … オフライン用の一覧（自動生成。node js/ui/build-precache.js）
data/
  cards.json       … カードの定義
  rules.json       … ルールの数値
  monsters.json    … 魔物の定義（STEP 3）
  castles.json     … 城の種類（STEP 5）
  decks.json       … デッキ対戦のデッキ（STEP 5）
  rarities.json    … レアリティと排出率（コモン〜レジェンド）
  upgrades.json    … コインで買う強化（STEP 3）
  weather.json     … 天候（晴れ・雨・大雨・霧・嵐・砂嵐・コインの雨）
  stages.json      … ステージ（草原・溶岩・氷・古代遺跡・闇の森・砂漠）
  stamps.json      … チャットのスタンプの一覧
  factions/        … 4陣営モード（factions.json・cards/<陣営>.json・rules.json・elements.json・reactions.json。「4陣営モード」）
tools/             … データを作るスクリプト（build-skilltree.mjs：クラシックのスキルツリーを仕様書から作る）
ui-tests/          … 画面のスモークテスト（node ui-tests/smoke.js。Playwright は環境にあるものを使う。UI担当）
docs/              … 設計メモ。archive/ は終わった依頼（Codex 向けのプロンプトなど）
tests/             … 自動テスト（node --test）。Node.js だけで動く
  helpers.js       … data/ と fixtures/ の読み込み、シード付き乱数、イベントの記録
  fixtures/        … テスト用の固定データ（data/ を調整してもロジックのテストが落ちないように）
  *.test.js        … テスト本体
  sim/             … バランス確認のシミュレーション
    sim.js         … 1試合・何試合も回して数字を集める
    strategies.js  … js/game/strategies.js をそのまま出すだけ（戦い方の本体はそちら）
    run.js         … 表を出すコマンド（2人）
    multi.js       … 2人・4人・8人で、道の形（広場・輪）と勝利条件を比べる
    castles.js     … 城の種類・デッキの勝率
    teams.js       … チーム戦の分け方ごとの勝率と長さ
    factions.js    … 4陣営モードの陣営どうしの勝率と長さ
    skills.js      … クラシックのスキルツリーのビルドどうしの勝率と長さ
server/            … オンライン対戦のサーバー（Node.js だけ。ロジック担当）
  server.js        … HTTP（合言葉で入る・操作を受ける・SSE で送る）。node server/server.js で起動
  rooms.js         … 部屋と席。Game を動かし、プレイヤーごとに隠して送る
                     画面のファイルのほか、/sw.js と /manifest.webmanifest（PWA）も配る
assets/            … 画像素材（UI担当）
  STYLE.md         … 絵柄の決まりと、画像生成AIに使う共通の指示文
  CREDITS.md       … 素材ごとの出どころとライセンス
  bg/              … 背景
  castles/         … 城
  units/           … 兵士（盤面に置くもの）
  cards/           … カードの絵と枠
  fx/              … 演出（爆発・雷・回復・土けむりなど）
  ui/              … ボタン・看板・帯などの画面部品
  models/          … 3Dのモデル（.glb）と、それを作る Blender のスクリプト（make-card.py。python3 assets/models/make-card.py。bpy が要る）
```

