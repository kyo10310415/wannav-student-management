# Tutorポータルとの連携

中央管理の変更は独立して配備する。初期状態では旧受付を維持し、専用移行は起動時にも `npm run db:migrate` でも実行しない。

## 切替

1. 既存のDB移行、名簿、`booking_tutor_accounts`、ヘルパー依頼、報告元・ミッション、議事録が利用可能であることを確認する。中央とポータルの復旧点を確保し、未報告の予約一覧と集計値を保全する。
2. `TUTOR_PORTAL_MAINTENANCE=true`、`LESSON_AUTO_REPORT_ENABLED=false` を設定し全インスタンスで実行中の旧ジョブが終了したことを確認する。予約同期、報告書き込み、議事録生成、リマインドを保守時間中は止め、旧版のプロセスを切り離す。
3. 承認済み環境で中央DBの所有者が `psql -X -v ON_ERROR_STOP=1 -f src/db/tutor-portal.sql` を一度実行する。既存の日単位の一意制約と議事録索引は旧行だけの部分索引に置換し、行ID・参照・過去データを保持する。想定外の定義やロック競合時はトランザクションを取り消す。
4. ポータル側の `sql/central-read.sql` を適用し、専用読取ロールにスキーマの USAGE と `accounts`、`roster`、`slot_owners`、`lesson_reports` の SELECT のみを付与する。中央の書込ロールが所有者と異なる場合は専用スキーマ、トリガー参照先と `sync_lesson` の実行権限も個別に確認する。
5. `TUTOR_PORTAL_SCHEMA_READY=true`、`TUTOR_PORTAL_ENABLED=false` で新中央版を起動する。この間は双方の報告受付と旧AI・リマインドを停止する。初回は TUTOR_PORTAL_BACKFILL=true で予約シートから既存予約の担当未設定分のみを照合し、起動後は false に戻す。、対象期間の時刻と担当未照合を点検する。旧データの Tutor 名欄には生徒名が混在するため照合に使わない。カレンダーの検証済みメールと有効な社員アカウントの完全一致を使い、対象枠の受諾済み代講者を優先する。曖昧な代講・再同期できない枠は担当不明のままにする。移行前に消失した枠は復元できない。

```sql
SELECT lesson_date, count(*) AS slots,
       count(*) FILTER (WHERE employee_id IS NULL) AS unassigned,
       count(*) FILTER (WHERE lesson_time IS NULL) AS missing_time
FROM tutor_portal.slot_owners
WHERE lesson_date >= (now() AT TIME ZONE 'Asia/Tokyo')::date - 1
GROUP BY lesson_date ORDER BY lesson_date;
```

6. `TUTOR_PORTAL_URL` にポータルの HTTPS オリジンを設定する。`CENTRAL_API_TOKEN` と `PORTAL_STATUS_TOKEN` は互いに異なる32文字以上のランダムな専用値を両サービスに登録する。ブラウザー・Git・ログには含めない。失効時は送信を止め、両端を同時に交換する。
7. `TUTOR_PORTAL_SCHEMA_READY=true` を維持して `TUTOR_PORTAL_ENABLED=true` に切り替える。TUTOR_PORTAL_MAINTENANCE=false で中央の手動受付を再開する。同日複数の場合は時刻を選ぶ。同じ予約は順序を問わず手動を優先し、ポータル原本は受信台帳に残す。予約なしの場合は日単位で受け付ける。中央の報告一覧では admin が理由付きの訂正と申請の承認・却下を行う。旧日の報告が既にある日への送信は重複防止のため要確認とする。
8. 初回の予約別突合が終わった後に限り、別の変更として `git apply --check docs/retire-lesson-ai.patch`、`git apply docs/retire-lesson-ai.patch`、`npm test` を行う。毎時10分の登録、判定・再試行コード、専用設定とテストを撤去する。毎時00分の議事録、Drive認証、過去の報告元・証跡は維持する。旧版への復旧可能性が残る間は配備設定の停止値を保持する。

## 受信と検証

- 中央は `Authorization: Bearer` の専用認証で `POST /internal/tutor-portal/lesson-reports`、`POST /internal/tutor-portal/corrections`、`GET /internal/tutor-portal/reports/:reportId` を受け付ける。予約IDは `slot_id`。送信IDと内容の一致は再成功、不一致は409、入力異常は400、サービス異常は503となる。
- 報告を日時と予約で照合する。日時変更・再予約は別枠とし、変更前の枠にはリスケのみ受理する。審査のみは受信台帳に残し実施件数には含めない。ポータルの保存済み一覧を `GET /internal/tutor-portal/submissions?date=YYYY-MM-DD` で取得できない場合は誤通知防止のため送信しない。
- 同日複数の議事録はファイル名で日付と開始時刻（JST）が完全一致する単一の文字起こしだけを使う。候補がない場合はファイルを確認後、一括生成を使う。既存議事録の本文や履歴は報告訂正で削除しない。
- Node.js 22.23.5 で `npm ci` と `npm test` を使う。任意の閉域DBテストは `npm install --ignore-scripts --no-save --package-lock=false @electric-sql/pglite@0.6.4` を使い、`PGLITE_TEST_MODULE=@electric-sql/pglite` を設定して `node --test tests/tutor-portal.test.js` を実行する。接続先はメモリ内の合成データのみ。

## 障害時

ポータル側の外部送信を止め、キューと訂正履歴を保全する。中央の `TUTOR_PORTAL_ENABLED=false`、`TUTOR_PORTAL_SCHEMA_READY=true`、`TUTOR_PORTAL_MAINTENANCE=true`、`LESSON_AUTO_REPORT_ENABLED=false` で双方の受付を停止する。移行後のDBに旧版を接続すると日単位の UPSERT が成立しない。復旧点に戻す場合は切替後の書込を退避し、別環境で復元・突合してから判断する。新規データがあれば予約ID・報告ID・申請IDごとに照合し、同じIDで再送する。旧AIと旧フォームを同時に再開しない。
