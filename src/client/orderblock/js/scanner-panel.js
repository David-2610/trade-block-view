'use strict';
// Loaded on first use, outside the stage's render cycle.
window.openScanner = function (feed) {
  let panel = document.getElementById('obRanges');
  if (panel) { panel.showModal(); return; }
  panel = document.createElement('dialog');
  panel.id = 'obRanges';
  panel.setAttribute('aria-label', 'Stock filters');
  const units = { 'Absolute quantity': 1, 'Thousands (K)': 1000, 'Lakhs (L)': 100000, 'Crores (Cr)': 10000000 };
  const specs = [
    ['volume', 'Volume Filter', 'shares', 0],
    ['price', 'Price Filter', '₹'],
    ['value', 'Traded Value Filter', '₹', 1],
    ['spread', 'Maximum bid–ask spread', '% of midpoint'],
    ['depth', 'Minimum market depth', 'shares at each best quote'],
  ];
  panel.innerHTML = '<form><button type="button" aria-label="Close filters" style="float:right">×</button><strong>Stock filters</strong><output></output><div class="ranges"></div>' +
    '<small>Value uses reported turnover or an estimate from session volume × quoted VWAP. Spread and depth require valid two-sided quotes. Missing or stale readings are excluded from active ranges.</small>' +
    '<small>RVOL compares cumulative volume with 3–20 prior sessions in the same five-minute interval, or at close.</small>' +
    '<footer><button type="button" id="obReset">Reset Filters</button><button type="submit">Apply Filters</button></footer></form>';
  document.body.appendChild(panel);
  const form = panel.querySelector('form');
  form.querySelector('button').onclick = () => panel.remove();
  const saved = feed.preferences || {};
  if (document.body.classList.contains('stacked')) {
    const group = document.createElement('div');
    for (const [key, id] of [['sector', 'obSecSel'], ['sort', 'obSortSel']]) {
      const select = document.getElementById(id).cloneNode(true);
      select.removeAttribute('id');
      select.value = feed.filter[key];
      select.onchange = () => feed.load({ [key]: select.value });
      group.appendChild(select);
    }
    panel.querySelector('output').after(group);
  }
  const controls = specs.map(([key, title, unit, start]) => {
    const row = document.createElement('div');
    row.className = 'ob-range';
    const field = (i, label) => (key === 'spread' && !i || key === 'depth' && i) ? '' :
      '<label>' + label + ' ' + unit + '<input type="number" min="0" step="any" placeholder="Any" data-index="' + i + '" aria-label="' + title + ' ' + label + '"></label>';
    row.innerHTML = '<label><input type="checkbox"> ' + title + '</label><div>' +
      field(0, 'Min') + field(1, 'Max') + (start == null ? '' :
      '<label>Unit<select aria-label="' + title + ' unit">' + Object.entries(units).slice(start)
        .map(([label, n]) => '<option value="' + n + '">' + label + '</option>').join('') + '</select></label>') + '</div>';
    panel.querySelector('.ranges').appendChild(row);
    const toggle = row.querySelector('input');
    const inputs = [...row.querySelectorAll('[data-index]')];
    const select = row.querySelector('select');
    const sync = () => {
      row.lastElementChild.hidden = !toggle.checked;
      for (const input of inputs) { input.disabled = !toggle.checked; input.setCustomValidity(''); }
    };
    toggle.checked = !!saved[key];
    if (saved[key]) {
      if (select) select.value = String(saved[key].unit);
      for (const input of inputs) input.value = saved[key].values[input.dataset.index] ?? '';
    }
    toggle.onchange = sync;
    row.oninput = () => inputs.forEach(i => i.setCustomValidity(''));
    sync();
    return { key, toggle, inputs, select, sync };
  });
  panel.update = () => { panel.querySelector('output').textContent = feed.summary || ''; };
  panel.update();
  function commit(preferences, filters) {
    const changed = JSON.stringify(feed.filters) !== JSON.stringify(filters);
    feed.preferences = preferences;
    feed.filters = filters;
    try { localStorage.setItem('ob_scanner_v1', JSON.stringify({preferences, filters})); } catch {}
    panel.close(); panel.remove();
    if (changed) feed.load({ filters });
  }
  form.onsubmit = e => {
    e.preventDefault();
    const preferences = {}, filters = {};
    for (const { key, toggle, inputs, select } of controls) {
      if (!toggle.checked) continue;
      const values = [null, null], unit = Number(select?.value || 1);
      for (const input of inputs) if (input.value !== '') values[input.dataset.index] = input.valueAsNumber;
      const pair = values.map(v => v == null ? null : Number((v * unit).toPrecision(15)));
      const [min, max] = pair;
      const problem = pair.every(v => v == null) ? 'Enter at least one bound.' :
        pair.some(v => v != null && !Number.isFinite(v)) ? 'Value is too large.' :
        min != null && max != null && min > max ? 'Minimum cannot exceed maximum.' : '';
      if (problem) { inputs[0].setCustomValidity(problem); inputs[0].reportValidity(); return; }
      preferences[key] = { values, unit };
      filters[key] = pair;
    }
    commit(preferences, filters);
  };
  panel.querySelector('#obReset').onclick = () => {
    form.reset();
    for (const control of controls) control.sync();
    commit({}, {});
  };
  panel.oncancel = () => panel.remove();
  panel.showModal();
};
