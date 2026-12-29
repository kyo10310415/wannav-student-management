# 名簿同期の切替・復旧手順

この手順は切替準備用。切替前に現行のDB、アプリのリリース、GASの版・トリガー・プロパティ、予約シートの復旧点を記録する。テストでは本番への書き込みとDiscord送信を無効にした隔離環境を使う。

## 通常運用

ROSTER_DIRECT_SYNC=true の間は開始日APIをWannaVの名簿、延長審査を顧客管理APIに固定する。同期が重なった場合、後続の定期処理は更新せず already-running を記録する。

移行70・保留設定・引継ぎ経路を確認後、ROSTER_INSTALL=completed、BOOKING_HANDOVER_BY_MONTH=true の状態で BOOKING_DELIVERY_PAUSED=false にすると定期配信を再開する。TUTOR_UNRESERVED_ON の指定は停止中に限り有効。再停止は BOOKING_DELIVERY_PAUSED=true とし、単日許可も不要なら TUTOR_UNRESERVED_ON を空にする。

同じDiscordユーザーIDまたはチャンネルが別の学籍番号にもある場合は、該当する予約案内・追加レッスン案内・前日Discord通知を見送る。月次の案内とリマインドでは、通常とPROの予約URLが同一の場合、通常プランへの送信を見送る（確認済みのPROフォームはPROプランにのみ使用）。修正後の次回配信で再判定し、過去分は自動再送しない。

## 1. 承認済み名簿の準備

- リポジトリ外で保管する原本357名のCSVを ROSTER_STUDENT_HOLDS_CSV、研修中TutorのCSVを ROSTER_TUTOR_HOLDS_CSV に指定する。承認済みJSONを ROSTER_CUTOVER_FILE、承認時に別途記録したファイル全体のSHA-256を ROSTER_CUTOVER_SHA256 に指定する。両方未設定なら従来の357名保留が有効。片方だけ、改変、対象の増減はエラーになる。
- 最新スナップショットのJSONに students（生徒全列、lesson_start_date は日付文字列）、customers（名簿APIの配列）、links（roster_student_links 全行）を格納する。連携履歴が未導入なら空配列を使う。顧客管理APIと同じ ROSTER_CUSTOMER_ORIGIN を設定する。
- 次のコマンドで新しいファイルに照合済みのコピーを作る。個人情報を含むので入力・出力とも共有先とGitから除外する。

```sh
node scripts/prepare-roster-copy.js /private/snapshot.json /private/staged.json
```

- rows を新しい作業用名簿、archived を別番号の退避履歴、links を残す連携履歴として扱う。start_month は照合用の派生列で、DBには lesson_start_date を使用する。コマンドはDBを更新しない。元の生徒行を一括削除しない。別番号を参照する予約・報告・引継ぎ・通知履歴と外部キーを再点検し、関連履歴を保持したまま別番号を除外できることを確認するまで切替を保留する。移行先DBで既存の他テーブル、主キー、連番、連携外の列、通知済み履歴が保持されることを確認する。
- 初回だけ承認済みの空欄補完を適用する。以後の定期同期で上書きしない。3名の契約未確定者はプラン空欄で保留。既存の独立した保留や新たな顧客ID・氏名・プランの差異は個別確認する。承認済み3名の休会月数は開始月より前の部分を控除対象から外す。
- src/db/direct-roster.sql と引継ぎ用スキーマの適用状態を確認する。照合ファイル第2版（version 2）で承認済み引継ぎ7名、番号補正5件、前日通知限定29件、予約単位の保留1件、生徒単位の保留2名を [引継ぎ検証手順](reviewed-handover-preview.md) と scripts/check-roster-cutover.js で再点検する。REVIEWED_LESSONS_FILE にはこの版が参照する35件のファイルを指定する。

### スキーマ準備

node scripts/prepare-roster-schema.js /private/roster-70.sql でSQLだけを生成する。接続先DBを指定する機能はない。履歴60〜63に欠番があっても既存オブジェクトがあるため、未適用分の一括実行や履歴の補記は行わない。最新バージョン69、名簿用3テーブル未作成のDBコピーで検証する。70と名簿用3テーブルは同一トランザクションで構築し、引継ぎ先未解決・件数差異では中止する。作成後に履歴と引継ぎ先を確認し、7件の追加引継ぎは別途処理する。

### 別番号と関連履歴を保持する隔離試験

1. 本番とは独立した復元可能なDBコピーで実施する。アプリ・通知・同期は停止する。元の生徒行は別番号も含めて全件残し、rows の変更分だけを反映する。archived の行は削除・統合・採番変更しない。履歴の件数と内容を表別に記録する。
2. 上記の承認ファイル・照合値・原本CSVを指定し、`node scripts/prepare-roster-aliases.js /private/aliases.sql` で専用SQLを新規生成する。学籍番号を含むためGitには入れない。
3. スキーマ構築後の隔離コピーでのみ、スーパーユーザー権限・BYPASSRLSを持たないテーブル所有者で、同一セッションに `SET wannav.isolated_copy='on'` を設定して生成SQLを実行する。本人情報・既存ポリシー・キーの型が想定と違えば中止する。自動マイグレーションには含めない。
4. public の student_id 列を持つ全テーブルで所有者にも行単位の制限を適用する。VQは内部IDで照合する。別番号2件とその関連行は通常の一覧・集計・送信待ちから隠れる。正規番号、他の生徒、学籍番号なしの記録は残す。追加テーブルや外部データ源は別途点検する。
5. アプリの接続権限で別番号0件、正規番号2件、承認済み保留、予約通知対象を照合する。制限を受けない隔離DB管理者で元行・関連履歴の全件一致を確認する。通常接続のエクスポートを全件バックアップとみなさない。完全バックアップ・復元確認ができなければ切替を保留する。失敗時は隔離コピーを準備前の復旧点から再作成する。

予約シートを直接読む前日通知でも別番号を除外する。BOOKING_HANDOVER_BY_MONTH を有効にし、同期・通知の両方で同一の承認ファイル、照合値、保留原本を指定する。補正後の学籍番号で除外を判定する。設定を片方だけ指定した場合や照合値が異なる場合は処理を中止する。

## 2. 認証

### 本番アプリ専用の切替

隔離試験の行制限SQLは本番に適用しない。BOOKING_DELIVERY_PAUSED=true を先に反映し、対象生徒への案内・リマインド、Tutor未予約者一覧、前日Discordとメール配信を停止する。毎月15日の確認、追加レッスン入金案内は既存の設定を維持する。

停止中にTutor向け未予約者一覧だけを1日限定で許可する場合は、BOOKING_DELIVERY_PAUSED=true と BOOKING_HANDOVER_BY_MONTH=true を維持し、TUTOR_UNRESERVED_ON に日本時間の対象日を YYYY-MM-DD で指定する。対象は6日・11日・25日・30日（2月は末日）。Discord全体が無効なら実行しない。対象日の17時より前にデプロイし、起動ログの「Unreserved only scheduled」と「Booking and daily reminders paused」を両方確認する。指定日以外の実行や遡及送信は行わない。送信結果は tutor_booking_notifications の scheduled_on と sent_at で確認する。次回の許可がない限り設定は空に戻せる。

承認ファイル一式は学生番号・研修中社員番号の必要列、承認JSON、予約JSON、引継ぎ7件、保留2名を含むJSONをgzip圧縮してBase64でROSTER_PART_0から順に分割保存する。圧縮前のROSTER_RELEASE_SHA256およびROSTER_CUTOVER_SHA256を照合する。初回のみROSTER_INSTALL=approved-70と下記の切替フラグを指定する。起動時に69を確認し、70・引継ぎ・名簿・初回同期を同一トランザクションで反映する。元の変更対象列はpublic.roster_before_70に退避する。反映済みの場合は初回処理を再実行しない。

WannaVの接続だけがwannav_active,publicの順で参照する。元テーブルの列変更時は対応するビューの再作成を検証する。復旧時は同期・通知を止め、元のアプリと接続先に戻し、退避内容と変更後のデータを照合する。別途承認があるまで配信停止を維持する。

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

## 切替後の担当補正

移行70適用済みで予約配信停止中に限り、承認済みの組を ROSTER_INSTALL=tutor-pair:<学籍番号>:<従業員ID> で指定する。対象は引継ぎも送信保留もない担当未設定のアクティブなエントリープラン生徒と、照合名が未設定のごう先生。生徒の担当をかずは先生、Tutorの照合名をごうにする。起動処理は両方の結果を確認して一括確定し、不一致時はロールバックする。再実行時に両方反映済みなら更新しない。確認後は ROSTER_INSTALL=completed に戻し、配信停止は維持する。
