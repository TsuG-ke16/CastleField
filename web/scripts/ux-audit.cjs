// 画面仕様書（docs/v2-redesign/02-screen-ux-spec.md）の「4. 受け入れ基準」を自動で調べる。
//   node web/scripts/ux-audit.cjs [URL]   （URL を省略すると http://localhost:8799。Rust サーバーか vite preview を先に起動）
// 調べること（390×844・360×640・1280×800 の3サイズ × 各画面）：
//   - ページ全体の横スクロール（はみ出し）
//   - 画面に出ている文字の `undefined` / `NaN` / `[object Object]`
//   - 画面の外（左右）にはみ出した文字
//   - タップ領域が 44×44 CSS px より小さい操作部品
//   - ショップ（スマホ）は、スクロールなしで商品が4つ以上見えること
// Playwright は環境にあるものを使う（リポジトリには入れない）。見つかった件数を出し、1件でもあれば終了コード1
const { chromium } = require('playwright');

const BASE = (process.argv[2] || 'http://localhost:8799').replace(/\/+$/, '');
const SIZES = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'small', width: 360, height: 640 },
  { name: 'pc', width: 1280, height: 800 },
];
const MIN_TAP = 44;

async function nav(page, label) {
  await page.getByRole('navigation', { name: 'メインナビゲーション' }).getByRole('button', { name: new RegExp(`^${label}`) }).click();
  await page.waitForTimeout(700);
}

async function menuSub(page, label) {
  await nav(page, 'メニュー');
  // 前に開いたメニューの中の画面にいたら、メニューへ戻る
  const back = page.getByRole('button', { name: '← メニュー' });
  if (await back.count()) await back.first().click();
  await page.getByRole('button', { name: new RegExp(label) }).first().click();
  await page.waitForTimeout(700);
}

/** ホームでモードを切り替えてから、タブへ */
async function modeThen(p, mode, tab) {
  await nav(p, 'バトル');
  await p.getByRole('button', { name: mode, exact: true }).first().click();
  await p.waitForTimeout(1200);
  await nav(p, tab);
}

/** モーダル・シートを、外側（左上のすみ）を押して閉じる */
async function closeByBackdrop(p) {
  const btn = p.getByRole('button', { name: /閉じる/ });
  const n = await btn.count();
  for (let i = n - 1; i >= 0; i--) {
    if (await btn.nth(i).isVisible()) {
      await btn.nth(i).click();
      await p.waitForTimeout(500);
      return;
    }
  }
  const vp = p.viewportSize();
  await p.mouse.click(2, Math.round(vp.height / 2));
  await p.waitForTimeout(500);
}

/** 画面ごとの開き方（close があれば、調べたあとに閉じる） */
const VIEWS = [
  { name: 'home', open: (p) => nav(p, 'バトル') },
  { name: 'deck', open: (p) => nav(p, 'デッキ'), scrollAll: true },
  {
    name: 'catalog',
    open: async (p) => {
      await nav(p, 'デッキ');
      await p.getByRole('button', { name: /カード図鑑/ }).first().click();
      await p.waitForTimeout(800);
    },
    scrollAll: true,
  },
  { name: 'deck(4陣営)', open: (p) => modeThen(p, '4陣営モード', 'デッキ'), scrollAll: true },
  { name: 'deck(クラシック)', open: (p) => modeThen(p, 'クラシック', 'デッキ'), scrollAll: true },
  { name: 'deck(通常に戻す)', open: (p) => modeThen(p, '通常モード', 'デッキ') },
  { name: 'gacha', open: (p) => nav(p, 'ガチャ') },
  { name: 'shop', open: (p) => nav(p, 'ショップ') },
  { name: 'menu', open: (p) => nav(p, 'メニュー') },
  { name: 'menu/skins', open: (p) => menuSub(p, 'スキン装備') },
  { name: 'menu/missions', open: (p) => menuSub(p, 'ランキング・実績ミッション') },
  { name: 'menu/history', open: (p) => menuSub(p, '戦績・対戦履歴') },
  { name: 'menu/guide', open: (p) => menuSub(p, '遊び方ガイド') },
  { name: 'menu/friends', open: (p) => menuSub(p, 'フレンドコードで申請') },
  {
    name: 'home/deck-sheet',
    open: async (p) => {
      await nav(p, 'バトル');
      await p.getByRole('button', { name: /使用デッキ/ }).first().click();
      await p.waitForTimeout(600);
    },
    close: closeByBackdrop,
  },
  {
    name: 'home/match-sheet',
    open: async (p) => {
      await nav(p, 'バトル');
      await p.getByRole('button', { name: /対戦形式/ }).first().click();
      await p.waitForTimeout(600);
    },
    close: closeByBackdrop,
  },
  {
    name: 'profile',
    open: async (p) => {
      await p.getByRole('button', { name: 'プレイヤープロフィール' }).click();
      await p.waitForTimeout(500);
    },
    close: closeByBackdrop,
  },
  {
    name: 'notice',
    open: async (p) => {
      await p.getByRole('button', { name: 'お知らせ' }).click();
      await p.waitForTimeout(500);
    },
    close: closeByBackdrop,
  },
  {
    name: 'battle',
    open: async (p) => {
      await nav(p, 'バトル');
      await p.getByRole('button', { name: /出陣/ }).first().click();
      await p.waitForTimeout(5000);
      // マリガンがあれば、そのまま始める
      const keep = p.getByRole('button', { name: /そのまま開始/ });
      if (await keep.count()) {
        await keep.first().click();
        await p.waitForTimeout(1500);
      }
    },
  },
  {
    name: 'battle/menu',
    open: async (p) => {
      await p.getByRole('button', { name: '対戦メニュー' }).click();
      await p.waitForTimeout(500);
    },
  },
  {
    name: 'battle/result',
    open: async (p) => {
      await p.getByRole('button', { name: '降参する' }).click();
      await p.waitForTimeout(2500);
    },
    close: async (p) => {
      const home = p.getByRole('button', { name: /ホームへ/ });
      if (await home.count()) await home.first().click();
      await p.waitForTimeout(1500);
    },
  },
  {
    name: 'skilltree',
    open: async (p) => {
      await menuSub(p, 'スキル作戦図');
      await p.waitForTimeout(1200);
    },
  },
];

function inspect(minTap) {
  const out = { overflowX: 0, badText: [], offscreenText: [], clippedBoxes: [], smallTargets: [], brokenImages: [] };
  const vw = window.innerWidth;
  out.overflowX = Math.max(0, document.documentElement.scrollWidth - vw);
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
  };
  const label = (el) => (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 40);
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n.textContent || '';
    if (!t.trim() || !n.parentElement || !visible(n.parentElement)) continue;
    if (/undefined|NaN|\[object Object\]/.test(t)) out.badText.push(t.trim().slice(0, 60));
    const range = document.createRange();
    range.selectNodeContents(n);
    const r = range.getBoundingClientRect();
    if (r.width > 0 && (r.right > vw + 1 || r.left < -1)) {
      // 横スクロールする入れ物・切り取る入れ物（省略記号「…」など）が画面の中にあれば、はみ出しとみなさない
      let el = n.parentElement;
      let scroller = false;
      while (el && el !== document.body) {
        const ox = getComputedStyle(el).overflowX;
        if (ox === 'auto' || ox === 'scroll') {
          scroller = true;
          break;
        }
        if (ox === 'hidden' || ox === 'clip') {
          const er = el.getBoundingClientRect();
          if (er.left >= -1 && er.right <= vw + 1) {
            scroller = true;
            break;
          }
        }
        el = el.parentElement;
      }
      if (!scroller) out.offscreenText.push(t.trim().slice(0, 40));
    }
  }
  // 読み込めなかった絵（カードの絵が空白になる不具合を見つける）
  for (const img of document.querySelectorAll('img')) {
    if (!visible(img)) continue;
    if (img.complete && img.naturalWidth === 0) out.brokenImages.push((img.getAttribute('src') || '').slice(0, 80));
  }
  // グリッドが横にあふれていないか（縦スクロールのグリッドの中で右の列が切れる不具合を見つける）
  for (const el of document.querySelectorAll('body *')) {
    const st = getComputedStyle(el);
    if (st.display !== 'grid' || !visible(el)) continue;
    if (el.scrollWidth > el.clientWidth + 1) out.clippedBoxes.push(`グリッドが横にあふれる ${el.className || el.tagName}(+${el.scrollWidth - el.clientWidth}px)`);
  }
  // 枠のある箱（カード・ボタンなど）が画面の左右の端で切れていないか（横スクロールの入れ物の中は除く）
  for (const el of document.querySelectorAll('body *')) {
    const st = getComputedStyle(el);
    if (st.position === 'fixed' || !(parseFloat(st.borderRightWidth) > 0 || parseFloat(st.borderLeftWidth) > 0)) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || r.width >= vw || r.bottom < 0 || r.top > window.innerHeight) continue;
    if (r.right <= vw + 1 && r.left >= -1) continue;
    if (!visible(el)) continue;
    let p = el.parentElement;
    let inScroller = false;
    while (p && p !== document.body) {
      const ox = getComputedStyle(p).overflowX;
      if (ox === 'auto' || ox === 'scroll') {
        inScroller = true;
        break;
      }
      p = p.parentElement;
    }
    if (!inScroller) out.clippedBoxes.push(`${label(el)}(${Math.round(r.left)}〜${Math.round(r.right)})`);
  }
  // 操作部品が、切り取る入れ物（overflow: hidden / clip）や画面の上下の端で切れていないか
  for (const el of document.querySelectorAll('button, a[href], input:not([type=hidden]), select, [role=button]')) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    let p = el.parentElement;
    while (p && p !== document.body) {
      const st = getComputedStyle(p);
      const clips = ['hidden', 'clip'].includes(st.overflowY) || ['hidden', 'clip'].includes(st.overflowX);
      const scrolls = ['auto', 'scroll'].includes(st.overflowY) || ['auto', 'scroll'].includes(st.overflowX);
      if (scrolls) break; // スクロールすれば見える
      if (clips) {
        const pr = p.getBoundingClientRect();
        if (r.bottom > pr.bottom + 1 || r.top < pr.top - 1 || r.right > pr.right + 1 || r.left < pr.left - 1) {
          out.clippedBoxes.push(`入れ物で切れた部品 ${label(el)}`);
        }
        break;
      }
      p = p.parentElement;
    }
  }
  for (const el of document.querySelectorAll('button, a[href], input:not([type=hidden]), select, [role=button], [role=tab]')) {
    if (!visible(el) || el.disabled) continue;
    const r = el.getBoundingClientRect();
    // 画面の外（スクロールの先）にあるものも数える。大きさだけを見る
    if (r.width < minTap || r.height < minTap) {
      // 見えない当たり判定（::after など）で広げているものは、画面に見えていれば実際に押せる範囲を測る
      if (r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= vw) {
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        // ほかの画面の下に隠れているもの（押せない）は数えない
        const top = document.elementFromPoint(cx, cy);
        if (top && top !== el && !el.contains(top) && !top.contains(el)) continue;
        const h = minTap / 2 - 1;
        const pts = [[cx, cy - h], [cx, cy + h], [cx - h, cy], [cx + h, cy]];
        if (pts.every(([x, y]) => { const hit = document.elementFromPoint(x, y); return hit && (hit === el || el.contains(hit)); })) continue;
      }
      // range（スライダー）・checkbox は、まわりのラベルで押せる大きさがあればよい
      const lab = el.closest('label');
      if (lab) {
        const lr = lab.getBoundingClientRect();
        if (lr.width >= minTap && lr.height >= minTap) continue;
      }
      out.smallTargets.push(`${label(el)}(${Math.round(r.width)}x${Math.round(r.height)})`);
    }
  }
  return out;
}

(async () => {
  const browser = await chromium.launch();
  let problems = 0;
  const report = [];
  for (const size of SIZES) {
    const ctx = await browser.newContext({ viewport: { width: size.width, height: size.height } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${BASE}/`);
    await page.waitForTimeout(2500);
    for (const view of VIEWS) {
      try {
        await view.open(page);
      } catch (e) {
        report.push(`[${size.name}] ${view.name}: 開けませんでした (${String(e.message).split('\n')[0]})`);
        problems++;
        continue;
      }
      let r = await page.evaluate(inspect, MIN_TAP);
      // 一覧を下まで少しずつ送り、途中で出てくるカードも調べる（遅れて読む絵・表示も含めて）
      if (view.scrollAll) {
        for (let step = 0; step < 40; step++) {
          const more = await page.evaluate(() => {
            let moved = false;
            for (const el of document.querySelectorAll('*')) {
              const st = getComputedStyle(el);
              if (!['auto', 'scroll'].includes(st.overflowY) || el.scrollHeight <= el.clientHeight + 4) continue;
              if (el.scrollTop + el.clientHeight < el.scrollHeight - 2) {
                el.scrollTop += el.clientHeight * 0.8;
                moved = true;
              }
            }
            return moved;
          });
          await page.waitForTimeout(250);
          const r2 = await page.evaluate(inspect, MIN_TAP);
          for (const k of ['badText', 'offscreenText', 'clippedBoxes', 'smallTargets', 'brokenImages']) r[k] = r[k].concat(r2[k]);
          if (!more) break;
        }
      }
      const lines = [];
      if (r.overflowX > 1) lines.push(`横スクロール ${r.overflowX}px`);
      if (r.badText.length) lines.push(`おかしな文字: ${[...new Set(r.badText)].join(' / ')}`);
      if (r.brokenImages.length) lines.push(`読み込めない絵 ${r.brokenImages.length}件: ${[...new Set(r.brokenImages)].slice(0, 6).join(' / ')}`);
      if (r.clippedBoxes.length) lines.push(`画面の端で切れた箱 ${r.clippedBoxes.length}件: ${[...new Set(r.clippedBoxes)].slice(0, 6).join(' / ')}`);
      if (r.offscreenText.length) lines.push(`画面外の文字: ${[...new Set(r.offscreenText)].slice(0, 6).join(' / ')}`);
      if (r.smallTargets.length) lines.push(`44px未満のタップ領域 ${new Set(r.smallTargets).size}件: ${[...new Set(r.smallTargets)].slice(0, 8).join(' / ')}`);
      if (view.name === 'shop' && size.name !== 'pc') {
        const shown = await page.evaluate(() => {
          const btns = [...document.querySelectorAll('button')].filter((b) => /^(買う|交換|所持済み|装備|ガチャ|ランク報酬)/.test((b.textContent || '').trim()));
          return btns.filter((b) => {
            const rc = b.closest('div')?.getBoundingClientRect() || b.getBoundingClientRect();
            return rc.top >= 0 && rc.top < window.innerHeight;
          }).length;
        });
        if (shown < 4) lines.push(`スクロールなしで見える商品 ${shown}件（4件以上が目安）`);
      }
      if (view.name === 'battle/result') {
        const hidden = await page.evaluate(() =>
          [...document.querySelectorAll('button')]
            .filter((b) => /^(もう1回|次の相手を探す|ホームへ)/.test((b.textContent || '').trim()))
            .filter((b) => {
              const r = b.getBoundingClientRect();
              let p = b.parentElement;
              while (p && p !== document.body) {
                if (['auto', 'scroll', 'hidden', 'clip'].includes(getComputedStyle(p).overflowY)) {
                  const pr = p.getBoundingClientRect();
                  return r.bottom > Math.min(pr.bottom, window.innerHeight) + 1;
                }
                p = p.parentElement;
              }
              return r.bottom > window.innerHeight + 1;
            })
            .map((b) => (b.textContent || '').trim())
        );
        if (hidden.length) lines.push(`スクロールしないと見えないボタン: ${hidden.join(' / ')}`);
      }
      if (lines.length) {
        problems += lines.length;
        report.push(`[${size.name}] ${view.name}:\n  - ${lines.join('\n  - ')}`);
      }
      if (process.env.UX_AUDIT_SHOTS) await page.screenshot({ path: `${process.env.UX_AUDIT_SHOTS}/${size.name}-${view.name.replace('/', '-')}.png` });
      if (view.close) await view.close(page).catch(() => {});
      // スキルツリーは別画面なので、戻る
      if (view.name === 'skilltree') {
        const back = page.getByRole('button', { name: /戻る|閉じる|←/ }).first();
        if (await back.count()) await back.click().catch(() => {});
        await page.waitForTimeout(500);
      }
    }
    if (errors.length) {
      problems += errors.length;
      report.push(`[${size.name}] ページのエラー: ${errors.join(' / ')}`);
    }
    await ctx.close();
  }
  await browser.close();
  console.log(report.length ? report.join('\n') : '問題なし');
  console.log(`problems=${problems}`);
  process.exit(problems ? 1 : 0);
})();
