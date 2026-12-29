# 名簿同期の切替・復旧手順

この手順は切替準備用。切替前に現行のDB、アプリのリリース、GASの版・トリガー・プロパティ、予約シートの復旧点を記録する。テストでは本番への書き込みとDiscord送信を無効にした隔離環境を使う。

## 1. 承認済み名簿の準備

- リポジトリ外で保管する原本357名のCSVを ROSTER_STUDENT_HOLDS_CSV、研修中TutorのCSVを ROSTER_TUTOR_HOLDS_CSV に指定する。承認済みJSONを ROSTER_CUTOVER_FILE、承認時に別途記録したファイル全体のSHA-256を ROSTER_CUTOVER_SHA256 に指定する。両方未設定なら従来の357名保留が有効。片方だけ、改変、対象の増減はエラーになる。
- 最新スナップショットのJSONに students（生徒全列、lesson_start_date は日付文字列）、customers（名簿APIの配列）、links（roster_student_links 全行）を格納する。連携履歴が未導入なら空配列を使う。顧客管理APIと同じ ROSTER_CUSTOMER_ORIGIN を設定する。
- 次のコマンドで新しいファイルに照合済みのコピーを作る。個人情報を含むので入力・出力とも共有先とGitから除外する。

```sh
node scripts/prepare-roster-copy.js /private/snapshot.json /private/staged.json
```

- rows を新しい作業用名簿、archived を別番号の退避履歴、links を残す連携履歴として扱う。start_month は照合用の派生列で、DBには lesson_start_date を使用する。コマンドはDBを更新しない。元の生徒行を一括削除しない。別番号を参照する予約・報告・引継ぎ・通知履歴と外部キーを再点検し、参照先が残る場合は切替を保留する。移行先DBで既存の他テーブル、主キー、連番、連携外の列、通知済み履歴が保持されることを確認する。
- 初回だけ承認済みの空欄補完を適用する。以後の定期同期で上書きしない。3名の契約未確定者はプラン空欄で保留。既存の独立した保留や新たな顧客ID・氏名・プランの差異は個別確認する。承認済み3名の休会月数は開始月より前の部分を控除対象から外す。
- src/db/direct-roster.sql と引継ぎ用スキーマの適用状態を確認する。承認済み引継ぎ7名、予約補正34件、送信保留を [引継ぎ検証手順](reviewed-handover-preview.md) と scripts/check-roster-cutover.js で再点検する。

### スキーマ準備

node scripts/prepare-roster-schema.js /private/roster-70.sql でSQLだけを生成する。接続先DBを指定する機能はない。履歴60〜63に欠番があっても既存オブジェクトがあるため、未適用分の一括実行や履歴の補記は行わない。最新バージョン69、名簿用3テーブル未作成のDBコピーで検証する。70と名簿用3テーブルは同一トランザクションで構築し、引継ぎ先未解決・件数差異では中止する。作成後に履歴と引継ぎ先を確認し、7件の追加引継ぎは別途処理する。

## 2. 認証

顧客管理は WANNAV_CUSTOMER_READ と WANNAV_REVIEW_READ、社内資料は WANNAV_TUTOR_READ を使う。用途ごとに独立したランダム値を用意し、受信側は各接頭辞に _SHA256 と _UNTIL（期限をUTCで指定）、WannaV側は _TOKEN を設定する。ROSTER_DOCS_ORIGIN と ROSTER_CUSTOMER_ORIGIN はHTTPSオリジンのみ。恒常運用でも失効期限を設け、期限前の更新担当と更新日を記録する。

WannaVのカレンダー用は ROSTER_CALENDAR、担当一覧用は ROSTER_ASSIGNMENTS を使う。WannaV側には _SHA256 と _UNTIL を、各GASのスクリプトプロパティには _TOKEN を設定する。生の値はシート、コード、ログに残さない。更新中は該当トリガーを停止し、旧キー拒否・新キー成功を確認後に再開する。設定不足や期限切れの404、認証不一致の401、取得失敗の503では既存データを保持する。

## 3. 切替の順序

1. 二重起動を避けるため同期と通知を止める。差分が出ていれば最新データでコピーを作り直す。未送信・送信済みの境界時刻と対象日を記録する。
2. 移行先で ROSTER_DIRECT_SYNC=true、EXTENSION_REVIEW_SOURCE=internal、BOOKING_HANDOVER_BY_MONTH=true を設定する。BOOKING_NOTIFICATION_HOLDS と REVIEWED_LESSONS_FILE を確認する。学生名簿・Tutor名簿の旧キャッシュを廃止しても、進捗・支払い・評価・延長・休会のシートは維持する。
3. 名簿同期を2回実施する。未承認の差異、再同期の変更、復活した別番号、保留中の通知先があれば中断する。通常・PROのリンクを実際の宛先に送らず照合する。
4. カレンダーGASは gas-calendar-sync-FINAL.js の syncLessonsIncrementalFixed、補助データ側は docs/gas-cache-full-modified.gs の syncAllData を使う。既存トリガーを複製しない。検証用シートで先に実行し、カレンダー・担当一覧、同期メタ情報、定期予約の日時、取消、重複を照合する。所属生面談・所属生MTGは集計に残し、前日通知には含めない。
5. 本番の表示と通知は別々に切り替える。表示の確認後に通知先・先生・人数・履歴を再点検し、次の予定分から通知を有効にする。過去分を自動で再送しない。

## 4. 復旧

異常時は通知と同期を停止し、差分・処理時刻・送信履歴を保存する。旧アプリ・GAS・接続先・プロパティへ戻す。新しい形式の予約IDと旧形式を混在させない。切替後の報告・予約・送信済み記録を失わないよう、変更分を照合してから必要な行だけ復旧する。Notionが既に利用できない場合は最終正常スナップショットで参照を継続し、復旧確認まで同期と通知を止める。不要な認証を失効し、旧キーでの拒否を確認する。顧客管理の正式補正は独立した変更のため、WannaVの復旧時に巻き戻さない。
