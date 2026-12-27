// Use only in the private test project. Do not log response bodies or credentials.
function prepareRosterCheck() {
  const props = PropertiesService.getScriptProperties();
  const token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  props.setProperty('TEMP_ROSTER_TOKEN', token);
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,token);
  console.log(digest.map(n => ('0'+(n&255).toString(16)).slice(-2)).join(''));
}

function checkRoster() {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('TEMP_ROSTER_TOKEN');
  const url = props.getProperty('ROSTER_TEST_ORIGIN');
  if (!/^https:\/\/wannav-roster-check-[a-z0-9-]+\.onrender\.com$/.test(url) || !token)
    throw Error('Check settings');
  const read = path => {
    const r = UrlFetchApp.fetch(url+'/integrations/roster/v1/'+path,{
      headers:{Authorization:'Bearer '+token},followRedirects:false,muteHttpExceptions:true
    });
    if (r.getResponseCode()!==200) throw Error('HTTP '+r.getResponseCode());
    const obj=JSON.parse(r.getContentText());
    if (obj.version!==1) throw Error('Unexpected response');
    return obj;
  };
  const emails = new Set(read('calendar').emails);
  const assignments = read('assignments').employees;
  const book=SpreadsheetApp.openById('1nwaXDkbkUX1FWlqGO4_Ph3_I9SkidXyx4KnviwlSeR8');
  const staff=book.getSheetByName('Tutorデータ').getRange('B2:G').getValues();
  const students=book.getSheetByName('生徒データ').getRange('B2:G').getValues();
  const names=new Map();
  let calendarDiff=0, assignmentDiff=0;
  const n=emails.size;
  for (const row of staff) {
    if (!row[0]) continue;
    if (!emails.delete(String(row[3]).trim().toLowerCase())) calendarDiff++;
    if (row[5]) names.set(row[5],row[0]);
  }
  for (const row of students)
    if (row[0] && (names.get(row[5])||'')!==(assignments[row[0]]||'')) assignmentDiff++;
  console.log(JSON.stringify({calendars:n,calendarDiff:calendarDiff+emails.size,
    assigned:Object.keys(assignments).length,assignmentDiff}));
}
