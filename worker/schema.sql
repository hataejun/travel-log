-- travel-log D1 스키마 (멱등: 여러 번 실행해도 안전)
--
-- 설계 메모 — places.data 를 JSON 블롭으로 두는 이유
--   프런트(app.js)의 장소 필드 스키마가 아직 확정되지 않았다. 필드를 컬럼으로 풀면
--   프런트가 필드를 하나 바꿀 때마다 마이그레이션이 필요하므로, 서버는 장소 객체를
--   해석하지 않고 그대로 통과시키는(pass-through) 저장소 역할만 한다.
--   대가: DB 수준의 타입/제약 검증이 없고, 필드 조건 조회(WHERE country = ...)에
--   인덱스를 쓸 수 없다. 지금은 "전체 목록을 통째로 읽고 쓴다"가 유일한 접근 패턴이라
--   문제가 되지 않는다.
--   나중에 조회 조건이 필요해지면 테이블을 다시 만들지 말고 generated column + index 로
--   승격한다. 예:
--     ALTER TABLE places ADD COLUMN country TEXT
--       GENERATED ALWAYS AS (json_extract(data, '$.country')) VIRTUAL;
--     CREATE INDEX IF NOT EXISTS idx_places_country ON places(country);
--
-- 목록 순서: 별도 순서 컬럼 없이 rowid(삽입 순서)로 돌려준다. PUT 은 보낸 배열 순서대로
--   다시 넣고, POST upsert 는 기존 행의 rowid 를 유지한다.

CREATE TABLE IF NOT EXISTS places (
  id         TEXT PRIMARY KEY,   -- 장소 id (data 안의 id 와 동일)
  data       TEXT NOT NULL,      -- 장소 객체 전체(JSON 문자열)
  updated_at TEXT NOT NULL       -- 서버가 이 행을 마지막으로 쓴 시각(ISO 8601, UTC)
);

-- 문서 전체에 대한 메타. version = 낙관적 동시성용 리비전 카운터(쓰기마다 +1).
-- 주의: v 의 NOT NULL 제약은 Worker 의 If-Match 가드(src/index.js)가 의존한다. 지우지 말 것.
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

INSERT OR IGNORE INTO meta (k, v) VALUES ('version', '1');
INSERT OR IGNORE INTO meta (k, v) VALUES ('updatedAt', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- 사진 목록(7단계). 사진 파일은 Workers KV 에 있고, 여기에는 파일마다 한 줄씩 적는다(사진 1장 = full · thumb 두 줄).
--   KV 는 바꾼 내용이 조금 늦게 보일 수 있어서, "있다/없다/지워도 된다"는 판단은 이 테이블로만 한다.
--   · 전체 용량 상한(900MB): Worker 가 올리기 전에 SUM(bytes) 로 확인한다.
--   · 덮어쓰기 금지: 같은 번호·크기가 이미 있으면 내용 지문(sha256)이 같을 때만 다시 받는다.
--   · deleted_at: 지우는 중이라는 표시. KV 에서 지우는 데 성공한 파일의 행만 지운다(실패하면 표시가 남아 다시 지운다).
--   · KV 에 있는 파일은 언제나 여기에 행이 있다. 반대로 행만 있고 파일이 없을 수는 있다(올리다 실패). 다시 올리면 채워진다.
-- 주의: Worker 의 기록 저장(POST)이 이 테이블을 확인한다(없는 사진을 가리키는 기록을 막는 가드). 지우지 말 것.
CREATE TABLE IF NOT EXISTS photo_files (
  id         TEXT NOT NULL,      -- 사진 번호(f_…). 기록의 photos[].id 와 같다
  size       TEXT NOT NULL,      -- 'full'(긴 쪽 1600) | 'thumb'(목록용)
  bytes      INTEGER NOT NULL,   -- 파일 크기
  sha256     TEXT NOT NULL,      -- 내용 지문(16진수)
  created_at TEXT NOT NULL,      -- 올린 시각(ISO 8601, UTC)
  deleted_at TEXT,               -- 지움 표시를 한 시각(올리기와 겹쳤으면 뒤에 ' upload-race' 가 붙는다). 보통은 NULL
  PRIMARY KEY (id, size)
);
