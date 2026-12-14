const CATEGORY_META = {
  parking:             { label: 'Parking',               bg: '#eaf3ff', fg: '#145bbb', bar: '#1467e8' },
  pickup_dropoff:      { label: 'Pick-up & drop-off',     bg: '#fff1e5', fg: '#995412', bar: '#e2924c' },
  taxi_rideshare:      { label: 'Taxi & rideshare',       bg: '#f0ecff', fg: '#6145c3', bar: '#7257d5' },
  public_transport:    { label: 'Public transport',       bg: '#e6f7f5', fg: '#0f7d72', bar: '#50a8a1' },
  terminal_experience: { label: 'Terminal experience',    bg: '#fdeef0', fg: '#a3355a', bar: '#c4547a' },
  general_airport:     { label: 'General airport',        bg: '#edf7ef', fg: '#39734a', bar: '#55a86d' },
  unclassified:        { label: 'Unclassified',           bg: '#eef1f5', fg: '#556174', bar: '#b7c0ce' }
};
const SENTIMENT_META = {
  positive:     { label: 'Positive',     bg: '#e9f8ef', fg: '#187544' },
  neutral:      { label: 'Neutral',      bg: '#eef1f5', fg: '#556174' },
  negative:     { label: 'Negative',     bg: '#ffeded', fg: '#ad2f2f' },
  unclassified: { label: 'Unclassified', bg: '#eef1f5', fg: '#556174' }
};
const SOURCE_LABELS = {
  reddit: 'Reddit', youtube: 'YouTube', facebook_search: 'Facebook (search)',
  instagram_search: 'Instagram (search)', linkedin_search: 'LinkedIn (search)', web_search: 'Web',
  news_search: 'News', facebook_direct: 'Facebook (direct)', instagram_direct: 'Instagram (hashtag)',
  google_reviews: 'Google reviews', facebook_own: 'Facebook (MelAir)', instagram_own: 'Instagram (MelAir)',
  google_alerts: 'Google Alerts'
};
const SOURCE_PALETTE = ['#1467e8', '#7257d5', '#e2924c', '#50a8a1', '#c4547a', '#55a86d', '#a96408', '#6145c3', '#0d9488', '#dc2626', '#0891b2', '#c026d3'];
function sourceLabel(s) { return SOURCE_LABELS[s] || s; }
function sourceColor(s) {
  const keys = Object.keys(SOURCE_LABELS);
  const idx = keys.indexOf(s);
  return SOURCE_PALETTE[idx >= 0 ? idx % SOURCE_PALETTE.length : Math.abs(hashCode(s)) % SOURCE_PALETTE.length];
}
function hashCode(str) { let h = 0; for (let i = 0; i < str.length; i++) h = (h << 5) - h + str.charCodeAt(i); return h; }

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const state = {
  accessToken: '',
  accessRole: '',
  tab: 'mentions',
  wiAdminMode: false,
  wiPane: 'search',
  siPane: 'overview',
  siKeywordMode: 'ytd',
  wiLimit: 20,
  wiLastQuery: '',
  wiLastTotalCount: 0,
  view: 'overview',
  filters: { q: '', category: 'all', sentiment: 'all', source: 'all', days: 14 },
  page: 1,
  pageSize: 20,
  density: 'comfortable',
  trendMode: 'volume',
  waViewMode: 'indexable',
  ciViewMode: 'indexable',
  ciContentType: '',
  analytics: null,
  mentionsResp: null,
  wordCloud: null,
  trends: null
};

function readStateFromUrl() {
  const p = new URLSearchParams(location.search);
  const tabParam = p.get('tab');
  state.tab = (tabParam === 'website-intelligence' || tabParam === 'search-intelligence' || tabParam === 'strategic-intelligence') ? tabParam : 'mentions';
  state.view = p.get('view') || 'overview';
  state.filters.q = p.get('q') || '';
  state.filters.category = p.get('category') || 'all';
  state.filters.sentiment = p.get('sentiment') || 'all';
  state.filters.source = p.get('source') || 'all';
  state.filters.days = Number(p.get('days')) || 14;
  state.page = Number(p.get('page')) || 1;
  state.density = p.get('density') || 'comfortable';
}

function writeStateToUrl() {
  const p = new URLSearchParams();
  if (state.tab !== 'mentions') p.set('tab', state.tab);
  if (state.view !== 'overview') p.set('view', state.view);
  if (state.filters.q) p.set('q', state.filters.q);
  if (state.filters.category !== 'all') p.set('category', state.filters.category);
  if (state.filters.sentiment !== 'all') p.set('sentiment', state.filters.sentiment);
  if (state.filters.source !== 'all') p.set('source', state.filters.source);
  if (state.filters.days !== 14) p.set('days', state.filters.days);
  if (state.page !== 1) p.set('page', state.page);
  if (state.density !== 'comfortable') p.set('density', state.density);
  const qs = p.toString();
  history.replaceState(null, '', qs ? `?${qs}` : location.pathname);
}

function syncControlsFromState() {
  document.getElementById('search').value = state.filters.q;
  document.getElementById('category').value = state.filters.category;
  document.getElementById('sentiment').value = state.filters.sentiment;
  document.getElementById('source').value = state.filters.source;
  document.getElementById('period').value = String(state.filters.days);
  document.querySelectorAll('#mainNav a').forEach((a) => a.classList.toggle('active', a.dataset.view === state.view));
  document.querySelectorAll('.viewtoggle button[data-density]').forEach((b) => b.classList.toggle('on', b.dataset.density === state.density));
  const table = document.querySelector('#mentionsSection .tablewrap table');
  if (table) table.parentElement.parentElement.classList.toggle('density-compact', state.density === 'compact');
}

function apiQueryString(extra) {
  const p = new URLSearchParams();
  if (state.filters.q) p.set('q', state.filters.q);
  if (state.filters.category !== 'all') p.set('category', state.filters.category);
  if (state.filters.sentiment !== 'all') p.set('sentiment', state.filters.sentiment);
  if (state.filters.source !== 'all') p.set('source', state.filters.source);
  p.set('days', state.filters.days);
  Object.entries(extra || {}).forEach(([k, v]) => p.set(k, v));
  return p.toString();
}

async function loadAll() {
  setLoading(true);
  try {
    const [analyticsRes, mentionsRes, wordCloudRes] = await Promise.all([
      authFetch(`/api/analytics?${apiQueryString()}`).then((r) => r.json()),
      authFetch(`/api/mentions?${apiQueryString({ page: state.page, pageSize: state.pageSize })}`).then((r) => r.json()),
      authFetch(`/api/word-cloud?${apiQueryString()}`).then((r) => r.json())
    ]);
    state.analytics = analyticsRes;
    state.mentionsResp = mentionsRes;
    state.wordCloud = wordCloudRes;
    render();
    document.getElementById('syncStatus').textContent = `Updated ${new Date().toLocaleTimeString('en-AU', { timeZone: 'Australia/Melbourne', hour: 'numeric', minute: '2-digit' })}`;
  } catch (err) {
    document.getElementById('syncStatus').textContent = 'Update failed';
    console.error(err);
  } finally {
    setLoading(false);
  }
}

function setLoading(isLoading) {
  document.querySelectorAll('.kpi .value').forEach((el) => { if (isLoading) el.classList.add('skel'); else el.classList.remove('skel'); });
}

function render() {
  const steps = [
    writeStateToUrl,
    applyProductTabVisibility,
    syncControlsFromState,
    renderActiveFilterChips,
    applyViewVisibility,
    renderSourceOptions,
    renderKpis,
    renderChart,
    renderCategoryBars,
    renderCategoryDetail,
    renderWordCloud,
    renderSearchDemand,
    renderEmergingSearches,
    renderSeasonality,
    renderSourceBars,
    renderWatchNote,
    renderMentions
  ];
  for (const step of steps) {
    try {
      step();
    } catch (err) {
      console.error(`render step "${step.name}" failed:`, err);
    }
  }
}

function applyProductTabVisibility() {
  // Paused (not removed): Strategic Intelligence is hidden from the product
  // entirely, for every role including admin, while the approach gets
  // rethought -- the backend/schema/data are untouched (nothing deleted),
  // so this is reversible by changing one line, not a rebuild, whenever
  // it's picked back up. A client (or admin) reaching here via a stale/
  // guessed ?tab= URL param is bounced back to Mentions rather than shown
  // an empty shell. The admin API routes remain reachable directly if
  // ever needed, but there is no UI entry point to them.
  const strategicTabButton = document.querySelector('.ptab[data-tab="strategic-intelligence"]');
  if (strategicTabButton) strategicTabButton.hidden = true;
  if (state.tab === 'strategic-intelligence') state.tab = 'mentions';

  document.getElementById('mentionsTab').hidden = state.tab !== 'mentions';
  document.getElementById('wiTab').hidden = state.tab !== 'website-intelligence';
  document.getElementById('siTab').hidden = state.tab !== 'search-intelligence';
  document.getElementById('strategicTab').hidden = state.tab !== 'strategic-intelligence';
  document.querySelectorAll('.ptab').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab));
  document.getElementById('wiSearchView').hidden = state.tab === 'website-intelligence' && state.wiAdminMode;
  document.getElementById('wiAdminView').hidden = !(state.tab === 'website-intelligence' && state.wiAdminMode);

  document.querySelectorAll('.wi-subtab[data-wipane]').forEach((b) => b.classList.toggle('active', b.dataset.wipane === state.wiPane));
  document.getElementById('wiPaneSearch').hidden = state.wiPane !== 'search';
  document.getElementById('wiPaneArchitecture').hidden = state.wiPane !== 'architecture';
  document.getElementById('wiPaneInventory').hidden = state.wiPane !== 'inventory';

  document.querySelectorAll('.wi-subtab[data-sipane]').forEach((b) => b.classList.toggle('active', b.dataset.sipane === state.siPane));
  document.getElementById('siPaneOverview').hidden = state.siPane !== 'overview';
  document.getElementById('siPaneKeywords').hidden = state.siPane !== 'keywords';
  document.getElementById('siPanePages').hidden = state.siPane !== 'pages';
}

function applyViewVisibility() {
  const v = state.view;
  document.getElementById('kpis').hidden = v === 'mentions' || v === 'categories' || v === 'sources' || v === 'settings';
  document.getElementById('overviewGrid').hidden = v !== 'overview';
  document.getElementById('wordCloudSection').hidden = v !== 'overview';
  document.getElementById('searchDemandSection').hidden = v !== 'overview';
  document.getElementById('emergingSearchesSection').hidden = v !== 'overview';
  document.getElementById('seasonalitySection').hidden = v !== 'overview';
  document.getElementById('mentionsSection').hidden = v === 'categories' || v === 'sources' || v === 'settings';
  document.getElementById('categoriesSection').hidden = v !== 'categories';
  document.getElementById('sourcesSection').hidden = v !== 'sources';
  document.getElementById('settingsSection').hidden = v !== 'settings';
  document.getElementById('mentionsTitle').textContent = v === 'mentions' ? 'All mentions' : 'Recent mentions';
  document.getElementById('reclassifyBtn').hidden = state.filters.category !== 'unclassified';
}

function renderActiveFilterChips() {
  const chips = [];
  const f = state.filters;
  if (f.category !== 'all') chips.push(['category', `Category: ${CATEGORY_META[f.category]?.label || f.category}`]);
  if (f.sentiment !== 'all') chips.push(['sentiment', `Sentiment: ${SENTIMENT_META[f.sentiment]?.label || f.sentiment}`]);
  if (f.source !== 'all') chips.push(['source', `Source: ${sourceLabel(f.source)}`]);
  if (f.q) chips.push(['q', `"${f.q}"`]);
  const container = document.getElementById('activeFilter');
  container.classList.toggle('show', chips.length > 0);
  container.innerHTML = chips.length
    ? '<span>Showing:</span>' + chips.map(([key, label]) =>
        `<span class="chip">${escapeHtml(label)}<button type="button" data-remove-filter="${key}" aria-label="Remove filter">×</button></span>`
      ).join('')
    : '';
}

function renderSourceOptions() {
  const sel = document.getElementById('source');
  if (sel.dataset.populated) return;
  const known = Object.keys(SOURCE_LABELS);
  sel.innerHTML = '<option value="all">All sources</option>' + known.map((s) => `<option value="${s}">${sourceLabel(s)}</option>`).join('');
  sel.value = state.filters.source;
  sel.dataset.populated = '1';
}

function fmtPct(p) { return `${p}%`; }
function fmtDelta(pct, invert) {
  if (pct === null || pct === undefined) return '';
  const up = invert ? pct < 0 : pct > 0;
  const cls = pct === 0 ? '' : up ? 'up' : 'down';
  const arrow = pct > 0 ? '↑' : pct < 0 ? '↓' : '→';
  return `<span class="${cls}">${arrow} ${Math.abs(pct)}%</span> vs previous period`;
}

function renderKpis() {
  const a = state.analytics;
  if (!a) return;
  document.getElementById('kpiTotal').textContent = a.total.toLocaleString();
  document.getElementById('kpiTotalDelta').innerHTML = fmtDelta(a.previousPeriod.totalChangePct);

  document.getElementById('kpiPositive').textContent = fmtPct(a.sentiment.positive.pct);
  document.getElementById('kpiPositiveDelta').textContent = `${a.sentiment.positive.count.toLocaleString()} mentions`;

  document.getElementById('kpiNegative').textContent = fmtPct(a.sentiment.negative.pct);
  const negPtDelta = a.previousPeriod.sentiment.negative.pct - a.sentiment.negative.pct;
  document.getElementById('kpiNegativeDelta').innerHTML = a.previousPeriod.total > 0
    ? fmtDelta(Math.round(-negPtDelta * 10) / 10, true).replace('vs previous period', 'pts vs previous period')
    : '';

  const realCats = a.categories.filter((c) => c.category !== 'unclassified');
  const largest = realCats.reduce((max, c) => (c.count > (max?.count || 0) ? c : max), null);
  document.getElementById('kpiLargest').textContent = largest ? largest.label : '–';
  document.getElementById('kpiLargestDelta').textContent = largest && a.total > 0
    ? `${Math.round((largest.count / a.total) * 1000) / 10}% of all mentions` : '';

  const unclassified = a.categories.find((c) => c.category === 'unclassified');
  const uCount = unclassified ? unclassified.count : 0;
  document.getElementById('kpiUnclassified').textContent = uCount.toLocaleString();
  document.getElementById('kpiUnclassifiedDelta').textContent = a.total > 0 ? `${Math.round((uCount / a.total) * 1000) / 10}% of mentions` : '';
  document.getElementById('reviewCount').textContent = uCount;
}

let trendChart;
function renderChart() {
  const a = state.analytics;
  if (!a) return;
  const canvas = document.getElementById('trendChart');
  if (!canvas) return;
  if (typeof Chart === 'undefined') {
    canvas.closest('.chart-wrap').innerHTML = '<p class="chart-unavailable">Chart could not load.</p>';
    return;
  }
  const ctx = canvas.getContext('2d');
  const labels = a.timeSeries.map((d) => new Date(d.day + 'T00:00:00').toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }));

  let datasets;
  if (state.trendMode === 'volume') {
    datasets = [
      { label: 'Total mentions', data: a.timeSeries.map((d) => d.total), borderColor: '#1467e8', backgroundColor: 'rgba(20,103,232,.15)', fill: true, tension: 0.3 },
      { label: 'Negative', data: a.timeSeries.map((d) => d.negative), borderColor: '#c43d3d', borderDash: [5, 5], fill: false, tension: 0.3 }
    ];
  } else {
    datasets = [
      { label: 'Positive', data: a.timeSeries.map((d) => d.positive), borderColor: '#14804a', fill: false, tension: 0.3 },
      { label: 'Neutral', data: a.timeSeries.map((d) => d.neutral), borderColor: '#68758a', fill: false, tension: 0.3 },
      { label: 'Negative', data: a.timeSeries.map((d) => d.negative), borderColor: '#c43d3d', fill: false, tension: 0.3 }
    ];
  }

  if (trendChart) trendChart.destroy();
  trendChart = new Chart(ctx, {
    type: 'line',
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      scales: { y: { beginAtZero: true, ticks: { precision: 0 } } },
      plugins: {
        legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 11 } } },
        tooltip: {
          callbacks: {
            afterTitle: (items) => (a.timeSeries[items[0].dataIndex]?.partial ? '(partial day)' : '')
          }
        }
      }
    }
  });
}

function renderCategoryBars() {
  const a = state.analytics;
  if (!a) return;
  const sorted = [...a.categories].sort((x, y) => y.count - x.count);
  const max = sorted.length ? sorted[0].count : 0;
  const container = document.getElementById('categoryBars');
  container.innerHTML = sorted.map((c) => {
    const meta = CATEGORY_META[c.category] || CATEGORY_META.unclassified;
    const width = max > 0 ? Math.max((c.count / max) * 100, c.count > 0 ? 3 : 0) : 0;
    const active = state.filters.category === c.category;
    return `<button class="catrow${active ? ' active' : ''}" type="button" data-category="${c.category}">
      <strong>${escapeHtml(meta.label)}</strong>
      <span class="bar"><i style="width:${width}%;background:${meta.bar}"></i></span>
      <span>${c.count.toLocaleString()}</span>
    </button>`;
  }).join('');
}

// Dedicated Categories view: one row per category with its count, share of
// the filtered total, sentiment split, and change vs. the immediately
// preceding equivalent period -- all derived directly from a.categories /
// a.previousPeriod.categories, never invented client-side.
function renderCategoryDetail() {
  const a = state.analytics;
  const container = document.getElementById('categoryDetail');
  if (!a) return;
  const sorted = [...a.categories].sort((x, y) => y.count - x.count);
  const prevByCategory = new Map(a.previousPeriod.categories.map((c) => [c.category, c.count]));

  const legend = ['positive', 'neutral', 'negative', 'unclassified'].map((s) =>
    `<span><i style="background:${sentimentBarColor(s)}"></i>${SENTIMENT_META[s].label}</span>`
  ).join('');

  const rows = sorted.map((c) => {
    const meta = CATEGORY_META[c.category] || CATEGORY_META.unclassified;
    const share = a.total > 0 ? Math.round((c.count / a.total) * 1000) / 10 : 0;
    const s = c.sentiment;
    const segTotal = s.positive + s.neutral + s.negative + s.unclassified || 1;
    const seg = (n) => (n / segTotal) * 100;
    const prevCount = prevByCategory.get(c.category) || 0;
    let trend;
    if (prevCount === 0 && c.count === 0) trend = { text: '– no data', cls: '' };
    else if (prevCount === 0) trend = { text: 'New this period', cls: 'up' };
    else {
      const changePct = Math.round(((c.count - prevCount) / prevCount) * 1000) / 10;
      trend = changePct === 0
        ? { text: 'Flat vs. last period', cls: '' }
        : { text: `${Math.abs(changePct)}% vs. last period`, cls: changePct > 0 ? 'up' : 'down' };
    }
    const active = state.filters.category === c.category;
    return `<button class="catdetailrow" type="button" data-category="${c.category}" style="${active ? 'background:#f8fafc' : ''}">
      <div>
        <div class="catdetail-name">${escapeHtml(meta.label)}</div>
        <div class="catdetail-share">${share}% of filtered mentions</div>
      </div>
      <div>
        <div class="catdetail-stack">
          <span style="width:${seg(s.positive)}%;background:${sentimentBarColor('positive')}"></span>
          <span style="width:${seg(s.neutral)}%;background:${sentimentBarColor('neutral')}"></span>
          <span style="width:${seg(s.negative)}%;background:${sentimentBarColor('negative')}"></span>
          <span style="width:${seg(s.unclassified)}%;background:${sentimentBarColor('unclassified')}"></span>
        </div>
      </div>
      <div class="catdetail-count">${c.count.toLocaleString()}</div>
      <div class="catdetail-trend ${trend.cls}">${trend.text}</div>
    </button>`;
  }).join('');

  container.innerHTML = `<div class="catdetail-legend-row">${legend}</div>${rows || '<p style="color:var(--muted);font-size:13px;padding:14px 0;">No data for this period.</p>'}`;
}

function sentimentBarColor(s) {
  return { positive: '#14804a', neutral: '#c9d2df', negative: '#c43d3d', unclassified: '#dfe5ee' }[s];
}

// Simple flex-wrap tag list sized by frequency -- deliberately not a true
// spiral/packed word cloud (no canvas layout library, no new dependency),
// but the same at-a-glance read: bigger word = mentioned more often.
function renderWordCloud() {
  const data = state.wordCloud;
  const container = document.getElementById('wordCloud');
  const empty = document.getElementById('wordCloudEmpty');
  if (!data) return;
  const words = data.words || [];
  empty.hidden = words.length > 0;
  container.hidden = words.length === 0;
  if (words.length === 0) { container.innerHTML = ''; return; }

  const max = words[0].count;
  const min = words[words.length - 1].count;
  const MIN_PX = 13;
  const MAX_PX = 30;
  container.innerHTML = words.map((w) => {
    const t = max > min ? (w.count - min) / (max - min) : 1;
    const size = Math.round(MIN_PX + t * (MAX_PX - MIN_PX));
    return `<span class="wordtag" style="font-size:${size}px;" title="${w.count} mention${w.count > 1 ? 's' : ''}">${escapeHtml(w.word)}</span>`;
  }).join('');
}

// Google Trends data (via DataForSEO -- see src/trends.js), independent of
// the dashboard's own search/category/sentiment/date filters since it's not
// a query over mentions. Every section always renders the last successful
// fetch with its own "Last updated" timestamp -- never emptied out just
// because the most recent attempt failed (see src/trends.js's retry/
// fallback handling); `stale` quietly flags that case instead.
function renderTrendsUpdated(elId, data) {
  const el = document.getElementById(elId);
  if (!data) { el.textContent = ''; return; }
  el.classList.toggle('stale', !!data.stale);
  if (!data.lastUpdated) { el.textContent = 'Not yet available'; return; }
  const when = new Date(data.lastUpdated).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  el.textContent = data.stale ? `Last updated ${when} (having trouble refreshing)` : `Last updated ${when}`;
}

const TREND_CHART_PALETTE = ['#1467e8', '#7257d5', '#e2924c', '#50a8a1', '#c4547a'];

function renderTrendLineChart(existingChart, canvasId, series, dateLabelOpts) {
  const canvas = document.getElementById(canvasId);
  const seriesWithData = series.filter((s) => s.observations.length > 0);
  if (typeof Chart === 'undefined') {
    canvas.closest('.chart-wrap').innerHTML = '<p class="chart-unavailable">Chart could not load.</p>';
    return null;
  }
  if (seriesWithData.length === 0) return existingChart;

  const labels = seriesWithData[0].observations.map((o) => new Date(o.date + 'T00:00:00').toLocaleDateString('en-AU', dateLabelOpts));
  const datasets = seriesWithData.map((s, i) => ({
    label: s.keyword,
    data: s.observations.map((o) => o.value),
    borderColor: TREND_CHART_PALETTE[i % TREND_CHART_PALETTE.length],
    fill: false,
    tension: 0.3,
    pointRadius: 0
  }));
  if (existingChart) existingChart.destroy();
  return new Chart(canvas.getContext('2d'), {
    type: 'line',
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      scales: { y: { beginAtZero: true, max: 100 } },
      plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 11 } } } }
    }
  });
}

function wowArrow(pct) { return pct > 0 ? '▲' : pct < 0 ? '▼' : ''; }

let searchDemandChart;
function renderSearchDemand() {
  const data = state.trends?.searchDemand;
  renderTrendsUpdated('searchDemandUpdated', data);
  if (!data) return;

  searchDemandChart = renderTrendLineChart(searchDemandChart, 'searchDemandChart', data.series, { day: 'numeric', month: 'short' });

  document.getElementById('searchDemandStats').innerHTML = data.series.map((s) => {
    const st = s.stats;
    if (!st || st.wowChangePct === null) {
      return `<div class="trend-stat-row"><div class="kw">${escapeHtml(s.keyword)}</div><div class="wow">Not enough data yet</div><div></div></div>`;
    }
    return `<div class="trend-stat-row">
      <div class="kw">${escapeHtml(s.keyword)}</div>
      <div class="wow">${wowArrow(st.wowChangePct)} ${Math.abs(st.wowChangePct)}% WoW</div>
      <div class="spike-pill ${st.spikeStatus}">${st.spikeStatus}</div>
    </div>`;
  }).join('');
}

function renderEmergingSearches() {
  const data = state.trends?.emergingSearches;
  renderTrendsUpdated('emergingSearchesUpdated', data);
  const list = document.getElementById('emergingSearchesList');
  const empty = document.getElementById('emergingSearchesEmpty');
  if (!data) return;

  const themes = (data.themes || []).filter((t) => t.queries.length > 0);
  empty.hidden = themes.length > 0;
  list.hidden = themes.length === 0;
  if (themes.length === 0) { list.innerHTML = ''; return; }

  list.innerHTML = themes.map((t) => `
    <div>
      <div class="trend-theme-label">${escapeHtml(t.theme)}</div>
      <div class="trend-chips">${t.queries.map((q) => {
        const badgeCls = q.isMassiveGrowth ? 'massive' : (q.isBreakout ? 'breakout' : 'rising');
        const badgeText = q.isBreakout ? 'Breakout' : `+${q.value}%`;
        return `<a class="trend-chip" href="https://trends.google.com/trends/explore?q=${encodeURIComponent(q.query)}&geo=AU" target="_blank" rel="noopener">
          ${escapeHtml(q.query)}
          <span class="badge ${badgeCls}">${badgeText}</span>
        </a>`;
      }).join('')}
      </div>
    </div>`).join('');
}

let seasonalityChart;
function renderSeasonality() {
  const data = state.trends?.seasonality;
  renderTrendsUpdated('seasonalityUpdated', data);
  if (!data) return;

  seasonalityChart = renderTrendLineChart(seasonalityChart, 'seasonalityChart', data.series, { day: 'numeric', month: 'short', year: '2-digit' });

  document.getElementById('seasonalityStats').innerHTML = data.series.map((s) => {
    const y = s.yoy;
    if (!y || y.yoyChangePct === null) {
      return `<div class="trend-stat-row"><div class="kw">${escapeHtml(s.keyword)}</div><div class="wow">Not enough history yet</div><div></div></div>`;
    }
    return `<div class="trend-stat-row">
      <div class="kw">${escapeHtml(s.keyword)}</div>
      <div class="wow">${wowArrow(y.yoyChangePct)} ${Math.abs(y.yoyChangePct)}% YoY</div>
      <div></div>
    </div>`;
  }).join('');
}

function renderSourceBars() {
  const a = state.analytics;
  if (!a) return;
  const sorted = [...a.bySource].sort((x, y) => y.count - x.count);
  const max = sorted.length ? sorted[0].count : 0;
  document.getElementById('sourceBars').innerHTML = sorted.map((s) => {
    const width = max > 0 ? Math.max((s.count / max) * 100, 3) : 0;
    return `<div class="catrow" style="grid-template-columns:minmax(150px,1.35fr) 2.4fr 50px;cursor:default;">
      <strong>${escapeHtml(sourceLabel(s.source))}</strong>
      <span class="bar"><i style="width:${width}%;background:${sourceColor(s.source)}"></i></span>
      <span>${s.count.toLocaleString()}</span>
    </div>`;
  }).join('') || '<p style="color:var(--muted);font-size:13px;">No data for this period.</p>';
}

// One generated insight, only when the swing is both a meaningful share of
// volume and not just noise from a tiny sample -- never invented, always
// derived directly from the returned negativeByCategory aggregates.
function renderWatchNote() {
  const a = state.analytics;
  const note = document.getElementById('watchNote');
  if (!a || a.previousPeriod.total === 0) { note.hidden = true; return; }

  let best = null;
  for (const cur of a.negativeByCategory) {
    if (cur.category === 'unclassified' || cur.count < 5) continue;
    const prev = a.previousPeriod.negativeByCategory.find((p) => p.category === cur.category);
    if (!prev || prev.count < 3) continue;
    const changePct = Math.round(((cur.count - prev.count) / prev.count) * 100);
    if (Math.abs(changePct) >= 15 && (!best || Math.abs(changePct) > Math.abs(best.changePct))) {
      best = { label: cur.label, changePct };
    }
  }

  if (!best) { note.hidden = true; return; }
  const dir = best.changePct > 0 ? 'up' : 'down';
  note.hidden = false;
  note.innerHTML = `<strong>Watch:</strong> Negative ${escapeHtml(best.label.toLowerCase())} mentions are ${dir} ${Math.abs(best.changePct)}% versus the previous ${state.filters.days} days.`;
}

function renderMentions() {
  const resp = state.mentionsResp;
  if (!resp) return;
  const rows = resp.results;
  document.getElementById('mentionsEmpty').hidden = rows.length > 0;
  document.querySelector('#mentionsSection .tablewrap').hidden = rows.length === 0;

  const rowHtml = (m) => {
    const catMeta = CATEGORY_META[m.category] || CATEGORY_META.unclassified;
    const sentMeta = SENTIMENT_META[m.sentiment || 'unclassified'] || SENTIMENT_META.unclassified;
    const when = new Date(m.first_seen_at).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
    const titleHtml = m.title ? `<div class="mention-title">${escapeHtml(m.title)}</div>` : '';
    const snippetHtml = m.snippet ? `<div class="snippet">${escapeHtml(m.snippet)}</div>` : '';
    const confidence = typeof m.category_confidence === 'number' ? `${Math.round(m.category_confidence * 100)}%` : '—';
    const openLink = m.url ? `<a href="${m.url}" target="_blank" rel="noopener">Open ↗</a>` : '';
    return { catMeta, sentMeta, when, titleHtml, snippetHtml, confidence, openLink };
  };

  document.getElementById('mentionRows').innerHTML = rows.map((m) => {
    const r = rowHtml(m);
    return `<tr>
      <td><span class="source">${escapeHtml(sourceLabel(m.source))}</span><span class="sub">${r.when}</span></td>
      <td>
        <select class="catselect" data-manual-category="${m.id}" style="background:${r.catMeta.bg};color:${r.catMeta.fg}">
          ${Object.entries(CATEGORY_META).map(([val, meta]) => `<option value="${val}" ${val === m.category ? 'selected' : ''}>${escapeHtml(meta.label)}</option>`).join('')}
        </select>
      </td>
      <td><span class="pill" style="background:${r.sentMeta.bg};color:${r.sentMeta.fg}">${escapeHtml(r.sentMeta.label)}</span></td>
      <td>${r.titleHtml}${r.snippetHtml}</td>
      <td>${m.author ? escapeHtml(m.author) : '—'}</td>
      <td class="confidence">${r.confidence}</td>
      <td class="actions">${r.openLink}</td>
    </tr>`;
  }).join('');

  document.getElementById('mentionCards').innerHTML = rows.map((m) => {
    const r = rowHtml(m);
    return `<div class="card" style="padding:12px;margin-bottom:10px;">
      <div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:6px;">
        <span class="source">${escapeHtml(sourceLabel(m.source))}</span>
        <span class="pill" style="background:${r.sentMeta.bg};color:${r.sentMeta.fg}">${escapeHtml(r.sentMeta.label)}</span>
      </div>
      <div class="sub" style="margin-bottom:6px;">${r.when}</div>
      ${r.titleHtml}${r.snippetHtml}
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:8px;">
        <span class="pill" style="background:${r.catMeta.bg};color:${r.catMeta.fg}">${escapeHtml(r.catMeta.label)}</span>
        ${r.openLink}
      </div>
    </div>`;
  }).join('');

  document.getElementById('visibleCount').textContent = `${resp.total.toLocaleString()} matching mentions`;
  renderPager(resp);
}

function renderPager(resp) {
  const totalPages = Math.max(1, Math.ceil(resp.total / resp.pageSize));
  const cur = resp.page;
  document.getElementById('pagerSummary').textContent = resp.total > 0
    ? `Showing ${(cur - 1) * resp.pageSize + 1}-${Math.min(cur * resp.pageSize, resp.total)} of ${resp.total}`
    : '';

  const pageNumbers = [];
  const start = Math.max(1, cur - 2);
  const end = Math.min(totalPages, start + 4);
  for (let i = start; i <= end; i++) pageNumbers.push(i);

  const pager = document.getElementById('pager');
  pager.innerHTML =
    `<button type="button" data-page="${cur - 1}" ${cur <= 1 ? 'disabled' : ''} aria-label="Previous page">‹</button>` +
    pageNumbers.map((n) => `<button type="button" class="${n === cur ? 'on' : ''}" data-page="${n}">${n}</button>`).join('') +
    `<button type="button" data-page="${cur + 1}" ${cur >= totalPages ? 'disabled' : ''} aria-label="Next page">›</button>`;
}

function getAdminToken() {
  let token = sessionStorage.getItem('adminToken');
  if (!token) {
    token = prompt('Admin token required for this action:');
    if (token) sessionStorage.setItem('adminToken', token);
  }
  return token;
}

async function setManualCategory(id, category) {
  const token = getAdminToken();
  if (!token) { loadAll(); return; }
  const res = await fetch(`/admin/mentions/${id}/category`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ category })
  });
  if (res.status === 403) {
    sessionStorage.removeItem('adminToken');
    alert('Admin token was rejected. Please try again.');
  } else if (!res.ok) {
    alert('Failed to update category.');
  }
  loadAll();
}

async function reclassifyUnclassified() {
  const token = getAdminToken();
  if (!token) return;
  const btn = document.getElementById('reclassifyBtn');
  const originalText = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Reclassifying…';
  try {
    const res = await fetch('/admin/reclassify-unclassified', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 403) {
      sessionStorage.removeItem('adminToken');
      alert('Admin token was rejected. Please try again.');
    } else {
      const data = await res.json();
      alert(`Reclassified ${data.reclassified} of ${data.attempted} unclassified mentions.`);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = originalText;
    loadAll();
  }
}

// Pages through /admin/backfill-categories until the server reports no rows
// left with no category at all -- capped at 50 pages (5,000 mentions) per
// click so one runaway backlog can't hang the button indefinitely; a second
// click resumes automatically since the server-side cursor is stateless
// (each call starts from afterId=0 and just stops once nothing matches).
async function backfillCategories() {
  const token = getAdminToken();
  if (!token) return;
  const btn = document.getElementById('backfillBtn');
  const originalText = btn.textContent;
  btn.disabled = true;
  let afterId = 0;
  let totalAttempted = 0;
  let totalBackfilled = 0;
  try {
    for (let page = 0; page < 50; page++) {
      btn.textContent = totalAttempted > 0 ? `Backfilling… (${totalAttempted} processed)` : 'Backfilling…';
      const res = await fetch('/admin/backfill-categories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ afterId })
      });
      if (res.status === 403) {
        sessionStorage.removeItem('adminToken');
        alert('Admin token was rejected. Please try again.');
        return;
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(`Backfill failed: ${err.error || res.status}`);
        return;
      }
      const data = await res.json();
      totalAttempted += data.attempted;
      totalBackfilled += data.backfilled;
      afterId = data.lastId;
      if (data.done) {
        alert(totalAttempted === 0
          ? 'Nothing to backfill -- every mention already has a category.'
          : `Backfill complete: classified ${totalBackfilled} of ${totalAttempted} mentions that had no category.`);
        return;
      }
    }
    alert(`Backfilled ${totalBackfilled} of ${totalAttempted} so far. There's more left -- click "Backfill missing categories" again to continue.`);
  } finally {
    btn.disabled = false;
    btn.textContent = originalText;
    loadAll();
  }
}

function exportCsv() {
  authFetch(`/api/mentions?${apiQueryString({ page: 1, pageSize: 1000 })}`)
    .then((r) => r.json())
    .then((resp) => {
      const cols = ['source', 'category', 'sentiment', 'severity', 'category_confidence', 'title', 'snippet', 'author', 'first_seen_at', 'url'];
      const csvEscape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const lines = [cols.join(',')].concat(resp.results.map((r) => cols.map((c) => csvEscape(r[c])).join(',')));
      const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `melbourne-airport-mentions-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    });
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

function wireEvents() {
  document.getElementById('search').addEventListener('input', debounce((e) => {
    state.filters.q = e.target.value; state.page = 1; loadAll();
  }, 350));
  document.getElementById('category').addEventListener('change', (e) => { state.filters.category = e.target.value; state.page = 1; loadAll(); });
  document.getElementById('sentiment').addEventListener('change', (e) => { state.filters.sentiment = e.target.value; state.page = 1; loadAll(); });
  document.getElementById('source').addEventListener('change', (e) => { state.filters.source = e.target.value; state.page = 1; loadAll(); });
  document.getElementById('period').addEventListener('change', (e) => { state.filters.days = Number(e.target.value); state.page = 1; loadAll(); });
  document.getElementById('clearBtn').addEventListener('click', () => {
    state.filters = { q: '', category: 'all', sentiment: 'all', source: 'all', days: 14 };
    state.page = 1;
    loadAll();
  });

  document.getElementById('activeFilter').addEventListener('click', (e) => {
    const key = e.target.closest('[data-remove-filter]')?.dataset.removeFilter;
    if (!key) return;
    state.filters[key] = key === 'q' ? '' : 'all';
    state.page = 1;
    loadAll();
  });

  document.getElementById('mainNav').addEventListener('click', (e) => {
    const a = e.target.closest('a[data-view]');
    if (!a) return;
    e.preventDefault();
    state.view = a.dataset.view;
    render();
  });

  document.getElementById('reviewUnclassifiedBtn').addEventListener('click', () => {
    state.filters.category = 'unclassified';
    state.view = 'mentions';
    state.page = 1;
    loadAll();
  });

  document.getElementById('reclassifyBtn').addEventListener('click', reclassifyUnclassified);

  document.getElementById('backfillBtn').addEventListener('click', backfillCategories);

  document.getElementById('exportBtn').addEventListener('click', exportCsv);

  // Every mention ever recorded, no filters, no pagination cap -- distinct
  // from the "Export" button above, which only exports the currently
  // filtered/visible page (capped at 200 rows server-side).
  document.getElementById('mentionsExportAllBtn').addEventListener('click', () => {
    downloadWithAuth('/api/mentions/export', `melair-mentions-export-${new Date().toISOString().slice(0, 10)}.csv`);
  });

  document.querySelectorAll('.seg button[data-trend]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.trendMode = btn.dataset.trend;
      document.querySelectorAll('.seg button[data-trend]').forEach((b) => b.classList.toggle('on', b === btn));
      renderChart();
    });
  });

  document.querySelectorAll('.viewtoggle button[data-density]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.density = btn.dataset.density;
      render();
    });
  });

  document.getElementById('categoryBars').addEventListener('click', (e) => {
    const row = e.target.closest('[data-category]');
    if (!row) return;
    const cat = row.dataset.category;
    state.filters.category = state.filters.category === cat ? 'all' : cat;
    state.page = 1;
    loadAll();
  });

  document.getElementById('categoryDetail').addEventListener('click', (e) => {
    const row = e.target.closest('[data-category]');
    if (!row) return;
    const cat = row.dataset.category;
    state.filters.category = state.filters.category === cat ? 'all' : cat;
    state.view = 'mentions';
    state.page = 1;
    loadAll();
  });

  document.getElementById('mentionRows').addEventListener('change', (e) => {
    const sel = e.target.closest('[data-manual-category]');
    if (!sel) return;
    setManualCategory(Number(sel.dataset.manualCategory), sel.value);
  });

  document.getElementById('pager').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-page]');
    if (!btn || btn.disabled) return;
    state.page = Number(btn.dataset.page);
    loadAll();
  });
}

// Not affected by the dashboard's date/category/sentiment/source filters --
// it's always just "the latest daily Trends fetch", not a range query over
// mentions -- so it loads once at startup rather than on every loadAll().
async function loadTrends() {
  try {
    state.trends = await authFetch('/api/trends').then((r) => r.json());
  } catch (err) {
    console.error('Failed to load trends:', err);
  }
  render();
}

// ---------------------------------------------------------------------
// Website Intelligence -- search over the crawled Melbourne Airport site,
// and the admin Upload Crawl page. Independent of everything above (own
// data, own API, own admin token check), sharing only the sessionStorage
// 'adminToken' key so a person already signed in via Settings elsewhere in
// the app doesn't have to sign in again here.
// ---------------------------------------------------------------------

function renderSnippetHtml(snippet) {
  // ts_headline wraps matches in literal <mark>/</mark>; escape everything
  // first (so any other HTML-like text in a crawled page can't inject
  // markup), then restore just those two known-safe tags.
  return escapeHtml(snippet).replace(/&lt;mark&gt;/g, '<mark>').replace(/&lt;\/mark&gt;/g, '</mark>');
}

function formatCrawlDate(iso) {
  if (!iso) return '–';
  return new Date(iso).toLocaleDateString('en-AU', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });
}

// Plain YYYY-MM-DD for CSV exports specifically -- a machine-sortable,
// locale-independent date, distinct from formatCrawlDate's human-readable
// "27 Nov 2026" used for on-screen display.
function csvCrawlDate(iso) {
  if (!iso) return '';
  return String(iso).slice(0, 10);
}

let wiSearchDebounce = null;
let wiSearchSeq = 0;
const WI_PAGE_SIZE = 20;

// "Load More" and "Export" both just re-run the same search with a bigger
// limit (see search() in src/airportSearch/db.js) rather than tracking an
// offset -- cheap at this dataset's size, and simpler to reason about than
// merging separately-fetched pages client-side. wiLimit resets to the
// initial page size on every new query; only "Load More" grows it.
function wiResetPaging() {
  state.wiLimit = WI_PAGE_SIZE;
}

function wiQueueSearch() {
  wiResetPaging();
  clearTimeout(wiSearchDebounce);
  wiSearchDebounce = setTimeout(wiRunSearch, 300);
}

async function wiRunSearch() {
  const q = document.getElementById('wiQuery').value.trim();
  const seq = ++wiSearchSeq;
  const statusEl = document.getElementById('wiStatus');
  if (q) statusEl.textContent = 'Searching…';
  let data;
  try {
    data = await authFetch(`/api/airport-search/search?q=${encodeURIComponent(q)}&limit=${state.wiLimit}`).then((r) => r.json());
  } catch (err) {
    if (seq === wiSearchSeq) statusEl.textContent = 'Search failed -- please try again.';
    return;
  }
  if (seq !== wiSearchSeq) return; // a newer keystroke's search already landed
  statusEl.textContent = '';
  wiRenderResults(q, data);
}

function wiLoadMore() {
  state.wiLimit += WI_PAGE_SIZE;
  wiRunSearch();
}

function wiRenderResults(q, data) {
  const resultsEl = document.getElementById('wiResults');
  const countRow = document.getElementById('wiCountRow');
  const countEl = document.getElementById('wiCount');
  const loadMoreRow = document.getElementById('wiLoadMoreRow');
  const noMatches = document.getElementById('wiEmptyNoMatches');
  const noCrawl = document.getElementById('wiEmptyNoCrawl');
  resultsEl.innerHTML = '';
  countRow.hidden = true;
  loadMoreRow.hidden = true;
  noMatches.hidden = true;
  noCrawl.hidden = true;

  if (!data || !data.hasPublishedCrawl) {
    noCrawl.hidden = false;
    return;
  }
  if (!q) return; // nothing typed yet -- neutral state, no results/empties
  if (!data.results || data.results.length === 0) {
    document.getElementById('wiEmptyQuery').textContent = q;
    noMatches.hidden = false;
    return;
  }

  // Remembered for the Export button, which re-fetches everything at click
  // time rather than exporting only what's currently rendered on screen.
  state.wiLastQuery = q;
  state.wiLastTotalCount = data.totalCount;

  countRow.hidden = false;
  countEl.textContent = `Showing ${data.results.length} of ${data.totalCount} matching page${data.totalCount === 1 ? '' : 's'}`;
  loadMoreRow.hidden = data.results.length >= data.totalCount;
  resultsEl.innerHTML = data.results.map((r) => {
    const extraUrls = (r.groupUrls || []).filter((u) => u !== r.url);
    const dupes = extraUrls.length
      ? `<div class="wi-dupes">Also at: ${extraUrls.map((u) => `<a href="${escapeHtml(u)}" target="_blank" rel="noopener">${escapeHtml(u)}</a>`).join(', ')}</div>`
      : '';
    return `<article class="wi-result">
      <h3><a href="${escapeHtml(r.url)}" target="_blank" rel="noopener">${escapeHtml(r.title || r.url)}</a></h3>
      <a class="wi-url" href="${escapeHtml(r.url)}" target="_blank" rel="noopener">${escapeHtml(r.url)}</a>
      <div class="wi-snippet">${renderSnippetHtml(r.snippet || '')}</div>
      <div class="wi-meta"><span>Crawled ${formatCrawlDate(r.crawlDate)}</span>${r.matchedInTitle ? '<span>Matched in title/heading</span>' : ''}</div>
      ${dupes}
    </article>`;
  }).join('');
}

// Exports every matching page, not just the batch currently rendered on
// screen -- re-fetches the same query with limit=totalCount (cheap at this
// dataset's size) rather than exporting only what Load More has revealed
// so far.
async function wiExportCsv() {
  const q = state.wiLastQuery;
  const total = state.wiLastTotalCount;
  if (!q || !total) return;
  const btn = document.getElementById('wiExportBtn');
  const originalText = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Exporting…';
  try {
    const data = await authFetch(`/api/airport-search/search?q=${encodeURIComponent(q)}&limit=${total}`).then((r) => r.json());
    const cols = ['url', 'canonicalUrl', 'title', 'site', 'crawlDate', 'matchedInTitle', 'snippet', 'groupUrls'];
    const csvEscape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const plainSnippet = (s) => (s || '').replace(/<\/?mark>/g, '');
    const lines = [cols.join(',')].concat((data.results || []).map((r) => cols.map((c) => {
      if (c === 'snippet') return csvEscape(plainSnippet(r.snippet));
      if (c === 'crawlDate') return csvEscape(csvCrawlDate(r.crawlDate));
      if (c === 'groupUrls') return csvEscape((r.groupUrls || []).join('; '));
      return csvEscape(r[c]);
    }).join(',')));
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `melbourne-airport-website-search-${q.replace(/[^a-z0-9]+/gi, '-').slice(0, 40)}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } finally {
    btn.disabled = false;
    btn.textContent = originalText;
  }
}

// ---------------------------------------------------------------------
// Website Architecture -- a directory hierarchy built purely from the
// published crawl's URL paths (src/airportSearch/siteArchitecture.js on the
// server). "Folder depth" here is never the same thing as a page's own
// "crawl depth" (Screaming Frog's link-distance figure, shown on the page
// rows themselves) -- the two are kept visually and semantically separate
// throughout. Nothing here claims to know real internal-linking
// relationships; URL nesting is just URL nesting.
// ---------------------------------------------------------------------

const WA_FOLDER_ICON = '<span class="wa-icon wa-icon-folder"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg></span>';
const WA_PAGE_ICON = '<span class="wa-icon wa-icon-page"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M14 3v5h5"/></svg></span>';

async function waLoad() {
  document.getElementById('waBody').hidden = true;
  document.getElementById('waEmptyNoCrawl').hidden = true;
  state.waViewMode = state.waViewMode || 'indexable';
  state.waData = await authFetch(`/api/airport-search/architecture?mode=${encodeURIComponent(state.waViewMode)}`).then((r) => r.json());
  state.waExpandedPaths = state.waExpandedPaths || new Set();
  state.waView = state.waView || 'tree';
  state.waCurrentDir = state.waCurrentDir || '/';
  waRender();
}

function waFindNode(node, path) {
  if (node.path === path) return node;
  for (const c of node.children) {
    const found = waFindNode(c, path);
    if (found) return found;
  }
  return null;
}

function waCollectPages(node) {
  let pages = [...node.directPages];
  for (const c of node.children) pages = pages.concat(waCollectPages(c));
  return pages;
}

function waMatchesFilter(node) {
  const f = (state.waDirFilterText || '').trim().toLowerCase();
  if (!f) return true;
  return node.path.toLowerCase().includes(f) || node.name.toLowerCase().includes(f);
}

function waNodeOrDescendantMatches(node) {
  if (waMatchesFilter(node)) return true;
  return node.children.some(waNodeOrDescendantMatches);
}

function waRender() {
  const noCrawl = document.getElementById('waEmptyNoCrawl');
  const body = document.getElementById('waBody');
  if (!state.waData || !state.waData.hasPublishedCrawl) {
    noCrawl.hidden = false;
    body.hidden = true;
    return;
  }
  noCrawl.hidden = true;
  body.hidden = false;

  const { stats } = state.waData;
  document.getElementById('waTotalUrls').textContent = stats.totalCrawledUrls.toLocaleString();
  document.getElementById('waUniqueGroups').textContent = stats.uniqueCanonicalGroups.toLocaleString();
  document.getElementById('waDirCount').textContent = stats.directoryCount.toLocaleString();
  document.getElementById('waMaxDepth').textContent = stats.maxFolderDepth;
  document.getElementById('waUniqueGroupsLabel').textContent = state.waData.uniqueGroupsLabel || 'Unique Website Pages';
  document.querySelectorAll('#waViewMode button[data-viewmode]').forEach((b) => b.classList.toggle('on', b.dataset.viewmode === state.waViewMode));
  document.getElementById('waNotIndexableVerifiedNotice').hidden = !(state.waViewMode === 'indexable' && state.waData.indexabilityVerified === false);

  document.querySelectorAll('.seg button[data-waview]').forEach((b) => b.classList.toggle('on', b.dataset.waview === state.waView));
  document.getElementById('waTreeView').hidden = state.waView !== 'tree';
  document.getElementById('waDirSizeView').hidden = state.waView !== 'dirsize';
  document.getElementById('waTableView').hidden = state.waView !== 'table';

  if (state.waView === 'tree') waRenderTree();
  else if (state.waView === 'dirsize') waRenderDirSize();
  else waRenderTable();

  waRenderDirDetail();
}

function waRenderTree() {
  const container = document.getElementById('waTree');
  const html = waRenderTreeNode(state.waData.tree, true);
  container.innerHTML = html || '<div class="empty">No directories match this filter.</div>';
}

function waRenderTreeNode(node, isRoot) {
  if (!isRoot && !waNodeOrDescendantMatches(node)) return '';
  const isDirectory = node.children.length > 0;

  // A leaf path segment (no deeper URLs under it) is just a page -- or a
  // couple of duplicate URLs sharing one canonical group -- never a real
  // folder, so it's rendered as a page row directly, with no trailing "/"
  // or expand caret implying there's a folder here to open.
  if (!isRoot && !isDirectory) {
    return node.directPages.map((p) => `
      <div class="wa-tree-row">
        <span class="wa-caret"></span>
        ${WA_PAGE_ICON}
        <a class="wa-page-name" href="${escapeHtml(p.url)}" target="_blank" rel="noopener">${escapeHtml(p.url.replace(/^https?:\/\//, ''))}</a>
        <span class="wa-counts">${p.statusCode ? `<span>${p.statusCode}</span>` : ''}${p.indexability ? `<span>${escapeHtml(p.indexability)}</span>` : ''}</span>
      </div>`).join('');
  }

  const filtering = !!(state.waDirFilterText || '').trim();
  const expanded = isRoot || filtering || state.waExpandedPaths.has(node.path);
  const caret = expanded ? '▾' : '▸';
  const rowHtml = isRoot ? '' : `
    <div class="wa-tree-row" data-dirpath="${escapeHtml(node.path)}">
      <span class="wa-caret">${caret}</span>
      ${WA_FOLDER_ICON}
      <span class="wa-name">${escapeHtml(node.name)}/</span>
      <span class="wa-counts"><span>${node.urlCount} URL${node.urlCount === 1 ? '' : 's'}</span><span>${node.pageGroupCount} page${node.pageGroupCount === 1 ? '' : 's'}</span></span>
    </div>`;
  let childrenHtml = '';
  if (expanded) {
    // Only real subdirectories render as directory rows here; a leaf child
    // (no deeper URLs under it) isn't a folder -- its page(s) are folded
    // into this level's own pages group instead, alongside node.directPages,
    // so leaf URLs never get treated as directories.
    const subdirs = node.children.filter((c) => c.children.length > 0 && (isRoot || waNodeOrDescendantMatches(c)));
    const leafChildren = node.children.filter((c) => c.children.length === 0 && (isRoot || waNodeOrDescendantMatches(c)));
    const allPagesHere = node.directPages.concat(leafChildren.flatMap((c) => c.directPages));
    const dirsHtml = subdirs.map((c) => waRenderTreeNode(c, false)).join('');
    const pagesGroupHtml = waRenderPagesGroup(node.path, allPagesHere);
    childrenHtml = `<div class="wa-tree-children">${dirsHtml}${pagesGroupHtml}</div>`;
  }
  return rowHtml + childrenHtml;
}

// Pages directly inside a directory (this level's own URLs, plus any leaf
// "directories" that are really just single pages) are grouped into one
// collapsible section after that directory's subfolders, so a directory
// with hundreds of direct pages doesn't make the tree unreadable.
function waRenderPagesGroup(parentPath, pages) {
  if (!pages.length) return '';
  const key = `pagesgroup:${parentPath}`;
  const filtering = !!(state.waDirFilterText || '').trim();
  const expanded = filtering || state.waExpandedPaths.has(key);
  const caret = expanded ? '▾' : '▸';
  const rowHtml = `
    <div class="wa-tree-row wa-pagesgroup" data-pagesgroup="${escapeHtml(key)}">
      <span class="wa-caret">${caret}</span>
      ${WA_PAGE_ICON}
      <span class="wa-name">Pages (${pages.length})</span>
    </div>`;
  if (!expanded) return rowHtml;
  const pagesHtml = pages.map((p) => `
    <div class="wa-tree-row">
      <span class="wa-caret"></span>
      ${WA_PAGE_ICON}
      <a class="wa-page-name" href="${escapeHtml(p.url)}" target="_blank" rel="noopener">${escapeHtml(p.url.replace(/^https?:\/\//, ''))}</a>
      <span class="wa-counts">${p.statusCode ? `<span>${p.statusCode}</span>` : ''}${p.indexability ? `<span>${escapeHtml(p.indexability)}</span>` : ''}</span>
    </div>`).join('');
  return rowHtml + `<div class="wa-tree-children">${pagesHtml}</div>`;
}

function waRenderDirSize() {
  const container = document.getElementById('waDirSize');
  const current = waFindNode(state.waData.tree, state.waCurrentDir) || state.waData.tree;
  const dirs = current.children.filter((c) => c.isDirectory && waMatchesFilter(c));
  const maxCount = Math.max(1, ...dirs.map((d) => d.urlCount));
  const upLink = current.path !== '/' ? ` &middot; <a href="#" id="waDirSizeUp">&uarr; up to parent</a>` : '';
  const header = `<div style="margin-bottom:10px;font-size:12.5px;color:var(--muted);">Showing subdirectories of <strong>${escapeHtml(current.path)}</strong>${upLink}</div>`;
  const rows = dirs.map((d) => `
    <div class="wa-dirsize-row" data-dirpath="${escapeHtml(d.path)}" style="cursor:pointer;">
      <span>${escapeHtml(d.name)}/</span>
      <span>${d.urlCount}</span>
      <div class="wa-dirsize-bar"><i style="width:${Math.round((d.urlCount / maxCount) * 100)}%"></i></div>
      <span style="color:var(--muted)">${d.pageGroupCount} pages</span>
    </div>`).join('');
  const pagesNote = current.directPages.length
    ? `<p style="color:var(--muted);font-size:12px;margin:10px 2px 0;">+ ${current.directPages.length} page(s) directly in this directory (see detail panel below)</p>`
    : '';
  container.innerHTML = header + (rows || '<div class="empty">No subdirectories here.</div>') + pagesNote;
}

function waRenderTable() {
  const tbody = document.getElementById('waTableBody');
  const filtered = state.waData.directories.filter(waMatchesFilter);
  tbody.innerHTML = filtered.map((d) => `
    <tr data-dirpath="${escapeHtml(d.path)}" style="cursor:pointer;">
      <td>${escapeHtml(d.path)}</td>
      <td>${d.depth}</td>
      <td>${d.urlCount}</td>
      <td>${d.pageGroupCount}</td>
      <td><a href="#">View</a></td>
    </tr>`).join('') || '<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:16px;">No directories match this filter.</td></tr>';
}

function waRenderDirDetail() {
  const panel = document.getElementById('waDirDetail');
  if (!state.waCurrentDir || state.waCurrentDir === '/') {
    panel.hidden = true;
    return;
  }
  const node = waFindNode(state.waData.tree, state.waCurrentDir);
  if (!node) {
    panel.hidden = true;
    return;
  }
  const pages = waCollectPages(node);
  panel.hidden = false;
  document.getElementById('waDirDetailTitle').textContent = node.path;
  document.getElementById('waDirDetailSub').textContent =
    `${pages.length} URL(s) in this directory and its subdirectories${pages.length > 200 ? ' (showing first 200 -- export CSV for all)' : ''}`;
  document.getElementById('waDirExportBtn').onclick = () => {
    downloadWithAuth(`/api/airport-search/architecture/export?dir=${encodeURIComponent(node.path)}`, 'website-architecture.csv');
  };
  const unavailable = '<span class="unavailable">Not available</span>';
  document.getElementById('waDirDetailRows').innerHTML = pages.slice(0, 200).map((p) => `
    <tr>
      <td><a href="${escapeHtml(p.url)}" target="_blank" rel="noopener">${escapeHtml(p.url)}</a></td>
      <td>${p.title ? escapeHtml(p.title) : unavailable}</td>
      <td>${p.statusCode != null ? p.statusCode : unavailable}</td>
      <td>${p.indexability ? escapeHtml(p.indexability) : unavailable}</td>
    </tr>`).join('');
}

// ---------------------------------------------------------------------
// Content Inventory -- a searchable/sortable/paginated table over the same
// URL universe as Website Architecture. A column with no data for a row
// (no page_metadata ingested, or that Screaming Frog export didn't include
// it) renders as "Not available", never blank or guessed.
// ---------------------------------------------------------------------

const CI_COLUMN_LABELS = {
  url: 'Page', h1: 'H1', metaDescription: 'Meta description', directory: 'Directory',
  statusCode: 'Status code', indexability: 'Indexability', indexabilityStatus: 'Indexability status',
  canonicalUrl: 'Canonical URL', wordCount: 'Word count', crawlDepth: 'Crawl depth',
  internalInlinks: 'Internal inlinks', contentType: 'Content type', crawlDate: 'Crawl date'
};
const CI_DEFAULT_VISIBLE = ['url', 'statusCode', 'indexability', 'crawlDepth'];

function ciQueryString(extra) {
  const p = new URLSearchParams();
  if (state.ciQuery) p.set('q', state.ciQuery);
  if (state.ciDirectory) p.set('directory', state.ciDirectory);
  if (state.ciStatusCode) p.set('statusCode', state.ciStatusCode);
  if (state.ciIndexability) p.set('indexability', state.ciIndexability);
  if (state.ciContentType) p.set('contentType', state.ciContentType);
  p.set('mode', state.ciViewMode || 'indexable');
  p.set('sortBy', state.ciSortBy);
  p.set('sortDir', state.ciSortDir);
  Object.entries(extra || {}).forEach(([k, v]) => p.set(k, v));
  return p.toString();
}

async function ciLoad() {
  if (!state.ciVisibleColumns) state.ciVisibleColumns = new Set(CI_DEFAULT_VISIBLE);
  state.ciViewMode = state.ciViewMode || 'indexable';
  state.ciSortBy = state.ciSortBy || 'url';
  state.ciSortDir = state.ciSortDir || 'asc';
  state.ciPage = 1;
  await ciFetch();
}

async function ciFetch() {
  const qs = ciQueryString({ page: state.ciPage, pageSize: 50 });
  const data = await authFetch(`/api/airport-search/inventory?${qs}`).then((r) => r.json());
  state.ciData = data;
  ciRender();
}

function ciRender() {
  const noCrawl = document.getElementById('ciEmptyNoCrawl');
  const body = document.getElementById('ciBody');
  const data = state.ciData;
  if (!data || !data.hasPublishedCrawl) {
    noCrawl.hidden = false;
    body.hidden = true;
    return;
  }
  noCrawl.hidden = true;
  body.hidden = false;

  document.querySelectorAll('#ciViewMode button[data-viewmode]').forEach((b) => b.classList.toggle('on', b.dataset.viewmode === state.ciViewMode));
  document.getElementById('ciNotIndexableVerifiedNotice').hidden = !(state.ciViewMode === 'indexable' && data.indexabilityVerified === false);
  ciPopulateFacets(data.facets);
  document.getElementById('ciCount').textContent = `${data.totalCount.toLocaleString()} matching URL${data.totalCount === 1 ? '' : 's'}`;
  ciRenderColumnsMenu();
  ciRenderTable(data);
  ciRenderPager(data);
}

function ciPopulateFacets(facets) {
  if (!facets) return;
  const statusSelect = document.getElementById('ciStatusCode');
  if (statusSelect.dataset.populated !== 'true') {
    statusSelect.insertAdjacentHTML('beforeend', facets.statusCodes.map((c) => `<option value="${c}">${c}</option>`).join(''));
    statusSelect.dataset.populated = 'true';
  }
  const indexSelect = document.getElementById('ciIndexability');
  if (indexSelect.dataset.populated !== 'true') {
    indexSelect.insertAdjacentHTML('beforeend', facets.indexabilityValues.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join(''));
    indexSelect.dataset.populated = 'true';
  }
  const contentTypeSelect = document.getElementById('ciContentType');
  if (contentTypeSelect.dataset.populated !== 'true') {
    contentTypeSelect.insertAdjacentHTML('beforeend', facets.contentTypes.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join(''));
    contentTypeSelect.dataset.populated = 'true';
  }
}

function ciRenderColumnsMenu() {
  const menu = document.getElementById('ciColumnsMenu');
  if (menu.dataset.built === 'true') return;
  menu.innerHTML = Object.keys(CI_COLUMN_LABELS).map((col) => `
    <label><input type="checkbox" data-col="${col}" ${state.ciVisibleColumns.has(col) ? 'checked' : ''} ${col === 'url' ? 'disabled' : ''}/> ${CI_COLUMN_LABELS[col]}</label>
  `).join('');
  menu.dataset.built = 'true';
}

function ciFormatCell(col, value, row) {
  const unavailable = '<span class="unavailable">Not available</span>';
  if (col === 'url') {
    const titleHtml = row.title ? `<div class="ci-title">${escapeHtml(row.title)}</div>` : '';
    return `<div class="ci-page-cell">${titleHtml}<a class="ci-url" href="${escapeHtml(value)}" target="_blank" rel="noopener">${escapeHtml(value)}</a></div>`;
  }
  if (value === null || value === undefined || value === '') return unavailable;
  if (col === 'crawlDate') return escapeHtml(formatCrawlDate(value));
  if (col === 'canonicalUrl') return `<a href="${escapeHtml(value)}" target="_blank" rel="noopener">${escapeHtml(value)}</a>`;
  return escapeHtml(String(value));
}

function ciRenderTable(data) {
  const cols = Object.keys(CI_COLUMN_LABELS).filter((c) => state.ciVisibleColumns.has(c));
  const head = document.getElementById('ciTableHead');
  head.innerHTML = cols.map((c) => {
    const sorted = state.ciSortBy === c;
    const arrow = sorted ? (state.ciSortDir === 'asc' ? ' ▲' : ' ▼') : '';
    return `<th data-sortcol="${c}" style="cursor:pointer;">${CI_COLUMN_LABELS[c]}${arrow}</th>`;
  }).join('');
  const tbody = document.getElementById('ciTableBody');
  tbody.innerHTML = (data.results || []).map((row) => `
    <tr>${cols.map((c) => `<td>${ciFormatCell(c, row[c], row)}</td>`).join('')}</tr>
  `).join('') || `<tr><td colspan="${cols.length}" style="text-align:center;color:var(--muted);padding:20px;">No URLs match these filters.</td></tr>`;
}

// Mirrors renderPager()'s layout/behavior for the Mentions table, applied
// to Content Inventory's own paginated result set.
function ciRenderPager(data) {
  const totalPages = Math.max(1, Math.ceil(data.totalCount / data.pageSize));
  const cur = data.page;
  document.getElementById('ciPagerSummary').textContent = data.totalCount > 0
    ? `Showing ${(cur - 1) * data.pageSize + 1}-${Math.min(cur * data.pageSize, data.totalCount)} of ${data.totalCount}`
    : '';
  const pageNumbers = [];
  const start = Math.max(1, cur - 2);
  const end = Math.min(totalPages, start + 4);
  for (let i = start; i <= end; i++) pageNumbers.push(i);
  document.getElementById('ciPager').innerHTML =
    `<button type="button" data-page="${cur - 1}" ${cur <= 1 ? 'disabled' : ''} aria-label="Previous page">‹</button>` +
    pageNumbers.map((n) => `<button type="button" class="${n === cur ? 'on' : ''}" data-page="${n}">${n}</button>`).join('') +
    `<button type="button" data-page="${cur + 1}" ${cur >= totalPages ? 'disabled' : ''} aria-label="Next page">›</button>`;
}

function ciExportCsv() {
  downloadWithAuth(`/api/airport-search/inventory/export?${ciQueryString()}`, 'melbourne-airport-content-inventory.csv');
}

function wiAdminToken() {
  return sessionStorage.getItem('adminToken') || '';
}

async function wiCheckSignedIn() {
  const token = wiAdminToken();
  const signedOut = document.getElementById('wiSignedOut');
  const signedIn = document.getElementById('wiSignedIn');
  if (!token) {
    signedOut.hidden = false;
    signedIn.hidden = true;
    return;
  }
  const res = await fetch('/auth/login', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  const data = res.ok ? await res.json() : null;
  if (!data || data.role !== 'admin') {
    sessionStorage.removeItem('adminToken');
    signedOut.hidden = false;
    signedIn.hidden = true;
    return;
  }
  signedOut.hidden = true;
  signedIn.hidden = false;
  wiLoadCrawlHistory();
  gscLoadDatasetHistory();
}

async function wiSignIn() {
  const input = document.getElementById('wiTokenInput');
  const errorEl = document.getElementById('wiSignInError');
  errorEl.hidden = true;
  const token = input.value.trim();
  if (!token) return;
  const res = await fetch('/auth/login', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  const data = res.ok ? await res.json() : null;
  // Admin upload/stage/publish actions need the admin tier specifically --
  // a valid client token authenticates but must not unlock this section.
  if (!data || data.role !== 'admin') {
    errorEl.textContent = 'That token was rejected, or is a client (not admin) token. Please check it and try again.';
    errorEl.hidden = false;
    return;
  }
  sessionStorage.setItem('adminToken', token);
  input.value = '';
  wiCheckSignedIn();
}

function wiSignOut() {
  sessionStorage.removeItem('adminToken');
  wiCheckSignedIn();
}

function crawlStatusLabel(status) {
  return { staged: 'Awaiting publish', published: 'Published (live)', superseded: 'Superseded', failed: 'Failed' }[status] || status;
}

async function wiLoadCrawlHistory() {
  const token = wiAdminToken();
  if (!token) return;
  const res = await fetch('/admin/airport-search/crawls', { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 403) { sessionStorage.removeItem('adminToken'); wiCheckSignedIn(); return; }
  const data = await res.json();
  const tbody = document.getElementById('wiCrawlHistory');
  tbody.innerHTML = (data.crawls || []).map((c) => `<tr>
    <td>${formatCrawlDate(c.crawl_date)}</td>
    <td><span class="status-pill ${c.status}">${crawlStatusLabel(c.status)}</span></td>
    <td>${c.pages_count}</td>
    <td>${c.skipped_count}</td>
    <td>${c.unresolved_count}</td>
    <td>${c.metadata_count > 0 ? `${c.metadata_count.toLocaleString()} row${c.metadata_count === 1 ? '' : 's'}` : '<span class="unavailable">None included</span>'}</td>
    <td>${new Date(c.created_at).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', dateStyle: 'medium', timeStyle: 'short' })}</td>
  </tr>`).join('') || '<tr><td colspan="7" style="color:var(--muted);text-align:center;padding:16px;">No crawls uploaded yet.</td></tr>';

  const staged = (data.crawls || []).find((c) => c.status === 'staged');
  if (staged) wiShowValidationSummary(staged); else document.getElementById('wiValidationSummary').hidden = true;
}

function wiShowValidationSummary(crawl) {
  const summary = document.getElementById('wiValidationSummary');
  summary.hidden = false;
  summary.dataset.crawlId = crawl.id;
  document.getElementById('vPagesAccepted').textContent = crawl.pages_count;
  document.getElementById('vRowsSkipped').textContent = crawl.skipped_count;
  document.getElementById('vUnresolved').textContent = crawl.unresolved_count;
  document.getElementById('vCrawlDate').textContent = formatCrawlDate(crawl.crawl_date);
  const reasonsEl = document.getElementById('wiSkipReasons');
  const reasons = crawl.skip_reasons;
  if (Array.isArray(reasons) && reasons.length > 0) {
    reasonsEl.hidden = false;
    reasonsEl.innerHTML = reasons.map((r) => `<div>Row ${r.row}${r.url ? ` (${escapeHtml(r.url)})` : ''}: ${escapeHtml(r.reason)}</div>`).join('');
  } else {
    reasonsEl.hidden = true;
  }

  const noneEl = document.getElementById('wiMetadataNone');
  const rowsEl = document.getElementById('wiMetadataRows');
  const warningsEl = document.getElementById('wiMetadataWarnings');
  if (crawl.metadata_count > 0) {
    noneEl.hidden = true;
    rowsEl.hidden = false;
    document.getElementById('vMetadataCount').textContent = crawl.metadata_count.toLocaleString();
    document.getElementById('vMetadataUnmatched').textContent = crawl.metadata_unmatched_count.toLocaleString();
    document.getElementById('vContentWithoutMetadata').textContent = crawl.content_without_metadata_count.toLocaleString();
    document.getElementById('vMetadataCrawlDate').textContent = crawl.metadata_crawl_date ? formatCrawlDate(crawl.metadata_crawl_date) : 'Not available';
  } else {
    noneEl.hidden = false;
    rowsEl.hidden = true;
  }
  const warnings = crawl.metadata_warnings;
  if (Array.isArray(warnings) && warnings.length > 0) {
    warningsEl.hidden = false;
    warningsEl.innerHTML = warnings.map((w) => `<div>${escapeHtml(w)}</div>`).join('');
  } else {
    warningsEl.hidden = true;
  }
}

async function wiUploadFile(file, confirmReplace) {
  const token = wiAdminToken();
  const statusEl = document.getElementById('wiUploadStatus');
  if (!file.name.toLowerCase().endsWith('.zip')) {
    statusEl.textContent = 'Please choose a .zip file.';
    return;
  }
  statusEl.textContent = `Uploading and validating ${file.name}…`;
  document.getElementById('wiValidationSummary').hidden = true;
  const buf = await file.arrayBuffer();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/zip', 'X-Filename': file.name };
  if (confirmReplace) headers['X-Confirm-Replace-Staged'] = 'true';
  const res = await fetch('/admin/airport-search/crawls', { method: 'POST', headers, body: buf });
  if (res.status === 403) { sessionStorage.removeItem('adminToken'); wiCheckSignedIn(); return; }
  const data = await res.json();
  // Staging always replaces whatever crawl is currently staged -- so if
  // one already exists, the admin must explicitly confirm the replacement
  // before it's discarded, rather than it silently disappearing.
  if (res.status === 409 && data.error === 'existing_staged_crawl') {
    const existing = data.existingStagedCrawl;
    const proceed = confirm(
      `A crawl is already staged and awaiting review (${formatCrawlDate(existing.crawlDate)}, ${existing.pagesCount} page(s)` +
      `${existing.filename ? `, "${existing.filename}"` : ''}).\n\n` +
      'Uploading this file will permanently replace it. Continue?'
    );
    if (proceed) await wiUploadFile(file, true);
    else statusEl.textContent = 'Upload cancelled -- the existing staged crawl was kept.';
    return;
  }
  if (!data.ok) {
    statusEl.textContent = `Upload rejected: ${data.error}`;
    return;
  }
  statusEl.textContent = `Staged crawl #${data.crawlId} -- review the summary below, then publish when ready.`;
  wiLoadCrawlHistory();
}

async function wiPublish() {
  const summary = document.getElementById('wiValidationSummary');
  const crawlId = summary.dataset.crawlId;
  if (!crawlId) return;
  const token = wiAdminToken();
  const btn = document.getElementById('wiPublishBtn');
  btn.disabled = true;
  btn.textContent = 'Publishing…';
  try {
    const res = await fetch(`/admin/airport-search/crawls/${crawlId}/publish`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 403) { sessionStorage.removeItem('adminToken'); wiCheckSignedIn(); return; }
    const data = await res.json();
    if (!data.ok) { alert(`Publish failed: ${data.error}`); return; }
    document.getElementById('wiUploadStatus').textContent = `Crawl #${crawlId} is now published and live in search.`;
    wiLoadCrawlHistory();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Publish this crawl';
  }
}

function wireWebsiteIntelligenceEvents() {
  document.querySelectorAll('.ptab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tab = btn.dataset.tab;
      state.wiAdminMode = false;
      render();
      if (state.tab === 'website-intelligence') wiLoadCurrentPane();
      else if (state.tab === 'search-intelligence') siLoadCurrentPane();
      else if (state.tab === 'strategic-intelligence') stLoadCurrentPane();
    });
  });

  document.getElementById('wiAdminLink').addEventListener('click', (e) => {
    e.preventDefault();
    state.wiAdminMode = true;
    render();
    wiCheckSignedIn();
  });

  document.getElementById('siAdminLink').addEventListener('click', (e) => {
    e.preventDefault();
    state.tab = 'website-intelligence';
    state.wiAdminMode = true;
    render();
    wiCheckSignedIn();
  });

  document.querySelectorAll('.wi-subtab[data-wipane]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.wiPane = btn.dataset.wipane;
      state.wiAdminMode = false;
      render();
      wiLoadCurrentPane();
    });
  });

  document.querySelectorAll('.wi-subtab[data-sipane]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.siPane = btn.dataset.sipane;
      render();
      siLoadCurrentPane();
    });
  });

  document.querySelectorAll('.seg button[data-waview]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.waView = btn.dataset.waview;
      waRender();
    });
  });

  document.getElementById('waDirFilter').addEventListener('input', (e) => {
    state.waDirFilterText = e.target.value;
    waRender();
  });

  document.getElementById('waExportRootBtn').addEventListener('click', () => {
    downloadWithAuth('/api/airport-search/architecture/export?dir=' + encodeURIComponent('/'), 'website-architecture.csv');
  });

  document.querySelectorAll('#waViewMode button[data-viewmode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.waViewMode === btn.dataset.viewmode) return;
      state.waViewMode = btn.dataset.viewmode;
      state.waExpandedPaths = new Set();
      state.waCurrentDir = '/';
      waLoad();
    });
  });

  document.getElementById('waTree').addEventListener('click', (e) => {
    const pagesRow = e.target.closest('.wa-tree-row[data-pagesgroup]');
    if (pagesRow) {
      const key = pagesRow.dataset.pagesgroup;
      if (state.waExpandedPaths.has(key)) state.waExpandedPaths.delete(key); else state.waExpandedPaths.add(key);
      waRender();
      return;
    }
    const row = e.target.closest('.wa-tree-row[data-dirpath]');
    if (!row) return;
    const path = row.dataset.dirpath;
    if (state.waExpandedPaths.has(path)) state.waExpandedPaths.delete(path); else state.waExpandedPaths.add(path);
    state.waCurrentDir = path;
    waRender();
  });

  document.getElementById('waDirSize').addEventListener('click', (e) => {
    if (e.target.closest('#waDirSizeUp')) {
      e.preventDefault();
      const current = waFindNode(state.waData.tree, state.waCurrentDir);
      state.waCurrentDir = current.path.split('/').slice(0, -1).join('/') || '/';
      waRender();
      return;
    }
    const row = e.target.closest('.wa-dirsize-row[data-dirpath]');
    if (!row) return;
    state.waCurrentDir = row.dataset.dirpath;
    waRender();
  });

  document.getElementById('waTableBody').addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-dirpath]');
    if (!row) return;
    state.waCurrentDir = row.dataset.dirpath;
    waRenderDirDetail();
  });

  document.getElementById('wiQuery').addEventListener('input', wiQueueSearch);
  document.getElementById('wiQuery').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { clearTimeout(wiSearchDebounce); wiResetPaging(); wiRunSearch(); }
  });
  document.getElementById('wiLoadMoreBtn').addEventListener('click', wiLoadMore);
  document.getElementById('wiExportBtn').addEventListener('click', wiExportCsv);

  document.getElementById('wiSignInBtn').addEventListener('click', wiSignIn);
  document.getElementById('wiTokenInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') wiSignIn(); });
  document.getElementById('wiSignOutBtn').addEventListener('click', wiSignOut);

  const dropzone = document.getElementById('wiDropzone');
  const fileInput = document.getElementById('wiFileInput');
  dropzone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => { if (fileInput.files[0]) wiUploadFile(fileInput.files[0]); });
  dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('drag'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag');
    const file = e.dataTransfer.files[0];
    if (file) wiUploadFile(file);
  });

  document.getElementById('wiPublishBtn').addEventListener('click', wiPublish);

  document.getElementById('ciQuery').addEventListener('input', debounce(() => {
    state.ciQuery = document.getElementById('ciQuery').value;
    state.ciPage = 1;
    ciFetch();
  }, 300));
  document.getElementById('ciDirectory').addEventListener('input', debounce(() => {
    state.ciDirectory = document.getElementById('ciDirectory').value;
    state.ciPage = 1;
    ciFetch();
  }, 300));
  document.getElementById('ciStatusCode').addEventListener('change', (e) => {
    state.ciStatusCode = e.target.value;
    state.ciPage = 1;
    ciFetch();
  });
  document.getElementById('ciIndexability').addEventListener('change', (e) => {
    state.ciIndexability = e.target.value;
    state.ciPage = 1;
    ciFetch();
  });
  document.getElementById('ciContentType').addEventListener('change', (e) => {
    state.ciContentType = e.target.value;
    state.ciPage = 1;
    ciFetch();
  });
  document.getElementById('ciClearBtn').addEventListener('click', () => {
    state.ciQuery = ''; state.ciDirectory = ''; state.ciStatusCode = ''; state.ciIndexability = ''; state.ciContentType = '';
    document.getElementById('ciQuery').value = '';
    document.getElementById('ciDirectory').value = '';
    document.getElementById('ciStatusCode').value = '';
    document.getElementById('ciIndexability').value = '';
    document.getElementById('ciContentType').value = '';
    state.ciPage = 1;
    ciFetch();
  });

  document.querySelectorAll('#ciViewMode button[data-viewmode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.ciViewMode === btn.dataset.viewmode) return;
      state.ciViewMode = btn.dataset.viewmode;
      // A mode switch changes which facet values even exist (e.g. no
      // "application/javascript" content type in Indexable Pages), so a
      // filter selected under the old mode must be cleared rather than
      // silently carried over and zeroing out results in the new one.
      state.ciStatusCode = ''; state.ciIndexability = ''; state.ciContentType = '';
      ['ciStatusCode', 'ciIndexability', 'ciContentType'].forEach((id) => {
        const select = document.getElementById(id);
        select.innerHTML = '<option value="">All</option>';
        select.dataset.populated = 'false';
      });
      ciLoad();
    });
  });

  document.getElementById('ciTableHead').addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sortcol]');
    if (!th) return;
    const col = th.dataset.sortcol;
    if (state.ciSortBy === col) state.ciSortDir = state.ciSortDir === 'asc' ? 'desc' : 'asc';
    else { state.ciSortBy = col; state.ciSortDir = 'asc'; }
    ciFetch();
  });

  document.getElementById('ciPager').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-page]');
    if (!btn || btn.disabled) return;
    state.ciPage = Number(btn.dataset.page);
    ciFetch();
  });

  document.getElementById('ciColumnsBtn').addEventListener('click', () => {
    document.getElementById('ciColumnsMenu').hidden = !document.getElementById('ciColumnsMenu').hidden;
  });
  document.getElementById('ciColumnsMenu').addEventListener('change', (e) => {
    const checkbox = e.target.closest('input[data-col]');
    if (!checkbox) return;
    if (checkbox.checked) state.ciVisibleColumns.add(checkbox.dataset.col);
    else state.ciVisibleColumns.delete(checkbox.dataset.col);
    ciRenderTable(state.ciData);
  });
  document.addEventListener('click', (e) => {
    const picker = document.querySelector('.col-picker');
    if (picker && !picker.contains(e.target)) document.getElementById('ciColumnsMenu').hidden = true;
  });

  document.getElementById('ciExportBtn').addEventListener('click', ciExportCsv);
}

function wiLoadCurrentPane() {
  if (state.wiPane === 'architecture') waLoad();
  else if (state.wiPane === 'inventory') ciLoad();
  else { wiResetPaging(); wiRunSearch(); }
}

// ---------------------------------------------------------------------
// GSC admin upload -- lives inside the existing Website Intelligence admin
// view (same sign-in, same wiAdminToken()), since one workbook upload
// stages several datasets (one per report sheet) rather than one crawl.
// ---------------------------------------------------------------------

function gscDatasetTypeLabel(type) {
  return { daily_site: 'Daily site performance', pages: 'Landing pages', queries: 'Queries', query_page: 'Query × landing page' }[type] || type;
}

async function gscUploadFile(file, confirmReplace) {
  const token = wiAdminToken();
  const statusEl = document.getElementById('gscUploadStatus');
  if (!file.name.toLowerCase().endsWith('.xlsx')) {
    statusEl.textContent = 'Please choose an .xlsx file.';
    return;
  }
  statusEl.textContent = `Uploading and validating ${file.name}…`;
  document.getElementById('gscValidationSummary').hidden = true;
  const buf = await file.arrayBuffer();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'X-Filename': file.name };
  if (confirmReplace) headers['X-Confirm-Replace-Staged'] = 'true';
  const res = await fetch('/admin/gsc/upload', { method: 'POST', headers, body: buf });
  if (res.status === 403) { sessionStorage.removeItem('adminToken'); wiCheckSignedIn(); return; }
  const data = await res.json();
  if (res.status === 409 && data.error === 'existing_staged_dataset') {
    const existing = data.existingStagedDataset;
    const proceed = confirm(
      `A dataset is already staged for ${gscDatasetTypeLabel(existing.datasetType)} covering ${formatCrawlDate(existing.periodStart)} to ${formatCrawlDate(existing.periodEnd)} (${existing.rowCount} rows).\n\n` +
      'Uploading this file will permanently replace it. Continue?'
    );
    if (proceed) await gscUploadFile(file, true);
    else statusEl.textContent = 'Upload cancelled -- the existing staged dataset was kept.';
    return;
  }
  if (!data.ok) {
    statusEl.textContent = `Upload rejected: ${data.error}`;
    return;
  }
  statusEl.textContent = `Staged ${data.datasets.length} dataset(s) from ${file.name} -- review each one below, then publish.`;
  gscRenderStagedDatasets(data.datasets);
  gscLoadDatasetHistory();
}

function gscRenderStagedDatasets(datasets) {
  const el = document.getElementById('gscValidationSummary');
  el.hidden = false;
  document.getElementById('gscDatasetCards').innerHTML = datasets.map((d) => {
    const s = d.summary;
    const rejected = (s.rejectedBlankQuery || 0) + (s.rejectedInvalidUrl || 0) + (s.rejectedMissingMetric || 0) + (s.rejectedInvalidNumeric || 0) + (s.rejectedInvalidDate || 0);
    return `
    <div class="card" style="padding:14px 16px;margin-bottom:12px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <div>
          <strong>${escapeHtml(gscDatasetTypeLabel(d.type))}</strong>
          <span style="color:var(--muted);font-size:12.5px;margin-left:8px;">${formatCrawlDate(d.periodStart)} – ${formatCrawlDate(d.periodEnd)}</span>
          <span class="status-pill ${d.confidence === 'explicit' ? 'published' : 'staged'}" style="margin-left:8px;">${d.confidence}</span>
        </div>
        <button class="btn primary" data-publish-dataset="${d.datasetId}" type="button">Publish</button>
      </div>
      <div style="font-size:12.5px;color:var(--muted);margin-top:8px;">
        ${s.totalRows} rows — ${s.accepted} accepted, ${rejected} rejected, ${s.duplicateExactRows || 0} exact duplicates dropped, ${s.duplicateKeyDifferentMetrics || 0} same-key rows with differing metrics kept, ${s.ctrMismatch || 0} CTR rounding mismatches.
      </div>
      ${s.discrepancyNote ? `<div style="font-size:12px;color:var(--amber);margin-top:6px;">${escapeHtml(s.discrepancyNote)}</div>` : ''}
    </div>`;
  }).join('');
}

async function gscLoadDatasetHistory() {
  const token = wiAdminToken();
  if (!token) return;
  const res = await fetch('/admin/gsc/datasets', { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 403) { sessionStorage.removeItem('adminToken'); wiCheckSignedIn(); return; }
  const data = await res.json();
  const tbody = document.getElementById('gscDatasetHistory');
  tbody.innerHTML = (data.datasets || []).map((d) => `<tr>
    <td>${escapeHtml(gscDatasetTypeLabel(d.dataset_type))}</td>
    <td>${formatCrawlDate(d.period_start)} – ${formatCrawlDate(d.period_end)}</td>
    <td>${escapeHtml(d.period_confidence)}</td>
    <td><span class="status-pill ${d.status}">${crawlStatusLabel(d.status)}</span></td>
    <td>${d.row_count}</td>
    <td>${new Date(d.uploaded_at).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', dateStyle: 'medium', timeStyle: 'short' })}</td>
    <td>${d.status === 'staged' ? `<button class="btn" data-publish-dataset="${d.id}" type="button">Publish</button>` : ''}</td>
  </tr>`).join('') || '<tr><td colspan="7" style="color:var(--muted);text-align:center;padding:16px;">No GSC data uploaded yet.</td></tr>';
}

async function gscPublishDataset(id) {
  const token = wiAdminToken();
  const res = await fetch(`/admin/gsc/datasets/${id}/publish`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 403) { sessionStorage.removeItem('adminToken'); wiCheckSignedIn(); return; }
  const data = await res.json();
  if (!data.ok) { alert(`Publish failed: ${data.error}`); return; }
  gscLoadDatasetHistory();
}

// ---------------------------------------------------------------------
// Search Intelligence -- Overview, Keyword Explorer, Landing Page Explorer.
// All data comes from the currently published GSC dataset(s); CTR/position
// shown are never locally averaged -- they're exactly what the API already
// computed server-side (SUM(clicks)/SUM(impressions), impression-weighted
// position).
// ---------------------------------------------------------------------

function siPct(ratio) { return ratio == null ? '–' : `${(ratio * 100).toFixed(2)}%`; }
function siNum(n) { return n == null ? '–' : Number(n).toLocaleString(); }
function siPos(n) { return n == null ? '–' : Number(n).toFixed(1); }

function siLoadCurrentPane() {
  if (state.siPane === 'keywords') siLoadKeywords();
  else if (state.siPane === 'pages') siLoadPages();
  else siLoadOverview();
}

// Loaded once per session (not per pane) -- every published dataset of
// every type, used to populate the reporting-period selector on whichever
// pane the person is on, regardless of which one they opened first.
async function siEnsureDatasetsLoaded() {
  if (state.siDatasets) return state.siDatasets;
  const data = await authFetch('/api/search-intelligence/datasets').then((r) => r.json());
  state.siDatasets = data.datasets || {};
  return state.siDatasets;
}

function siPopulatePeriodSelect(selectId, type, currentId) {
  const sel = document.getElementById(selectId);
  const list = (state.siDatasets && state.siDatasets[type]) || [];
  if (!list.length) { sel.innerHTML = '<option value="">No published datasets</option>'; return; }
  sel.innerHTML = list.map((d) => {
    const label = `${formatCrawlDate(d.periodStart)} – ${formatCrawlDate(d.periodEnd)}${d.periodConfidence !== 'explicit' ? ' (inferred period)' : ''}`;
    return `<option value="${d.id}" ${String(d.id) === String(currentId) ? 'selected' : ''}>${escapeHtml(label)}</option>`;
  }).join('');
}

let siTrendChart;
let siChartMetric = 'clicks';

async function siLoadOverview() {
  const qs = new URLSearchParams();
  if (state.siOverviewDatasetId) qs.set('datasetId', state.siOverviewDatasetId);
  const data = await authFetch(`/api/search-intelligence/overview?${qs}`).then((r) => r.json());
  state.siOverview = data;
  const noData = document.getElementById('siEmptyNoData');
  const body = document.getElementById('siOverviewBody');
  if (!data.hasData) { noData.hidden = false; body.hidden = true; return; }
  await siEnsureDatasetsLoaded();
  siPopulatePeriodSelect('siOverviewPeriod', 'daily_site', data.datasetId);
  noData.hidden = true;
  body.hidden = false;

  document.getElementById('siTotalClicks').textContent = siNum(data.totals.clicks);
  document.getElementById('siTotalImpressions').textContent = siNum(data.totals.impressions);
  document.getElementById('siCtr').textContent = siPct(data.totals.ctr);
  document.getElementById('siAvgPosition').textContent = siPos(data.totals.avg_position);
  document.getElementById('siPeriodNote').textContent =
    `Reporting period: ${formatCrawlDate(data.periodStart)} – ${formatCrawlDate(data.periodEnd)} (${data.periodConfidence === 'explicit' ? 'from the daily export’s own dates' : 'inferred -- see admin upload history'}). Source: daily site performance dataset.`;

  const coverageRows = [];
  for (const [type, list] of Object.entries(data.availableDatasets || {})) {
    for (const d of list) coverageRows.push({ type, ...d });
  }
  document.getElementById('siCoverageTable').innerHTML = coverageRows.map((r) => `<tr>
    <td>${escapeHtml(gscDatasetTypeLabel(r.type))}</td>
    <td>${formatCrawlDate(r.periodStart)} – ${formatCrawlDate(r.periodEnd)}</td>
    <td>${escapeHtml(r.periodConfidence)}</td>
    <td>${r.rowCount}</td>
  </tr>`).join('') || '<tr><td colspan="4" style="color:var(--muted);text-align:center;padding:12px;">No published datasets.</td></tr>';
  document.getElementById('siLastUpload').textContent = data.lastUploadAt
    ? new Date(data.lastUploadAt).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', dateStyle: 'medium', timeStyle: 'short' })
    : 'Never';

  siRenderTrendChart(data.trend);
}

function siRenderTrendChart(trend) {
  const canvas = document.getElementById('siTrendChart');
  if (typeof Chart === 'undefined') { canvas.closest('.chart-wrap').innerHTML = '<p class="chart-unavailable">Chart could not load.</p>'; return; }
  const labels = trend.map((r) => new Date(r.date).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }));
  const field = { clicks: 'clicks', impressions: 'impressions', ctr: 'ctr', position: 'avg_position' }[siChartMetric];
  const values = trend.map((r) => (siChartMetric === 'ctr' ? r[field] * 100 : r[field]));
  if (siTrendChart) siTrendChart.destroy();
  siTrendChart = new Chart(canvas.getContext('2d'), {
    type: 'line',
    data: { labels, datasets: [{ label: siChartMetric, data: values, borderColor: '#1467e8', fill: false, tension: 0.25, pointRadius: 0 }] },
    options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true } }, plugins: { legend: { display: false } } }
  });
}

function siKeywordQueryString(extra) {
  const p = new URLSearchParams();
  if (state.siKeywordDatasetId) p.set('datasetId', state.siKeywordDatasetId);
  if (state.siKeywordQuery) p.set('q', state.siKeywordQuery);
  if (state.siExactPhrase) p.set('qExact', 'true');
  if (state.siExcludeKeywords) p.set('exclude', state.siExcludeKeywords);
  if (state.siMinClicks) p.set('minClicks', state.siMinClicks);
  if (state.siMinImpressions) p.set('minImpressions', state.siMinImpressions);
  if (state.siMinCtr) p.set('minCtr', Number(state.siMinCtr) / 100);
  if (state.siMaxCtr) p.set('maxCtr', Number(state.siMaxCtr) / 100);
  if (state.siMinPosition) p.set('minPosition', state.siMinPosition);
  if (state.siMaxPosition) p.set('maxPosition', state.siMaxPosition);
  p.set('sortBy', state.siKeywordSortBy || 'clicks');
  p.set('sortDir', state.siKeywordSortDir || 'desc');
  Object.entries(extra || {}).forEach(([k, v]) => p.set(k, v));
  return p.toString();
}

async function siLoadKeywords() {
  state.siKeywordPage = state.siKeywordPage || 1;
  const qs = siKeywordQueryString({ page: state.siKeywordPage, pageSize: 50 });
  const endpoint = state.siKeywordMode === 'recent' ? '/api/search-intelligence/recent-queries' : '/api/search-intelligence/keywords';
  const data = await authFetch(`${endpoint}?${qs}`).then((r) => r.json());
  state.siKeywordData = data;
  state.siKeywordRecentOnly = null;
  if (data.hasData) {
    await siEnsureDatasetsLoaded();
    siPopulatePeriodSelect('siKeywordPeriod', state.siKeywordMode === 'recent' ? 'query_page' : 'queries', data.datasetId);
  }
  // A query absent from the year-to-date Queries export can still appear in
  // the last-30-days query-to-page dataset (GSC's own export/anonymisation
  // limits, not necessarily zero real activity -- see Overview) -- surface
  // that rather than letting a 0-result search look like it was never
  // searched for at all. Only relevant in YTD mode -- "recent" mode already
  // IS that page-level dataset, so there's nothing further to redirect to.
  const typedQuery = (state.siKeywordQuery || '').trim();
  if (state.siKeywordMode === 'ytd' && data.hasData && data.totalCount === 0 && typedQuery) {
    const recent = await authFetch(`/api/search-intelligence/keyword-pages?${new URLSearchParams({ query: typedQuery })}`).then((r) => r.json());
    if (recent.hasData && recent.pages && recent.pages.length) state.siKeywordRecentOnly = { query: typedQuery, ...recent };
  }
  siRenderKeywords();
}

const SI_KEYWORD_COLUMNS = { query: 'Search query', clicks: 'Clicks', impressions: 'Impressions', ctr: 'CTR', position: 'Avg. position', landingPageCount: 'Landing pages' };

function siRenderKeywords() {
  const data = state.siKeywordData;
  const noData = document.getElementById('siKeywordsEmptyNoData');
  const body = document.getElementById('siKeywordsBody');
  if (!data || !data.hasData) {
    noData.textContent = state.siKeywordMode === 'recent'
      ? 'No Search Console query-to-page data has been published yet.'
      : 'No Search Console keyword data has been published yet.';
    noData.hidden = false;
    body.hidden = true;
    return;
  }
  noData.hidden = true;
  body.hidden = false;

  const periodLabelEl = document.getElementById('siKeywordPeriodLabel');
  const noteEl = document.getElementById('siKeywordsPeriodNote');
  if (state.siKeywordMode === 'recent') {
    periodLabelEl.textContent = 'Reporting period (recent queries, page-level)';
    noteEl.textContent =
      `Recent queries: ${formatCrawlDate(data.periodStart)} – ${formatCrawlDate(data.periodEnd)} (last 30 days). ` +
      'These metrics are derived from page-level query-to-page relationships -- summed across every landing page each query led to -- not from GSC\'s own property-level query totals, and can differ slightly from the Year-to-date Keywords view for the same query.';
  } else {
    periodLabelEl.textContent = 'Reporting period (keywords, year-to-date)';
    noteEl.textContent =
      `Keyword metrics: ${formatCrawlDate(data.periodStart)} – ${formatCrawlDate(data.periodEnd)} (year-to-date).` +
      (data.queryPageDataset ? ` Landing-page relationships below are from a SHORTER, separate period: ${formatCrawlDate(data.queryPageDataset.periodStart)} – ${formatCrawlDate(data.queryPageDataset.periodEnd)} -- they do not cover the full keyword history above.` : ' No landing-page relationship data is published.');
  }

  const agg = data.aggregate || {};
  document.getElementById('siKeywordAggClicks').textContent = siNum(agg.clicks);
  document.getElementById('siKeywordAggImpressions').textContent = siNum(agg.impressions);
  document.getElementById('siKeywordAggCtr').textContent = siPct(agg.ctr);
  document.getElementById('siKeywordAggPosition').textContent = siPos(agg.avgPosition);

  const dupNoteEl = document.getElementById('siKeywordDuplicateNote');
  if (state.siKeywordMode === 'ytd' && data.hasDuplicateQueryRows) {
    const dupCount = data.totalCount - data.uniqueQueryCount;
    dupNoteEl.hidden = false;
    dupNoteEl.textContent = `${dupCount.toLocaleString()} query string${dupCount === 1 ? '' : 's'} below ${dupCount === 1 ? 'appears' : 'appear'} more than once with different metrics (${data.totalCount.toLocaleString()} rows across ${data.uniqueQueryCount.toLocaleString()} unique query strings) -- preserved as separate rows from the original export, not merged. The totals above sum every matching row, including duplicates; whether that double-counts one query's real traffic or correctly totals genuinely distinct measurements can't be determined from the export alone.`;
  } else {
    dupNoteEl.hidden = true;
  }

  const recentOnlyEl = document.getElementById('siKeywordRecentOnly');
  if (state.siKeywordRecentOnly) {
    const r = state.siKeywordRecentOnly;
    recentOnlyEl.hidden = false;
    recentOnlyEl.innerHTML = `No match for "${escapeHtml(r.query)}" in the year-to-date keyword dataset above, but it does appear in the last-30-days keyword-to-page data (${formatCrawlDate(r.periodStart)} – ${formatCrawlDate(r.periodEnd)}), with ${r.pages.length} associated landing page${r.pages.length === 1 ? '' : 's'}. This does not mean the query had no activity over the full year -- GSC's own export/anonymisation limits can omit lower-volume queries from longer-range reports. Switch to "Recent queries (page-level)" above to browse these directly.`;
  } else {
    recentOnlyEl.hidden = true;
  }

  document.getElementById('siKeywordCount').textContent = state.siKeywordMode === 'recent'
    ? `${data.totalCount.toLocaleString()} matching quer${data.totalCount === 1 ? 'y' : 'ies'}`
    : `${data.totalCount.toLocaleString()} matching keyword${data.totalCount === 1 ? '' : 's'}`;

  const cols = Object.keys(SI_KEYWORD_COLUMNS);
  document.getElementById('siKeywordTableHead').innerHTML = cols.map((c) => {
    const sorted = state.siKeywordSortBy === c;
    const arrow = sorted ? (state.siKeywordSortDir === 'asc' ? ' ▲' : ' ▼') : '';
    return `<th data-sortcol="${c}" style="cursor:pointer;">${SI_KEYWORD_COLUMNS[c]}${arrow}</th>`;
  }).join('');
  document.getElementById('siKeywordTableBody').innerHTML = (data.results || []).map((r) => `
    <tr data-keyword="${escapeHtml(r.query)}" style="cursor:pointer;">
      <td>${escapeHtml(r.query)}</td>
      <td>${siNum(r.clicks)}</td>
      <td>${siNum(r.impressions)}</td>
      <td>${siPct(r.ctr)}</td>
      <td>${siPos(r.position)}</td>
      <td>${r.landingPageCount == null ? '<span class="unavailable">Not available</span>' : r.landingPageCount}</td>
    </tr>`).join('') || `<tr><td colspan="${cols.length}" style="text-align:center;color:var(--muted);padding:20px;">No keywords match these filters.</td></tr>`;

  siRenderPager('siKeywordPagerSummary', 'siKeywordPager', data, state.siKeywordPage);
}

function siRenderPager(summaryId, pagerId, data, currentPage) {
  const totalPages = Math.max(1, Math.ceil(data.totalCount / data.pageSize));
  document.getElementById(summaryId).textContent = data.totalCount > 0
    ? `Showing ${(currentPage - 1) * data.pageSize + 1}-${Math.min(currentPage * data.pageSize, data.totalCount)} of ${data.totalCount}`
    : '';
  const start = Math.max(1, currentPage - 2);
  const end = Math.min(totalPages, start + 4);
  const pageNumbers = [];
  for (let i = start; i <= end; i++) pageNumbers.push(i);
  document.getElementById(pagerId).innerHTML =
    `<button type="button" data-page="${currentPage - 1}" ${currentPage <= 1 ? 'disabled' : ''} aria-label="Previous page">‹</button>` +
    pageNumbers.map((n) => `<button type="button" class="${n === currentPage ? 'on' : ''}" data-page="${n}">${n}</button>`).join('') +
    `<button type="button" data-page="${currentPage + 1}" ${currentPage >= totalPages ? 'disabled' : ''} aria-label="Next page">›</button>`;
}

async function siShowKeywordDetail(query) {
  const data = await authFetch(`/api/search-intelligence/keyword-pages?${new URLSearchParams({ query })}`).then((r) => r.json());
  const panel = document.getElementById('siKeywordDetail');
  panel.hidden = false;
  document.getElementById('siKeywordDetailTitle').textContent = query;
  if (!data.hasData) {
    document.getElementById('siKeywordDetailSub').textContent = 'No landing-page relationship data is published.';
    document.getElementById('siKeywordDetailRows').innerHTML = '';
    return;
  }
  document.getElementById('siKeywordDetailSub').textContent = `Landing pages for this keyword, ${formatCrawlDate(data.periodStart)} – ${formatCrawlDate(data.periodEnd)}`;
  document.getElementById('siKeywordDetailRows').innerHTML = (data.pages || []).map((p) => `
    <tr>
      <td><a href="${escapeHtml(p.page_url)}" target="_blank" rel="noopener">${escapeHtml(p.page_url)}</a></td>
      <td>${siNum(p.clicks)}</td>
      <td>${siNum(p.impressions)}</td>
      <td>${siPct(p.ctr)}</td>
      <td>${siPos(p.position)}</td>
    </tr>`).join('') || '<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:14px;">No landing pages recorded for this keyword in that period.</td></tr>';
}

function siPageQueryString(extra) {
  const p = new URLSearchParams();
  if (state.siPageDatasetId) p.set('datasetId', state.siPageDatasetId);
  if (state.siPageQuery) p.set('q', state.siPageQuery);
  if (state.siPageExactPhrase) p.set('qExact', 'true');
  if (state.siPageExcludeUrls) p.set('exclude', state.siPageExcludeUrls);
  if (state.siPageDirectory) p.set('directory', state.siPageDirectory);
  if (state.siPageMinClicks) p.set('minClicks', state.siPageMinClicks);
  if (state.siPageMinImpressions) p.set('minImpressions', state.siPageMinImpressions);
  if (state.siPageMinCtr) p.set('minCtr', Number(state.siPageMinCtr) / 100);
  if (state.siPageMaxCtr) p.set('maxCtr', Number(state.siPageMaxCtr) / 100);
  if (state.siPageMinPosition) p.set('minPosition', state.siPageMinPosition);
  if (state.siPageMaxPosition) p.set('maxPosition', state.siPageMaxPosition);
  p.set('sortBy', state.siPageSortBy || 'clicks');
  p.set('sortDir', state.siPageSortDir || 'desc');
  Object.entries(extra || {}).forEach(([k, v]) => p.set(k, v));
  return p.toString();
}

async function siLoadPages() {
  state.siPagePage = state.siPagePage || 1;
  const qs = siPageQueryString({ page: state.siPagePage, pageSize: 50 });
  const data = await authFetch(`/api/search-intelligence/pages?${qs}`).then((r) => r.json());
  state.siPageData = data;
  if (data.hasData) {
    await siEnsureDatasetsLoaded();
    siPopulatePeriodSelect('siPagePeriod', 'pages', data.datasetId);
  }
  siRenderPages();
}

const SI_PAGE_COLUMNS = { url: 'Landing page', clicks: 'Clicks', impressions: 'Impressions', ctr: 'CTR', position: 'Avg. position', queryCount: 'Queries' };

function siRenderPages() {
  const data = state.siPageData;
  const noData = document.getElementById('siPagesEmptyNoData');
  const body = document.getElementById('siPagesBody');
  if (!data || !data.hasData) { noData.hidden = false; body.hidden = true; return; }
  noData.hidden = true;
  body.hidden = false;

  document.getElementById('siPagesPeriodNote').textContent =
    `Landing page metrics: ${formatCrawlDate(data.periodStart)} – ${formatCrawlDate(data.periodEnd)} (year-to-date).` +
    (data.queryPageDataset ? ` Query relationships below are from a SHORTER, separate period: ${formatCrawlDate(data.queryPageDataset.periodStart)} – ${formatCrawlDate(data.queryPageDataset.periodEnd)}.` : ' No query relationship data is published.');

  const agg = data.aggregate || {};
  document.getElementById('siPageAggClicks').textContent = siNum(agg.clicks);
  document.getElementById('siPageAggImpressions').textContent = siNum(agg.impressions);
  document.getElementById('siPageAggCtr').textContent = siPct(agg.ctr);
  document.getElementById('siPageAggPosition').textContent = siPos(agg.avgPosition);

  document.getElementById('siPageCount').textContent = `${data.totalCount.toLocaleString()} matching landing page${data.totalCount === 1 ? '' : 's'}`;

  const cols = Object.keys(SI_PAGE_COLUMNS);
  document.getElementById('siPageTableHead').innerHTML = cols.map((c) => {
    const sorted = state.siPageSortBy === c;
    const arrow = sorted ? (state.siPageSortDir === 'asc' ? ' ▲' : ' ▼') : '';
    return `<th data-sortcol="${c}" style="cursor:pointer;">${SI_PAGE_COLUMNS[c]}${arrow}</th>`;
  }).join('');
  document.getElementById('siPageTableBody').innerHTML = (data.results || []).map((r) => {
    const unavailable = '<span class="unavailable">Not available</span>';
    const matchNote = r.matchStatus === 'unmatched'
      ? '<div style="font-size:11px;color:var(--muted);">Not in current crawl</div>'
      : (r.matchStatus === 'canonical' ? '<div style="font-size:11px;color:var(--muted);">Matched via canonical</div>' : '');
    return `<tr data-url="${escapeHtml(r.normalized_url)}" style="cursor:pointer;">
      <td>
        <div style="font-weight:600;">${r.websiteTitle ? escapeHtml(r.websiteTitle) : unavailable}</div>
        <a href="${escapeHtml(r.url)}" target="_blank" rel="noopener" style="font-size:11.5px;" onclick="event.stopPropagation()">${escapeHtml(r.url)}</a>
        ${matchNote}
      </td>
      <td>${siNum(r.clicks)}</td>
      <td>${siNum(r.impressions)}</td>
      <td>${siPct(r.ctr)}</td>
      <td>${siPos(r.position)}</td>
      <td>${r.queryCount == null ? unavailable : r.queryCount}</td>
    </tr>`;
  }).join('') || `<tr><td colspan="${cols.length}" style="text-align:center;color:var(--muted);padding:20px;">No landing pages match these filters.</td></tr>`;

  siRenderPager('siPagePagerSummary', 'siPagePager', data, state.siPagePage);
}

async function siShowPageDetail(normalizedUrl) {
  const data = await authFetch(`/api/search-intelligence/page-queries?${new URLSearchParams({ normalizedUrl })}`).then((r) => r.json());
  const panel = document.getElementById('siPageDetail');
  panel.hidden = false;
  document.getElementById('siPageDetailTitle').textContent = normalizedUrl;
  if (!data.hasData) {
    document.getElementById('siPageDetailSub').textContent = 'No query relationship data is published.';
    document.getElementById('siPageDetailRows').innerHTML = '';
    return;
  }
  document.getElementById('siPageDetailSub').textContent = `Search queries for this page, ${formatCrawlDate(data.periodStart)} – ${formatCrawlDate(data.periodEnd)}`;
  document.getElementById('siPageDetailRows').innerHTML = (data.queries || []).map((q) => `
    <tr>
      <td>${escapeHtml(q.query)}</td>
      <td>${siNum(q.clicks)}</td>
      <td>${siNum(q.impressions)}</td>
      <td>${siPct(q.ctr)}</td>
      <td>${siPos(q.position)}</td>
    </tr>`).join('') || '<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:14px;">No queries recorded for this page in that period.</td></tr>';
}

function wireSearchIntelligenceEvents() {
  document.getElementById('siMetricToggle').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-metric]');
    if (!btn) return;
    siChartMetric = btn.dataset.metric;
    document.querySelectorAll('#siMetricToggle button').forEach((b) => b.classList.toggle('on', b === btn));
    if (state.siOverview && state.siOverview.trend) siRenderTrendChart(state.siOverview.trend);
  });
  document.getElementById('siOverviewPeriod').addEventListener('change', (e) => {
    state.siOverviewDatasetId = e.target.value;
    siLoadOverview();
  });

  document.getElementById('siKeywordPeriod').addEventListener('change', (e) => {
    state.siKeywordDatasetId = e.target.value;
    state.siKeywordPage = 1;
    siLoadKeywords();
  });
  document.getElementById('siKeywordQuery').addEventListener('input', debounce(() => {
    state.siKeywordQuery = document.getElementById('siKeywordQuery').value;
    state.siKeywordPage = 1;
    siLoadKeywords();
  }, 300));
  document.getElementById('siExcludeKeywords').addEventListener('input', debounce(() => {
    state.siExcludeKeywords = document.getElementById('siExcludeKeywords').value;
    state.siKeywordPage = 1;
    siLoadKeywords();
  }, 300));
  document.getElementById('siExactPhrase').addEventListener('change', (e) => {
    state.siExactPhrase = e.target.checked;
    state.siKeywordPage = 1;
    siLoadKeywords();
  });
  ['siMinClicks', 'siMinImpressions', 'siMinCtr', 'siMaxCtr', 'siMinPosition', 'siMaxPosition'].forEach((id) => {
    document.getElementById(id).addEventListener('input', debounce(() => {
      state[id] = document.getElementById(id).value;
      state.siKeywordPage = 1;
      siLoadKeywords();
    }, 300));
  });
  document.getElementById('siKeywordClearBtn').addEventListener('click', () => {
    state.siKeywordQuery = ''; state.siMinClicks = ''; state.siMinImpressions = '';
    state.siMinCtr = ''; state.siMaxCtr = ''; state.siMinPosition = ''; state.siMaxPosition = '';
    state.siExcludeKeywords = ''; state.siExactPhrase = false;
    ['siKeywordQuery', 'siMinClicks', 'siMinImpressions', 'siMinCtr', 'siMaxCtr', 'siMinPosition', 'siMaxPosition', 'siExcludeKeywords'].forEach((id) => { document.getElementById(id).value = ''; });
    document.getElementById('siExactPhrase').checked = false;
    state.siKeywordPage = 1;
    siLoadKeywords();
  });
  document.getElementById('siKeywordTableHead').addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sortcol]');
    if (!th) return;
    const col = th.dataset.sortcol;
    if (state.siKeywordSortBy === col) state.siKeywordSortDir = state.siKeywordSortDir === 'asc' ? 'desc' : 'asc';
    else { state.siKeywordSortBy = col; state.siKeywordSortDir = 'desc'; }
    siLoadKeywords();
  });
  document.getElementById('siKeywordTableBody').addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-keyword]');
    if (!row) return;
    siShowKeywordDetail(row.dataset.keyword);
  });
  document.getElementById('siKeywordPager').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-page]');
    if (!btn || btn.disabled) return;
    state.siKeywordPage = Number(btn.dataset.page);
    siLoadKeywords();
  });
  document.getElementById('siKeywordExportBtn').addEventListener('click', () => {
    const endpoint = state.siKeywordMode === 'recent' ? '/api/search-intelligence/recent-queries/export' : '/api/search-intelligence/keywords/export';
    const filename = state.siKeywordMode === 'recent' ? 'search-intelligence-recent-queries.csv' : 'search-intelligence-keywords.csv';
    downloadWithAuth(`${endpoint}?${siKeywordQueryString()}`, filename);
  });
  document.getElementById('siKeywordModeToggle').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-kwmode]');
    if (!btn || state.siKeywordMode === btn.dataset.kwmode) return;
    state.siKeywordMode = btn.dataset.kwmode;
    document.querySelectorAll('#siKeywordModeToggle button').forEach((b) => b.classList.toggle('on', b === btn));
    state.siKeywordPage = 1;
    siLoadKeywords();
  });

  document.getElementById('siPagePeriod').addEventListener('change', (e) => {
    state.siPageDatasetId = e.target.value;
    state.siPagePage = 1;
    siLoadPages();
  });
  document.getElementById('siPageQuery').addEventListener('input', debounce(() => {
    state.siPageQuery = document.getElementById('siPageQuery').value;
    state.siPagePage = 1;
    siLoadPages();
  }, 300));
  document.getElementById('siPageDirectory').addEventListener('input', debounce(() => {
    state.siPageDirectory = document.getElementById('siPageDirectory').value;
    state.siPagePage = 1;
    siLoadPages();
  }, 300));
  document.getElementById('siPageExcludeUrls').addEventListener('input', debounce(() => {
    state.siPageExcludeUrls = document.getElementById('siPageExcludeUrls').value;
    state.siPagePage = 1;
    siLoadPages();
  }, 300));
  document.getElementById('siPageExactPhrase').addEventListener('change', (e) => {
    state.siPageExactPhrase = e.target.checked;
    state.siPagePage = 1;
    siLoadPages();
  });
  ['siPageMinClicks', 'siPageMinImpressions', 'siPageMinCtr', 'siPageMaxCtr', 'siPageMinPosition', 'siPageMaxPosition'].forEach((id) => {
    document.getElementById(id).addEventListener('input', debounce(() => {
      state[id] = document.getElementById(id).value;
      state.siPagePage = 1;
      siLoadPages();
    }, 300));
  });
  document.getElementById('siPageClearBtn').addEventListener('click', () => {
    state.siPageQuery = ''; state.siPageDirectory = ''; state.siPageMinClicks = ''; state.siPageMinImpressions = '';
    state.siPageMinCtr = ''; state.siPageMaxCtr = ''; state.siPageMinPosition = ''; state.siPageMaxPosition = '';
    state.siPageExcludeUrls = ''; state.siPageExactPhrase = false;
    ['siPageQuery', 'siPageDirectory', 'siPageMinClicks', 'siPageMinImpressions', 'siPageMinCtr', 'siPageMaxCtr', 'siPageMinPosition', 'siPageMaxPosition', 'siPageExcludeUrls'].forEach((id) => { document.getElementById(id).value = ''; });
    document.getElementById('siPageExactPhrase').checked = false;
    state.siPagePage = 1;
    siLoadPages();
  });
  document.getElementById('siPageTableHead').addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sortcol]');
    if (!th) return;
    const col = th.dataset.sortcol;
    if (state.siPageSortBy === col) state.siPageSortDir = state.siPageSortDir === 'asc' ? 'desc' : 'asc';
    else { state.siPageSortBy = col; state.siPageSortDir = 'desc'; }
    siLoadPages();
  });
  document.getElementById('siPageTableBody').addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-url]');
    if (!row) return;
    siShowPageDetail(row.dataset.url);
  });
  document.getElementById('siPagePager').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-page]');
    if (!btn || btn.disabled) return;
    state.siPagePage = Number(btn.dataset.page);
    siLoadPages();
  });
  document.getElementById('siPageExportBtn').addEventListener('click', () => {
    downloadWithAuth(`/api/search-intelligence/pages/export?${siPageQueryString()}`, 'search-intelligence-pages.csv');
  });

  const gscDropzone = document.getElementById('gscDropzone');
  const gscFileInput = document.getElementById('gscFileInput');
  gscDropzone.addEventListener('click', () => gscFileInput.click());
  gscFileInput.addEventListener('change', () => { if (gscFileInput.files[0]) gscUploadFile(gscFileInput.files[0]); });
  gscDropzone.addEventListener('dragover', (e) => { e.preventDefault(); gscDropzone.classList.add('drag'); });
  gscDropzone.addEventListener('dragleave', () => gscDropzone.classList.remove('drag'));
  gscDropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    gscDropzone.classList.remove('drag');
    const file = e.dataTransfer.files[0];
    if (file) gscUploadFile(file);
  });
  document.getElementById('gscDatasetCards').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-publish-dataset]');
    if (!btn) return;
    gscPublishDataset(Number(btn.dataset.publishDataset));
  });
  document.getElementById('gscDatasetHistory').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-publish-dataset]');
    if (!btn) return;
    gscPublishDataset(Number(btn.dataset.publishDataset));
  });
}

// The whole app -- every tab, not just the admin sections -- sits behind
// this gate: GSC and website-intelligence data is commercially sensitive
// and must not be reachable by an anonymous visitor. A client or admin
// token (checked server-side by every /api/* route via requireClient)
// unlocks read/export access to every module; the separate admin sign-in
// inside Website Intelligence (still its own distinct token, unchanged)
// is required on top of this for upload/stage/publish actions.
let appStarted = false;

function showAuthGate(message) {
  document.getElementById('authGate').hidden = false;
  document.getElementById('productTabs').hidden = true;
  document.getElementById('mentionsTab').hidden = true;
  document.getElementById('wiTab').hidden = true;
  document.getElementById('siTab').hidden = true;
  const errorEl = document.getElementById('authSignInError');
  if (message) { errorEl.textContent = message; errorEl.hidden = false; } else { errorEl.hidden = true; }
}

function startApp() {
  document.getElementById('authGate').hidden = true;
  document.getElementById('productTabs').hidden = false;
  if (!appStarted) {
    appStarted = true;
    wireEvents();
    wireWebsiteIntelligenceEvents();
    wireSearchIntelligenceEvents();
    wireStrategicIntelligenceEvents();
  }
  loadAll();
  loadTrends();
  applyProductTabVisibility();
  if (state.tab === 'search-intelligence') siLoadCurrentPane();
  if (state.tab === 'website-intelligence') wiLoadCurrentPane();
  if (state.tab === 'strategic-intelligence') stLoadCurrentPane();
}

async function authSignIn() {
  const input = document.getElementById('authTokenInput');
  const entered = input.value.trim();
  if (!entered) return;
  const res = await fetch('/auth/login', { method: 'POST', headers: { Authorization: `Bearer ${entered}` } });
  if (!res.ok) { showAuthGate('That access token or password was rejected. Please check it and try again.'); return; }
  // The server may hand back a different value to use from here on (a
  // short-lived session token, if `entered` was a CLIENT_PASSWORD) rather
  // than just echoing what was typed -- always store whatever it returns,
  // never `entered` itself.
  const { role, token } = await res.json();
  state.accessToken = token;
  state.accessRole = role;
  sessionStorage.setItem('accessToken', token);
  sessionStorage.setItem('accessRole', role);
  input.value = '';
  startApp();
}

// Every /api/* read/export call goes through this instead of a bare
// fetch() -- attaches the signed-in access token, and if the server ever
// rejects it (revoked, or a stale token from an earlier server restart),
// drops back to the sign-in gate rather than rendering an empty/broken
// dashboard. Server-side enforcement (requireClient on every route) is
// the real boundary; this just keeps the UI honest about it.
function authFetch(url, options = {}) {
  const headers = { ...(options.headers || {}), Authorization: `Bearer ${state.accessToken}` };
  return fetch(url, { ...options, headers }).then((res) => {
    if (res.status === 403) {
      sessionStorage.removeItem('accessToken');
      sessionStorage.removeItem('accessRole');
      state.accessToken = '';
      state.accessRole = '';
      showAuthGate('Your session has expired. Please sign in again.');
    }
    return res;
  });
}

// CSV exports are plain browser navigations today (window.location.href),
// which can't carry an Authorization header -- so they're fetched as a
// blob through authFetch instead and saved via a throwaway object URL.
async function downloadWithAuth(url, suggestedName) {
  const res = await authFetch(url);
  if (!res.ok) { alert('Export failed. Please try again.'); return; }
  const blob = await res.blob();
  const cd = res.headers.get('Content-Disposition') || '';
  const match = /filename="([^"]+)"/.exec(cd);
  const filename = match ? match[1] : suggestedName;
  const a = document.createElement('a');
  const objectUrl = URL.createObjectURL(blob);
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objectUrl);
}

// --- Strategic Intelligence (Topic Intelligence) ------------------------
let stPollTimer = null;
let stOpenInvestigationId = null;

function stIsAdmin() { return state.accessRole === 'admin'; }

function stBasePath() { return stIsAdmin() ? '/admin/strategic-intelligence' : '/api/strategic-intelligence'; }

function stLoadCurrentPane() {
  document.getElementById('stNewInvestigationCard').hidden = !stIsAdmin();
  document.getElementById('stDetailCard').hidden = true;
  stOpenInvestigationId = null;
  if (stPollTimer) { clearTimeout(stPollTimer); stPollTimer = null; }
  if (stIsAdmin()) stLoadSuggestedTopics();
  stLoadList();
}

async function stLoadSuggestedTopics() {
  const res = await authFetch('/admin/strategic-intelligence/suggested-topics');
  if (!res.ok) return;
  const data = await res.json();
  const wrap = document.getElementById('stSuggestedTopics');
  wrap.innerHTML = (data.suggestions || []).map((s, i) =>
    `<span class="chip st-chip" data-idx="${i}">${escapeHtml(s.topic)}</span>`
  ).join('');
  wrap.querySelectorAll('.st-chip').forEach((el, i) => {
    el.addEventListener('click', () => {
      document.getElementById('stTopicInput').value = data.suggestions[i].topic;
      document.getElementById('stBusinessAreaInput').value = data.suggestions[i].businessArea || '';
    });
  });
}

async function stLoadList() {
  const q = document.getElementById('stSearchInput').value.trim();
  const url = `${stBasePath()}/investigations${q ? `?q=${encodeURIComponent(q)}` : ''}`;
  const res = await authFetch(url);
  if (!res.ok) return;
  const data = await res.json();
  const list = data.investigations || [];
  document.getElementById('stListEmpty').hidden = list.length > 0;
  document.getElementById('stListBody').innerHTML = list.map((inv) => `
    <div class="st-list-row" data-id="${inv.id}">
      <div>
        <strong>${escapeHtml(inv.topic)}</strong>
        <div style="color:var(--muted);font-size:12px;margin-top:2px;">${escapeHtml(inv.business_area || inv.businessArea || '')}</div>
      </div>
      <span class="st-depth-badge">${escapeHtml(inv.depth)}</span>
      <span class="st-status ${inv.status}">${escapeHtml(inv.status)}</span>
      ${inv.lifecycle_status ? `<span class="st-lifecycle ${inv.lifecycle_status}">${escapeHtml(inv.lifecycle_status)}</span>` : ''}
    </div>
  `).join('');
  document.getElementById('stListBody').querySelectorAll('.st-list-row').forEach((row) => {
    row.addEventListener('click', () => stOpenDetail(Number(row.dataset.id)));
  });
}

async function stStartInvestigation() {
  const errEl = document.getElementById('stStartError');
  errEl.textContent = '';
  const topic = document.getElementById('stTopicInput').value.trim();
  if (!topic) { errEl.textContent = 'Topic is required.'; return; }
  const businessArea = document.getElementById('stBusinessAreaInput').value.trim();
  const reportingPeriodText = document.getElementById('stPeriodInput').value.trim();
  const dataSources = Array.from(document.querySelectorAll('.stSourceCheck:checked')).map((el) => el.value);
  const depth = document.querySelector('input[name="stDepth"]:checked').value;
  const additionalInstructions = document.getElementById('stInstructionsInput').value.trim();

  const btn = document.getElementById('stStartBtn');
  btn.disabled = true;
  try {
    const res = await authFetch(`${stBasePath()}/investigations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic, businessArea: businessArea || null,
        dataSources: dataSources.length ? dataSources : undefined,
        reportingPeriod: reportingPeriodText ? { description: reportingPeriodText } : null,
        depth, additionalInstructions: additionalInstructions || null
      })
    });
    const data = await res.json();
    if (!res.ok) { errEl.textContent = data.error || 'Failed to start investigation.'; return; }
    document.getElementById('stTopicInput').value = '';
    document.getElementById('stBusinessAreaInput').value = '';
    document.getElementById('stPeriodInput').value = '';
    document.getElementById('stInstructionsInput').value = '';
    stLoadList();
    stOpenDetail(data.investigation.id);
  } finally {
    btn.disabled = false;
  }
}

function stConfidenceBadge(level) {
  if (!level) return '';
  return `<span class="st-confidence ${level}">${escapeHtml(level)}</span>`;
}

function stEvidenceNote(item) {
  if (!item.evidenceValidation || item.evidenceValidation === 'ok' || item.evidenceValidation === 'has_evidence') return '';
  const label = item.evidenceValidation === 'no_evidence_cited' ? 'no evidence cited -- unverified' : 'evidence reference could not be validated';
  return ` <span class="st-evidence-bad">(${label})</span>`;
}

function stRenderFinding(f) {
  const metrics = (f.supportingMetrics || []).map((m) => `<li>${escapeHtml(m.description)} -- <strong>${escapeHtml(m.value)}</strong> <span style="color:var(--muted);font-size:11.5px;">[${escapeHtml(m.datasetType)}${m.period ? `, ${escapeHtml(m.period)}` : ''}]</span>${stEvidenceNote(m)}</li>`).join('');
  const mentions = (f.relevantMentions || []).map((m) => `<li>"${escapeHtml(m.quote)}" -- <em>${escapeHtml(m.source)}</em>${m.url ? ` (<a href="${escapeHtml(m.url)}" target="_blank" rel="noopener">source</a>)` : ''}${stEvidenceNote(m)}</li>`).join('');
  const website = (f.relevantWebsiteContent || []).map((w) => `<li><a href="${escapeHtml(w.url)}" target="_blank" rel="noopener">${escapeHtml(w.url)}</a> -- ${escapeHtml(w.extract)}${stEvidenceNote(w)}</li>`).join('');
  const verified = (f.verifiedObservations || []).map((v) => `<li>${escapeHtml(v)}</li>`).join('');
  const hypotheses = (f.inferredHypotheses || []).map((v) => `<li>${escapeHtml(v)}</li>`).join('');
  const counter = (f.counterEvidence || []).map((v) => `<li>${escapeHtml(v)}</li>`).join('');
  const assumptions = (f.assumptionsRequiringValidation || []).map((v) => `<li>${escapeHtml(v)}</li>`).join('');
  return `
    <div class="st-finding">
      <h4>${escapeHtml(f.title)} ${stConfidenceBadge(f.confidence)} ${f.evidenceValidation === 'no_evidence_cited' ? '<span class="st-evidence-bad">(unverified -- no evidence cited)</span>' : ''}</h4>
      <p>${escapeHtml(f.narrative || '')}</p>
      ${f.sampleSizeNote ? `<p style="color:var(--muted);font-size:12px;">Sample size: ${escapeHtml(f.sampleSizeNote)}</p>` : ''}
      ${verified ? `<div class="st-sublabel">Verified observations</div><ul>${verified}</ul>` : ''}
      ${hypotheses ? `<div class="st-sublabel">Hypotheses (not yet confirmed)</div><ul>${hypotheses}</ul>` : ''}
      ${metrics ? `<div class="st-sublabel">Supporting evidence</div><ul>${metrics}</ul>` : ''}
      ${mentions ? `<div class="st-sublabel">Relevant mentions</div><ul>${mentions}</ul>` : ''}
      ${website ? `<div class="st-sublabel">Relevant website content</div><ul>${website}</ul>` : ''}
      ${counter ? `<div class="st-sublabel">Counter-evidence / alternative explanations</div><ul>${counter}</ul>` : ''}
      ${f.whyItMatters ? `<div class="st-sublabel">Why it matters</div><p>${escapeHtml(f.whyItMatters)}</p>` : ''}
      ${assumptions ? `<div class="st-sublabel">Assumptions requiring validation</div><ul>${assumptions}</ul>` : ''}
    </div>`;
}

function stRenderReport(report) {
  if (!report) return '<p style="color:var(--muted);">No report available.</p>';
  const findings = (report.keyFindings || []).map(stRenderFinding).join('');
  const opportunities = (report.strategicOpportunities || []).map((o) => `
    <div class="st-finding">
      <h4>${escapeHtml(o.opportunity)} ${stConfidenceBadge(o.confidence)}</h4>
      <p><strong>Recommended action:</strong> ${escapeHtml(o.recommendedAction)}</p>
      <p><strong>Responsible department:</strong> ${escapeHtml(o.responsibleDepartment)}</p>
      <p><strong>Success measurement:</strong> ${escapeHtml(o.successMeasurement)}</p>
      ${(o.relatedFindingTitles || []).length ? `<p style="color:var(--muted);font-size:12px;">Related findings: ${o.relatedFindingTitles.map(escapeHtml).join(', ')}</p>` : ''}
    </div>`).join('');
  const ruledOut = (report.findingsInvestigatedButRuledOut || []).map((r) => `<li><strong>${escapeHtml(r.topic)}</strong> -- ${escapeHtml(r.reasonRuledOut)}${stEvidenceNote(r)}</li>`).join('');
  const assumptions = (report.overallAssumptionsAndOutstandingValidation || []).map((a) => `<li>${escapeHtml(a)}</li>`).join('');

  return `
    <div class="st-sublabel">Executive summary</div><p>${escapeHtml(report.executiveSummary || '')}</p>
    <div class="st-sublabel">Scope and datasets analysed</div><p>${escapeHtml(report.scopeAndDatasetsAnalysed || '')}</p>
    <div class="st-sublabel">Reporting periods and data coverage</div><p>${escapeHtml(report.reportingPeriodsAndCoverage || '')}</p>
    <div class="st-sublabel" style="font-size:13px;margin-top:20px;">Key findings</div>
    ${findings || '<p style="color:var(--muted);">No findings reached the evidence bar.</p>'}
    ${opportunities ? `<div class="st-sublabel" style="font-size:13px;margin-top:10px;">Strategic opportunities</div>${opportunities}` : ''}
    ${ruledOut ? `<div class="st-sublabel" style="font-size:13px;margin-top:20px;">Investigated but ruled out</div><ul>${ruledOut}</ul>` : ''}
    ${assumptions ? `<div class="st-sublabel" style="font-size:13px;margin-top:20px;">Outstanding assumptions</div><ul>${assumptions}</ul>` : ''}
    ${report.dataLimitationsNote ? `<div class="st-sublabel" style="font-size:13px;margin-top:20px;">Data limitations</div><p>${escapeHtml(report.dataLimitationsNote)}</p>` : ''}
  `;
}

function stRenderAdminActions(inv) {
  const actions = document.getElementById('stDetailActions');
  const btns = [];
  if (['queued', 'running'].includes(inv.status)) {
    btns.push(`<button class="btn" id="stCancelBtn">Cancel</button>`);
  }
  if (['failed', 'cancelled'].includes(inv.status)) {
    btns.push(`<button class="btn" id="stRetryBtn">Retry</button>`);
  }
  if (inv.status === 'completed') {
    const lc = inv.lifecycle_status;
    if (lc === 'draft') btns.push(`<button class="btn" data-lifecycle="under_review">Submit for review</button>`);
    if (lc === 'under_review') btns.push(`<button class="btn primary" data-lifecycle="published">Publish</button>`);
    if (lc === 'under_review' || lc === 'draft') btns.push(`<button class="btn" data-lifecycle="draft">Back to draft</button>`);
    if (lc === 'published') btns.push(`<button class="btn" data-lifecycle="archived">Archive</button>`);
  }
  actions.innerHTML = btns.join(' ');
  const cancelBtn = document.getElementById('stCancelBtn');
  if (cancelBtn) cancelBtn.addEventListener('click', async () => { await authFetch(`/admin/strategic-intelligence/investigations/${inv.id}/cancel`, { method: 'POST' }); stOpenDetail(inv.id); });
  const retryBtn = document.getElementById('stRetryBtn');
  if (retryBtn) retryBtn.addEventListener('click', async () => {
    const res = await authFetch(`/admin/strategic-intelligence/investigations/${inv.id}/retry`, { method: 'POST' });
    const data = await res.json();
    if (res.ok) { stLoadList(); stOpenDetail(data.investigation.id); }
  });
  actions.querySelectorAll('[data-lifecycle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await authFetch(`/admin/strategic-intelligence/investigations/${inv.id}/lifecycle`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lifecycleStatus: btn.dataset.lifecycle })
      });
      stOpenDetail(inv.id);
      stLoadList();
    });
  });
}

async function stOpenDetail(id) {
  stOpenInvestigationId = id;
  if (stPollTimer) { clearTimeout(stPollTimer); stPollTimer = null; }
  document.getElementById('stDetailCard').hidden = false;
  document.getElementById('stDetailBody').innerHTML = '<p style="color:var(--muted);">Loading…</p>';
  document.getElementById('stDetailActions').innerHTML = '';

  const res = await authFetch(`${stBasePath()}/investigations/${id}`);
  if (!res.ok) { document.getElementById('stDetailBody').innerHTML = '<p>Not found.</p>'; return; }
  const data = await res.json();
  const inv = data.investigation;

  if (stIsAdmin()) {
    stRenderAdminActions(inv);
    const header = `
      <h2 style="font-size:16px;margin:0 0 4px;">${escapeHtml(inv.topic)}</h2>
      <p style="color:var(--muted);font-size:12.5px;margin:0 0 14px;">
        <span class="st-depth-badge">${escapeHtml(inv.depth)}</span>
        <span class="st-status ${inv.status}">${escapeHtml(inv.status)}</span>
        <span class="st-lifecycle ${inv.lifecycle_status}">${escapeHtml(inv.lifecycle_status)}</span>
        &nbsp;Tool calls: ${inv.tool_call_count || 0} &middot; Tokens: ${(inv.input_tokens || 0) + (inv.output_tokens || 0)} &middot; Est. cost: $${Number(inv.estimated_cost_usd || 0).toFixed(3)}
        ${inv.model ? ` &middot; Model: ${escapeHtml(inv.model)}` : ''}
      </p>`;
    if (inv.status === 'failed') {
      document.getElementById('stDetailBody').innerHTML = header + `<p style="color:var(--red);">Failed: ${escapeHtml(inv.error_message || 'unknown error')}</p>`;
      return;
    }
    if (['queued', 'running'].includes(inv.status)) {
      document.getElementById('stDetailBody').innerHTML = header + `<p style="color:var(--muted);">Research in progress -- this view refreshes automatically.</p>`;
      stPollTimer = setTimeout(() => { if (stOpenInvestigationId === id) stOpenDetail(id); }, 4000);
      return;
    }
    document.getElementById('stDetailBody').innerHTML = header + stRenderReport(inv.ai_report) +
      `<div class="st-sublabel" style="font-size:13px;margin-top:24px;">Agency commentary / edits (admin only, kept separate from the original AI report)</div>
       <textarea class="control" id="stReviewNotes" style="height:80px;padding:10px;resize:vertical;" placeholder="Add commentary or edits before publishing...">${inv.edited_report && inv.edited_report.commentary ? escapeHtml(inv.edited_report.commentary) : ''}</textarea>
       <button class="btn" id="stSaveReviewBtn" style="margin-top:8px;">Save commentary</button>`;
    document.getElementById('stSaveReviewBtn').addEventListener('click', async () => {
      const commentary = document.getElementById('stReviewNotes').value;
      await authFetch(`/admin/strategic-intelligence/investigations/${id}/review`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ editedReport: { commentary } })
      });
    });
  } else {
    document.getElementById('stDetailBody').innerHTML = `
      <h2 style="font-size:16px;margin:0 0 4px;">${escapeHtml(inv.topic)}</h2>
      <p style="color:var(--muted);font-size:12.5px;margin:0 0 14px;">Published ${inv.publishedAt ? new Date(inv.publishedAt).toLocaleDateString() : ''}</p>
      ${stRenderReport(inv.report)}`;
  }
}

function wireStrategicIntelligenceEvents() {
  document.getElementById('stStartBtn').addEventListener('click', stStartInvestigation);
  document.getElementById('stBackToListBtn').addEventListener('click', () => {
    stOpenInvestigationId = null;
    if (stPollTimer) { clearTimeout(stPollTimer); stPollTimer = null; }
    document.getElementById('stDetailCard').hidden = true;
  });
  document.getElementById('stSearchInput').addEventListener('input', () => stLoadList());
}

readStateFromUrl();
document.getElementById('authSignInBtn').addEventListener('click', authSignIn);
document.getElementById('authTokenInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') authSignIn(); });

const storedAccessToken = sessionStorage.getItem('accessToken');
const storedAccessRole = sessionStorage.getItem('accessRole');
if (storedAccessToken && storedAccessRole) {
  state.accessToken = storedAccessToken;
  state.accessRole = storedAccessRole;
  startApp();
} else {
  showAuthGate();
}
