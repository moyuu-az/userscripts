// ==UserScript==
// @name         MoneyForward ME Tweaks
// @namespace    https://github.com/moyuu-az/userscripts
// @version      3.0.3
// @description  Money Forward ME を上部フローティング・ナビバー、入出金 1 行ヘッダー＋右ペイン並列カレンダー、ホーム総資産ヒーロー＋Bento Grid、円形リビール遷移・コマンドパレットを備えた次世代ワークスペースへ再構築する
// @match        https://moneyforward.com/*
// @grant        none
// @run-at       document-start
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const ROW_SELECTOR = '#cf-detail-table tbody tr';
  const THEME_KEY = 'mfx-theme';
  const CAL_KEY = 'mfx-calendar-open';
  const THEME_ORDER = ['light', 'dark', 'auto'];

  // 入出金ページのフィルタ状態（画面を開いている間保持する）
  const cfState = {
    kind: 'all', // 'all' | 'uncategorized' | 'expense' | 'income'
    hideTransfer: false,
    category: '',
    institution: '',
  };

  // NFKC で全角英数を半角に寄せ、カンマを外して「1000」で「1,000」にも当たるようにする
  function normalize(text) {
    return String(text ?? '').normalize('NFKC').toLowerCase().replace(/,/g, '').replace(/\s+/g, ' ');
  }

  // 空白区切りの語をすべて含む行だけを残す（AND 検索）
  function matchesQuery(rowText, query) {
    const terms = normalize(query).split(' ').filter(Boolean);
    const haystack = normalize(rowText);
    return terms.every((term) => haystack.includes(term));
  }

  // 自分で足した要素（.mfx-own）の中の変化にも反応すると、件数表示などを書き換えるたびに refresh が回り続ける
  function isOwnMutation(record) {
    return record.target.closest?.('.mfx-own') != null;
  }

  function isTypingTarget(el) {
    if (!el) return false;
    return el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);
  }

  function resolveTheme(pref, prefersDark) {
    if (pref === 'light' || pref === 'dark') return pref;
    return prefersDark ? 'dark' : 'light';
  }

  function nextThemePref(pref) {
    return { auto: 'light', light: 'dark', dark: 'auto' }[pref] ?? 'auto';
  }

  // 円形リビール切替で画面の四隅まで確実に覆う半径を求める
  function revealRadius(x, y, width, height) {
    const dx = Math.max(x, width - x);
    const dy = Math.max(y, height - y);
    return Math.ceil(Math.hypot(dx, dy));
  }

  // --- ダークモード用の色の判定 ---
  // MF の CSS は色を直書きした規則が多く、セレクタを個別に上書きしても塗り残しが出る。
  // そこで要素の実際の色を読み、明るい背景・暗い文字・明るい枠線だけを暗い配色の値に置き換える

  function parseRgb(value) {
    const m = /^rgba?\(([^)]+)\)$/.exec(value ?? '');
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (p.length < 3 || p.some(Number.isNaN)) return null;
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  }

  function luminance({ r, g, b }) {
    const f = (v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  }

  function saturation({ r, g, b }) {
    const max = Math.max(r, g, b);
    return max === 0 ? 0 : (max - Math.min(r, g, b)) / max;
  }

  // 戻り値: null（そのまま）/ { cls } / { cls, value }（value は CSS 変数に入れる色）
  function classifyBg(c) {
    // 0.55 は #c3c3c3 あたり。カレンダーの前月・翌月のマス（#ddd、0.72）まで拾える値にしている
    if (!c || c.a === 0 || luminance(c) <= 0.55) return null;
    // 彩度の高い色（予算の進捗バーなど）は明るくても意味のある色なので残し、淡いパステル調の背景だけを薄める。
    // 0.45 は支出合計の行（#ffcea3、0.36）を薄め、予算の進捗バー（#9edc6f、0.49）を残す境目。
    // 0.35 だと支出合計の行が明るいまま残り、明るくした文字と重なって読めなかった
    if (saturation(c) >= 0.45) return null;
    if (saturation(c) >= 0.08) return { cls: 'mfx-dk-bgt', value: `rgba(${c.r}, ${c.g}, ${c.b}, 0.16)` };
    return { cls: luminance(c) > 0.95 ? 'mfx-dk-bg1' : 'mfx-dk-bg2' };
  }

  function classifyFg(c) {
    if (!c || c.a === 0) return null;
    const lum = luminance(c);
    if (saturation(c) >= 0.2) {
      if (lum >= 0.25) return null;
      const lift = (v) => Math.round(v + (255 - v) * 0.45);
      return { cls: 'mfx-dk-fgt', value: `rgb(${lift(c.r)}, ${lift(c.g)}, ${lift(c.b)})` };
    }
    if (lum < 0.06) return { cls: 'mfx-dk-fg1' };
    if (lum < 0.4) return { cls: 'mfx-dk-fg2' };
    return null;
  }

  function isLightBorder(c) {
    // ダークモードで使う半透明白（rgba(255,255,255,.08/.15) 等）は暗背景上で暗い枠線なので除外する
    return !!c && c.a >= 0.35 && luminance(c) > 0.5;
  }

  // 幅のある辺の色だけを見る。幅 0 の辺の色は文字色（currentColor）なので、明るい文字の要素では
  // 見出しの左のアクセント線のような色付きの線まで灰色に塗り替えてしまう
  function hasLightBorder(cs) {
    return ['Top', 'Right', 'Bottom', 'Left'].some(
      (side) => parseFloat(cs[`border${side}Width`]) > 0 && isLightBorder(parseRgb(cs[`border${side}Color`])),
    );
  }

  // --- 金額・期間・集計・カテゴリ色・フィルタの純粋関数 ---

  // 月次収支の「1,234円」とカレンダーの「-1,234」の両方を読む
  function parseAmount(text) {
    const m = /^([-−]?)(\d[\d,]*)円?$/.exec(String(text ?? '').trim());
    return m ? (m[1] ? -1 : 1) * Number(m[2].replace(/,/g, '')) : null;
  }

  // 明細テーブルの金額セル用。「-1,234円」「+5,000」「10,000 (振替)」「50,000（振替）」のように記号や注記が付く文字列から数値を取り出す
  function parseRowAmount(text) {
    const m = /^([+−-]?)(\d[\d,]*)(?:円|\s|\(|（|$)/.exec(String(text ?? '').trim());
    if (!m) return null;
    const sign = m[1] === '-' || m[1] === '−' ? -1 : 1;
    return sign * Number(m[2].replace(/,/g, '')) || 0;
  }

  function formatAmount(n) {
    const r = Math.round(n);
    return `${r < 0 ? '-' : ''}${Math.abs(r).toLocaleString('ja-JP')}円`;
  }

  // 入出金の期間見出しを 1 行ヘッダーの月ピッカー向けにすっきり整形する
  function formatPeriodLabel(text) {
    const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!raw) return '';
    // 例: "2026/12/01 - 2026/12/31" / "2026/12/01 〜 2026/12/31" / "2026/12/01 ～ 2026/12/31"
    const range = /^(\d{4})\/(\d{1,2})\/(\d{1,2})\s*[-−–—〜～~]\s*(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(raw);
    if (range) {
      const [, y1, m1, d1, y2, m2, d2] = range;
      const lastDay = new Date(Number(y1), Number(m1), 0).getDate();
      if (y1 === y2 && Number(m1) === Number(m2) && Number(d1) === 1 && Number(d2) === lastDay) {
        return `${y1}年${Number(m1)}月`;
      }
      if (y1 === y2) return `${y1}/${Number(m1)}/${Number(d1)} – ${Number(m2)}/${Number(d2)}`;
      return `${y1}/${Number(m1)}/${Number(d1)} – ${y2}/${Number(m2)}/${Number(d2)}`;
    }
    return raw;
  }

  // 貯蓄率（収支 ÷ 収入 × 100）。収入が 0 以下の月は算出不能なので null
  function savingsRate(income, balance) {
    if (!Number.isFinite(income) || !Number.isFinite(balance) || income <= 0) return null;
    return Math.round((balance / income) * 1000) / 10 || 0;
  }

  // 今月の収入・支出からキャッシュフローバーの比率（%）を計算する
  function cashflowBreakdown(income, expense) {
    if (!Number.isFinite(income) || !Number.isFinite(expense) || income <= 0) return null;
    const spend = Math.abs(expense);
    if (spend <= income) {
      const spendPct = Math.round((spend / income) * 1000) / 10;
      const savePct = Math.round((100 - spendPct) * 10) / 10;
      return { spendPct, savePct, overPct: 0, status: 'surplus' };
    }
    const basePct = Math.round((income / spend) * 1000) / 10;
    const overPct = Math.round((100 - basePct) * 10) / 10;
    return { spendPct: basePct, savePct: 0, overPct, status: 'deficit' };
  }

  // 大項目名から視覚識別用のカラートーンを返す（流し読みでカテゴリを把握しやすくする）
  const CATEGORY_TONES = [
    ['未分類', 'warn'],
    ['収入', 'income'],
    ['振替', 'slate'],
    ['現金・カード', 'slate'],
    ['食費', 'coral'],
    ['日用品', 'teal'],
    ['交際費', 'pink'],
    ['趣味・娯楽', 'violet'],
    ['衣服・美容', 'violet'],
    ['教養・教育', 'violet'],
    ['交通費', 'sky'],
    ['自動車', 'sky'],
    ['水道・光熱費', 'indigo'],
    ['通信費', 'indigo'],
    ['住宅', 'indigo'],
    ['健康・医療', 'emerald'],
    ['保険', 'emerald'],
    ['税・社会保障', 'emerald'],
  ];

  function categoryTone(name) {
    const label = String(name ?? '').trim();
    if (!label) return 'neutral';
    for (const [key, tone] of CATEGORY_TONES) {
      if (label === key || label.includes(key)) return tone;
    }
    return 'neutral';
  }

  // 選択肢は件数の多い順。よく使う口座・カテゴリほど上に来る
  function institutionOptions(names) {
    const counts = new Map();
    for (const name of names) if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ja'));
  }

  // 明細 1 行が複合フィルタ条件に合うか判定する
  function matchesRowFilters(row, filters = {}) {
    const { query = '', institution = '', category = '', kind = 'all', hideTransfer = false } = filters;
    if (hideTransfer && row.isTransfer) return false;
    if (kind === 'uncategorized' && !row.isUncategorized) return false;
    if (kind === 'expense' && !(row.amount !== null && row.amount < 0)) return false;
    if (kind === 'income' && !(row.amount !== null && row.amount > 0)) return false;
    if (institution && row.institution !== institution) return false;
    if (category && row.category !== category) return false;
    return matchesQuery(row.text ?? '', query);
  }

  // 表示中の明細行の金額を集計する。振替や計算対象外（mf-grayout）は件数に含めつつ合計額から除く
  function summarizeFilteredRows(rows) {
    let income = 0;
    let expense = 0;
    let excludedCount = 0;
    for (const row of rows) {
      if (row.isExcluded || row.isTransfer || row.amount === null) {
        if (row.isExcluded || row.isTransfer) excludedCount++;
        continue;
      }
      if (row.amount > 0) income += row.amount;
      else if (row.amount < 0) expense += Math.abs(row.amount);
    }
    return { count: rows.length, income, expense, net: income - expense, excludedCount };
  }

  // コマンドパレットの検索・ランキング（タイトル前方一致 → タイトル部分一致 → グループ/キーワード一致）
  function filterCommands(commands, query) {
    const q = normalize(query).trim();
    if (!q) return commands.slice();
    const terms = q.split(' ').filter(Boolean);
    const scored = [];
    for (const cmd of commands) {
      const titleNorm = normalize(cmd.title);
      const fullNorm = normalize(`${cmd.title} ${cmd.group ?? ''} ${cmd.keywords ?? ''}`);
      if (!terms.every((t) => fullNorm.includes(t))) continue;
      let score = 1;
      if (titleNorm.startsWith(q)) score = 3;
      else if (terms.every((t) => titleNorm.includes(t))) score = 2;
      scored.push({ cmd, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.map((s) => s.cmd);
  }

  // --- ページの処理 ---

  // カテゴリのセルは全カテゴリの選択肢（.dropdown-menu）を中に持つので、それを除いた表示中の文字だけを読む。
  // 460 行の月で cloneNode 版は 1 回 120ms かかったため、複製せずにテキストノードをたどる
  function cellText(td) {
    if (!td) return '';
    let text = '';
    const walker = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.parentElement.closest('.dropdown-menu, form, select, script')) text += node.data;
    }
    return text.trim();
  }

  function rowText(tr) {
    return [...tr.cells].map(cellText).join(' ');
  }

  function updateSelectOptions(select, options, emptyLabel) {
    const key = options.map((o) => `${o.name}\t${o.count}`).join('\n');
    if (select.dataset.mfxKey === key) return select.value;
    select.dataset.mfxKey = key;
    const prev = select.value;
    select.replaceChildren(
      new Option(emptyLabel, ''),
      ...options.map((o) => new Option(`${o.name}（${o.count}件）`, o.name)),
    );
    // 選んでいた項目が新しい月にないときは「全て」に戻す。見えない値で絞り込んだままにしない
    select.value = options.some((o) => o.name === prev) ? prev : '';
    return select.value;
  }

  // カード上のマウス追従スポットライト（タッチ操作は除外し、rAF で 1 フレーム 1 回に間引く）
  function attachSpotlight(container, selector) {
    if (!container || container.dataset.mfxSpotBound) return;
    container.dataset.mfxSpotBound = '1';
    let pending = null;
    let rafId = 0;
    container.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch' || reducedMotion()) return;
      const card = e.target.closest?.(selector);
      if (!card || !container.contains(card)) return;
      pending = { card, x: e.clientX, y: e.clientY };
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (!pending) return;
        const { card: target, x, y } = pending;
        pending = null;
        const r = target.getBoundingClientRect();
        target.style.setProperty('--mfx-mx', `${Math.round(x - r.left)}px`);
        target.style.setProperty('--mfx-my', `${Math.round(y - r.top)}px`);
      });
    }, { passive: true });
  }

  // チップ群のスライドインジケーター（rAF で DOM 書き込みと分離し、初回配置後にだけアニメーションを有効化する）
  let gliderRaf = 0;
  function scheduleChipGlider(chips) {
    if (!chips || gliderRaf) return;
    gliderRaf = requestAnimationFrame(() => {
      gliderRaf = 0;
      const glider = chips.querySelector('.mfx-chip-glider');
      const active = chips.querySelector('.mfx-chip.is-active');
      if (!glider || !active) return;
      glider.style.width = `${active.offsetWidth}px`;
      glider.style.transform = `translateX(${active.offsetLeft}px)`;
      glider.style.opacity = '1';
      if (!chips.classList.contains('is-ready')) {
        requestAnimationFrame(() => chips.classList.add('is-ready'));
      }
    });
  }

  // 入出金ページの統合フィルタ＆アクションバーを構築する
  function ensureFilterToolbar() {
    const table = document.querySelector('#cf-detail-table');
    if (!table) return null;
    let toolbar = document.querySelector('#mfx-toolbar');
    if (toolbar) return toolbar;

    toolbar = document.createElement('div');
    toolbar.id = 'mfx-toolbar';
    toolbar.className = 'mfx-toolbar mfx-own';

    // 上段: 検索入力 + 大項目 + 口座 + リセット
    const topRow = document.createElement('div');
    topRow.className = 'mfx-toolbar-top';

    const searchWrap = document.createElement('div');
    searchWrap.className = 'mfx-search-wrap';
    searchWrap.innerHTML = `<span class="mfx-search-icon" aria-hidden="true">${icon(ICONS.search)}</span>`;

    const input = document.createElement('input');
    input.id = 'mfx-filter';
    input.type = 'search';
    input.placeholder = '内容・カテゴリ・金額・メモで絞り込み（空白で AND）';
    input.setAttribute('aria-label', '入出金を絞り込む');
    input.addEventListener('input', applyFilterOnly);

    const kbdHint = document.createElement('kbd');
    kbdHint.className = 'mfx-kbd mfx-search-kbd';
    kbdHint.textContent = '/';
    kbdHint.setAttribute('aria-hidden', 'true');

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.id = 'mfx-filter-clear';
    clearBtn.className = 'mfx-icon-btn mfx-search-clear';
    clearBtn.setAttribute('aria-label', '検索語を消去');
    clearBtn.innerHTML = icon(ICONS.close);
    clearBtn.addEventListener('click', () => {
      input.value = '';
      input.focus();
      applyFilterOnly();
    });

    searchWrap.append(input, clearBtn, kbdHint);

    const catSelect = document.createElement('select');
    catSelect.id = 'mfx-cat';
    catSelect.className = 'mfx-select';
    catSelect.setAttribute('aria-label', '大項目で絞り込む');
    catSelect.addEventListener('change', () => {
      cfState.category = catSelect.value;
      applyFilterOnly();
    });

    const instSelect = document.createElement('select');
    instSelect.id = 'mfx-inst';
    instSelect.className = 'mfx-select';
    instSelect.setAttribute('aria-label', '保有金融機関で絞り込む');
    instSelect.addEventListener('change', () => {
      cfState.institution = instSelect.value;
      applyFilterOnly();
    });

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.id = 'mfx-filter-reset';
    resetBtn.className = 'mfx-reset-btn';
    resetBtn.textContent = '条件をクリア';
    resetBtn.hidden = true;
    resetBtn.addEventListener('click', resetCfFilters);

    topRow.append(searchWrap, catSelect, instSelect, resetBtn);

    // 下段: スライドインジケーター付きセグメントチップ + 振替除外 + リアルタイム集計
    const bottomRow = document.createElement('div');
    bottomRow.className = 'mfx-toolbar-bottom';

    const chips = document.createElement('div');
    chips.className = 'mfx-chips';
    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-label', '取引種別で絞り込む');

    const glider = document.createElement('span');
    glider.className = 'mfx-chip-glider';
    glider.setAttribute('aria-hidden', 'true');
    chips.append(glider);

    const chipDefs = [
      { kind: 'all', label: 'すべて' },
      { kind: 'uncategorized', label: '未分類', badge: true },
      { kind: 'expense', label: '支出' },
      { kind: 'income', label: '収入' },
    ];
    for (const def of chipDefs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mfx-chip';
      btn.dataset.kind = def.kind;
      btn.setAttribute('aria-pressed', String(cfState.kind === def.kind));
      const labelSpan = document.createElement('span');
      labelSpan.textContent = def.label;
      btn.append(labelSpan);
      if (def.badge) {
        const badge = document.createElement('span');
        badge.className = 'mfx-chip-badge';
        badge.id = 'mfx-uncat-badge';
        badge.hidden = true;
        btn.append(badge);
      }
      btn.addEventListener('click', () => {
        cfState.kind = def.kind;
        applyFilterOnly();
      });
      chips.append(btn);
    }

    const transferBtn = document.createElement('button');
    transferBtn.type = 'button';
    transferBtn.id = 'mfx-hide-transfer';
    transferBtn.className = 'mfx-toggle-pill';
    transferBtn.setAttribute('aria-pressed', String(cfState.hideTransfer));
    transferBtn.innerHTML = `<span class="mfx-toggle-dot" aria-hidden="true"></span><span>振替を隠す</span>`;
    transferBtn.addEventListener('click', () => {
      cfState.hideTransfer = !cfState.hideTransfer;
      applyFilterOnly();
    });

    const summary = document.createElement('div');
    summary.className = 'mfx-live-summary';
    summary.id = 'mfx-live-summary';
    summary.setAttribute('aria-live', 'polite');

    bottomRow.append(chips, transferBtn, summary);
    toolbar.append(topRow, bottomRow);
    table.before(toolbar);

    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => scheduleChipGlider(chips)).observe(chips);
    }
    return toolbar;
  }

  function hasActiveCfFilters() {
    const query = document.querySelector('#mfx-filter')?.value ?? '';
    return !!(query || cfState.kind !== 'all' || cfState.hideTransfer || cfState.category || cfState.institution);
  }

  function resetCfFilters() {
    const input = document.querySelector('#mfx-filter');
    if (input) input.value = '';
    cfState.kind = 'all';
    cfState.hideTransfer = false;
    cfState.category = '';
    cfState.institution = '';
    const cat = document.querySelector('#mfx-cat');
    const inst = document.querySelector('#mfx-inst');
    if (cat) cat.value = '';
    if (inst) inst.value = '';
    applyFilterOnly();
  }

  function toggleUncategorizedFilter() {
    if (!document.querySelector('#cf-detail-table')) return false;
    cfState.kind = cfState.kind === 'uncategorized' ? 'all' : 'uncategorized';
    applyFilterOnly();
    return true;
  }

  // 検索・フィルタ操作時に TreeWalker を毎打鍵走らせないよう、行の解析結果をキャッシュする（外部 DOM 変化時に破棄）
  let rowCache = new WeakMap();

  function parseTableRow(tr, instIdx) {
    const cached = rowCache.get(tr);
    if (cached && cached.instIdx === instIdx) return cached;
    const text = rowText(tr);
    const lctgCell = tr.querySelector('td.lctg');
    const category = cellText(lctgCell);
    const institution = instIdx >= 0 ? cellText(tr.cells[instIdx]) : '';
    const amount = parseRowAmount(cellText(tr.querySelector('td.amount')));
    const isUncategorized = category === '未分類';
    const isTransfer = text.includes('(振替)') || tr.classList.contains('transfer');
    const isExcluded = tr.classList.contains('mf-grayout');
    const tone = categoryTone(category);
    const entry = { tr, lctgCell, instIdx, text, category, institution, amount, isUncategorized, isTransfer, isExcluded, tone };
    rowCache.set(tr, entry);
    return entry;
  }

  function applyRows(query) {
    const rows = [...document.querySelectorAll(ROW_SELECTOR)];
    const instTh = document.querySelector('#cf-detail-table thead th.serv');
    const instIdx = instTh ? instTh.cellIndex : -1;
    const parsed = rows.map((tr) => parseTableRow(tr, instIdx));

    const instSelect = document.querySelector('#mfx-inst');
    if (instSelect) {
      cfState.institution = updateSelectOptions(
        instSelect,
        institutionOptions(parsed.map((r) => r.institution)),
        '口座: すべて',
      );
    }

    const catSelect = document.querySelector('#mfx-cat');
    if (catSelect) {
      cfState.category = updateSelectOptions(
        catSelect,
        institutionOptions(parsed.map((r) => r.category)),
        '大項目: すべて',
      );
    }

    const filters = {
      query,
      institution: cfState.institution,
      category: cfState.category,
      kind: cfState.kind,
      hideTransfer: cfState.hideTransfer,
    };

    const visibleRows = [];
    let uncatCount = 0;
    for (const r of parsed) {
      if (r.isUncategorized) uncatCount++;
      r.tr.classList.toggle('mfx-uncategorized', r.isUncategorized);
      r.tr.classList.toggle('mfx-transfer-row', r.isTransfer);
      r.tr.classList.toggle('mfx-major-spend', !r.isTransfer && !r.isExcluded && r.amount !== null && r.amount <= -10000);
      if (r.lctgCell) {
        if (r.category) {
          if (r.lctgCell.dataset.mfxTone !== r.tone) r.lctgCell.dataset.mfxTone = r.tone;
        } else if ('mfxTone' in r.lctgCell.dataset) {
          delete r.lctgCell.dataset.mfxTone;
        }
      }
      const hit = matchesRowFilters(r, filters);
      r.tr.classList.toggle('mfx-hidden', !hit);
      if (hit) visibleRows.push(r);
    }

    const filtered = !!(query || cfState.institution || cfState.category || cfState.kind !== 'all' || cfState.hideTransfer);
    const stats = summarizeFilteredRows(visibleRows);
    return { shown: visibleRows.length, total: parsed.length, filtered, uncatCount, stats };
  }

  function updateToolbarUI({ shown, total, filtered, uncatCount, stats }) {
    const toolbar = document.querySelector('#mfx-toolbar');
    if (!toolbar) return;

    const input = toolbar.querySelector('#mfx-filter');
    const clearBtn = toolbar.querySelector('#mfx-filter-clear');
    const kbdHint = toolbar.querySelector('.mfx-search-kbd');
    const hasQuery = !!(input?.value);
    if (clearBtn) clearBtn.hidden = !hasQuery;
    if (kbdHint) kbdHint.hidden = hasQuery;

    const chips = toolbar.querySelector('.mfx-chips');
    toolbar.querySelectorAll('.mfx-chip[data-kind]').forEach((btn) => {
      const active = btn.dataset.kind === cfState.kind;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    const badge = toolbar.querySelector('#mfx-uncat-badge');
    if (badge) {
      badge.hidden = uncatCount === 0;
      setText(badge, String(uncatCount));
    }
    const gliderKey = `${cfState.kind}:${uncatCount}`;
    if (chips && chips.dataset.mfxGliderKey !== gliderKey) {
      chips.dataset.mfxGliderKey = gliderKey;
      scheduleChipGlider(chips);
    }

    const transferBtn = toolbar.querySelector('#mfx-hide-transfer');
    if (transferBtn) {
      transferBtn.classList.toggle('is-active', cfState.hideTransfer);
      transferBtn.setAttribute('aria-pressed', String(cfState.hideTransfer));
    }

    const resetBtn = toolbar.querySelector('#mfx-filter-reset');
    if (resetBtn) resetBtn.hidden = !filtered;

    const summary = toolbar.querySelector('#mfx-live-summary');
    if (!summary) return;
    if (!filtered) {
      const uncatPart = uncatCount > 0 ? `<span class="mfx-live-warn">未分類 ${uncatCount}件</span>` : '';
      const html = `<span class="mfx-live-count">全 ${total} 件</span>${uncatPart}`;
      if (summary.dataset.mfxHtml !== html) {
        summary.dataset.mfxHtml = html;
        summary.innerHTML = html;
      }
      return;
    }

    const parts = [`<span class="mfx-live-count">${shown} / ${total} 件</span>`];
    if (stats.expense > 0) parts.push(`<span class="mfx-live-pill is-minus">支出 -${formatAmount(stats.expense)}</span>`);
    if (stats.income > 0) parts.push(`<span class="mfx-live-pill is-plus">収入 +${formatAmount(stats.income)}</span>`);
    if (stats.income > 0 && stats.expense > 0) {
      const cls = stats.net >= 0 ? 'is-plus' : 'is-minus';
      parts.push(`<span class="mfx-live-pill ${cls}">収支 ${stats.net > 0 ? '+' : ''}${formatAmount(stats.net)}</span>`);
    }
    if (stats.excludedCount > 0) {
      parts.push(`<span class="mfx-live-note">振替・対象外 ${stats.excludedCount}件除く</span>`);
    }
    const html = parts.join('');
    if (summary.dataset.mfxHtml !== html) {
      summary.dataset.mfxHtml = html;
      summary.innerHTML = html;
    }
  }

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // 金額を今の表示からカウントアップ（ダウン）させる。refresh は DOM が変わるたびに呼ばれるので、
  // 同じ目標値なら動いている途中のアニメーションをそのまま続ける
  function countUp(el, text) {
    if (el.dataset.mfxTarget === text) return;
    el.dataset.mfxTarget = text;
    const to = parseAmount(text);
    const from = parseAmount(el.textContent) ?? 0;
    // 裏のタブでは requestAnimationFrame が止まり、表に出すまで数字が空のままになるので、すぐ入れる
    if (to === null || from === to || reducedMotion() || document.hidden) return setText(el, text);
    const start = performance.now();
    const step = (now) => {
      if (el.dataset.mfxTarget !== text) return; // 途中で月が変わった
      // rAF に渡る時刻はフレームの始まり（vsync）なので、読み込み直後の refresh など rAF の外から呼ぶと start より前になることがある。
      // 負のまま計算すると元の値の外に飛ぶ（0 から増やすときに一瞬マイナスが出る）
      const t = Math.min(Math.max((now - start) / 650, 0), 1);
      setText(el, t === 1 ? text : formatAmount(from + (to - from) * (1 - (1 - t) ** 3)));
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  // 入出金ページ最上段: 1 行コマンドヘッダー（タイトル＋常設の月移動ピッカー＋カレンダー右ペイン切替）＋コンパクト KPI＋キャッシュフローバー
  function renderSummary() {
    const source = document.querySelector('#monthly_total_table_kakeibo');
    const calendar = document.querySelector('#kakeibo .mf-col-custom-body');
    if (!source || !calendar) return;
    document.documentElement.classList.add('mfx-cf');

    // 実サイトは #transaction の先頭（全幅）に置き、下のカレンダーと明細を 2 ペインに並べる。モック等 #transaction が無いときはカレンダー前に置く
    const host = document.querySelector('#transaction');
    let wrap = document.querySelector('#mfx-kpi-shell');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'mfx-kpi-shell';
      wrap.className = 'mfx-kpi-shell mfx-own';

      // 1 行コマンドヘッダー（タイトル + 常設の月移動ピッカー + 右ペインカレンダー開閉）
      const cmdBar = document.createElement('div');
      cmdBar.id = 'mfx-cf-header';
      cmdBar.className = 'mfx-cf-header';

      const titleGroup = document.createElement('div');
      titleGroup.className = 'mfx-cf-title-group';
      const titleEl = document.createElement('h1');
      titleEl.className = 'mfx-cf-title';
      titleEl.textContent = '入出金';

      const picker = document.createElement('div');
      picker.className = 'mfx-month-picker';
      picker.setAttribute('role', 'group');
      picker.setAttribute('aria-label', '表示月の切り替え');

      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'mfx-month-btn';
      prevBtn.setAttribute('aria-label', '前月へ移動');
      prevBtn.title = '前月へ (←)';
      prevBtn.innerHTML = icon(ICONS.chevLeft);
      prevBtn.addEventListener('click', () => clickMonthButton(-1));

      const periodLabel = document.createElement('span');
      periodLabel.id = 'mfx-period-label';
      periodLabel.className = 'mfx-period-label';
      periodLabel.setAttribute('aria-live', 'polite');
      periodLabel.textContent = '今月';

      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'mfx-month-btn';
      nextBtn.setAttribute('aria-label', '次月へ移動');
      nextBtn.title = '次月へ (→)';
      nextBtn.innerHTML = icon(ICONS.chevRight);
      nextBtn.addEventListener('click', () => clickMonthButton(1));

      picker.append(prevBtn, periodLabel, nextBtn);

      const todayBtn = document.createElement('button');
      todayBtn.type = 'button';
      todayBtn.id = 'mfx-today-btn';
      todayBtn.className = 'mfx-today-btn';
      todayBtn.textContent = '今月';
      todayBtn.addEventListener('click', () => document.querySelector('.fc-button-today')?.click());

      titleGroup.append(titleEl, picker, todayBtn);

      const headerActions = document.createElement('div');
      headerActions.className = 'mfx-cf-header-actions';

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.id = 'mfx-cal-toggle';
      toggle.addEventListener('click', () => setCalendarOpen(!document.documentElement.classList.contains('mfx-cal-open')));
      headerActions.append(toggle);

      cmdBar.append(titleGroup, headerActions);

      // KPI 3 カード
      const summary = document.createElement('div');
      summary.id = 'mfx-summary';
      const kinds = [
        { cls: 'is-income', iconPath: ICONS.arrowUpRight },
        { cls: 'is-expense', iconPath: ICONS.arrowDownRight },
        { cls: 'is-balance', iconPath: ICONS.wallet },
      ];
      for (const k of kinds) {
        const stat = document.createElement('div');
        stat.className = `mfx-stat ${k.cls}`;
        stat.innerHTML =
          `<div class="mfx-stat-head">`
          + `<span class="mfx-stat-label"></span>`
          + `<span class="mfx-stat-icon" aria-hidden="true">${icon(k.iconPath)}</span>`
          + `</div>`
          + `<div class="mfx-stat-value"></div>`
          + `<div class="mfx-stat-sub"></div>`;
        summary.append(stat);
      }

      // キャッシュフロー・ビジュアルバー
      const flow = document.createElement('div');
      flow.id = 'mfx-cf-flow';
      flow.className = 'mfx-cf-flow';
      flow.hidden = true;
      flow.innerHTML =
        `<div class="mfx-cf-flow-meta">`
        + `<span class="mfx-cf-flow-left"></span>`
        + `<span class="mfx-cf-flow-right"></span>`
        + `</div>`
        + `<div class="mfx-cf-flow-track" aria-hidden="true">`
        + `<span class="mfx-cf-flow-seg is-spend"></span>`
        + `<span class="mfx-cf-flow-seg is-save"></span>`
        + `<span class="mfx-cf-flow-seg is-over"></span>`
        + `</div>`;

      wrap.append(cmdBar, summary, flow);
      if (host) host.prepend(wrap);
      else calendar.before(wrap);
      attachSpotlight(summary, '.mfx-stat');
      setCalendarOpen(readStorage(CAL_KEY) === '1');
    }

    // 期間表示を MF の見出しから同期
    const rawPeriod = document.querySelector('.in-out-header-title')?.textContent
      || document.querySelector('#kakeibo .fc-header-title h2')?.textContent
      || '';
    const formattedPeriod = formatPeriodLabel(rawPeriod);
    if (formattedPeriod) setText(wrap.querySelector('#mfx-period-label'), formattedPeriod);

    const labels = source.querySelectorAll('thead th');
    const cells = source.querySelectorAll('tbody td');
    const values = [0, 1, 2].map((i) => parseAmount(cells[i * 2]?.textContent.trim() ?? ''));
    const [incomeVal, expenseVal, balanceVal] = values;

    wrap.querySelectorAll('.mfx-stat').forEach((stat, i) => {
      const cell = cells[i * 2];
      const labelEl = stat.querySelector('.mfx-stat-label');
      const valueEl = stat.querySelector('.mfx-stat-value');
      const subEl = stat.querySelector('.mfx-stat-sub');
      setText(labelEl, labels[i * 2]?.textContent.trim() ?? '');
      countUp(valueEl, cell?.textContent.trim() ?? '');
      valueEl.className = `mfx-stat-value ${cell?.className ?? ''}`;

      if (i === 0 && incomeVal > 0) {
        const html = `<span class="mfx-stat-meta">今月の総インフロー</span>`;
        if (subEl.dataset.mfxHtml !== html) {
          subEl.dataset.mfxHtml = html;
          subEl.innerHTML = html;
        }
      } else if (i === 1 && incomeVal > 0 && expenseVal !== null) {
        const spendPct = Math.min(100, Math.round((Math.abs(expenseVal) / incomeVal) * 100));
        const rawPct = Math.round((Math.abs(expenseVal) / incomeVal) * 1000) / 10;
        const html = `<span class="mfx-stat-meta">収入比 ${rawPct}%</span><span class="mfx-stat-meter"><span class="mfx-stat-meter-fill" style="width:${spendPct}%"></span></span>`;
        if (subEl.dataset.mfxHtml !== html) {
          subEl.dataset.mfxHtml = html;
          subEl.innerHTML = html;
        }
      } else if (i === 2) {
        const rate = savingsRate(incomeVal, balanceVal);
        const html = rate !== null
          ? `<span class="mfx-rate-badge ${rate >= 0 ? 'is-good' : 'is-bad'}">${rate >= 0 ? `貯蓄率 ${rate}%` : `赤字 ${Math.abs(rate)}%`}</span>`
          : '';
        if (subEl.dataset.mfxHtml !== html) {
          subEl.dataset.mfxHtml = html;
          subEl.innerHTML = html;
        }
      } else if (subEl.innerHTML) {
        subEl.dataset.mfxHtml = '';
        subEl.innerHTML = '';
      }
    });

    // キャッシュフロー・ビジュアルバーを更新
    const flow = wrap.querySelector('#mfx-cf-flow');
    const breakdown = cashflowBreakdown(incomeVal, expenseVal);
    if (!flow) return;
    if (!breakdown) {
      flow.hidden = true;
      return;
    }
    flow.hidden = false;
    const left = flow.querySelector('.mfx-cf-flow-left');
    const right = flow.querySelector('.mfx-cf-flow-right');
    const segSpend = flow.querySelector('.mfx-cf-flow-seg.is-spend');
    const segSave = flow.querySelector('.mfx-cf-flow-seg.is-save');
    const segOver = flow.querySelector('.mfx-cf-flow-seg.is-over');
    if (breakdown.status === 'surplus') {
      setText(left, `支出 ${breakdown.spendPct}%`);
      setText(right, `貯蓄余力 ${breakdown.savePct}%`);
    } else {
      const ratio = Math.round((Math.abs(expenseVal) / incomeVal) * 1000) / 10;
      setText(left, '収入内支出');
      setText(right, `超過（収入比 ${ratio}%）`);
    }
    segSpend.hidden = breakdown.spendPct <= 0;
    segSave.hidden = breakdown.savePct <= 0;
    segOver.hidden = breakdown.overPct <= 0;
    segSpend.style.width = `${breakdown.spendPct}%`;
    segSave.style.width = `${breakdown.savePct}%`;
    segOver.style.width = `${breakdown.overPct}%`;
  }

  // 日ごとの支出をマスの下端の棒の長さにする（月で最も多い日が 1）。平方根で縮め、家賃のような 1 日だけ大きい支出で
  // ほかの日の棒が見えなくならないようにする。マスを塗らないのは、塗ると上に載る赤い金額の文字のコントラストが 4.5:1 を割るため
  function spendLevels(values) {
    const max = Math.max(0, ...values);
    return values.map((v) => (max > 0 && v > 0 ? Math.sqrt(v / max) : 0));
  }

  // カレンダーの金額（.fc-event）はマスの上に絶対配置で重ねてあり、どの日のものかは位置でしか分からない
  function paintSpendBars() {
    const fc = document.querySelector('#kakeibo .fc');
    if (!fc) return;
    const days = [...fc.querySelectorAll('tbody td.fc-widget-content')];
    const rects = days.map((td) => td.getBoundingClientRect());
    const spent = days.map(() => 0);
    for (const ev of fc.querySelectorAll('.fc-event')) {
      const r = ev.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const i = rects.findIndex((d) => x >= d.left && x < d.right && y >= d.top && y < d.bottom);
      const other = i < 0 || days[i].classList.contains('fc-other-month');
      ev.classList.toggle('mfx-ev-other', other);
      if (other) continue;
      spent[i] += -(parseAmount(ev.querySelector('.minus-color')?.textContent ?? '') ?? 0);
    }
    spendLevels(spent).forEach((level, i) => {
      days[i].classList.toggle('mfx-spend', level > 0);
      if (level > 0) days[i].style.setProperty('--mfx-spend', level.toFixed(3));
      else days[i].style.removeProperty('--mfx-spend');
    });
  }

  let calRepaintTimer = 0;

  function ensureCalendarResizeObserver() {
    const fc = document.querySelector('#kakeibo .fc');
    if (!fc || fc.dataset.mfxObserved || typeof ResizeObserver === 'undefined') return;
    fc.dataset.mfxObserved = '1';
    new ResizeObserver(() => {
      if (document.documentElement.classList.contains('mfx-cal-open')) paintSpendBars();
    }).observe(fc);
  }

  function setCalendarOpen(open) {
    document.documentElement.classList.toggle('mfx-cal-open', open);
    writeStorage(CAL_KEY, open ? '1' : '0');
    const toggle = document.querySelector('#mfx-cal-toggle');
    if (toggle) {
      toggle.classList.toggle('is-active', open);
      toggle.innerHTML = `${icon(ICONS.calendar)}<span>${open ? 'カレンダーを閉じる' : 'カレンダー'}</span><kbd class="mfx-kbd">c</kbd>`;
      toggle.setAttribute('aria-expanded', String(open));
    }
    // 隠れている間に描画されたカレンダーは幅 0 で列幅を固定しているので、右ペイン幅に合わせて再計算させる。
    // FullCalendar v1 の resize ハンドラはデバウンス後に .fc-event を配置し直すため、完了後にも棒を塗り直す
    if (open) {
      ensureCalendarResizeObserver();
      requestAnimationFrame(() => {
        try { window.jQuery?.('#kakeibo .fc').fullCalendar?.('render'); } catch {}
        window.dispatchEvent(new Event('resize'));
        paintSpendBars();
        clearTimeout(calRepaintTimer);
        calRepaintTimer = setTimeout(paintSpendBars, 260);
      });
    }
  }

  function applyFilterOnly() {
    const toolbar = ensureFilterToolbar();
    if (!toolbar) return;
    const input = toolbar.querySelector('#mfx-filter');
    const result = applyRows(input?.value ?? '');
    updateToolbarUI(result);
  }

  function enhanceHomeCards() {
    const body = document.querySelector('#home') ? document.querySelector('#js-content-body') : null;
    if (body) {
      attachSpotlight(body, 'section#user-info, section.accounts, #js-mf-main-content > div > :not(.modal, .modal-backdrop, .clearfix, .clear, script, style, link, input)');
    }
  }

  function refresh() {
    hookCharts();
    paintShareBars();
    renderSummary();
    applyFilterOnly();
    enhanceHomeCards();
    if (document.documentElement.classList.contains('mfx-cal-open')) paintSpendBars();
  }

  // キー操作の振り分け。IME の変換中（Safari は確定の直後も keyCode 229）の Esc は変換の取り消しなので、検索語を消さない。
  // 「/」は配列によって Shift と一緒に打つ（ドイツ語配列など）ので、Shift を見るのは ← → などだけにする
  function keyAction(e, filter, modalOpen = false, paletteOpen = false) {
    if (e.isComposing || e.keyCode === 229) return null;

    // ⌘K / Ctrl+K でコマンドパレットを開閉（MF のモーダル表示中は競合を避ける）
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === 'k') {
      return modalOpen ? null : 'palette';
    }

    if (e.altKey || e.ctrlKey || e.metaKey) return null;

    // コマンドパレットが開いている間は裏の操作をすべて止め、パレット内の操作だけを扱う
    if (paletteOpen) {
      if (e.key === 'Escape') return 'palette-close';
      if (e.key === 'ArrowDown') return 'palette-next';
      if (e.key === 'ArrowUp') return 'palette-prev';
      if (e.key === 'Enter') return 'palette-run';
      if (e.key === 'Tab') return 'palette-trap';
      return null;
    }

    // 検索欄の中の Esc は語を消して全件に戻す（空なら欄から抜ける）
    if (e.key === 'Escape') return filter && e.target === filter ? (filter.value ? 'clear' : 'blur') : null;
    // MF のダイアログが開いている間は、裏の月を動かしたり検索欄へ移ったりしない
    if (modalOpen || isTypingTarget(e.target)) return null;
    if (e.key === '/') return filter ? 'focus' : null;
    if (e.shiftKey) return null;
    if (e.key === 'c') return 'calendar';
    if (e.key === 'u') return 'uncategorized';
    return e.key === 'ArrowLeft' ? 'prev' : e.key === 'ArrowRight' ? 'next' : null;
  }

  // MF のダイアログ（Bootstrap 2 の .modal）は閉じても DOM に残る。in クラスを付けずに開くもの（振替先の入力など）もあるので、表示されているかで見る。
  // Bootstrap 2 は背景の幕（.modal-backdrop）が出終わるまで .modal を表示しない（約 150ms）。その間のキーも止めるため、幕も見る
  function isModalOpen() {
    return [...document.querySelectorAll('.modal, .modal-backdrop')].some((m) => getComputedStyle(m).display !== 'none');
  }

  // --- 収支内訳の表: 割合の列に、いちばん大きい項目を全幅とした棒を敷く ---

  function ratiosToMax(values) {
    const max = Math.max(0, ...values);
    return values.map((v) => (max > 0 && v > 0 ? v / max : 0));
  }

  function paintShareBars() {
    for (const table of document.querySelectorAll('#table-outgo, #table-income')) {
      const cells = [...table.querySelectorAll('tbody tr')]
        .map((tr) => tr.cells[tr.cells.length - 1])
        .filter((td) => /%$/.test(td?.textContent.trim() ?? ''));
      ratiosToMax(cells.map((td) => parseFloat(td.textContent))).forEach((level, i) => {
        cells[i].classList.add('mfx-share');
        cells[i].style.setProperty('--mfx-share', `${(level * 100).toFixed(1)}%`);
      });
    }
  }

  // --- グラフ: MF は全ページ Chart.js 4 で描いているので、プラグインで見た目をまとめて差し替える ---

  // 軸の目盛り。円の桁を全部出すと目盛りが幅を取るので、万・億で丸める
  function formatYenCompact(n) {
    const abs = Math.abs(n);
    const round1 = (v) => String(Math.round(v * 10) / 10);
    if (abs >= 1e8) return `${round1(n / 1e8)}億`;
    if (abs >= 1e4) return `${round1(n / 1e4)}万`;
    return n.toLocaleString('ja-JP');
  }

  // 横軸の「2026/10/01」は「10/1」、月次の「2026/05/01〜」は「5月」にして、斜めに傾けずに並べる
  function shortDateLabel(label) {
    const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(〜)?$/.exec(String(label).trim());
    if (!m) return label;
    return m[4] ? `${Number(m[2])}月` : `${Number(m[2])}/${Number(m[3])}`;
  }

  function parseColor(value) {
    const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(String(value ?? '').trim());
    if (!hex) return parseRgb(String(value ?? '').replace(/\s+/g, ''));
    const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1];
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: 1 };
  }

  // MF の系列色のうち濃い灰色（交通費 #4B4560 など）は、ダークの地ではほぼ見えないので白へ寄せる
  function seriesColor(value, dark, alpha = 1) {
    const c = parseColor(value);
    if (!c) return value;
    const lift = dark && luminance(c) < 0.12 ? (v) => Math.round(v + (255 - v) * 0.4) : (v) => v;
    return `rgba(${lift(c.r)}, ${lift(c.g)}, ${lift(c.b)}, ${alpha})`;
  }

  // エリアチャート用の上から下へ透ける縦グラデーションを作る（凡例など本体外や積み上げ下層の視認性も保つ）
  function areaGradient(base, dark, stacked = false) {
    if (!parseColor(base)) return base;
    const fallback = seriesColor(base, dark, stacked ? (dark ? 0.28 : 0.24) : 0.24);
    const solid = seriesColor(base, dark, 1);
    return (ctx) => {
      if (ctx?.type && ctx.type !== 'dataset') return solid;
      const chart = ctx?.chart;
      const area = chart?.chartArea;
      const canvasCtx = chart?.ctx;
      if (!area || !Number.isFinite(area.top) || !Number.isFinite(area.bottom) || area.bottom <= area.top || typeof canvasCtx?.createLinearGradient !== 'function') {
        return fallback;
      }
      const grad = canvasCtx.createLinearGradient(0, area.top, 0, area.bottom);
      grad.addColorStop(0, seriesColor(base, dark, dark ? 0.36 : 0.30));
      grad.addColorStop(1, seriesColor(base, dark, stacked ? (dark ? 0.20 : 0.16) : 0.04));
      return grad;
    };
  }

  // 積み上げの棒で、その系列が一番上（見えている値のうち最後）かどうか。角を丸めるのは一番上の端だけにする
  function isStackTop(datasets, datasetIndex, index, isVisible = () => true) {
    const stack = datasets[datasetIndex].stack ?? '';
    return !datasets.some((ds, j) => j > datasetIndex && (ds.stack ?? '') === stack && !ds.mfxNet && isVisible(j) && Number(ds.data[index]) !== 0);
  }

  // 月次推移の「収入」と支出の積み上げから、各月の収支を求める
  function netSeries(datasets) {
    const rows = datasets.filter((ds) => !ds.mfxNet && (ds.stack === 'income' || ds.stack === 'outgo'));
    if (!rows.some((ds) => ds.stack === 'income') || !rows.some((ds) => ds.stack === 'outgo')) return null;
    const length = Math.max(...rows.map((ds) => ds.data.length));
    return Array.from({ length }, (_, i) =>
      rows.reduce((sum, ds) => sum + (ds.stack === 'income' ? 1 : -1) * (Number(ds.data[i]) || 0), 0));
  }

  function chartTokens() {
    const cs = getComputedStyle(document.documentElement);
    const v = (name) => cs.getPropertyValue(name).trim();
    return {
      dark: document.documentElement.dataset.mfxTheme === 'dark',
      text: v('--mfx-text'), muted: v('--mfx-muted'), grid: v('--mfx-border'), surface: v('--mfx-surface'),
      plus: v('--mfx-plus'), minus: v('--mfx-minus'),
    };
  }

  const isRoundChart = (chart) => chart.config.type === 'pie' || chart.config.type === 'doughnut';

  // 何度呼んでも同じ結果になるように、MF の元の色は mfxBg に取っておき、そこから毎回作る
  function styleChart(chart) {
    const t = chartTokens();
    const { options: o, data } = chart.config;
    const round = isRoundChart(chart);
    chart.canvas?.classList.add('mfx-chart');
    if (reducedMotion()) o.animation = false;

    const plugins = (o.plugins ??= {});
    const tip = (plugins.tooltip ??= {});
    Object.assign(tip, {
      backgroundColor: t.surface, titleColor: t.text, bodyColor: t.text, footerColor: t.muted,
      borderColor: t.grid, borderWidth: 1, cornerRadius: 12, padding: 12, boxPadding: 5, usePointStyle: true,
      titleFont: { weight: '600', size: 12 }, bodyFont: { size: 12 },
    });
    tip.callbacks ??= {};
    if (typeof tip.callbacks.label !== 'function') {
      tip.callbacks.label = (item) => ` ${round ? item.label : item.dataset.label}: ${formatAmount(Number(item.raw) || 0)}`;
    }
    if (!round && typeof tip.callbacks.labelColor !== 'function') {
      tip.callbacks.labelColor = (item) => {
        // 棒グラフは積み上げ隙間用に borderColor=surface（白/黒）を入れているため、必ず backgroundColor（文字列）を優先する。
        // 面グラフ（backgroundColor がグラデーション関数）のときだけ borderColor を使う
        const c = typeof item.dataset?.backgroundColor === 'string'
          ? item.dataset.backgroundColor
          : typeof item.dataset?.borderColor === 'string'
            ? item.dataset.borderColor
            : t.text;
        return { borderColor: c, backgroundColor: c };
      };
    }
    const legend = (plugins.legend ??= {});
    legend.labels = { ...legend.labels, color: t.text, usePointStyle: true, pointStyle: 'rectRounded', boxWidth: 8, boxHeight: 8, padding: 14 };
    if (plugins.legendBorderBox) plugins.legendBorderBox.enabled = false;

    const singleCategoryBar = chart.config.type === 'bar' && (data.labels?.length ?? 0) === 1;

    if (round) {
      o.cutout = data.datasets.length > 1 ? '42%' : '66%';
      if (plugins.pieDataLabels) plugins.pieDataLabels.enabled = false;
      if (plugins.centerText) plugins.centerText = false;
    } else {
      // ラベルが 1 件だけの棒グラフ（バランスシート等）は空白ホバーで常時ツールチップが出ないよう要素交差時のみ表示する
      o.interaction = singleCategoryBar ? { mode: 'nearest', intersect: true } : { mode: 'index', intersect: false };
      tip.filter = (item) => Number(item.raw) !== 0 && item.raw != null;
      tip.itemSort = (a, b) => !!b.dataset.mfxNet - !!a.dataset.mfxNet || Math.abs(Number(b.raw)) - Math.abs(Number(a.raw));
      for (const [id, scale] of Object.entries(o.scales ?? {})) {
        const value = id.startsWith('y');
        scale.grid = { ...scale.grid, display: value, color: t.grid, drawTicks: false };
        scale.border = { ...scale.border, display: false };
        // 目盛りに「万・億」を直接付けるため、「金額 (万円)」のような単位重複タイトルは隠す
        if (value && scale.title?.text && /万円/.test(String(scale.title.text))) {
          scale.title = { ...scale.title, display: false };
        }
        scale.ticks = {
          ...scale.ticks, color: t.muted, padding: 8, maxRotation: 0, autoSkipPadding: 16,
          callback: value ? (v) => formatYenCompact(v) : function (v) { return shortDateLabel(this.getLabelForValue(v)); },
        };
      }
    }

    if (chart.config.type === 'bar') {
      const net = netSeries(data.datasets);
      let netDs = data.datasets.find((ds) => ds.mfxNet);
      if (net && !netDs) {
        netDs = { mfxNet: true, type: 'line', label: '収支', stack: 'mfx-net', order: -1 };
        data.datasets.push(netDs);
      }
      if (netDs) netDs.data = net ?? [];
    }

    const own = data.datasets.filter((ds) => !ds.mfxNet);
    const pair = own.length === 2 && own.some((ds) => ds.label === '収入') && own.some((ds) => ds.label === '支出');
    data.datasets.forEach((ds, di) => {
      if (ds.mfxNet) {
        Object.assign(ds, {
          borderColor: t.text, backgroundColor: t.text, borderWidth: 2.2, tension: 0,
          pointRadius: 3.5, pointHoverRadius: 6, pointBorderColor: t.surface, pointBorderWidth: 2,
        });
        return;
      }
      ds.mfxBg ??= ds.backgroundColor ?? ds.borderColor;
      const base = !pair ? ds.mfxBg : ds.label === '収入' ? t.plus : ds.label === '支出' ? t.minus : ds.mfxBg;
      const type = ds.type ?? chart.config.type;
      if (round) {
        delete ds.cutout;
        Object.assign(ds, {
          backgroundColor: Array.isArray(base) ? base.map((c) => seriesColor(c, t.dark)) : seriesColor(base, t.dark),
          borderColor: t.surface, hoverBorderColor: t.surface, borderWidth: 2.5, borderRadius: 6, hoverOffset: 8,
        });
      } else if (type === 'line') {
        const stackedArea = !!(ds.fill && o.scales?.y?.stacked);
        if (stackedArea) ds.fill = di === 0 ? 'origin' : '-1';
        Object.assign(ds, {
          borderColor: seriesColor(base, t.dark),
          backgroundColor: ds.fill ? areaGradient(base, t.dark, stackedArea) : seriesColor(base, t.dark, 0),
          borderWidth: 2.2, cubicInterpolationMode: 'monotone', pointRadius: 0, pointHoverRadius: 5.5,
          pointHoverBorderColor: t.surface, pointHoverBorderWidth: 2, pointHoverBackgroundColor: seriesColor(base, t.dark),
        });
      } else if (type === 'bar') {
        const stacked = !!o.scales?.x?.stacked || !!o.scales?.y?.stacked;
        Object.assign(ds, {
          backgroundColor: seriesColor(base, t.dark),
          maxBarThickness: singleCategoryBar ? 120 : 28,
          ...(singleCategoryBar ? { categoryPercentage: 0.65, barPercentage: 0.85 } : {}),
          borderSkipped: 'start',
          borderRadius: (ctx) => (isStackTop(ctx.chart.data.datasets, di, ctx.dataIndex, (j) => ctx.chart.isDatasetVisible(j)) ? 6 : 0),
          borderColor: t.surface, borderWidth: stacked ? { top: 2, right: 0, bottom: 0, left: 0 } : 0,
        });
      }
    });
  }

  // ドーナツの穴に合計を書く。2 重の円は内側（大項目）の合計
  function drawDonutTotal(chart) {
    if (!isRoundChart(chart) || !chart.config.options.cutout) return;
    const di = chart.data.datasets.length - 1;
    const arcs = chart.getDatasetMeta(di).data;
    if (!arcs.length) return;
    const total = chart.data.datasets[di].data.reduce((sum, v, i) => sum + (chart.getDataVisibility(i) ? Number(v) || 0 : 0), 0);
    if (!total) return;
    const { x, y, innerRadius } = arcs[0].getProps(['x', 'y', 'innerRadius'], true);
    const t = chartTokens();
    const size = Math.max(12, Math.min(22, innerRadius * 0.2));
    const { ctx } = chart;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = t.muted;
    ctx.font = `500 11px ${CHART_FONT}`;
    ctx.fillText('合計', x, y - size * 0.78);
    ctx.fillStyle = t.text;
    ctx.font = `700 ${size}px ${CHART_FONT}`;
    ctx.fillText(formatAmount(total), x, y + size * 0.32);
    ctx.restore();
  }

  function wrapBesideBars(positioners) {
    const beside = positioners?.besideBars;
    if (typeof beside !== 'function' || beside.mfxWrapped) return;
    const wrapped = function (items, pos) {
      return beside.call(this, items.filter((item) => Number.isFinite(item.element?.width)), pos);
    };
    wrapped.mfxWrapped = true;
    positioners.besideBars = wrapped;
  }

  const CHART_FONT = 'system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif';
  let chartsHooked = false;

  function hookCharts() {
    const Chart = window.Chart;
    if (chartsHooked || typeof Chart?.register !== 'function' || !Chart.instances) return;
    chartsHooked = true;
    Chart.register({
      id: 'mfx', beforeInit: styleChart, beforeUpdate: styleChart, afterDatasetsDraw: drawDonutTotal,
      beforeEvent: () => wrapBesideBars(Chart.Tooltip?.positioners),
    });
    restyleCharts();
  }

  function watchChartLib() {
    let lib = window.Chart;
    try {
      Object.defineProperty(window, 'Chart', {
        configurable: true, enumerable: true,
        get: () => lib,
        set(value) {
          lib = value;
          hookCharts();
        },
      });
    } catch {
      // refresh() に任せる
    }
  }

  function restyleCharts() {
    const Chart = window.Chart;
    if (!chartsHooked) return;
    Chart.defaults.font.family = CHART_FONT;
    Chart.defaults.color = chartTokens().muted;
    for (const chart of Object.values(Chart.instances)) {
      styleChart(chart);
      chart.update('none');
    }
  }

  function clickMonthButton(direction) {
    // 入出金のカレンダーと、収支内訳の「前月」「次月」
    const btn = document.querySelector(direction < 0 ? '.fc-button-prev, #b_range' : '.fc-button-next, #n_range');
    if (!btn) return false;
    btn.click();
    return true;
  }

  function readStorage(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeStorage(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // 保存できなくても表示は切り替わる
    }
  }

  const darkened = new WeakSet();

  function darkify(roots) {
    const targets = roots
      .filter((root) => root?.nodeType === 1 && root.isConnected)
      .flatMap((root) => [root, ...root.querySelectorAll('*')]);
    const plans = [];
    const sameAsParent = [];
    for (const el of targets) {
      if (darkened.has(el)) continue;
      darkened.add(el);
      if (/^(SCRIPT|STYLE|NOSCRIPT|IMG|CANVAS|IFRAME|BR|svg)$/i.test(el.tagName) || el.closest('svg, .mfx-own')) continue;
      const cs = getComputedStyle(el);
      const bg = classifyBg(parseRgb(cs.backgroundColor));
      const fg = classifyFg(parseRgb(cs.color));
      const inherited = fg && el.parentElement && getComputedStyle(el.parentElement).color === cs.color;
      if (inherited) sameAsParent.push(el);
      const bordered = hasLightBorder(cs);
      if (bg || (fg && !inherited) || bordered) plans.push({ el, bg, fg: inherited ? null : fg, bordered });
    }
    const apply = ({ el, bg, fg, bordered }) => {
      if (bg) {
        el.classList.add(bg.cls);
        if (bg.value) el.style.setProperty('--mfx-dk-bg', bg.value);
      }
      if (fg) {
        el.classList.add(fg.cls);
        if (fg.value) el.style.setProperty('--mfx-dk-fg', fg.value);
      }
      if (bordered) el.classList.add('mfx-dk-bd');
    };
    plans.forEach(apply);
    const secondPlans = [];
    for (const el of sameAsParent) {
      const fg = classifyFg(parseRgb(getComputedStyle(el).color));
      if (fg) secondPlans.push({ el, fg });
    }
    secondPlans.forEach(apply);
  }

  const ICONS = {
    '/': 'M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3z',
    '/cf': 'M5 3h11a3 3 0 0 1 3 3v15H8a3 3 0 0 1-3-3zM9 8h6M9 12h6M9 16h4',
    '/spending_summaries': 'M12 3v9h9M20.5 15A9 9 0 1 1 9 3.5',
    '/bs': 'M3 17l6-6 4 4 8-8M15 7h6v6',
    '/accounts': 'M3 10h18M5 10v8M10 10v8M14 10v8M19 10v8M3 21h18M12 3l9 5H3z',
    '/analysis': 'M6 3h9l4 4v14H6zM14 3v5h5M9 13h7M9 17h7',
    '/related_services': 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
    '/profile': 'M12 8.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7zM12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1',
    theme: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
    sun: 'M12 4v2M12 18v2M4 12h2M18 12h2M6.3 6.3l1.4 1.4M16.3 16.3l1.4 1.4M6.3 17.7l1.4-1.4M16.3 7.7l1.4-1.4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
    monitor: 'M3 5h18v11H3zM8 20h8M12 16v4',
    search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4.35-4.35',
    close: 'M18 6 6 18M6 6l12 12',
    calendar: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
    arrowUpRight: 'M7 17 17 7M9 7h8v8',
    arrowDownRight: 'M7 7 17 17M17 9v8H9',
    wallet: 'M3 7a2 2 0 0 1 2-2h14v14H5a2 2 0 0 1-2-2V7zM16 12h4',
    chevLeft: 'M15 18l-6-6 6-6',
    chevRight: 'M9 6l6 6-6 6',
    chevDown: 'M6 9l6 6 6-6',
    spark: 'M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z',
  };

  function icon(path) {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
  }

  function brandEmblem() {
    return '<svg class="mfx-brand-svg" viewBox="0 0 32 32" fill="none" aria-hidden="true">'
      + '<defs><linearGradient id="mfx-brand-g" x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">'
      + '<stop offset="0%" stop-color="#ea580c"/><stop offset="100%" stop-color="#f97316"/>'
      + '</linearGradient></defs>'
      + '<rect width="32" height="32" rx="10" fill="url(#mfx-brand-g)"/>'
      + '<path d="M8.5 21.5V11l4.2 5.4L17 11v10.5M20 12h4.5M20 16.5h3.5M20 12v9.5" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'
      + '</svg>';
  }

  function iconFor(href) {
    if (href === '/') return ICONS['/'];
    const key = Object.keys(ICONS).find((k) => k !== '/' && href.startsWith(k));
    return ICONS[key] ?? ICONS['/related_services'];
  }

  // --- 上部フローティング・ナビゲーションドック ---

  let navCommands = [];

  function isSafeHref(href) {
    return typeof href === 'string' && href.trim() !== '' && !/^\s*javascript:/i.test(href);
  }

  // クリック座標から円形リビールでテーマを切り替える（実際に明暗が変わるときだけ発動する）
  function setThemePref(pref, originEl = null) {
    const prevTheme = document.documentElement.dataset.mfxTheme;
    const nextTheme = resolveTheme(pref, darkQuery.matches);
    themePref = pref;
    writeStorage(THEME_KEY, pref);
    if (prevTheme === nextTheme || !document.startViewTransition || reducedMotion()) return applyTheme();

    let x = window.innerWidth / 2;
    let y = window.innerHeight / 2;
    if (originEl && typeof originEl.getBoundingClientRect === 'function') {
      const r = originEl.getBoundingClientRect();
      if (r.width > 0 || r.height > 0) {
        x = r.left + r.width / 2;
        y = r.top + r.height / 2;
      }
    }
    const radius = revealRadius(x, y, window.innerWidth, window.innerHeight);
    document.documentElement.classList.add('mfx-vt-reveal');
    const transition = document.startViewTransition(applyTheme);
    transition.ready.then(() => {
      document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 480, easing: 'cubic-bezier(.22, 1, .36, 1)', pseudoElement: '::view-transition-new(root)' },
      );
    }).catch(() => {});
    transition.finished.finally(() => {
      document.documentElement.classList.remove('mfx-vt-reveal');
    });
  }

  function syncTopbarHeight(topbar) {
    if (!topbar) return;
    // offsetHeight は入場アニメの transform(scale) に左右されない。top: 10px 分を足してバー下端の実位置に合わせる
    const h = Math.ceil(topbar.offsetHeight + 10);
    document.documentElement.style.setProperty('--mfx-topbar-h', `${h}px`);
  }

  // MF の上部メニュー（.global-menu）から項目を読み、画面上部に浮かぶフローティング・ナビバーを組み立てる
  function buildTopbar() {
    const items = document.querySelectorAll('.global-menu > ul > li');
    if (!items.length || document.querySelector('#mfx-topbar')) return;
    const path = location.pathname;
    navCommands = [];
    let activeSubs = [];

    const bar = document.createElement('header');
    bar.id = 'mfx-topbar';
    bar.className = 'mfx-topbar mfx-own';

    const inner = document.createElement('div');
    inner.className = 'mfx-topbar-shell';

    const mainRow = document.createElement('div');
    mainRow.className = 'mfx-topbar-main';

    // ブランド
    const brand = document.createElement('a');
    brand.className = 'mfx-brand';
    brand.href = '/';
    brand.title = 'Money Forward ME ホーム';
    brand.setAttribute('aria-label', 'Money Forward ME ホーム');
    brand.innerHTML = `${brandEmblem()}<span class="mfx-brand-wordmark">Money Forward <strong>ME</strong></span>`;

    // メインナビゲーション（各項目ホバー／フォーカスでサブメニュー展開）
    const nav = document.createElement('nav');
    nav.className = 'mfx-top-nav-wrap';
    nav.setAttribute('aria-label', 'メインメニュー');
    const list = document.createElement('ul');
    list.className = 'mfx-top-nav';

    for (const li of items) {
      const top = li.querySelector(':scope > a');
      const href = top?.getAttribute('href');
      if (!isSafeHref(href)) continue;
      const topLabel = top.textContent.trim();
      const subs = [...li.querySelectorAll('.dropdown-menu a')].filter((a) => isSafeHref(a.getAttribute('href')));
      const active = top.classList.contains('active') || subs.some((a) => a.getAttribute('href') === path);

      navCommands.push({ id: `nav:${href}`, title: topLabel, group: 'ページ移動', href, keywords: href });

      const item = document.createElement('li');
      item.className = `mfx-top-item${active ? ' is-active' : ''}${subs.length ? ' has-subs' : ''}`;

      const link = document.createElement('a');
      link.className = 'mfx-top-link';
      link.href = href;
      if (top.target) link.target = top.target;
      if (top.rel) link.rel = top.rel;
      link.innerHTML = `${icon(iconFor(href))}<span></span>${subs.length ? `<span class="mfx-caret" aria-hidden="true">${icon(ICONS.chevDown)}</span>` : ''}`;
      link.querySelector('span').textContent = topLabel;
      if (active) link.setAttribute('aria-current', href === path ? 'page' : 'true');
      item.append(link);

      if (subs.length) {
        const pop = document.createElement('ul');
        pop.className = 'mfx-top-pop';
        for (const a of subs) {
          const subHref = a.getAttribute('href');
          const subLabel = a.textContent.trim();
          if (subHref !== href) {
            navCommands.push({
              id: `nav:${subHref}`,
              title: `${topLabel} / ${subLabel}`,
              group: 'ページ移動',
              href: subHref,
              keywords: `${topLabel} ${subLabel} ${subHref}`,
            });
          }
          const subLi = document.createElement('li');
          const subA = document.createElement('a');
          subA.href = subHref;
          if (a.target) subA.target = a.target;
          if (a.rel) subA.rel = a.rel;
          subA.textContent = subLabel;
          if (subHref === path) {
            subA.className = 'is-current';
            subA.setAttribute('aria-current', 'page');
          }
          subLi.append(subA);
          pop.append(subLi);
        }
        item.append(pop);
        if (active) activeSubs = subs;
      }
      list.append(item);
    }
    nav.append(list);

    // 右側コントロール（クイックコマンド + スライドピルテーマ切替）
    const right = document.createElement('div');
    right.className = 'mfx-topbar-right';

    const cmdBtn = document.createElement('button');
    cmdBtn.type = 'button';
    cmdBtn.id = 'mfx-cmd-trigger';
    cmdBtn.className = 'mfx-cmd-trigger';
    const isMac = /Mac|iPhone|iPad/i.test(navigator.platform ?? '');
    cmdBtn.title = `クイック移動・操作 (${isMac ? '⌘K' : 'Ctrl+K'})`;
    cmdBtn.setAttribute('aria-label', 'クイック移動と操作を開く');
    cmdBtn.innerHTML = `${icon(ICONS.search)}<span class="mfx-cmd-label">検索・操作</span><kbd class="mfx-kbd">${isMac ? '⌘K' : 'Ctrl+K'}</kbd>`;
    cmdBtn.addEventListener('click', () => openPalette());

    const seg = document.createElement('div');
    seg.className = 'mfx-theme-seg';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', '表示テーマ');
    const themeOptions = [
      { value: 'light', label: 'ライト', iconPath: ICONS.sun },
      { value: 'dark', label: 'ダーク', iconPath: ICONS.theme },
      { value: 'auto', label: '自動', iconPath: ICONS.monitor },
    ];
    for (const opt of themeOptions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mfx-theme-opt';
      b.dataset.themePref = opt.value;
      b.title = `テーマ: ${opt.label}`;
      b.setAttribute('aria-label', `テーマ: ${opt.label}`);
      b.innerHTML = icon(opt.iconPath);
      b.addEventListener('click', () => setThemePref(opt.value, b));
      seg.append(b);
    }

    right.append(cmdBtn, seg);
    mainRow.append(brand, nav, right);
    inner.append(mainRow);

    // 現在グループにサブメニューがあれば、直下にスリムなサブタブ行を出す（1 クリック切替）
    if (activeSubs.length > 1) {
      const subBar = document.createElement('div');
      subBar.className = 'mfx-subbar';
      subBar.setAttribute('role', 'navigation');
      subBar.setAttribute('aria-label', 'セクション内メニュー');
      for (const a of activeSubs) {
        const subHref = a.getAttribute('href');
        const subA = document.createElement('a');
        subA.className = `mfx-subbar-link${subHref === path ? ' is-current' : ''}`;
        subA.href = subHref;
        if (a.target) subA.target = a.target;
        if (a.rel) subA.rel = a.rel;
        subA.textContent = a.textContent.trim();
        if (subHref === path) subA.setAttribute('aria-current', 'page');
        subBar.append(subA);
      }
      inner.append(subBar);
    }

    bar.append(inner);
    document.body.prepend(bar);
    syncTopbarHeight(bar);
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => syncTopbarHeight(bar)).observe(bar);
    }
    updateThemeToggle();
  }

  // --- コマンドパレット（⌘K / Ctrl+K） ---

  let paletteOpen = false;
  let paletteIndex = 0;
  let paletteItems = [];
  let palettePrevFocus = null;

  function buildPaletteCommands() {
    const actions = [
      { id: 'act:theme-light', title: 'テーマをライトにする', group: '操作', keywords: 'theme light 明るい 白', action: () => setThemePref('light') },
      { id: 'act:theme-dark', title: 'テーマをダークにする', group: '操作', keywords: 'theme dark 暗い 黒', action: () => setThemePref('dark') },
      { id: 'act:theme-auto', title: 'テーマを自動（OS 設定）にする', group: '操作', keywords: 'theme auto system', action: () => setThemePref('auto') },
    ];

    if (document.querySelector('#mfx-cal-toggle')) {
      actions.unshift({
        id: 'act:cal',
        title: document.documentElement.classList.contains('mfx-cal-open') ? '右ペインのカレンダーを閉じる' : '右ペインにカレンダーを開く',
        group: '入出金',
        keywords: 'calendar カレンダー c',
        shortcut: 'c',
        action: () => setCalendarOpen(!document.documentElement.classList.contains('mfx-cal-open')),
      });
    }

    if (document.querySelector('#cf-detail-table')) {
      actions.unshift({
        id: 'act:uncat',
        title: cfState.kind === 'uncategorized' ? '未分類の絞り込みを解除' : '未分類の明細だけを表示',
        group: '入出金',
        keywords: '未分類 filter category u',
        shortcut: 'u',
        action: () => toggleUncategorizedFilter(),
      });
      if (hasActiveCfFilters()) {
        actions.unshift({
          id: 'act:reset',
          title: '絞り込み条件をすべてクリア',
          group: '入出金',
          keywords: 'reset clear 絞り込み 解除',
          action: () => resetCfFilters(),
        });
      }
    }

    if (document.querySelector('.fc-button-prev, #b_range')) {
      actions.push(
        { id: 'act:prev-month', title: '前月へ移動', group: '期間', keywords: 'prev month 前月 ←', shortcut: '←', action: () => clickMonthButton(-1) },
        { id: 'act:next-month', title: '次月へ移動', group: '期間', keywords: 'next month 次月 →', shortcut: '→', action: () => clickMonthButton(1) },
      );
    }

    return [...navCommands, ...actions];
  }

  function ensurePalette() {
    let backdrop = document.querySelector('#mfx-palette-backdrop');
    if (backdrop) return backdrop;

    backdrop = document.createElement('div');
    backdrop.id = 'mfx-palette-backdrop';
    backdrop.className = 'mfx-palette-backdrop mfx-own';
    backdrop.hidden = true;
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closePalette();
    });

    const dialog = document.createElement('div');
    dialog.id = 'mfx-palette';
    dialog.className = 'mfx-palette';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', 'クイック移動と操作');

    const head = document.createElement('div');
    head.className = 'mfx-palette-head';
    head.innerHTML = `<span class="mfx-palette-icon" aria-hidden="true">${icon(ICONS.search)}</span>`;

    const input = document.createElement('input');
    input.id = 'mfx-palette-input';
    input.type = 'search';
    input.placeholder = 'ページ名や操作を検索...（例: 入出金、予算、ダーク、未分類）';
    input.setAttribute('aria-label', 'コマンドを検索');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-controls', 'mfx-palette-list');
    input.setAttribute('aria-autocomplete', 'list');
    input.addEventListener('input', () => {
      paletteIndex = 0;
      renderPaletteList();
    });

    const escHint = document.createElement('kbd');
    escHint.className = 'mfx-kbd';
    escHint.textContent = 'Esc';

    head.append(input, escHint);

    const list = document.createElement('div');
    list.id = 'mfx-palette-list';
    list.className = 'mfx-palette-list';
    list.setAttribute('role', 'listbox');

    const foot = document.createElement('div');
    foot.className = 'mfx-palette-foot';
    foot.innerHTML =
      '<span><kbd class="mfx-kbd">↑</kbd><kbd class="mfx-kbd">↓</kbd> 選択</span>'
      + '<span><kbd class="mfx-kbd">↵</kbd> 実行</span>'
      + '<span><kbd class="mfx-kbd">/</kbd> 明細検索</span>'
      + '<span><kbd class="mfx-kbd">←</kbd><kbd class="mfx-kbd">→</kbd> 月移動</span>';

    dialog.append(head, list, foot);
    backdrop.append(dialog);
    document.body.append(backdrop);
    return backdrop;
  }

  function renderPaletteList() {
    const list = document.querySelector('#mfx-palette-list');
    const input = document.querySelector('#mfx-palette-input');
    if (!list) return;

    const query = input?.value ?? '';
    const searching = normalize(query).trim() !== '';
    paletteItems = filterCommands(buildPaletteCommands(), query);
    if (paletteIndex >= paletteItems.length) paletteIndex = Math.max(0, paletteItems.length - 1);

    if (!paletteItems.length) {
      list.innerHTML = '<div class="mfx-palette-empty">一致する項目がありません</div>';
      input?.removeAttribute('aria-activedescendant');
      return;
    }

    const frag = document.createDocumentFragment();
    let lastGroup = '';
    paletteItems.forEach((cmd, idx) => {
      if (!searching && cmd.group && cmd.group !== lastGroup) {
        lastGroup = cmd.group;
        const g = document.createElement('div');
        g.className = 'mfx-palette-group';
        g.setAttribute('role', 'presentation');
        g.textContent = cmd.group;
        frag.append(g);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = `mfx-palette-opt-${idx}`;
      btn.tabIndex = -1;
      btn.className = `mfx-palette-item${idx === paletteIndex ? ' is-selected' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(idx === paletteIndex));
      btn.dataset.index = String(idx);
      const ic = cmd.href ? icon(iconFor(cmd.href)) : icon(ICONS.spark);
      btn.innerHTML = `<span class="mfx-palette-item-ic" aria-hidden="true">${ic}</span><span class="mfx-palette-item-title"></span>`;
      btn.querySelector('.mfx-palette-item-title').textContent = cmd.title;
      if (searching && cmd.group) {
        const tag = document.createElement('span');
        tag.className = 'mfx-palette-item-group';
        tag.textContent = cmd.group;
        btn.append(tag);
      }
      if (cmd.shortcut) {
        const kbd = document.createElement('kbd');
        kbd.className = 'mfx-kbd';
        kbd.textContent = cmd.shortcut;
        btn.append(kbd);
      }
      btn.addEventListener('mouseenter', () => {
        if (paletteIndex !== idx) {
          paletteIndex = idx;
          syncPaletteSelection();
        }
      });
      btn.addEventListener('click', () => runPaletteItem(idx));
      frag.append(btn);
    });
    list.replaceChildren(frag);
    syncPaletteSelection();
  }

  function syncPaletteSelection() {
    const list = document.querySelector('#mfx-palette-list');
    const input = document.querySelector('#mfx-palette-input');
    if (!list) return;
    let activeId = '';
    list.querySelectorAll('.mfx-palette-item').forEach((el) => {
      const selected = Number(el.dataset.index) === paletteIndex;
      el.classList.toggle('is-selected', selected);
      el.setAttribute('aria-selected', String(selected));
      if (selected) {
        activeId = el.id;
        el.scrollIntoView({ block: 'nearest' });
      }
    });
    if (input) {
      if (activeId) input.setAttribute('aria-activedescendant', activeId);
      else input.removeAttribute('aria-activedescendant');
    }
  }

  function openPalette() {
    const backdrop = ensurePalette();
    palettePrevFocus = document.activeElement;
    paletteOpen = true;
    paletteIndex = 0;
    backdrop.hidden = false;
    const input = backdrop.querySelector('#mfx-palette-input');
    if (input) {
      input.value = '';
      renderPaletteList();
      input.focus();
    }
  }

  function closePalette() {
    const backdrop = document.querySelector('#mfx-palette-backdrop');
    paletteOpen = false;
    if (backdrop) backdrop.hidden = true;
    if (palettePrevFocus && typeof palettePrevFocus.focus === 'function' && palettePrevFocus.isConnected) {
      palettePrevFocus.focus();
    }
    palettePrevFocus = null;
  }

  function runPaletteItem(idx = paletteIndex) {
    const item = paletteItems[idx];
    if (!item) return;
    closePalette();
    if (item.href) location.href = item.href;
    else if (typeof item.action === 'function') item.action();
  }

  // --- テーマ管理 ---

  let darkQuery; // main() で設定する。テストで読み込むときは window がない
  let themePref = null;

  function readThemePref() {
    const pref = readStorage(THEME_KEY) ?? themePref;
    return pref === 'light' || pref === 'dark' ? pref : 'auto';
  }

  function updateThemeToggle() {
    const pref = readThemePref();
    const seg = document.querySelector('.mfx-theme-seg');
    if (seg) {
      const idx = Math.max(0, THEME_ORDER.indexOf(pref));
      seg.style.setProperty('--mfx-seg-idx', String(idx));
    }
    document.querySelectorAll('.mfx-theme-opt').forEach((btn) => {
      const active = btn.dataset.themePref === pref;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  function applyTheme() {
    const theme = resolveTheme(readThemePref(), darkQuery.matches);
    document.documentElement.dataset.mfxTheme = theme;
    if (theme === 'dark' && document.body) darkify([document.body]);
    updateThemeToggle();
    restyleCharts();
  }

  const STYLE = `
    :root {
      --mfx-topbar-h: 76px;
      /* 通常時は視線移動が楽な 1180px に引き締め、入出金の 2 ペイン展開時だけ 1420px に広げる */
      --mfx-max-w: 1180px;
      --mfx-bg: #f3f4f8;
      --mfx-bg-glow-1: rgba(249, 115, 22, .08);
      --mfx-bg-glow-2: rgba(59, 130, 246, .07);
      --mfx-glass: rgba(255, 255, 255, .84);
      --mfx-surface: #ffffff;
      --mfx-surface-2: #f7f8fc;
      --mfx-hover: #eef1f7;
      --mfx-border: rgba(15, 23, 42, .08);
      --mfx-border-strong: rgba(15, 23, 42, .15);
      --mfx-inner-hi: inset 0 1px 0 rgba(255, 255, 255, .88);
      --mfx-text: #0f172a;
      --mfx-muted: #525d70;
      --mfx-accent: #ea580c;
      --mfx-accent-soft: rgba(234, 88, 12, .10);
      --mfx-accent-text: #c2410c;
      --mfx-on-accent: #ffffff;
      --mfx-plus: #1d4ed8;
      --mfx-plus-soft: rgba(29, 78, 216, .10);
      --mfx-minus: #b91c1c;
      --mfx-minus-soft: rgba(185, 28, 28, .10);
      --mfx-good: #166534;
      --mfx-good-soft: rgba(22, 163, 74, .12);
      --mfx-warn-bg: #fff8eb;
      --mfx-warn: #d97706;
      --mfx-warn-text: #92400e;
      --mfx-warn-badge-bg: #b45309;
      --mfx-warn-badge-fg: #ffffff;
      --mfx-spot: rgba(234, 88, 12, .09);
      --mfx-hero-bg: linear-gradient(125deg, #ffffff 0%, #fff7f0 55%, #f0f6ff 100%);
      --mfx-radius: 20px;
      --mfx-radius-md: 14px;
      --mfx-radius-sm: 10px;
      --mfx-shadow: 0 1px 2px rgba(15, 23, 42, .04), 0 12px 32px -10px rgba(15, 23, 42, .09);
      --mfx-shadow-float: 0 4px 14px rgba(15, 23, 42, .06), 0 20px 44px -16px rgba(15, 23, 42, .12);
      --mfx-shadow-lg: 0 24px 64px -16px rgba(15, 23, 42, .24), 0 4px 16px rgba(15, 23, 42, .08);
      --mfx-ring: 0 0 0 3px rgba(234, 88, 12, .24);
      --mfx-tone-coral: #e11d48;
      --mfx-tone-teal: #0d9488;
      --mfx-tone-pink: #db2777;
      --mfx-tone-violet: #7c3aed;
      --mfx-tone-sky: #0284c7;
      --mfx-tone-indigo: #4f46e5;
      --mfx-tone-emerald: #059669;
      --mfx-tone-income: #1d4ed8;
      --mfx-tone-slate: #64748b;
      --mfx-tone-warn: #d97706;
      --mfx-tone-neutral: #94a3b8;
    }
    html.mfx-cf.mfx-cal-open {
      --mfx-max-w: 1420px;
    }
    html[data-mfx-theme="dark"] {
      color-scheme: dark;
      --mfx-bg: #07090e;
      --mfx-bg-glow-1: rgba(249, 115, 22, .11);
      --mfx-bg-glow-2: rgba(56, 189, 248, .08);
      --mfx-glass: rgba(17, 21, 31, .82);
      --mfx-surface: #111520;
      --mfx-surface-2: #171d2b;
      --mfx-hover: #1f2738;
      --mfx-border: rgba(255, 255, 255, .08);
      --mfx-border-strong: rgba(255, 255, 255, .15);
      --mfx-inner-hi: inset 0 1px 0 rgba(255, 255, 255, .06);
      --mfx-text: #f1f5f9;
      --mfx-muted: #94a3b8;
      --mfx-accent: #fb923c;
      --mfx-accent-soft: rgba(251, 146, 60, .14);
      --mfx-accent-text: #fdba74;
      --mfx-plus: #60a5fa;
      --mfx-plus-soft: rgba(96, 165, 250, .14);
      --mfx-minus: #fb7185;
      --mfx-minus-soft: rgba(251, 113, 133, .14);
      --mfx-good: #4ade80;
      --mfx-good-soft: rgba(74, 222, 128, .14);
      --mfx-warn-bg: rgba(245, 158, 11, .13);
      --mfx-warn: #f59e0b;
      --mfx-warn-text: #fbbf24;
      --mfx-warn-badge-bg: #f59e0b;
      --mfx-warn-badge-fg: #07090e;
      --mfx-spot: rgba(251, 146, 60, .13);
      --mfx-hero-bg: linear-gradient(125deg, #131926 0%, #1d171c 55%, #111c2d 100%);
      --mfx-shadow: 0 1px 2px rgba(0, 0, 0, .5), 0 14px 36px -10px rgba(0, 0, 0, .55);
      --mfx-shadow-float: 0 8px 24px rgba(0, 0, 0, .45), 0 24px 52px -12px rgba(0, 0, 0, .65);
      --mfx-shadow-lg: 0 28px 72px -16px rgba(0, 0, 0, .82), 0 0 0 1px rgba(255, 255, 255, .09);
      --mfx-ring: 0 0 0 3px rgba(251, 146, 60, .28);
      --mfx-tone-coral: #fb7185;
      --mfx-tone-teal: #2dd4bf;
      --mfx-tone-pink: #f472b6;
      --mfx-tone-violet: #a78bfa;
      --mfx-tone-sky: #38bdf8;
      --mfx-tone-indigo: #818cf8;
      --mfx-tone-emerald: #34d399;
      --mfx-tone-income: #60a5fa;
      --mfx-tone-slate: #94a3b8;
      --mfx-tone-warn: #fbbf24;
      --mfx-tone-neutral: #64748b;
    }

    /* 円形リビール切替中だけ View Transition の既定クロスフェードを外す */
    html.mfx-vt-reveal::view-transition-old(root), html.mfx-vt-reveal::view-transition-new(root) {
      animation: none; mix-blend-mode: normal;
    }
    html.mfx-vt-reveal::view-transition-new(root) { z-index: 2; }
    html.mfx-vt-reveal::view-transition-old(root) { z-index: 1; }

    body, input, select, textarea, button, .btn {
      font-family: system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", "Yu Gothic UI", Meiryo, sans-serif !important;
    }
    html {
      background-color: var(--mfx-bg) !important;
      background-image:
        radial-gradient(960px circle at 15% -8%, var(--mfx-bg-glow-1), transparent 55%),
        radial-gradient(880px circle at 88% 2%, var(--mfx-bg-glow-2), transparent 55%) !important;
      background-attachment: fixed !important;
    }
    body {
      background: transparent !important;
      color: var(--mfx-text); -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility;
    }
    #wrap, footer, footer * { background-color: transparent !important; }
    a { color: var(--mfx-plus); }
    * { scrollbar-width: thin; scrollbar-color: var(--mfx-border-strong) transparent; }

    /* 上部フローティング・ナビゲーションドック（サイドバー廃止で横幅 100% 開放） */
    .global-menu, #functions-menu-container, #header h1.logo { display: none !important; }
    #header-container {
      background: transparent !important; border: 0 !important; box-shadow: none !important;
      margin: 0 !important; padding: 0 !important;
    }
    .upper-contents {
      display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 12px;
      min-height: 32px; padding: 6px 4px 2px; font-size: 12.5px;
    }
    .upper-contents::before, .upper-contents::after, .nav-tabs::before, .nav-tabs::after { display: none !important; }

    .mfx-topbar {
      position: sticky; top: 10px; z-index: 1030;
      max-width: var(--mfx-max-w); margin: 10px auto 0; padding: 0 24px; box-sizing: border-box;
    }
    .mfx-topbar-shell {
      background: var(--mfx-glass); -webkit-backdrop-filter: blur(22px) saturate(165%); backdrop-filter: blur(22px) saturate(165%);
      border: 1px solid var(--mfx-border); border-radius: 18px;
      box-shadow: var(--mfx-shadow-float), var(--mfx-inner-hi);
    }
    .mfx-topbar-main {
      display: flex; align-items: center; gap: 10px; padding: 8px 14px; min-height: 54px; box-sizing: border-box;
    }
    .mfx-brand {
      display: flex; align-items: center; gap: 8px; flex: none; text-decoration: none !important; color: var(--mfx-text) !important;
    }
    .mfx-brand-svg { width: 30px; height: 30px; flex: none; filter: drop-shadow(0 4px 10px rgba(234, 88, 12, .26)); }
    .mfx-brand-wordmark { font-size: 13px; font-weight: 600; letter-spacing: -.02em; white-space: nowrap; color: var(--mfx-text); }
    .mfx-brand-wordmark strong { color: var(--mfx-accent-text); font-weight: 800; }

    .mfx-top-nav-wrap { flex: 1; min-width: 0; display: flex; justify-content: center; }
    .mfx-top-nav {
      list-style: none; margin: 0; padding: 0; display: flex; align-items: center; gap: 1px; flex-wrap: nowrap;
    }
    .mfx-top-item { position: relative; }
    .mfx-top-link {
      display: inline-flex; align-items: center; gap: 5px; padding: 7px 9px; border-radius: 10px;
      color: var(--mfx-muted) !important; text-decoration: none !important; font-size: 12.5px; font-weight: 550; white-space: nowrap;
    }
    .mfx-top-link svg { width: 15px; height: 15px; flex: none; }
    .mfx-top-link .mfx-caret svg { width: 12px; height: 12px; opacity: .65; }
    .mfx-top-link:hover { background: var(--mfx-hover); color: var(--mfx-text) !important; }
    .mfx-top-item.is-active > .mfx-top-link {
      background: var(--mfx-accent-soft); color: var(--mfx-accent-text) !important; font-weight: 650;
    }
    .mfx-top-item.is-active > .mfx-top-link svg { color: var(--mfx-accent); }

    /* ホバーで展開するフロスト・サブメニュー（キーボード操作時はサブバーと ⌘K で軽快に移動） */
    .mfx-top-pop {
      position: absolute; top: calc(100% + 6px); left: 0; min-width: 192px; list-style: none; margin: 0; padding: 6px;
      background: var(--mfx-surface); border: 1px solid var(--mfx-border-strong); border-radius: 14px;
      box-shadow: var(--mfx-shadow-lg); z-index: 1040;
      opacity: 0; visibility: hidden; pointer-events: none; transform: translateY(-6px);
    }
    .mfx-top-item:nth-last-child(-n+2) > .mfx-top-pop { left: auto; right: 0; }
    /* リンクとポップオーバーの間の 6px 隙間でホバーが切れないよう透明ブリッジを敷く */
    .mfx-top-pop::before { content: ''; position: absolute; top: -8px; left: 0; right: 0; height: 8px; }
    .mfx-top-item:hover > .mfx-top-pop {
      opacity: 1; visibility: visible; pointer-events: auto; transform: none;
    }
    .mfx-top-pop a {
      display: block; padding: 7px 11px; border-radius: 9px; font-size: 13px; font-weight: 500;
      color: var(--mfx-text) !important; text-decoration: none !important; white-space: nowrap;
    }
    .mfx-top-pop a:hover { background: var(--mfx-hover); }
    .mfx-top-pop a.is-current { background: var(--mfx-accent-soft); color: var(--mfx-accent-text) !important; font-weight: 650; }

    /* 現在セクションのサブタブストリップ */
    .mfx-subbar {
      display: flex; align-items: center; gap: 4px; padding: 5px 14px 7px; border-top: 1px solid var(--mfx-border);
      overflow-x: auto; scrollbar-width: none;
    }
    .mfx-subbar::-webkit-scrollbar { display: none; }
    .mfx-subbar-link {
      display: inline-flex; align-items: center; padding: 4px 12px; border-radius: 999px;
      font-size: 12.5px; font-weight: 550; color: var(--mfx-muted) !important; text-decoration: none !important; white-space: nowrap;
    }
    .mfx-subbar-link:hover { background: var(--mfx-hover); color: var(--mfx-text) !important; }
    .mfx-subbar-link.is-current { background: var(--mfx-accent-soft); color: var(--mfx-accent-text) !important; font-weight: 650; }

    .mfx-topbar-right { display: flex; align-items: center; gap: 8px; flex: none; }
    .mfx-cmd-trigger {
      display: inline-flex; align-items: center; gap: 7px; height: 34px; padding: 0 10px;
      border: 1px solid var(--mfx-border); border-radius: 10px; background: var(--mfx-surface-2);
      color: var(--mfx-muted); font-size: 12.5px; cursor: pointer; white-space: nowrap;
    }
    .mfx-cmd-trigger:hover { background: var(--mfx-surface); border-color: var(--mfx-border-strong); color: var(--mfx-text); }
    .mfx-cmd-trigger svg { width: 14px; height: 14px; flex: none; }
    .mfx-kbd {
      display: inline-flex; align-items: center; justify-content: center; min-width: 20px; height: 20px; padding: 0 5px;
      border: 1px solid var(--mfx-border-strong); border-radius: 6px; background: var(--mfx-surface);
      color: var(--mfx-muted); font-family: inherit; font-size: 11px; font-weight: 600; line-height: 1; box-sizing: border-box;
    }

    /* コンパクト 3 択テーマセグメントコントロール（スライドピル付き） */
    .mfx-theme-seg {
      position: relative; display: grid; grid-template-columns: repeat(3, 30px); padding: 2px;
      border-radius: 10px; background: var(--mfx-surface-2); border: 1px solid var(--mfx-border); isolation: isolate;
    }
    .mfx-theme-seg::before {
      content: ''; position: absolute; top: 2px; bottom: 2px; left: 2px; width: 30px;
      border-radius: 8px; background: var(--mfx-surface);
      box-shadow: 0 2px 6px rgba(15, 23, 42, .10), 0 0 0 1px var(--mfx-border);
      transform: translateX(calc(var(--mfx-seg-idx, 2) * 100%));
      z-index: 0; pointer-events: none;
    }
    html[data-mfx-theme="dark"] .mfx-theme-seg::before {
      background: var(--mfx-hover);
      box-shadow: 0 2px 8px rgba(0, 0, 0, .45), 0 0 0 1px var(--mfx-border-strong);
    }
    .mfx-theme-opt {
      position: relative; z-index: 1; display: inline-flex; align-items: center; justify-content: center;
      width: 30px; height: 28px; padding: 0; border: 0; border-radius: 8px; background: transparent;
      color: var(--mfx-muted); cursor: pointer;
    }
    .mfx-theme-opt svg { width: 14px; height: 14px; }
    .mfx-theme-opt:hover, .mfx-theme-opt.is-active { color: var(--mfx-text); }

    .mfx-icon-btn {
      display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px;
      border: 0; border-radius: 9px; background: transparent; color: var(--mfx-muted); cursor: pointer; flex: none; padding: 0;
    }
    .mfx-icon-btn:hover { background: var(--mfx-hover); color: var(--mfx-text); }
    .mfx-icon-btn svg { width: 16px; height: 16px; }

    /* 本文コンテナ: 通常時は 1180px に中央整列（.container-large の無い旧ページでもトップバーと左右端を揃えてカードにのせる） */
    .container-large, .header-inner-container {
      width: auto !important; max-width: var(--mfx-max-w); margin-left: auto !important; margin-right: auto !important;
      padding-left: 24px; padding-right: 24px; box-sizing: border-box;
    }
    .container-large #main-container, .mf-col-custom-wrapper { width: auto !important; }
    #wrap #main-container {
      background: var(--mfx-surface); border: 1px solid var(--mfx-border); border-radius: var(--mfx-radius);
      box-shadow: var(--mfx-shadow), var(--mfx-inner-hi); padding: 24px 28px; margin-top: 4px !important; margin-bottom: 36px; box-sizing: border-box;
    }
    #wrap :not(.container-large) > #main-container, #wrap > #main-container {
      width: calc(100% - 48px) !important; max-width: calc(var(--mfx-max-w) - 48px) !important;
      margin-left: auto !important; margin-right: auto !important;
    }

    /* 予算設定ページ（#budgets-plan）: 旧 16 列固定グリッド・バナー画像・小計行の色ずれをモダンに整える */
    #budgets-plan, #budgets-plan .row { width: 100% !important; margin-left: 0 !important; margin-right: 0 !important; }
    #budgets-plan .row > [class*="span"] { float: none !important; width: 100% !important; margin-left: 0 !important; }
    #budgets-plan h1.title_header {
      display: flex; align-items: center; gap: 10px; height: auto !important; margin: 0 0 18px !important; padding: 4px 0 !important;
      background: none !important; font-size: 20px !important; font-weight: 800 !important; letter-spacing: -.025em;
      line-height: 1.3 !important; color: var(--mfx-text) !important; text-indent: 0 !important;
    }
    #budgets-plan h1.title_header::before {
      content: ''; width: 5px; height: 1.05em; border-radius: 999px; flex: none;
      background: linear-gradient(180deg, var(--mfx-accent), color-mix(in srgb, var(--mfx-accent) 55%, #fbbf24));
    }
    #budgets-plan table { width: 100% !important; margin-bottom: 18px !important; }
    #budgets-plan table tr.header th {
      background: var(--mfx-surface-2) !important; color: var(--mfx-muted) !important; font-size: 12px; font-weight: 600;
    }
    #budgets-plan table tr.total th, #budgets-plan table tr.total td {
      background: var(--mfx-accent-soft) !important; color: var(--mfx-text) !important; font-weight: 700 !important;
    }
    #budgets-plan table tr.large_category th {
      background: transparent !important; color: var(--mfx-text) !important; font-weight: 500;
    }
    .heading-normal {
      display: flex; align-items: center; gap: 10px; border: 0 !important;
      padding: 4px 0 !important; font-weight: 750 !important; letter-spacing: -.025em;
      background: none !important; color: var(--mfx-text) !important;
    }
    .heading-normal::before {
      content: ''; width: 5px; height: 1.05em; border-radius: 999px; flex: none;
      background: linear-gradient(180deg, var(--mfx-accent), color-mix(in srgb, var(--mfx-accent) 55%, #fbbf24));
    }
    .plus-color { color: var(--mfx-plus) !important; }
    .minus-color { color: var(--mfx-minus) !important; }

    /* タブ・ナビピル */
    .nav-tabs {
      border-bottom: 1px solid var(--mfx-border) !important; display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 20px !important;
    }
    .nav-tabs > li { float: none !important; margin-bottom: -1px !important; }
    .nav-tabs > li > a {
      border: 0 !important; border-bottom: 2px solid transparent !important; border-radius: 10px 10px 0 0 !important;
      padding: 9px 14px !important; color: var(--mfx-muted) !important; font-weight: 500; background: transparent !important;
    }
    .nav-tabs > li > a:hover { color: var(--mfx-text) !important; background: var(--mfx-hover) !important; }
    .nav-tabs > .active > a, .nav-tabs > .active > a:hover {
      color: var(--mfx-accent-text) !important; font-weight: 650; border-bottom-color: var(--mfx-accent) !important; background: transparent !important;
    }
    .nav-pills > li > a { border-radius: 999px !important; color: var(--mfx-muted) !important; padding: 6px 14px !important; font-weight: 500; }
    .nav-pills > li > a:hover { background: var(--mfx-hover) !important; color: var(--mfx-text) !important; }
    .nav-pills > .active > a, .nav-pills > .active > a:hover {
      background: var(--mfx-accent-soft) !important; color: var(--mfx-accent-text) !important; font-weight: 650;
    }

    /* 表 */
    .table {
      border-collapse: separate !important; border-spacing: 0;
      border: 1px solid var(--mfx-border) !important; border-radius: 14px; background: var(--mfx-surface);
    }
    .table thead tr:first-child th:first-child { border-top-left-radius: 14px; }
    .table thead tr:first-child th:last-child { border-top-right-radius: 14px; }
    .table tbody tr:last-child td:first-child { border-bottom-left-radius: 14px; }
    .table tbody tr:last-child td:last-child { border-bottom-right-radius: 14px; }
    .table thead th {
      background: var(--mfx-surface-2) !important; color: var(--mfx-muted) !important;
      font-weight: 600; font-size: 11.5px; letter-spacing: .02em;
      border: 0 !important; border-bottom: 1px solid var(--mfx-border) !important;
    }
    .table tbody th {
      background: var(--mfx-surface-2) !important; color: var(--mfx-text) !important;
      font-weight: 600; border: 0 !important; border-top: 1px solid var(--mfx-border) !important;
      vertical-align: middle !important;
    }
    .table td {
      border: 0 !important; border-top: 1px solid var(--mfx-border) !important;
      padding-top: 10px !important; padding-bottom: 10px !important; vertical-align: middle !important;
    }
    .table tbody tr:first-child td, .table tbody tr:first-child th { border-top: 0 !important; }
    .table-hover tbody tr:hover td { background: var(--mfx-hover) !important; }
    .table td.amount, .table td.number { font-variant-numeric: tabular-nums; }

    /* ボタン・入力欄・モーダル・アラート */
    .btn {
      background-image: none !important; text-shadow: none !important; box-shadow: none !important;
      background-color: var(--mfx-surface) !important; color: var(--mfx-text) !important;
      border: 1px solid var(--mfx-border-strong) !important; border-radius: 10px !important; font-weight: 500;
    }
    .btn:hover { background-color: var(--mfx-hover) !important; border-color: var(--mfx-muted) !important; }
    .btn.active { background-color: var(--mfx-accent-soft) !important; border-color: var(--mfx-accent) !important; color: var(--mfx-accent-text) !important; font-weight: 600; }
    .btn.btn-warning, .btn.btn-primary { background-color: var(--mfx-accent) !important; border-color: var(--mfx-accent) !important; color: var(--mfx-on-accent) !important; }
    .btn.btn-success { background-color: #15803d !important; border-color: #15803d !important; color: #fff !important; }
    .btn.btn-danger { background-color: #b91c1c !important; border-color: #b91c1c !important; color: #fff !important; }
    .btn-warning:hover, .btn-primary:hover, .btn-success:hover, .btn-danger:hover { filter: brightness(.94); }
    html[data-mfx-theme="dark"] .btn.btn-warning, html[data-mfx-theme="dark"] .btn.btn-primary {
      background-color: var(--mfx-accent-soft) !important; border-color: rgba(251, 146, 60, .45) !important; color: var(--mfx-accent-text) !important;
    }
    html[data-mfx-theme="dark"] .btn.btn-warning:hover, html[data-mfx-theme="dark"] .btn.btn-primary:hover {
      background-color: rgba(251, 146, 60, .2) !important; filter: none;
    }
    .cf-new-btn img { display: none !important; }
    .cf-new-btn {
      box-sizing: border-box !important; height: 34px !important; width: auto !important; padding: 0 14px !important; line-height: 1 !important;
      display: inline-flex !important; align-items: center; justify-content: center; vertical-align: middle; font-weight: 600 !important;
    }
    input[type="text"], input[type="search"], input[type="number"], input[type="password"], select, textarea {
      border-radius: 10px !important; border: 1px solid var(--mfx-border-strong) !important; box-shadow: none !important;
      background-color: var(--mfx-surface) !important; color: var(--mfx-text) !important;
    }
    input:disabled, select:disabled, textarea:disabled { background-color: var(--mfx-surface-2) !important; color: var(--mfx-muted) !important; }
    input:not([type="checkbox"]):not([type="radio"]):focus, select:focus, textarea:focus,
    input[type="checkbox"]:focus-visible, input[type="radio"]:focus-visible,
    .btn:focus-visible, .mfx-own button:focus-visible, .mfx-own a:focus-visible {
      outline: 2px solid transparent !important; box-shadow: var(--mfx-ring) !important; border-color: var(--mfx-accent) !important;
    }
    #mfx-filter::-webkit-search-cancel-button, #mfx-palette-input::-webkit-search-cancel-button {
      -webkit-appearance: none; appearance: none;
    }
    .dropdown-menu {
      border-radius: 14px !important; border: 1px solid var(--mfx-border-strong) !important;
      box-shadow: var(--mfx-shadow-lg) !important; background: var(--mfx-surface) !important; padding: 6px !important;
    }
    .dropdown-menu a { color: var(--mfx-text) !important; border-radius: 8px !important; }
    .dropdown-menu a:hover, .dropdown-menu a:focus, .dropdown-submenu:hover > a { background: var(--mfx-hover) !important; background-image: none !important; }
    .dropdown-menu .active > a { background: var(--mfx-accent-soft) !important; color: var(--mfx-accent-text) !important; }
    .dropdown-menu .disabled > a { color: var(--mfx-muted) !important; }

    .modal {
      border-radius: 18px !important; border: 1px solid var(--mfx-border-strong) !important;
      box-shadow: var(--mfx-shadow-lg) !important; background: var(--mfx-surface) !important;
    }
    .modal-header { border-bottom: 1px solid var(--mfx-border) !important; border-radius: 18px 18px 0 0; padding: 18px 22px !important; }
    .modal-body { padding: 22px !important; }
    .modal-footer {
      background: var(--mfx-surface-2) !important; border-top: 1px solid var(--mfx-border) !important;
      border-radius: 0 0 18px 18px; box-shadow: none !important; padding: 14px 22px !important;
    }
    .modal-backdrop { -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); }
    .alert {
      border-radius: 14px !important; border: 1px solid var(--mfx-border) !important;
      border-left: 4px solid var(--mfx-accent) !important; text-shadow: none !important;
    }
    .alert.alert-success { border-left-color: var(--mfx-good) !important; }
    .alert.alert-danger, .alert.alert-error { border-left-color: var(--mfx-minus) !important; }
    .alert.alert-info { border-left-color: var(--mfx-plus) !important; }
    .progress {
      border-radius: 999px !important; box-shadow: none !important;
      background-color: var(--mfx-surface-2) !important; background-image: none !important;
    }
    .progress .bar { border-radius: 999px !important; box-shadow: none !important; background-image: none !important; }

    /* 広告の列を消して本文を広げる */
    .mf-col-custom-ad, [class*="tag-manager-ad"], [id^="div-gpt-ad"], iframe[id^="google_ads"] { display: none !important; }
    .mf-col-custom-content-body { width: 100% !important; float: none !important; }

    /* === 入出金ページ: 1 行コマンドヘッダー + 右ペイン並列カレンダー === */
    #kakeibo p.explain, #in_out p.explain { display: none !important; }
    .mfx-cf #monthly_total,
    .mfx-cf #kakeibo > h1, .mfx-cf #kakeibo > h2,
    .mfx-cf #in_out > h1.heading-normal, .mfx-cf #in_out > h3.heading-normal,
    .mfx-cf #in_out > .date_range { display: none !important; }
    .mfx-cf:not(.mfx-cal-open) #kakeibo .mf-col-custom-body { display: none !important; }
    .mfx-cf:not(.mfx-cal-open) #transaction > .mf-col-custom-wrapper { display: none !important; }

    /* カレンダー展開時: 1380px 以上では左に明細、右に sticky カレンダーの 2 ペイン並列。未満では縦積みにフォールバック */
    .mfx-cf #transaction { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-items: start; }
    .mfx-cf #transaction::before, .mfx-cf #transaction::after { display: none !important; }
    .mfx-cf #transaction > * { grid-column: 1 / -1; min-width: 0; }
    .mfx-cf #transaction > #mfx-kpi-shell { grid-row: 1; }
    .mfx-cf.mfx-cal-open #transaction > .mf-col-custom-wrapper {
      min-width: 0; overflow-x: hidden;
      background: var(--mfx-surface-2); border: 1px solid var(--mfx-border); border-radius: 16px;
      padding: 14px; box-sizing: border-box;
    }
    @media (min-width: 1320px) {
      .mfx-cf.mfx-cal-open #transaction {
        grid-template-columns: minmax(0, 1fr) clamp(380px, 29vw, 420px); gap: 22px;
      }
      .mfx-cf.mfx-cal-open #transaction > #in_out { grid-column: 1; grid-row: 2; }
      .mfx-cf.mfx-cal-open #transaction > .mf-col-custom-wrapper {
        grid-column: 2; grid-row: 2; position: sticky; top: calc(var(--mfx-topbar-h, 76px) + 12px);
        max-height: calc(100vh - var(--mfx-topbar-h, 76px) - 24px); overflow-y: auto;
      }
    }

    /* 1 行コマンドヘッダー */
    .mfx-kpi-shell { display: flex; flex-direction: column; gap: 10px; margin: 0 0 6px; clear: both; }
    .mfx-cf-header {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
      padding-bottom: 4px;
    }
    .mfx-cf-title-group { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; }
    .mfx-cf-title {
      margin: 0 !important; font-size: 22px !important; font-weight: 800 !important; letter-spacing: -.03em;
      color: var(--mfx-text) !important; line-height: 1.2 !important;
    }
    .mfx-month-picker {
      display: inline-flex; align-items: center; gap: 4px; padding: 3px;
      background: var(--mfx-surface-2); border: 1px solid var(--mfx-border); border-radius: 12px;
    }
    .mfx-month-btn {
      display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; padding: 0;
      border: 0; border-radius: 9px; background: transparent; color: var(--mfx-muted); cursor: pointer;
    }
    .mfx-month-btn:hover { background: var(--mfx-surface); color: var(--mfx-text); box-shadow: 0 1px 3px rgba(15, 23, 42, .08); }
    .mfx-month-btn svg { width: 15px; height: 15px; }
    .mfx-period-label {
      padding: 0 10px; font-size: 13.5px; font-weight: 700; font-variant-numeric: tabular-nums;
      color: var(--mfx-text); white-space: nowrap;
    }
    .mfx-today-btn {
      height: 34px; padding: 0 11px; border: 1px solid var(--mfx-border-strong); border-radius: 10px;
      background: var(--mfx-surface); color: var(--mfx-muted); font-size: 12.5px; font-weight: 600; cursor: pointer; white-space: nowrap;
    }
    .mfx-today-btn:hover { background: var(--mfx-hover); color: var(--mfx-text); }
    .mfx-cf-header-actions { display: flex; align-items: center; gap: 8px; }
    #mfx-cal-toggle {
      display: inline-flex; align-items: center; gap: 7px; height: 36px; padding: 0 13px; border-radius: 11px;
      border: 1px solid var(--mfx-border-strong); background: var(--mfx-surface); color: var(--mfx-text);
      font-size: 13px; font-weight: 550; cursor: pointer; white-space: nowrap;
    }
    #mfx-cal-toggle:hover { background: var(--mfx-hover); }
    #mfx-cal-toggle.is-active { background: var(--mfx-accent-soft); border-color: var(--mfx-accent); color: var(--mfx-accent-text); font-weight: 650; }
    #mfx-cal-toggle svg { width: 15px; height: 15px; color: var(--mfx-muted); }
    #mfx-cal-toggle.is-active svg { color: var(--mfx-accent); }

    /* コンパクト＆リッチ KPI 3 カード + キャッシュフローバー */
    #mfx-summary { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; align-items: stretch; }
    .mfx-stat {
      position: relative; overflow: hidden; display: flex; flex-direction: column; justify-content: space-between; min-height: 88px;
      background: linear-gradient(180deg, var(--mfx-surface), var(--mfx-surface-2));
      border: 1px solid var(--mfx-border); border-radius: 15px;
      padding: 13px 18px; box-sizing: border-box; box-shadow: var(--mfx-inner-hi);
    }
    .mfx-stat::before {
      content: ''; position: absolute; inset: 0 0 auto 0; height: 3px; opacity: .85; background: var(--mfx-border);
    }
    .mfx-stat.is-income::before { background: linear-gradient(90deg, var(--mfx-plus), transparent 85%); }
    .mfx-stat.is-expense::before { background: linear-gradient(90deg, var(--mfx-minus), transparent 85%); }
    .mfx-stat.is-balance::before { background: linear-gradient(90deg, var(--mfx-accent), #fbbf24 55%, transparent 90%); }
    .mfx-stat::after {
      content: ''; position: absolute; inset: 0; pointer-events: none; opacity: 0;
      background: radial-gradient(240px circle at var(--mfx-mx, 50%) var(--mfx-my, 50%), var(--mfx-spot), transparent 65%);
    }
    .mfx-stat:hover::after { opacity: 1; }
    .mfx-stat > * { position: relative; z-index: 1; }
    .mfx-stat-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .mfx-stat-label { font-size: 12px; font-weight: 600; color: var(--mfx-muted); }
    .mfx-stat-icon {
      display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 9px;
      background: var(--mfx-surface); border: 1px solid var(--mfx-border); color: var(--mfx-muted);
    }
    .mfx-stat-icon svg { width: 14px; height: 14px; }
    .mfx-stat.is-income .mfx-stat-icon { background: var(--mfx-plus-soft); border-color: transparent; color: var(--mfx-plus); }
    .mfx-stat.is-expense .mfx-stat-icon { background: var(--mfx-minus-soft); border-color: transparent; color: var(--mfx-minus); }
    .mfx-stat.is-balance .mfx-stat-icon { background: var(--mfx-accent-soft); border-color: transparent; color: var(--mfx-accent-text); }
    .mfx-stat-value {
      font-size: clamp(20px, 2vw, 25px); font-weight: 800; letter-spacing: -.03em; font-variant-numeric: tabular-nums;
      margin-top: 4px; line-height: 1.15; white-space: nowrap;
    }
    .mfx-stat-sub { display: flex; align-items: center; gap: 8px; margin-top: 7px; min-height: 18px; }
    .mfx-stat-meta { font-size: 11.5px; color: var(--mfx-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
    .mfx-stat-meter { flex: 1; height: 5px; border-radius: 999px; background: var(--mfx-border); overflow: hidden; }
    .mfx-stat-meter-fill {
      display: block; height: 100%; border-radius: 999px;
      background: linear-gradient(90deg, var(--mfx-minus), color-mix(in srgb, var(--mfx-minus) 70%, var(--mfx-accent)));
      transform-origin: left center;
    }
    .mfx-rate-badge {
      display: inline-flex; align-items: center; padding: 2px 9px; border-radius: 999px;
      font-size: 11.5px; font-weight: 650; font-variant-numeric: tabular-nums;
    }
    .mfx-rate-badge.is-good { background: var(--mfx-good-soft); color: var(--mfx-good); }
    .mfx-rate-badge.is-bad { background: var(--mfx-minus-soft); color: var(--mfx-minus); }

    .mfx-cf-flow {
      padding: 8px 14px 10px; border-radius: 13px; background: var(--mfx-surface-2); border: 1px solid var(--mfx-border);
    }
    .mfx-cf-flow[hidden] { display: none !important; }
    .mfx-cf-flow-meta {
      display: flex; justify-content: space-between; align-items: center; gap: 8px;
      font-size: 11.5px; font-weight: 600; color: var(--mfx-muted); margin-bottom: 6px; font-variant-numeric: tabular-nums;
    }
    .mfx-cf-flow-track {
      display: flex; gap: 3px; height: 7px; border-radius: 999px; overflow: hidden; background: var(--mfx-border);
    }
    .mfx-cf-flow-seg { display: block; height: 100%; border-radius: 999px; transform-origin: left center; }
    .mfx-cf-flow-seg[hidden] { display: none; }
    .mfx-cf-flow-seg.is-spend { background: linear-gradient(90deg, var(--mfx-minus), #f43f5e); }
    .mfx-cf-flow-seg.is-save { background: linear-gradient(90deg, #16a34a, #22c55e); }
    .mfx-cf-flow-seg.is-over { background: linear-gradient(90deg, #f59e0b, var(--mfx-minus)); }

    /* 入出金統合ツールバー */
    .mfx-toolbar {
      display: flex; flex-direction: column; gap: 10px; padding: 12px 14px; margin: 4px 0 12px;
      background: var(--mfx-surface-2); border: 1px solid var(--mfx-border); border-radius: 15px; clear: both;
    }
    .mfx-toolbar-top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .mfx-search-wrap { position: relative; flex: 1 1 260px; min-width: 200px; display: flex; align-items: center; }
    .mfx-search-icon { position: absolute; left: 12px; display: inline-flex; color: var(--mfx-muted); pointer-events: none; }
    .mfx-search-icon svg { width: 15px; height: 15px; }
    #mfx-filter {
      width: 100%; height: 36px; margin: 0 !important; padding: 0 38px 0 36px !important; box-sizing: border-box !important;
      font-size: 13.5px !important; background: var(--mfx-surface) !important;
    }
    .mfx-search-kbd { position: absolute; right: 9px; pointer-events: none; }
    .mfx-search-clear { position: absolute; right: 4px; width: 26px; height: 26px; }
    .mfx-select {
      height: 36px !important; margin: 0 !important; padding: 0 10px !important; font-size: 13px !important;
      max-width: 200px; box-sizing: border-box !important; cursor: pointer;
    }
    .mfx-reset-btn {
      height: 36px; padding: 0 12px; border: 1px solid var(--mfx-border-strong); border-radius: 10px;
      background: var(--mfx-surface); color: var(--mfx-muted); font-size: 12.5px; font-weight: 550; cursor: pointer; white-space: nowrap;
    }
    .mfx-reset-btn:hover { background: var(--mfx-hover); color: var(--mfx-text); }

    .mfx-toolbar-bottom { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    .mfx-chips {
      position: relative; display: inline-flex; align-items: center; gap: 2px; padding: 3px; max-width: 100%;
      overflow-x: auto; scrollbar-width: none;
      border-radius: 999px; background: var(--mfx-surface); border: 1px solid var(--mfx-border); isolation: isolate;
    }
    .mfx-chips::-webkit-scrollbar { display: none; }
    .mfx-chip-glider {
      position: absolute; top: 3px; bottom: 3px; left: 0; border-radius: 999px; pointer-events: none; z-index: 0; opacity: 0;
      background: var(--mfx-accent-soft); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--mfx-accent) 45%, transparent);
    }
    .mfx-chip {
      position: relative; z-index: 1; display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 12px;
      border: 0; border-radius: 999px; background: transparent;
      color: var(--mfx-muted); font-size: 12.5px; font-weight: 500; cursor: pointer; white-space: nowrap;
    }
    .mfx-chip:hover { color: var(--mfx-text); }
    .mfx-chip.is-active { color: var(--mfx-accent-text); font-weight: 650; }
    .mfx-chip-badge {
      display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; padding: 0 5px;
      border-radius: 999px; background: var(--mfx-warn-badge-bg); color: var(--mfx-warn-badge-fg); font-size: 11px; font-weight: 700;
      font-variant-numeric: tabular-nums; box-sizing: border-box;
    }
    .mfx-toggle-pill {
      display: inline-flex; align-items: center; gap: 7px; height: 34px; padding: 0 13px;
      border: 1px solid var(--mfx-border-strong); border-radius: 999px; background: var(--mfx-surface);
      color: var(--mfx-muted); font-size: 12.5px; font-weight: 500; cursor: pointer; white-space: nowrap;
    }
    .mfx-toggle-pill:hover { background: var(--mfx-hover); color: var(--mfx-text); }
    .mfx-toggle-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--mfx-border-strong); }
    .mfx-toggle-pill.is-active {
      background: var(--mfx-accent-soft); border-color: var(--mfx-accent); color: var(--mfx-accent-text); font-weight: 600;
    }
    .mfx-toggle-pill.is-active .mfx-toggle-dot { background: var(--mfx-accent); }

    .mfx-live-summary {
      margin-left: auto; display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
      font-size: 12.5px; font-variant-numeric: tabular-nums;
    }
    .mfx-live-count { color: var(--mfx-muted); font-weight: 600; }
    .mfx-live-note { color: var(--mfx-muted); font-size: 11.5px; }
    .mfx-live-warn {
      padding: 2px 9px; border-radius: 999px; background: var(--mfx-warn-bg); color: var(--mfx-warn-text);
      font-size: 11.5px; font-weight: 600;
    }
    .mfx-live-pill { padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 650; }
    .mfx-live-pill.is-plus { background: var(--mfx-plus-soft); color: var(--mfx-plus); }
    .mfx-live-pill.is-minus { background: var(--mfx-minus-soft); color: var(--mfx-minus); }

    /* 明細テーブル（フローティング・トップバー直下にピタッと sticky 追従） */
    #cf-detail-table thead th { position: sticky; top: var(--mfx-topbar-h, 76px); z-index: 2; padding: 10px 9px !important; font-size: 11.5px; }
    #cf-detail-table td { padding: 9px 9px !important; font-size: 13px; }
    #cf-detail-table td.date { white-space: nowrap; color: var(--mfx-muted); font-variant-numeric: tabular-nums; }
    #cf-detail-table td.amount { text-align: right; font-weight: 700; white-space: nowrap; font-variant-numeric: tabular-nums; }
    #cf-detail-table tr.mfx-major-spend td.amount { font-weight: 800; letter-spacing: -.01em; }
    #cf-detail-table .btn-small { padding: 3px 9px !important; font-size: 12px !important; border-radius: 8px !important; }
    #cf-detail-table tr.mfx-transfer-row td { opacity: .76; }
    #cf-detail-table tr.mf-grayout td { opacity: .52; }
    #cf-detail-table tbody tr:hover td:first-child { box-shadow: inset 3px 0 0 var(--mfx-accent); }
    #cf-detail-table td.lctg[data-mfx-tone] { position: relative; padding-left: 22px !important; }
    #cf-detail-table td.lctg[data-mfx-tone]::before {
      content: ''; position: absolute; left: 9px; top: 50%; width: 7px; height: 7px; border-radius: 50%;
      transform: translateY(-50%); pointer-events: none;
      background: var(--mfx-cat-dot, var(--mfx-tone-neutral));
    }
    #cf-detail-table td.lctg[data-mfx-tone="coral"] { --mfx-cat-dot: var(--mfx-tone-coral); }
    #cf-detail-table td.lctg[data-mfx-tone="teal"] { --mfx-cat-dot: var(--mfx-tone-teal); }
    #cf-detail-table td.lctg[data-mfx-tone="pink"] { --mfx-cat-dot: var(--mfx-tone-pink); }
    #cf-detail-table td.lctg[data-mfx-tone="violet"] { --mfx-cat-dot: var(--mfx-tone-violet); }
    #cf-detail-table td.lctg[data-mfx-tone="sky"] { --mfx-cat-dot: var(--mfx-tone-sky); }
    #cf-detail-table td.lctg[data-mfx-tone="indigo"] { --mfx-cat-dot: var(--mfx-tone-indigo); }
    #cf-detail-table td.lctg[data-mfx-tone="emerald"] { --mfx-cat-dot: var(--mfx-tone-emerald); }
    #cf-detail-table td.lctg[data-mfx-tone="income"] { --mfx-cat-dot: var(--mfx-tone-income); }
    #cf-detail-table td.lctg[data-mfx-tone="slate"] { --mfx-cat-dot: var(--mfx-tone-slate); }
    #cf-detail-table td.lctg[data-mfx-tone="warn"] { --mfx-cat-dot: var(--mfx-tone-warn); }

    /* === ホーム画面: 最上段に全幅の総資産ヒーローバナー + 下段 12 カラム Bento Grid === */
    /* DOM を動かさず display: contents でカード群を 1 つの 12 カラムグリッドへフラット展開する */
    body:has(#home) .container-large #main-container {
      background: transparent !important; border: 0 !important; box-shadow: none !important; padding: 0 !important;
    }
    body:has(#home) #js-content-body {
      display: grid !important; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 20px; align-items: start;
      grid-auto-flow: dense;
    }
    body:has(#home) :where(#js-content-body, .home-col-assets, .home-col-assets > .main-container-margin-top, .mf-col-custom-home, #js-mf-main-content, #js-mf-main-content > div)::before,
    body:has(#home) :where(#js-content-body, .home-col-assets, .home-col-assets > .main-container-margin-top, .mf-col-custom-home, #js-mf-main-content, #js-mf-main-content > div)::after {
      display: none !important;
    }
    body:has(#home) :where(.home-col-assets, .home-col-assets > .main-container-margin-top, .mf-col-custom-home, #js-mf-main-content, #js-mf-main-content > div) {
      display: contents !important;
    }
    /* :where() で詳細度を下げ、下の個別 span 指定が確実に勝つようにし、.modal や空の clearfix は除外する */
    body:has(#home) :where(section#user-info, section.accounts, #js-mf-main-content > div > :not(.modal, .modal-backdrop, .clearfix, .clear, script, style, link, input)) {
      background-color: var(--mfx-surface) !important; background-image: none !important;
      border: 1px solid var(--mfx-border); border-radius: var(--mfx-radius);
      box-shadow: var(--mfx-shadow), var(--mfx-inner-hi); padding: 24px !important; margin: 0 !important;
      box-sizing: border-box; min-width: 0; grid-column: span 6; order: 20;
    }
    body:has(#home) :where(section#user-info, section.accounts, #js-mf-main-content > div > :not(.modal, .modal-backdrop, .clearfix, .clear, script, style, link, input)):hover {
      background-image: radial-gradient(340px circle at var(--mfx-mx, 50%) var(--mfx-my, 50%), var(--mfx-spot), transparent 65%) !important;
    }
    /* 総資産ヒーローバナー: 最上段に全幅で堂々配置 */
    body:has(#home) section#user-info {
      grid-column: 1 / -1 !important; order: 1;
      background-image: var(--mfx-hero-bg) !important;
      padding: 26px 30px !important;
      border-color: color-mix(in srgb, var(--mfx-accent) 22%, var(--mfx-border));
    }
    body:has(#home) section#user-info:hover {
      background-image: radial-gradient(420px circle at var(--mfx-mx, 50%) var(--mfx-my, 50%), var(--mfx-spot), transparent 65%), var(--mfx-hero-bg) !important;
    }
    body:has(#home) section#user-info .heading-radius-box {
      font-size: clamp(26px, 3vw, 36px) !important; font-weight: 800 !important;
      font-variant-numeric: tabular-nums; letter-spacing: -.03em; line-height: 1.2;
    }
    body:has(#home) section#cf-info { grid-column: span 7; order: 2; }
    body:has(#home) div#cf-latest { grid-column: span 5; order: 3; }
    body:has(#home) section#assets-info { grid-column: span 7; order: 4; }
    body:has(#home) div.home-manualinput-cfinfo { grid-column: span 5; order: 5; }
    body:has(#home) section#registered-accounts { grid-column: span 7; order: 6; }
    body:has(#home) section#registered-manual-accounts { grid-column: span 5; order: 7; }

    /* レスポンシブ */
    @media (max-width: 1220px) {
      .mfx-brand-wordmark, .mfx-cmd-label { display: none; }
      .mfx-top-link { padding: 6px 8px; font-size: 12.5px; gap: 4px; }
    }
    @media (max-width: 1120px) {
      body:has(#home) #js-content-body { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      body:has(#home) :where(section.accounts, #js-mf-main-content > div > :not(.modal, .modal-backdrop, .clearfix, .clear, script, style, link, input)) {
        grid-column: span 1;
      }
      body:has(#home) :is(section#cf-info, section#assets-info) { grid-column: 1 / -1; }
    }
    @media (max-width: 860px) {
      .mfx-topbar { padding: 0 12px; }
      .mfx-top-nav-wrap { overflow-x: auto; justify-content: flex-start; scrollbar-width: none; }
      .mfx-top-nav-wrap::-webkit-scrollbar { display: none; }
      .mfx-top-pop { display: none !important; }
      .container-large, .header-inner-container { padding-left: 14px; padding-right: 14px; }
      #wrap #main-container { padding: 16px 14px; }
      #wrap :not(.container-large) > #main-container, #wrap > #main-container { width: calc(100% - 28px) !important; }
      #mfx-summary { grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); }
      body:has(#home) #js-content-body { grid-template-columns: minmax(0, 1fr); }
      body:has(#home) :where(section#user-info, section.accounts, #js-mf-main-content > div > :not(.modal, .modal-backdrop, .clearfix, .clear, script, style, link, input)) {
        grid-column: 1 / -1;
      }
    }

    /* コマンドパレット */
    .mfx-palette-backdrop {
      position: fixed; inset: 0; z-index: 2000; display: flex; align-items: flex-start; justify-content: center;
      padding: 12vh 16px 24px; background: rgba(7, 9, 14, .48); -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px);
      box-sizing: border-box;
    }
    .mfx-palette-backdrop[hidden] { display: none !important; }
    .mfx-palette {
      width: 100%; max-width: 580px; max-height: 70vh; display: flex; flex-direction: column; overflow: hidden;
      background: var(--mfx-surface);
      border: 1px solid var(--mfx-border-strong); border-radius: 20px;
      box-shadow: var(--mfx-shadow-lg), var(--mfx-inner-hi);
    }
    .mfx-palette-head {
      display: flex; align-items: center; gap: 10px; padding: 14px 18px; border-bottom: 1px solid var(--mfx-border);
    }
    .mfx-palette-icon { display: inline-flex; color: var(--mfx-muted); }
    .mfx-palette-icon svg { width: 18px; height: 18px; }
    #mfx-palette-input {
      flex: 1; border: 0 !important; background: transparent !important; box-shadow: none !important;
      font-size: 15px !important; padding: 4px 0 !important; margin: 0 !important; color: var(--mfx-text) !important;
    }
    #mfx-palette-input:focus { outline: none !important; box-shadow: none !important; }
    .mfx-palette-list { overflow-y: auto; padding: 8px; flex: 1; }
    .mfx-palette-group {
      padding: 8px 10px 4px; font-size: 11px; font-weight: 700; letter-spacing: .04em; color: var(--mfx-muted);
    }
    .mfx-palette-item {
      display: flex; align-items: center; gap: 10px; width: 100%; padding: 9px 11px; border: 0; border-radius: 11px;
      background: transparent; color: var(--mfx-text); font-size: 13.5px; cursor: pointer; text-align: left; box-sizing: border-box;
    }
    .mfx-palette-item.is-selected { background: var(--mfx-accent-soft); color: var(--mfx-accent-text); font-weight: 600; }
    .mfx-palette-item-ic { display: inline-flex; color: var(--mfx-muted); flex: none; }
    .mfx-palette-item.is-selected .mfx-palette-item-ic { color: var(--mfx-accent); }
    .mfx-palette-item-ic svg { width: 16px; height: 16px; }
    .mfx-palette-item-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .mfx-palette-item-group { font-size: 11px; color: var(--mfx-muted); font-weight: 500; flex: none; }
    .mfx-palette-empty { padding: 28px 16px; text-align: center; color: var(--mfx-muted); font-size: 13.5px; }
    .mfx-palette-foot {
      display: flex; flex-wrap: wrap; align-items: center; gap: 14px; padding: 10px 18px;
      border-top: 1px solid var(--mfx-border); background: var(--mfx-surface-2); color: var(--mfx-muted); font-size: 11.5px;
    }
    .mfx-palette-foot span { display: inline-flex; align-items: center; gap: 4px; }

    /* グラフ（Highcharts）の文字と罫線を配色に合わせる */
    .highcharts-background { fill: transparent !important; }
    .highcharts-container text { fill: var(--mfx-muted) !important; color: var(--mfx-muted) !important; }
    .highcharts-grid-line, .highcharts-axis-line, .highcharts-tick { stroke: var(--mfx-border) !important; }

    /* ダークモード: 色を読んで付けたクラス（darkify）で置き換える */
    html[data-mfx-theme="dark"] .mfx-dk-bg1 { background-color: var(--mfx-surface) !important; }
    html[data-mfx-theme="dark"] .mfx-dk-bg2 { background-color: var(--mfx-surface-2) !important; }
    html[data-mfx-theme="dark"] .mfx-dk-bgt { background-color: var(--mfx-dk-bg) !important; }
    html[data-mfx-theme="dark"] .mfx-dk-fg1 { color: var(--mfx-text) !important; }
    html[data-mfx-theme="dark"] .mfx-dk-fg2 { color: var(--mfx-muted) !important; }
    html[data-mfx-theme="dark"] .mfx-dk-fgt { color: var(--mfx-dk-fg) !important; }
    html[data-mfx-theme="dark"] .mfx-dk-bd { border-color: var(--mfx-border) !important; }
    html[data-mfx-theme="dark"] .right-nav img[src*="icon_bell"] { filter: brightness(0) invert(.85); }
    html[data-mfx-theme="dark"] #wrap canvas:not(.mfx-chart) { filter: invert(1) hue-rotate(180deg); }

    /* カレンダー（右ペイン並列にも 1px もはみ出さず収まる幅制御） */
    #kakeibo .fc, #kakeibo .fc-content, #kakeibo .fc-view, #kakeibo .fc-border-separate {
      width: 100% !important; max-width: 100% !important; min-width: 0 !important; box-sizing: border-box !important;
    }
    #kakeibo .monthController { float: none !important; width: auto !important; margin: 0 0 10px !important; }
    #kakeibo .monthController > div { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    #kakeibo .monthController > div > div { float: none !important; width: auto !important; margin: 0 !important; }
    #kakeibo .fc-header-title h2 { margin: 0 6px; font-size: 15px; font-weight: 750; line-height: 30px; font-variant-numeric: tabular-nums; letter-spacing: -.02em; }
    #kakeibo .fc-button {
      display: inline-flex; align-items: center; height: 30px; padding: 0 10px; margin: 0 !important; box-sizing: border-box; cursor: pointer;
      border: 1px solid var(--mfx-border-strong) !important; border-radius: 9px !important; background: var(--mfx-surface) !important; color: var(--mfx-text) !important;
    }
    #kakeibo .fc-button:hover { background: var(--mfx-hover) !important; }
    #kakeibo :is(.fc-button-inner, .fc-button-content) {
      float: none !important; height: auto !important; margin: 0 !important; padding: 0 !important; border: 0 !important;
      background: transparent !important; color: inherit !important; font-size: 12.5px; font-weight: 500; line-height: 1;
    }
    #kakeibo .fc-button-effect { display: none !important; }
    #kakeibo .fc-widget-header { padding: 6px 0 !important; font-size: 11.5px; font-weight: 600; color: var(--mfx-muted) !important; background: var(--mfx-surface-2) !important; }
    #kakeibo :is(.fc-widget-header, .fc-widget-content) { border-color: var(--mfx-border) !important; }
    #kakeibo th.fc-sun, #kakeibo td.fc-sun .fc-day-number { color: var(--mfx-minus) !important; }
    #kakeibo th.fc-sat, #kakeibo td.fc-sat .fc-day-number { color: var(--mfx-plus) !important; }
    #kakeibo .fc-day-number { float: none !important; padding: 4px 6px 0 !important; text-align: left; font-size: 11.5px; font-weight: 600; color: var(--mfx-muted); }
    #kakeibo .fc-today { background: var(--mfx-accent-soft) !important; }
    #kakeibo .fc-today .fc-day-number { color: var(--mfx-accent-text) !important; font-weight: 750; }
    #kakeibo td.fc-other-month { background: var(--mfx-surface-2) !important; }
    #kakeibo .fc-other-month .fc-day-number, #kakeibo .mfx-ev-other { opacity: .35; }
    #kakeibo :is(.fc-event, .fc-event-inner) { background: transparent !important; border-color: transparent !important; }
    #kakeibo .fc-event-title { font-size: 11.5px; line-height: 1.4; font-variant-numeric: tabular-nums; }
    #kakeibo .fc-event .minus-color { font-size: 12px; font-weight: 600; }
    #kakeibo .calender-edit-item { opacity: .22; }
    #kakeibo td.fc-widget-content:hover .calender-edit-item, #kakeibo .calender-edit-item:focus-visible { opacity: 1; }
    #kakeibo td.fc-widget-content.mfx-spend {
      background-image: linear-gradient(90deg, var(--mfx-minus), #f43f5e) !important; background-repeat: no-repeat !important;
      background-position: left bottom !important; background-size: calc(var(--mfx-spend) * 100%) 4px !important;
    }

    /* 補助クラス */
    tr.mfx-hidden { display: none; }
    tr.mfx-uncategorized td { background: var(--mfx-warn-bg) !important; }
    tr.mfx-uncategorized td:first-child { box-shadow: inset 3.5px 0 0 var(--mfx-warn); }
    td.mfx-share {
      background-image: linear-gradient(to right, color-mix(in srgb, var(--mfx-minus) 20%, transparent) var(--mfx-share), transparent 0) !important;
      font-variant-numeric: tabular-nums;
    }

    /* アニメーション（OS で「視差効果を減らす」が有効なら無効化） */
    @media (prefers-reduced-motion: no-preference) {
      @keyframes mfx-rise {
        from { opacity: 0; transform: translateY(12px) scale(.99); }
        to { opacity: 1; transform: none; }
      }
      @keyframes mfx-pop {
        from { opacity: 0; transform: translateY(-10px) scale(.96); }
        to { opacity: 1; transform: none; }
      }
      @keyframes mfx-grow-x {
        from { transform: scaleX(0); }
        to { transform: scaleX(1); }
      }
      @keyframes mfx-backdrop-in {
        from { opacity: 0; }
        to { opacity: 1; }
      }

      .mfx-topbar { animation: mfx-rise .4s cubic-bezier(.22, 1, .36, 1) backwards; }
      .container-large #main-container,
      body:has(#home) :where(section#user-info, section.accounts, #js-mf-main-content > div > *),
      .mfx-stat, .mfx-cf-flow, .mfx-toolbar, .mfx-cal-open #transaction > .mf-col-custom-wrapper {
        animation: mfx-rise .5s cubic-bezier(.22, 1, .36, 1) backwards;
      }
      body:has(#home) section#cf-info, .mfx-stat:nth-child(2) { animation-delay: .05s; }
      body:has(#home) div#cf-latest, .mfx-stat:nth-child(3) { animation-delay: .1s; }
      body:has(#home) section#assets-info, .mfx-cf-flow { animation-delay: .14s; }
      body:has(#home) div.home-manualinput-cfinfo, .mfx-toolbar { animation-delay: .12s; }

      .mfx-stat-meter-fill, .mfx-cf-flow-seg { animation: mfx-grow-x .7s cubic-bezier(.22, 1, .36, 1) .14s backwards; }
      .mfx-palette-backdrop { animation: mfx-backdrop-in .18s ease-out; }
      .mfx-palette { animation: mfx-pop .24s cubic-bezier(.34, 1.2, .64, 1); }

      .mfx-topbar, .container-large, .header-inner-container { transition: max-width .32s cubic-bezier(.22, 1, .36, 1); }
      .mfx-top-pop { transition: opacity .18s ease, transform .22s cubic-bezier(.22, 1, .36, 1), visibility .18s; }
      .mfx-theme-seg::before { transition: transform .32s cubic-bezier(.34, 1.08, .64, 1); }
      .mfx-chips.is-ready .mfx-chip-glider { transition: transform .32s cubic-bezier(.34, 1.08, .64, 1), width .32s cubic-bezier(.34, 1.08, .64, 1), opacity .2s; }
      .mfx-cf-flow-seg { transition: width .55s cubic-bezier(.22, 1, .36, 1); }
      #kakeibo .calender-edit-item { transition: opacity .15s; }

      .mfx-top-link, .mfx-subbar-link, .mfx-cmd-trigger, .mfx-theme-opt, #mfx-cal-toggle, .mfx-month-btn, .mfx-chip, .mfx-toggle-pill, .mfx-reset-btn, .mfx-icon-btn {
        transition: background-color .16s, color .16s, border-color .16s, transform .14s;
      }
      .mfx-stat { transition: transform .24s cubic-bezier(.22, 1, .36, 1), box-shadow .24s, border-color .24s; }
      .mfx-stat::after { transition: opacity .25s ease; }
      .mfx-stat:hover { transform: translateY(-2px); box-shadow: var(--mfx-shadow-float); border-color: var(--mfx-border-strong); }
      #mfx-cal-toggle:active, .mfx-month-btn:active, .mfx-chip:active, .mfx-toggle-pill:active, .mfx-reset-btn:active { transform: scale(.96); }
    }
  `;

  function onReady() {
    buildTopbar();
    applyTheme();

    document.addEventListener('keydown', (e) => {
      const filter = document.querySelector('#mfx-filter');
      const candidate = keyAction(e, filter, false, paletteOpen);
      if (!candidate) return;
      const action = candidate === 'clear' || candidate === 'blur' || candidate.startsWith('palette-')
        ? candidate
        : keyAction(e, filter, isModalOpen(), paletteOpen);
      if (!action) return;

      if (action === 'palette') {
        e.preventDefault();
        if (paletteOpen) closePalette();
        else openPalette();
      } else if (action === 'palette-close') {
        e.preventDefault();
        closePalette();
      } else if (action === 'palette-trap') {
        e.preventDefault();
        document.querySelector('#mfx-palette-input')?.focus();
      } else if (action === 'palette-next') {
        e.preventDefault();
        if (paletteItems.length) {
          paletteIndex = (paletteIndex + 1) % paletteItems.length;
          syncPaletteSelection();
        }
      } else if (action === 'palette-prev') {
        e.preventDefault();
        if (paletteItems.length) {
          paletteIndex = (paletteIndex - 1 + paletteItems.length) % paletteItems.length;
          syncPaletteSelection();
        }
      } else if (action === 'palette-run') {
        e.preventDefault();
        runPaletteItem();
      } else if (action === 'clear') {
        filter.value = '';
        applyFilterOnly();
      } else if (action === 'blur') {
        filter.blur();
      } else if (action === 'focus') {
        e.preventDefault();
        filter.focus();
      } else if (action === 'calendar') {
        if (document.querySelector('#mfx-cal-toggle')) {
          e.preventDefault();
          setCalendarOpen(!document.documentElement.classList.contains('mfx-cal-open'));
        }
      } else if (action === 'uncategorized') {
        if (toggleUncategorizedFilter()) e.preventDefault();
      } else if ((action === 'prev' || action === 'next') && clickMonthButton(action === 'prev' ? -1 : 1)) {
        e.preventDefault();
      }
    });

    let scheduled = false;
    let added = [];
    new MutationObserver((records) => {
      const foreign = records.filter((r) => !isOwnMutation(r));
      if (!foreign.length) return;
      rowCache = new WeakMap();
      if (document.documentElement.dataset.mfxTheme === 'dark') {
        for (const r of foreign) for (const n of r.addedNodes) if (n.nodeType === 1) added.push(n);
      }
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        refresh();
        const nodes = added;
        added = [];
        if (nodes.length && document.documentElement.dataset.mfxTheme === 'dark') darkify(nodes);
      });
    }).observe(document.body, { childList: true, subtree: true });

    refresh();
  }

  function init() {
    const style = document.createElement('style');
    style.textContent = STYLE;
    (document.head ?? document.documentElement).append(style);
    darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
    document.documentElement.dataset.mfxTheme = resolveTheme(readThemePref(), darkQuery.matches);
    darkQuery.addEventListener('change', () => {
      if (readThemePref() === 'auto') applyTheme();
    });
    watchChartLib();

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onReady, { once: true });
    else onReady();
  }

  function main() {
    if (document.documentElement) return init();
    const obs = new MutationObserver(() => {
      if (!document.documentElement) return;
      obs.disconnect();
      init();
    });
    obs.observe(document, { childList: true });
  }

  if (typeof module !== 'undefined') {
    module.exports = {
      normalize, matchesQuery, isTypingTarget, isOwnMutation,
      resolveTheme, nextThemePref, revealRadius, parseRgb, luminance, classifyBg, classifyFg, isLightBorder, hasLightBorder,
      parseAmount, parseRowAmount, formatAmount, formatPeriodLabel, savingsRate, cashflowBreakdown, categoryTone, countUp, institutionOptions,
      matchesRowFilters, summarizeFilteredRows, filterCommands, spendLevels,
      ratiosToMax, formatYenCompact, shortDateLabel, parseColor, seriesColor, isStackTop, netSeries,
      keyAction, isModalOpen, wrapBesideBars, styleChart,
    };
  } else {
    main();
  }
})();
