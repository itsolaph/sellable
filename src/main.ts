import './styles.css';

import { cautionSentence, flagTone, gapSentence } from '../shared/copy.js';
import { exitUsd, summarize } from '../shared/exit.js';
import {
  clock,
  money,
  moneyCompact,
  pct,
  shortAddress,
  stamp,
  tokenAmount,
} from '../shared/format.js';
import { SAMPLE_WALLETS } from '../shared/samples.js';
import type {
  CgExit,
  CheckQuote,
  Holding,
  Portfolio,
  SampleSnapshot,
  SecurityInfo,
  SourceRef,
  Totals,
} from '../shared/types.js';
import {
  base64FromBytes,
  bytesFromBase64,
  canSign,
  connectWallet,
  disconnectWallet,
  signTransaction,
  solanaWallets,
  type WalletAccountLike,
  type WalletLike,
} from './wallet.js';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id}`);
  return node as T;
};

const popover = $('source-popover') as HTMLElement & { showPopover: () => void };

/** What is painted on the page right now: a snapshot or the live result. */
let portfolio: Portfolio | null = null;
/** The live result being streamed in. */
let live: Portfolio | null = null;
/** True while a snapshot is on screen and the live result is still arriving. */
let holdingSnapshot = false;
let stream: EventSource | null = null;
let connected: { wallet: WalletLike; account: WalletAccountLike } | null = null;
let pendingRent: { transaction: string; netLamports: number } | null = null;
let checkedAt = '';
let estimateCount = 0;
const expanded = new Set<string>();
/** The token table shows this many rows until "Show all" is pressed. */
const ROWS_SHOWN = 8;
let showAllRows = false;
let rowCount = 0;

/* ── small DOM helpers ─────────────────────────────────────────── */

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function sourceBlock(source: SourceRef): HTMLElement {
  const block = node('div', 'pop-block');
  block.append(node('p', 'pop-label', source.label));
  block.append(node('p', 'pop-endpoint', source.endpoint));
  if (source.detail) block.append(node('p', 'pop-detail', source.detail));
  block.append(node('p', 'pop-time', `answered ${clock(source.at)}`));
  if (source.href) {
    const link = node('a', 'pop-link', 'Endpoint docs');
    link.href = source.href;
    link.target = '_blank';
    link.rel = 'noreferrer';
    block.append(link);
  }
  return block;
}

function placePopover(trigger: HTMLElement): void {
  if (popover.matches(':popover-open')) popover.hidePopover();
  popover.style.visibility = 'hidden';
  popover.showPopover();
  const rect = trigger.getBoundingClientRect();
  const box = popover.getBoundingClientRect();
  const margin = 10;
  let left = rect.left + rect.width / 2 - box.width / 2;
  left = Math.max(margin, Math.min(left, window.innerWidth - box.width - margin));
  let top = rect.bottom + 8;
  if (top + box.height > window.innerHeight - margin) {
    top = Math.max(margin, rect.top - box.height - 8);
  }
  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
  popover.style.visibility = '';
}

function openPopover(trigger: HTMLElement, build: () => Node[]): void {
  const body = $('pop-body');
  body.replaceChildren(...build());
  placePopover(trigger);
}

/** A money figure with a compact twin for narrow screens; CSS shows one of them. */
function moneyPair(value: number): DocumentFragment {
  const fragment = document.createDocumentFragment();
  fragment.append(node('span', 'm-full', money(value)));
  fragment.append(node('span', 'm-short', moneyCompact(value)));
  return fragment;
}

/* ── headline ──────────────────────────────────────────────────── */

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const rolling = new WeakMap<HTMLElement, number>();

/**
 * Write a money figure. When the element already shows a different amount
 * (a snapshot being replaced by the live report), roll the digits to the new
 * value; with reduced motion, or with nothing on screen yet, write it at once.
 * `null` clears the figure, which the CSS shows as a skeleton bar.
 */
function setMoney(element: HTMLElement, value: number | null): void {
  const pending = rolling.get(element);
  if (pending !== undefined) cancelAnimationFrame(pending);
  rolling.delete(element);
  if (value === null) {
    delete element.dataset.value;
    element.textContent = '';
    return;
  }
  const from = element.dataset.value === undefined ? null : Number(element.dataset.value);
  element.dataset.value = String(value);
  if (from === null || from === value || reducedMotion.matches || document.hidden) {
    element.textContent = money(value);
    return;
  }
  const start = performance.now();
  const duration = 700;
  const step = (now: number): void => {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - (1 - t) ** 3;
    element.textContent = money(t < 1 ? from + (value - from) * eased : value);
    if (t < 1) rolling.set(element, requestAnimationFrame(step));
    else rolling.delete(element);
  };
  rolling.set(element, requestAnimationFrame(step));
}

/** A stat tile: one big figure, and an optional small line under it. */
function paintTile(id: string, figure: Node | string, small?: string): void {
  const value = node('span', 'tile-figure');
  value.append(figure);
  const parts: Node[] = [value];
  if (small) parts.push(node('span', 'tile-small', small));
  $(id).replaceChildren(...parts);
}

function paintTotals(next: Totals): void {
  const has = next.markedUsd > 0;
  setMoney($('fig-mark'), has ? next.markedUsd : null);
  setMoney($('fig-net'), has ? next.cashableUsd : null);
  $('figures').dataset.ready = String(has);
  $('fig-strip').dataset.ready = String(has);

  // The two-part bar: ink for what you'd get, red-tinted for what is lost.
  const share = has ? Math.max(0, Math.min(1, next.cashableUsd / next.markedUsd)) : 1;
  $('split-get').style.setProperty('--share', String(share));
  $('split-lost').textContent = has ? `−${pct(next.haircutPct, 1)}` : '';

  if (has) {
    paintTile('strip-lost', moneyPair(next.lostUsd), `${pct(next.haircutPct, 1)} of what wallets show`);
    paintTile(
      'strip-unsellable',
      String(next.unsellableCount),
      next.unsellableCount > 0 ? `${money(next.unsellableUsd)} shown` : 'none',
    );
    paintTile('strip-unpriced', String(next.unpricedCount));
    paintTile(
      'strip-hard',
      String(next.hardToSellCount),
      next.hardToSellCount > 0 ? `${money(next.hardToSellUsd)} shown` : 'none',
    );
  } else {
    for (const id of ['strip-lost', 'strip-unsellable', 'strip-unpriced', 'strip-hard']) {
      $(id).replaceChildren();
    }
  }

  const caution = cautionSentence(next);
  $('fig-caution').hidden = !has || !caution;
  $('fig-caution').textContent = caution ?? '';
}

/** The status card's sentence: what the check is doing, or why it stopped. */
function setSub(message: string): void {
  $('fig-sub').textContent = message;
  $('fig-sub').hidden = false;
  $('sub-stats').hidden = true;
}

/** A finished report: two short stat rows in place of the long sentence. */
function paintSubStats(t: Totals): void {
  if (t.markedUsd <= 0) {
    setSub('Nothing in this wallet has a price to sell at.');
    return;
  }
  $('sub-unsellable').textContent = money(t.unsellableUsd);
  $('sub-unpriced').textContent = `${t.unpricedCount} ${t.unpricedCount === 1 ? 'token' : 'tokens'}`;
  $('fig-sub').hidden = true;
  $('sub-stats').hidden = false;
}

function paintEmpty(message: string): void {
  paintTotals(summarize([]));
  setSub(message);
  $('manifest-table').hidden = true;
  $('empty-state').hidden = false;
}

/* ── manifest rows ─────────────────────────────────────────────── */

const sells = (holding: Holding): boolean => exitUsd(holding) > 0;

function getText(holding: Holding): { text: string; dead: boolean } {
  switch (holding.cg.status) {
    case 'blocked':
    case 'no-pool':
      return { text: "can't be sold", dead: true };
    case 'no-mark':
      return { text: 'no price found', dead: true };
    case 'dust':
      return { text: '—', dead: false };
    default:
      return sells(holding) ? { text: money(holding.cg.outUsd), dead: false } : { text: "can't be sold", dead: true };
  }
}

function securityBlock(security: SecurityInfo): HTMLElement {
  const verdict = {
    ok: 'No creator control found',
    unknown: 'Creator control unknown',
    'issuer-control': 'Creator can still freeze or mint',
    frozen: 'All your accounts are frozen',
    honeypot: 'Reported honeypot',
  }[security.verdict];
  const lines = [
    `mint authority ${security.mintAuthority ? shortAddress(security.mintAuthority) : 'none'}`,
    `freeze authority ${security.freezeAuthority ? shortAddress(security.freezeAuthority) : 'none'}`,
    `frozen share ${pct(security.frozenShare * 100, 1)}`,
  ];
  if (security.holders !== null) {
    lines.push(`holders ${security.holders.toLocaleString('en-US')}`);
  }
  const block = node('div', 'pop-block');
  block.append(node('p', 'pop-label', `Security: ${verdict}`));
  if (security.note) block.append(node('p', 'pop-detail', security.note));
  const list = node('ul', 'pop-lines');
  for (const line of lines) list.append(node('li', undefined, line));
  block.append(list);
  block.append(sourceBlock(security.source));
  return block;
}

function sourcesFor(holding: Holding): Node[] {
  const out: Node[] = [];
  out.push(node('p', 'pop-label', `${holding.symbol}: ${holding.name}`));
  out.push(node('p', 'pop-endpoint', holding.mint));
  if (holding.security) out.push(securityBlock(holding.security));
  if (holding.priceSource) out.push(sourceBlock(holding.priceSource));
  if (holding.pool) out.push(sourceBlock(holding.pool.source));
  if (holding.cg.status !== 'no-mark') out.push(sourceBlock(holding.cg.source));
  if (holding.check) out.push(sourceBlock(holding.check.source));
  return out;
}

function whereItSells(holding: Holding): string {
  const cg = holding.cg;
  if (cg.status === 'cash') return 'Held as a stablecoin, counted as cash. No swap needed.';
  if (cg.status === 'major') {
    return 'Sold on the SOL/USDC market. SOL is treated as a major: the market is deep enough that no price drop is modelled.';
  }
  if (cg.status === 'jup-fallback') {
    const route = holding.check?.route.join(', ');
    return `No usable market in CoinGecko’s index; priced by a Jupiter route${route ? ` through ${route}` : ''}.`;
  }
  if (holding.pool) {
    return `${holding.pool.name} on ${holding.pool.dex}, ${moneyCompact(holding.pool.reserveUsd)} in the pool${holding.pool.model === 'concentrated' ? ' (concentrated liquidity)' : ''}.`;
  }
  if (cg.status === 'blocked') return 'Not sellable from this wallet.';
  if (cg.status === 'dust') return 'Not priced: below the top holdings cut.';
  return 'No market found in CoinGecko’s index.';
}

function checkText(holding: Holding): string {
  const check = holding.check;
  if (!check) return 'not checked';
  if (check.status === 'ok') {
    if (holding.cg.status === 'jup-fallback') return `${money(check.outUsd)}, used as the price (nothing to compare)`;
    return holding.divergencePct !== null
      ? `${money(check.outUsd)}, ${pct(holding.divergencePct, 0)} apart from the estimate`
      : money(check.outUsd);
  }
  if (check.status === 'no-route') return 'no swap route';
  return check.error ? 'the quote failed' : 'skipped';
}

function detailContent(holding: Holding): HTMLElement {
  const wrap = node('div', 'row-detail');
  const list = node('dl', 'detail-list');
  const add = (label: string, value: string): void => {
    const item = node('div');
    item.append(node('dt', undefined, label), node('dd', undefined, value));
    list.append(item);
  };
  add('Where it sells', whereItSells(holding));
  add('Price drop if you sell', holding.cg.impactPct === null ? '—' : pct(holding.cg.impactPct, 2));
  if (holding.cg.feePct !== null && holding.cg.model === 'constant-product') {
    add('Pool fee', pct(holding.cg.feePct, 2));
  }
  add(
    'Amount held',
    `${tokenAmount(holding.amount)}${holding.sellableAmount < holding.amount ? `, ${tokenAmount(holding.sellableAmount)} not frozen` : ''}`,
  );
  add('Jupiter check', checkText(holding));
  wrap.append(list);

  const notes = [holding.cg.note, holding.security?.note].filter(
    (text, index, all): text is string => Boolean(text) && all.indexOf(text) === index,
  );
  for (const text of notes) wrap.append(node('p', 'detail-note', text));

  const sources = node('button', 'link-button detail-sources', 'Show the sources and times');
  sources.type = 'button';
  sources.addEventListener('click', () => openPopover(sources, () => sourcesFor(holding)));
  wrap.append(sources);
  return wrap;
}

/** Badge colour: loss red for "gets nothing", caution amber, green for a routed sale, grey otherwise. */
function badgeTone(flag: string): 'hard' | 'warn' | 'ok' | 'plain' {
  const tone = flagTone(flag);
  if (tone !== 'plain') return tone;
  return flag.startsWith('sold on ') || flag === 'priced by Jupiter only' ? 'ok' : 'plain';
}

function tokenCell(holding: Holding, detailId: string): HTMLTableCellElement {
  const cell = node('td', 'cell-token');
  const wrap = node('div', 'token-cell');

  const mark = node('span', 'token-mark');
  if (holding.image) {
    const img = node('img');
    img.src = holding.image;
    img.alt = '';
    img.loading = 'lazy';
    img.width = 28;
    img.height = 28;
    img.addEventListener('error', () => img.remove(), { once: true });
    mark.append(img);
  }
  mark.append(node('span', undefined, holding.symbol.slice(0, 2)));

  const names = node('div', 'token-name');
  const isOpen = expanded.has(holding.mint);
  const toggle = node('button', 'token-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(isOpen));
  toggle.setAttribute('aria-controls', detailId);
  toggle.append(node('span', 'token-symbol', holding.symbol));
  toggle.append(node('span', 'token-chevron', isOpen ? 'less' : 'more'));
  toggle.title = `Details for ${holding.symbol}`;
  toggle.addEventListener('click', () => {
    const open = !expanded.has(holding.mint);
    if (open) expanded.add(holding.mint);
    else expanded.delete(holding.mint);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.querySelector('.token-chevron')!.textContent = open ? 'less' : 'more';
    const detail = document.getElementById(detailId);
    if (detail) detail.hidden = !open;
  });
  names.append(toggle);
  names.append(node('span', 'token-full', holding.name));

  const badges = holding.flags.map((flag) => ({ text: flag, tone: badgeTone(flag) }));
  if (holding.check?.status === 'ok' && holding.cg.status !== 'jup-fallback') {
    badges.push({ text: 'Jupiter route found', tone: 'ok' });
  }
  if (badges.length) {
    const flags = node('p', 'flag-row');
    for (const badge of badges) {
      flags.append(node('span', `flag ${badge.tone}`, badge.text));
    }
    names.append(flags);
  }

  wrap.append(mark, names);
  cell.append(wrap);
  return cell;
}

function numCell(label: string, child: Node, className = ''): HTMLTableCellElement {
  const cell = node('td', `num ${className}`.trim());
  cell.dataset.label = label;
  cell.append(child);
  return cell;
}

function renderRows(list: Holding[]): void {
  const body = $('manifest-body');
  const rows: HTMLElement[] = [];

  list.forEach((holding, index) => {
    const detailId = `detail-${index}`;
    const extra = index >= ROWS_SHOWN;
    const row = node('tr', holding.cg.status === 'blocked' ? 'is-blocked' : '');
    if (extra) row.classList.add('is-extra');
    row.dataset.mint = holding.mint;
    row.append(tokenCell(holding, detailId));

    const shown = node('button', 'src');
    shown.type = 'button';
    shown.title = 'Where this price came from';
    if (holding.hasMark) shown.append(moneyPair(holding.markedUsd));
    else shown.textContent = '—';
    shown.addEventListener('click', () => {
      const source = holding.priceSource;
      openPopover(shown, () =>
        source ? [sourceBlock(source)] : [node('p', 'pop-detail', 'No price source.')],
      );
    });
    row.append(numCell('shown', shown));

    const status = getText(holding);
    const get = node('button', `src ${status.dead ? 'no-bid' : 'cash-ok'}`);
    get.type = 'button';
    get.title = 'How this was worked out';
    if (!status.dead && sells(holding)) get.append(moneyPair(holding.cg.outUsd));
    else get.textContent = status.text;
    get.addEventListener('click', () => openPopover(get, () => [sourceBlock(holding.cg.source)]));
    row.append(numCell("you'd get", get, 'cash-cell'));

    const lostCell = node('span', 'lost-value');
    if (holding.cg.status === 'dust' || !holding.hasMark) {
      lostCell.textContent = '—';
    } else {
      const lost = holding.markedUsd - exitUsd(holding);
      if (lost >= 0.005) {
        lostCell.classList.add('loss');
        lostCell.append(moneyPair(lost));
      } else {
        lostCell.textContent = '$0.00';
      }
      if (holding.markedUsd > 0 && lost >= 0.005) {
        lostCell.append(node('span', 'lost-pct', sells(holding) ? pct(holding.cg.haircutPct, 1) : 'all'));
      }
    }
    row.append(numCell('lost', lostCell, 'lost-cell'));
    rows.push(row);

    const detailRow = node('tr', extra ? 'detail-row is-extra' : 'detail-row');
    detailRow.id = detailId;
    detailRow.hidden = !expanded.has(holding.mint);
    const detailCell = node('td');
    detailCell.colSpan = 4;
    detailCell.append(detailContent(holding));
    detailRow.append(detailCell);
    rows.push(detailRow);
  });

  body.replaceChildren(...rows);
  rowCount = list.length;
  paintTableMore();
}

/** The first ROWS_SHOWN rows always show; the button reveals or folds the rest. */
function paintTableMore(): void {
  const more = $<HTMLButtonElement>('table-more');
  const folds = rowCount > ROWS_SHOWN;
  $('manifest-table').dataset.collapsed = String(folds && !showAllRows);
  more.hidden = !folds;
  more.setAttribute('aria-expanded', String(folds && showAllRows));
  more.textContent = showAllRows ? `Show the first ${ROWS_SHOWN} only` : `Show all ${rowCount} tokens`;
}

function renderManifest(next: Portfolio): void {
  const scoped = next.holdings.filter((h) => h.inScope);
  $('manifest-table').hidden = scoped.length === 0;
  $('empty-state').hidden = scoped.length > 0;
  renderRows(scoped);

  const dust = next.holdings.filter((h) => !h.inScope);
  const dustUsd = dust.reduce((sum, h) => sum + h.markedUsd, 0);
  const unpriced = dust.filter((h) => !h.hasMark).length;

  $('dust').hidden = dust.length === 0;
  if (dust.length) {
    $('dust-line').replaceChildren(
      node('strong', undefined, `${dust.length} more tokens`),
      node(
        'span',
        undefined,
        dustUsd >= 1
          ? ` are too small to price one by one: ${money(dustUsd)} shown in total${unpriced ? `, and ${unpriced} of them have no price found` : ''}. They are left out of both numbers above.`
          : `${unpriced ? `, ${unpriced} of them with no price found,` : ''} are worth less than a dollar together. They are left out of both numbers above.`,
      ),
    );
    const list = $('dust-list');
    const items = dust
      .slice()
      .sort((a, b) => b.markedUsd - a.markedUsd)
      .slice(0, 60)
      .map((holding) => {
        const li = node('li');
        li.append(node('span', 'dust-sym', holding.symbol));
        li.append(
          node(
            'span',
            undefined,
            holding.hasMark
              ? `${tokenAmount(holding.amount)}, ${money(holding.markedUsd)}`
              : `${tokenAmount(holding.amount)}, no price`,
          ),
        );
        return li;
      });
    list.replaceChildren(...items);
  }

  $('manifest-note').textContent = `The ${scoped.length} biggest of ${next.holdings.length} tokens by what wallets show. Open a token for where it sells and how the number was worked out.`;
  $('footnote').hidden = scoped.length === 0;
}

/* ── summary card, share card, sources ─────────────────────────── */

function paintTicket(next: Portfolio, totalsNow: Totals, finishedAt: string): void {
  checkedAt = finishedAt;
  $('ticket-wrap').hidden = false;
  $('ticket-holder').textContent = `Wallet ${shortAddress(next.address, 6, 6)}`;
  $('ticket-time').textContent = `checked ${stamp(finishedAt)}`;
  $('ticket-gross').textContent = money(totalsNow.markedUsd);
  $('ticket-tare').textContent = `−${money(Math.max(0, totalsNow.lostUsd))}`;
  $('ticket-net').textContent = money(totalsNow.cashableUsd);
  $('ticket-plain').textContent =
    totalsNow.markedUsd > 0
      ? gapSentence(totalsNow)
      : 'Nothing in this wallet has a price to sell at.';

  $('rail-sol').textContent =
    next.solPriceUsd !== null ? `SOL $${next.solPriceUsd.toFixed(2)}` : 'SOL price not found';
  $('foot-time').textContent = `checked ${stamp(finishedAt)}`;
}

function paintSources(next: Portfolio): void {
  const list = $('source-list');
  const seen = new Set<string>();
  const items: HTMLElement[] = [];
  const all = [...next.sources].sort((a, b) => a.label.localeCompare(b.label));
  for (const source of all) {
    const key = `${source.label}|${source.endpoint}|${source.at}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const li = node('li', 'source-item');
    li.append(node('span', 'source-label', source.label));
    li.append(node('span', 'source-endpoint', source.endpoint));
    const meta = node('span', 'source-meta');
    meta.append(node('span', undefined, source.detail ?? ''));
    meta.append(node('span', undefined, clock(source.at)));
    li.append(meta);
    items.push(li);
  }
  list.replaceChildren(...items);
}

function buildReceipt(next: Portfolio, totalsNow: Totals): void {
  const rows = next.holdings
    .filter((h) => h.inScope)
    .sort((a, b) => b.markedUsd - a.markedUsd)
    .slice(0, 12);
  const body = $('receipt-rows');
  body.replaceChildren(
    ...rows.map((holding) => {
      const tr = node('tr');
      const name = node('td');
      const link = node('a', undefined, holding.symbol);
      link.href = `https://www.geckoterminal.com/solana/tokens/${holding.mint}`;
      link.target = '_blank';
      link.rel = 'noreferrer';
      link.title = 'Open this token on GeckoTerminal';
      name.append(link);
      const dead = !sells(holding);
      if (dead) name.classList.add('dead');
      tr.append(name);
      tr.append(node('td', 'num', money(holding.markedUsd)));
      tr.append(node('td', dead ? 'num dead' : 'num', dead ? "can't be sold" : money(holding.cg.outUsd)));
      return tr;
    }),
  );
  $('receipt-shown').textContent = money(totalsNow.markedUsd);
  $('receipt-lost').textContent = `−${money(Math.max(0, totalsNow.lostUsd))}`;
  $('receipt-total').textContent = money(totalsNow.cashableUsd);
  $('receipt-gap').textContent = gapSentence(totalsNow);
  $('receipt-meta').textContent = `Wallet ${shortAddress(next.address, 6, 6)}, checked ${stamp(checkedAt || next.fetchedAt)}`;
}

/** Paint a finished report: hero, rows, ticket, sources and receipt. */
function paintFinished(next: Portfolio, totalsNow: Totals, finishedAt: string): void {
  portfolio = next;
  paintTotals(totalsNow);
  paintSubStats(totalsNow);
  renderManifest(next);
  paintTicket(next, totalsNow, finishedAt);
  paintSources(next);
  buildReceipt(next, totalsNow);
  $<HTMLButtonElement>('receipt-open').disabled = false;
  $('rent-summary').hidden = false;
  $('rent-empty').textContent = String(next.emptyAccounts.length);
}

/* ── the check ─────────────────────────────────────────────────── */

function setProgress(text: string, count = ''): void {
  $('progress').hidden = false;
  $('progress-text').textContent = text;
  $('progress-count').textContent = count;
  // "3/20" fills the bar to 15%; with no count the bar runs as an indeterminate sweep.
  const parts = /^(\d+)\/(\d+)$/.exec(count);
  const fill = $('progress-fill');
  if (parts && Number(parts[2]) > 0) {
    fill.dataset.mode = 'known';
    fill.style.setProperty('--done', String(Number(parts[1]) / Number(parts[2])));
  } else {
    fill.dataset.mode = 'unknown';
  }
}

function stopStream(): void {
  if (stream) {
    stream.close();
    stream = null;
  }
}

function paintExampleTag(): void {
  const value = ($('address') as HTMLInputElement).value.trim();
  const sample = SAMPLE_WALLETS.find((item) => item.address === value);
  $('example-tag').hidden = !sample;
  if (sample) $('example-label').textContent = `Showing ${sample.label}.`;
  // The loaded example is marked in the "Try:" row instead of a second chip.
  for (const button of $('samples').querySelectorAll<HTMLButtonElement>('button')) {
    if (sample && button.dataset.address === sample.address) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
}

function paintLive(): void {
  if (!live || holdingSnapshot) return;
  portfolio = live;
  renderRows(live.holdings.filter((h) => h.inScope));
  paintTotals(summarize(live.holdings));
}

function check(address: string): void {
  const cleaned = address.trim();
  if (!cleaned) return;
  stopStream();
  const button = $('weigh-form').querySelector('button');
  if (button) button.disabled = true;
  ($('address') as HTMLInputElement).value = cleaned;
  paintExampleTag();
  pendingRent = null;
  estimateCount = 0;
  portfolio = null;
  live = null;
  holdingSnapshot = false;
  expanded.clear();
  showAllRows = false;
  rowCount = 0;
  paintTableMore();
  setProgress('Starting the check');
  // Back to skeletons: a new wallet's figures must not roll from the last one's.
  paintTotals(summarize([]));
  $('fig-snapshot').hidden = true;
  $('empty-state').hidden = true;
  $('manifest-table').hidden = true;
  $('ticket-wrap').hidden = true;
  $<HTMLButtonElement>('receipt-open').disabled = true;
  $('dust').hidden = true;
  $('rent-summary').hidden = true;
  setSub('Reading balances, prices and markets. A wallet with many tokens takes about a minute.');

  const events = new EventSource(`/api/stream/${encodeURIComponent(cleaned)}`);
  stream = events;

  events.addEventListener('snapshot', (event) => {
    const data = JSON.parse((event as MessageEvent).data) as SampleSnapshot;
    if (live) return;
    holdingSnapshot = true;
    paintFinished(data.report, data.report.totals, data.report.finishedAt);
    const note = $('fig-snapshot');
    note.hidden = false;
    note.textContent = `Snapshot from ${stamp(data.savedAt)}, refreshing.`;
  });

  events.addEventListener('phase', (event) => {
    const data = JSON.parse((event as MessageEvent).data) as { stage: string; detail: string };
    setProgress(holdingSnapshot ? `Refreshing: ${data.detail}` : data.detail);
  });

  events.addEventListener('portfolio', (event) => {
    live = JSON.parse((event as MessageEvent).data) as Portfolio;
    if (!holdingSnapshot) {
      portfolio = live;
      renderManifest(live);
      paintTotals(summarize(live.holdings));
    }
    setProgress(
      'Pricing each token against the market where it sells',
      `0/${live.holdings.filter((h) => h.inScope).length}`,
    );
  });

  events.addEventListener('estimate', (event) => {
    if (!live) return;
    const data = JSON.parse((event as MessageEvent).data) as {
      mint: string;
      cg: CgExit;
      pool: Holding['pool'];
    };
    const holding = live.holdings.find((h) => h.mint === data.mint);
    if (!holding) return;
    holding.cg = data.cg;
    holding.pool = data.pool;
    estimateCount += 1;
    const scoped = live.holdings.filter((h) => h.inScope).length;
    setProgress(
      'Pricing each token against the market where it sells',
      `${Math.min(estimateCount, scoped)}/${scoped}`,
    );
    paintLive();
  });

  events.addEventListener('check', (event) => {
    if (!live) return;
    const data = JSON.parse((event as MessageEvent).data) as {
      mint: string;
      check: CheckQuote;
      cg: CgExit;
      divergencePct: number | null;
      divergenceFlag: boolean;
      flags: string[];
    };
    const holding = live.holdings.find((h) => h.mint === data.mint);
    if (holding) {
      holding.check = data.check;
      holding.cg = data.cg;
      holding.divergencePct = data.divergencePct;
      holding.divergenceFlag = data.divergenceFlag;
      holding.flags = data.flags;
      if (data.check.status === 'ok') live.sources.push(data.check.source);
    }
    paintLive();
  });

  events.addEventListener('done', (event) => {
    if (!live) return;
    const data = JSON.parse((event as MessageEvent).data) as { totals: Totals; finishedAt: string };
    holdingSnapshot = false;
    $('fig-snapshot').hidden = true;
    paintFinished(live, data.totals, data.finishedAt);
    $('progress').hidden = true;
    $('rent-note').textContent = connected
      ? 'The transaction is simulated before you sign. Nothing leaves this page unsigned.'
      : '';
    paintRentGate(connected !== null);
    if (button) button.disabled = false;
    history.replaceState(null, '', `#/w/${live.address}`);
    events.close();
    stream = null;
  });

  events.addEventListener('error', (event) => {
    const payload = (event as MessageEvent).data;
    if (!payload) return;
    try {
      const data = JSON.parse(payload) as { message: string };
      fail(data.message);
    } catch {
      fail('The connection closed before the check finished.');
    }
  });

  events.onerror = () => {
    if (!stream) return;
    if (live || holdingSnapshot) {
      fail('The connection dropped before the live check finished. Try again.');
    } else {
      fail('Could not reach the API. Is the server running?');
    }
  };
}

function fail(message: string): void {
  stopStream();
  $('progress').hidden = true;
  const button = $('weigh-form').querySelector('button');
  if (button) button.disabled = false;
  if (holdingSnapshot) {
    // Keep the snapshot on screen, and say plainly that it was not refreshed.
    $('fig-snapshot').textContent = `${$('fig-snapshot').textContent?.replace(', refreshing.', '.') ?? ''} The live refresh failed: ${message}`;
    holdingSnapshot = false;
    return;
  }
  if (portfolio) {
    setSub(message);
    return;
  }
  paintEmpty(message);
}

/* ── wallet ────────────────────────────────────────────────────── */

/**
 * The build button stays disabled until a wallet is connected and its check
 * has finished; the hint line under it says which of the two it is waiting on.
 */
function paintRentGate(ready: boolean): void {
  const build = $<HTMLButtonElement>('rent-build');
  build.disabled = !ready;
  const hint = !connected
    ? 'Connect a wallet first.'
    : ready
      ? ''
      : 'Waiting for the check of this wallet to finish.';
  $('rent-hint').textContent = hint;
  $('rent-hint').hidden = !hint;
  if (hint) build.title = hint;
  else build.removeAttribute('title');
}

function paintWallet(): void {
  const state = $('wallet-state');
  if (!connected) {
    state.textContent = 'Connect a wallet to close them. Checking a wallet never needs this.';
    $('connect').textContent = 'Connect a wallet';
    $('disconnect').hidden = true;
    paintRentGate(false);
    return;
  }
  state.textContent = `Connected as ${shortAddress(connected.account.address, 4, 4)}. Checking a wallet never needs this.`;
  $('connect').textContent = connected.wallet.name;
  $('disconnect').hidden = false;
  paintRentGate(false);
}

function offerWallets(trigger: HTMLElement): void {
  const wallets = solanaWallets();
  openPopover(trigger, () => {
    if (!wallets.length) {
      const empty = node('p', 'pop-detail', 'No Solana wallet answered in this browser. Install Phantom or Solflare to close empty accounts.');
      return [empty];
    }
    const list = node('div', 'pop-block');
    list.append(node('p', 'pop-label', 'Sign in with'));
    for (const wallet of wallets) {
      const button = node('button', 'wallet-choice', wallet.name);
      button.type = 'button';
      button.addEventListener('click', async () => {
        try {
          const account = await connectWallet(wallet);
          connected = { wallet, account };
          paintWallet();
          popover.hidePopover?.();
          check(account.address);
        } catch (error) {
          $('rent-note').textContent = error instanceof Error ? error.message : 'The wallet refused the connection.';
        }
      });
      list.append(button);
    }
    return [list];
  });
}

/* ── rent ──────────────────────────────────────────────────────── */

async function buildRent(): Promise<void> {
  if (!connected) return;
  const button = $<HTMLButtonElement>('rent-build');
  button.disabled = true;
  button.textContent = 'Building and simulating';
  try {
    const response = await fetch('/api/rent/build', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ owner: connected.account.address }),
    });
    const data = (await response.json()) as {
      transaction: string | null;
      rentLamports: number;
      feeLamports: number;
      netLamports: number;
      emptyAccounts: number;
      closing: number;
      simulation: { ok: boolean; error: string | null } | null;
      note: string;
      error?: string;
    };
    if (!response.ok) throw new Error(data.error || 'The server could not build the transaction.');
    $('rent-figures').hidden = false;
    $('rent-count').textContent = String(data.closing);
    $('rent-returned').textContent = `${(data.rentLamports / 1e9).toFixed(5)} SOL`;
    $('rent-fee').textContent = `${(data.feeLamports / 1e9).toFixed(5)} SOL`;
    $('rent-net').textContent = `${(data.netLamports / 1e9).toFixed(5)} SOL`;
    $('rent-sim').textContent = data.simulation
      ? data.simulation.ok
        ? 'passed'
        : `failed: ${data.simulation.error ?? 'unknown'}`
      : 'not run';
    $('rent-note').textContent = data.note;
    if (data.transaction && data.simulation?.ok) {
      pendingRent = { transaction: data.transaction, netLamports: data.netLamports };
      $('rent-sign').hidden = false;
      $<HTMLButtonElement>('rent-sign').disabled = false;
      $('rent-sign').textContent = `Sign to get back ${(data.netLamports / 1e9).toFixed(5)} SOL`;
    } else {
      pendingRent = null;
      $('rent-sign').hidden = true;
    }
  } catch (error) {
    $('rent-note').textContent = error instanceof Error ? error.message : 'Could not build the transaction.';
  } finally {
    button.disabled = false;
    button.textContent = 'Build the close transaction';
  }
}

async function signRent(): Promise<void> {
  if (!connected || !pendingRent) return;
  const button = $<HTMLButtonElement>('rent-sign');
  button.disabled = true;
  button.textContent = 'Waiting for the wallet';
  try {
    if (!canSign(connected.wallet)) throw new Error(`${connected.wallet.name} cannot sign transactions.`);
    const signed = await signTransaction(
      connected.wallet,
      connected.account,
      bytesFromBase64(pendingRent.transaction),
    );
    const response = await fetch('/api/rent/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transaction: base64FromBytes(signed) }),
    });
    const data = (await response.json()) as { signature?: string; explorer?: string; error?: string };
    if (!response.ok || !data.signature) throw new Error(data.error || 'The network rejected the transaction.');
    const link = node('a', undefined, 'See the transaction');
    link.href = data.explorer ?? `https://solscan.io/tx/${data.signature}`;
    link.target = '_blank';
    link.rel = 'noreferrer';
    $('rent-note').replaceChildren(
      document.createTextNode(`Closed. ${(pendingRent.netLamports / 1e9).toFixed(5)} SOL is back in the wallet. `),
      link,
    );
    $('rent-sign').hidden = true;
    pendingRent = null;
  } catch (error) {
    $('rent-note').textContent = error instanceof Error ? error.message : 'The wallet did not sign.';
    button.disabled = false;
    button.textContent = 'Try signing again';
  }
}

/* ── wiring ────────────────────────────────────────────────────── */

function wire(): void {
  const form = $('weigh-form') as HTMLFormElement;
  const address = $('address') as HTMLInputElement;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    check(address.value);
  });

  const samples = $('samples');
  SAMPLE_WALLETS.forEach((sample, index) => {
    if (index > 0) {
      const dot = node('span', 'samples-dot', '·');
      dot.setAttribute('aria-hidden', 'true');
      samples.append(dot);
    }
    const button = node('button', undefined, sample.label);
    button.type = 'button';
    button.title = `Check ${sample.address}`;
    button.dataset.address = sample.address;
    button.addEventListener('click', () => check(sample.address));
    samples.append(button);
  });

  $('table-more').addEventListener('click', () => {
    showAllRows = !showAllRows;
    paintTableMore();
  });

  $('try-own').addEventListener('click', () => {
    address.value = '';
    paintExampleTag();
    address.focus();
  });

  $('connect').addEventListener('click', (event) => {
    offerWallets(event.currentTarget as HTMLElement);
  });

  $('disconnect').addEventListener('click', async () => {
    if (connected) await disconnectWallet(connected.wallet).catch(() => undefined);
    connected = null;
    pendingRent = null;
    paintWallet();
    $('connect').focus();
  });

  $('rent-build').addEventListener('click', () => void buildRent());
  $('rent-sign').addEventListener('click', () => void signRent());

  $('nav-check').addEventListener('click', (event) => {
    event.preventDefault();
    address.focus();
    address.select();
  });

  const dialog = $('receipt-dialog') as HTMLDialogElement;
  $('receipt-open').addEventListener('click', () => {
    if (!portfolio) return;
    dialog.showModal();
    // The close button takes focus; keep the card scrolled to its top.
    dialog.scrollTop = 0;
    dialog.querySelectorAll<HTMLElement>('*').forEach((el) => {
      if (el.scrollTop) el.scrollTop = 0;
    });
  });
  // closedby="any" closes on a backdrop click where supported; elsewhere,
  // close when both the press and the release land outside the card.
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (event: PointerEvent): boolean => {
      const r = dialog.getBoundingClientRect();
      return (
        event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom
      );
    };
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (event) => {
      pressedOutside = outside(event);
    });
    dialog.addEventListener('pointerup', (event) => {
      if (pressedOutside && outside(event)) dialog.close();
    });
  }
  $('receipt-close').addEventListener('click', () => {
    ($('receipt-dialog') as HTMLDialogElement).close();
  });
  $('receipt-print').addEventListener('click', () => window.print());

  popover.addEventListener('toggle', (event) => {
    if ((event as ToggleEvent).newState === 'closed') {
      $('pop-body').replaceChildren();
    }
  });

  window.addEventListener('scroll', () => {
    if (popover.matches(':popover-open')) popover.hidePopover?.();
  }, { passive: true });

  address.addEventListener('input', () => {
    address.value = address.value.replace(/\s+/g, '');
    paintExampleTag();
  });

  const hash = window.location.hash.match(/^#\/w\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
  $('foot-time').textContent = clock(new Date().toISOString());
  // With no wallet in the link, open the example wallet; its last report paints at once.
  check(hash ? hash[1] : SAMPLE_WALLETS[0].address);
}

wire();
