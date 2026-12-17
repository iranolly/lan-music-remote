'use strict';

// 搜索框清除按钮：使用界面统一的单色线条叉号，替代浏览器自带的彩色清除图标。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, PAIR_CODE } = require('./mobile-remote-ux-fixture');
const { findEdgeBinary, launchEdgeCdp } = require('./edge-cdp-helper');

test('搜索框清除按钮：自定义单色叉号只在有内容时出现，点击清空并保持输入焦点', { timeout: 30000 }, async (t) => {
  if (!findEdgeBinary()) { t.skip('Microsoft Edge not found on this host'); return; }
  const fixture = await createFixture().start();
  let browser = null;
  try {
    browser = await launchEdgeCdp(fixture.url, { touch: true });
    await browser.waitFor("!document.getElementById('pair').hidden");
    await browser.evalJs(`(() => {
      document.getElementById('code').value = '${PAIR_CODE}';
      document.getElementById('pairBtn').click();
    })()`);
    await browser.waitFor("document.getElementById('pair').hidden && document.getElementById('song').textContent === '海风信号（模拟曲目）'");
    await browser.setViewport(390, 844, true);

    const initial = await browser.evalJs(`(() => {
      const q = document.getElementById('q');
      const btn = document.getElementById('searchClear');
      const r = btn.getBoundingClientRect();
      return {
        hidden: btn.hidden,
        display: getComputedStyle(btn).display,
        w: r.width, h: r.height,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      };
    })()`);
    assert.equal(initial.hidden, true);

    await browser.evalJs(`(() => {
      const q = document.getElementById('q');
      q.value = '海风';
      q.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const shown = await browser.evalJs(`(() => {
      const btn = document.getElementById('searchClear');
      const svg = btn.querySelector('svg');
      const r = btn.getBoundingClientRect();
      const cs = getComputedStyle(btn);
      const input = document.getElementById('q').getBoundingClientRect();
      return {
        hidden: btn.hidden,
        w: r.width, h: r.height,
        left: r.left, right: r.right, top: r.top, bottom: r.bottom,
        inputRight: input.right, inputLeft: input.left, inputTop: input.top, inputBottom: input.bottom,
        bg: cs.backgroundColor,
        color: cs.color,
        svg: Boolean(svg),
        stroke: svg ? svg.getAttribute('stroke') : '',
        fill: svg ? svg.getAttribute('fill') : '',
        paths: svg ? svg.querySelectorAll('path').length : 0,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      };
    })()`);
    assert.equal(shown.hidden, false);
    assert.ok(shown.w >= 44 && shown.h >= 44, `清除按钮触控尺寸不足：${JSON.stringify(shown)}`);
    assert.equal(shown.bg, 'rgba(0, 0, 0, 0)', '清除按钮不应使用彩色底');
    assert.equal(shown.svg, true);
    assert.equal(shown.stroke, 'currentColor');
    assert.equal(shown.fill, 'none');
    assert.equal(shown.paths, 2, '应使用统一的 Lucide 叉号');
    assert.ok(shown.left >= 0 && shown.inputRight >= shown.right, JSON.stringify(shown));
    assert.ok(shown.top >= shown.inputTop - 1 && shown.bottom <= shown.inputBottom + 1);
    assert.ok(shown.scrollWidth <= shown.clientWidth);

    // 点击叉号清空输入，按钮收起，输入框保持焦点。
    await browser.evalJs("document.getElementById('searchClear').click()");
    const cleared = await browser.evalJs(`(() => ({
      value: document.getElementById('q').value,
      hidden: document.getElementById('searchClear').hidden,
      focused: document.activeElement === document.getElementById('q')
    }))()`);
    assert.equal(cleared.value, '');
    assert.equal(cleared.hidden, true);
    assert.equal(cleared.focused, true);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
});
