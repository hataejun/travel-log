# travel-log-api

여행 기록 지도 앱의 저장 API. Cloudflare Workers + D1, 사진은 Workers KV. 의존성 0.
아이패드와 데스크톱이 같은 기록을 보도록 `data/places.json` 을 대신하는 서버다.
**읽기와 쓰기 모두 가족 암호가 있어야 한다.** 암호는 하나이고, 아는 사람은 보기와 고치기를 모두 한다.

| 파일 | 역할 |
| --- | --- |
| `src/index.js` | Worker 본체 |
| `schema.sql` | D1 스키마 (멱등) |
| `wrangler.toml` | Worker·D1·KV 바인딩 설정 |
| `seed.mjs` | `data/places.json` → D1 일회성 시딩 |
| `client-snippet.js` | 앱을 서버에 처음 붙일 때 쓴 참고용 코드. 지금은 쓰이지 않고 가족 암호 규칙도 반영돼 있지 않다(실제 구현은 `app.js`) |
| `.dev.vars.example` | 로컬 개발용 secret 파일 예시 |

`wrangler` 는 전역 설치하지 않고 `npx wrangler@latest ...` 로 쓴다. 아래 명령은 모두 `worker/` 에서 실행한다.

## 가족 암호

서버의 secret `WRITE_TOKEN` 이 가족 암호다(이름은 쓰기 전용이던 때 그대로 두었다). 읽기와 쓰기 요청의 `Authorization: Bearer <암호>` 와 비교한다.

### 암호 정하기

- **12자 이상.** 길수록 좋다. 추측하기 어려운 **문장**을 권한다(낱말 서너 개를 이은 것. 가족 이름 · 생일 · 전화번호 · 주소는 피한다).
- 한글 · 띄어쓰기 · 기호를 써도 된다. 앞뒤 공백은 떼고, 한글은 NFC 로 맞춰 비교하므로 맥에서 붙여 넣은 글자(자모가 풀린 것)도 같은 암호로 본다.
  띄어쓰기와 대소문자는 구별한다.
- 한글 암호는 기기마다 입력이 번거롭다. 암호 칸은 글자를 가리는 동안 영문 자판만 받으므로 "보기"를 켜고 적어야 한다.
  영문 · 숫자로 된 문장이 실수가 적다.
- 다른 서비스에서 쓰는 암호를 다시 쓰지 않는다. 가족에게는 말로 전하거나 믿을 수 있는 메신저로 보내고, 이 저장소와 문서에는 적지 않는다.

### 암호 등록 · 바꾸기

**사람이 직접** 터미널에서 실행하고, 프롬프트에 암호를 입력한다(명령 줄 인자나 파일에 적지 않는다 — 셸 기록에 남는다).

```sh
cd worker
npx wrangler@latest secret put WRITE_TOKEN
```

- 실행하면 곧바로 바뀐다(다시 배포할 필요 없음). 옛 암호는 그 순간부터 통하지 않는다.
- 각 기기의 앱은 다음에 서버에 닿을 때 401 을 받고, 그 기기의 암호와 기록 사본을 지운 뒤 암호 화면을 띄운다. 기기마다 새 암호를 한 번씩 넣는다.
- 기기를 잃어버렸거나 암호가 새었다고 생각되면 바로 바꾼다.

### 암호 추측 막기와 그 한계

한 인터넷 주소(IP. IPv6 는 앞 64비트)에서 **틀린 암호**가 60초에 10번을 넘으면 그 주소의 요청을 60초쯤 `429` 로 거절한다(`Retry-After` 포함).
맞는 암호로 온 요청과 암호를 아예 보내지 않은 요청은 세지 않는다. 그래서 평소에 쓰는 가족은 막히지 않는다.

세는 곳은 둘이다.

1. Cloudflare 의 rate limiting 바인딩(`wrangler.toml` 의 `[[ratelimits]]`, 코드에서는 `env.AUTH_LIMITER`). 틀린 요청마다 `limit()` 을 부른다.
2. Worker 인스턴스의 메모리. 바인딩이 "넘었다"고 한 주소를 기억해 두었다가, 막힌 동안에는 **맞는 암호도** 거절한다
   (바인딩에는 "세지 않고 물어보기"가 없어서, 이것이 없으면 막힌 뒤에도 맞는 추측은 통과한다). 바인딩이 없을 때는 메모리만으로 센다.

한계 — 이 제한은 추측을 **느리게** 할 뿐이고, 기록을 지키는 것은 암호의 길이다.

- 횟수는 **Cloudflare 지역(데이터센터)마다 따로** 세고, 지역 안에서도 조금 늦게 맞춰진다. 한도를 조금 넘는 요청이 통과할 수 있다.
- 메모리는 인스턴스마다 따로이고 언제든 비워진다. 막힌 주소의 요청이 다른 인스턴스로 가면 맞는 암호는 통과할 수 있다.
- 주소를 바꿔 가며(여러 IP) 시도하는 것은 막지 못한다. 한 주소로는 하루 약 1만 4천 번쯤 시도할 수 있다 — 12자 이상의 문장이면 의미 없는 횟수다.
- 같은 인터넷 주소를 쓰는 사람(같은 와이파이, 통신사 공유 주소)이 틀린 암호를 되풀이하면 그 주소의 가족도 1분쯤 막힌다. 앱은 이때 암호를 지우지 않고 기다리라고 알린다.
- 바인딩은 무료 요금제에서 쓸 수 있는지 공식 문서에 적혀 있지 않다(2026-12 확인: 요금제 제한 언급 없음, wrangler 4.36.0 이상 필요, `period` 는 10 또는 60).
  `deploy` 가 바인딩 때문에 실패하면 `wrangler.toml` 의 `[[ratelimits]]` 블록(다섯 줄)을 지우고 다시 배포한다. 코드는 바인딩이 없어도 그대로 동작하고, 메모리로만 센다.
- 엄격하게 막아야 하면 Durable Object 나 D1 에 실패 횟수를 적는 방식으로 바꿔야 한다.

## (a) 배포

```sh
cd worker

# 1. Cloudflare 로그인 (브라우저가 열린다)
npx wrangler@latest login

# 2. D1 데이터베이스 생성 → 출력되는 database_id(UUID)를 복사   (이미 만들었으면 건너뛴다)
npx wrangler@latest d1 create travel-log

# 3. wrangler.toml 의 database_id 를 2번의 UUID 로 교체 (에디터로 직접. 이미 들어 있으면 건너뛴다)

# 4. 원격 D1 에 스키마 적용 (멱등 — 다시 실행해도 된다)
npx wrangler@latest d1 execute travel-log --remote --file schema.sql

# 5. 가족 암호 등록 — 사람이 직접 실행하고 프롬프트에 입력한다. 위의 "암호 정하기"를 따른다
npx wrangler@latest secret put WRITE_TOKEN

# 6. 배포 → https://travel-log-api.<계정-서브도메인>.workers.dev 주소가 출력된다
npx wrangler@latest deploy
```

배포 후:

- `wrangler.toml` 의 `ALLOWED_ORIGINS` 에 사이트를 실제로 여는 origin 이 **정확히** 들어 있는지 확인한다
  (스킴·호스트·포트까지 일치, 경로와 끝 슬래시 없음). 바꿨으면 `deploy` 를 다시 한다.
- 기존 데이터를 올리려면: `TRAVEL_LOG_TOKEN='<가족 암호>' node seed.mjs --url https://travel-log-api.<...>.workers.dev`
  (`--token` 인자로도 줄 수 있지만 셸 기록에 남는다). 서버에 이미 장소가 있으면 `--force` 없이는 덮어쓰지 않는다.
- 암호는 이 README·`wrangler.toml`·`app.js` 어디에도 적지 않는다. 앱에서는 기기마다 1회 입력해 `localStorage` 에 둔다.

### 사진 저장소 붙이기 (7단계: Workers KV)

사진 파일은 Workers KV 네임스페이스에, 사진 목록(번호 · 크기 · 용량)은 D1 의 `photo_files` 테이블에 둔다.
KV 는 결제 수단 없이 쓸 수 있고, 무료 한도를 넘으면 **과금되는 것이 아니라 그 호출이 실패**한다(아래 "무료 한도"). **순서대로** 한다 —
`wrangler.toml` 의 `id` 가 플레이스홀더인 채로는 `deploy` 가 실패한다.

```sh
cd worker

# 1. KV 네임스페이스 만들기 (처음 한 번). 출력에 id 가 나온다
npx wrangler@latest kv namespace create travel-log-photos

# 2. wrangler.toml 의 [[kv_namespaces]] 에서 id = "REPLACE_WITH_KV_NAMESPACE_ID" 를 1번이 출력한 id 로 바꾼다

# 3. 원격 D1 에 스키마 적용 — photo_files 테이블이 생긴다 (멱등. 기존 기록은 그대로다)
npx wrangler@latest d1 execute travel-log --remote --file schema.sql

# 4. 배포
npx wrangler@latest deploy

# 5. 확인: 암호 없이 사진 경로를 부르면 401 이어야 한다
curl -s -o /dev/null -w '%{http_code}\n' https://travel-log-api.<...>.workers.dev/api/photos     # 401
```

그다음에 앱을 올린다(상위 폴더 `README.md` 의 "GitHub Pages 배포"). 서버가 먼저다 — 앱은 `GET /api/places` 의 `photosEnabled` 가
`true` 일 때만 사진 넣기를 보여 주므로, 새 앱이 옛 서버를 만나도 사진 칸만 안 보일 뿐 나머지는 그대로 동작한다.

- **KV 에는 공개 주소가 없다.** 사진은 이 Worker(`/api/photos/…`, 가족 암호 필요)를 거쳐서만 나간다. 따로 꺼 둘 설정이 없다.
- 3번을 빠뜨리고 배포하면 사진 경로가 `503 photos_not_ready` 를 주고 `photosEnabled` 가 `false` 다(앱에 사진 칸이 안 보인다). 3번을 하면 바로 된다.
- 사진을 끄려면 `wrangler.toml` 의 `[[kv_namespaces]]` 블록을 지우고 `deploy` 한다. 사진 경로만 `503 photos_disabled` 가 되고 나머지는 그대로다.
  네임스페이스와 그 안의 사진은 지워지지 않는다. `PHOTOS` 에 KV 가 아닌 것이 묶여 있어도 `photos_disabled` 다.
- 전체 용량 상한(900MB = 900,000,000바이트)을 더 낮추려면 `[vars]` 에 `PHOTO_LIMIT_BYTES = "…"`(바이트)를 넣는다. 900MB 보다 크게는 못 한다.
- 이 네임스페이스는 사진 전용으로 둔다. 대시보드나 다른 도구로 직접 넣은 값은 서버가 세지 않는다(무료 1GB 는 계정 전체의 KV 를 합친 값이다).
- **나중에 R2 로 옮기려면**: `[[kv_namespaces]]` 를 `[[r2_buckets]]` 로 바꾸고 `src/index.js` 의 KV 호출 네 군데(`put` · `get` · `delete` · `hasPhotoStore`)를 R2 것으로 바꾼 뒤,
  `photo_files` 의 목록대로 파일을 옮긴다. D1 의 목록과 앱은 그대로 쓴다. R2 는 결제 수단 등록이 필요하고 무료 범위를 넘으면 과금된다.

### 배포 순서 (6단계: 공개 읽기 → 가족 암호)

지금 운영 서버는 읽기가 공개(`PUBLIC_READ="true"`)로 배포돼 있다. **서버를 먼저, 앱을 나중에** 바꾼다.

| 순서 | 그 사이에 생기는 일 |
| --- | --- |
| 서버 먼저(권장) | 서버를 배포한 순간부터 암호 없는 읽기가 401 이 된다. 아직 옛 앱을 열어 둔 기기는 기록을 받지 못하고 "서버에 연결하지 못해 저장된 사본을 보여 줍니다(읽기 전용)"가 뜬다. 새 앱을 올리고 새로고침하면 암호 화면이 나온다. 그동안 기록이 밖에 열려 있는 시간은 없다 |
| 앱 먼저 | 새 앱은 암호를 보내므로 잘 동작하지만, 서버를 바꿀 때까지 **읽기가 계속 공개**다. 주소를 아는 사람은 암호 없이 기록을 읽는다 |

순서:

1. (암호를 새로 정할 때만) `npx wrangler@latest secret put WRITE_TOKEN` — 사람이 직접. 이미 등록한 값을 그대로 쓰면 건너뛴다.
2. `npx wrangler@latest deploy` — `PUBLIC_READ="false"` 와 추측 제한이 함께 나간다.
3. 확인: 암호 없이 읽으면 401 이어야 한다.
   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' https://travel-log-api.<...>.workers.dev/api/places     # 401
   ```
   암호를 넣은 확인은 앱에서 한다(curl 에 암호를 적으면 셸 기록에 남는다).
4. 앱을 GitHub Pages 에 올린다(상위 폴더 `README.md` 의 "GitHub Pages 배포").
5. 기기마다 앱을 열어 암호를 넣는다.

되돌리기: 앱에 문제가 있어 급히 예전처럼 열어야 하면 `wrangler.toml` 의 `PUBLIC_READ` 를 `"true"` 로 바꿔 `deploy` 한다(읽기만 공개로 돌아간다). 권하지 않는다.

## (b) 로컬 개발

Cloudflare 로그인 없이 된다. 로컬 D1 은 `worker/.wrangler/` 아래 sqlite 파일이다.

```sh
cd worker
cp .dev.vars.example .dev.vars        # WRITE_TOKEN 값을 로컬용 암호로 바꾼다 (.gitignore 대상. 운영 암호를 넣지 않는다)
npx wrangler@latest d1 execute travel-log --local --file schema.sql
npx wrangler@latest dev --port 8787   # http://localhost:8787
```

KV 도 로컬에서 흉내 낸다(사진 파일이 `worker/.wrangler/` 아래에 쌓인다). 네임스페이스를 따로 만들 필요가 없고 `id` 는 플레이스홀더 그대로 된다.
로컬에서는 KV 의 하루 한도와 "조금 늦게 보이는" 성질이 흉내 나지 않는다.

```sh
curl http://localhost:8787/api/places                                               # 401 (암호 없음)
curl http://localhost:8787/api/places -H "Authorization: Bearer <.dev.vars 의 값>"   # 200
curl -X PUT http://localhost:8787/api/places \
  -H "Authorization: Bearer <.dev.vars 의 값>" -H "Content-Type: application/json" \
  -H "If-Match: 1" -d '{"places":[{"id":"p1","name":"성산일출봉"}]}'
```

사이트는 평소처럼 `python3 -m http.server 4178` 로 띄운다. `http://localhost:4178` 은 `ALLOWED_ORIGINS` 에 이미 들어 있다
(`http://127.0.0.1:4178` 로 열면 다른 origin 이라 CORS 에서 거부된다). 앱이 이 로컬 서버를 쓰게 하는 법은 상위 폴더 `README.md` 의 "모의 서버"에 있다.
영문·숫자 암호는 curl 에 그대로 적어도 되지만, 한글이나 띄어쓰기가 있으면 퍼센트 인코딩해서 보낸다(`node -p 'encodeURIComponent("암호")'`).
`wrangler dev` 는 rate limiting 바인딩도 로컬에서 흉내 낸다. 로컬 DB 를 초기화하려면 `.wrangler/` 를 지우고 스키마를 다시 적용한다.

## (c) API

| 메서드·경로 | 인증 | 요청 | 성공 응답 |
| --- | --- | --- | --- |
| `GET /api/places` | Bearer | — | `200` `{version, updatedAt, places:[...]}` + `ETag: "<version>"` |
| `PUT /api/places` | Bearer | `If-Match: <version>` **필수**, 본문 `{places:[...]}` | `200` 새 문서(전체 교체, version +1) |
| `POST /api/places` | Bearer | 본문 = 장소 객체 1개. `If-Match` 선택 | `201`(추가) / `200`(수정) `{version, updatedAt, place}` |
| `DELETE /api/places/:id` | Bearer | `If-Match` 선택 | `200` `{version, updatedAt, deleted}` |
| `PUT /api/photos/:id/:size` | Bearer | 본문 = JPEG 바이트. `size` 는 `full`(3MB 까지) 또는 `thumb`(400KB 까지) | `201`(새로 올림) / `200`(같은 내용을 다시 올림) `{id, size, bytes}` |
| `GET /api/photos/:id/:size` | Bearer | — | `200` JPEG 바이트 (`Content-Type: image/jpeg`, `Content-Length`) |
| `DELETE /api/photos/:id` | Bearer | — | `200` `{deleted, existed}` — 없는 사진이어도 성공(`existed: false`) |
| `GET /api/photos` | Bearer | — | `200` `{photos, bytes, limitBytes, unused: {photos, bytes, olderThanDays}}` |
| `POST /api/photos/cleanup` | Bearer | — | `200` `{deleted: {photos, bytes}, failed?: {photos, code, error, retryAfter}, …위와 같은 요약}` |
| `OPTIONS` (위 경로) | — | CORS 프리플라이트 | `204` |

- 인증: `Authorization: Bearer <가족 암호>`. 값은 **앞뒤 공백 제거 → NFC → 퍼센트 인코딩**(`encodeURIComponent`)해서 보낸다.
  서버는 풀어서 NFC 로 맞춘 뒤 secret(역시 앞뒤 공백 제거 + NFC)과 비교한다. 인코딩하지 않은 값도 그대로 비교해 주므로 영문·숫자 암호는 그냥 보내도 된다.
  풀 수 없는 인코딩, 2048자를 넘는 값, `Bearer` 가 아닌 값은 모두 `401` 이다.
- 인증은 본문을 읽거나 DB 를 보기 전에 한다. `409` 응답의 `current`(최신 문서 전체)도 인증을 통과한 요청에만 나간다.
- 모든 응답은 `Cache-Control: no-store` 이고, CORS 헤더는 `401`·`429` 에도 붙는다(앱이 이유를 읽을 수 있게). `Retry-After` 는 CORS 로 노출한다.
- 오류 문구와 로그에는 받은 암호나 헤더를 싣지 않는다.
- `GET` 응답은 `data/places.json` 과 같은 모양이다. 단 `version` 의 의미가 다르다: 서버에서는 **쓰기마다 1씩 오르는 리비전**이다.
- 장소 객체는 `id`(문자열 1~200자)만 검사하고 나머지 필드는 그대로 저장·반환한다. 필드 정리는 프런트의 `sanitizePlace()` 몫이다.
- `If-Match` 는 `3`, `"3"` 둘 다 받는다. `POST`/`DELETE` 는 `If-Match` 를 보내면 검사하고, 안 보내면 무조건 적용한다(둘 다 version 은 오른다).
- 목록 순서는 `PUT` 으로 보낸 배열 순서 그대로다. `POST` 로 새로 추가한 장소는 맨 뒤에 붙는다.
- `GET /api/places` 응답에는 `photosEnabled`(KV 바인딩과 `photo_files` 테이블이 둘 다 있으면 `true`)가 함께 온다.

사진:

- **언제나 가족 암호가 필요하다.** `PUBLIC_READ="true"` 여도 사진 경로는 모든 메서드가 Bearer 를 요구한다. 인증 · CORS · 추측 제한은 기록과 같은 코드를 지난다.
- 사진 번호는 `f_` 로 시작하는 영문 소문자 · 숫자 · `_` 8 ~ 62자(`/^f_[a-z0-9_]{6,60}$/`)만 받는다. 그 밖의 글자(`/`, `.`, `%` 등)는 `400` 이라 경로를 조작할 수 없다.
  KV 의 키는 서버가 만든다: `photos/<번호>/full.jpg`, `photos/<번호>/thumb.jpg`.
- 올리기는 본문이 JPEG 로 시작하는지(매직 바이트) 보고, 촬영 위치가 든 Exif(GPS IFD)나 XMP 가 있으면 거절한다(앱이 다시 그려 올리므로 정상이라면 없다).
  보낸 `Content-Type` 은 믿지 않는다. 받을 때는 서버가 `image/jpeg`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`,
  `Content-Security-Policy: default-src 'none'` 을 붙인다.
- **덮어쓰지 않는다.** 같은 번호 · 같은 크기에 이미 파일이 있으면 내용(SHA-256)이 같을 때만 `200`(끊긴 올리기를 다시 보낸 것), 다르면 `409`.
- **지우기는 쓰이는 사진을 거절한다.** 어느 기록의 JSON 에든 그 번호가 들어 있으면 `409 photo_in_use`.
  확인과 "지우는 중" 표시는 SQL 한 문장(`UPDATE … WHERE NOT EXISTS`)이라, 그 사이에 기록 저장이 끼어들 수 없다.
  반대쪽도 막는다: `POST /api/places` 는 새로 넣는 사진 번호가 `photo_files` 에 온전히(두 크기, 지우는 중 아님) 있는지를
  기록을 쓰는 것과 같은 batch(트랜잭션) 안에서 확인하고, 없으면 `422 photo_missing`(`missing` 에 번호 목록)으로 거절한다.
  그 기록이 이미 갖고 있던 번호는 다시 검사하지 않는다(사진이 없어진 옛 기록도 고칠 수 있게).
- **용량 상한**: 사진 전체가 900MB 를 넘게 되는 올리기는 `507 photo_storage_full` 로 거절한다. 합계 확인과 목록에 넣기가 SQL 한 문장이라 동시에 올려도 넘지 않는다.
- **쓰이지 않는 사진**: 저절로 지우지 않는다. `GET /api/photos` 의 `unused` 가 올린 지 7일이 넘었고 어느 기록의 `photos` 에도 없는 사진의 수와 용량이고,
  `POST /api/photos/cleanup` 이 그것을 지운다(한 번에 50장까지 = KV 지우기 100번. 지우기 직전에 "쓰이는가"를 다시 본다).
  KV 에서 지우다 일부가 실패하면(하루 지우기 한도 등) 그래도 `200` 이고, 지운 만큼만 `deleted` 에, 못 지운 사진 수와 이유는 `failed` 에 온다.
  하루 한도에 걸리면 그 요청에서는 더 시도하지 않는다. 못 지운 사진은 "지우는 중"으로 남아 다음 정리 때 맨 먼저 다시 지운다.
- **"있다 / 없다"는 D1 이 정한다.** KV 는 바꾼 내용이 다른 지역에 보이기까지 1분쯤 걸릴 수 있다(없다는 답도 그동안 남는다). 그래서 덮어쓰기 금지 · 용량 · 지워도 되는지는
  모두 D1 의 `photo_files` 로 판정하고, KV 는 파일 내용만 들고 있다. 받기(`GET`)도 목록을 먼저 본다 — 지운(지우는 중인) 사진은 KV 에 잠깐 남아 있어도 `404` 다.
  반대로 다른 기기가 방금 올린 사진은 1분쯤 `404` 일 수 있다. 앱은 그동안 "받지 못함"만 보여 주고, 화면을 다시 그리면 다시 받는다(기록은 건드리지 않는다).
- **KV 한도에 걸렸을 때**: KV 호출이 실패하면 `500` 이 아니라 `503` + `Retry-After` 와 아래 code 로 답한다. 오류 문구를 보고 종류를 가르지만, 모르는 문구여도 `photo_store_unavailable` 로 답한다.
  - `photo_daily_limit` — 하루 한도(쓰기 · 지우기 각 1,000번, 읽기 10만 번)를 다 썼다. 00:00 UTC(한국 시간 오전 9시)에 풀린다. `Retry-After` 는 그때까지 남은 초.
  - `photo_busy` — 같은 키를 1초에 두 번 이상 썼다(같은 사진을 곧바로 다시 올림). 조금 뒤에 다시 보내면 된다.
  - `photo_store_unavailable` — 그 밖의 KV 오류. 다시 보내도 안전하다(올리기는 같은 내용이면 `200`, 지우기는 몇 번을 보내도 같다).
  앱은 이 code 를 받으면 저절로 다시 보내지 않는다: 올리기는 폼에 이유를 보여 주고 멈추고, 저장 뒤의 사진 지우기는 남은 것을 더 보내지 않는다.
- 남는 위험(작게 만들었지만 0 은 아니다):
  - `PUT /api/places`(전체 교체)는 사진 번호를 검사하지 않는다. 앱은 `PUT` 을 쓰지 않는다. `seed.mjs` 같은 도구로 전체를 바꿀 때는 사진이 있는 기록에 주의한다.
  - 올리다 KV 가 실패하면(또는 Worker 가 죽으면) 목록에는 있고 파일은 없는 행이 남을 수 있다(용량만 차지한 것으로 계산된다). 실패로 보였지만 실제로는 들어갔을 수도 있어서 행을 지우지 않는다.
    같은 내용을 다시 올리면 채워지고, 아니면 7일 뒤 정리 대상이 된다. 그 사진을 받으면 `404` 다. 반대(파일은 있는데 목록에 없음)는 생기지 않게 했다.
  - 사진 1장은 KV 지우기 2번이다. 하나만 성공하면 성공한 파일의 행만 지우고, 나머지는 "지우는 중" 행으로 남는다(응답은 `503`).
    그 번호는 받을 수도, 다시 올릴 수도, 기록에 넣을 수도 없고, 다시 지우기를 보내거나 정리하면 마저 지워진다.
  - 올리기와 같은 번호의 지우기가 겹치면: 올리기는 KV 에 넣은 뒤 목록을 다시 보고, 그 사이 지워졌으면 "지우는 중" 행을 남기고 `409 photo_exists` 로 답한다(앱은 새 번호로 다시 올린다).
    남은 파일은 다음 정리가 치운다.

에러는 모두 `{"error": "<사람이 읽을 문구>", "code": "<기계용 코드>"}` 형태다.

| 상태 | code | 언제 |
| --- | --- | --- |
| 400 | `invalid_json` / `invalid_body` / `invalid_place` / `duplicate_id` / `invalid_if_match` / `invalid_id` | 본문·헤더가 잘못됨 |
| 400 | `invalid_photo_id` / `invalid_photo_size` / `photo_has_location` | 사진 번호나 크기 이름이 틀림 / 사진 파일에 촬영 위치가 들어 있음 |
| 401 | `unauthorized` | `Authorization: Bearer` 가 없거나 가족 암호가 맞지 않음(읽기 포함) |
| 403 | `origin_not_allowed` | `Origin` 헤더가 `ALLOWED_ORIGINS` 에 없음 (프리플라이트 포함) |
| 404 | `not_found` / `place_not_found` / `photo_not_found` | 없는 경로 / 삭제할 id 없음 / 받으려는 사진이 없음(방금 올린 사진이 아직 안 보이는 경우 포함) |
| 405 | `method_not_allowed` | 경로는 맞지만 메서드가 다름 (`Allow` 헤더 참고) |
| 409 | `version_conflict` | `If-Match` 가 현재 version 과 다름. 본문 `current` 에 서버의 최신 문서가 들어 있다 |
| 409 | `photo_exists` / `photo_in_use` | 그 번호에 다른 내용의 사진이 이미 있음(지우는 중인 번호 포함) / 기록이 쓰고 있는 사진을 지우려 함 |
| 413 | `place_too_large` / `too_many_places` / `body_too_large` / `photo_too_large` | 장소 1개 16KB, 전체 5000개, 본문 8MB, 사진 파일(큰 것 3MB · 작은 것 400KB) 초과 |
| 415 | `not_jpeg` | 사진 본문이 JPEG 가 아님(빈 본문 포함) |
| 422 | `photo_missing` | 기록에 새로 넣은 사진이 서버에 없음(`missing` 에 번호 목록). 버전 충돌(409)이 함께면 409 가 먼저다 |
| 428 | `if_match_required` | `PUT` 에 `If-Match` 없음 |
| 429 | `too_many_attempts` | 한 주소에서 틀린 암호가 60초에 10번을 넘음. `Retry-After`(초) 뒤에 다시. 막힌 동안에는 맞는 암호도 거절 |
| 500 | `internal_error` | 서버 내부 오류 (상세는 `npx wrangler@latest tail` 로그에만 남는다) |
| 503 | `not_configured` | `WRITE_TOKEN` secret 미설정 — 이 상태에서는 읽기와 쓰기를 전부 거부한다 |
| 503 | `photos_disabled` / `photos_not_ready` | KV 바인딩이 없음 / `photo_files` 테이블이 없음(`schema.sql` 을 적용한다). 사진 경로만 해당 |
| 503 | `photo_daily_limit` | KV 의 하루 무료 한도(올리기 · 지우기 · 받기)를 다 씀. `Retry-After` = 한국 시간 오전 9시까지 남은 초. 요금은 나오지 않는다 |
| 503 | `photo_busy` | 같은 사진 파일을 1초 안에 다시 씀. `Retry-After`(초) 뒤에 다시 |
| 503 | `photo_store_unavailable` | 그 밖의 KV 오류. 잠시 뒤 다시 보내면 된다 |
| 507 | `photo_storage_full` | 사진 전체 용량 상한(900MB)을 넘게 됨 |

### 동시 수정(409)이 동작하는 방식

아이패드와 데스크톱이 둘 다 version 5 를 보고 있다가 각각 저장하면, 먼저 도착한 쪽만 성공(→6)하고 나중 쪽은 409 를 받는다.
version 비교는 쓰기와 같은 D1 batch(트랜잭션) 안에서 이뤄지므로 두 요청이 동시에 들어와도 하나만 통과한다.
409 를 받은 프런트는 `current` 를 사용자에게 보여 주고 "내 것으로 덮어쓰기 / 서버 것 받기"를 고르게 한다(`app.js` 의 `runWrite()`).

## (d) 무료 한도와 이 앱의 사용량

Cloudflare 무료 플랜(작성 시점 기준 — 수치는 바뀔 수 있으니 대시보드에서 확인):

| 항목 | 무료 한도 | 이 앱 |
| --- | --- | --- |
| Workers 요청 | 하루 100,000건 | 두 사람이 두 기기에서 쓰면 하루 수십~수백 건. 암호 없이 온 요청과 막힌(429) 요청도 이 수에 들어간다 |
| D1 저장 용량 | 5GB | 장소 1개 ≈ 0.3~0.5KB. 상한 5000개를 다 채워도 약 2MB |
| D1 행 읽기 | 하루 500만 행 | `GET` 1회 = 장소 수 + 2행. 500곳이면 하루 약 1만 번 읽을 수 있다 |
| D1 행 쓰기 | 하루 10만 행 | `POST`/`DELETE` 는 3행 안팎. 500곳 전체 `PUT` 은 약 1000행(삭제+삽입) → 하루 100번 |
| 요청 1건당 D1 쿼리 수 | 50개 | 최대 6개 안팎 (`PUT` 은 목록을 `json_each` 로 한 문장에 넣어 장소 수와 무관) |

사진(Workers KV). **KV 도 무료 플랜에서는 한도를 넘으면 과금되지 않고 그 종류의 호출이 실패한다**(결제 수단을 등록하지 않는다). 한도는 계정 전체의 KV 를 합친 값이다:

| 항목 | 무료 한도 | 이 앱 |
| --- | --- | --- |
| KV 저장 용량 | 1GB | 서버가 사진 전체를 **900MB** 에서 막는다(`507`). 사진 1장(두 크기) ≈ 0.3 ~ 0.6MB 라 약 1,500 ~ 3,000장 |
| KV 쓰기(서로 다른 키) | 하루 1,000번 | 사진 1장 올리기 = 2번 → 하루 약 500장. 넘으면 `503 photo_daily_limit` |
| KV 쓰기(같은 키) | 1초에 1번 | 같은 사진 파일을 곧바로 다시 올릴 때만 걸린다 → `503 photo_busy` |
| KV 지우기 | 하루 1,000번 | 사진 1장 지우기 = 2번 → 하루 약 500장. 정리는 한 번에 50장(100번)까지 |
| KV 읽기 | 하루 100,000번 | 사진 1개 보기 = 1번. 앱이 받은 사진을 기기에 보관하므로 같은 사진을 되풀이해 받지 않는다 |
| KV 값 1개 크기 | 25MiB | 큰 사진 3MB, 작은 사진 400KB 까지만 받는다 |
| 요청 1건당 KV 호출 | 1,000번 | 올리기 1번, 받기 1번, 사진 1장 지우기 2번, 정리 100번까지 |

- 하루 한도는 00:00 UTC(한국 시간 오전 9시)에 풀린다. 그때까지 그 종류의 호출만 실패하고(예: 올리기만 안 되고 보기는 된다) 기록 저장은 그대로 된다.
- 900MB 상한은 **이 Worker 를 거친 올리기만** 센다(`photo_files` 의 합계). 대시보드나 다른 도구로 네임스페이스에 직접 넣은 값은 세지 않으니 넣지 않는다.
- 가족 암호가 새어 누가 사진을 마구 올려도 요금은 나오지 않는다. 900MB 가 차거나 그날 올리기 한도가 끝날 뿐이다(그동안 가족도 사진을 못 올린다).
- 한도 수치는 바뀔 수 있다. 실제 값은 Cloudflare 의 KV 한도 문서와 대시보드에서 확인한다. **Workers Paid 플랜으로 올리면 KV 도 쓴 만큼 과금되므로**, 무료 플랜을 유지한다.

개인용 앱이라 페이지를 열 때 `GET` 1번, 고칠 때 쓰기 1번이 전부다. 가장 먼저 닿을 수 있는 한도는 "행 쓰기"인데,
장소가 수백 곳으로 늘어난 뒤에도 매번 전체 `PUT` 을 한다면 그때 `POST`/`DELETE`(장소 1개 단위)로 바꾸면 된다.
Workers · D1 · KV 모두 한도를 넘으면 과금되는 것이 아니라 그날 요청이 실패(자정 UTC 에 초기화)할 뿐이다.

## (e) 읽기 공개 여부 (`PUBLIC_READ`)

기본은 **비공개**다. `GET` 도 쓰기와 같은 `Authorization: Bearer <가족 암호>` 를 요구하고, 없으면 401 을 돌려준다.
CORS 는 브라우저만 막을 뿐 `curl` 은 막지 못하므로, 기록을 지키는 것은 이 인증이다.

- `wrangler.toml` 의 `PUBLIC_READ` 가 **정확히 `"true"`** 일 때만 `GET` 을 암호 없이 연다. 줄이 없거나, 비었거나, `"True"`·`"1"` 같은 다른 값이면 비공개다.
- `WRITE_TOKEN` secret 이 없으면 `PUBLIC_READ` 와 상관없이 읽기와 쓰기를 모두 503 으로 거부한다.
- `PUBLIC_READ` 는 `GET /api/places` 에만 듣는다. **사진 경로는 `"true"` 여도 암호가 필요하다.**
- 보기만 하는 암호를 따로 두고 싶다면 `requireAuth()` 에 `READ_TOKEN` secret 비교를 하나 더 넣고, 쓰기 요청에는 `WRITE_TOKEN` 만 받게 고친다.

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
