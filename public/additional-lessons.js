async function renderAdditionalLessons() {
  if (!sessionToken || !['admin', 'leader'].includes(currentUser?.role)) return;
  const token = sessionToken;
  const content = document.getElementById('content');
  const panel = document.createElement('section');
  content.replaceChildren(panel);
  const active = () => panel.isConnected && currentPage === 'additional-lessons' && sessionToken === token;
  panel.className = 'bg-white rounded-xl shadow-md p-4 md:p-6';
  panel.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-3 mb-3">
      <h2 class="text-xl font-bold text-gray-800">追加レッスン管理</h2>
      <button class="rounded-lg border border-orange-300 text-orange-700 font-semibold px-4 py-2 hover:bg-orange-50 disabled:opacity-50" disabled>
        <i class="fas fa-sync-alt mr-2"></i>更新
      </button>
    </div>
    <p role="status" class="text-sm text-gray-600 mb-3">申込と予約を照合しています…</p>
    <div class="overflow-auto" style="max-height:68vh">
      <table class="w-full text-sm text-left text-gray-800 whitespace-nowrap" hidden>
        <thead class="sticky top-0 z-10 bg-orange-50 text-gray-700"><tr></tr></thead>
        <tbody class="divide-y divide-gray-200"></tbody>
      </table>
    </div>`;
  const refresh = panel.querySelector('button');
  const status = panel.querySelector('p');
  refresh.addEventListener('click', renderAdditionalLessons);
  const fields = ['生徒様氏名', '予約完了', 'レッスン実施済み', '申込日', '学籍番号', '追加レッスンの内容',
    '先生の希望', '追加レッスン日', '振込完了日', '追加レッスン期日', '担当Tutor', '担当Tutorへの連絡日'];
  const url = API_BASE + '/api/additional-lessons';
  try {
    const { data } = await axios.get(url);
    if (!active()) return;
    const { items, warning } = data;
    status.textContent = [items.length ? `${items.length}件 ・ 申込日の新しい順` : '申込はありません。',
      warning || '自動判定の条件を満たす場合、チェックを外しても次回の更新で再びオンになります。'].join('　');
    if (warning) status.classList.add('text-amber-700');
    if (!items.length) return;
    const table = panel.querySelector('table');
    for (const [i, label] of fields.entries()) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.className = 'px-3 py-3 text-xs ' + (i === 0 ? 'sticky left-0 bg-orange-50' : i < 3 ? 'text-center' : '');
      th.textContent = label;
      table.tHead.rows[0].append(th);
    }
    let saving = 0;
    for (const item of items) {
      const row = table.tBodies[0].insertRow();
      row.className = 'hover:bg-orange-50';
      const [date, name, ...rest] = item.cells;
      [name, null, null, date, ...rest].forEach((value, i) => {
        const td = row.insertCell();
        td.className = 'px-3 py-3';
        if (i === 0) td.className += ' sticky left-0 bg-white font-semibold';
        if (i === 5 || i === 6) td.className += ' whitespace-normal min-w-64 break-words';
        if (i !== 1 && i !== 2) {
          td.textContent = value || '—';
          return;
        }
        td.className += ' text-center';
        const field = i === 1 ? 'booked' : 'completed';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.className = 'w-5 h-5 cursor-pointer accent-orange-600 disabled:opacity-50';
        box.setAttribute('aria-label', `${name} ${date} ${fields[i]}`);
        box.checked = item[field];
        box.addEventListener('change', async () => {
          if (!active() || box.disabled) return;
          saving++;
          refresh.disabled = box.disabled = true;
          try {
            await axios.patch(`${url}/${item.key}/${field}/${box.checked}`);
          } catch {
            box.checked = !box.checked;
            if (active()) showNotification('チェックを保存できませんでした。更新してご確認ください。', 'error');
          } finally {
            box.disabled = false;
            refresh.disabled = --saving > 0;
          }
        });
        td.append(box);
      });
    }
    table.hidden = false;
  } catch (error) {
    if (active()) status.textContent = error.response?.data?.error || '取得できませんでした。更新してください。';
  } finally {
    refresh.disabled = false;
  }
}
