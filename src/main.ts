import '@fontsource/barlow-condensed/latin-600.css';
import '@fontsource/barlow-condensed/latin-700.css';
import '@fontsource/barlow/latin-400.css';
import '@fontsource/barlow/latin-500.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import './styles.css';

import { summarize } from '../shared/exit.js';
import { clock, money, moneyCompact, pct, shortAddress, tokenAmount } from '../shared/format.js';
import type {
  CheckQuote,
  Holding,
  Portfolio,
  SecurityInfo,
  SourceRef,
  Totals,
} from '../shared/types.js';
import { drawBarcode, initScale } from './scale.js';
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

const SAMPLES: { label: string; address: string }[] = [
  { label: 'a long tail', address: 'FHpcNSe6tb2n15bAdq4BkeYWGyZKFD7yLYrH92ng7wCT' },
  { label: 'a thin bag', address: '6SCrr5c8U2jsxzDq4ASKUnjU214ihYi9DGjc317Jkusz' },
];

const scale = initScale(document.getElementById('scale') as unknown as SVGSVGElement);
const popover = $('source-popover') as HTMLElement & { showPopover: () => void };

let portfolio: Portfolio | null = null;
let totals: Totals | null = null;
let stream: EventSource | null = null;
let connected: { wallet: WalletLike; account: WalletAccountLike } | null = null;
let pendingRent: { transaction: string; netLamports: number } | null = null;
let weighedAt = '';
let estimateCount = 0;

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

/* ── headline ──────────────────────────────────────────────────── */

function paintTotals(next: Totals): void {
  totals = next;
  $('fig-mark').textContent = next.markedUsd > 0 ? money(next.markedUsd) : '$—';
  $('fig-net').textContent = next.markedUsd > 0 ? money(next.cashableUsd) : '$—';
  $('fig-strip').hidden = next.markedUsd <= 0;

  $('strip-haircut').textContent = next.markedUsd > 0 ? pct(next.haircutPct, 1) : '—';
  $('strip-unquoted').textContent = String(next.unquotedCount);
  $('strip-locked').textContent = next.lockedUsd > 0 ? money(next.lockedUsd) : '$0';

  if (next.markedUsd > 0) {
    $('fig-sub').textContent =
      next.lockedUsd > 0
        ? `${money(next.lockedUsd)} of that mark sits behind pools that would move more than 10% to exit.`
        : 'Every valued holding could leave under a 10% price impact.';
  }

  scale.update({
    markedUsd: next.markedUsd,
    cashableUsd: next.cashableUsd,
    haircutPct: next.markedUsd > 0 ? next.haircutPct : 0,
  });
}

function paintEmpty(message: string): void {
  totals = null;
  $('fig-mark').textContent = '$—';
  $('fig-net').textContent = '$—';
  $('fig-strip').hidden = true;
  $('fig-sub').textContent = message;
  scale.update({ markedUsd: 0, cashableUsd: 0, haircutPct: 0 });
  $('manifest-table').hidden = true;
  $('empty-state').hidden = false;
  $('empty-state').textContent = message;
}

/* ── manifest rows ─────────────────────────────────────────────── */

function statusText(holding: Holding): { text: string; dead: boolean; title: string } {
  switch (holding.cg.status) {
    case 'blocked':
      return {
        text: 'no bid',
        dead: true,
        title: holding.cg.note ?? 'Security check makes this balance unsellable',
      };
    case 'no-pool':
      return {
        text: 'no bid',
        dead: true,
        title: 'CoinGecko lists no pool with reserves for this mint',
      };
    case 'no-mark':
      return {
        text: 'unpriced',
        dead: true,
        title: 'No CoinGecko price for this mint',
      };
    case 'dust':
      return { text: '—', dead: false, title: 'Outside the valued set' };
    default:
      return {
        text: money(holding.cg.outUsd),
        dead: false,
        title: holding.cg.note ?? '',
      };
  }
}

function tokenCell(holding: Holding): HTMLTableCellElement {
  const cell = node('td', 'cell-token');
  const wrap = node('div', 'token-cell');

  const mark = node('span', 'token-mark');
  if (holding.image) {
    const img = node('img');
    img.src = holding.image;
    img.alt = '';
    img.loading = 'lazy';
    img.width = 22;
    img.height = 22;
    img.addEventListener('error', () => img.remove(), { once: true });
    mark.append(img);
  }
  mark.append(node('span', undefined, holding.symbol.slice(0, 2)));

  const names = node('div', 'token-name');
  const symbol = node('button', 'src token-symbol', holding.symbol);
  symbol.type = 'button';
  symbol.title = 'Where this row came from';
  symbol.addEventListener('click', () => openPopover(symbol, () => rowDetail(holding)));
  names.append(symbol);
  names.append(node('span', 'token-full', holding.name));

  if (holding.flags.length) {
    const flags = node('div', 'flag-row');
    for (const flag of holding.flags) {
      const hard =
        flag === 'no bid' ||
        flag.includes('issuer') ||
        flag.includes('frozen') ||
        flag === 'honeypot';
      const badge = node('button', hard ? 'flag hard' : 'flag', flag);
      badge.type = 'button';
      badge.title = 'Security detail';
      if (holding.security) {
        const security = holding.security;
        badge.addEventListener('click', () =>
          openPopover(badge, () => [securityBlock(security)]),
        );
      }
      flags.append(badge);
    }
    names.append(flags);
  }

  wrap.append(mark, names);
  cell.append(wrap);
  return cell;
}

function numCell(
  label: string,
  child: Node,
  className = '',
): HTMLTableCellElement {
  const cell = node('td', `num ${className}`.trim());
  cell.dataset.label = label;
  cell.append(child);
  return cell;
}

function plainNum(label: string, text: string, className = ''): HTMLTableCellElement {
  return numCell(label, node('span', undefined, text), className);
}

function securityBlock(security: SecurityInfo): HTMLElement {
  const verdict = {
    ok: 'No issuer control found',
    unknown: 'Authority data unavailable',
    'issuer-control': 'Issuer can mint and freeze',
    frozen: 'All accounts frozen',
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

function rowDetail(holding: Holding): Node[] {
  const out: Node[] = [];
  const head = node('p', 'pop-label', `${holding.symbol} — ${holding.name}`);
  out.push(head);
  out.push(node('p', 'pop-endpoint', holding.mint));
  out.push(
    node(
      'p',
      'pop-detail',
      `${tokenAmount(holding.amount)} held${holding.sellableAmount < holding.amount ? `, ${tokenAmount(holding.sellableAmount)} transferable` : ''} in ${holding.accountCount} account${holding.accountCount === 1 ? '' : 's'} (${holding.program}).`,
    ),
  );

  if (holding.security) out.push(securityBlock(holding.security));

  if (holding.priceSource) out.push(sourceBlock(holding.priceSource));
  if (holding.pool) out.push(sourceBlock(holding.pool.source));
  else out.push(node('p', 'pop-detail', 'No pool was found in CoinGecko’s index for this mint.'));
  if (holding.cg.status !== 'no-mark') out.push(sourceBlock(holding.cg.source));
  if (holding.check) out.push(sourceBlock(holding.check.source));
  return out;
}

function renderRows(list: Holding[]): void {
  const body = $('manifest-body');
  const rows: HTMLElement[] = [];

  for (const holding of list) {
    const row = node('tr', holding.cg.status === 'blocked' ? 'is-blocked' : '');
    row.dataset.mint = holding.mint;

    row.append(tokenCell(holding));

    row.append(plainNum('qty', tokenAmount(holding.amount)));

    const marked = node('button', 'src', holding.hasMark ? money(holding.markedUsd) : '—');
    marked.type = 'button';
    marked.addEventListener('click', () => {
      const source = holding.priceSource;
      openPopover(marked, () =>
        source ? [sourceBlock(source)] : [node('p', 'pop-detail', 'No price source.')],
      );
    });
    row.append(numCell('marked', marked));

    const status = statusText(holding);
    const cash = node('button', 'src', status.text);
    cash.type = 'button';
    if (status.title) cash.title = status.title;
    cash.addEventListener('click', () => openPopover(cash, () => [sourceBlock(holding.cg.source)]));
    const cashCell = numCell('cash', cash, 'cash-cell');
    if (status.dead) cash.classList.add('no-bid');
    else cash.classList.add('cash-ok');
    row.append(cashCell);

    const cutText =
      holding.cg.status === 'pool' || holding.cg.status === 'jup-fallback'
        ? pct(holding.cg.haircutPct, 1)
        : holding.cg.status === 'cash'
          ? '0%'
          : '—';
    const cut = node('button', 'src', cutText);
    cut.type = 'button';
    cut.addEventListener('click', () => openPopover(cut, () => [sourceBlock(holding.cg.source)]));
    const cutCell = numCell('cut', cut, 'cut-cell');
    if (holding.cg.haircutPct >= 90) cut.classList.add('heavy');
    row.append(cutCell);

    row.append(
      plainNum(
        'impact',
        holding.cg.impactPct === null ? '—' : pct(holding.cg.impactPct, 2),
      ),
    );

    const poolCell = node('td', 'pool-cell');
    poolCell.dataset.label = 'pool';
    if (holding.cg.status === 'cash') {
      poolCell.append(node('span', 'pool-name', 'held as USDC'));
      poolCell.append(node('span', 'pool-reserve', 'no swap needed'));
    } else if (holding.pool) {
      const name = node('button', 'src pool-name', holding.pool.name);
      name.type = 'button';
      name.addEventListener('click', () =>
        openPopover(name, () => [sourceBlock(holding.pool!.source)]),
      );
      poolCell.append(name);
      poolCell.append(
        node(
          'span',
          'pool-reserve',
          `${moneyCompact(holding.pool.reserveUsd)}, ${holding.pool.dex}`,
        ),
      );
    } else {
      poolCell.append(node('span', 'pool-name', 'none indexed'));
      poolCell.append(node('span', 'pool-reserve', 'no pool data'));
    }
    row.append(poolCell);

    const checkCell = node('td', 'check-cell');
    checkCell.dataset.label = 'jupiter';
    const check = holding.check;
    if (!check) {
      checkCell.append(node('span', 'check-skip', 'not checked'));
    } else if (check.status === 'ok') {
      checkCell.append(node('span', 'check-value', money(check.outUsd)));
      if (holding.divergencePct !== null) {
        checkCell.append(
          node(
            'span',
            holding.divergenceFlag ? 'check-sub check-bad' : 'check-sub check-skip',
            `${pct(holding.divergencePct, 0)} apart`,
          ),
        );
      }
    } else if (check.status === 'no-route') {
      checkCell.append(node('span', 'check-skip', 'no route'));
    } else {
      checkCell.append(node('span', 'check-skip', check.error ? 'error' : 'skipped'));
    }
    row.append(checkCell);

    rows.push(row);
  }

  body.replaceChildren(...rows);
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
      node('strong', undefined, `${dust.length} more holdings`),
      node(
        'span',
        undefined,
        dustUsd >= 1
          ? ` sit below the cut: ${money(dustUsd)} of marked dust${unpriced ? `, ${unpriced} with no CoinGecko price` : ''}.`
          : ` sit below the cut${unpriced ? `, ${unpriced} of them with no CoinGecko price` : ''}. Together they are worth less than a dollar.`,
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
            holding.hasMark ? `${tokenAmount(holding.amount)}, ${money(holding.markedUsd)}` : tokenAmount(holding.amount),
          ),
        );
        return li;
      });
    list.replaceChildren(...items);
  }

  $('manifest-note').textContent = `Top ${scoped.length} holdings by marked value, out of ${next.holdings.length}. Rows open their source.`;
  $('footnote').hidden = scoped.length === 0;
}

/* ── ticket, receipt, sources ──────────────────────────────────── */

function ticketNumber(address: string): string {
  let h = 0;
  for (let i = 0; i < address.length; i++) h = (h * 31 + address.charCodeAt(i)) >>> 0;
  return String((h % 9000) + 1000);
}

function paintTicket(next: Portfolio, totalsNow: Totals, finishedAt: string): void {
  weighedAt = finishedAt;
  $('ticket-wrap').hidden = false;
  $('ticket-title').textContent = `No. ${ticketNumber(next.address)}`;
  $('ticket-holder').textContent = `holder ${shortAddress(next.address, 6, 6)}`;
  $('ticket-time').textContent = `weighed ${clock(finishedAt)}`;
  $('ticket-gross').textContent = money(totalsNow.markedUsd);
  $('ticket-tare').textContent = `−${money(Math.max(0, totalsNow.markedUsd - totalsNow.cashableUsd))}`;
  $('ticket-net').textContent = money(totalsNow.cashableUsd);
  $('ticket-plain').textContent =
    totalsNow.markedUsd > 0
      ? `${pct(totalsNow.haircutPct, 1)} of the marked bag will not pay at these pool depths. ${totalsNow.unquotedCount} holdings could not be quoted at all.`
      : 'Nothing in this wallet could be marked.';
  drawBarcode(document.getElementById('barcode') as unknown as SVGSVGElement, `${next.address}:${finishedAt}`);

  $('rail-sol').textContent =
    next.solPriceUsd !== null ? `SOL $${next.solPriceUsd.toFixed(2)}` : 'SOL —';
  $('foot-time').textContent = `weighed ${clock(finishedAt)}`;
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
      if (holding.cg.status === 'blocked' || holding.cg.status === 'no-pool') {
        name.classList.add('dead');
      }
      tr.append(name);
      tr.append(node('td', 'num', money(holding.markedUsd)));
      const cash = node(
        'td',
        holding.cg.status === 'blocked' || holding.cg.status === 'no-pool' ? 'num dead' : 'num',
        holding.cg.status === 'blocked' || holding.cg.status === 'no-pool'
          ? 'no bid'
          : money(holding.cg.outUsd),
      );
      tr.append(cash);
      return tr;
    }),
  );
  $('receipt-total').textContent = money(totalsNow.cashableUsd);
  $('receipt-gap').textContent = `${money(totalsNow.markedUsd)} marked. ${pct(totalsNow.haircutPct, 1)} of it does not survive the pools. ${totalsNow.unquotedCount} holdings unquoted.`;
  $('receipt-meta').textContent = `ticket ${ticketNumber(next.address)}, ${shortAddress(next.address, 6, 6)}, weighed ${clock(weighedAt || next.fetchedAt)}`;
}

/* ── the weigh ─────────────────────────────────────────────────── */

function setProgress(text: string, count = ''): void {
  $('progress').hidden = false;
  $('progress-text').textContent = text;
  $('progress-count').textContent = count;
}

function stopStream(): void {
  if (stream) {
    stream.close();
    stream = null;
  }
}

function weigh(address: string): void {
  const cleaned = address.trim();
  if (!cleaned) return;
  stopStream();
  const button = $('weigh-form').querySelector('button');
  if (button) button.disabled = true;
  $('address').setAttribute('value', cleaned);
  ($('address') as HTMLInputElement).value = cleaned;
  pendingRent = null;
  estimateCount = 0;
  portfolio = null;
  setProgress('Opening the weighbridge');
  $('empty-state').hidden = true;
  $('manifest-table').hidden = true;
  $('ticket-wrap').hidden = true;
  $('dust').hidden = true;
  $('rent').hidden = true;
  $('fig-sub').textContent = 'Reading balances, marks and pools. A long tail takes about a minute.';

  const events = new EventSource(`/api/stream/${encodeURIComponent(cleaned)}`);
  stream = events;

  events.addEventListener('phase', (event) => {
    const data = JSON.parse((event as MessageEvent).data) as { stage: string; detail: string };
    setProgress(data.detail);
  });

  events.addEventListener('portfolio', (event) => {
    const data = JSON.parse((event as MessageEvent).data) as Portfolio;
    portfolio = data;
    renderManifest(data);
    paintTotals(summarize(data.holdings));
    setProgress('Weighing each position against its deepest pool', `0/${data.holdings.filter((h) => h.inScope).length}`);
  });

  events.addEventListener('estimate', (event) => {
    if (!portfolio) return;
    const data = JSON.parse((event as MessageEvent).data) as {
      mint: string;
      cg: Holding['cg'];
      pool: Holding['pool'];
    };
    const holding = portfolio.holdings.find((h) => h.mint === data.mint);
    if (!holding) return;
    holding.cg = data.cg;
    holding.pool = data.pool;
    estimateCount += 1;
    const scoped = portfolio.holdings.filter((h) => h.inScope).length;
    setProgress('Weighing each position against its deepest pool', `${Math.min(estimateCount, scoped)}/${scoped}`);
    renderRows(portfolio.holdings.filter((h) => h.inScope));
    paintTotals(summarize(portfolio.holdings));
  });

  events.addEventListener('check', (event) => {
    if (!portfolio) return;
    const data = JSON.parse((event as MessageEvent).data) as {
      mint: string;
      check: CheckQuote;
      totals: Totals;
    };
    const holding = portfolio.holdings.find((h) => h.mint === data.mint);
    if (holding) {
      holding.check = data.check;
      if (data.check.status === 'ok' && holding.cg.outUsd > 0) {
        const diff = Math.abs(holding.cg.outUsd - data.check.outUsd) / Math.max(holding.cg.outUsd, 1);
        holding.divergencePct = diff * 100;
        holding.divergenceFlag = diff * 100 > 15;
      }
    }
    renderRows(portfolio.holdings.filter((h) => h.inScope));
    paintTotals(summarize(portfolio.holdings));
  });

  events.addEventListener('done', (event) => {
    if (!portfolio) return;
    const data = JSON.parse((event as MessageEvent).data) as { totals: Totals; finishedAt: string };
    const finalTotals = data.totals;
    paintTotals(finalTotals);
    renderManifest(portfolio);
    paintTicket(portfolio, finalTotals, data.finishedAt);
    paintSources(portfolio);
    buildReceipt(portfolio, finalTotals);
    $('progress').hidden = true;
    $('rent').hidden = false;
    const empty = portfolio.emptyAccounts.length;
    $('rent-empty').textContent = String(empty);
    $('rent-note').textContent = connected
      ? 'The transaction is simulated before you sign. Nothing leaves this page unsigned.'
      : 'Connect a wallet to build and sign the close transaction. Read-only weighs cannot sign.';
    $<HTMLButtonElement>('rent-build').disabled = !connected;
    if (button) button.disabled = false;
    history.replaceState(null, '', `#/w/${portfolio!.address}`);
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
      fail('The stream closed before the weigh finished.');
    }
  });

  events.onerror = () => {
    if (!stream) return;
    if (portfolio) {
      // The server already sent data; a transport drop is recoverable by reloading.
      fail('The connection dropped mid-weigh. Try again.');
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
  $('empty-state').hidden = false;
  $('empty-state').textContent = message;
  $('fig-sub').textContent = message;
}

/* ── wallet ────────────────────────────────────────────────────── */

function paintWallet(): void {
  const state = $('wallet-state');
  if (!connected) {
    state.replaceChildren(document.createTextNode('to reclaim rent, or paste an address above.'));
    $('connect').textContent = 'Connect a wallet';
    $<HTMLButtonElement>('rent-build').disabled = true;
    return;
  }
  state.replaceChildren(document.createTextNode(`connected as ${shortAddress(connected.account.address, 4, 4)}. `));
  const out = node('button', 'link-button', 'Disconnect');
  out.type = 'button';
  out.addEventListener('click', async () => {
    if (connected) await disconnectWallet(connected.wallet).catch(() => undefined);
    connected = null;
    pendingRent = null;
    paintWallet();
  });
  state.append(out);
  $('connect').textContent = connected.wallet.name;
}

function offerWallets(trigger: HTMLElement): void {
  const wallets = solanaWallets();
  openPopover(trigger, () => {
    if (!wallets.length) {
      const empty = node('p', 'pop-detail', 'No Solana wallet answered in this browser. Install Phantom or Solflare, or paste an address above.');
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
          weigh(account.address);
        } catch (error) {
          fail(error instanceof Error ? error.message : 'The wallet refused the connection.');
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
      $('rent-sign').textContent = `Sign to reclaim ${(data.netLamports / 1e9).toFixed(5)} SOL`;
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
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    weigh(($('address') as HTMLInputElement).value);
  });

  const samples = $('samples');
  for (const sample of SAMPLES) {
    const button = node('button', undefined, sample.label);
    button.type = 'button';
    button.title = `Weigh ${sample.address}`;
    button.addEventListener('click', () => weigh(sample.address));
    samples.append(button);
  }

  $('connect').addEventListener('click', (event) => {
    if (connected) {
      offerWallets(event.currentTarget as HTMLElement);
    } else {
      offerWallets(event.currentTarget as HTMLElement);
    }
  });

  $('rent-build').addEventListener('click', () => void buildRent());
  $('rent-sign').addEventListener('click', () => void signRent());

  $('receipt-open').addEventListener('click', () => {
    if (!portfolio || !totals) return;
    buildReceipt(portfolio, totals);
    const dialog = $('receipt-dialog') as HTMLDialogElement;
    dialog.showModal();
  });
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

  const address = $('address') as HTMLInputElement;
  address.addEventListener('input', () => {
    address.value = address.value.replace(/\s+/g, '');
  });

  const hash = window.location.hash.match(/^#\/w\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
  if (hash) weigh(hash[1]);
  else $('foot-time').textContent = clock(new Date().toISOString());
}

wire();
