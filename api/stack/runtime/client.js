'use strict'

const byId = id => document.getElementById(id)
const number = new Intl.NumberFormat('fa-IR', { maximumFractionDigits: 12 })
const collator = new Intl.Collator('fa-IR', { numeric: true, sensitivity: 'base' })
const decimal = value => String(value)
  .replace(/[۰-۹]/g, digit => '۰۱۲۳۴۵۶۷۸۹'.indexOf(digit))
  .replace(/[٠-٩]/g, digit => '٠١٢٣٤٥٦٧٨٩'.indexOf(digit))
  .replace(/٫/g, '.').replace(/−/g, '-')
const normalize = value => decimal(value).toLocaleLowerCase('fa-IR')
  .replace(/ي/g, 'ی').replace(/ك/g, 'ک').replace(/[\s\u200c\u064b-\u065f]/g, '')

let state, registering = false, busy = false, currentId = null, toastTimer
const filterFields = []
const fields = new Map()
const editor = byId('editor')
const deletion = byId('deletion')

function element(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function icon(id) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  const use = document.createElementNS(ns, 'use')
  svg.setAttribute('aria-hidden', 'true')
  use.setAttribute('href', '#' + id)
  svg.append(use)
  return svg
}

function toast(message) {
  clearTimeout(toastTimer)
  byId('toast').textContent = message
  if (message) toastTimer = setTimeout(() => toast(''), 3500)
}

function show(id) {
  for (const main of document.querySelectorAll('main')) main.hidden = main.id !== id
}

async function request(path, body) {
  let response, result
  try {
    response = await fetch('./api/' + path, {
      method: body ? 'POST' : 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    })
    result = await response.json()
  } catch {
    throw new Error('ارتباط برقرار نشد. اتصال خود را بررسی کنید و دوباره تلاش کنید.')
  }
  if (!response.ok || result?.error) {
    const error = new Error(result?.error || 'درخواست انجام نشد. دوباره تلاش کنید.')
    error.status = response.status
    throw error
  }
  return result
}

async function refresh(message = '') {
  byId('retry').hidden = true
  byId('load-status').textContent = 'کمی صبر کنید…'
  try {
    const next = await request('state')
    const initialize = !state?.user || state.user.name !== next.user?.name ||
      JSON.stringify(state.spec) !== JSON.stringify(next.spec)
    state = next
    const { spec, user } = state
    document.title = spec.title
    if (user) {
      if (initialize) configure(spec, user)
      renderMetrics()
      renderRecords()
      show('workspace')
      if (message) byId('list-title').focus({ preventScroll: true })
    } else {
      byId('intro-title').textContent = spec.title
      byId('intro-description').textContent = spec.description
      byId('auth').reset()
      setAuthMode(false)
      show('guest')
    }
    toast(message)
  } catch {
    state = null
    byId('load-status').textContent = 'دریافت اطلاعات ممکن نشد. اتصال خود را بررسی کنید.'
    byId('retry').hidden = false
    show('loading')
  }
}

function clearWorkspace() {
  editor.close()
  deletion.close()
  for (const id of ['records', 'metrics', 'fields', 'filters', 'username', 'delete-message']) byId(id).replaceChildren()
  fields.clear()
  filterFields.length = 0
  byId('search').value = ''
  currentId = null
  state = null
  show('loading')
}

async function submit(path, body, button, errorId, message) {
  if (busy) return
  busy = true
  button.disabled = true
  button.setAttribute('aria-busy', 'true')
  if (errorId) byId(errorId).textContent = ''
  try {
    await request(path, body)
    if (path === 'logout') clearWorkspace()
    editor.close()
    deletion.close()
    if (path === 'save') resetFilters()
    await refresh(message)
  } catch (error) {
    if (error.status === 401 && state?.user) {
      clearWorkspace()
      await refresh('لطفاً دوباره وارد حساب خود شوید.')
    } else if (errorId) byId(errorId).textContent = error.message
    else toast(error.message)
  } finally {
    busy = false
    button.disabled = false
    button.removeAttribute('aria-busy')
  }
}

function revealPassword(visible) {
  byId('password').type = visible ? 'text' : 'password'
  byId('reveal').setAttribute('aria-pressed', String(visible))
}

function setAuthMode(create) {
  if (busy && !byId('guest').hidden) return
  registering = create
  byId('login').setAttribute('aria-pressed', String(!create))
  byId('register').setAttribute('aria-pressed', String(create))
  byId('auth-heading').textContent = create ? 'حساب خود را بسازید' : 'خوش آمدید'
  byId('auth-submit').querySelector('span').textContent = create ? 'ساخت حساب' : 'ورود به حساب'
  byId('password').autocomplete = create ? 'new-password' : 'current-password'
  byId('password').value = ''
  revealPassword(false)
  byId('name-help').hidden = byId('password-help').hidden = !create
  byId('auth-error').textContent = ''
}

byId('retry').onclick = () => refresh()
byId('login').onclick = () => setAuthMode(false)
byId('register').onclick = () => setAuthMode(true)
byId('reveal').onclick = () => revealPassword(byId('password').type === 'password')
byId('auth').onsubmit = event => {
  event.preventDefault()
  const name = byId('name').value.trim()
  const password = byId('password').value
  if (!/^[\p{L}\p{Nd}_-]{3,32}$/u.test(name.normalize('NFKC'))) {
    byId('auth-error').textContent = 'نام کاربری باید ۳ تا ۳۲ نویسه باشد. از حروف، اعداد، خط تیره یا زیرخط استفاده کنید.'
    byId('name').focus()
    return
  }
  byId('password').value = ''
  revealPassword(false)
  submit(registering ? 'register' : 'login', { name, password }, byId('auth-submit'), 'auth-error', '')
}
byId('logout').onclick = () => submit('logout', {}, byId('logout'), null, 'از حساب خارج شدید.')

function filter(key, label, options) {
  const wrapper = element('label', '', label)
  const select = element('select')
  select.id = 'filter-' + key
  select.add(new Option('همه', ''))
  for (const [value, text] of options) select.add(new Option(text, value))
  select.onchange = renderRecords
  wrapper.append(select)
  byId('filters').append(wrapper)
  filterFields.push({ key, select })
}

function configure(spec, user) {
  byId('brand').textContent = spec.title
  byId('username').textContent = user.name
  byId('list-title').textContent = spec.plural
  byId('description').textContent = spec.description
  byId('add-item').querySelector('span').textContent = 'افزودن ' + spec.singular
  byId('search').placeholder = 'جست‌وجو در ' + spec.plural
  byId('filters').replaceChildren()
  byId('filters').hidden = true
  byId('toggle-filters').setAttribute('aria-expanded', 'false')
  byId('columns').replaceChildren()
  byId('fields').replaceChildren()
  document.querySelector('.collection').dataset.columns = spec.fields.length
  filterFields.length = 0
  fields.clear()
  const sort = byId('sort')
  sort.length = 3
  sort.value = 'new'
  filter(null, 'زمان ثبت', [['today', 'امروز'], ['week', '۷ روز اخیر'], ['month', '۳۰ روز اخیر']])
  for (const field of spec.fields) {
    const { key, label, type, options } = field
    byId('columns').append(element('span', '', label))
    if (type === 'select') filter(key, label, options.map(value => [value, value]))
    if (type === 'checkbox') filter(key, label, [['true', 'بله'], ['false', 'خیر']])
    if (type === 'number' || type === 'date') {
      sort.add(new Option(label + (type === 'date' ? '، قدیمی‌تر' : '، کم به زیاد'), 'asc-' + key))
      sort.add(new Option(label + (type === 'date' ? '، تازه‌تر' : '، زیاد به کم'), 'desc-' + key))
    }
    createField(field)
  }
  resetFilters()
}

function renderMetrics() {
  const metrics = state.metrics.map(metric => {
    const card = element('div', 'metric')
    const amount = element('p')
    amount.append(element('bdi', '', number.format(metric.value)))
    if (metric.unit) amount.append(element('span', '', metric.unit))
    card.append(element('h2', '', metric.label), amount)
    return card
  })
  byId('metrics').replaceChildren(...metrics)
}

function matches(item, filters) {
  return filters.every(({key, select}) => {
    if (key !== null) return String(item.data[key]) === select.value
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    start.setDate(start.getDate() - ({ today: 0, week: 6, month: 29 })[select.value])
    return item.created >= start.getTime()
  })
}

function ordered(a, b) {
  const sort = byId('sort').value
  if (sort === 'new') return b.created - a.created
  if (sort === 'old') return a.created - b.created
  if (sort === 'title') return collator.compare(a.data.title, b.data.title)
  const split = sort.indexOf('-')
  const key = sort.slice(split + 1)
  const left = a.data[key], right = b.data[key]
  const blank = value => value === '' || value == null
  if (blank(left) || blank(right)) return Number(blank(left)) - Number(blank(right))
  return (left < right ? -1 : left > right ? 1 : 0) * (sort.startsWith('asc-') ? 1 : -1)
}

function display(field, value) {
  if (value === '' || value == null) return '—'
  if (field.type === 'checkbox') return value ? 'بله' : 'خیر'
  if (field.type === 'number') return number.format(value)
  return value
}

function rowButton(item, edit) {
  const title = (edit ? 'ویرایش ' : 'حذف ') + item.data.title
  const button = element('button', edit ? 'icon edit-item' : 'icon delete-item')
  button.title = title
  button.setAttribute('aria-label', title)
  button.append(icon(edit ? 'pencil' : 'bin'))
  button.onclick = () => edit ? openEditor(item) : confirmDelete(item)
  return button
}

function record(item) {
  const row = element('li', 'record')
  row.dataset.id = item.id
  for (const field of state.spec.fields) {
    const value = item.data[field.key]
    const cell = element('div', 'cell')
    cell.dataset.key = field.key
    const text = element('bdi', field.type, display(field, value))
    if (field.type === 'checkbox' && value) text.prepend(icon('check'))
    cell.append(element('span', 'cell-label', field.label), text)
    row.append(cell)
  }
  const actions = element('div', 'row-actions')
  actions.append(rowButton(item, true), rowButton(item, false))
  row.append(actions)
  return row
}

function renderRecords() {
  const { items, spec } = state
  const query = normalize(byId('search').value)
  const active = filterFields.filter(({select}) => select.value)
  const filtered = Boolean(query || active.length)
  const visible = items.filter(item => matches(item, active) && (!query || spec.fields.some(field => {
    const value = item.data[field.key]
    return normalize(value ?? '').includes(query) || normalize(display(field, value)).includes(query)
  }))).sort(ordered)
  byId('filter-count').hidden = !active.length
  byId('filter-count').textContent = number.format(active.length)
  byId('clear').hidden = !filtered
  byId('count').textContent = filtered
    ? number.format(visible.length) + ' از ' + number.format(items.length) + ' مورد'
    : number.format(items.length) + ' مورد'
  byId('columns').hidden = !visible.length
  byId('records').replaceChildren(...visible.map(record))
  byId('empty').hidden = !!visible.length
  if (!visible.length) {
    byId('empty-title').textContent = filtered ? 'نتیجه‌ای پیدا نشد' : 'هنوز موردی ثبت نشده'
    byId('empty-copy').textContent = filtered ? 'عبارت دیگری را جست‌وجو کنید یا فیلترها را بردارید.' :
      'برای شروع، اولین ' + spec.singular + ' را اضافه کنید.'
    byId('empty-action').textContent = filtered ? 'نمایش همه' : 'افزودن ' + spec.singular
    byId('empty-action').onclick = filtered ? clearFilters : () => openEditor()
  }
}

function resetFilters() {
  byId('search').value = ''
  for (const {select} of filterFields) select.value = ''
}

function clearFilters() {
  resetFilters()
  renderRecords()
  byId('search').focus()
}

byId('sort').onchange = renderRecords
byId('search').oninput = renderRecords
byId('clear').onclick = clearFilters
byId('toggle-filters').onclick = () => {
  const panel = byId('filters')
  panel.hidden = !panel.hidden
  byId('toggle-filters').setAttribute('aria-expanded', String(!panel.hidden))
}

function createField(field) {
  const { type, label, key, required } = field
  const wrapper = element('label', type === 'checkbox' ? 'checkbox-field' : '')
  const input = element(type === 'select' ? 'select' : 'input')
  input.id = 'field-' + key
  input.name = input.id
  if (type === 'select') {
    input.add(new Option('انتخاب کنید', ''))
    for (const value of field.options) input.add(new Option(value, value))
  } else if (type === 'number') {
    input.inputMode = 'decimal'
    input.dir = 'ltr'
    const hints = []
    if (field.min != null) hints.push('حداقل ' + number.format(field.min))
    if (field.max != null) hints.push('حداکثر ' + number.format(field.max))
    input.placeholder = hints.join('، ')
  } else {
    input.type = type
    if (type === 'text') {
      input.dir = 'auto'
      input.maxLength = 180
    }
  }
  input.required = Boolean(required && type !== 'checkbox')
  input.oninput = () => input.setCustomValidity('')
  const caption = element('span', '', label)
  if (!required && type !== 'checkbox') caption.append(element('small', '', ' (اختیاری)'))
  if (type === 'checkbox') wrapper.append(input, caption)
  else wrapper.append(caption, input)
  fields.set(key, input)
  byId('fields').append(wrapper)
}

function openEditor(item) {
  if (busy) return
  currentId = item?.id ?? null
  byId('editor-heading').textContent = (item ? 'ویرایش ' : 'افزودن ') + state.spec.singular
  byId('editor-error').textContent = ''
  for (const [key, input] of fields) {
    const value = item?.data[key]
    input.setCustomValidity('')
    if (input.type === 'checkbox') input.checked = value === true
    else input.value = value ?? ''
  }
  editor.showModal()
  fields.get('title').focus()
}

function readValue(field) {
  const input = fields.get(field.key)
  if (field.type === 'checkbox') return input.checked
  if (field.type === 'select') return input.value
  const raw = input.value.trim()
  if (!raw && field.required) input.setCustomValidity('این بخش را کامل کنید.')
  if (field.type !== 'number') return raw
  if (!raw) return null
  const value = decimal(raw)
  const parsed = Number(value.replace(/[,٬]/g, ''))
  if (!/^[+-]?(?:(?:\d{1,3}(?:[,٬]\d{3})+|\d+)(?:\.\d*)?|\.\d+)$/.test(value) || !Number.isFinite(parsed)) {
    input.setCustomValidity('یک عدد معتبر وارد کنید.')
  } else if (field.min != null && parsed < field.min) {
    input.setCustomValidity('حداقل مقدار ' + number.format(field.min) + ' است.')
  } else if (field.max != null && parsed > field.max) {
    input.setCustomValidity('حداکثر مقدار ' + number.format(field.max) + ' است.')
  }
  return parsed
}

byId('add-item').onclick = () => openEditor()
byId('editor-form').onsubmit = event => {
  event.preventDefault()
  const data = Object.fromEntries(state.spec.fields.map(field => [field.key, readValue(field)]))
  if (!event.currentTarget.reportValidity()) return
  const body = currentId === null ? { data } : { id: currentId, data }
  submit('save', body, byId('save'), 'editor-error', 'تغییرات ذخیره شد.')
}

function confirmDelete(item) {
  if (busy) return
  currentId = item.id
  byId('delete-heading').textContent = 'حذف ' + state.spec.singular
  byId('delete-message').textContent = '«' + item.data.title + '» حذف شود؟ این کار برگشت‌پذیر نیست.'
  byId('delete-error').textContent = ''
  deletion.showModal()
}

byId('delete-form').onsubmit = event => {
  event.preventDefault()
  submit('delete', { id: currentId }, byId('confirm-delete'), 'delete-error', 'مورد انتخاب‌شده حذف شد.')
}
for (const button of document.querySelectorAll('[data-close]')) {
  button.onclick = () => { if (!busy) button.closest('dialog').close() }
}
for (const dialog of [editor, deletion]) {
  dialog.oncancel = event => { if (busy) event.preventDefault() }
}
refresh()
