// Every request is intercepted. Fixtures never access CURV production.
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  let count = 0;
  const check = (value, message) => { assert.ok(value, message); count++; };
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      let session = { user: { id: 'owner', email: 'owner@local.test' } };
      const listeners = [];
      window.signOutFixture = () => { session = null; listeners.forEach(fn => fn('SIGNED_OUT', null)); };
      const product = (id, name, category, section, pick, sort) => ({
        id, name, category_id: category, category_section_id: section,
        category: { id: category, name: category, sort_order: category === 'coffee' ? 0 : 1 },
        is_curv_pick: pick, sort_order: sort, is_available: true, is_published: true,
        product_sizes: [{ id: id + '-size', label: 'Regular', price: 150, sort_order: 0 }]
      });
      window.fixture = {
        products: [
          product('a', 'Pick Alpha', 'coffee', 'espresso', true, 0),
          product('b', 'Pick Beta', 'coffee', 'espresso', true, 2),
          product('normal', 'Ordinary Coffee', 'coffee', 'espresso', false, 1),
          product('tea', 'Pick Tea', 'tea', null, true, 0),
          product('none', 'Pick No Section', 'coffee', null, true, 0),
          { ...product('archived', 'Archived Pick', 'coffee', 'espresso', true, 9), archived_at: '2026-01-01' }
        ], writes: [], fail: false, signOutOnWrite: false
      };
      const empty = new Proxy({}, { get: (_, key) => key === 'then' ? resolve => Promise.resolve({ data: [], error: null }).then(resolve) : () => empty });
      window.supabase = { createClient: () => ({
        channel: () => empty, removeChannel: async () => {},
        rpc: async () => ({ data: true, error: null }),
        auth: { getSession: async () => ({ data: { session } }), onAuthStateChange: fn => { listeners.push(fn); return {}; } },
        from: table => {
          let update = null;
          const filters = {};
          const q = new Proxy({}, { get: (_, key) => key === 'then' ? resolve => {
            let data = [];
            if (table === 'categories') data = ['coffee', 'tea'].map((id, index) => ({ id, name: id, sort_order: index, is_active: true }));
            if (table === 'category_sections') data = filters.category_id === 'coffee'
              ? [{ id: 'espresso', name: 'Espresso', category_id: 'coffee', sort_order: 0, is_active: true }] : [];
            if (table === 'products') {
              if (!update) data = structuredClone(fixture.products);
              else {
                fixture.writes.push({ table, update, filters: { ...filters } });
                if (fixture.fail) return Promise.resolve({ data: null, error: { message: 'Fixture rejection' } }).then(resolve);
                const row = fixture.products.find(row => Object.entries(filters).every(([key, value]) => (row[key] ?? null) === value));
                if (row) Object.assign(row, update);
                data = row ? { id: row.id } : null;
                if (fixture.signOutOnWrite) signOutFixture();
              }
            }
            return Promise.resolve({ data, error: null }).then(resolve);
          } : (...args) => {
            if (key === 'update') update = args[0];
            if (key === 'eq' || key === 'is') filters[args[0]] = args[1];
            return q;
          } });
          return q;
        }
      }) };
    });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === 'https://curv.test' && ['/admin/menu-manager.html', '/admin/admin.js', '/admin/admin.css'].includes(url.pathname)) {
        return route.fulfill({ path: path.join(root, url.pathname.slice(1)) });
      }
      return route.abort();
    });
    await page.goto('https://curv.test/admin/menu-manager.html');
    await page.waitForFunction(() => document.querySelectorAll('.product-preview-card').length === 5);
    const section = page.locator('[data-product-section-filter]');
    const category = page.locator('[data-product-filter-list]');
    const cards = () => page.locator('.product-preview-card h3').allTextContents();
    await section.selectOption('__curv_picks__');
    check((await cards()).length === 4, 'all-category filter shows only current picks');
    check(!(await cards()).includes('Ordinary Coffee'), 'ordinary item excluded');
    check(await page.locator('[data-rename-selected-section]').isDisabled(), 'virtual collection cannot be renamed');
    check(await page.locator('[data-delete-selected-section]').isDisabled(), 'virtual collection cannot be deleted');
    await category.selectOption('coffee');
    await section.selectOption('__curv_picks__');
    check((await cards()).length === 3, 'picks combine with category filter');
    check(await page.locator('[data-rename-selected-section]').isDisabled(), 'collection stays protected within category');
    await page.locator('[data-product-status-filter]').selectOption('draft');
    check((await cards()).length === 0, 'status filter combines with picks');
    await page.locator('[data-product-status-filter]').selectOption('all');
    await section.selectOption('espresso');
    check((await cards()).includes('Ordinary Coffee'), 'ordinary section filtering preserved');
    check(await page.evaluate(() => fixture.writes.length === 0), 'filtering never writes');

    await page.locator('[data-menu-manager-view-tab="display-order"]').first().click({ force: true });
    const toggle = page.locator('[data-collapsible-target="display-order-content"]');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    const scope = page.locator('[data-display-order-collection]');
    const orderCategory = page.locator('[data-display-order-category]');
    const orderSection = page.locator('[data-display-order-section]');
    const names = () => page.locator('.display-order-name').allTextContents();
    await scope.selectOption('picks');
    check(await page.locator('[data-save-display-order]').isDisabled(), 'no category cannot save');
    await orderCategory.selectOption('coffee');
    await orderSection.selectOption('espresso');
    check((await names()).join('|') === 'Pick Alpha|Pick Beta', 'organizer restricts products to selected picks and section');
    check((await page.locator('[data-display-order-status]').textContent()).includes('shared'), 'shared ordering explained');
    await page.getByRole('button', { name: 'Move Pick Beta up', exact: true }).click();
    check((await names())[0] === 'Pick Beta', 'move changes local draft');
    check(await page.evaluate(() => fixture.writes.length === 0), 'draft remains local');
    page.once('dialog', dialog => dialog.dismiss());
    await scope.selectOption('all');
    check(await scope.inputValue() === 'picks' && (await names())[0] === 'Pick Beta', 'cancel scope switch preserves unsaved order');
    await page.evaluate(() => { fixture.fail = true; });
    await page.locator('[data-save-display-order]').click();
    await page.waitForFunction(() => document.querySelector('[data-display-order-status]').textContent.includes('Unable to save'));
    check((await names())[0] === 'Pick Beta', 'save failure preserves draft');
    check(!(await page.locator('[data-save-display-order]').isDisabled()), 'save failure permits retry');
    await page.evaluate(() => { fixture.fail = false; fixture.writes = []; });
    await page.locator('[data-save-display-order]').click();
    await page.waitForFunction(() => document.querySelector('[data-display-order-status]').textContent.startsWith('Display order saved'));
    check(await page.evaluate(() => fixture.writes.length === 2 && fixture.writes.every(w =>
      Object.keys(w.update).join() === 'sort_order' && w.filters.is_curv_pick === true && w.filters.category_id === 'coffee' && w.filters.category_section_id === 'espresso'
    )), 'save only updates sort order of scoped picks');
    check(await page.evaluate(() => fixture.products.find(p => p.id === 'normal').sort_order === 1), 'non-pick untouched');
    check(await page.evaluate(() => fixture.products.every(p => p.product_sizes[0].price === 150)), 'prices preserved');
    check(await page.locator('[data-save-display-order]').isDisabled(), 'saved draft clean');
    await orderSection.selectOption('__none__');
    check((await names()).join() === 'Pick No Section', 'no-section picks supported');
    await orderCategory.selectOption('tea');
    await orderSection.selectOption('__none__');
    check((await names()).join() === 'Pick Tea', 'picks from another category supported');
    await orderCategory.selectOption('coffee');
    await orderSection.selectOption('espresso');
    await scope.selectOption('all');
    check((await names()).includes('Ordinary Coffee'), 'all-items organizer unchanged');
    await scope.selectOption('picks');
    for (const width of [320, 390, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      check(await page.locator('.display-order-controls').evaluate(el => el.scrollWidth <= el.clientWidth), 'controls fit ' + width);
    }
    await page.getByRole('button', { name: 'Move Pick Alpha up', exact: true }).click();
    await page.evaluate(() => { fixture.writes = []; fixture.signOutOnWrite = true; });
    await page.locator('[data-save-display-order]').click();
    await page.waitForFunction(() => document.querySelector('[data-product-status]').textContent === 'Locked');
    check(await page.evaluate(() => fixture.writes.length === 1), 'signout stops remaining writes');
    check(await scope.isDisabled(), 'signout locks new control');
    check(await page.locator('.display-order-row').count() === 0, 'signout clears order draft');
    check(errors.length === 0, errors.join('\n'));
    console.log('Menu Manager CURV Picks: ' + count + ' assertions passed');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
