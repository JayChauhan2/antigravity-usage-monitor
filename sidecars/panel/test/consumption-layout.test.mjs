import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDom } from './mock-dom.mjs';
import { computeTickIndices } from '../src/components/charts/TrendAreaChart.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { ConsumptionView } from '../src/views/ConsumptionView.js';

function slotsWithLabels(labels) {
  return labels.map((label) => ({ label }));
}

test('trend x-axis: long hourly labels drop ticks on narrow charts, short dates and wide charts keep the old counts', () => {
  const hourly = slotsWithLabels(
    Array.from({ length: 25 }, (_, i) => `12/0${i < 5 ? 7 : 8} ${String((19 + i) % 24).padStart(2, '0')}:00`)
  );
  // 不给宽度时保持原来的 5 个刻度
  assert.equal(computeTickIndices(hourly).length, 5);
  // 宽屏（左栏约 800px）仍是 5 个
  assert.equal(computeTickIndices(hourly, 800).length, 5);
  // 手机（图宽约 340px）减到放得下的数量，首尾都在
  const phone = computeTickIndices(hourly, 340);
  assert.ok(phone.length >= 2 && phone.length < 5, `expected 2-4 ticks, got ${phone.length}`);
  assert.equal(phone[0], 0);
  assert.equal(phone[phone.length - 1], hourly.length - 1);

  // 短日期标签不受宽度影响：7 天 8 个点在手机上照样全显示，30 天仍取 6 个
  const week = slotsWithLabels(['12/01', '12/02', '12/03', '12/04', '12/05', '12/06', '12/07', '12/08']);
  assert.deepEqual(computeTickIndices(week, 340), [0, 1, 2, 3, 4, 5, 6, 7]);
  const month = slotsWithLabels(Array.from({ length: 31 }, (_, i) => `d${String(i).padStart(3, '0')}`));
  assert.deepEqual(computeTickIndices(month, 340), [0, 6, 12, 18, 24, 30]);
});

test('ConsumptionView: two stack columns keep the single-column order, and the phone range select mirrors the segmented control', async (t) => {
  const prevLocale = i18nStore.getState().locale;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevTelState = { ...telemetryStore.getState() };
  const prevUiState = { ...uiStore.getState() };

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    location: { pathname: '/' },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };
  // 切换范围会去后台取数，这里只验证界面联动，请求直接失败即可
  globalThis.fetch = () => Promise.reject(new Error('offline in test'));

  let view = null;
  t.after(() => {
    if (view) view.destroy();
    setI18nLanguage(prevLocale);
    telemetryStore.setState(prevTelState, { sync: true });
    uiStore.setState(prevUiState, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  });

  setI18nLanguage('zh-CN');
  uiStore.setState({ monitorVisible: true, activeView: 'consumption', settingsOpen: false }, { sync: true });
  telemetryStore.setState({ selectedTimeRange: '30d' }, { sync: true });

  view = ConsumptionView({});
  document.body.appendChild(view.el);

  const modulesHost = view.el.querySelector('.cons-modules-host');
  const cols = modulesHost.children;
  assert.equal(cols.length, 2);
  assert.ok(cols[0].classList.contains('cons-stack-col') && cols[0].classList.contains('is-main'));
  assert.ok(cols[1].classList.contains('cons-stack-col') && cols[1].classList.contains('is-side'));

  const panelKinds = (col) =>
    col.children.map((el) =>
      ['cons-summary-panel', 'cons-trend-panel', 'cons-sources-panel', 'cons-ranking-panel', 'model-congestion-panel', 'cons-monthly-panel', 'safety-monitor-panel'].find(
        (cls) => el.classList.contains(cls)
      )
    );
  assert.deepEqual(panelKinds(cols[0]), ['cons-summary-panel', 'cons-trend-panel', 'cons-sources-panel', 'cons-monthly-panel']);
  assert.deepEqual(panelKinds(cols[1]), ['cons-ranking-panel', 'model-congestion-panel', 'safety-monitor-panel']);

  // 下拉框和分段控件是同一组选项、同一个当前值
  const select = view.refs.timeRangeSelect;
  const segValues = view.el
    .querySelector('.cons-overview-controls')
    .querySelectorAll('.seg-btn')
    .map((b) => b.getAttribute('data-seg-value'));
  assert.deepEqual(segValues, ['cycle', 'today', '24h', '7d', '14d', '30d', 'all', 'custom']);
  assert.equal(select.refs.triggerLabel.textContent, '30天');
  assert.ok(view.el.querySelector('.cons-overview-title').children.includes(select.el), 'select sits before the date in the title');

  // 从下拉框选 7 天：状态切过去，分段控件跟着高亮
  select.open();
  const options = select.refs.optionsListEl.querySelectorAll('.select-option');
  assert.equal(options.length, 8);
  const sevenDays = options.find((o) => o.textContent.includes('7天') && !o.textContent.includes('17'));
  sevenDays.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(telemetryStore.getState().selectedTimeRange, '7d');
  assert.equal(select.refs.triggerLabel.textContent, '7天');
  const activeSeg = view.el.querySelector('.cons-overview-controls .seg-btn.is-active');
  assert.equal(activeSeg?.getAttribute('data-seg-value'), '7d');
});
