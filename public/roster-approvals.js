async function renderRosterApprovals() {
  if (currentUser?.role !== 'admin') return;
  const url = API_BASE + '/api/roster-approvals';
  const token = sessionToken;
  const fields = {name:'氏名',character_name:'キャラクター名',youtube_channel_id:'YouTubeチャンネルID',
    x_account_id:'X ID',start_month:'レッスン開始月',contract_plan:'契約プラン',status:'ステータス',homeroom_tutor:'担当Tutor'};
  const labels = {pending:'承認待ち',held:'保留',automatic:'自動反映',approved:'承認済み',rejected:'却下'};
  const tabs = {pending:'承認待ち',held:'保留',history:'処理履歴'};
  const date = value => value ? new Date(value).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'}) : '未実行';
  const root = document.createElement('section');
  document.getElementById('content').replaceChildren(root);
  const valid = () => root.isConnected && sessionToken===token && currentUser?.role==='admin';
  root.className='bg-white shadow-md rounded-xl p-4 md:p-6';
  root.innerHTML=`
    <div class="flex justify-between items-start gap-4 flex-wrap">
      <div><h2 class="font-bold text-2xl text-gray-900">名簿の変更承認</h2>
      <p class="text-gray-500 text-sm mt-2" data-checked></p></div>
      <button class="rounded-lg border border-gray-300 px-4 py-2 font-semibold hover:bg-gray-50" data-sync>顧客管理と再照合</button>
    </div>
    <p class="mt-4 text-sm text-gray-700">既存の生徒の担当Tutor・契約プラン・ステータスは、空欄への変更も含めて照合時に自動反映します。氏名・キャラクター名・YouTube・X・開始月も空欄以外は自動反映します。新規登録とキャラクター名・YouTube・X・開始月の削除には承認が必要です。氏名が空欄の場合は保留します。</p>
    <div class="flex flex-wrap justify-between items-center gap-3 border-b mt-5 pb-2">
      <div data-tabs class="flex gap-2 flex-wrap"></div>
      <input type="search" class="border rounded-lg px-3 py-2 w-full sm:w-64" placeholder="氏名・学籍番号で検索" aria-label="氏名・学籍番号で検索">
    </div>
    <p role="status" class="py-3 text-sm"></p><div data-list></div>`;
  const el = selector=>root.querySelector(selector);
  const list=el('[data-list]'), status=el('[role=status]'), search=el('input');
  let items=[], tab='pending', busy=false;
  function message(text,error=false) {
    status.textContent=text;
    status.className='py-3 text-sm '+(error?'text-red-700':'text-gray-600');
  }
  function draw() {
    const group = item=>Object.hasOwn(tabs,item.state)?item.state:'history';
    el('[data-tabs]').innerHTML=Object.entries(tabs).map(([key,title])=>
      `<button data-tab="${key}" aria-pressed="${tab===key}" class="rounded-lg px-3 py-2 font-semibold ${tab===key?'bg-orange-100 text-orange-900':'text-gray-600 hover:bg-gray-100'}">${title} ${items.filter(i=>group(i)===key).length}</button>`).join('');
    const word=search.value.trim().replace(/\s/g,'').toLowerCase();
    const rows=items.filter(item=>group(item)===tab && (item.name+item.student_id).replace(/\s/g,'').toLowerCase().includes(word));
    const value=v=>v ? escapeHtml(v) : '<span class="text-gray-500">空欄</span>';
    const content=rows.map(item=>{
      const keys=Object.keys(fields).filter(key=>Object.hasOwn(item.diff,key));
      const changes=keys.map(key=>`<tr class="border-t">
        <th scope="row" class="p-2 text-left font-medium w-1/4">${fields[key]}</th>
        <td class="p-2 text-gray-600">${item.kind==='new'?'未登録':value(item.diff[key].before)}</td>
        <td class="p-2 font-semibold bg-blue-50">${value(item.diff[key].after)}</td></tr>`).join('');
      return `<article class="border-b py-5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-lg font-semibold">${escapeHtml(item.name)||'氏名未設定'} <span class="text-sm text-gray-600">${escapeHtml(item.student_id)}</span></h3>
          <span class="text-sm text-gray-600">${item.kind==='new'?'新規登録 ・ ':''}${labels[item.state]}　${date(item.decided_at||item.detected_at)}${item.decided_by?'　管理者ID '+Number(item.decided_by):''}</span>
        </div>
        ${item.reason?`<p class="text-amber-900 mt-2">${escapeHtml(item.reason)}</p>`:''}
        ${changes?`<table class="mt-3 table-fixed w-full text-sm break-words"><thead class="text-left text-gray-600">
          <tr><th class="w-1/4 p-2">項目</th><th class="p-2">${tab==='history'?'変更前':'WannaV'}</th><th class="p-2">顧客管理</th></tr>
          </thead><tbody>${changes}</tbody></table>`:''}
        ${item.state==='pending'?`
          ${item.diff.start_month?.after===null?'<p class="text-red-700 mt-3">承認すると開始月を削除し、継続月数を0に戻します。</p>':''}
          <div class="flex justify-end gap-3 mt-4">
            <button data-action="reject" data-id="${item.id}" class="px-4 py-2 border rounded-lg hover:bg-gray-50">却下</button>
            <button data-action="approve" data-id="${item.id}" class="px-5 py-2 bg-blue-700 text-white rounded-lg hover:bg-blue-800">承認して反映</button>
          </div>`:''}
      </article>`;
    }).join('');
    list.innerHTML=(tab==='history'?'<p class="text-sm text-gray-500">直近200件の処理を表示します。</p>':'')+
      (content||`<p class="py-12 text-center text-gray-500">${word?'検索条件に一致する生徒はいません':tabs[tab]+'はありません'}</p>`);
    root.querySelectorAll('button').forEach(b=>{b.disabled=busy;});
  }
  async function load(path='',success='') {
    if (busy || !valid()) return;
    busy=true;
    root.querySelectorAll('button').forEach(b=>{b.disabled=true;});
    message(path?'照合しています…':'一覧を読み込んでいます…');
    let completed=false;
    try {
      if (path) {
        await axios.post(url+path);
        completed=true;
        if (!valid()) return;
        if (path==='/sync'||path.endsWith('/approve')) {
          const response=await axios.get(API_BASE+'/api/students');
          if (!valid()) return;
          students=response.data.data;
          cachedNotionUrls=Object.create(null);
          for (const s of students) if (s.notion_url) cachedNotionUrls[s.student_id]=s.notion_url;
        }
      }
      const {data}=await axios.get(url);
      if (!valid()) return;
      items=data.items;
      el('[data-checked]').textContent='最終照合　'+date(data.checked)+'（日本時間）　毎時0分に自動照合';
      message(success);
      busy=false;
      draw();
    } catch (error) {
      if (!valid()) return;
      busy=false;
      items=[];
      list.replaceChildren();
      el('[data-tabs]').replaceChildren();
      message(completed?'処理は完了しました。最新の表示を読み込めませんでした。':error.response?.data?.error||'読み込みに失敗しました。処理結果を再確認してください。',true);
      const retry=document.createElement('button');
      retry.className='border rounded px-3 py-2';
      retry.textContent='一覧を再読み込み';
      retry.onclick=()=>load();
      list.append(retry);
      el('[data-sync]').disabled=false;
    }
  }
  search.oninput=()=>{if(!busy)draw();};
  root.onclick=event=>{
    const button=event.target.closest('button');
    if (!button||!valid()||busy) return;
    const {action,id}=button.dataset;
    if (button.dataset.tab) { tab=button.dataset.tab; draw(); }
    if (button.hasAttribute('data-sync')) return load('/sync','再照合しました。');
    if (!action) return;
    const item=items.find(i=>String(i.id)===id&&i.state==='pending');
    if (!item) return;
    const approve=action==='approve';
    const prompt=approve?'表示された変更をまとめて反映します。予約案内や集計にも影響します。':'この変更を却下します。同じ内容は再申請されません。';
    if (confirm(item.name+'（'+item.student_id+'）\n'+prompt+'\nよろしいですか？'))
      return load('/'+id+'/'+action,approve?'承認して反映しました。':'却下しました。');
  };
  await load();
}
