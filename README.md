# 도윤이 가족 여행 기록

다녀온 곳을 지도에서 **지역 단위로 눌러** 남기는 가족용 여행 기록 앱입니다.

- 국내는 **시·군 단위**(충북 제천시, 경기 수원시 …), 해외는 **국가 단위**(일본 …)로 기록합니다.
  해외는 도시 이름을 함께 적을 수 있습니다.
- 지역마다 방문 기록(별점 · 방문일 · 메모)을 여러 번 남길 수 있고, 그 지역의 식당·카페·숙소 같은 **장소**를 목록으로 붙일 수 있습니다.
- 지도에는 도로나 건물이 없습니다. 경계 도형만 그리고, 다녀온 지역을 평균 별점에 따라 다섯 단계 색으로 칠합니다.
- 기록은 저장 서버에 올라가므로 아이패드 · 폰 · PC 어디서 열어도 같은 내용이 보입니다.

빌드 도구가 없는 정적 웹앱입니다(HTML + CSS + 바닐라 JS + Leaflet 1.9.4).

## 쓰는 법

### 처음 한 번: 쓰기 토큰 넣기

기기마다(브라우저마다) 한 번만 하면 됩니다.

1. 오른쪽 위 **설정**을 누릅니다.
2. **쓰기 토큰** 칸에 토큰을 붙여 넣고 **저장**을 누릅니다.

토큰은 그 브라우저에만 저장되고(`localStorage`) 소스나 저장소에는 들어가지 않습니다.
토큰이 없으면 보기만 할 수 있고, 기록을 남기려 하면 토큰 입력 안내가 뜹니다.
"토큰이 올바르지 않습니다"가 뜨면 설정에서 토큰을 다시 넣어 주세요.

### 기록 남기기

1. 지도 오른쪽 위에서 **국내 / 세계**를 고릅니다. 세계 지도에서 대한민국을 누르면 국내 지도로 넘어갑니다.
2. 다녀온 지역을 지도에서 누릅니다. 지도에서 찾기 어려우면 **지역 검색**에 이름을 적어 고릅니다
   (예: `제천` → 충북 제천시, `수원` → 경기 수원시, `일본` → 일본).
3. 지역 상세에서 **+ 방문 기록**을 눌러 별점 · 방문일 · 메모를 적고 저장합니다.
   별은 누른 만큼 채워지고, **같은 별을 한 번 더 누르면 반 개**가 됩니다.
   해외는 도시 이름을 적을 수 있고, 그 나라에서 전에 쓴 도시는 추천으로 떠서 누르면 채워집니다.
4. **+ 장소**로 그 지역의 식당 · 카페 · 숙소 · 관광지 · 상점을 이름 · 유형 · 별점 · 메모와 함께 남깁니다.
5. 기록마다 **수정 / 삭제**를 할 수 있습니다(삭제는 한 번 더 확인합니다).

지역을 고르지 않은 화면에서는 통계(방문 시군구 n / 229, 방문 국가, 방문 기록, 장소)와
다녀온 지역 목록(최근 방문 · 별점 · 이름순 정렬)을 볼 수 있습니다.

### 여러 기기에서 쓸 때

- 다른 기기에서 바꾼 내용은 탭을 다시 열었을 때(마지막으로 받은 지 30초가 지났으면) 자동으로 받아옵니다.
  바로 받고 싶으면 **새로고침**을 누릅니다.
- 서버에 연결하지 못하면 마지막으로 받아 둔 사본을 **읽기 전용**으로 보여 줍니다. 위쪽 띠의 **다시 시도**를 누르면 다시 연결합니다.
- **설정 → JSON 내보내기**로 전체 기록을 파일로 내려받아 백업할 수 있습니다.

## 구조

```
index.html   화면 뼈대(지도, 패널, 폼·설정 대화상자)
style.css    스타일. 900px 이상은 오른쪽 패널, 그보다 좁으면 지도 아래 시트
app.js       동작 전부(IIFE 하나). 상수 / 유틸 / 상태 / 레코드 정리 / API / 집계 / 지역 색인 / 지도 / 패널 / 폼 / 설정 / 초기화
data/
  kr-sgg.json   시군구 경계 GeoJSON (읽기 전용)
  world.json    국가 경계 GeoJSON (읽기 전용)
worker/      저장 API (Cloudflare Workers + D1). 프런트와 따로 배포한다 — worker/README.md 참고
```

### 프런트

- Leaflet을 **타일 레이어 없이** 씁니다. 단색 배경 위에 경계 도형만 그립니다.
- 국내 지역 단위는 `data/kr-sgg.json`의 `properties.key`(예: `충북 제천시`)입니다.
  구가 나뉜 시(수원시 등)는 feature가 여러 개여도 같은 `key`라서 한 지역으로 묶여 칠해지고 눌립니다.
  전체 지역 수(229)는 코드에 적지 않고 불러올 때 셉니다.
- 해외 지역 단위는 `data/world.json`의 `properties.iso`(국가 코드)입니다. 코드가 `-99`인 영토 3곳은 기록할 수 없습니다.
- 지역의 평균 별점은 그 지역 방문 기록의 평균이고, 방문 기록 없이 장소만 있으면 장소의 평균입니다.

### 저장 서버

주소는 `app.js`의 `API_BASE`(`https://travel-log-api.ddoddo.workers.dev`)입니다.

| 요청 | 인증 | 설명 |
| --- | --- | --- |
| `GET /api/places` | 없음 | 전체 레코드 `{version, updatedAt, places:[...]}` |
| `POST /api/places` | Bearer 토큰 | 레코드 1개 추가·수정(같은 `id`면 덮어씀) |
| `DELETE /api/places/:id` | Bearer 토큰 | 레코드 1개 삭제 |

앱은 **전체 교체(`PUT`)를 쓰지 않습니다.** 추가·수정·삭제를 레코드 한 개 단위로만 보내므로
두 기기에서 번갈아 써도 서로의 기록을 덮어쓰지 않습니다. 화면은 서버가 성공을 돌려준 뒤에만 바뀝니다.

### 레코드

서버의 `places` 배열 한 곳에 두 종류를 함께 저장합니다. 위도·경도 같은 좌표는 저장하지 않습니다.

```json
{ "id": "v_1733650000000_a1b2", "type": "visit",
  "scope": "kr", "regionKey": "충북 제천시", "city": "",
  "rating": 4.5, "visitedAt": "2026-05-03", "memo": "청풍호 케이블카",
  "createdAt": "…", "updatedAt": "…" }

{ "id": "p_1733650000000_c3d4", "type": "place",
  "scope": "world", "regionKey": "JP", "city": "오사카",
  "name": "이치란 라멘", "kind": "restaurant", "rating": 4.0, "memo": "",
  "createdAt": "…", "updatedAt": "…" }
```

| 필드 | 설명 |
| --- | --- |
| `type` | `visit` 지역 방문 기록(같은 지역에 여러 건 가능) / `place` 그 지역에 딸린 장소 |
| `scope` · `regionKey` | `kr`이면 시군구 `key`, `world`이면 국가 코드 |
| `city` | 해외일 때만 쓰는 도시 이름(비우면 국가 단위) |
| `rating` | 0.5 ~ 5.0, 0.5 단위 |
| `visitedAt` | 방문일 `YYYY-MM-DD` (`visit`만) |
| `name` · `kind` | 장소 이름과 유형 (`place`만). `restaurant` 식당 / `cafe` 카페 / `stay` 숙소 / `sight` 관광지 / `shop` 상점 / `etc` 기타 |

`type`이 없거나 `regionKey`가 경계 데이터에 없는 레코드는 화면에서만 빼고, 서버에서 지우지는 않습니다.

### 브라우저에 저장하는 것

| 키 | 내용 |
| --- | --- |
| `travel-log:token` | 쓰기 토큰 |
| `travel-log:cache` | 마지막으로 받은 레코드 사본(서버에 연결하지 못할 때 보여 줌) |

이전 버전이 남긴 `travel-log:data`, `travel-log:gh`는 앱을 열 때 지웁니다.

## 개발

### 로컬에서 열기

```sh
cd travel-log
python3 -m http.server 4178
# 브라우저에서 http://localhost:4178/ 열기
```

**`localhost:4178`로 열어야 합니다.** 저장 서버가 허용하는 주소는 `https://hataejun.github.io`와
`http://localhost:4178` 둘뿐이라, `127.0.0.1`이나 다른 포트로 열면 서버가 요청을 거부합니다(읽기 전용 사본 화면이 뜹니다).

### 운영 데이터를 건드리지 않고 개발하기 (모의 서버)

`localStorage`의 `travel-log:api-base`에 주소를 넣으면 앱이 `API_BASE` 대신 그 주소를 씁니다.
설정 화면에는 없는 개발용 기능입니다.

1. 로컬 저장 서버를 띄웁니다. `worker/README.md`의 "로컬 개발"(`npx wrangler@latest dev --port 8787`)을 쓰거나,
   같은 계약(`GET` / `POST` / `DELETE /api/places…`, Bearer 토큰, `http://localhost:4178`에 대한 CORS와 `OPTIONS` 응답)을
   흉내 내는 작은 서버를 만들어도 됩니다.
2. 브라우저 개발자 도구 콘솔에서:
   ```js
   localStorage.setItem('travel-log:api-base', 'http://localhost:8787');
   localStorage.setItem('travel-log:token', '<로컬 서버의 토큰>');
   location.reload();
   ```
3. 끝나면 되돌립니다:
   ```js
   localStorage.removeItem('travel-log:api-base');
   localStorage.removeItem('travel-log:token');
   localStorage.removeItem('travel-log:cache');
   location.reload();
   ```

## GitHub Pages 배포

1. 이 폴더를 GitHub 저장소에 올립니다(빌드 과정이 없으니 파일 그대로 올리면 됩니다).
2. 저장소 **Settings → Pages**에서 **Source**를 `Deploy from a branch`, **Branch**를 `main` / `/ (root)`로 두고 저장합니다.
3. 잠시 뒤 `https://<사용자명>.github.io/<저장소명>/`에서 열립니다.

배포한 사이트의 **origin(`https://<사용자명>.github.io`)이 저장 서버의 `ALLOWED_ORIGINS`와 정확히 같아야** 합니다.
지금 서버는 `https://hataejun.github.io`를 허용합니다. 다른 계정이나 도메인에 올리면
`worker/wrangler.toml`의 `ALLOWED_ORIGINS`를 고치고 Worker를 다시 배포해야 합니다(`worker/README.md`).

참고로 읽기(`GET`)는 인증 없이 열려 있어서, API 주소를 아는 사람은 기록(지역 · 별점 · 메모)을 볼 수 있습니다.
쓰기는 토큰이 있어야 합니다.

## 데이터 출처와 라이선스

| 대상 | 출처 | 비고 |
| --- | --- | --- |
| 시군구 경계 (`data/kr-sgg.json`) | 통계청 2018 시군구 경계 | 공공데이터 — 출처 표시 |
| 국가 경계 (`data/world.json`) | [Natural Earth](https://www.naturalearthdata.com/) 50m Admin 0 Countries | 퍼블릭 도메인 |
| 지도 라이브러리 | [Leaflet](https://leafletjs.com/) 1.9.4 (unpkg CDN) | BSD-2-Clause |

지도 아래쪽에 `경계 데이터: 통계청(2018) · Natural Earth`를 표시합니다.
중국 · 대만 · 북한 · 호주 네 곳은 경계 데이터의 정식 국호 대신 흔히 쓰는 이름으로 보여 줍니다(`app.js`의 `COUNTRY_ALIAS`).
