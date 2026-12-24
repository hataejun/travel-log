/* ==========================================================================
   client-snippet.js — 참고용 스니펫 (이 파일은 어디에서도 로드되지 않는다)

   ※ 앱을 서버에 처음 붙일 때 쓴 옛 참고 코드다. 지금 app.js 는 이 코드를 쓰지 않으며,
     6단계의 가족 암호 규칙(읽기에도 암호, 퍼센트 인코딩, 암호 화면)은 여기에 반영돼 있지 않다.
     아래대로 GET 을 암호 없이 보내면 서버는 401 을 돌려준다. 실제 구현은 app.js 를 본다.

   app.js 가 travel-log-api(Workers + D1)를 쓰도록 바꿀 때 복붙할 최소 코드다.
   이 파일은 app.js 를 직접 고치지 않는다. 아래 함수를 app.js 의 IIFE 안에 옮기고,
   맨 아래 "app.js 에 연결하는 법" 주석대로 호출부를 바꾸면 된다.
   app.js 스타일(var + async function, 빌드 도구 없음)에 맞춰 썼다.

   ── 토큰을 어디에 두는가 ──────────────────────────────────────────────────
   이 사이트는 정적 사이트라 app.js 에 적은 문자열은 누구나 "소스 보기"로 읽는다.
   WRITE_TOKEN 을 코드에 하드코딩하면 곧 공개 토큰이 된다. 절대 하지 말 것.
   대신 기기마다 사용자가 1회 입력해 localStorage 에 넣는다(아이패드 1번, 데스크톱 1번).
   - localStorage 는 그 브라우저·그 origin 에만 남고 저장소에는 올라가지 않는다.
   - 같은 origin 에서 도는 스크립트(XSS)는 읽을 수 있다. 외부 스크립트를 늘릴 때 유의.
   - 토큰이 새었다고 의심되면 `npx wrangler@latest secret put WRITE_TOKEN` 으로 교체하고
     각 기기에서 다시 입력한다.

   ── version 이름 충돌 주의 ────────────────────────────────────────────────
   지금 app.js 의 sanitizeData() 는 version 을 항상 1 로 고정한다(스키마 버전처럼 씀).
   서버의 version 은 "쓰기마다 +1 되는 리비전"이다. 둘을 섞지 말고, 서버 version 은
   아래 serverVersion 변수에만 보관한다(state.data.version 에 넣지 않는다).
   ========================================================================== */

// 배포 후 `wrangler deploy` 가 출력하는 주소로 교체. 로컬 개발은 http://localhost:8787
var API_BASE = 'https://travel-log-api.<계정-서브도메인>.workers.dev';
var API_TOKEN_KEY = 'travel-log.apiToken';

// 마지막으로 서버에서 받은 version. savePlaces() 가 If-Match 로 돌려보낸다.
var serverVersion = null;

function getApiToken() {
  try { return window.localStorage.getItem(API_TOKEN_KEY) || ''; } catch (err) { return ''; }
}

/** 설정 화면의 입력칸에서 1회 호출. 빈 문자열이면 토큰 삭제. */
function setApiToken(token) {
  try {
    if (token) window.localStorage.setItem(API_TOKEN_KEY, token.trim());
    else window.localStorage.removeItem(API_TOKEN_KEY);
  } catch (err) { /* 사파리 개인정보 보호 모드 등: 무시 */ }
}

async function apiRequest(method, path, body, headers) {
  var res;
  try {
    res = await fetch(API_BASE + path, {
      method: method,
      headers: headers || {},
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store'
    });
  } catch (err) {
    // 네트워크 단절 또는 CORS 거부(ALLOWED_ORIGINS 에 현재 origin 이 없을 때도 여기로 온다)
    var netErr = new Error('서버에 연결하지 못했습니다: ' + err.message);
    netErr.code = 'network';
    throw netErr;
  }
  var payload = null;
  try { payload = await res.json(); } catch (err) { /* 본문 없음 */ }
  if (!res.ok) {
    var apiErr = new Error((payload && payload.error) || ('HTTP ' + res.status));
    apiErr.status = res.status;
    apiErr.code = (payload && payload.code) || 'http_' + res.status;
    apiErr.current = (payload && payload.current) || null; // 409 일 때 서버의 최신 문서
    throw apiErr;
  }
  return payload;
}

function writeHeaders() {
  var token = getApiToken();
  if (!token) {
    var err = new Error('저장 토큰이 없습니다. 설정에서 토큰을 한 번 입력하세요.');
    err.code = 'no_token';
    throw err;
  }
  return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token };
}

/**
 * 서버에서 전체 문서를 읽는다. 반환값은 data/places.json 과 같은 모양
 * ({ version, updatedAt, places }) 이라 기존 sanitizeData() 에 그대로 넣을 수 있다.
 */
async function loadPlaces() {
  var doc = await apiRequest('GET', '/api/places');
  serverVersion = doc.version;
  return doc;
}

/**
 * 전체 목록을 서버에 저장한다(전체 교체).
 * - 성공: 새 문서를 반환하고 serverVersion 을 갱신한다.
 * - 409(다른 기기가 먼저 저장): err.code === 'version_conflict', err.current 에 서버 최신 문서.
 *   serverVersion 은 서버 값으로 맞춰 두므로, 사용자가 "내 것으로 덮어쓰기"를 고르면
 *   savePlaces() 를 한 번 더 부르면 된다.
 */
async function savePlaces(places) {
  if (serverVersion === null) await loadPlaces(); // 아직 한 번도 안 읽었으면 version 부터 확보
  var headers = writeHeaders();
  headers['If-Match'] = String(serverVersion);
  try {
    var doc = await apiRequest('PUT', '/api/places', { places: places }, headers);
    serverVersion = doc.version;
    return doc;
  } catch (err) {
    if (err.status === 409 && err.current) serverVersion = err.current.version;
    throw err;
  }
}

/* (선택) 장소 1개만 고칠 때. 전체 PUT 보다 가볍다.
   응답의 version 이 "보낸 version + 1" 이 아니면 그 사이 다른 기기가 쓴 것이므로
   loadPlaces() 로 다시 받는 편이 안전하다. */
async function upsertPlaceRemote(place) {
  var res = await apiRequest('POST', '/api/places', place, writeHeaders());
  var inSync = serverVersion !== null && res.version === serverVersion + 1;
  serverVersion = res.version;
  return { place: res.place, inSync: inSync };
}

async function deletePlaceRemote(id) {
  var res = await apiRequest('DELETE', '/api/places/' + encodeURIComponent(id), undefined, writeHeaders());
  var inSync = serverVersion !== null && res.version === serverVersion + 1;
  serverVersion = res.version;
  return { inSync: inSync };
}

/* ==========================================================================
   app.js 에 연결하는 법 (요지)

   1) 읽기 — boot 단계에서 fetchJson(PLACES_PATH) 하던 자리:

        var fileData;
        try {
          fileData = sanitizeData(await loadPlaces());
        } catch (err) {
          // 서버에 못 닿으면 localStorage 사본(readLocal())으로 열고 "오프라인" 표시
          showAlert('error', err.message);
          fileData = readLocal() || sanitizeData(null);
        }

   2) 쓰기 — 저장 버튼(또는 commitChange() 뒤 디바운스)에서:

        async function pushToServer() {
          try {
            await savePlaces(state.data.places);
            state.dirty = false;
            renderDirtyBanner();
          } catch (err) {
            if (err.code === 'version_conflict') {
              // 다른 기기(아이패드/데스크톱)가 먼저 저장한 경우. 조용히 덮어쓰지 않는다.
              var theirs = sanitizeData(err.current);
              var keepMine = window.confirm(
                '다른 기기에서 먼저 저장했습니다 (서버 장소 ' + theirs.places.length + '곳).\n' +
                '확인: 내 화면의 내용으로 덮어쓰기 / 취소: 서버 내용으로 되돌리기');
              if (keepMine) return pushToServer();   // serverVersion 은 이미 최신으로 맞춰져 있다
              state.data = theirs;                    // 서버 내용 채택
              state.dirty = false;
              writeLocal();
              refreshAll();
              renderDirtyBanner();
            } else if (err.code === 'no_token' || err.status === 401) {
              var token = window.prompt('저장 토큰을 입력하세요 (이 기기에 1회만 저장됩니다)');
              if (token) { setApiToken(token); return pushToServer(); }
            } else {
              showAlert('error', '서버 저장 실패: ' + err.message); // 로컬(localStorage) 사본은 남아 있다
            }
          }
        }

   3) index.html 에 CSP 가 있다면 connect-src 에 API_BASE origin 을 추가한다.
   4) 사이트를 여는 origin 이 wrangler.toml 의 ALLOWED_ORIGINS 에 정확히 들어 있어야 한다
      (예: http://localhost:4178 과 http://127.0.0.1:4178 은 서로 다른 origin 이다).
   ========================================================================== */
