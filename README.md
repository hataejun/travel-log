# 도윤이 가족 여행 기록

다녀온 여행지를 지도에 남기고 별점을 매기는 정적 웹앱입니다.
빌드 도구·번들러·프레임워크 없이 **바닐라 JS + [Leaflet](https://leafletjs.com) 1.9.4**(unpkg CDN)로만 만들었고,
베이스 지도는 **[OpenFreeMap](https://openfreemap.org/) 벡터 타일 + 한국어 라벨**(maplibre-gl)을 씁니다.
GitHub Pages에 그대로 올려 폰·PC 브라우저에서 쓸 수 있습니다.

기록은 저장소 안의 `data/places.json` 파일 한 개에 모입니다.
앱에서 바로 커밋할 수도 있고, JSON으로 내보내 백업할 수도 있습니다.

## 할 수 있는 일

- **국내 모드** — 시군구 경계를 평균 별점에 따라 5단계로 색칠(코로플레스). 지역 위에 올리면 장소 수·평균 별점이 뜨고, 누르면 그 지역만 추려 보여 줍니다.
- **세계 모드** — 방문한 국가만 색칠하고, 도시 단위로 묶은 원형 마커에 장소 수를 표시합니다.
  줌 6 이상에서 화면이 한국에 걸치면 대한민국 국가 폴리곤 대신 **시군구 코로플레스**로 바뀌고(툴팁·클릭 필터는 국내 모드와 동일),
  줌아웃하면 다시 국가 단위로 돌아갑니다. 이때 국내 기록은 도시 마커로 뭉치지 않습니다.
- **한국어 지도** — 베이스 지도의 지명 라벨은 `name:ko` → `name:latin` → `name` 순으로 고릅니다.
- **장소 핀** — 줌 레벨 9 이상에서 유형별(식당·카페·숙소·관광지·상점·기타) 핀이 뜹니다. 화면에 보이는 범위 + 필터에 맞는 것만 그려서 기록이 많아져도 느려지지 않습니다.
- **기록 추가** — `+ 장소 추가` 를 누르고 지도를 클릭하면, 클릭한 좌표가 어느 시군구·어느 국가 안에 있는지 자동으로 판정해 폼을 띄웁니다(외부 라이브러리 없이 ray casting으로 직접 계산. MultiPolygon과 구멍(hole)도 처리).
- **목록과 필터** — 지역 탭 / 장소 탭, 유형 복수 선택, 최소 별점, 방문 연도, 평가자, 이름 검색.
- **세 가지 저장 경로** — localStorage 즉시 캐시 / GitHub 커밋 / JSON 내보내기·가져오기.

## 로컬에서 실행

`file://` 로 열면 `fetch` 가 막히므로 정적 서버로 띄워야 합니다.

```bash
cd travel-log
python3 -m http.server 4179
# 브라우저에서 http://127.0.0.1:4179/ 열기
```

## GitHub Pages 배포

1. 이 폴더를 GitHub 저장소에 올립니다(빌드 과정이 없으므로 파일 그대로 push하면 됩니다).
2. 저장소 **Settings → Pages** 로 갑니다.
3. **Source** 를 `Deploy from a branch` 로 두고, **Branch** 를 `main` / 폴더는 `/ (root)` 로 지정한 뒤 **Save**.
4. 잠시 뒤 `https://<사용자명>.github.io/<저장소명>/` 에서 열립니다.

저장소가 비공개(private)면 Pages 공개 배포에 유료 플랜이 필요할 수 있습니다.
공개 저장소로 두면 `data/places.json` 의 기록도 함께 공개된다는 점을 염두에 두세요.

## GitHub에 바로 커밋하기 (fine-grained PAT)

앱의 **설정** 패널에서 저장소 정보와 토큰을 넣으면, GitHub Contents API로 `data/places.json` 을 커밋합니다.
커밋 메시지는 `기록 업데이트: {장소 수}곳 (YYYY-MM-DD)` 형식입니다.

### 토큰 만드는 방법

1. GitHub → 오른쪽 위 프로필 → **Settings**
2. 왼쪽 맨 아래 **Developer settings**
3. **Personal access tokens → Fine-grained tokens → Generate new token**
4. 다음과 같이 설정합니다.
   - **Repository access**: `Only select repositories` → 이 저장소 하나만 선택
   - **Permissions → Repository permissions → Contents**: **Read and write**
   - 그 밖의 권한은 전부 `No access` 로 둡니다. (Contents 하나면 충분합니다)
5. 생성된 토큰을 복사해 앱의 **설정 → fine-grained PAT** 에 붙여 넣고 **설정 저장**.

### 토큰은 어디에 저장되나

- 토큰은 **이 브라우저의 localStorage(`travel-log:gh`)에만** 저장됩니다. 어떤 서버로도 전송되지 않고, GitHub API 호출의 `Authorization` 헤더로만 쓰입니다.
- 화면에는 앞뒤 4자리만 남기고 가려서 보여 줍니다. **토큰 삭제** 버튼으로 언제든 지울 수 있습니다.
- 공용 PC에서는 쓰지 말고, 쓰더라도 끝나면 토큰을 지우세요. 토큰에는 만료일을 짧게 주는 편이 안전합니다.

### 충돌이 나면

저장 직전에 저장소의 현재 파일 `sha` 를 읽어 `PUT` 에 함께 보냅니다.
그 사이 다른 기기에서 먼저 커밋했다면(혹은 응답이 409/412면) **"저장소 쪽이 더 최신입니다"** 알림이 뜨고,
`저장소에서 불러오기` 와 `로컬로 덮어쓰기` 중에 고를 수 있습니다.

## 저장 구조와 백업

앱은 변경이 생길 때마다 localStorage(`travel-log:data`)에 즉시 캐시합니다.
시작할 때 `data/places.json` 과 localStorage 중 `updatedAt` 이 더 최신인 쪽을 쓰고,
로컬이 더 최신이면 *"저장소에 반영되지 않은 로컬 변경이 있습니다"* 배너로 알려 줍니다.

- **JSON 내보내기** — `places-YYYY-MM-DD.json` 파일로 내려받습니다. 정기 백업 용도로 쓰세요.
- **JSON 가져오기** — `id` 기준으로 병합합니다. 같은 `id` 는 `updatedAt` 이 최신인 쪽이 이깁니다.
  적용 전에 *"장소 n개 추가, m개 갱신"* 요약을 보여 주고 확인을 받습니다.

### `data/places.json`

```json
{
  "version": 1,
  "updatedAt": "2026-12-08T00:00:00.000Z",
  "places": [
    {
      "id": "p_1733650000000_a1b2",
      "name": "교동짬뽕",
      "kind": "restaurant",
      "rating": 4.5,
      "lat": 37.7519, "lng": 128.8761,
      "scope": "kr",
      "regionKey": "강원 강릉시",
      "country": "KR",
      "city": "강릉",
      "visitedAt": "2026-05-03",
      "memo": "줄 서서 먹었지만 값어치 함",
      "by": "함께",
      "createdAt": "2026-12-08T11:00:00.000Z",
      "updatedAt": "2026-12-08T11:00:00.000Z"
    }
  ]
}
```

| 필드 | 설명 |
| --- | --- |
| `kind` | `restaurant` 식당 / `cafe` 카페 / `stay` 숙소 / `sight` 관광지 / `shop` 상점 / `etc` 기타 |
| `rating` | 0.5 단위, 0.5 ~ 5.0 |
| `scope` | `kr`(국내 시군구 안) 또는 `world` |
| `regionKey` | `scope=kr` 이면 시군구 식별자(`"경기 수원시"`), `scope=world` 이면 국가 ISO 3166-1 alpha-2 |
| `city` | 세계 모드에서 도시 단위 묶음 키. 국내 기록은 비어 있어도 됩니다 |
| `by` | `태준`(화면 표시는 `나`) / `배우자` / `함께` |
| `visitedAt` | `YYYY-MM-DD` |

### 경계 데이터

`data/kr-sgg.json` 과 `data/world.json` 은 미리 준비된 읽기 전용 파일입니다.
시군구의 지역 단위는 `properties.key`(= `sido_short` + 공백 + `sgg`)이며,
분구가 있는 시(예: 수원시)는 구가 여러 feature로 나뉘어 있어도 같은 `key` 로 묶입니다.
전체 지역 수(229개)는 하드코딩하지 않고 로드할 때 `key` 고유값으로 셉니다.

## 데이터 출처와 라이선스

| 데이터 | 출처 | 비고 |
| --- | --- | --- |
| 시군구 경계 | 통계청 2018 시군구 경계 | 공공데이터 — 출처 표시 |
| 국가 경계 | [Natural Earth](https://www.naturalearthdata.com/) 50m Admin 0 Countries | 퍼블릭 도메인 |
| 지도 타일(기본) | [OpenFreeMap](https://openfreemap.org/) `bright` 스타일 + [OpenMapTiles](https://openmaptiles.org/) 스키마 | © OpenStreetMap 기여자, [ODbL](https://opendatacommons.org/licenses/odbl/) |
| 지도 타일(폴백) | [OpenStreetMap](https://www.openstreetmap.org/copyright) 표준 래스터 타일 | 벡터 타일을 못 쓸 때만 사용 |
| 역지오코딩 | [Nominatim](https://nominatim.openstreetmap.org/) | 세계 모드 도시명 **자동 채우기 버튼을 눌렀을 때만** 1회 호출 |
| 지도 라이브러리 | Leaflet 1.9.4 (unpkg CDN) | BSD-2-Clause |
| 벡터 타일 렌더러 | maplibre-gl 5.24.1 + @maplibre/maplibre-gl-leaflet 0.1.4 (unpkg CDN) | BSD-3-Clause / ISC |

### 베이스 지도를 한국어로 만드는 방법

`https://tiles.openfreemap.org/styles/bright` 스타일 JSON을 **런타임에 fetch** 해서,
`type: "symbol"` 이면서 `layout["text-field"]` 가 있는 레이어(23개)의 `text-field` 를
`["coalesce", ["get","name:ko"], ["get","name:latin"], ["get","name"]]` 로 바꿔 `L.maplibreGL({ style })` 에 넘깁니다.
스타일 파일은 저장소에 두지 않습니다.

maplibre 스크립트가 없거나 스타일을 받지 못하면 **기존 OSM 래스터 타일로 조용히 되돌아갑니다**
(콘솔에 한 줄 경고만 남기고, 지도·코로플레스·핀은 그대로 동작).

OSM 타일과 Nominatim은 [이용 정책](https://operations.osmfoundation.org/policies/)이 있는 무료 공용 서비스입니다.
개인용 기록 앱 수준의 호출량에서는 문제없지만, 자동 호출은 하지 않도록 만들어 두었습니다.
