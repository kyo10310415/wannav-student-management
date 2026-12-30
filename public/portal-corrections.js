// Loaded only after the portal cutover. Keep form values out of HTML attributes.
globalThis.portalCorrections = (() => {
  const endpoint = API_BASE + '/api/tutor-portal/corrections';
  const visible = () => !!sessionToken && currentUser?.role === 'admin' && currentPage === 'lesson-reports';
  const fields = ['lesson_result','lesson_number','pro_curriculum','pro_text_number','mission_submission'];
  const reports = new Map();
  const describe = row => fields.map(k=>row[k]).filter(Boolean).join(' ／ ');
  const actionButton = (label,click) => {
    const button = document.createElement('button');
    button.className = 'border rounded px-3 py-1 mr-2 text-sm hover:bg-gray-100';
    button.textContent = label;
    button.addEventListener('click',click);
    return button;
  };
  let request = 0;
  async function load() {
    const root = document.getElementById('portal-corrections');
    const token = sessionToken, number = ++request;
    reports.clear();
    if (!root || !visible()) return;
    const current = () => visible() && token === sessionToken && number === request && root.isConnected;
    root.textContent = '訂正申請を確認中…';
    try {
      const {data} = await axios.get(endpoint);
      if (!current()) return;
      root.replaceChildren();
      for (const entry of data.requests) {
        const before = entry.before_value;
        const card = document.createElement('section');
        card.className = 'mb-3 p-4 bg-white border-l-4 border-orange-500 rounded';
        for (const line of [
          '訂正申請　'+before.student_id+'　'+before.lesson_date+' '+(entry.lesson_time||''),
          '申請者　'+entry.requested_by+'　理由　'+entry.reason,
          '変更前　'+describe(before),
          '変更後　'+describe({...before,...entry.changes})
        ]) {
          const p = document.createElement('p');
          p.className = 'mb-2 text-sm break-all';
          p.textContent = line;
          card.append(p);
        }
        for (const [action,label] of [['approve','承認して訂正'],['reject','却下']]) {
          card.append(actionButton(label,()=>{
            if (current()) openDialog({action,request_id:entry.request_id},label);
          }));
        }
        root.append(card);
      }
    } catch {
      if (current()) root.textContent = '訂正申請を取得できません。再検索してください。';
    }
  }
  function openDialog(payload,label) {
    const token = sessionToken;
    const dialog = document.createElement('dialog');
    dialog.className = 'rounded-xl p-6 shadow-lg w-96 max-w-full';
    const form = document.createElement('form');
    const heading = document.createElement('h2');
    heading.textContent = label;
    heading.className = 'font-bold text-lg mb-4';
    form.append(heading);
    const addField = (title,initial,options) => {
      const wrapper = document.createElement('label');
      wrapper.textContent = title;
      wrapper.className = 'block text-sm mb-3';
      const control = document.createElement(options ? 'select' : 'input');
      if (options) for (const option of options) control.add(new Option(option||'変更なし',option));
      control.value = initial ?? '';
      control.className = 'block w-full border p-2 rounded mt-1';
      wrapper.append(control);
      form.append(wrapper);
      return control;
    };
    const controls = {};
    if (payload.action==='correct') {
      const row = payload.expected;
      controls.lesson_result = addField('実施結果',row.lesson_result,['実施済み','無断キャンセル','生徒様都合でリスケ','Tutor都合でリスケ']);
      controls.lesson_number = addField('教材番号または「PROプラン」',row.lesson_number);
      controls.pro_curriculum = addField('Proカリキュラム',row.pro_curriculum);
      controls.pro_text_number = addField('Proテキスト番号',row.pro_text_number);
      controls.mission_submission = addField('ミッション',row.mission_submission,['','提出済み','未提出','ミッションなし']);
    }
    const reason = addField('理由（必須）','');
    reason.required = true;
    reason.maxLength = 1000;
    const cancel = actionButton('キャンセル',()=>dialog.close());
    cancel.type = 'button';
    const save = document.createElement('button');
    save.type = 'submit';
    save.textContent = label;
    save.className = 'bg-blue-600 text-white rounded px-4 py-2 disabled:opacity-50';
    const feedback = document.createElement('p');
    feedback.setAttribute('role','alert');
    form.append(cancel,save,feedback);
    form.addEventListener('submit',async e=>{
      e.preventDefault();
      if (!visible() || token!==sessionToken || save.disabled) return;
      if (!reason.value.trim()) return reason.focus();
      save.disabled = true;
      if (payload.action==='correct') {
        payload.changes = {};
        for (const [k,input] of Object.entries(controls)) if (input.value.trim()) payload.changes[k]=input.value.trim();
      }
      try {
        await axios.post(endpoint,{...payload,reason:reason.value.trim()});
        dialog.close();
        if (visible() && token===sessionToken) await searchLessonReports(reportCurrentPage);
      } catch {
        feedback.textContent = '保存できませんでした。内容と処理状況を再確認してください。';
        save.disabled = false;
      }
    });
    dialog.append(form);
    dialog.addEventListener('close',()=>dialog.remove(),{once:true});
    document.body.append(dialog);
    dialog.showModal();
  }
  document.addEventListener('click',event=>{
    const button = event.target.closest?.('button[data-correct-report]');
    if (!button || !visible() || !document.getElementById('lesson-reports-results')?.contains(button)) return;
    const id = Number(button.dataset.correctReport);
    const row = reports.get(id);
    if (row) openDialog({id,action:'correct',expected:row},'報告を訂正');
  });
  function button(report) {
    if (!visible() || !Number.isSafeInteger(report.id)) return '';
    reports.set(report.id,Object.fromEntries(fields.map(k=>[k,report[k]??null])));
    return ' <button class="text-blue-700 underline" data-correct-report="'+report.id+'">訂正</button>';
  }
  return { load, button };
})();
