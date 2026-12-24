import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDom } from './mock-dom.mjs';
import { h } from '../src/core/domPatch.js';
import { uiStore } from '../src/store/uiStore.js';
import { SettingsStructureTab } from '../src/views/settings/SettingsStructureTab.js';
import { createSettingsWideColumns } from '../src/views/settings/settingsWideColumns.js';

function setupWideDom(testContext, { width = 1200, standalone = true } = {}) {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const { document } = createMockDom();
  const listeners = new Set();
  const wideQuery = {
    get matches() {
      return width >= 1200;
    },
    addEventListener(type, listener) {
      if (type === 'change') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'change') listeners.delete(listener);
    },
  };
  if (standalone) document.documentElement.setAttribute('data-standalone', 'true');
  globalThis.document = document;
  globalThis.window = {
    matchMedia(query) {
      assert.equal(query, '(min-width: 1200px)');
      return wideQuery;
    },
  };
  testContext.after(() => {
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  });

  function setWidth(nextWidth) {
    width = nextWidth;
    for (const listener of [...listeners]) listener({ matches: wideQuery.matches });
  }

  return { setWidth };
}

function setup(testContext, options) {
  const { setWidth } = setupWideDom(testContext, options);
  const before = h('div', { id: 'before' });
  const between = h('div', { id: 'between' });
  const after = h('div', { id: 'after' });
  const main = ['main-first', 'main-second'].map((id) => h('section', { id }));
  const side = ['side-first', 'side-second'].map((id) => h('section', { id }));
  const original = [before, side[1], main[1], between, side[0], main[0], after];
  const stackEl = h('div', { className: 'settings-tab-stack' }, original);
  const layouts = [];
  const columns = createSettingsWideColumns(stackEl, {
    main,
    side,
    layoutClass: 'is-test-cols',
    onLayoutChange: () => layouts.push([...stackEl.children]),
  });

  return { stackEl, original, before, between, after, main, side, layouts, columns, setWidth };
}

test('settingsWideColumns: keeps the original stack below 1200px', (testContext) => {
  const { stackEl, original, layouts } = setup(testContext, { width: 1199 });
  assert.deepEqual(stackEl.children, original);
  assert.equal(stackEl.className, 'settings-tab-stack');
  assert.equal(layouts.length, 0);
});

test('settingsWideColumns: mounts ordered columns at the first managed card in a wide standalone window', (testContext) => {
  const { stackEl, before, between, after, main, side, layouts, columns } = setup(testContext);
  const { mainCol, sideCol } = columns;
  assert.deepEqual(stackEl.children, [before, mainCol, sideCol, between, after]);
  assert.deepEqual(mainCol.children, main);
  assert.deepEqual(sideCol.children, side);
  assert.equal(stackEl.className, 'settings-tab-stack has-wide-cols is-test-cols');
  assert.equal(mainCol.className, 'settings-col is-main');
  assert.equal(sideCol.className, 'settings-col is-side');
  assert.equal(layouts.length, 0);
});

test('settingsWideColumns: restores the original order, notifies once, and removes the listener on destroy', (testContext) => {
  const { stackEl, original, layouts, columns, setWidth } = setup(testContext);
  setWidth(1199);
  assert.deepEqual(stackEl.children, original);
  assert.equal(stackEl.className, 'settings-tab-stack');
  assert.deepEqual(layouts, [original]);

  columns.refresh();
  assert.equal(layouts.length, 1);
  columns.destroy();
  setWidth(1200);
  assert.deepEqual(stackEl.children, original);
  assert.equal(layouts.length, 1);
});

test('settingsWideColumns: keeps the original stack outside standalone mode at 1200px', (testContext) => {
  const { stackEl, original, layouts } = setup(testContext, { standalone: false });
  assert.deepEqual(stackEl.children, original);
  assert.equal(stackEl.className, 'settings-tab-stack');
  assert.equal(layouts.length, 0);
});

test('SettingsStructureTab wide: shows both columns and restores the selected preview below 1200px', (testContext) => {
  const { setWidth } = setupWideDom(testContext);
  const previousUi = uiStore.getState();
  uiStore.setState(
    { activeView: 'settings', settingsSubTab: 'structure', settingsStructureTab: 'hover', monitorVisible: true },
    { sync: true }
  );
  const tab = SettingsStructureTab();
  try {
    const { mountSection, cliSection, hoverSection, overviewSection, consumptionSection, stepsSection, canvasMenu } = tab.refs;
    const cards = [mountSection.el, cliSection.el, hoverSection.el, overviewSection.el, consumptionSection.el, stepsSection.el];
    const shown = () => cards.filter((card) => !card.hasAttribute('hidden'));
    const main = tab.el.querySelector('.settings-col.is-main');
    const side = tab.el.querySelector('.settings-col.is-side');
    assert.deepEqual(tab.el.children, [main, side, canvasMenu.el]);
    assert.deepEqual(main.children, [overviewSection.el, consumptionSection.el, stepsSection.el]);
    assert.deepEqual(side.children, [mountSection.el, cliSection.el, hoverSection.el]);
    assert.equal(cliSection.el.hasAttribute('hidden'), true);
    tab.refs.renderSettings({ enableCliStatusLine: true }, null, 'win32', { installed: true });
    assert.deepEqual(shown(), cards);

    const { capsulePreviewWidget, hoverPreviewHost, overviewPreviewHost, consumptionPreviewHost, stepTablePreview } = tab.refs;
    const previews = [
      testContext.mock.method(capsulePreviewWidget.refs, 'update'),
      testContext.mock.method(hoverPreviewHost, 'update'),
      testContext.mock.method(overviewPreviewHost, 'update'),
      testContext.mock.method(consumptionPreviewHost, 'render'),
      testContext.mock.method(stepTablePreview.refs, 'renderStepTable'),
    ];
    const refreshCounts = () => previews.map((preview) => preview.mock.callCount());
    const pauseOverview = testContext.mock.method(overviewPreviewHost, 'pauseTickers');
    const resumeOverview = testContext.mock.method(overviewPreviewHost, 'resumeTickers');
    const hideStepTip = testContext.mock.method(stepTablePreview.refs, 'hideTurnTip');
    const closeMenu = testContext.mock.method(canvasMenu, 'close');

    setWidth(1199);
    assert.equal(closeMenu.mock.callCount(), 1);
    assert.deepEqual(tab.el.children, [...cards, canvasMenu.el]);
    assert.deepEqual(shown(), [hoverSection.el]);
    assert.deepEqual(refreshCounts(), [0, 1, 0, 0, 0]);
    assert.equal(pauseOverview.mock.callCount(), 1);
    assert.equal(hideStepTip.mock.callCount(), 1);
    assert.equal(uiStore.getState().settingsStructureTab, 'hover');
    assert.equal(tab.refs.thirdNavBar.querySelector('[aria-selected="true"]').getAttribute('data-structure-tab'), 'hover');

    setWidth(1200);
    assert.equal(closeMenu.mock.callCount(), 2);
    assert.deepEqual(shown(), cards);
    assert.deepEqual(refreshCounts(), [1, 2, 1, 1, 1]);
    assert.equal(resumeOverview.mock.callCount(), 1);
    assert.equal(hideStepTip.mock.callCount(), 1);
  } finally {
    tab.destroy();
    uiStore.setState(previousUi, { sync: true });
  }
});
