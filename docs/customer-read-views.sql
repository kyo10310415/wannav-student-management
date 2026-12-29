-- Proposed projections for the customer DB. Not an application migration.
-- Grant the comparison role SELECT on wannav_roster only. Keep review access separate.
CREATE VIEW wannav_roster AS
SELECT id AS customer_id, notion_page_id,
  properties->>'学籍番号' AS student_id, properties->>'名前' AS name,
  properties->>'ステータス' AS status, properties->>'契約プラン' AS contract_plan,
  properties->>'キャラクター名' AS character_name,
  properties->'担任Tutor' AS tutors,
  properties->>'YTチャンネルID' AS youtube_channel_id,
  properties->>'X ID（@は無し）' AS x_account_id,
  properties->'レッスン開始月'->>'start' AS start_month
FROM public.students;

CREATE VIEW wannav_review AS
SELECT id AS customer_id, properties->>'学籍番号' AS student_id,
  properties->>'名前' AS name, properties->'やってみたい配信' AS streams,
  properties->'生年月日'->>'start' AS birth_date,
  properties->'企業が良い理由' AS company_reasons,
  properties->'実費負担への合意' AS expense_consent,
  properties->'6分類' AS classification
FROM public.students;
