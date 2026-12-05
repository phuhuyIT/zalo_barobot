import { ACTION_LABEL, applyRollup, rollupPerson } from '/rollup.js';

const state = {
  data: null,
  saved: '',
  datasetId: null,
  personId: null,
  view: 'summary',
  filter: 'all',
  query: '',
  timer: null,
  saving: false,
};

const $ = (id) => document.getElementById(id);
const app = $('app');

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function dataset() {
  return state.data?.datasets?.find((item) => item.id === state.datasetId) || null;
}

function people() {
  const current = dataset();
  if (!current) return [];
  const query = state.query.trim().toLocaleLowerCase('vi');
  return current.people.filter((person) => {
    const result = rollupPerson(person, current.required_actions);
    if (state.filter === 'incomplete' && result.done) return false;
    if (state.filter === 'needs_review' && person.review_status === 'confirmed') return false;
    if (state.filter === 'confirmed' && person.review_status !== 'confirmed') return false;
    if (!query) return true;
    const hay = `${person.display_name} ${person.id} ${person.notes || ''}`.toLocaleLowerCase('vi');
    return hay.includes(query);
  });
}

function person() {
  return dataset()?.people.find((item) => item.id === state.personId) || null;
}

function media(file) {
  return `/media/${[state.datasetId, ...file.split('/')].map(encodeURIComponent).join('/')}`;
}

function markDirty() {
  const text = JSON.stringify(state.data);
  const dirty = text !== state.saved;
  $('save-state').textContent = dirty ? 'Unsaved changes' : 'Saved';
  clearTimeout(state.timer);
  if (dirty) state.timer = setTimeout(save, 700);
}

function renderDatasets() {
  const host = $('datasets');
  host.innerHTML = (state.data?.datasets || []).map((item) => {
    const rows = item.people || [];
    const done = rows.filter((row) => rollupPerson(row, item.required_actions).done).length;
    const waiting = rows.filter((row) => row.review_status !== 'confirmed').length;
    return `<button type="button" data-dataset="${esc(item.id)}" class="${item.id === state.datasetId ? 'on' : ''}">
      ${esc(item.title || item.id)}
      <small>${done}/${rows.length} done · ${waiting} to review</small>
    </button>`;
  }).join('');
}

function actionCells(personRow, required) {
  const result = rollupPerson(personRow, required);
  return required.map((action) => {
    const ok = !result.missing.includes(action);
    return `<td><span class="pill ${ok ? 'done' : 'miss'}">${ok ? 'Yes' : 'Missing'}</span></td>`;
  }).join('');
}

function renderSummary(current) {
  const required = current.required_actions;
  const heads = required.map((action) => `<th>${esc(ACTION_LABEL[action] || action)}</th>`).join('');
  const rows = people().map((row) => {
    const result = rollupPerson(row, required);
    const review = row.review_status === 'confirmed' ? 'Confirmed' : 'Needs review';
    return `<tr class="click" data-open="${esc(row.id)}">
      <td><b>${esc(row.display_name || row.id)}</b><div class="meta">${esc(row.id)} · ${row.images?.length || 0} photo${row.images?.length === 1 ? '' : 's'}</div></td>
      ${actionCells(row, required)}
      <td>${result.done ? '<span class="pill done">Done</span>' : `<span class="pill miss">${esc(result.missing.map((action) => ACTION_LABEL[action] || action).join(', '))}</span>`}</td>
      <td><span class="pill ${row.review_status === 'confirmed' ? 'done' : 'wait'}">${review}</span></td>
    </tr>`;
  }).join('');
  app.innerHTML = `<div class="detail" style="max-height:none">
    <div class="card">
      <b>${esc(current.title)}</b>
      <div class="meta">Required: ${esc(required.map((action) => ACTION_LABEL[action] || action).join(', '))} · ${esc(current.post_kind)} post</div>
      <p>${esc(current.reference?.page || 'Page not set')} — ${esc(current.reference?.caption || 'Caption not set')}</p>
      <p class="meta">${esc(current.reference?.note || '')}</p>
    </div>
    <table>
      <thead><tr><th>Person</th>${heads}<th>Result</th><th>Review</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="6">No people match this filter.</td></tr>'}</tbody>
    </table>
  </div>`;
}

function choice(name, value, current, label) {
  return `<button type="button" data-set="${esc(name)}" data-value="${esc(value)}" class="${current === value ? 'on' : ''}">${esc(label)}</button>`;
}

function renderReview(current) {
  const rows = people();
  const selected = person();
  const list = rows.map((row) => {
    const result = rollupPerson(row, current.required_actions);
    const missing = result.done ? 'Done' : `Missing ${result.missing.map((action) => ACTION_LABEL[action] || action).join(', ')}`;
    return `<button type="button" class="person ${row.id === state.personId ? 'on' : ''}" data-open="${esc(row.id)}">
      <b>${esc(row.display_name || row.id)}</b>
      <div class="meta">${esc(missing)} · ${row.review_status === 'confirmed' ? 'Confirmed' : 'Needs review'}</div>
    </button>`;
  }).join('');
  app.innerHTML = `<div class="layout">
    <aside class="list">
      <input class="search" id="search" placeholder="Search name" value="${esc(state.query)}">
      ${list || '<p class="empty">No people match this filter.</p>'}
    </aside>
    <section class="detail">${selected ? renderPerson(current, selected) : '<p class="empty">Select a person.</p>'}</section>
  </div>`;
}

function renderPerson(current, row) {
  const result = rollupPerson(row, current.required_actions);
  const required = current.required_actions;
  const verdict = result.done
    ? '<span class="pill done">Done</span>'
    : `<span class="pill miss">Missing ${esc(result.missing.map((action) => ACTION_LABEL[action] || action).join(', '))}</span>`;
  const override = row.override
    ? required.map((action) => `<label class="check"><input type="checkbox" data-override="${esc(action)}" ${row.override[action] ? 'checked' : ''}> ${esc(ACTION_LABEL[action])}</label>`).join('')
    : '';
  const images = (row.images || []).map((image, index) => {
    const disagree = image.has_liked && (image.like_icon === 'gray-outline' || image.like_icon === 'not-visible');
    return `<article class="card shot" data-image="${index}">
      <figure><img src="${esc(media(image.file))}" alt="${esc(image.file)}" data-zoom="${esc(media(image.file))}"></figure>
      <div>
      <div class="meta">${esc(image.file)} · click the photo to enlarge</div>
      <div class="choice">
        ${choice(`role:${index}`, 'personal_profile', image.role, 'Personal profile')}
        ${choice(`role:${index}`, 'original_post', image.role, 'Original post')}
        ${choice(`role:${index}`, 'other', image.role, 'Other')}
      </div>
      <div class="row">
        <label class="check"><input type="checkbox" data-flag="is_same_post" data-index="${index}" ${image.is_same_post ? 'checked' : ''}> Same post</label>
        <label class="check"><input type="checkbox" data-flag="is_facebook_ui" data-index="${index}" ${image.is_facebook_ui ? 'checked' : ''}> Facebook</label>
        <label class="check"><input type="checkbox" data-flag="has_shared" data-index="${index}" ${image.has_shared ? 'checked' : ''}> Share screen</label>
        <label class="check"><input type="checkbox" data-flag="has_liked" data-index="${index}" ${image.has_liked ? 'checked' : ''}> Liked</label>
        <label class="check"><input type="checkbox" data-flag="has_commented" data-index="${index}" ${image.has_commented ? 'checked' : ''}> Commented</label>
        <label class="check"><input type="checkbox" data-flag="uncertain" data-index="${index}" ${image.uncertain ? 'checked' : ''}> Uncertain</label>
      </div>
      <label class="meta">Icon left of the count
        <select data-icon="${index}">
          ${['solid-blue', 'solid-red', 'gray-outline', 'not-visible', 'not-applicable'].map((icon) => `<option ${image.like_icon === icon ? 'selected' : ''}>${icon}</option>`).join('')}
        </select>
      </label>
      ${disagree ? '<p class="warn">Liked is on, but the left icon is not a filled blue thumb or red heart.</p>' : ''}
      <textarea data-evidence="${index}" rows="3">${esc(image.evidence || '')}</textarea>
      </div>
    </article>`;
  }).join('');
  return `<div class="card">
      <div class="row">
        <input class="name" data-name value="${esc(row.display_name || '')}">
        ${verdict}
        <span class="pill ${row.review_status === 'confirmed' ? 'done' : 'wait'}">${row.review_status === 'confirmed' ? 'Confirmed' : 'Needs review'}</span>
        <span class="meta">${esc(result.source === 'override' ? 'Hand result' : 'From the photos')}</span>
      </div>
      <div class="meta">${esc(row.id)} · ${esc(row.draft_source || 'draft')}</div>
      <div class="row" style="margin-top:10px">
        <button type="button" class="pager" data-confirm="${row.review_status === 'confirmed' ? 'needs_review' : 'confirmed'}">${row.review_status === 'confirmed' ? 'Mark needs review' : 'Confirm'}</button>
        <button type="button" class="pager" data-hand>${row.override ? 'Use the photo rules again' : 'Set the result by hand'}</button>
        <button type="button" class="pager" data-step="-1">Previous</button>
        <button type="button" class="pager" data-step="1">Next</button>
      </div>
      ${row.override ? `<div class="row" style="margin-top:8px">${override}</div>` : ''}
      <p class="meta">Notes</p>
      <textarea data-notes rows="2">${esc(row.notes || '')}</textarea>
    </div>
    <div class="card">
      <b>Reference post for this folder</b>
      <p class="meta">Page</p>
      <input data-ref="page" value="${esc(current.reference?.page || '')}">
      <p class="meta">Caption</p>
      <input data-ref="caption" value="${esc(current.reference?.caption || '')}">
      <p class="meta">Note</p>
      <textarea data-ref="note" rows="2">${esc(current.reference?.note || '')}</textarea>
    </div>
    <div class="images">${images || '<p class="empty">This person has no photos, so every required action is missing.</p>'}</div>`;
}

function render() {
  applyRollup(state.data);
  renderDatasets();
  document.querySelectorAll('.filters button').forEach((button) => {
    const on = button.dataset.view === state.view || button.dataset.filter === state.filter;
    button.classList.toggle('on', on);
  });
  const current = dataset();
  if (!current) {
    app.innerHTML = '<p class="empty">No annotations yet.</p>';
    return;
  }
  const list = current.people;
  if (!list.some((row) => row.id === state.personId)) state.personId = people()[0]?.id || list[0]?.id || null;
  const listScroll = document.querySelector('.list')?.scrollTop || 0;
  const detailScroll = document.querySelector('.detail')?.scrollTop || 0;
  if (state.view === 'summary') renderSummary(current);
  else renderReview(current);
  const nextList = document.querySelector('.list');
  const nextDetail = document.querySelector('.detail');
  if (nextList) nextList.scrollTop = listScroll;
  if (nextDetail) nextDetail.scrollTop = detailScroll;
}

async function load() {
  const response = await fetch('/api/annotations');
  if (!response.ok) throw new Error(await response.text());
  state.data = await response.json();
  applyRollup(state.data);
  state.saved = JSON.stringify(state.data);
  state.datasetId = state.data.datasets[0]?.id || null;
  state.personId = state.data.datasets[0]?.people[0]?.id || null;
  $('save-state').textContent = 'Saved';
  render();
}

async function save() {
  if (state.saving || !state.data) return;
  state.saving = true;
  $('save-state').textContent = 'Saving…';
  applyRollup(state.data);
  try {
    const response = await fetch('/api/annotations', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.data),
    });
    if (!response.ok) throw new Error(await response.text());
    const payload = await response.json();
    state.data.updated_at = payload.updated_at;
    state.saved = JSON.stringify(state.data);
    $('save-state').textContent = 'Saved';
  } catch (error) {
    $('save-state').textContent = `Save failed: ${error.message}`;
  } finally {
    state.saving = false;
  }
}

function step(delta) {
  const rows = people();
  const index = rows.findIndex((row) => row.id === state.personId);
  const next = rows[index + delta];
  if (next) state.personId = next.id;
}

function onClick(event) {
  const datasetButton = event.target.closest('[data-dataset]');
  if (datasetButton) {
    state.datasetId = datasetButton.dataset.dataset;
    state.personId = dataset()?.people[0]?.id || null;
    render();
    return;
  }
  const view = event.target.closest('[data-view]');
  if (view) {
    state.view = view.dataset.view;
    render();
    return;
  }
  const filter = event.target.closest('[data-filter]');
  if (filter) {
    state.filter = filter.dataset.filter;
    render();
    return;
  }
  const open = event.target.closest('[data-open]');
  if (open) {
    state.personId = open.dataset.open;
    state.view = 'review';
    render();
    return;
  }
  const zoom = event.target.closest('[data-zoom]');
  if (zoom) {
    const dialog = $('zoom');
    dialog.querySelector('img').src = zoom.dataset.zoom;
    dialog.showModal();
    return;
  }
  const set = event.target.closest('[data-set]');
  if (set) {
    const [key, index] = set.dataset.set.split(':');
    person().images[Number(index)][key] = set.dataset.value;
    markDirty();
    render();
    return;
  }
  if (event.target.closest('[data-confirm]')) {
    person().review_status = event.target.closest('[data-confirm]').dataset.confirm;
    markDirty();
    render();
    return;
  }
  if (event.target.closest('[data-hand]')) {
    const row = person();
    if (row.override) row.override = null;
    else {
      const result = rollupPerson(row, dataset().required_actions);
      row.override = Object.fromEntries(dataset().required_actions.map((action) => [action, !result.missing.includes(action)]));
    }
    markDirty();
    render();
    return;
  }
  if (event.target.closest('[data-step]')) {
    step(Number(event.target.closest('[data-step]').dataset.step));
    render();
  }
}

function onChange(event) {
  const flag = event.target.dataset.flag;
  if (flag) {
    person().images[Number(event.target.dataset.index)][flag] = event.target.checked;
    markDirty();
    render();
    return;
  }
  if (event.target.dataset.icon != null) {
    person().images[Number(event.target.dataset.icon)].like_icon = event.target.value;
    markDirty();
    render();
    return;
  }
  if (event.target.dataset.override) {
    person().override[event.target.dataset.override] = event.target.checked;
    markDirty();
    render();
  }
}

function onInput(event) {
  const row = person();
  if (!row || !dataset()) return;
  if (event.target.dataset.name != null) row.display_name = event.target.value;
  else if (event.target.dataset.notes != null) row.notes = event.target.value;
  else if (event.target.dataset.evidence != null) row.images[Number(event.target.dataset.evidence)].evidence = event.target.value;
  else if (event.target.dataset.ref) {
    dataset().reference = dataset().reference || {};
    dataset().reference[event.target.dataset.ref] = event.target.value;
  } else if (event.target.id === 'search') {
    state.query = event.target.value;
    const caret = event.target.selectionStart;
    render();
    const next = $('search');
    if (next) {
      next.focus();
      next.setSelectionRange(caret, caret);
    }
    return;
  } else return;
  markDirty();
}

document.body.addEventListener('click', onClick);
document.body.addEventListener('change', onChange);
document.body.addEventListener('input', onInput);
$('save').addEventListener('click', save);
$('zoom').addEventListener('click', () => $('zoom').close());
document.addEventListener('keydown', (event) => {
  if (event.target.matches('input, textarea, select')) return;
  if (event.key === 'j' || event.key === 'ArrowDown') {
    step(1);
    render();
  }
  if (event.key === 'k' || event.key === 'ArrowUp') {
    step(-1);
    render();
  }
});

load().catch((error) => {
  $('save-state').textContent = 'Could not load annotations';
  app.innerHTML = `<p class="empty">${esc(error.message)}</p>`;
});
