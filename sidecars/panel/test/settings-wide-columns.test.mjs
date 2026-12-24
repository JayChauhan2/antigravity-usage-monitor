import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDom } from './mock-dom.mjs';
import { h } from '../src/core/domPatch.js';
import { uiStore } from '../src/store/uiStore.js';
import { SettingsStructureTab } from '../src/views/settings/SettingsStructureTab.js';
import { SettingsView } from '../src/views/SettingsView.js';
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

test('SettingsStructureTab wide: keeps focused single-section vertical stack without splitting cards', (testContext) => {
  setupWideDom(testContext);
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
    assert.deepEqual(tab.el.children, [...cards, canvasMenu.el]);
    assert.deepEqual(shown(), [hoverSection.el]);
    assert.equal(hoverSection.refs.bodyEl.classList.contains('has-split-layout'), false);
    assert.equal(tab.refs.thirdNavBar.querySelector('[aria-selected="true"]').getAttribute('data-structure-tab'), 'hover');

    uiStore.setState({ settingsStructureTab: 'overview' }, { sync: true });
    assert.deepEqual(shown(), [overviewSection.el]);
  } finally {
    tab.destroy();
    uiStore.setState(previousUi, { sync: true });
  }
});

test('SettingsView side rail switches primary tabs and nested structure/sessions sub-items cleanly', (testContext) => {
  setupWideDom(testContext);
  const previousUi = uiStore.getState();
  uiStore.setState(
    { activeView: 'settings', settingsSubTab: 'general', settingsStructureTab: 'mount', monitorVisible: true },
    { sync: true }
  );
  const view = SettingsView();
  try {
    const rail = view.refs.sideRailNav;
    const primaryBtn = (key) => rail.querySelector(`[data-rail-tab="${key}"]`);
    const subBtn = (group, sub) =>
      rail.querySelector(`[data-rail-group="${group}"][data-rail-sub="${sub}"]`);

    assert.equal(primaryBtn('general').classList.contains('is-active'), true);
    assert.equal(subBtn('structure', 'overview').parentNode.hasAttribute('hidden'), true);

    primaryBtn('structure').dispatchEvent({ type: 'click' });
    assert.equal(uiStore.getState().settingsSubTab, 'structure');
    assert.equal(subBtn('structure', 'overview').parentNode.hasAttribute('hidden'), false);
    assert.equal(subBtn('structure', 'mount').classList.contains('is-active'), true);

    subBtn('structure', 'overview').dispatchEvent({ type: 'click' });
    assert.equal(uiStore.getState().settingsStructureTab, 'overview');
    assert.equal(subBtn('structure', 'overview').classList.contains('is-active'), true);

    subBtn('sessions', 'migrate').dispatchEvent({ type: 'click' });
    assert.equal(uiStore.getState().settingsSubTab, 'sessions');
    assert.equal(view.refs.sessionsTab.refs.getActiveMode(), 'migrate');
    assert.equal(subBtn('sessions', 'migrate').classList.contains('is-active'), true);
  } finally {
    view.destroy();
    uiStore.setState(previousUi, { sync: true });
  }
});
