# travel-log-api

여행 기록 지도 앱의 저장 API. Cloudflare Workers + D1, 의존성 0.
아이패드와 데스크톱이 같은 기록을 보도록 `data/places.json` 을 대신하는 서버다.

| 파일 | 역할 |
| --- | --- |
| `src/index.js` | Worker 본체 |
| `schema.sql` | D1 스키마 (멱등) |
| `wrangler.toml` | Worker·D1 바인딩 설정 |
| `seed.mjs` | `data/places.json` → D1 일회성 시딩 |
| `client-snippet.js` | `app.js` 에 옮겨 넣을 참고용 코드 (어디에서도 로드되지 않음) |
| `.dev.vars.example` | 로컬 개발용 secret 파일 예시 |

`wrangler` 는 전역 설치하지 않고 `npx wrangler@latest ...` 로 쓴다. 아래 명령은 모두 `worker/` 에서 실행한다.

## (a) 배포

```sh
cd worker

# 1. Cloudflare 로그인 (브라우저가 열린다)
npx wrangler@latest login

# 2. D1 데이터베이스 생성 → 출력되는 database_id(UUID)를 복사
npx wrangler@latest d1 create travel-log

# 3. wrangler.toml 의 database_id 플레이스홀더를 2번의 UUID 로 교체 (에디터로 직접)

# 4. 원격 D1 에 스키마 적용
npx wrangler@latest d1 execute travel-log --remote --file schema.sql

# 5. 쓰기 토큰 등록 — 프롬프트에 값을 붙여 넣는다 (값 생성 예: openssl rand -hex 32)
npx wrangler@latest secret put WRITE_TOKEN

# 6. 배포 → https://travel-log-api.<계정-서브도메인>.workers.dev 주소가 출력된다
npx wrangler@latest deploy
```

배포 후:

- `wrangler.toml` 의 `ALLOWED_ORIGINS` 에 사이트를 실제로 여는 origin 이 **정확히** 들어 있는지 확인한다
  (스킴·호스트·포트까지 일치, 경로와 끝 슬래시 없음). 바꿨으면 `deploy` 를 다시 한다.
- 기존 데이터를 올리려면: `node seed.mjs --url https://travel-log-api.<...>.workers.dev --token <토큰>`
  (셸 히스토리에 남기기 싫으면 `--token` 대신 환경변수 `TRAVEL_LOG_TOKEN`). 서버에 이미 장소가 있으면 `--force` 없이는 덮어쓰지 않는다.
- 토큰은 이 README·`wrangler.toml`·`app.js` 어디에도 적지 않는다. 프런트에서는 기기마다 1회 입력해 `localStorage` 에 둔다(`client-snippet.js` 주석 참고).
- 토큰 교체: 5번을 다시 실행하면 즉시 바뀐다. 각 기기에서 새 토큰을 다시 입력한다.

## (b) 로컬 개발

Cloudflare 로그인 없이 된다. 로컬 D1 은 `worker/.wrangler/` 아래 sqlite 파일이다.

```sh
cd worker
cp .dev.vars.example .dev.vars        # WRITE_TOKEN 값을 임의 문자열로 바꾼다 (.gitignore 대상)
npx wrangler@latest d1 execute travel-log --local --file schema.sql
npx wrangler@latest dev --port 8787   # http://localhost:8787
```

```sh
curl http://localhost:8787/api/places
curl -X PUT http://localhost:8787/api/places \
  -H "Authorization: Bearer <.dev.vars 의 값>" -H "Content-Type: application/json" \
  -H "If-Match: 1" -d '{"places":[{"id":"p1","name":"성산일출봉"}]}'
```

사이트는 평소처럼 `python3 -m http.server 4178` 로 띄운다. `http://localhost:4178` 은 `ALLOWED_ORIGINS` 에 이미 들어 있다
(`http://127.0.0.1:4178` 로 열면 다른 origin 이라 CORS 에서 거부된다). 로컬 DB 를 초기화하려면 `.wrangler/` 를 지우고 스키마를 다시 적용한다.

## (c) API

| 메서드·경로 | 인증 | 요청 | 성공 응답 |
| --- | --- | --- | --- |
| `GET /api/places` | 없음(공개) | — | `200` `{version, updatedAt, places:[...]}` + `ETag: "<version>"` |
| `PUT /api/places` | Bearer | `If-Match: <version>` **필수**, 본문 `{places:[...]}` | `200` 새 문서(전체 교체, version +1) |
| `POST /api/places` | Bearer | 본문 = 장소 객체 1개. `If-Match` 선택 | `201`(추가) / `200`(수정) `{version, updatedAt, place}` |
| `DELETE /api/places/:id` | Bearer | `If-Match` 선택 | `200` `{version, updatedAt, deleted}` |
| `OPTIONS` (위 경로) | — | CORS 프리플라이트 | `204` |

- `GET` 응답은 `data/places.json` 과 같은 모양이다. 단 `version` 의 의미가 다르다: 서버에서는 **쓰기마다 1씩 오르는 리비전**이다.
- 장소 객체는 `id`(문자열 1~200자)만 검사하고 나머지 필드는 그대로 저장·반환한다. 필드 정리는 프런트의 `sanitizePlace()` 몫이다.
- `If-Match` 는 `3`, `"3"` 둘 다 받는다. `POST`/`DELETE` 는 `If-Match` 를 보내면 검사하고, 안 보내면 무조건 적용한다(둘 다 version 은 오른다).
- 목록 순서는 `PUT` 으로 보낸 배열 순서 그대로다. `POST` 로 새로 추가한 장소는 맨 뒤에 붙는다.

에러는 모두 `{"error": "<사람이 읽을 문구>", "code": "<기계용 코드>"}` 형태다.

| 상태 | code | 언제 |
| --- | --- | --- |
| 400 | `invalid_json` / `invalid_body` / `invalid_place` / `duplicate_id` / `invalid_if_match` / `invalid_id` | 본문·헤더가 잘못됨 |
| 401 | `unauthorized` | `Authorization: Bearer` 가 없거나 토큰 불일치 |
| 403 | `origin_not_allowed` | `Origin` 헤더가 `ALLOWED_ORIGINS` 에 없음 (프리플라이트 포함) |
| 404 | `not_found` / `place_not_found` | 없는 경로 / 삭제할 id 없음 |
| 405 | `method_not_allowed` | 경로는 맞지만 메서드가 다름 (`Allow` 헤더 참고) |
| 409 | `version_conflict` | `If-Match` 가 현재 version 과 다름. 본문 `current` 에 서버의 최신 문서가 들어 있다 |
| 413 | `place_too_large` / `too_many_places` / `body_too_large` | 장소 1개 16KB, 전체 5000개, 본문 8MB 초과 |
| 428 | `if_match_required` | `PUT` 에 `If-Match` 없음 |
| 500 | `internal_error` | 서버 내부 오류 (상세는 `npx wrangler@latest tail` 로그에만 남는다) |
| 503 | `not_configured` | `WRITE_TOKEN` secret 미설정 — 이 상태에서는 쓰기를 전부 거부한다 |

### 동시 수정(409)이 동작하는 방식

아이패드와 데스크톱이 둘 다 version 5 를 보고 있다가 각각 저장하면, 먼저 도착한 쪽만 성공(→6)하고 나중 쪽은 409 를 받는다.
version 비교는 쓰기와 같은 D1 batch(트랜잭션) 안에서 이뤄지므로 두 요청이 동시에 들어와도 하나만 통과한다.
409 를 받은 프런트는 `current` 를 사용자에게 보여 주고 "내 것으로 덮어쓰기 / 서버 것 받기"를 고르게 한다(`client-snippet.js` 에 예시).

## (d) 무료 한도와 이 앱의 사용량

Cloudflare 무료 플랜(작성 시점 기준 — 수치는 바뀔 수 있으니 대시보드에서 확인):

| 항목 | 무료 한도 | 이 앱 |
| --- | --- | --- |
| Workers 요청 | 하루 100,000건 | 두 사람이 두 기기에서 쓰면 하루 수십~수백 건 |
| D1 저장 용량 | 5GB | 장소 1개 ≈ 0.3~0.5KB. 상한 5000개를 다 채워도 약 2MB |
| D1 행 읽기 | 하루 500만 행 | `GET` 1회 = 장소 수 + 2행. 500곳이면 하루 약 1만 번 읽을 수 있다 |
| D1 행 쓰기 | 하루 10만 행 | `POST`/`DELETE` 는 3행 안팎. 500곳 전체 `PUT` 은 약 1000행(삭제+삽입) → 하루 100번 |
| 요청 1건당 D1 쿼리 수 | 50개 | 최대 6개 안팎 (`PUT` 은 목록을 `json_each` 로 한 문장에 넣어 장소 수와 무관) |

개인용 앱이라 페이지를 열 때 `GET` 1번, 고칠 때 쓰기 1번이 전부다. 가장 먼저 닿을 수 있는 한도는 "행 쓰기"인데,
장소가 수백 곳으로 늘어난 뒤에도 매번 전체 `PUT` 을 한다면 그때 `POST`/`DELETE`(장소 1개 단위)로 바꾸면 된다.
한도를 넘으면 과금되는 것이 아니라 그날 요청이 실패(자정 UTC 에 초기화)할 뿐이다.

## (e) GET 을 비공개로 바꾸기

기본값은 읽기 공개다 — API 주소를 아는 사람은 누구나 장소 목록(좌표·메모 포함)을 볼 수 있다. CORS 는 브라우저만 막을 뿐 `curl` 은 막지 못한다.
비공개로 하려면 `wrangler.toml` 의 `[vars]` 에서 `PUBLIC_READ = "false"` 로 바꾸고 `npx wrangler@latest deploy` 를 다시 하면 된다.
그러면 `GET` 도 쓰기와 같은 `Authorization: Bearer <WRITE_TOKEN>` 을 요구하고, 없으면 401 을 돌려준다.
프런트에서는 `client-snippet.js` 의 `loadPlaces()` 가 `apiRequest('GET', '/api/places', undefined, { Authorization: 'Bearer ' + getApiToken() })` 로 헤더를 실어 보내도록 한 줄만 바꾸면 되고,
`seed.mjs` 는 이미 `GET` 에도 토큰을 보낸다. 읽기 전용 토큰을 따로 두고 싶다면 `requireAuth()` 에 `READ_TOKEN` secret 비교를 하나 더 추가한다.

## (f) 왜 JSON 블롭 스키마인가, 나중에 어떻게 승격하나

`places` 테이블은 `id`, `data`(장소 객체 전체의 JSON 문자열), `updated_at` 세 컬럼뿐이다.

- **이유**: 프런트의 장소 필드가 아직 확정되지 않았다. 필드를 컬럼으로 풀어 두면 프런트가 필드를 하나 추가·변경할 때마다
  D1 마이그레이션과 Worker 수정이 따라와야 한다. 블롭으로 두면 서버는 프런트 스키마와 무관하게 유지된다.
  지금 접근 패턴은 "전체를 읽고 전체(또는 1개)를 쓴다"뿐이라 컬럼이 필요한 조회가 없다.
- **대가**: DB 가 필드 타입·필수 여부를 검증하지 않는다(프런트 `sanitizePlace()` 에 의존). `WHERE country = 'JP'` 같은 조건 조회에 인덱스를 못 쓴다.
- **승격 방법**: 서버 쪽 조회 조건이 필요해지면 테이블을 다시 만들지 말고 generated column + index 를 붙인다. 데이터 이전이 필요 없다.

  ```sql
  ALTER TABLE places ADD COLUMN country TEXT
    GENERATED ALWAYS AS (json_extract(data, '$.country')) VIRTUAL;
  CREATE INDEX IF NOT EXISTS idx_places_country ON places(country);
  -- 이후: SELECT data FROM places WHERE country = 'JP';
  ```

  이 문장을 `schema.sql` 이 아닌 별도 마이그레이션 파일로 두고 `d1 execute --remote --file` 로 적용한다
  (`ALTER TABLE ADD COLUMN` 은 멱등하지 않아 두 번 실행하면 실패한다).
  필드가 완전히 굳어 서버에서 검증까지 하고 싶어지면 그때 정규 컬럼 테이블로 옮기되, API 응답 모양은 그대로 유지할 수 있다.
