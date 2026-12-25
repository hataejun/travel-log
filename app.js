/* ==========================================================================
   도윤이 가족 여행 기록 — app.js
   여행 한 건(기간 + 다녀온 지역 여러 곳)을 기록 하나로 남기고, 다녀온 지역을 지도에 칠한다.
   빌드 도구 없음. Leaflet 1.9.4 를 타일 없이 경계 도형을 그리는 데만 쓴다.
   기록은 저장 서버(worker/)에 레코드 단위로 POST / DELETE 한다.
   읽기와 쓰기 모두 가족 암호가 있어야 한다. 암호가 확인되기 전에는 기록을 받지도 보여 주지도 않는다.
   사진은 기기에서 줄여 따로 올리고(/api/photos), 기록에는 사진 번호만 남긴다. 사진도 암호가 있어야 받는다.
   ========================================================================== */
(function () {
  'use strict';

  /* ========== 상수 ========== */

  const API_BASE = 'https://travel-log-api.ddoddo.workers.dev';
  const LS = { token: 'travel-log:token', cache: 'travel-log:cache', apiBase: 'travel-log:api-base' };
  const LEGACY_KEYS = ['travel-log:data', 'travel-log:gh']; // 이전 버전이 남긴 키(지운다)
  const DATA_URL = { kr: 'data/kr-regions.json', world: 'data/world.json', cities: 'data/cities.json', majors: 'data/cities-major.json' };

  const KINDS = [['restaurant', '식당'], ['cafe', '카페'], ['stay', '숙소'], ['sight', '관광지'], ['shop', '상점'], ['etc', '기타']];
  const KIND_LABEL = Object.fromEntries(KINDS);
  const TASTY_KINDS = ['restaurant', 'cafe']; // 하트를 누르면 맛집으로 모이는 유형
  const COUNTRY_ALIAS = { CN: '중국', TW: '대만', KP: '북한', AU: '호주' }; // 경계 데이터의 정식 국호 대신 쓰는 통칭
  const HOME_COUNTRY = 'KR'; // 세계 지도에서 누르면 국내 지도로 넘어가는 나라
  const NO_ISO = '-99';      // 경계 데이터에서 국가 코드가 없는 영토(기록 불가)
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const MAX_TRIP_REGIONS = 30;
  const CONFLICT_RETRIES = 3; // 다른 기록만 바뀐 충돌을 묻지 않고 다시 보내는 횟수

  // 다녀온 지역의 채움색. 평균 별점 3단계 + 별점 없음(초록 계열과 다른 색조).
  // dark 인 색 위의 이름표는 흰 글자로 쓴다.
  const FILL = {
    none: { color: '#b9afd8' },
    low: { color: '#b7dcc1' },
    mid: { color: '#63b08b' },
    high: { color: '#1b6453', dark: true },
  };
  const COLOR = { land: '#f8f6f1', landHover: '#ebe6d9', line: '#b9b4a8', hoverLine: '#2b3238', selectedLine: '#0f3447' };
  const MAP_RULES = {
    kr: { maxZoom: 12, focusZoom: 10, sggLabelZoom: 9 },
    world: { maxZoom: 7, focusZoom: 5 },
  };
  const MAIN_PIECE_RATIO = 0.2;  // 가장 큰 조각 대비 이 비율 이상인 조각만 중심·범위 계산에 쓴다(해외의 범위는 growBounds)
  const BIG_PIECE_RATIO = 0.5;   // 나라의 범위: 가장 큰 조각 대비 이 비율 이상이면 멀어도 넣는다
  const NEAR_PIECE_DEG = 3;      // 나라의 범위: 지금까지의 범위에서 이 거리(도) 안이면 이어진 섬으로 본다
  const MAX_FOCUS_LNG = 180;     // 도시 위치를 더해 경도 폭이 이보다 넓어지면(날짜변경선을 건너면) 더하지 않는다
  const FIT_PAD = { topLeft: [12, 12], bottomRight: [12, 58] }; // 아래쪽은 범례·출처 줄 자리
  const FOCUS_PAD = { topLeft: [48, 48], bottomRight: [48, 48] };
  const FOCUS_PAD_LOW = { topLeft: [24, 68], bottomRight: [24, 28] }; // 낮은 지도(폰): 위쪽 국내·세계 버튼과 아래쪽 출처 줄을 피한다(범례는 padOf 가 잰다)
  const LOW_MAP_PX = 400;
  const EAST_END = '경북 울릉군'; // 낮은 지도의 국내 전체 보기에서 국내·세계 버튼에 가리지 않게 할 곳(clearModes)
  const LEGEND_GAP = 4;          // 범례나 버튼에서 띄우는 간격
  const AUTO_VIEW_MS = 700;      // 앱이 지도를 맞춘 뒤 이 시간 안에 시작된 확대·축소는 앱이 한 것으로 본다(맞추는 애니메이션)
  const TAP_WAIT_MS = 280;       // 손가락으로 누른 뒤 고르기까지 기다리는 시간. 그 안에 한 번 더 누르면 두 번 톡(지도 확대)이다
  const TAP_NEAR_PX = 16;        // 손가락이 빈 곳을 눌렀을 때 이 거리 안에서 가장 가까운 지역을 고른다
  const TAP_SLOP_PX = 10;        // 누른 채 이보다 많이 움직였으면 끌기로 본다
  const BIG_ENOUGH_PX = 32;      // 화면에서 짧은 변이 이만큼 되는 시·군은 시·도를 거치지 않고 바로 고른다
  const SPECIAL_PX = 16;         // 독도: 지도를 줄여도 긴 변이 이보다 작아지지 않게 모양 그대로 키워 그린다
  const SPECIAL_NEAR = { '경북 독도': '경북 울릉군' }; // 바다에 홀로 있는 곳을 볼 때 함께 보일 곳(어디쯤인지 알 수 있게)
  const SEAM_PX = 2.5;           // 강조된 지역의 채움 테두리 굵기(채움 가장자리로 밑선이 비치지 않게)
  const LABEL_PX = 12;
  const HOVER_LABEL_PX = 14;
  const CITY_DOT_PX = { normal: 12, on: 16 }; // 도시 점의 지름(흰 테두리 포함). on 은 보고 있는 상세의 도시
  const CITY_LABEL_GAP = 9;      // 점 한가운데에서 도시 이름표 상자까지(스타일시트의 .map-label--right 등과 맞춘다)
  const CITY_LABEL_SIDES = { right: [1, 0], left: [-1, 0], below: [0, 1], above: [0, -1] }; // 앞에 있을수록 먼저 시도한다
  const CITY_LABEL_ZOOM = 1;     // 세계 전체 보기보다 이만큼 확대되면 도시 이름표를 모두 띄운다
  // 가 보지 않은 주요 도시(data/cities-major.json 의 등급, 0 이 가장 중요): [이 줌부터, 이 등급까지]. 세계 전체 보기에서는 띄우지 않는다
  const MAJOR_RANK_AT = [[6, 6], [5, 4], [4, 3], [3, 2], [-Infinity, 0]];
  const MAJOR_RANK_BONUS = 2;    // 보고 있는 나라는 이만큼 낮은 등급의 도시까지 띄우고, 그동안 다른 나라는 이만큼 더 중요한 도시만 남긴다
  const MAJOR_KEEP_RANK = 1;     // 보고 있는 나라의 이 등급까지는 다녀온 도시의 이름보다 먼저 자리를 잡는다(도쿄가 빠지지 않게)
  const MAJOR_MAX = 30;          // 나라 하나를 보고 있을 때 띄우는 주요 도시의 수. 넓은 나라(중국, 미국)가 도시로 뒤덮이지 않게 중요한 순으로 자른다
  const MAJOR_DOT_PX = 8;        // 주요 도시 점의 지름(흰 테두리 포함)
  const MAJOR_LABEL_PX = 11;
  const MAJOR_MARGIN_PX = 40;    // 화면 밖으로 이만큼까지의 주요 도시는 함께 놓는다(조금 끌어도 빈 곳이 보이지 않게)
  const CITY_HIT_PX = { mouse: 10, finger: 18 }; // 누른 곳에서 이 거리 안에 도시 점이 있으면 그 도시를 고른 것으로 본다
  const TINY_PX = 16;            // 화면에서 짧은 변이 이보다 작은 나라의 도형을 누르면, 그 위에 이웃 나라의 도시가 겹쳐 있어도 누른 나라를 고른다
  const PICKED_CLEAR_PX = 36;    // 고른 도시의 점을 가운데로 하는 이 크기의 자리에는 다른 도시의 이름표를 놓지 않는다
  const SEARCH_LIMIT = 12;
  const CITY_SUGGEST_LIMIT = 5;
  const SYNC_STALE_MS = 30 * 1000;
  const FETCH_TIMEOUT_MS = 12 * 1000;
  const TOAST_MS = 2600;
  const MEMO_PREVIEW = 120;      // 충돌 창에 보여 줄 메모 길이
  const CAN_HOVER = window.matchMedia('(hover: hover)').matches;
  const COARSE = window.matchMedia('(pointer: coarse)').matches; // 주 입력 장치가 손가락인 기기
  const KEPT_TEXT = '다른 기기의 내용을 그대로 두었습니다.';
  // 사진: 기록 하나에 10장까지. 올리기 전에 긴 쪽 1600 으로 줄이고 목록용 작은 사진(400)도 만든다.
  const MAX_PHOTOS = 10;
  const PHOTO_ID_RE = /^f_[a-z0-9_]{6,60}$/;               // 서버가 받는 사진 번호의 모양과 같다
  const PHOTO_PX = { full: 1600, thumb: 400 };
  const PHOTO_QUALITY = { full: 0.82, thumb: 0.72, low: 0.6 }; // low: 줄인 파일이 서버 상한을 넘을 때 한 번 더 낮춘다
  const PHOTO_MAX_BYTES = { full: 3 * 1024 * 1024, thumb: 400 * 1024 }; // 서버의 파일 크기 상한과 같다
  const PHOTO_TIMEOUT_MS = 60 * 1000;                       // 사진 올리기·받기는 느린 연결에서도 끝나게 넉넉히
  const PHOTO_CACHE = { full: 'travel-log:photos-full', thumb: 'travel-log:photos-thumb' }; // 이 기기에 보관하는 곳(Cache Storage)
  const PHOTO_CACHE_MAX = { full: 60, thumb: 1500 };        // 보관하는 장수의 상한(대략 큰 사진 20MB, 작은 사진 40MB)
  const PHOTO_MEMORY_MAX = { full: 4, thumb: 300 };         // 다시 그릴 때 쓰려고 잠깐 들고 있는 장수
  const SWIPE_PX = 40;                                      // 크게 보기에서 손가락을 이만큼 옆으로 밀면 넘긴다
  const GATE_NOTE = '가족 암호를 입력하면 기록을 볼 수 있습니다. 이 기기에서는 처음 한 번만 입력합니다.';

  /* ========== 유틸 ========== */

  function $(id) { return document.getElementById(id); }

  /** 요소 생성. 글자는 항상 textContent 로 넣는다(사용자 입력을 HTML 로 해석하지 않는다). */
  function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  /** 고르는 칸(select)의 선택지 */
  function option(value, label) {
    const node = h('option', '', label);
    node.value = value;
    return node;
  }

  function sum(list, pick) { return list.reduce((acc, item) => acc + pick(item), 0); }
  /** 평균. 값이 없으면 null(= 별점 없음) */
  function mean(list) { return list.length ? sum(list, (x) => x) / list.length : null; }
  function nowISO() { return new Date().toISOString(); }

  function todayISO() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  /** 새 기록의 id. 여행은 t_, 장소는 p_ 로 시작한다. */
  function newId(prefix) {
    return prefix + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6).padEnd(4, '0');
  }

  /** 새 사진의 번호(f_ 로 시작). 기록 번호와 달리 뒤쪽 글자를 넉넉히 둔다 — 겹치면 서버가 올리기를 거절한다. */
  function newPhotoId() {
    let tail = '';
    try {
      const bytes = new Uint8Array(8);
      window.crypto.getRandomValues(bytes);
      bytes.forEach((b) => { tail += (b % 36).toString(36); });
    } catch (err) { tail = Math.random().toString(36).slice(2, 10).padEnd(8, '0'); }
    return 'f_' + Date.now().toString(36) + '_' + tail;
  }

  function fmtRating(value) { return Number(value).toFixed(1); }

  /** 용량을 읽기 쉽게: 812KB, 3.4MB, 8.0GB */
  function fmtBytes(n) {
    const MB = 1024 * 1024;
    if (n >= 1024 * MB) return (n / (1024 * MB)).toFixed(1) + 'GB';
    return n >= MB ? (n / MB).toFixed(1) + 'MB' : Math.round(n / 1024) + 'KB';
  }

  function dateParts(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return { y: y, m: m, d: d, utc: Date.UTC(y, m - 1, d) };
  }

  /** 달력에 있는 날짜인가(2026-02-30 같은 값은 거른다) */
  function isDate(iso) {
    if (typeof iso !== 'string' || !DATE_RE.test(iso)) return false;
    const p = dateParts(iso);
    const back = new Date(p.utc);
    return back.getUTCFullYear() === p.y && back.getUTCMonth() === p.m - 1 && back.getUTCDate() === p.d;
  }

  function fmtDate(iso) {
    const p = dateParts(iso);
    return p.y + '년 ' + p.m + '월 ' + p.d + '일';
  }

  /** 여행 기간. 예: 2026년 8월 14일 ~ 16일 · 2박 3일 / 2026년 8월 14일 · 당일. skipYear 면 앞의 연도를 뺀다. */
  function fmtPeriod(start, end, skipYear) {
    const s = dateParts(start), e = dateParts(end);
    const monthDay = (p) => p.m + '월 ' + p.d + '일';
    const head = (skipYear ? '' : s.y + '년 ') + monthDay(s);
    const nights = Math.round((e.utc - s.utc) / 86400000);
    if (nights < 1) return head + ' · 당일';
    const tail = e.y !== s.y ? e.y + '년 ' + monthDay(e) : e.m !== s.m ? monthDay(e) : e.d + '일';
    return head + ' ~ ' + tail + ' · ' + nights + '박 ' + (nights + 1) + '일';
  }

  /** 검색 비교용: 공백 제거 + 소문자 */
  function norm(text) { return String(text).replace(/\s+/g, '').toLowerCase(); }

  function lsGet(key) { try { return window.localStorage.getItem(key); } catch (err) { return null; } }
  function lsSet(key, value) { try { window.localStorage.setItem(key, value); return true; } catch (err) { return false; } }
  function lsRemove(key) { try { window.localStorage.removeItem(key); } catch (err) { /* 저장소를 쓸 수 없는 환경 */ } }

  /** 별점 표시. 반 개는 ★ 다섯 개를 겹쳐 놓고 채움 폭을 잘라 표현한다. */
  function starsNode(rating) {
    const wrap = h('span', 'stars');
    wrap.setAttribute('role', 'img');
    wrap.setAttribute('aria-label', '별점 ' + fmtRating(rating));
    const bar = h('span', 'stars__bar');
    const fill = h('span', 'stars__fill', '★★★★★');
    fill.style.width = (rating / 5 * 100) + '%';
    bar.append(h('span', 'stars__base', '★★★★★'), fill);
    wrap.append(bar, h('span', 'stars__num', fmtRating(rating)));
    return wrap;
  }

  /** 별점이 있으면 별, 없으면 '별점 없음' 꼬리표 */
  function ratingNode(rating) { return rating === null ? h('span', 'tag', '별점 없음') : starsNode(rating); }

  function heartNode(label) {
    const node = h('span', 'heart', '♥');
    node.setAttribute('role', 'img');
    node.setAttribute('aria-label', label);
    return node;
  }

  function isDialogOpen() { return !!document.querySelector('dialog[open]'); }

  /** 누름 단추 묶음(탭, 지도 종류, 거르기)에서 지금 값을 표시한다. */
  function markPressed(attr, value) {
    document.querySelectorAll('[data-' + attr + ']').forEach((btn) => {
      const on = btn.dataset[attr] === value;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', String(on));
    });
  }

  /* ========== 상태 ========== */

  /** 장소 탭의 거르기 조건(처음 상태). pick 은 'all' | 'liked' | 'tasty', kind·region 은 비면 전체 */
  function noPlaceFilter() { return { pick: 'all', kind: '', region: '', query: '' }; }

  const state = {
    tab: 'map',          // 'map' | 'trips' | 'places'
    mode: 'kr',          // 'kr' | 'world'
    selected: null,      // 선택된 지역(region 객체)
    city: null,          // 선택된 나라에서 고른 도시(목록의 도시 객체). 지역 상세에서만 있다
    sido: '',            // 시·군을 고르고 있는 시·도(손가락으로 시·도를 먼저 눌렀을 때). 지역 상세에서는 비어 있다
    tripId: '',          // 상세를 보고 있는 여행
    placeId: '',         // 상세를 보고 있는 장소
    trail: [],           // 지금 상세까지 거쳐 온 화면들(뒤로 갈 곳은 맨 끝). 목록에서는 비어 있다
    highlight: new Set(), // 윤곽을 강조할 지역들(열려 있는 상세의 지역)
    tripFilter: 'all',   // 'all' | 'liked'
    placeFilter: noPlaceFilter(),
    placeSort: 'recent', // 'recent' | 'rating'
    hover: null,         // 마우스가 올라가 있는 지역
    raw: [],             // 서버가 준 레코드 원본(백업 내보내기, 수정의 기준)
    records: [],         // 정리된 레코드(화면에 쓰는 것)
    agg: null,           // 집계 결과
    serverVersion: null, // 서버 문서 번호(쓰기마다 +1). state.raw 가 온전히 반영한 번호만 담는다
    lastSync: 0,
    loaded: false,       // 서버 또는 캐시에서 한 번이라도 불러왔는가
    offline: false,      // 서버에 못 닿아 저장된 사본을 보는 중(읽기 전용)
    syncing: false,
    token: '',           // 가족 암호. 서버가 맞다고 확인한 것만 담는다. 비어 있으면 기록을 받지도 보여 주지도 않는다
    tokenBase: '',       // 그 암호를 확인받은 서버 주소. 암호는 이 주소로만 보낸다
    tokenKept: false,    // 암호가 이 브라우저에 저장되어 있는가(저장할 수 없는 환경이면 이 탭만 기억한다)
    photosOn: false,     // 서버가 사진을 쓸 수 있다고 알려 줬는가(GET /api/places 의 photosEnabled). 아니면 사진 넣기를 보이지 않는다
    sort: 'recent',
  };

  const regions = { kr: new Map(), world: new Map() }; // key → region
  const sidos = new Map();                             // 시·도 이름 → 그 시·도의 지역들
  let sidoLabels = [];                                 // 낮은 줌에서 쓰는 시도 이름표 후보
  let paintedSido = '';                                // 지도에 윤곽을 그려 둔 시·도
  let labelSido = '';                                  // 이름표를 놓을 때의 시·도
  let viewTouched = false;                             // 앱이 맞춘 뒤로 사용자가 지도를 직접 옮기거나 확대했는가
  let nearCity = false;                                // 앱이 마지막으로 맞춘 화면이 고른 도시의 주변인가(나라 전체가 아니라)
  let autoUntil = 0;                                   // 이 시각까지의 확대·축소는 앱이 맞추는 중인 것
  let map = null;
  let labelLayer = null;
  let cityLayer = null;
  let wholeZoom = 0;                                   // 지금 지도의 전체 보기 줌
  let hoverMarker = null;
  let hoverCity = null;                                // 마우스가 점이나 이름 위에 있는 도시
  let shownLabels = new Map();                         // key → { marker, box, city }. city 는 그 이름을 누르면 고를 도시(없으면 null)
  let shownDots = new Map();                           // 지금 점이 찍혀 있는 도시 → 점의 반지름(누른 곳에서 가까운 도시를 찾는 데 쓴다)
  let markedView = '';                                 // 점과 이름표를 마지막으로 그렸을 때의 화면 위치
  const layers = { kr: null, world: null };
  const wholeBounds = { kr: null, world: null };       // 전체 보기의 범위

  function regionId(scope, key) { return scope + '|' + key; }
  function isHomeCountry(region) { return region.scope === 'world' && region.key === HOME_COUNTRY; }

  /* ========== 레코드 정리 ========== */

  function cleanText(value, max) { return typeof value === 'string' ? value.trim().slice(0, max) : ''; }

  function cleanRating(value) {
    const n = Math.round(Number(value) * 2) / 2;
    return Number.isFinite(n) && n >= 0.5 && n <= 5 ? n : null;
  }

  /** 기록할 수 있는 지역을 찾는다. 경계 데이터에 없거나 대한민국(국내는 시·군으로만 기록)이면 null. */
  function findRegion(scope, key) {
    if ((scope !== 'kr' && scope !== 'world') || typeof key !== 'string') return null;
    const region = regions[scope].get(key);
    return region && !isHomeCountry(region) ? region : null;
  }

  /**
   * 서버 레코드 하나를 화면용으로 정리한다. 쓸 수 없는 레코드는 null(화면에서만 제외, 서버에서 지우지 않는다).
   * 정리된 레코드는 원본을 raw 로 들고 다닌다 — 수정·삭제의 기준이 되고, 앱이 모르는 필드를 보존한다.
   */
  function sanitizeRecord(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) return null;
    const record = raw.type === 'trip' ? sanitizeTrip(raw) : raw.type === 'place' ? sanitizePlace(raw) : null;
    if (!record) return null;
    return Object.assign(record, cleanPhotos(raw.photos), {
      id: raw.id, type: raw.type, memo: cleanText(raw.memo, 1000),
      createdAt: cleanText(raw.createdAt, 40), updatedAt: cleanText(raw.updatedAt, 40), raw: raw,
    });
  }

  /**
   * 기록의 photos 를 쓸 수 있는 것(photos: [{ id, w, h, raw }])과 그 밖의 것(unknownPhotos, 원본 그대로)으로 나눈다.
   * photos 가 없거나 빈 배열이면 둘 다 빈 배열이다. 그 밖의 것은 화면에서만 빼고, 저장할 때 그대로 다시 넣는다.
   */
  function cleanPhotos(value) {
    const photos = [], unknown = [];
    const side = (n) => (Number.isFinite(n) && n > 0 ? Math.round(n) : 0);
    (Array.isArray(value) ? value : []).forEach((item) => {
      const ok = item && typeof item === 'object' && typeof item.id === 'string' && PHOTO_ID_RE.test(item.id) && !photos.some((p) => p.id === item.id);
      if (ok) photos.push({ id: item.id, w: side(item.w), h: side(item.h), raw: item }); else unknown.push(item);
    });
    return { photos: photos, unknownPhotos: unknown };
  }

  /** 여행. 경계 데이터에 없는 지역은 화면 계산에서만 빼고 unknownRegions 에 원본 그대로 둔다. */
  function sanitizeTrip(raw) {
    if (!isDate(raw.startDate) || !isDate(raw.endDate) || raw.endDate < raw.startDate) return null;
    if (!Array.isArray(raw.regions)) return null;
    const known = [], unknown = [];
    raw.regions.forEach((item) => {
      const region = item && typeof item === 'object' ? findRegion(item.scope, item.key) : null;
      if (!region) { unknown.push(item); return; }
      known.push({
        region: region, city: region.scope === 'world' ? cleanText(item.city, 40) : '', cityId: cleanText(item.cityId, 80),
        rating: cleanRating(item.rating), raw: item,
      });
    });
    if (!known.length) return null;
    return {
      title: cleanText(raw.title, 60), startDate: raw.startDate, endDate: raw.endDate,
      liked: raw.liked === true, regions: known, unknownRegions: unknown,
    };
  }

  /** 장소. 별점과 여행 연결은 선택이다. tripId 가 가리키는 여행이 없을 수도 있다(tripOf 참고). */
  function sanitizePlace(raw) {
    const region = findRegion(raw.scope, raw.regionKey);
    const name = cleanText(raw.name, 80);
    if (!region || !name) return null;
    return {
      tripId: typeof raw.tripId === 'string' ? raw.tripId : '',
      region: region, city: region.scope === 'world' ? cleanText(raw.city, 40) : '', cityId: cleanText(raw.cityId, 80),
      rating: cleanRating(raw.rating), name: name, kind: KIND_LABEL[raw.kind] ? raw.kind : 'etc',
      liked: raw.liked === true,
    };
  }

  /** 여행에 담긴 지역 하나(또는 장소가 있는 곳)의 이름. 해외는 도시가 있으면 "일본 오사카". */
  function stopName(stop) { return stop.city ? stop.region.name + ' ' + stop.city : stop.region.name; }

  /** 제목을 비워 둔 여행의 제목: "강원 속초시", "강원 속초시 외 2곳" */
  function autoTitle(stops) {
    if (!stops.length) return '';
    return stopName(stops[0]) + (stops.length > 1 ? ' 외 ' + (stops.length - 1) + '곳' : '');
  }

  function tripTitle(trip) { return trip.title || autoTitle(trip.regions); }

  /* ========== 해외 도시 목록 (data/cities.json) ========== */

  // 목록을 못 받아도 앱은 그대로 동작한다. 그때는 loaded 가 false 이고 도시 검색·추천과 지도의 점만 빠진다.
  // byCountry: 나라 코드 → { list, byName }. byName 은 비교용 이름(다른 이름 포함) → 도시
  let cities = { loaded: false, list: [], byId: new Map(), byCountry: new Map() };

  /** 목록 파일의 배열들을 색인으로 만든다. 비교용 문자열(main, other)은 여기서 한 번만 만든다. */
  function buildCities(rows) {
    const next = { loaded: true, list: [], byId: new Map(), byCountry: new Map() };
    rows.forEach(([id, iso, name, en, lat, lng, ...aliases]) => {
      const region = findRegion('world', iso);
      if (!region) return;
      const city = { id: id, region: region, name: name, pos: [lat, lng], main: [norm(name)], other: aliases.concat(en).map(norm) };
      const country = next.byCountry.get(iso) || next.byCountry.set(iso, { list: [], byName: new Map() }).get(iso);
      next.list.push(city);
      next.byId.set(id, city);
      country.list.push(city);
      country.byName.set(city.main[0], city);
    });
    // 이름을 모두 넣은 뒤에 다른 이름을, 그다음에 영어 이름을 넣는다. 겹치면 먼저 넣은 쪽이 우선이다.
    next.byCountry.forEach((country) => {
      const add = (name, city) => { if (!country.byName.has(name)) country.byName.set(name, city); };
      country.list.forEach((city) => city.other.slice(0, -1).forEach((alias) => add(alias, city)));
      country.list.forEach((city) => add(city.other[city.other.length - 1], city));
    });
    cities = next;
  }

  // 주요 도시 [{ city, rank }] (data/cities-major.json, 중요한 순). 못 받으면 비어 있고, 그때는 다녀온 도시만 지도에 나온다.
  // 목록에 자기 도시가 없는 나라(홍콩, 싱가포르처럼 도시 이름이 나라 이름과 같은 곳)는 나라 자체가 도시처럼 들어 있다(wholeSpot).
  let majors = [];

  /** 나라 자체를 도시처럼 점과 이름으로 보일 때의 값. 고르면 도시 없이 그 나라가 열린다. */
  function wholeSpot(region) { return { id: region.key, region: region, name: region.label, pos: region.center, whole: true }; }

  /** 자기 도시가 목록에 없는 나라인가 */
  function lacksCities(region) { return region.scope === 'world' && !isHomeCountry(region) && cities.loaded && !cities.byCountry.has(region.key); }

  /** 주요 도시 목록이 도착하면 도시 목록과 이어 둔다(도시 목록을 먼저 받아야 한다). */
  function adoptMajors(rows) {
    if (!Array.isArray(rows)) return;
    const spotOf = (id) => {
      const region = cities.byId.has(id) ? null : findRegion('world', id);
      return cities.byId.get(id) || (region && lacksCities(region) ? wholeSpot(region) : null);
    };
    majors = rows.filter(Array.isArray).map(([id, rank]) => ({ city: spotOf(id), rank: rank })).filter((major) => major.city);
    if (map && state.mode === 'world') renderMarks();
  }

  /** 그 나라의 도시 가운데 이름이나 다른 이름이 정확히 맞는 것. 없으면 null. */
  function resolveCity(region, name) {
    const country = region.scope === 'world' ? cities.byCountry.get(region.key) : null;
    return (country && country.byName.get(norm(name))) || null;
  }

  /**
   * 기록(여행의 한 지역이나 장소)의 도시를 목록에서 찾는다. 적힌 이름으로 먼저, 없으면 번호로.
   * 둘이 다르면 화면에 보이는 이름을 믿는다(번호를 모르는 옛 화면에서 이름만 고친 기록).
   */
  function listedCity(stop) {
    if (!stop.city) return null;
    const known = cities.byId.get(stop.cityId);
    return resolveCity(stop.region, stop.city) || (known && known.region === stop.region ? known : null);
  }

  /** 한 나라 안에서 같은 도시인지 견주는 값. 목록에 있으면 번호, 없으면 적은 이름. */
  function cityKey(stop) {
    const city = listedCity(stop);
    return city ? city.id : norm(stop.city);
  }

  /**
   * 저장할 cityId. known 은 이미 번호를 아는 기록들(수정하기 전의 값, 검색에서 고른 도시)이다.
   * 도시 이름이 그대로인데 이 목록으로는 알 수 없는 번호면(목록을 못 받았거나 더 새로운 목록의 번호) 그대로 지킨다.
   * 그 밖에는 이름이 가리키는 도시의 번호다. 이름은 없고 번호만 목록에 있으면(이름이 바뀐 도시) 그 번호를 지킨다.
   */
  function cityIdToSave(region, name, known) {
    const same = known.find((stop) => stop && stop.cityId && stop.region === region && stop.city === name);
    const listed = same ? cities.byId.get(same.cityId) : null;
    if (same && !listed) return same.cityId;
    const city = resolveCity(region, name) || (name && listed && listed.region === region ? listed : null);
    return city ? city.id : '';
  }

  /** 목록이 도착하면 도시 묶음을 다시 계산하고 화면을 다시 그린다(기록이 먼저 그려졌을 수 있다). */
  function adoptCities(rows) {
    try { buildCities(rows); } catch (err) { return; } // 목록이 깨졌으면 못 받은 것과 같이 다룬다
    state.agg = computeAgg(state.records);
    renderAll();
  }

  /* ========== API (저장 서버) ========== */

  /** 이 기기 안에서 도는 주소인가(로컬 개발) */
  function isLocalHost(hostname) { return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'; }

  /**
   * 저장 서버 주소. localStorage 의 travel-log:api-base 로 바꾸는 것은 개발용이라,
   * 이 페이지를 로컬에서 열었고 바꾼 주소도 로컬일 때만 듣는다(배포한 앱에서는 암호가 다른 서버로 나갈 길이 없다).
   */
  function apiBase() {
    const custom = lsGet(LS.apiBase);
    if (custom && isLocalHost(window.location.hostname)) {
      try {
        const url = new URL(custom);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && isLocalHost(url.hostname)) return url.origin;
      } catch (err) { /* 주소가 아니다 */ }
    }
    return API_BASE;
  }

  /* ---------- 가족 암호 ---------- */

  /** 서버와 같은 규칙으로 맞춘다: 앞뒤 공백 제거 + NFC(맥에서 붙여 넣은 한글은 자모가 풀려 있을 수 있다). */
  function normalizePass(text) { return String(text).trim().normalize('NFC'); }

  /**
   * 이 기기에 저장된 암호. 확인받은 서버 주소와 함께 적어 두고, 지금 쓰는 주소와 다르면 없는 것으로 본다
   * (서버 주소가 바뀌었을 때 암호가 그 주소로 나가지 않게).
   */
  function readSavedPass() {
    const text = lsGet(LS.token);
    if (!text) return '';
    let saved = null;
    try { saved = JSON.parse(text); } catch (err) { /* 예전 형식 */ }
    if (saved && typeof saved === 'object') return typeof saved.token === 'string' && saved.base === apiBase() ? saved.token : '';
    return apiBase() === API_BASE ? normalizePass(text) : ''; // 예전 형식(암호 글자만 저장): 기본 서버의 암호로 본다
  }

  function savePass(pass, base) { return lsSet(LS.token, JSON.stringify({ base: base, token: pass })); }

  function apiError(message, status) {
    const err = new Error(message);
    err.status = status || 0; // 0 = 서버에 닿지 못함(요청이 반영됐는지 알 수 없다)
    return err;
  }

  // 사진 요청이 거절된 이유(서버가 준 code)를 알기 쉬운 말로
  const PHOTO_ERRORS = {
    photo_storage_full: '사진 저장 공간이 가득 찼습니다. 설정에서 쓰이지 않는 사진을 정리하거나, 사진이 있는 기록을 지운 뒤 다시 시도해 주세요.',
    photos_disabled: '이 서버에서는 아직 사진을 쓸 수 없습니다. 새로 넣은 사진을 빼고 저장해 주세요.',
    photos_not_ready: '이 서버에서는 아직 사진을 쓸 수 없습니다. 새로 넣은 사진을 빼고 저장해 주세요.',
    photo_too_large: '사진 파일이 너무 커서 올리지 못했습니다. 그 사진을 빼고 다시 저장해 주세요.',
    not_jpeg: '서버가 받지 않는 사진 형식입니다. 그 사진을 빼고 다시 저장해 주세요.',
    photo_has_location: '촬영 위치 정보가 남아 있어 서버가 받지 않았습니다. 그 사진을 빼고 다시 저장해 주세요.',
    photo_exists: '사진 번호가 겹쳐 새 번호로 바꿨습니다. 저장을 한 번 더 눌러 주세요.',
    photo_missing: '기록에 넣은 사진 중 서버에 없는 것이 있어 저장하지 못했습니다.',
    // 사진 저장소(무료 한도 안에서만 쓴다)가 거절했다. 올리기·지우기·받기 중 무엇이었는지는 서버가 알므로 서버가 준 말을 먼저 쓴다.
    photo_daily_limit: '오늘 쓸 수 있는 사진 저장소의 무료 한도를 다 썼습니다. 한국 시간 오전 9시가 지난 뒤에 다시 시도해 주세요.',
    photo_busy: '사진 저장소가 잠시 바쁩니다. 조금 뒤에 다시 시도해 주세요.',
    photo_store_unavailable: '사진 저장소에 잠시 문제가 있습니다. 조금 뒤에 다시 시도해 주세요.',
  };
  const PHOTO_STORE_CODES = ['photo_daily_limit', 'photo_busy', 'photo_store_unavailable'];

  /** wait 는 서버가 알려 준 기다릴 시간(초, 모르면 0) */
  function describeHttpError(status, payload, wait) {
    if (status === 401) return '가족 암호가 바뀌어 저장하지 못했습니다. 암호를 다시 입력한 뒤 한 번 더 눌러 주세요.';
    if (status === 403) return '이 주소에서는 저장 서버를 쓸 수 없습니다(허용되지 않은 주소).';
    if (payload && PHOTO_STORE_CODES.includes(payload.code) && typeof payload.error === 'string' && payload.error) return payload.error;
    if (payload && PHOTO_ERRORS[payload.code]) return PHOTO_ERRORS[payload.code];
    if (status === 409) return '다른 기기에서 먼저 저장했습니다. 설정에서 새로고침한 뒤 다시 시도해 주세요.';
    if (status === 413) return '내용이 너무 깁니다. 메모를 줄여 주세요.';
    if (status === 429) return '이 인터넷 주소에서 틀린 암호가 여러 번 들어와 서버가 잠시 막았습니다. ' + (wait ? '약 ' + wait + '초' : '잠시') + ' 뒤에 다시 시도해 주세요.';
    if (status >= 500) return '저장 서버에 문제가 생겼습니다. 잠시 뒤 다시 시도해 주세요.';
    return (payload && payload.error) || '요청을 처리하지 못했습니다(오류 ' + status + ').';
  }

  /** 서버에 닿지 못한 이유 */
  function describeNetworkError(err) {
    if (window.navigator && window.navigator.onLine === false) return '인터넷에 연결되어 있지 않습니다. 연결을 확인하고 다시 시도해 주세요.';
    if (err && err.name === 'AbortError') return '서버가 응답하지 않습니다(시간 초과). 잠시 뒤 다시 시도해 주세요.';
    return '서버에 연결하지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.';
  }

  /** 429 응답의 Retry-After(초). 없거나 읽을 수 없으면 0 */
  function retryAfter(res) {
    const wait = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('Retry-After')) : NaN;
    return Number.isFinite(wait) && wait > 0 ? Math.ceil(wait) : 0;
  }

  /**
   * 읽기와 쓰기 모두 가족 암호를 Bearer 로 보낸다. 헤더에는 한글을 그대로 실을 수 없어 퍼센트 인코딩한다(서버가 푼다).
   * auth 를 주지 않으면 저장된 암호로, 그 암호를 확인받은 주소로만 보낸다. 암호 화면은 확인할 암호를 auth 로 준다.
   * 저장된 암호에 서버가 401 을 주면(암호가 바뀜) 이 기기의 암호와 기록을 치우고 암호 화면으로 간다.
   * ifMatch 가 숫자면 서버 문서가 그 번호일 때만 쓰게 한다(아니면 서버가 409 로 거절).
   * 실패는 한국어 메시지를 담아 던지고, 서버가 준 본문은 err.payload 에 붙인다.
   * 사진: body 가 Blob 이면 그대로(JPEG) 보내고, opts.blob 이면 성공한 응답을 Blob 으로 돌려준다. opts.timeout 은 기다릴 시간.
   */
  async function apiRequest(method, path, body, ifMatch, auth, opts) {
    const saved = !auth;
    if (saved) {
      if (state.token && state.tokenBase !== apiBase()) lock('서버 주소가 바뀌었습니다. 가족 암호를 다시 입력해 주세요.');
      if (!state.token) { openGate(); throw apiError(describeHttpError(401), 401); }
      auth = { token: state.token, base: state.tokenBase };
    }
    const headers = { Authorization: 'Bearer ' + encodeURIComponent(auth.token) };
    const binary = typeof Blob !== 'undefined' && body instanceof Blob;
    if (body !== undefined) headers['Content-Type'] = binary ? 'image/jpeg' : 'application/json';
    if (typeof ifMatch === 'number') headers['If-Match'] = '"' + ifMatch + '"';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), (opts && opts.timeout) || FETCH_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(auth.base + path, {
        method: method, headers: headers, cache: 'no-store', signal: ctrl.signal,
        body: body === undefined ? undefined : binary ? body : JSON.stringify(body),
      });
    } catch (err) {
      throw apiError(describeNetworkError(err), 0);
    } finally {
      clearTimeout(timer);
    }
    if (res.ok && opts && opts.blob) {
      try { return await res.blob(); } catch (err) { throw apiError(describeNetworkError(err), 0); } // 받다가 끊김
    }
    let payload = null;
    try { payload = await res.json(); } catch (err) { /* 본문이 없거나 JSON 이 아님 */ }
    if (!res.ok) {
      // 그 사이 암호를 새로 넣었으면(다른 암호가 저장돼 있으면) 건드리지 않는다.
      if (res.status === 401 && saved && state.token === auth.token) lock('가족 암호가 바뀌었습니다. 새 암호를 입력해 주세요.');
      const failure = apiError(describeHttpError(res.status, payload, retryAfter(res)), res.status);
      failure.payload = payload;
      throw failure;
    }
    if (!payload || typeof payload !== 'object') throw apiError('서버 응답을 이해하지 못했습니다.', res.status);
    return payload;
  }

  function readCache() {
    try {
      const doc = JSON.parse(lsGet(LS.cache) || 'null');
      return doc && Array.isArray(doc.places) ? doc : null;
    } catch (err) { return null; }
  }

  /** 받아 둔 사본. 암호가 있는 동안에만 남긴다. */
  function writeCache() {
    if (!state.token) return;
    lsSet(LS.cache, JSON.stringify({ savedAt: nowISO(), version: state.serverVersion, places: state.raw }));
  }

  /** 서버가 준 전체 문서로 앱 상태(레코드, 문서 번호, 사본)를 맞춘다. 열려 있는 폼의 입력은 건드리지 않는다. */
  function adoptDocument(doc) {
    state.serverVersion = doc.version;
    state.lastSync = Date.now();
    applyRaw(doc.places);
    writeCache();
  }

  /** 서버에서 전체를 다시 받는다. silent 면 실패해도 화면을 건드리지 않는다. */
  async function sync(opts) {
    if (state.syncing) return;
    if (!state.token) { openGate(); return; } // 암호 없이는 서버에 묻지 않는다
    state.syncing = true;
    renderRefreshButton(!opts.silent);
    try {
      const doc = await apiRequest('GET', '/api/places');
      if (!Array.isArray(doc.places)) throw apiError('서버 응답을 이해하지 못했습니다.', 200);
      state.offline = false;
      hideBanner();
      state.photosOn = doc.photosEnabled === true;
      adoptDocument(doc);
      if (opts.announce) toast('최신 기록을 불러왔습니다.');
    } catch (err) {
      // 401(암호가 바뀜)은 apiRequest 가 이미 암호 화면으로 보냈다. 사본을 보여 주지 않는다.
      if (err.status !== 401 && !opts.silent) enterOffline(err);
    } finally {
      state.syncing = false;
      renderRefreshButton(false);
    }
  }

  /**
   * 서버에서 받지 못했을 때: 저장된 사본으로 보여 주고 쓰기를 막는다. 암호가 저장된 기기에서만 여기로 온다.
   * 서버가 답은 했지만 거절한 경우(잠시 막힘, 서버 문제 등)에는 그 이유를 알린다.
   */
  function enterOffline(err) {
    const cache = state.loaded ? null : readCache();
    const hasCopy = state.loaded || !!cache;
    const refused = err && err.status ? err.message : '';
    state.offline = true;
    if (!state.loaded) applyRaw(cache ? cache.places : []);
    showBanner(refused
      ? refused + (hasCopy ? ' 저장된 사본을 보여 줍니다(읽기 전용).' : ' 저장된 사본이 없어 빈 화면을 보여 줍니다(읽기 전용).')
      : hasCopy
        ? '서버에 연결하지 못해 저장된 사본을 보여 줍니다(읽기 전용).'
        : '서버에 연결하지 못했습니다. 저장된 사본이 없어 빈 화면을 보여 줍니다(읽기 전용).',
    '다시 시도', () => sync({ announce: true }));
  }

  /**
   * 쓰기가 성공한 뒤에만 화면 데이터를 바꾼다.
   * 서버 번호가 내가 아는 번호 바로 다음이 아니면 그 사이 다른 기기가 쓴 것이다. 이때는 문서 번호를 올리지 않고
   * (올리면 못 받은 변경을 본 것으로 쳐서 다음 수정이 남의 변경을 말없이 덮는다) 조용히 전체를 다시 받는다.
   */
  function commitWrite(version, mutate) {
    const inOrder = typeof version === 'number' && version === state.serverVersion + 1;
    if (inOrder) state.serverVersion = version;
    state.lastSync = Date.now();
    applyRaw(mutate(state.raw));
    writeCache();
    if (!inOrder) sync({ silent: true });
  }

  /* ---------- 쓰기와 충돌 ---------- */

  // 보냈지만 응답을 못 받은 레코드(id → 보낸 것들). 서버에 반영됐을 수 있으므로,
  // 다시 저장할 때 서버에 있는 것이 이것과 같으면 다른 기기가 아니라 내가 쓴 것으로 본다.
  const unconfirmed = new Map();

  /** 키 순서와 상관없이 내용이 같은지 비교하기 위한 문자열 */
  function canon(value) {
    if (Array.isArray(value)) return '[' + value.map(canon).join(',') + ']';
    if (value && typeof value === 'object') {
      return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canon(value[k])).join(',') + '}';
    }
    return JSON.stringify(value === undefined ? null : value);
  }

  /** 두 레코드의 내용이 같은가. 둘 다 없으면(null) 같은 것으로 본다. */
  function sameRecord(a, b) { return a && b ? canon(a) === canon(b) : !a && !b; }

  /**
   * 레코드 한 건을 쓰거나 지운다.
   *   op = { id, record(저장할 내용) | remove: true, base(폼을 열 때의 원본, 없던 기록이면 null), version(그때의 문서 번호) }
   * 새 기록은 version 을 null 로 주어 조건 없이 보낸다. 그 밖에는 If-Match 로 보낸다.
   * 문서 번호는 문서 전체의 것이라 다른 기록이 바뀌어도 409 가 난다. 409 가 오면 서버가 준 최신 문서로 화면을 맞추고,
   * 같은 id 의 기록이 base 와 같으면(다른 기록만 바뀜) 새 번호로 다시 보낸다.
   * 그 기록이 바뀌었거나 지워졌으면 덮지 않고 { conflict: { theirs, version } } 을 돌려준다(theirs 가 null 이면 지워진 것).
   * 끝났으면 { conflict: null }. 그 밖의 실패는 던진다.
   */
  async function runWrite(op) {
    const path = '/api/places' + (op.remove ? '/' + encodeURIComponent(op.id) : '');
    const drop = (raw) => raw.filter((r) => r.id !== op.id);
    let version = op.version;
    for (let attempt = 0; attempt <= CONFLICT_RETRIES; attempt++) {
      try {
        const res = await apiRequest(op.remove ? 'DELETE' : 'POST', path, op.remove ? undefined : op.record, version);
        const saved = res.place && res.place.id === op.id ? res.place : op.record;
        commitWrite(res.version, op.remove ? drop : (raw) => (raw.some((r) => r.id === op.id)
          ? raw.map((r) => (r.id === op.id ? saved : r))
          : raw.concat([saved])));
        unconfirmed.delete(op.id);
        return { conflict: null };
      } catch (err) {
        if (!err.status && !op.remove) unconfirmed.set(op.id, (unconfirmed.get(op.id) || []).concat([op.record]));
        if (op.remove && err.status === 404) { commitWrite(null, drop); return { conflict: null }; } // 이미 지워진 기록
        if (err.status !== 409) throw err;
        const current = err.payload && err.payload.current;
        if (!current || !Array.isArray(current.places) || typeof current.version !== 'number') throw err;
        adoptDocument(current);
        const theirs = current.places.find((r) => r && r.id === op.id) || null;
        if (op.remove && !theirs) return { conflict: null }; // 다른 기기가 먼저 지웠다
        const mine = unconfirmed.get(op.id) || [];
        if (!sameRecord(theirs, op.base) && !mine.some((sent) => sameRecord(sent, theirs))) {
          return { conflict: { theirs: theirs, version: current.version } };
        }
        version = current.version;
      }
    }
    throw apiError('다른 기기에서 계속 저장하고 있어 끝내지 못했습니다. 잠시 뒤 다시 시도해 주세요.', 409);
  }

  /* ========== 사진 ========== */

  // 사진 파일은 암호를 실어 fetch 로 받는다(<img src="서버 주소"> 로는 암호를 보낼 수 없다).
  // 받은 사진은 이 기기에 보관해 두고(Cache Storage, 크기별 장수 상한) 다시 받지 않는다.
  // 암호를 치울 때(lock) 보관한 것과 화면에 떠 있는 것을 모두 지운다.
  const photoStore = {
    epoch: 0,                                      // 암호를 치울 때마다 +1. 그 전에 시작한 받기·보관은 버린다
    memory: { full: new Map(), thumb: new Map() }, // 번호 → Blob. 목록을 다시 그릴 때 깜빡이지 않게 잠깐 들고 있는 것
    pending: new Map(),                            // 받고 있는 것: 'thumb/f_…' → Promise
    watcher: null,                                 // 화면에 보이는지 지켜보는 것(IntersectionObserver)
  };

  /** 사진 경로. size 를 주지 않으면 사진 1장 전체(지우기)의 경로다. */
  function photoPath(id, size) { return '/api/photos/' + id + (size ? '/' + size : ''); }

  function photoAlt(name, index, total) { return name + ' 사진 ' + (index + 1) + '/' + total; }

  /** 기록(서버 원본)에 적힌 사진 번호들. 앱이 모르는 모양의 항목도 번호가 맞으면 넣는다. */
  function photoIdsIn(raw) {
    return (raw && Array.isArray(raw.photos) ? raw.photos : [])
      .map((item) => (item && typeof item === 'object' ? item.id : null))
      .filter((id) => typeof id === 'string' && PHOTO_ID_RE.test(id));
  }

  function rememberPhoto(id, size, blob) {
    const held = photoStore.memory[size];
    held.delete(id);
    held.set(id, blob);
    if (held.size > PHOTO_MEMORY_MAX[size]) held.delete(held.keys().next().value);
  }

  /** 이 기기의 사진 보관함. 쓸 수 없는 환경(오래된 브라우저, 사생활 보호 모드 등)이면 null — 그때는 매번 받는다. */
  async function photoCache(size) {
    try { return window.caches ? await window.caches.open(PHOTO_CACHE[size]) : null; } catch (err) { return null; }
  }

  /** 사진을 이 기기에 보관한다. 상한을 넘으면 먼저 넣은 것부터 버린다. 보관하지 못해도 보여 주는 데는 지장이 없다. */
  async function keepPhoto(id, size, blob, epoch) {
    if (epoch !== photoStore.epoch) return;
    rememberPhoto(id, size, blob);
    try {
      const cache = await photoCache(size);
      if (!cache || epoch !== photoStore.epoch) return;
      await cache.put(state.tokenBase + photoPath(id, size), new Response(blob, { headers: { 'Content-Type': 'image/jpeg' } }));
      const keys = await cache.keys();
      for (const key of keys.slice(0, Math.max(0, keys.length - PHOTO_CACHE_MAX[size]))) await cache.delete(key);
      if (epoch !== photoStore.epoch) dropPhotoCopies(); // 넣는 사이에 암호를 치웠다
    } catch (err) { /* 보관 실패(용량 부족 등) */ }
  }

  /** 이 기기에 보관한 사진을 모두 지운다. */
  function dropPhotoCopies() {
    try {
      if (window.caches) Object.keys(PHOTO_CACHE).forEach((size) => { window.caches.delete(PHOTO_CACHE[size]).catch(() => {}); });
    } catch (err) { /* 보관함을 쓸 수 없는 환경 */ }
  }

  /** 서버에서 지운 사진 한 장을 이 기기에서도 지운다. */
  function dropPhotoCopy(id) {
    const base = state.tokenBase;
    Object.keys(PHOTO_CACHE).forEach((size) => {
      photoStore.memory[size].delete(id);
      photoCache(size).then((cache) => (cache ? cache.delete(base + photoPath(id, size)) : null)).catch(() => {});
    });
  }

  /**
   * 암호를 치울 때: 들고 있던 사진과 보관한 사진을 지우고, 화면에 떠 있는 사진을 내린다.
   * 목록과 상세의 사진은 lock 이 화면을 비우면서 사라진다. 여기서는 크게 보기를 닫고, 폼의 사진 칸을 맞춘다 —
   * 열려 있는 폼은 새로 고른 사진(이 기기에서 방금 고른 것)만 남기고, 닫혀 있는 폼은 비운다.
   */
  function forgetPhotos() {
    photoStore.epoch += 1;
    photoStore.memory.full.clear();
    photoStore.memory.thumb.clear();
    photoStore.pending.clear();
    dropPhotoCopies();
    closeViewer();
    [['dlg-trip', tripForm], ['dlg-place', placeForm]].forEach(([dialogId, form]) => {
      if (!form.photos) return;
      if ($(dialogId).open) form.photos.render(); else form.photos.reset();
    });
  }

  /** 사진 한 장(Blob). 들고 있는 것 → 보관한 것 → 서버 순으로 찾는다. 같은 사진을 동시에 두 번 받지 않는다. */
  function loadPhoto(id, size) {
    const held = photoStore.memory[size].get(id);
    if (held) return Promise.resolve(held);
    const key = size + '/' + id;
    if (!photoStore.pending.has(key)) {
      const job = fetchPhoto(id, size).finally(() => { if (photoStore.pending.get(key) === job) photoStore.pending.delete(key); });
      photoStore.pending.set(key, job);
    }
    return photoStore.pending.get(key);
  }

  /** 서버에 닿지 못하는 동안(읽기 전용)에는 보관한 것만 보여 준다. 받는 사이에 암호를 치웠으면 버린다. */
  async function fetchPhoto(id, size) {
    const epoch = photoStore.epoch;
    const locked = () => apiError('암호를 지워 사진을 보여 주지 않습니다.', 401);
    if (!state.token) throw locked();
    const cache = await photoCache(size);
    let blob = null;
    try {
      const hit = cache ? await cache.match(state.tokenBase + photoPath(id, size)) : null;
      if (hit) blob = await hit.blob();
    } catch (err) { /* 보관한 것을 읽지 못하면 새로 받는다 */ }
    if (epoch !== photoStore.epoch) throw locked();
    if (blob) { rememberPhoto(id, size, blob); return blob; }
    if (state.offline) throw apiError('서버에 연결되지 않아 사진을 받지 못했습니다.', 0);
    const got = await apiRequest('GET', photoPath(id, size), undefined, undefined, undefined, { blob: true, timeout: PHOTO_TIMEOUT_MS });
    if (epoch !== photoStore.epoch) throw locked();
    blob = new Blob([got], { type: 'image/jpeg' }); // 서버가 뭐라고 했든 사진으로만 다룬다
    keepPhoto(id, size, blob, epoch);
    return blob;
  }

  /** Blob 을 그림으로 보여 준다. 만든 주소(blob:)는 그림이 뜨면(또는 실패하면) 바로 놓아 준다. */
  function showBlob(img, blob) {
    const url = URL.createObjectURL(blob);
    img.onload = img.onerror = () => { img.onload = img.onerror = null; URL.revokeObjectURL(url); };
    img.src = url;
  }

  /** 화면에 보일 때 채우도록 맡긴다. 지켜볼 방법이 없는 브라우저면 false(바로 채운다). */
  function watchPhoto(box) {
    if (!window.IntersectionObserver) return false;
    if (!photoStore.watcher) {
      photoStore.watcher = new window.IntersectionObserver((entries) => entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        photoStore.watcher.unobserve(entry.target);
        if (entry.target.fill) entry.target.fill();
      }), { rootMargin: '200px' });
    }
    photoStore.watcher.observe(box);
    return true;
  }

  /**
   * 사진 한 장의 틀. 자리(크기는 스타일시트가 정한다)를 먼저 잡고, 화면에 보일 때 받아서 채운다.
   * 받지 못하면(인터넷이 끊겼고 보관한 것도 없음, 서버에 없음) 자리와 짧은 안내만 남는다.
   * 받지 못한 것은 기억해 두지 않고 기록도 건드리지 않는다 — 화면을 다시 그리면 다시 받는다
   * (다른 기기가 방금 올린 사진은 서버에서 1분쯤 뒤에 보일 수 있다).
   * eager 면 보일 때를 기다리지 않는다(크게 보기, 폼).
   */
  function photoNode(id, size, alt, extraClass, eager) {
    const box = h('span', 'photo' + (extraClass ? ' ' + extraClass : ''));
    const img = h('img', 'photo__img');
    img.alt = alt;
    img.draggable = false;
    box.append(img);
    const held = photoStore.memory[size].get(id);
    if (held) { showBlob(img, held); return box; }
    box.fill = async () => {
      const epoch = photoStore.epoch;
      box.fill = null;
      try {
        const blob = await loadPhoto(id, size);
        if (epoch === photoStore.epoch) showBlob(img, blob);
      } catch (err) {
        box.append(h('span', 'photo__note', size === 'full' ? '사진을 불러오지 못했습니다.' : '받지 못함'));
      }
    };
    if (eager || !watchPhoto(box)) box.fill();
    return box;
  }

  /** 목록 한 줄의 대표 사진(첫 사진). 사진이 없는 기록은 줄을 건드리지 않는다(예전 모양 그대로). */
  function addRowThumb(btn, record, name) {
    if (!record.photos.length) return;
    btn.classList.add('has-thumb');
    btn.append(photoNode(record.photos[0].id, 'thumb', photoAlt(name, 0, record.photos.length), 'row-thumb'));
  }

  /* ---------- 상세의 작은 사진들과 크게 보기 ---------- */

  // 크게 보기에서 넘겨 볼 사진들: [{ photo, name(어느 여행·장소의 사진인지), at(그 기록 안의 순서), of(그 기록의 사진 수) }]
  const viewer = { items: [], at: 0, touch: null };

  function viewerItems(record, name) {
    return record.photos.map((photo, i) => ({ photo: photo, name: name, at: i, of: record.photos.length }));
  }

  /** 작은 사진 버튼들. items 는 이 줄에 놓을 것, all 은 누른 뒤 크게 보기에서 넘겨 볼 전체. 버튼 이름은 사진의 대체 글자다. */
  function photoButtons(items, all) {
    return items.map((item) => {
      const li = h('li');
      const btn = h('button', 'photo-btn');
      btn.type = 'button';
      btn.append(photoNode(item.photo.id, 'thumb', photoAlt(item.name, item.at, item.of) + ' 크게 보기'));
      btn.addEventListener('click', () => openViewer(all, all.indexOf(item)));
      li.append(btn);
      return li;
    });
  }

  /** 상세 화면의 사진 줄. prefix 는 trip | place. 사진이 없으면 제목까지 숨긴다. */
  function renderPhotoStrip(prefix, items, all) {
    $(prefix + '-photos-box').hidden = !items.length;
    $(prefix + '-photo-count').textContent = items.length ? String(items.length) : '';
    $(prefix + '-photos').replaceChildren(...photoButtons(items, all));
  }

  function openViewer(items, at) {
    if (!items.length) return;
    viewer.items = items;
    viewer.at = Math.max(0, at);
    renderViewer();
    if (!$('dlg-photo').open) $('dlg-photo').showModal();
  }

  function renderViewer() {
    const item = viewer.items[viewer.at];
    $('pv-caption').textContent = item.name + ' · ' + (item.at + 1) + ' / ' + item.of;
    $('pv-stage').replaceChildren(photoNode(item.photo.id, 'full', photoAlt(item.name, item.at, item.of), '', true));
    $('pv-prev').disabled = viewer.at === 0;
    $('pv-next').disabled = viewer.at === viewer.items.length - 1;
  }

  function stepViewer(by) {
    const next = viewer.at + by;
    if (!$('dlg-photo').open || next < 0 || next >= viewer.items.length) return;
    viewer.at = next;
    renderViewer();
  }

  function closeViewer() {
    if ($('dlg-photo').open) $('dlg-photo').close();
    viewer.items = [];
    viewer.touch = null;
    $('pv-stage').replaceChildren();
    $('pv-caption').textContent = '';
  }

  /* ---------- 올리기 전에 기기에서 줄이기 ---------- */

  /** 긴 쪽이 max 를 넘지 않게 새 캔버스에 그린다(키우지는 않는다). 투명한 곳은 흰색으로 채운다(JPEG 에는 투명이 없다). */
  function drawScaled(source, w, hgt, max) {
    const scale = Math.min(1, max / Math.max(w, hgt));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(hgt * scale));
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  function canvasJpeg(canvas, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob && blob.type === 'image/jpeg' ? resolve(blob) : reject(new Error('JPEG 로 만들지 못했습니다.'))), 'image/jpeg', quality);
    });
  }

  /**
   * 고른 파일 하나를 올릴 사진으로 만든다: 긴 쪽 1600 의 큰 사진과 목록용 작은 사진(둘 다 JPEG).
   * 원본 파일은 올리지 않는다. 그림을 풀어 캔버스에 다시 그린 것만 올리므로 촬영 위치 같은 숨은 정보가 따라가지 않는다.
   * 브라우저는 <img> 를 사진에 적힌 방향대로 세워서 풀어 주므로(naturalWidth·naturalHeight 도 세운 뒤의 값) 그대로 그리면 방향이 맞는다.
   * 풀어 놓은 큰 그림과 캔버스는 끝나자마자 놓아 준다(폰에서 여러 장을 이어서 처리해도 메모리가 쌓이지 않게).
   * 읽을 수 없는 파일(사진이 아님, 이 브라우저가 모르는 형식)이면 던진다.
   */
  async function preparePhoto(file) {
    if (file.type && !/^image\//.test(file.type)) throw new Error('사진이 아닙니다.');
    const url = URL.createObjectURL(file);
    const img = document.createElement('img');
    const canvases = [];
    try {
      await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url; });
      if (!img.naturalWidth || !img.naturalHeight) throw new Error('크기를 알 수 없습니다.');
      const big = drawScaled(img, img.naturalWidth, img.naturalHeight, PHOTO_PX.full);
      canvases.push(big);
      let full = await canvasJpeg(big, PHOTO_QUALITY.full);
      if (full.size > PHOTO_MAX_BYTES.full) full = await canvasJpeg(big, PHOTO_QUALITY.low);
      const small = drawScaled(big, big.width, big.height, PHOTO_PX.thumb);
      canvases.push(small);
      const thumb = await canvasJpeg(small, PHOTO_QUALITY.thumb);
      if (full.size > PHOTO_MAX_BYTES.full || thumb.size > PHOTO_MAX_BYTES.thumb) throw new Error('줄여도 너무 큽니다.');
      return { id: newPhotoId(), w: big.width, h: big.height, raw: null, blobs: { full: full, thumb: thumb }, done: { full: false, thumb: false } };
    } finally {
      img.onload = img.onerror = null;
      img.removeAttribute('src');
      URL.revokeObjectURL(url);
      canvases.forEach((canvas) => { canvas.width = canvas.height = 0; });
    }
  }

  /* ---------- 폼의 사진 칸 (여행 폼과 장소 폼이 하나씩 갖는다) ---------- */

  /**
   * prefix 는 폼의 id 머리글자(tf, pf).
   *   items  사진들. 순서가 곧 저장 순서이고 맨 앞이 대표 사진이다.
   *          저장돼 있던 사진은 raw(기록에 적힌 원본 항목)를, 새로 고른 사진은 blobs(줄인 파일)와 done(크기별로 올렸는가)을 갖는다.
   *   keep   앱이 모르는 모양의 항목(그대로 다시 저장한다)
   *   on     이 폼에서 사진을 고칠 수 있는가. 서버가 사진을 쓸 수 있다고 한 때만이고, 아니면 기록의 photos 를 건드리지 않는다.
   *   base   폼을 열 때 기록에 있던 사진 번호 — 저장 뒤에 쓰이지 않게 됐으면 지운다
   *   gone   올린(올리다 만) 뒤에 폼에서 뺀 새 사진의 번호 — 마찬가지로 저장 뒤나 폼을 닫을 때 지운다
   */
  function photoField(prefix) {
    const field = { items: [], keep: [], on: false, busy: false, session: 0, base: [], gone: [] };
    const node = (name) => $(prefix + '-photo' + name);
    const note = (text) => { node('-note').textContent = text; node('-note').hidden = !text; };
    const setBusy = (busy) => { field.busy = busy; node('-input').disabled = busy; };
    const uploaded = (item) => Boolean(item.blobs && (item.done.full || item.done.thumb)); // 새 사진이고, 서버에 (일부라도) 올라가 있다

    function move(from, by) {
      const item = field.items.splice(from, 1)[0];
      field.items.splice(from + by, 0, item);
      note('');
      field.render();
    }

    function button(text, label, off, onClick) {
      const btn = h('button', 'btn btn--small', text);
      btn.type = 'button';
      btn.disabled = off;
      btn.setAttribute('aria-label', label);
      btn.addEventListener('click', onClick);
      return btn;
    }

    field.render = () => {
      const total = field.items.length;
      node('-count').textContent = total ? total + '/' + MAX_PHOTOS : '';
      node('s').replaceChildren(...field.items.map((item, i) => {
        const li = h('li', 'photo-item');
        const name = (i + 1) + '번째 사진';
        let box;
        if (item.blobs) { // 새로 고른 사진은 줄여 둔 파일로 바로 보여 준다
          box = h('span', 'photo');
          const img = h('img', 'photo__img');
          img.alt = name;
          box.append(img);
          showBlob(img, item.blobs.thumb);
        } else {
          box = photoNode(item.id, 'thumb', name, '', true);
        }
        const side = h('div', 'photo-item__side');
        const btns = h('div', 'photo-item__btns');
        btns.append(
          button('앞으로', name + ' 앞으로 옮기기', i === 0, () => move(i, -1)),
          button('뒤로', name + ' 뒤로 옮기기', i === total - 1, () => move(i, 1)),
          button('빼기', name + ' 빼기', false, () => {
            field.items.splice(i, 1);
            if (uploaded(item)) field.gone.push(item.id);
            note('');
            field.render();
          })
        );
        side.append(h('span', 'photo-item__tag', (i === 0 ? '대표 사진' : name) + (item.blobs ? ' · 새 사진' : '')), btns);
        li.append(box, side);
        return li;
      }));
    };

    /** 폼을 열 때: 기록의 사진으로 채운다(record 가 없으면 새 기록). 앞서 준비하던 사진은 버린다. */
    field.open = (record) => {
      const old = record ? record.raw.photos : undefined;
      field.close(); // 앞서 닫은 폼의 close 이벤트가 아직 오지 않았을 수 있다
      field.on = state.photosOn && (old === undefined || Array.isArray(old));
      field.items = record ? record.photos.map((photo) => ({ id: photo.id, w: photo.w, h: photo.h, raw: photo.raw, blobs: null })) : [];
      field.keep = record ? record.unknownPhotos : [];
      field.base = field.items.map((item) => item.id);
      field.gone = [];
      node('-field').hidden = !field.on;
      node('-input').value = '';
      note('');
      field.render();
    };

    /** 들고 있던 사진(줄인 파일 포함)을 놓는다. on 도 꺼서, 다시 열기 전에는 이 칸이 기록의 사진을 바꾸지 못하게 한다. */
    field.reset = () => {
      field.session += 1;
      setBusy(false);
      Object.assign(field, { on: false, items: [], keep: [], base: [], gone: [] });
    };

    /**
     * 폼이 닫힐 때(저장 성공, 취소, Esc): 올렸지만 어느 기록에도 들어가지 못한 새 사진을 서버에서 지우고, 들고 있던 것을 놓는다.
     * 저장에 성공했으면 그 사진들은 기록에 들어 있으므로 지워지지 않는다.
     */
    field.close = () => {
      sweepPhotos(field.touched().filter((id) => !field.base.includes(id)));
      field.reset();
    };

    /**
     * 고른 파일들을 넣는다. 한 장씩 차례로 줄인다(큰 사진 여러 장을 한꺼번에 풀면 폰의 메모리가 모자란다).
     * 10장을 넘는 것은 넣지 않고, 읽을 수 없는 파일은 어느 파일인지 알려 준다.
     */
    field.add = async (files) => {
      if (field.busy || !files.length) return;
      const session = field.session;
      const picked = files.slice(0, Math.max(0, MAX_PHOTOS - field.items.length - field.keep.length));
      const failed = [];
      setBusy(true);
      for (let i = 0; i < picked.length; i++) {
        note('사진을 준비하고 있습니다… ' + picked.length + '장 중 ' + (i + 1) + '장');
        let item = null;
        try { item = await preparePhoto(picked[i]); } catch (err) { failed.push(picked[i].name || '이름 없는 파일'); }
        if (session !== field.session) return; // 그 사이 폼을 닫았거나 다른 기록으로 다시 열었다
        if (item) { field.items.push(item); field.render(); }
      }
      setBusy(false);
      const lines = [];
      if (failed.length) lines.push(failed.join(', ') + ': 읽을 수 없는 형식이라 넣지 못했습니다. JPEG 나 PNG 사진으로 다시 골라 주세요.');
      if (picked.length < files.length) lines.push('사진은 ' + MAX_PHOTOS + '장까지 넣을 수 있어 ' + (files.length - picked.length) + '장은 넣지 못했습니다.');
      note(lines.join(' '));
    };

    /** 새 사진을 차례로 올린다. 이미 올린 것은 건너뛴다. onProgress(지금 올리는 순번, 올릴 장수) */
    field.upload = async (onProgress) => {
      const todo = field.items.filter((item) => item.blobs && !(item.done.full && item.done.thumb));
      for (let i = 0; i < todo.length; i++) {
        const item = todo[i];
        onProgress(i + 1, todo.length);
        for (const size of ['thumb', 'full']) {
          if (item.done[size]) continue;
          try {
            await apiRequest('PUT', photoPath(item.id, size), item.blobs[size], undefined, undefined, { timeout: PHOTO_TIMEOUT_MS });
          } catch (err) {
            // 번호가 겹쳤다(그 번호에 다른 사진이 있다): 새 번호로 처음부터 다시 올린다.
            // 겹친 번호의 사진은 남의 것일 수 있으므로 지우지 않는다(먼저 올린 작은 사진이 남았다면 "쓰이지 않는 사진 정리"가 치운다).
            if (err.payload && err.payload.code === 'photo_exists') Object.assign(item, { id: newPhotoId(), done: { full: false, thumb: false } });
            throw err;
          }
          item.done[size] = true;
          keepPhoto(item.id, size, item.blobs[size], photoStore.epoch); // 방금 올린 사진은 다시 받지 않는다
        }
      }
    };

    /** 서버에 없다고 한 사진들: 새 사진(줄인 파일을 들고 있다)은 다시 올리게 하고, 저장돼 있던 사진은 뺀다. 뺀 수를 돌려준다. */
    field.lost = (ids) => {
      const before = field.items.length;
      field.items = field.items.filter((item) => {
        if (!ids.includes(item.id) || !item.blobs) return !ids.includes(item.id);
        item.done = { full: false, thumb: false };
        return true;
      });
      field.render();
      return before - field.items.length;
    };

    /** 이 폼이 서버에서 알던 사진 번호들: 폼을 열 때 있던 것, 올린(올리다 만) 새 사진, 올린 뒤에 뺀 새 사진 */
    field.touched = () => field.base.concat(field.gone, field.items.filter(uploaded).map((item) => item.id));

    /** 기록에 적을 photos. 사진을 고칠 수 없는 폼이면 undefined(기록의 값을 그대로 둔다). 사진이 없던 기록에 빈 배열을 새로 만들지 않는다. */
    field.value = (old) => {
      if (!field.on) return undefined;
      const list = field.items.map((item) => item.raw || { id: item.id, w: item.w, h: item.h }).concat(field.keep);
      return list.length || (old && old.photos !== undefined) ? list : undefined;
    };

    node('-input').addEventListener('change', () => {
      const files = Array.from(node('-input').files || []);
      node('-input').value = ''; // 같은 파일을 다시 골라도 change 가 오게
      field.add(files);
    });
    return field;
  }

  /**
   * 폼이 닫히면 사진 칸을 치운다. close 이벤트는 닫은 뒤 한 박자 늦게 온다(화면이 가려져 있으면 더 늦다).
   * 그 사이 폼을 다시 열었다면 늦게 온 이벤트가 새로 연 폼의 사진을 비우지 않게 한다 — 비운 채 저장하면 기록에서 사진이 빠진다.
   */
  function onFormClosed(dialogId, form) {
    $(dialogId).addEventListener('close', () => { if (!$(dialogId).open) form.photos.close(); });
  }

  /** 폼이 만든 레코드에 사진 칸의 값을 얹는다. */
  function withPhotos(field, old, record) {
    const photos = field.value(old);
    if (photos !== undefined) record.photos = photos;
    return record;
  }

  /* ---------- 쓰이지 않게 된 사진 지우기 ---------- */

  let sweeping = Promise.resolve(); // 지우기 요청은 차례로 보낸다

  /** 충돌 창에서 본 "다른 기기의 내용"에 있던 사진들(그 기록의 것일 때만) */
  function theirPhotoIds(id) {
    return conflict.op && conflict.op.id === id && conflict.info ? photoIdsIn(conflict.info.theirs) : [];
  }

  /**
   * 기록 저장(또는 삭제)이 끝난 뒤에 부른다: ids 가운데 이제 어느 기록에도 쓰이지 않는 사진을 서버에서 지운다.
   * 지금 화면의 기록(방금 끝난 저장이 반영된 것)을 기준으로 고르고, 서버도 기록이 쓰는 사진은 거절한다(다른 기기가 그 사이 넣었을 때).
   * 지우지 못해도 알리지 않는다 — 기록 저장은 이미 끝난 일이고, 남은 사진은 설정의 "쓰이지 않는 사진 정리"가 치운다.
   */
  function sweepPhotos(ids) {
    const used = new Set([].concat(...state.raw.map(photoIdsIn)));
    const gone = Array.from(new Set(ids)).filter((id) => !used.has(id));
    if (!gone.length || !state.token || state.offline) return;
    sweeping = sweeping.then(async () => {
      for (const id of gone) {
        if (!state.token) return;
        try { await apiRequest('DELETE', photoPath(id)); dropPhotoCopy(id); } catch (err) {
          // 남겨 둔다. 사진 저장소가 거절했으면(오늘 지우기 한도 등) 남은 것도 안 될 것이므로 더 보내지 않는다.
          if (err.payload && PHOTO_STORE_CODES.includes(err.payload.code)) return;
        }
      }
    });
  }

  /**
   * 저장이 "기록에 넣은 사진이 서버에 없다"로 거절됐을 때(다른 기기가 그 사진을 지웠다): 그 사진들을 보낼 내용에서 뺀다.
   * 뺐으면 그 수를 돌려주고 오류 문구를 다음에 할 일로 바꾼다. 다른 실패면 0 이고 아무것도 바꾸지 않는다.
   * 이미 보낸 내용(unconfirmed 가 들고 있을 수 있다)은 고치지 않고 새 레코드로 바꿔 끼운다.
   */
  function dropLostPhotos(err, op) {
    const lost = err.payload && err.payload.code === 'photo_missing' && Array.isArray(err.payload.missing) ? err.payload.missing : [];
    if (!lost.length || !op.record || !Array.isArray(op.record.photos)) return 0;
    const left = op.record.photos.filter((item) => !(item && lost.includes(item.id)));
    const count = op.record.photos.length - left.length;
    if (!count) return 0;
    op.record = Object.assign({}, op.record, { photos: left });
    err.message = '다른 기기에서 지운 사진 ' + count + '장은 되살릴 수 없어 뺐습니다. 한 번 더 눌러 주세요.';
    return count;
  }

  /* ========== 집계 (레코드가 바뀔 때 한 번 계산해 지도와 패널이 같이 쓴다) ========== */

  /**
   * 지역(또는 도시) 하나의 요약.
   * 점수는 여행에서 매긴 별점의 평균 → 없으면 장소 별점의 평균 → 둘 다 없으면 null(별점 없음).
   * 별점을 매기지 않은 장소는 평균에서 뺀다.
   */
  function summarize(visits, tripRatings, places) {
    const avg = mean(tripRatings);
    return {
      tripCount: visits.length,
      placeCount: places.length,
      avg: avg !== null ? avg : mean(places.map((p) => p.rating).filter((r) => r !== null)),
      lastVisit: visits.reduce((latest, v) => (v.trip.endDate > latest ? v.trip.endDate : latest), ''),
    };
  }

  /** 지역(또는 그 안의 도시) 묶음에 여행의 한 지역을 더한다. 같은 여행이 두 번 들어와도 여행은 한 번만 센다. */
  function addStop(bucket, trip, stop) {
    let visit = bucket.visits.find((v) => v.trip === trip);
    if (!visit) { visit = { trip: trip, ratings: [], rating: null }; bucket.visits.push(visit); }
    if (stop.rating !== null) {
      visit.ratings.push(stop.rating);
      visit.rating = mean(visit.ratings); // 이 여행이 이 지역에 준 별점
      bucket.tripRatings.push(stop.rating);
    }
  }

  function newBucket() { return { visits: [], tripRatings: [], places: [] }; }

  function computeAgg(records) {
    const trips = records.filter((r) => r.type === 'trip')
      .sort((a, b) => b.startDate.localeCompare(a.startDate) || b.createdAt.localeCompare(a.createdAt));
    const places = records.filter((r) => r.type === 'place');
    const byRegion = new Map();
    const entryOf = (region) => {
      const id = regionId(region.scope, region.key);
      if (!byRegion.has(id)) byRegion.set(id, Object.assign(newBucket(), { region: region, cityMap: new Map() }));
      return byRegion.get(id);
    };
    // 같은 도시는 다르게 적었어도("나트랑"과 "냐짱") 한 묶음이다. 이름은 먼저 나온(최근 여행의) 글자를 쓴다.
    const cityOf = (entry, stop) => {
      const key = cityKey(stop);
      if (!entry.cityMap.has(key)) entry.cityMap.set(key, Object.assign(newBucket(), { name: stop.city, listed: listedCity(stop) }));
      return entry.cityMap.get(key);
    };
    const home = newBucket(); // 세계 지도의 대한민국: 국내 기록 전체
    const tripById = new Map(trips.map((t) => [t.id, t]));
    const placesByTrip = new Map(trips.map((t) => [t.id, []]));

    trips.forEach((trip) => trip.regions.forEach((stop) => {
      const entry = entryOf(stop.region);
      addStop(entry, trip, stop);
      if (stop.city) addStop(cityOf(entry, stop), trip, stop);
      if (stop.region.scope === 'kr') addStop(home, trip, stop);
    }));
    places.forEach((place) => {
      const entry = entryOf(place.region);
      entry.places.push(place);
      if (place.city) cityOf(entry, place).places.push(place);
      if (place.region.scope === 'kr') home.places.push(place);
      if (tripById.has(place.tripId)) placesByTrip.get(place.tripId).push(place);
    });

    byRegion.forEach((entry) => {
      [entry].concat(Array.from(entry.cityMap.values())).forEach((bucket) => bucket.places.sort((a, b) => a.name.localeCompare(b.name, 'ko')));
      // 한 나라 안의 도시별 묶음(도시를 적은 기록만). 많이 쓴 도시가 앞에 온다. listed 는 목록의 도시(없으면 null).
      entry.cities = Array.from(entry.cityMap.values(), (b) => Object.assign(b, summarize(b.visits, b.tripRatings, b.places)))
        .sort((a, b) => (b.tripCount + b.placeCount) - (a.tripCount + a.placeCount) || a.name.localeCompare(b.name, 'ko'));
      Object.assign(entry, summarize(entry.visits, entry.tripRatings, entry.places));
    });
    const entries = Array.from(byRegion.values());
    const kr = entries.filter((e) => e.region.scope === 'kr');
    return {
      byRegion: byRegion,
      kr: kr,
      world: entries.filter((e) => e.region.scope === 'world'),
      home: kr.length ? Object.assign({ visitedText: visitedText(kr) }, summarize(home.visits, home.tripRatings, home.places)) : null,
      trips: trips, // 최근 여행부터
      tripById: tripById,
      places: places,
      placeById: new Map(places.map((p) => [p.id, p])),
      placesByTrip: placesByTrip, // 여행 id → 그 여행에 연결된 장소들
    };
  }

  /** 장소가 연결된 여행. 연결하지 않았거나 그 여행이 지워졌으면 null("연결 없음"으로 다룬다). */
  function tripOf(place) { return state.agg.tripById.get(place.tripId) || null; }

  function placesOf(trip) { return state.agg.placesByTrip.get(trip.id) || []; }

  /** 지역의 집계. 기록이 없으면 null. 세계 지도의 대한민국은 국내 기록 전체를 본다. */
  function summaryOf(region) {
    if (isHomeCountry(region)) return state.agg.home;
    return state.agg.byRegion.get(regionId(region.scope, region.key)) || null;
  }

  /** 화면에 쓰는 기록을 바꾸는 유일한 곳. 암호가 없으면 무엇을 받았든 비운다(늦게 도착한 응답이 화면에 남지 않게). */
  function applyRaw(rawList) {
    state.raw = state.token ? rawList : [];
    rawList = state.raw;
    state.records = rawList.map(sanitizeRecord).filter(Boolean);
    state.agg = computeAgg(state.records);
    state.loaded = true;
    renderAll();
  }

  /* ========== 지역 색인 (경계 데이터 → 지역 단위) ========== */

  /** 고리 하나의 넓이·면적 중심·범위. 경위도 평면 근사로 충분하다. */
  function ringStats(ring) {
    let a = 0, cx = 0, cy = 0, w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const x1 = ring[j][0], y1 = ring[j][1], x2 = ring[i][0], y2 = ring[i][1];
      const cross = x1 * y2 - x2 * y1;
      a += cross; cx += (x1 + x2) * cross; cy += (y1 + y2) * cross;
      if (x2 < w) w = x2;
      if (x2 > e) e = x2;
      if (y2 < s) s = y2;
      if (y2 > n) n = y2;
    }
    const stats = { ring: ring, area: Math.abs(a / 2), lng: (w + e) / 2, lat: (s + n) / 2, w: w, s: s, e: e, n: n };
    if (a) { stats.lng = cx / (3 * a); stats.lat = cy / (3 * a); }
    return stats;
  }

  /** 도형의 조각들(섬마다 하나) */
  function piecesOf(geometry) {
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
    return polygons.map((p) => ringStats(p[0]));
  }

  function largest(pieces) { return pieces.reduce((best, cur) => (cur.area > best.area ? cur : best)); }

  /** 도형의 가장 큰 조각(섬이 여럿이면 본토) */
  function mainPiece(geometry) { return largest(piecesOf(geometry)); }

  /** 다녀온 국내 지역을 세는 말. 독도는 시·군이 아니므로 따로 적는다: "시·군 3곳 · 독도 다녀옴" */
  function visitedText(entries) {
    const count = entries.filter((e) => !e.region.special).length;
    return (count ? ['시·군 ' + count + '곳'] : []).concat(specialNames(entries)).join(' · ') + ' 다녀옴';
  }

  function specialNames(entries) { return entries.filter((e) => e.region.special).map((e) => e.region.label); }

  function featureKey(scope, feature) { return scope === 'kr' ? feature.properties.key : feature.properties.iso; }

  /** 국내 지역을 부르는 이름들. 대도시·세종은 key 가 시도 이름과 같다(부산, 부산시, 부산광역시). */
  function krNames(p) {
    return p.key === p.sido_short ? [p.key, p.key + '시', p.sido] : [p.key, p.label, p.sido + p.label];
  }

  /** 합쳐진 구로 찾는 말(해운대구, 부산 해운대구). 앞에서부터 맞춰 본다 — '대구'에 해운대구가 걸리지 않게. */
  function krGuTerms(p) {
    return [].concat(...p.gu.map((gu) => [gu].concat(krNames(p).map((name) => name + gu)))).map(norm);
  }

  /** feature 를 지역 단위로 묶는다. 국내는 하나가 한 지역이고, 해외는 같은 코드가 여럿일 수 있다(호주). */
  function buildRegions(scope, geojson) {
    const index = regions[scope];
    geojson.features.forEach((feature) => {
      const p = feature.properties;
      const key = featureKey(scope, feature);
      if (scope === 'world' && key === NO_ISO) return;
      if (!index.has(key)) index.set(key, { scope: scope, key: key, layers: [], pieces: [], parts: [], name: '', label: '', main: [], other: [], search: '', guTerms: [] });
      const region = index.get(key);
      const parts = piecesOf(feature.geometry);
      const piece = largest(parts);
      if (!region.pieces.length || piece.area > Math.max.apply(null, region.pieces.map((x) => x.area))) {
        region.name = scope === 'kr' ? p.key : (COUNTRY_ALIAS[key] || p.name_ko); // 패널·검색에 쓰는 이름
        region.label = scope === 'kr' ? p.label : region.name;                    // 지도 이름표
        region.sido = scope === 'kr' ? p.sido_short : '';
        region.special = !!p.special; // 시·군이 아닌 곳(독도)
        // 검색용: main 은 이름(국내는 "속초시", "속초"도), other 는 다른 이름, search 는 중간 일치용
        region.main = (scope === 'kr' ? [region.name, p.label, p.label.replace(/[시군]$/, '')] : [region.name]).map(norm);
        region.other = (scope === 'kr' ? krNames(p) : [p.name_ko, p.name]).map(norm);
        region.search = region.main.concat(region.other).join('|');
        if (scope === 'kr') region.guTerms = krGuTerms(p);
      }
      region.pieces.push(piece);
      region.parts.push(...parts);
    });
    index.forEach(finishRegion);
  }

  /** 조각들을 모두 담는 범위 [[남, 서], [북, 동]] */
  function boundsOf(pieces) {
    return [
      [Math.min(...pieces.map((p) => p.s)), Math.min(...pieces.map((p) => p.w))],
      [Math.max(...pieces.map((p) => p.n)), Math.max(...pieces.map((p) => p.e))],
    ];
  }

  /**
   * 나라의 범위. 가장 큰 조각에서 시작해, 크기가 견줄 만하거나 지금까지의 범위에서 가까운 조각을 더 늘지 않을 때까지 넣는다.
   * 일본은 홋카이도와 오키나와까지 이어지고, 미국의 알래스카와 하와이, 프랑스의 해외 영토는 빠진다.
   * 거리는 평면 경도로 재므로 날짜변경선 건너편 조각(러시아, 피지)은 멀리 있는 것이 되어 빠진다.
   */
  function growBounds(parts) {
    const top = largest(parts);
    let bounds = boundsOf([top]);
    let rest = parts;
    for (;;) {
      const [[s, w], [n, e]] = bounds;
      const joins = (p) => p.area >= top.area * BIG_PIECE_RATIO || Math.max(p.w - e, w - p.e, p.s - n, s - p.n) <= NEAR_PIECE_DEG;
      const near = rest.filter(joins);
      if (!near.length) return bounds;
      rest = rest.filter((p) => !joins(p));
      bounds = boundsOf(near.concat([{ s: s, w: w, n: n, e: e }]));
    }
  }

  /** 지역의 이름표 위치(면적 중심)와 지도 이동용 범위를 정한다. 멀리 떨어진 작은 조각은 뺀다. */
  function finishRegion(region) {
    const top = Math.max.apply(null, region.pieces.map((p) => p.area));
    const main = region.pieces.filter((p) => p.area >= top * MAIN_PIECE_RATIO);
    region.area = sum(main, (p) => p.area) || 1e-9;
    region.center = region.area > 1e-9
      ? [sum(main, (p) => p.lat * p.area) / region.area, sum(main, (p) => p.lng * p.area) / region.area]
      : [main[0].lat, main[0].lng];
    region.bounds = region.scope === 'kr' ? boundsOf(main) : growBounds(region.parts);
    if (region.special) { // 두 섬을 함께 본다
      region.bounds = boundsOf(region.parts);
      region.center = [0, 1].map((i) => (region.bounds[0][i] + region.bounds[1][i]) / 2);
      region.rings = region.parts.map((part) => part.ring); // 실제 크기의 윤곽(parts 는 growSpecials 가 키운다)
      region.grown = 1;
    }
    delete region.pieces; // parts(모든 조각의 윤곽과 범위)는 남긴다. 손가락이 누른 점에서 가까운 지역을 찾는 데 쓴다
  }

  function specials() { return Array.from(regions.kr.values()).filter((region) => region.special); }

  /** 시·도별 시·군 묶음. 지역이 하나뿐인 시·도(서울, 세종 등)도 들어 있고, 독도는 없다(시·도의 범위와 이름표 자리가 바다로 넓어진다). */
  function buildSidos() {
    regions.kr.forEach((region) => { if (!region.special) (sidos.get(region.sido) || sidos.set(region.sido, []).get(region.sido)).push(region); });
  }

  function median(values) {
    const sorted = values.slice().sort((x, y) => x - y);
    return sorted[Math.floor(sorted.length / 2)];
  }

  /** 점([위도, 경도])이 고리 안에 있는가 */
  function insideRing(pos, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const x1 = ring[j][0], y1 = ring[j][1], x2 = ring[i][0], y2 = ring[i][1];
      if ((y1 > pos[0]) !== (y2 > pos[0]) && pos[1] < x1 + (pos[0] - y1) / (y2 - y1) * (x2 - x1)) inside = !inside;
    }
    return inside;
  }

  /** 대도시 이름표 자리: 중심, 막히면 중심과 윤곽 사이 중간쯤(가까운 순). 모두 도시 도형 안이다. */
  function citySpots(city, feature) {
    const [lat, lng] = city.center;
    const ring = mainPiece(feature.geometry).ring;
    const far = (pos) => Math.hypot(pos[0] - lat, pos[1] - lng);
    const spots = ring.map((pt) => [(pt[1] + lat) / 2, (pt[0] + lng) / 2]).filter((pos) => insideRing(pos, ring));
    return [city.center].concat(spots.sort((a, b) => far(a) - far(b)));
  }


  /**
   * 시도 이름표 후보. 대도시·세종은 그 도시 도형 안에 놓는다(딸린 군이나 섬으로 가지 않게).
   * 도는 소속 시·군 중심 가운데 도 한복판에 가까운 절반에서 고른다
   * (경기처럼 다른 시도를 둘러싼 곳도 제 땅 위에 놓이고, 먼 섬으로 밀려나지 않는다).
   * 자리가 좁은 대도시부터, 그다음 잘게 나뉜 도부터 자리를 잡는다.
   * 자리마다 그 밑에 깔리는 지역을 함께 둔다(이름표 글자색을 그 지역의 채움색에 맞춘다).
   */
  function buildSidoLabels(geojson) {
    return Array.from(sidos, ([name, list]) => {
      const city = regions.kr.get(name);
      // key 를 지역과 같게 두어, 도시에 마우스를 올리면 새 이름표를 겹치지 않고 이 이름표가 굵어진다
      if (city) {
        const feature = geojson.features.find((f) => f.properties.key === name);
        return { key: city.key, text: name, grain: 0, spots: citySpots(city, feature).map((pos) => ({ pos: pos, region: city })) };
      }
      const lat = median(list.map((r) => r.center[0]));
      const lng = median(list.map((r) => r.center[1]));
      const far = (r) => Math.hypot(r.center[0] - lat, r.center[1] - lng);
      const near = list.slice().sort((a, b) => far(a) - far(b)).slice(0, Math.ceil(list.length / 2));
      return { key: 'sido:' + name, text: name, grain: sum(list, (r) => r.area) / list.length, spots: near.map((r) => ({ pos: r.center, region: r })) };
    }).sort((a, b) => a.grain - b.grain);
  }

  /* ========== 지도 ========== */

  function initMap(geo) {
    map = L.map('map', {
      zoomControl: false, zoomSnap: 0.25, zoomDelta: 1, wheelPxPerZoomLevel: 90,
      maxBoundsViscosity: 0.9, renderer: L.svg({ padding: 0.5 }),
    });
    L.control.zoom({ zoomInTitle: '확대', zoomOutTitle: '축소' }).addTo(map);
    map.attributionControl.setPrefix(false).addAttribution('경계 데이터: 통계청(2018) · Natural Earth');
    map.createPane('labels').style.zIndex = 450; // 도형 위, 클릭은 통과(스타일시트에서 pointer-events:none)
    map.createPane('cities').style.zIndex = 440; // 도시 점: 도형과 강조 덧그림 위, 이름표 아래. 역시 클릭은 통과
    labelLayer = L.layerGroup().addTo(map);
    cityLayer = L.layerGroup().addTo(map);
    layers.kr = buildLayer('kr', geo.kr);
    layers.world = buildLayer('world', geo.world);
    Object.keys(layers).forEach((scope) => { wholeBounds[scope] = layers[scope].getBounds(); }); // 독도를 키우기 전에 재어 둔다
    map.on('zoomend', () => { growSpecials(); renderMarks(); dropHoverCity(); });
    // 세계 지도를 옮기면 새로 화면에 들어온 주요 도시를 띄운다. 확대·축소 뒤의 moveend 는 zoomend 에서 이미 그렸으므로 넘긴다.
    map.on('moveend', () => { if (state.mode === 'world' && viewSpot() !== markedView) renderMarks(); });
    map.on('click', onMapClick);
    map.on('mousemove', onMapMove);
    map.on('mouseout', dropHoverCity);
    map.on('dblclick', cancelTap);
    // 사용자가 직접 끌거나 확대했는지 적어 둔다. 앱이 맞추는 중의 확대·축소는 세지 않는다.
    map.on('dragstart', () => { viewTouched = true; cancelTap(); });
    map.on('zoomstart', () => { if (Date.now() > autoUntil) { viewTouched = true; cancelTap(); } });
    // 숨겨져 있던 지도(좁은 화면의 여행 탭·장소 탭)가 다시 보이면 크기가 0 에서 바뀐다. 이때는 화면을 새로 맞춘다.
    // 숨은 사이에 국내/세계가 바뀌었을 수 있으므로 확대·이동 제한부터 다시 건다(국내의 제한이 남으면 일본이 다 들어오지 않는다).
    // 보이는 채로 크기만 바뀌면(안내 띠, 기기 회전, 주소창) 지금 화면에 맞게 다시 맞춘다 — 낮아진 지도에서 제주가 범례에 가리지 않게.
    // 사용자가 직접 옮기거나 확대한 화면은 건드리지 않는다.
    map.on('resize', (event) => {
      renderLegend();
      if (!event.oldSize.x || !event.oldSize.y) { fitModeView(); focusMap(); return; }
      if (!mapVisible()) return;
      updateZoomLimits();
      if (!viewTouched) focusMap(true);
    });
    watchPointer();
    // 창 크기는 그대로인데 지도 칸만 바뀌는 경우(안내 띠가 뜨고 사라질 때 등)도 알아챈다.
    if (window.ResizeObserver) new window.ResizeObserver(() => map.invalidateSize()).observe($('map'));
  }

  /**
   * 독도는 실제 크기로는 확대해도 몇 픽셀뿐이다. 긴 변이 SPECIAL_PX 보다 작아지는 줌에서는 모양 그대로 키워 그린다.
   * 누르기와 강조도 같은 모양을 쓰도록 parts 와 덧그림까지 함께 바꾼다. 충분히 확대하면 실제 크기로 돌아온다.
   */
  function growSpecials() {
    specials().forEach((region) => {
      const a = map.project(region.bounds[0], map.getZoom()), b = map.project(region.bounds[1], map.getZoom());
      const grown = Math.max(1, SPECIAL_PX / Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)));
      if (grown === region.grown) return;
      region.grown = grown;
      const [lat, lng] = region.center;
      const rings = region.rings.map((ring) => ring.map((pt) => [lng + (pt[0] - lng) * grown, lat + (pt[1] - lat) * grown]));
      const shape = rings.map((ring) => [ring.map((pt) => [pt[1], pt[0]])]);
      region.parts = rings.map(ringStats);
      const overlay = region.overlay ? region.overlay.lines.concat(region.overlay.caps) : [];
      region.layers.concat(overlay).forEach((layer) => layer.setLatLngs(shape));
    });
  }

  function buildLayer(scope, geojson) {
    return L.geoJSON(geojson, {
      style: (feature) => ({
        fillColor: COLOR.land, fillOpacity: 1, color: COLOR.line, weight: 0.7,
        interactive: regions[scope].has(featureKey(scope, feature)),
      }),
      onEachFeature: (feature, layer) => {
        const region = regions[scope].get(featureKey(scope, feature));
        if (!region) return;
        region.layers.push(layer);
        layer.on({
          mouseover: () => onRegionOver(region),
          mouseout: () => onRegionOut(region),
          click: (event) => onShapeClick(region, event),
        });
      },
    });
  }

  /** 평균 별점의 색 단계. 별점이 없으면(null) none. */
  function levelOf(avg) { return avg === null ? 'none' : avg < 3.5 ? 'low' : avg < 4.5 ? 'mid' : 'high'; }

  /** 지역의 채움색. 다녀오지 않은 곳은 종이색(마우스를 올리면 조금 진하게). */
  function fillOf(region, hover) {
    const summary = summaryOf(region);
    return summary ? FILL[levelOf(summary.avg)] : { color: hover ? COLOR.landHover : COLOR.land };
  }

  /**
   * 강조(선택·hover·여행과 장소 상세)용 덧그림: 굵은 테두리 선 + 그 위를 덮는 채움. 처음 강조될 때 한 번 만든다.
   * 선의 안쪽 절반은 채움에 가려 바깥쪽만 보이므로, 도형이 여럿인 지역도 안쪽 경계 없이 한 덩어리로 강조된다.
   * 둘 다 마우스를 받지 않는다 — 마우스 아래의 원래 도형은 순서를 바꾸지 않아야 클릭이 끊기지 않는다.
   */
  function overlayOf(region) {
    if (!region.overlay) {
      const copy = (options) => region.layers.map((layer) => L.polygon(layer.getLatLngs(), Object.assign({ interactive: false }, options)));
      region.overlay = { lines: copy({ fill: false, lineJoin: 'round' }), caps: copy({ fillOpacity: 1, weight: SEAM_PX }) };
    }
    return region.overlay;
  }

  /** 지역 하나를 다시 칠한다. 강조된 지역은 덧그림을 맨 위에 올려 이웃 경계선에 가리지 않게 한다. */
  function paintRegion(region) {
    const shown = region.scope === state.mode; // 지금 지도에 없는 쪽의 지역은 강조를 치우기만 한다
    const selected = shown && state.selected === region;
    const hover = shown && state.hover === region;
    const marked = shown && state.highlight.has(region);
    const inSido = shown && !!state.sido && region.sido === state.sido && !region.special;
    const fill = fillOf(region, hover).color;
    const base = { fillColor: fill, fillOpacity: 1, color: COLOR.line, weight: 0.7 };
    region.layers.forEach((layer) => layer.setStyle(base));
    if (!selected && !hover && !marked) {
      if (inSido) {
        // 고르고 있는 시·도: 같은 덧그림으로 윤곽을 두르되, 채움의 테두리는 보통 경계선으로 두어 안쪽 시·군 경계가 보이게 한다.
        // 위아래 순서는 raiseMarks 가 시·도 전체를 한꺼번에 맞춘다.
        const group = overlayOf(region);
        group.lines.forEach((line) => line.setStyle({ color: COLOR.selectedLine, weight: 4.5 + SEAM_PX }).addTo(map));
        group.caps.forEach((cap) => cap.setStyle({ fillColor: fill, color: COLOR.line, weight: 0.7 }).addTo(map));
      } else if (region.overlay) {
        region.overlay.lines.concat(region.overlay.caps).forEach((shape) => shape.remove());
      }
      return;
    }
    const outline = { color: hover && !selected ? COLOR.hoverLine : COLOR.selectedLine, weight: (selected ? 6 : 4.5) + SEAM_PX };
    const overlay = overlayOf(region);
    overlay.lines.forEach((line) => line.setStyle(outline).addTo(map).bringToFront());
    overlay.caps.forEach((cap) => cap.setStyle({ fillColor: fill, color: fill, weight: SEAM_PX }).addTo(map).bringToFront());
  }

  /**
   * 강조의 위아래 순서를 맞춘다.
   * 고르고 있는 시·도는 선을 모두 올린 뒤 채움을 모두 올린다 — 안쪽 경계의 굵은 선이 이웃 시·군의 채움에 덮여 바깥 윤곽만 남는다.
   * 그 위에 hover, 맨 위에 선택된 지역(hover 강조가 선택 테두리 위로 올라가지 않게).
   */
  function raiseMarks() {
    if (state.sido && state.mode === 'kr') {
      const plain = sidos.get(state.sido).filter((region) => region.overlay && region !== state.hover);
      plain.forEach((region) => region.overlay.lines.forEach((line) => line.bringToFront()));
      plain.forEach((region) => region.overlay.caps.forEach((cap) => cap.bringToFront()));
      if (state.hover) paintRegion(state.hover);
    }
    if (state.selected) paintRegion(state.selected);
  }

  function paintAllRegions() {
    regions[state.mode].forEach(paintRegion);
    raiseMarks();
  }

  /** 열려 있는 상세의 지역들을 강조한다. 목록이면 아무것도 강조하지 않는다. */
  function syncHighlight() {
    const next = new Set(screenRegions());
    const changed = Array.from(state.highlight).concat(Array.from(next));
    state.highlight = next;
    if (!map) return;
    if (paintedSido !== state.sido) { // 고르고 있는 시·도가 바뀌었으면 앞 시·도와 새 시·도를 다시 칠한다
      [paintedSido, state.sido].filter(Boolean).forEach((name) => changed.push(...sidos.get(name)));
      paintedSido = state.sido;
    }
    changed.forEach(paintRegion);
    raiseMarks();
  }

  function modeBounds() { return wholeBounds[state.mode]; }

  /** 지도가 화면에 보이는가(좁은 화면의 여행 탭·장소 탭에서는 숨겨져 크기가 0 이다) */
  function mapVisible() {
    const size = map.getSize();
    return size.x > 0 && size.y > 0;
  }

  /** 화면 좌표를 잴 수 있는가. 숨겨진 채로 시작한 지도는 아직 맞춘 적이 없어 줌이 없다. */
  function mapReady() { return mapVisible() && map.getZoom() !== undefined; }

  function isLowMap() { return map.getSize().y < LOW_MAP_PX; }

  /** 낮은 지도(폰)에서 해외의 상세를 볼 때는 범례가 도시를 가리므로 숨긴다. 지도를 맞추기 전에 불러야 여백(padOf)이 맞는다. */
  function renderLegend() { $('legend').hidden = isLowMap() && state.mode === 'world' && screenRegions().length > 0; }

  /**
   * 지도를 맞출 때의 가장자리 여백. 아래쪽은 범례와 출처 줄이 실제로 차지하는 만큼 넓힌다
   * (폭이 좁은 지도에서는 범례가 두 줄이 되어, 정해 둔 값으로는 제주가 범례에 가린다).
   */
  function padOf(base) {
    const legend = $('legend'), box = $('map');
    if (!legend.getBoundingClientRect) return base;
    const rect = legend.getBoundingClientRect();
    const taken = rect.height ? Math.ceil(box.getBoundingClientRect().bottom - rect.top) + LEGEND_GAP : 0;
    const bottom = Math.max(base.bottomRight[1], Math.min(taken, Math.floor(map.getSize().y / 2)));
    return { topLeft: base.topLeft, bottomRight: [base.bottomRight[0], bottom] };
  }

  /**
   * 낮은 지도(폰)의 국내 전체 보기에서는 울릉도가 국내·세계 버튼 밑에 들어간다. 지도의 크기는 그대로 두고 남는 자리만 써서,
   * 아래로 붙이고 그래도 가리면 가리지 않을 만큼만 왼쪽으로 옮기는 여백을 돌려준다.
   */
  function clearModes(pad) {
    const [left, top] = pad.topLeft, [right, bottom] = pad.bottomRight;
    const buttons = $('modes'), whole = wholeBounds.kr, east = regions.kr.get(EAST_END).bounds;
    if (!buttons.getBoundingClientRect) return pad;
    const zoom = map.getBoundsZoom(whole, false, L.point(pad.topLeft).add(pad.bottomRight));
    const nw = map.project(whole.getNorthWest(), zoom), se = map.project(whole.getSouthEast(), zoom), corner = map.project([east[1][0], east[1][1]], zoom);
    const spareX = Math.max(0, map.getSize().x - left - right - (se.x - nw.x) - 1), spareY = Math.max(0, map.getSize().y - top - bottom - (se.y - nw.y) - 1);
    const box = buttons.getBoundingClientRect(), frame = $('map').getBoundingClientRect();
    const covered = top + spareY + corner.y - nw.y < box.bottom - frame.top + LEGEND_GAP;
    const over = left + spareX / 2 + corner.x - nw.x - (box.left - frame.left - LEGEND_GAP);
    return { topLeft: [left, top + spareY], bottomRight: [right + (covered ? Math.max(0, Math.min(spareX, over * 2)) : 0), bottom] };
  }

  /** 앱이 지도를 맞추기 시작한다: 사용자가 손댄 표시를 지우고, 곧 이어질 확대·축소를 앱이 한 것으로 친다. */
  function autoView() {
    viewTouched = false;
    autoUntil = Date.now() + AUTO_VIEW_MS;
  }

  function updateZoomLimits() {
    if (!mapVisible()) return;
    map.setMinZoom(0);
    const fitPad = padOf(FIT_PAD);
    const pad = L.point(fitPad.topLeft).add(fitPad.bottomRight);
    const before = wholeZoom;
    wholeZoom = map.getBoundsZoom(modeBounds(), false, pad);
    map.setMinZoom(wholeZoom - 0.25); // 전체 보기보다 조금만 더 축소 가능
    // 전체 보기의 기준이 바뀌었으면(지도 크기가 달라졌다) 도시를 띄울 줌인지 다시 따진다
    if (state.mode === 'world' && wholeZoom !== before) renderMarks();
  }

  function setMode(mode) {
    const stale = [state.hover, state.selected].filter(Boolean).concat(Array.from(state.highlight), state.sido ? sidos.get(state.sido) : []);
    if (state.selected && state.selected.scope !== mode) { state.selected = null; state.city = null; state.trail = []; } // 그 모드의 전체 목록으로
    if (state.sido && mode !== 'kr') { state.sido = ''; state.trail = []; }
    cancelTap();
    state.mode = mode;
    state.hover = null;
    stale.forEach(paintRegion); // 앞 모드에 남은 강조 테두리를 치운다
    hideHoverPill();
    markPressed('mode', mode);
    Object.keys(layers).forEach((scope) => {
      if (scope === mode) layers[scope].addTo(map); else layers[scope].remove();
    });
    renderLegend();
    fitModeView();
    renderAll();
  }

  /** 현재 모드의 전체 지도가 화면에 들어오게 맞춘다(모드 전환, 목록으로 돌아올 때, 지도 크기가 바뀔 때). */
  function fitModeView() {
    if (!mapVisible()) return;
    autoView();
    // 앞 모드의 제한을 먼저 풀고 → 화면을 맞춘 뒤 → 새 제한을 건다.
    // (제한부터 걸면 Leaflet 이 줌 애니메이션을 시작해, 방금 맞춘 화면을 애니메이션이 끝나며 되돌린다.)
    // 이동 한계(maxBounds)는 넉넉히 준다. 좁으면 낮은 지도에서 방금 맞춘 화면이 한계 안으로 밀려 제주가 범례에 가린다.
    const bounds = modeBounds();
    map.setMinZoom(0).setMaxZoom(MAP_RULES.kr.maxZoom).setMaxBounds(null);
    const pad = state.mode === 'kr' && isLowMap() ? clearModes(padOf(FIT_PAD)) : padOf(FIT_PAD);
    map.fitBounds(bounds, { animate: false, paddingTopLeft: pad.topLeft, paddingBottomRight: pad.bottomRight });
    map.setMaxBounds(state.mode === 'world' ? worldLimit() : bounds.pad(0.5)).setMaxZoom(MAP_RULES[state.mode].maxZoom);
    updateZoomLimits();
  }

  /**
   * 세계 지도의 이동 한계. 방금 맞춘 전체 보기의 가운데에서 위아래로 같은 거리다.
   * 메르카토르 지도는 위도 85도에서 끝나 그 너머로는 여유를 줄 수 없다. 육지(북위 84도 ~ 남위 58도)의 범위를 그냥 넓히면 남쪽만 넓어지고,
   * 화면이 한계보다 크면 Leaflet 이 한계의 가운데를 화면 가운데로 옮기므로 육지가 위로 쏠린다.
   */
  function worldLimit() {
    const zoom = map.getZoom();
    const middle = map.project(map.getCenter(), zoom).y;
    const half = Math.min(middle - map.project([90, 0], zoom).y, map.project([-90, 0], zoom).y - middle);
    const latAt = (y) => map.unproject([0, y], zoom).lat;
    return [[latAt(middle + half), -360], [latAt(middle - half), 360]];
  }

  /** 지역들과 도시들이 모두 들어가는 범위. 도시 때문에 날짜변경선 너머까지 넓어지면 그 도시는 넣지 않는다. */
  function focusBounds(list, cityList) {
    let [[s, w], [n, e]] = boundsOf(list.map(({ bounds: b }) => ({ s: b[0][0], w: b[0][1], n: b[1][0], e: b[1][1] })));
    cityList.forEach(({ pos: [lat, lng] }) => {
      if (Math.max(e, lng) - Math.min(w, lng) > MAX_FOCUS_LNG) return;
      s = Math.min(s, lat); n = Math.max(n, lat);
      w = Math.min(w, lng); e = Math.max(e, lng);
    });
    return [[s, w], [n, e]];
  }

  /** 범위가 화면에 들어오게 지도를 옮긴다. still 이면 애니메이션 없이(지도 크기가 바뀌어 다시 맞출 때). */
  function fitView(bounds, base, still) {
    const pad = padOf(base);
    const options = { maxZoom: MAP_RULES[state.mode].focusZoom, paddingTopLeft: pad.topLeft, paddingBottomRight: pad.bottomRight };
    if (still) options.animate = false;
    autoView();
    map.fitBounds(bounds, options);
  }

  /** 지역들과 도시들이 모두 보이게 지도를 옮긴다(하와이 여행이면 미국 본토와 하와이가 함께). 독도만이면 울릉도까지 보이게 한다. */
  function fitRegions(list, cityList, still) {
    const around = list.every((region) => region.special) ? list.map((region) => regions.kr.get(SPECIAL_NEAR[region.key])).filter(Boolean) : [];
    fitView(focusBounds(list.concat(around), cityList), isLowMap() ? FOCUS_PAD_LOW : FOCUS_PAD, still);
  }

  /** 도시 하나의 주변이 보이게 맞춘다(나라를 맞출 때의 가장 큰 줌으로). */
  function fitCity(city, still) { fitView([city.pos, city.pos], isLowMap() ? FOCUS_PAD_LOW : FOCUS_PAD, still); }

  /**
   * 시·도 하나가 화면에 차게 맞춘다. 낮은 지도(폰)에서는 시·군이 조금이라도 크게 보이도록 전체 보기와 같은 좁은 여백을 쓴다
   * (귀퉁이의 시·군이 국내·세계 버튼이나 확대 버튼 밑에 들어갈 수 있다. 그런 곳은 패널의 시·군 버튼으로 고른다).
   */
  function fitSido(name, still) {
    fitView(focusBounds(sidos.get(name), []), isLowMap() ? FIT_PAD : FOCUS_PAD, still);
  }

  /**
   * 지금 화면에 맞게 지도를 맞춘다: 고른 도시가 있으면 그 주변, 상세면 그 상세의 지역들, 시·도 화면이면 그 시·도, 목록이면 전체 보기.
   * still(지도 크기가 바뀌어 다시 맞출 때)이면 보던 기준을 지킨다: 나라 전체를 보다가 지도에서 도시를 골랐으면 나라 전체 그대로.
   */
  function focusMap(still) {
    if (!still) nearCity = !!state.city;
    if (!map || !mapVisible()) return;
    const list = screenRegions().filter((region) => region.scope === state.mode);
    if (state.city && nearCity) fitCity(state.city, still);
    else if (list.length) fitRegions(list, state.mode === 'world' ? recordedCities() : [], still);
    else if (state.sido && state.mode === 'kr') fitSido(state.sido, still);
    else fitModeView();
  }

  /* ========== 화면 이동 (탭 · 지역 상세 · 여행 상세 · 장소 상세) ========== */

  function currentTrip() { return state.tripId ? state.agg.tripById.get(state.tripId) || null : null; }
  function currentPlace() { return state.placeId ? state.agg.placeById.get(state.placeId) || null : null; }

  /** 패널에 보여 줄 화면 */
  function viewName() {
    if (currentTrip()) return 'trip';
    if (currentPlace()) return 'place';
    if (state.selected) return 'region';
    if (state.sido) return 'sido';
    return state.tab === 'map' ? 'home' : state.tab;
  }

  /** 열려 있는 상세의 지역들(여행이면 여러 곳). 목록이면 빈 배열. */
  function screenRegions() {
    const trip = currentTrip(), place = currentPlace();
    if (trip) return trip.regions.map((stop) => stop.region);
    if (place) return [place.region];
    return state.selected ? [state.selected] : [];
  }

  /** 열려 있는 상세에 기록된 도시들(목록에 있는 것만). 지역 상세면 그 나라에 기록된 도시 전부. */
  function recordedCities() {
    const trip = currentTrip(), place = currentPlace();
    const entry = state.selected ? summaryOf(state.selected) : null;
    const found = trip ? trip.regions.map(listedCity) : place ? [listedCity(place)] : entry ? entry.cities.map((city) => city.listed) : [];
    return found.filter(Boolean);
  }

  /** 열려 있는 상세의 도시들: 기록된 도시와 지금 고른 도시 */
  function screenCities() { return state.city ? recordedCities().concat(state.city) : recordedCities(); }

  /** 지도에서 크게 강조할 도시들. 고른 도시가 있으면 그 도시만. */
  function focusCities() { return state.city ? [state.city] : screenCities(); }

  // 화면 하나 = { tab, region, tripId, placeId, sido, city }. 탭 말고 모두 비어 있으면 그 탭의 목록이다.
  // sido 만 있으면 그 시·도의 시·군을 고르는 화면이다(손가락으로 시·도를 먼저 눌렀을 때).
  // 상세에서 다른 상세를 열 때마다 보던 화면을 state.trail 에 쌓고, 뒤로 가면 하나씩 꺼낸다.
  // city 는 지역 상세에서 고른 도시다. 화면을 구별하는 값은 아니어서(sameScreen) 같은 나라에서 도시를 바꿔 골라도 이력이 쌓이지 않고,
  // 도시를 고른 채 여행이나 장소를 열었다가 뒤로 가면 그 도시를 고른 화면으로 돌아온다.

  function currentScreen() { return { tab: state.tab, region: state.selected, tripId: state.tripId, placeId: state.placeId, sido: state.sido, city: state.city }; }
  function listScreen(tab) { return { tab: tab, region: null, tripId: '', placeId: '', sido: '', city: null }; }
  function sameScreen(a, b) { return a.region === b.region && a.tripId === b.tripId && a.placeId === b.placeId && a.sido === b.sido; }

  /** 화면이 가리키는 여행이나 장소가 아직 있는가(다른 기기에서 지웠을 수 있다) */
  function screenExists(screen) {
    return (!screen.tripId || state.agg.tripById.has(screen.tripId)) && (!screen.placeId || state.agg.placeById.has(screen.placeId));
  }

  /** 화면이 바뀐 뒤: 탭 표시, 지도 강조, 지도 크기(탭에 따라 지도가 숨거나 나타난다), 패널을 맞춘다. */
  function showView() {
    syncHighlight();
    $('layout').dataset.screen = state.tab;
    markPressed('tab', state.tab);
    if (map) { renderLegend(); map.invalidateSize(); }
    if (map && (state.mode === 'world' || labelSido !== state.sido)) renderMarks(); // 보고 있는 상세의 도시, 고르고 있는 시·도의 이름표
    renderPanel();
    $('panel').scrollTop = 0;
  }

  /** 지금 상세의 지역이 다른 쪽 지도에 있으면 국내/세계를 바꾼다. */
  function matchMode() {
    const list = screenRegions();
    if (list.length && !list.some((region) => region.scope === state.mode)) setMode(list[0].scope);
    else if (state.sido && state.mode !== 'kr') setMode('kr');
  }

  function showScreen(screen, moveMap) {
    cancelTap();
    Object.assign(state, { tab: screen.tab, selected: screen.region, tripId: screen.tripId, placeId: screen.placeId, sido: screen.sido, city: screen.city || null });
    matchMode();
    showView();
    if (moveMap) focusMap();
  }

  /**
   * 보던 화면을 이력에 쌓을 것인가. 지도에서 고르는 화면끼리 옮겨 가는 것(지역 → 지역, 지역 → 시·도, 시·도 → 시·도)은 쌓지 않는다.
   * 시·도 화면은 거기서 고른 그 시·도의 지역으로 갈 때만 쌓는다(뒤로 가면 시·도 화면으로 돌아온다).
   */
  function keepsPast(here, next) {
    if (here.sido) return next.region ? next.region.sido === here.sido : !next.sido;
    if (here.region) return !next.region && !next.sido;
    return true;
  }

  /**
   * 상세 화면을 연다. 보던 화면을 이력에 쌓되, 지도에서 고르는 화면끼리 옮겨 가는 것은 쌓지 않는다(keepsPast).
   * 이미 거쳐 온 화면이면(여행 → 장소 → 지역 → 같은 여행) 그 자리까지 이력을 되감아, 뒤로 가기가 제자리를 돌지 않게 한다.
   */
  function openScreen(screen, moveMap) {
    const here = currentScreen();
    const at = state.trail.findIndex((past) => sameScreen(past, screen));
    let next = screen;
    if (at >= 0) next = Object.assign({}, state.trail.splice(at)[0], { city: screen.city });
    else {
      // 다른 시·도로 옮기면 거쳐 온 시·도 화면은 이력에서 뺀다(뒤로 가기가 시·도를 차례로 되짚지 않게)
      if (screen.sido) while (state.trail.length && state.trail[state.trail.length - 1].sido) state.trail.pop();
      if (!sameScreen(here, screen) && keepsPast(here, screen)) state.trail.push(here);
    }
    showScreen(next, moveMap);
  }

  /** 뒤로: 들어온 화면으로 돌아간다. 목록이면 지도도 전체 보기로 돌아온다. */
  function goBack() { showScreen(state.trail.pop() || listScreen(state.tab), true); }

  /** 뒤로 단추에 쓰는, 돌아갈 화면의 이름 */
  function backLabel() {
    const back = state.trail[state.trail.length - 1] || listScreen(state.tab);
    const name = back.tripId ? tripTitle(state.agg.tripById.get(back.tripId))
      : back.placeId ? state.agg.placeById.get(back.placeId).name
      : back.region ? back.region.name + (back.city ? ' ' + back.city.name : '')
      : back.sido ? back.sido
      : { map: '전체 목록', trips: '여행 목록', places: '장소 목록' }[back.tab];
    return '← ' + name;
  }

  /** 지워진 여행·장소는 이력에서 빼고, 보고 있던 것이 지워졌으면 들어온 곳으로 돌려보낸다. */
  function dropMissingScreens() {
    state.trail = state.trail.filter(screenExists);
    if (!screenExists(currentScreen())) goBack();
  }

  /** 탭을 누르면 그 탭의 목록(지도 탭은 전체 목록)으로 간다. */
  function setTab(tab) {
    state.trail = [];
    showScreen(listScreen(tab), true);
  }

  /** 지역 상세를 연다. city 를 주면 그 나라에서 고른 도시로 둔다. 세계 지도의 대한민국은 상세 대신 국내 지도로 넘어간다. */
  function selectRegion(region, moveMap, city) {
    if (isHomeCountry(region)) { setTab('map'); setMode('kr'); return; }
    openScreen(Object.assign(listScreen('map'), { region: region, city: city || null }), moveMap);
  }

  /** 시·도의 시·군을 고르는 화면을 연다. 지도는 그 시·도로 확대된다. */
  function openSido(name) { openScreen(Object.assign(listScreen('map'), { sido: name }), true); }

  function openTrip(trip) { openScreen(Object.assign(listScreen(state.tab), { tripId: trip.id }), true); }
  function openPlace(place) { openScreen(Object.assign(listScreen(state.tab), { placeId: place.id }), true); }

  /* ---------- 지도 누르기: 마우스는 바로 고르고, 손가락은 두 번에 나눠 고른다 ---------- */

  // 지도 위에서 마지막으로 본 포인터. type 은 'mouse' | 'touch' | 'pen'(아직 모르면 빈 문자열).
  // click 에 종류가 실려 오지 않는 브라우저(사파리)에서 그 누름이 손가락인지 알아내고, 손가락이 남기는 hover 를 막는 데 쓴다.
  const pointer = { type: '', multi: false, moved: false, x: 0, y: 0 };
  let tapTimer = null;  // 기다리고 있는 손가락 누름
  let lastTapAt = 0;
  let seenClick = null; // 도형이 이미 처리한 누름(같은 누름이 지도에도 전달된다)

  function watchPointer() {
    const box = $('map');
    box.addEventListener('pointerdown', (event) => {
      pointer.type = event.pointerType || '';
      if (event.isPrimary === false) { pointer.multi = true; cancelTap(); return; } // 두 번째 손가락: 확대하는 중이다
      Object.assign(pointer, { multi: false, moved: false, x: event.clientX, y: event.clientY });
      if (pointer.type && pointer.type !== 'mouse') dropHover();
    }, true);
    const onMove = (event) => {
      if (event.pointerType === 'mouse') pointer.type = 'mouse';
      else if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > TAP_SLOP_PX) pointer.moved = true;
    };
    box.addEventListener('pointerover', onMove, true); // mouseover 보다 먼저 온다
    box.addEventListener('pointermove', onMove, true);
  }

  /** 그 누름이 손가락(이나 펜)인가. 누름에 종류가 없으면 바로 앞 포인터의 종류로, 그것도 모르면 기기의 주 입력 장치로 정한다. */
  function byFinger(event) {
    const type = (event.originalEvent && event.originalEvent.pointerType) || pointer.type;
    return type ? type !== 'mouse' : COARSE;
  }

  function onShapeClick(region, event) {
    seenClick = event.originalEvent || event;
    pressTarget(targetAt(event.containerPoint, region, byFinger(event)), byFinger(event));
  }

  /** 도형이 없는 곳(바다)을 눌렀을 때 */
  function onMapClick(event) {
    if ((event.originalEvent || event) === seenClick) return;
    pressTarget(targetAt(event.containerPoint, null, byFinger(event)), byFinger(event));
  }

  /** 누른 것을 고른다. 손가락 누름은 두 번 톡일 수 있어 기다린다. target 이 null 이면 고를 것이 없는 곳이다. */
  function pressTarget(target, finger) {
    if (finger) queueTap(target ? target.region : null, target ? target.city : null);
    else if (target) pickOnMap(target.region, target.city);
  }

  /** 지도에서 고른다. 도시가 아직 나오지 않는 줌(세계 전체 보기)에서 나라를 골랐으면 그 나라로 확대하고, 그 밖에는 지도를 움직이지 않는다. */
  function pickOnMap(region, city) {
    selectRegion(region, state.mode === 'world' && !city && map.getZoom() - wholeZoom < CITY_LABEL_ZOOM, city);
  }

  /**
   * 화면의 한 점(누른 곳, 마우스가 있는 곳)이 가리키는 것 { region, city }. 도시가 아니면 city 는 null, 아무것도 없으면 null.
   * region 은 그 자리의 도형(바다면 null). 바다에서는 바닷가나 작은 섬의 도시를 찾고,
   * 손가락이면 가까운 지역도 찾아 준다 — 괌이나 작은 섬은 정확히 누르기 어렵다. 다른 나라의 땅이 도시보다 가까우면 그 나라다.
   */
  function targetAt(point, region, finger) {
    const hit = cityAt(point, region, finger);
    const found = hit && { region: hit.city.region, city: hit.city.whole ? null : hit.city };
    if (region) return found || { region: region, city: null };
    const near = found || finger ? nearestOf(point, TAP_NEAR_PX) : null;
    if (!near || !found) return found || near && { region: near.region, city: null };
    // 이름을 눌렀으면 이름이 먼저다. 다만 이름에 덮인 아주 작은 나라 바로 옆이면 그 나라를 고를 수 있게 한다.
    const closer = hit.onName ? shortSidePx(near.region) < TINY_PX && near.dist < CITY_LABEL_GAP : near.dist < hit.dist;
    return near.region !== hit.city.region && closer ? { region: near.region, city: null } : found;
  }

  /**
   * 화면의 한 점에 있는, 점이나 이름이 보이는 도시 { city, dist, onName }. 없으면 null. region 은 그 자리의 도형(바다면 null).
   * 점 위 → 이름 글자 → 가까운 점 순으로 찾는다. 다른 나라의 도형 위라면 점과 이름 글자만 치고, 그 나라가 작으면 그 나라를 고를 수 있게
   * 도시를 찾지 않는다(홍콩을 눌렀는데 선전이 골라지지 않게). 대한민국은 언제나 국내 지도로 간다.
   * 이름표를 띄우지 않는 줌(세계 전체 보기)에서는 점이 나라를 덮고 있어, 도시가 아니라 나라를 고른다.
   */
  function cityAt(point, region, finger) {
    if (state.mode !== 'world' || !point || (region && isHomeCountry(region))) return null;
    const side = region ? shortSidePx(region) : Infinity;
    const ours = (city) => !region || city.region === region;
    const limit = finger ? CITY_HIT_PX.finger : CITY_HIT_PX.mouse;
    let on = null, near = null; // 점 위에 있는 도시, 점에서 가까운 도시
    shownDots.forEach((radius, city) => {
      if (!namesCity(city) || (!ours(city) && side < TINY_PX)) return;
      const p = map.latLngToContainerPoint(city.pos);
      const hit = { city: city, dist: Math.hypot(p.x - point.x, p.y - point.y), onName: false };
      if (hit.dist <= radius && (!on || hit.dist < on.dist)) on = hit;
      if (ours(city) && hit.dist <= limit && (!near || hit.dist < near.dist)) near = hit;
    });
    if (on) return on;
    const named = labelAt(point);
    if (named && (ours(named) || side >= BIG_ENOUGH_PX)) return { city: named, dist: 0, onName: true };
    return near;
  }

  /** 화면의 한 점에 이름이 놓여 있는 도시. 없으면 null. 이름표의 상자는 지도 전체의 좌표라 눌린 곳을 그 좌표로 바꿔 견준다. */
  function labelAt(point) {
    const p = map.project(map.containerPointToLatLng([point.x, point.y]), map.getZoom());
    const label = Array.from(shownLabels.values()).find(({ marker, box, city }) => city
      && p.x >= box.x1 && p.x <= box.x2 && p.y >= box.y1 && p.y <= box.y2
      && !marker.getElement().classList.contains('is-dim')); // 마우스가 올라간 나라의 이름에 가려 흐려진 것은 뺀다
    return label ? label.city : null;
  }

  /**
   * 손가락 누름은 잠깐 기다렸다가 처리한다. 그 사이 한 번 더 누르면 두 번 톡(지도 확대)이므로 둘 다 버린다.
   * 두 손가락을 댔거나 누른 채 끌었던 누름도 버린다. region 이 null 이면 가까운 지역이 없는 빈 곳이다.
   */
  function queueTap(region, city) {
    const again = tapTimer !== null || Date.now() - lastTapAt < TAP_WAIT_MS;
    cancelTap();
    lastTapAt = Date.now();
    if (again || pointer.multi || pointer.moved || !region) return;
    tapTimer = setTimeout(() => { tapTimer = null; tapRegion(region, city); }, TAP_WAIT_MS);
  }

  function cancelTap() {
    clearTimeout(tapTimer);
    tapTimer = null;
  }

  /** 손가락으로 누른 지역(해외면 도시까지)을 고른다. 국내의 작은 시·군은 그 시·도부터 연다. */
  function tapRegion(region, city) {
    if (region.scope !== state.mode || isDialogOpen()) return; // 기다리는 사이 화면이 바뀌었다
    if (needsSido(region)) openSido(region.sido); else pickOnMap(region, city);
  }

  /** 지금 지도가 확대돼 있는 시·도: 시·도 화면이거나, 시·도 화면에서 고른 지역 상세를 보고 있을 때. */
  function sidoInView() {
    const back = state.trail[state.trail.length - 1];
    return state.sido || (state.selected && back && back.sido) || '';
  }

  /** 시·도를 먼저 열어야 하는가. 지역이 하나뿐인 시·도, 이미 열어 둔 시·도, 화면에서 큼직한 시·군, 바다에 홀로 있는 독도는 바로 고른다. */
  function needsSido(region) {
    if (region.scope !== 'kr' || region.special || sidos.get(region.sido).length < 2) return false;
    return region.sido !== sidoInView() && shortSidePx(region) < BIG_ENOUGH_PX;
  }

  /** 지역이 지금 화면에서 차지하는 상자의 짧은 변(픽셀) */
  function shortSidePx(region) {
    const a = map.latLngToContainerPoint(region.bounds[0]), b = map.latLngToContainerPoint(region.bounds[1]);
    return Math.min(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
  }

  /** 점 p 에서 선분 ab 까지의 거리 */
  function segmentDistance(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len)) : 0;
    return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
  }

  /** 화면의 점 point 에서 limit 픽셀 안에 있는 가장 가까운 지역과 그 거리 { region, dist }. 없으면 null. */
  function nearestOf(point, limit) {
    const here = map.containerPointToLatLng(point);
    const far = map.containerPointToLatLng([point.x + limit, point.y + limit]);
    const dLat = Math.abs(here.lat - far.lat), dLng = Math.abs(here.lng - far.lng);
    let best = null, bestDist = Infinity;
    regions[state.mode].forEach((region) => region.parts.forEach((part) => {
      // 범위가 멀리 벗어난 조각은 윤곽을 따져 보지 않는다
      if (here.lng < part.w - dLng || here.lng > part.e + dLng || here.lat < part.s - dLat || here.lat > part.n + dLat) return;
      let dist = 0;
      if (!insideRing([here.lat, here.lng], part.ring)) {
        const pts = part.ring.map((pt) => map.latLngToContainerPoint([pt[1], pt[0]]));
        dist = pts.reduce((min, pt, i) => Math.min(min, segmentDistance(point, pts[i ? i - 1 : pts.length - 1], pt)), Infinity);
      }
      if (dist < bestDist) { best = region; bestDist = dist; }
    }));
    return bestDist <= limit ? { region: best, dist: bestDist } : null;
  }

  function nearestRegion(point, limit) { const near = nearestOf(point, limit); return near ? near.region : null; }

  /* ---------- hover: 도형 강조 + 글자 이름표 + 한 줄 요약(마우스로만. 손가락으로 누를 때는 쓰지 않는다) ---------- */

  /** 손가락으로 누르면 브라우저가 마우스 이벤트를 흉내 내어 보낸다. 마지막 포인터가 마우스일 때만 hover 로 친다. */
  function canHover() { return pointer.type ? pointer.type === 'mouse' : CAN_HOVER; }

  /** 손가락을 대면 남아 있던 hover 강조와 한 줄 요약을 치운다(마우스를 붙여 쓰다가 손가락으로 누를 때). */
  function dropHover() {
    if (state.hover) onRegionOut(state.hover);
    hideHoverPill();
  }

  function onRegionOver(region) {
    if (!canHover() || state.hover === region) return;
    state.hover = region;
    paintRegion(region);
    raiseMarks();
    showHoverLabel(region);
    showHoverPill(region);
  }

  function onRegionOut(region) {
    if (state.hover !== region) return;
    state.hover = null;
    paintRegion(region);
    raiseMarks();
    clearHoverLabel();
    hideHoverPill();
  }

  function hoverPillText(region) {
    const summary = summaryOf(region);
    if (!isHomeCountry(region)) return pillText(region.name, summary);
    return summary ? pillText(region.name + ' · ' + summary.visitedText, Object.assign({}, summary, { tripCount: 0, placeCount: 0 })) : region.name + ' · 누르면 국내 지도로';
  }

  /** 이름과 요약(지역이나 도시의 집계. 기록이 없으면 null)을 한 줄로 */
  function pillText(name, summary) {
    if (!summary) return name;
    const count = summary.tripCount ? '여행 ' + summary.tripCount + '회' : summary.placeCount ? '장소 ' + summary.placeCount + '곳' : '';
    return [name, count, summary.avg === null ? '별점 없음' : '평균 ' + fmtRating(summary.avg)].filter(Boolean).join(' · ');
  }

  /** 도시의 집계. 기록이 없으면 null. */
  function summaryOfCity(city) {
    const entry = summaryOf(city.region);
    return (entry && entry.cities.find((record) => record.listed === city)) || null;
  }

  /** 마우스가 도시의 점이나 이름 위에 오면 한 줄 요약에 그 도시를 적고 손가락 모양으로 바꿔, 누를 수 있다는 것을 알린다. */
  function onMapMove(event) {
    if (state.mode !== 'world' || !canHover()) return;
    const target = targetAt(event.containerPoint, state.hover, false);
    const city = target ? target.city : null;
    if (city === hoverCity) return;
    if (!city) { dropHoverCity(); return; }
    hoverCity = city;
    $('map').classList.toggle('is-on-city', true);
    $('hover-pill').textContent = pillText(stopName({ region: city.region, city: city.name }), summaryOfCity(city));
    $('hover-pill').hidden = false;
  }

  /** 도시에서 벗어나면 한 줄 요약을 마우스가 있는 지역의 것으로 되돌린다. */
  function dropHoverCity() {
    if (!hoverCity) return;
    hideHoverPill();
    if (state.hover) showHoverPill(state.hover);
  }

  function showHoverPill(region) {
    $('hover-pill').textContent = hoverPillText(region);
    $('hover-pill').hidden = false;
  }

  function hideHoverPill() {
    hoverCity = null;
    $('map').classList.toggle('is-on-city', false);
    $('hover-pill').hidden = true;
  }

  /* ---------- 이름표 ---------- */

  /** 화면의 한 점을 가운데로 하는 상자 */
  function boxAround(x, y, w, hgt) { return { x1: x - w / 2, x2: x + w / 2, y1: y - hgt / 2, y2: y + hgt / 2 }; }

  /** 이름표가 차지할 화면 상자(겹침 판정용 어림값: 한글 한 글자 ≈ 글자 크기). side 를 주면 점의 그쪽 옆이다. */
  function labelBox(latlng, text, px, side) {
    const p = map.project(latlng, map.getZoom());
    const w = text.length * px + 6, hgt = px + 6;
    const [dx, dy] = side ? CITY_LABEL_SIDES[side] : [0, 0];
    return boxAround(p.x + dx * (w / 2 + CITY_LABEL_GAP), p.y + dy * (hgt / 2 + CITY_LABEL_GAP), w, hgt);
  }

  function boxesOverlap(a, b) { return a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2; }

  /** 이름표를 놓는다. 밑에 깔리는 지역(없으면 null)의 채움색이 진하면 흰 글자로 쓴다. */
  function addLabel(latlng, text, under, extraClass) {
    const tone = under && fillOf(under, false).dark ? ' map-label--on-dark' : '';
    const icon = L.divIcon({ className: 'map-label' + tone + (extraClass ? ' ' + extraClass : ''), html: h('span', '', text), iconSize: [0, 0] });
    return L.marker(latlng, { icon: icon, pane: 'labels', interactive: false, keyboard: false }).addTo(labelLayer);
  }

  /** 지역 이름표의 자리: 가운데. 도시 점과 겹치면 그 위나 아래, 그래도 안 되면 겹치더라도 가운데(이름은 꼭 보이게). */
  function regionLabelSpots(region) {
    const at = (side, avoidDots) => ({ pos: region.center, region: region, side: side, avoidDots: avoidDots });
    return [at('', true), at('above', true), at('below', true), at('', false)];
  }

  /** 독도 이름표: 언제나 띄우고, 섬을 가리지 않게 지금 그려진 섬의 아래 끝이나 위 끝 너머 바다에 놓는다. */
  function specialLabels() {
    return specials().map((r) => {
      const [[south], [north]] = boundsOf(r.parts);
      const at = (side, lat) => ({ pos: [lat, r.center[1]], region: null, side: side, avoidDots: false });
      return { key: r.key, text: r.label, spots: [at('below', south), at('above', north)] };
    });
  }

  /** 지금 줌·모드에서 보여 줄 이름표 후보. 앞에 있을수록 먼저 자리를 잡는다. */
  function labelCandidates() {
    const low = state.mode === 'kr' && map.getZoom() < MAP_RULES.kr.sggLabelZoom; // 시·군 이름을 다 띄우기에는 작은 줌
    const picking = (r) => !!state.sido && r.sido === state.sido;                  // 고르고 있는 시·도의 시·군
    if (low && !state.sido) return sidoLabels.concat(specialLabels());
    const list = Array.from(regions[state.mode].values()).filter((r) => !r.special);
    // 세계는 다녀온 나라만. 작은 줌의 시·도 화면은 그 시·도의 시·군 이름을 놓고, 남는 자리에 다른 시·도 이름을 놓는다.
    const shown = low ? list.filter(picking) : state.mode === 'kr' ? list : list.filter(summaryOf);
    const rank = (r) => (picking(r) ? 2e9 : 0) + (summaryOf(r) ? 1e9 : 0) + r.area; // 고르는 시·도 먼저, 다녀온 곳, 넓은 곳
    return shown.sort((a, b) => rank(b) - rank(a)).map(regionLabel)
      .concat(low ? sidoLabels.filter((cand) => cand.text !== state.sido) : [])
      .concat(state.mode === 'kr' ? specialLabels() : [])
      .concat(cityLabelCandidates(), majorCandidates())
      .sort((a, b) => (a.turn || 0) - (b.turn || 0));
  }

  // 이름표가 자리를 잡는 차례(turn). 적지 않은 것(지역 이름)은 0 이다.
  // 나라의 상세를 보는 동안에는 그 나라의 이름(이미 패널에 크게 있다)보다 그 나라의 도시들이 먼저다.
  const LABEL_TURN = { picked: -3, keep: -2, own: -1, visited: 1, major: 2, open: 3 };

  /** 지역 이름표의 후보. 자기 도시가 없는 나라(홍콩)는 이름을 눌러도 그 나라가 열리게 도시처럼 다룬다. */
  function regionLabel(r) {
    const open = r.scope === 'world' && r === state.selected;
    return {
      key: r.key, text: r.label, turn: open ? LABEL_TURN.open : 0, target: lacksCities(r) ? wholeSpot(r) : null,
      spots: regionLabelSpots(r).filter((spot) => spot.avoidDots || !open),
    };
  }

  /** 다녀온 도시들과 지금 고른 도시(세계 지도에서만). 여행이나 장소에 쓰였고 목록에 있는 것만. 언제나 점을 찍는다. */
  function dottedCities() {
    if (state.mode !== 'world') return [];
    const list = [].concat(...state.agg.world.map((entry) => entry.cities.filter((city) => city.listed)));
    const picked = state.city && !list.some((city) => city.listed === state.city);
    return picked ? list.concat({ name: state.city.name, listed: state.city, isNew: true }) : list;
  }

  /**
   * 지금 줌에서 이름표를 띄우는 도시인가. 세계 전체 보기에서는 띄우지 않는다.
   * 조금만 확대된 상태(넓은 나라, 멀리 떨어진 두 나라)에서는 보고 있는 나라의 도시와 보고 있는 상세의 도시만.
   */
  function namesCity(city) {
    const zoomed = map.getZoom() - wholeZoom;
    return zoomed >= CITY_LABEL_ZOOM || (zoomed > 0 && (city.region === state.selected || screenCities().includes(city)));
  }

  /** 도시 이름표의 자리: 점 옆의 네 곳 */
  function citySides(city) {
    return Object.keys(CITY_LABEL_SIDES).map((side) => ({ pos: city.pos, region: city.region, side: side, avoidDots: true }));
  }

  /** 가장 중요한 도시인가. 보고 있는 나라의 이런 도시는 다른 도시의 이름에 밀려나지 않는다. */
  function keeps(city) { return majors.some((major) => major.city === city && major.rank <= MAJOR_KEEP_RANK); }

  /** 다녀온 도시의 이름표 후보: 보고 있는 상세의 도시부터. 고른 도시는 언제나 맨 먼저. */
  function cityLabelCandidates() {
    const on = new Set(screenCities());
    return dottedCities().filter((city) => city.listed === state.city || namesCity(city.listed))
      .sort((a, b) => on.has(b.listed) - on.has(a.listed))
      .map((city) => ({
        key: 'city|' + city.listed.id, text: city.name, city: city.listed, target: city.listed, first: city.listed === state.city, spots: citySides(city.listed),
        turn: city.listed === state.city ? LABEL_TURN.picked : city.listed.region !== state.selected ? LABEL_TURN.visited : keeps(city.listed) ? LABEL_TURN.keep : LABEL_TURN.own,
      }));
  }

  /** 가 보지 않은 주요 도시 후보: 화면 안의 것만, 보고 있는 나라부터 중요한 순. 자리가 있을 때만 점과 이름표를 함께 놓는다(renderLabels). */
  function majorCandidates() {
    if (state.mode !== 'world' || !mapReady()) return [];
    const zoom = map.getZoom(), size = map.getSize();
    const limit = MAJOR_RANK_AT.find(([from]) => zoom >= from)[1];
    const own = (city) => city.region === state.selected;
    const limitOf = (city) => (own(city) ? limit + MAJOR_RANK_BONUS : state.selected ? Math.max(0, limit - MAJOR_RANK_BONUS) : limit);
    const inView = (city) => {
      const p = map.latLngToContainerPoint(city.pos);
      return p.x >= -MAJOR_MARGIN_PX && p.y >= -MAJOR_MARGIN_PX && p.x <= size.x + MAJOR_MARGIN_PX && p.y <= size.y + MAJOR_MARGIN_PX;
    };
    const named = (city) => city.whole && summaryOf(city.region); // 기록이 있는 나라는 이미 나라 이름표가 있다
    return majors.filter(({ city, rank }) => rank <= limitOf(city) && namesCity(city) && !shownDots.has(city) && !named(city) && inView(city))
      .sort((a, b) => own(b.city) - own(a.city))
      .map(({ city, rank }) => ({
        key: 'city|' + city.id, text: city.name, city: city, target: city, major: true, rank: rank, spots: citySides(city),
        turn: own(city) && rank <= MAJOR_KEEP_RANK ? LABEL_TURN.keep : LABEL_TURN.major,
      }));
  }

  function labelPx(cand) { return cand.major ? MAJOR_LABEL_PX : LABEL_PX; }

  /**
   * 도시 이름표의 자리를, 뒤에 올 주요 도시(rest)의 점을 덜 가리는 순으로 다시 늘어놓는다(중요한 도시를 가릴수록 뒤로).
   * 그러지 않으면 폰에서 오사카의 이름이 도쿄나 후쿠오카의 자리를 차지한다. 고른 도시는 화면 밖으로 나가는 자리도 뒤로 미룬다.
   * wanted 는 아직 이름을 놓지 않은, 보고 있는 나라의 다녀온 도시들에 남은 자리 { box, cost }다. 남은 자리가 적을수록 막지 않는다.
   */
  function clearSides(cand, rest, wanted) {
    const cost = (spot) => {
      const box = labelBox(spot.pos, cand.text, labelPx(cand), spot.side);
      return sum(rest.filter((other) => boxesOverlap(other.dot, box)), (other) => 0.5 ** other.rank)
        + sum(wanted.filter((other) => boxesOverlap(other.box, box)), (other) => other.cost) + (cand.first && !insideMap(box) ? 4 : 0);
    };
    return cand.spots.map((spot) => ({ spot: spot, cost: cost(spot) })).sort((a, b) => a.cost - b.cost).map((item) => item.spot);
  }

  /** 이름표의 상자가 지도 화면 안에 다 들어오는가 */
  function insideMap(box) {
    const size = map.getSize(), corner = map.project(map.containerPointToLatLng([0, 0]), map.getZoom());
    return box.x1 >= corner.x && box.y1 >= corner.y && box.x2 <= corner.x + size.x && box.y2 <= corner.y + size.y;
  }

  function addDot(city, className, px, above) {
    const icon = L.divIcon({ className: className, iconSize: [px, px] });
    L.marker(city.pos, { icon: icon, pane: 'cities', interactive: false, keyboard: false, zIndexOffset: above }).addTo(cityLayer);
    shownDots.set(city, px / 2);
  }

  /** 다녀온 도시와 고른 도시의 점을 다시 찍는다. 보고 있는 상세의 도시(도시를 골랐으면 그 도시만)는 크게, 다른 점 위에 둔다. */
  function renderCityDots() {
    const on = new Set(focusCities());
    cityLayer.clearLayers();
    shownDots = new Map();
    dottedCities().forEach(({ listed: city, isNew }) => {
      const big = on.has(city);
      addDot(city, 'city-dot' + (big ? ' is-on' : '') + (isNew ? ' is-new' : ''), big ? CITY_DOT_PX.on : CITY_DOT_PX.normal, big ? 1000 : 0);
    });
  }

  /** 지금 화면의 위치를 견주는 값. 지도를 옮겼는지 알아낸다. */
  function viewSpot() {
    const p = map.latLngToContainerPoint([0, 0]);
    return [map.getZoom(), Math.round(p.x), Math.round(p.y)].join();
  }

  function renderMarks() {
    markedView = mapReady() ? viewSpot() : '';
    renderCityDots();
    renderLabels();
  }

  /**
   * 후보를 차례로 놓되, 이미 놓인 이름표나 도시 점과 겹치면 다음 자리를 시도하고 없으면 숨긴다.
   * 주요 도시는 점까지 자리가 있어야 하고, 이름표를 놓을 때 점도 함께 찍는다(이름 없는 점이 남지 않게).
   * 고른 도시의 이름은 자리가 없어도 놓는다(맨 먼저 놓으므로 다른 이름표와 겹치지는 않고, 이웃 도시의 점을 덮을 수는 있다).
   */
  function renderLabels() {
    labelLayer.clearLayers();
    hoverMarker = null;
    shownLabels = new Map();
    labelSido = state.sido;
    const taken = [];
    let majorCount = 0;
    const around = (pos, px) => { const p = map.project(pos, map.getZoom()); return boxAround(p.x, p.y, px, px); };
    const dots = dottedCities().map((city) => around(city.listed.pos, CITY_DOT_PX.on));
    const cands = labelCandidates();
    const waiting = cands.filter((cand) => cand.major); // 아직 자리를 정하지 않은 주요 도시들
    waiting.forEach((cand) => { cand.dot = around(cand.city.pos, MAJOR_DOT_PX); });
    const hitsAny = (list, box) => list.some((other) => boxesOverlap(other, box));
    // 고른 도시의 점 바로 옆에 다른 도시의 이름이 붙으면 그 점의 이름으로 읽힌다. 점이 겹친 도시의 이름은 숨기고, 다른 이름은 떨어뜨린다.
    const pickedDot = state.city ? around(state.city.pos, CITY_DOT_PX.on) : null;
    const pickedArea = state.city ? around(state.city.pos, PICKED_CLEAR_PX) : null;
    let ownNames = cands.filter((cand) => cand.city && !cand.major && !cand.first && cand.city.region === state.selected); // 아직 놓지 않은 것
    const boxesOf = (cand) => cand.spots.map((spot) => labelBox(spot.pos, cand.text, labelPx(cand), spot.side));
    const place = (cand, spot, box) => {
      taken.push(box);
      const look = [spot.side && 'map-label--' + spot.side, cand.major && 'map-label--major', cand.first && 'map-label--picked'].filter(Boolean).join(' ');
      shownLabels.set(cand.key, { marker: addLabel(spot.pos, cand.text, spot.region, look), box: box, city: cand.target || null });
      if (cand.major) { majorCount += 1; dots.push(cand.dot); addDot(cand.city, 'major-dot', MAJOR_DOT_PX, -1000); }
    };
    cands.forEach((cand) => {
      if (cand.major) {
        waiting.splice(waiting.indexOf(cand), 1);
        if ((state.selected && majorCount >= MAJOR_MAX) || hitsAny(taken, cand.dot) || hitsAny(dots, cand.dot)) return;
      }
      ownNames = ownNames.filter((other) => other !== cand);
      const blocked = dots.concat(cand.dot || []);
      const wanted = [].concat(...ownNames.map((other) => boxesOf(other).filter((box) => !hitsAny(taken, box) && !hitsAny(blocked, box))
        .map((box, i, free) => ({ box: box, cost: 0.5 / free.length }))));
      const beside = pickedDot && cand.city && !cand.first; // 고른 도시가 있을 때의 다른 도시
      if (beside && boxesOverlap(pickedDot, around(cand.city.pos, CITY_DOT_PX.normal))) return;
      const spots = (cand.city ? clearSides(cand, waiting, wanted) : cand.spots).map((spot) => ({ spot: spot, box: labelBox(spot.pos, cand.text, labelPx(cand), spot.side) }));
      const free = spots.find(({ spot, box }) => !hitsAny(taken, box) && !(spot.avoidDots && hitsAny(dots, box)) && !(beside && boxesOverlap(pickedArea, box)));
      const best = free || (cand.first ? spots[0] : null);
      if (best) place(cand, best.spot, best.box);
    });
    if (state.hover) showHoverLabel(state.hover);
  }

  /** 이미 보이는 이름표면 굵게, 안 보이던 지역이면 hover 동안만 띄운다(겹치는 이름표는 흐리게). */
  function showHoverLabel(region) {
    clearHoverLabel();
    const shown = shownLabels.get(region.key);
    if (shown) { shown.marker.getElement().classList.add('is-hover'); return; }
    const box = labelBox(region.center, region.label, HOVER_LABEL_PX);
    shownLabels.forEach((other) => {
      if (boxesOverlap(other.box, box)) other.marker.getElement().classList.add('is-dim');
    });
    hoverMarker = addLabel(region.center, region.label, region, 'is-hover');
  }

  function clearHoverLabel() {
    if (hoverMarker) { labelLayer.removeLayer(hoverMarker); hoverMarker = null; }
    shownLabels.forEach((shown) => shown.marker.getElement().classList.remove('is-hover', 'is-dim'));
  }

  /* ========== 패널 ========== */

  function renderAll() {
    if (!map || !state.agg) return;
    dropMissingScreens();
    syncHighlight();
    paintAllRegions();
    renderMarks();
    renderPanel();
  }

  const VIEWS = {
    home: renderHome, sido: renderSido, region: renderRegion, trips: renderTrips, trip: renderTripDetail, places: renderPlaces, place: renderPlaceDetail,
  };

  function renderPanel() {
    const view = viewName();
    if (photoStore.watcher) photoStore.watcher.disconnect(); // 보이는 화면을 새로 그리므로, 앞서 지켜보던 사진 틀은 놓아 준다
    Object.keys(VIEWS).forEach((name) => { $('view-' + name).hidden = name !== view; });
    VIEWS[view]();
  }

  function renderHome() {
    renderStats();
    renderSearchResults();
    renderRegionList();
  }

  function renderStats() {
    const agg = state.agg;
    const total = regions.kr.size - specials().length; // 독도는 시·군 수에 세지 않고, 다녀왔으면 뒤에 따로 적는다
    const visited = agg.kr.filter((entry) => !entry.region.special).length;
    $('stat-kr').textContent = visited;
    $('stat-kr-total').textContent = total;
    $('stat-kr-special').textContent = specialNames(agg.kr).map((name) => ' · ' + name).join('');
    $('stat-kr-bar').style.width = (total ? visited / total * 100 : 0) + '%';
    $('stat-world').textContent = agg.world.length; // 대한민국은 세지 않는다
    $('stat-trips').textContent = agg.trips.length;
    $('stat-places').textContent = agg.places.length;
  }

  /* ---------- 지역 검색 (지도 탭과 여행 폼·장소 폼이 같이 쓴다) ---------- */

  const NO_MATCH = 4;

  /** 검색어와 맞는 정도: 0 이름이 완전히 같음 · 1 다른 이름이 완전히 같음 · 2 앞부분이 같음 · NO_MATCH. entry 는 지역이나 도시 */
  function matchRank(entry, q) {
    const starts = (term) => term.startsWith(q);
    if (entry.main.includes(q)) return 0;
    if (entry.other.includes(q)) return 1;
    return entry.main.some(starts) || entry.other.some(starts) ? 2 : NO_MATCH;
  }

  /**
   * 국내 시·군, 나라, 해외 도시를 이름으로 찾는다. 결과는 { region, city }(도시가 아니면 city 는 null). 상한을 넘으면 more 로 알린다.
   * 잘 맞는 것부터, 같은 정도면 국내 → 나라 → 합쳐진 구로 찾은 국내(해운대 → 부산) → 도시(목록 순서). 이름 중간이 맞는 지역은 맨 뒤.
   */
  function searchRegions(query) {
    const q = norm(query);
    if (!q) return { items: [], more: false };
    const hits = [];
    const add = (rank, group, region, city) => hits.push({ order: rank * 10 + group, region: region, city: city });
    ['kr', 'world'].forEach((scope, group) => regions[scope].forEach((region) => {
      const rank = matchRank(region, q);
      if (rank < NO_MATCH) add(rank, group, region, null);
      else if (region.guTerms.some((term) => term.startsWith(q))) add(2, 2, region, null);
      else if (region.search.includes(q)) add(3, group, region, null);
    }));
    cities.list.forEach((city) => {
      const country = city.region.main.find((name) => q.startsWith(name)); // "일본 오사카"처럼 나라까지 적은 경우
      const rest = country ? q.slice(country.length) : '';
      const rank = Math.min(matchRank(city, q), rest ? matchRank(city, rest) : NO_MATCH);
      if (rank < NO_MATCH) add(rank, 3, city.region, city);
    });
    // "광주"면 광주가 경기 광주시보다 앞이다(main 에서 먼저 나오는 이름이 더 정확하다)
    const exact = (hit) => hit.region.main.indexOf(q);
    hits.sort((a, b) => a.order - b.order
      || (a.city ? 0 : exact(a) - exact(b) || a.region.name.localeCompare(b.region.name, 'ko')));
    return { items: hits.slice(0, SEARCH_LIMIT), more: hits.length > SEARCH_LIMIT };
  }

  /** 눌러서 고르는 한 줄(검색 결과, 도시 추천). tag 는 오른쪽에 붙는 딱지(없어도 된다). */
  function pickRow(name, tag, onPick) {
    const li = h('li');
    const btn = h('button', 'search__item');
    btn.type = 'button';
    btn.append(h('span', 'search__name', name));
    if (tag) btn.append(h('span', 'tag', tag));
    btn.addEventListener('click', onPick);
    li.append(btn);
    return li;
  }

  /** 검색 결과 목록을 그린다. 결과를 누르면 onPick(region, city). none 은 결과가 없을 때의 문구. */
  function fillSearchResults(box, query, onPick, none) {
    box.replaceChildren();
    box.hidden = !query.trim();
    if (box.hidden) return;
    const found = searchRegions(query);
    if (!found.items.length) { box.append(h('li', 'search__none', none)); return; }
    found.items.forEach(({ region, city }) => box.append(city
      ? pickRow(stopName({ region: region, city: city.name }), '해외 도시', () => onPick(region, city))
      : pickRow(region.name, region.scope === 'kr' ? '국내' : '나라', () => onPick(region, null))));
    if (found.more) box.append(h('li', 'search__none', '더 있습니다. 이름을 더 적어 주세요.'));
  }

  /** 검색 칸의 Enter: 첫 결과를 고른다. 한글을 조합하는 중의 Enter 는 글자를 확정할 뿐이므로 넘긴다. */
  function onSearchEnter(event, input, onPick) {
    if (event.key !== 'Enter') return;
    event.preventDefault(); // 폼 안에서도 저장으로 이어지지 않게
    if (event.isComposing || event.keyCode === 229) return;
    const first = searchRegions(input.value).items[0];
    if (first) onPick(first.region, first.city);
  }

  function renderSearchResults() { fillSearchResults($('search-results'), $('search-input').value, pickSearchResult, '찾는 지역이 없습니다.'); }

  /** 도시를 고르면 그 나라의 지역 상세를 그 도시를 고른 채로 연다. */
  function pickSearchResult(region, city) {
    $('search-input').value = '';
    $('search-input').blur();
    selectRegion(region, true, city);
  }

  /* ---------- 다녀온 지역 목록 ---------- */

  function metaLine(summary) {
    const parts = [];
    if (summary.tripCount) parts.push('여행 ' + summary.tripCount + '회');
    if (summary.lastVisit) parts.push('최근 ' + fmtDate(summary.lastVisit));
    if (summary.placeCount) parts.push('장소 ' + summary.placeCount + '곳');
    return parts.join(' · ');
  }

  const byName = (a, b) => a.region.name.localeCompare(b.region.name, 'ko');
  const SORTERS = {
    recent: (a, b) => b.lastVisit.localeCompare(a.lastVisit) || byName(a, b),
    rating: (a, b) => (b.avg === null ? -1 : b.avg) - (a.avg === null ? -1 : a.avg) || byName(a, b), // 별점 없는 곳은 뒤로
    name: byName,
  };

  /** 현재 모드의 목록 항목. 세계 모드에는 국내 기록을 한 줄(대한민국)로 넣는다. */
  function listEntries() {
    if (state.mode === 'kr') return state.agg.kr.slice();
    const entries = state.agg.world.slice();
    if (state.agg.home) entries.push(Object.assign({ region: regions.world.get(HOME_COUNTRY), cities: [], isHome: true }, state.agg.home));
    return entries.filter((e) => e.region);
  }

  /** 다녀온 도시 한 줄(다녀온 나라 목록과 지역 상세가 같이 쓴다). 누르면 그 도시를 고른다. 목록에 없는 도시는 글자만 둔다. */
  function cityRow(city) {
    const row = h('li', 'city');
    const line = h(city.listed ? 'button' : 'span', 'city__line' + (city.listed ? ' city__btn' : ''));
    const facts = [metaLine(city), city.avg === null ? '' : '평균 ' + fmtRating(city.avg)].filter(Boolean).join(' · ');
    line.append(h('span', 'city__name', city.name), h('span', 'city__meta', facts));
    if (city.listed) {
      line.type = 'button';
      line.addEventListener('click', () => selectRegion(city.listed.region, true, city.listed));
    }
    row.append(line);
    return row;
  }

  function regionRow(entry) {
    const li = h('li', 'region');
    const btn = h('button', 'region__btn');
    btn.type = 'button';
    const head = h('span', 'region__head');
    head.append(h('span', 'region__name', entry.region.name), ratingNode(entry.avg));
    btn.append(head, h('span', 'region__meta', entry.isHome ? entry.visitedText + ' · 국내 지도에서 보기' : metaLine(entry)));
    btn.addEventListener('click', () => selectRegion(entry.region, true));
    li.append(btn);
    if (entry.cities.length) {
      const list = h('ul', 'cities');
      list.append(...entry.cities.map(cityRow));
      li.append(list);
    }
    return li;
  }

  function renderRegionList() {
    const entries = listEntries().sort(SORTERS[state.sort]);
    const empty = $('list-empty');
    $('list-title').textContent = state.mode === 'kr' ? '다녀온 시·군' : '다녀온 나라';
    $('region-list').replaceChildren(...entries.map(regionRow));
    empty.hidden = entries.length > 0;
    if (!state.loaded) empty.textContent = '기록을 불러오는 중…';
    else if (!state.records.length) empty.textContent = '위의 + 여행 기록을 누르거나 지도에서 다녀온 지역을 눌러 첫 여행을 남겨 보세요.';
    else empty.textContent = state.mode === 'kr' ? '아직 국내 기록이 없습니다. 지도에서 시·군을 눌러 보세요.' : '아직 해외 기록이 없습니다. 지도에서 나라를 눌러 보세요.';
  }

  /* ---------- 시·도 화면: 손가락으로 시·도를 먼저 누른 뒤 시·군을 고르는 곳 ---------- */

  /** 시·군 하나를 고르는 버튼. 다녀온 곳은 색과 함께 ✓ 로도 표시한다. */
  function sidoButton(region) {
    const li = h('li');
    const btn = h('button', 'sido-btn');
    const visited = !!summaryOf(region);
    btn.type = 'button';
    btn.append(h('span', 'sido-btn__name', region.label));
    if (visited) {
      const mark = h('span', 'sido-btn__mark', '✓');
      mark.setAttribute('aria-hidden', 'true');
      btn.append(mark);
      btn.classList.add('is-visited');
      btn.setAttribute('aria-label', region.label + ', 다녀온 곳');
    }
    btn.addEventListener('click', () => selectRegion(region, true));
    li.append(btn);
    return li;
  }

  /** 지도에서 작은 시·군은 확대해도 누르기 어려우므로, 그 시·도의 시·군을 모두 버튼으로 내놓는다(가나다순, 독도는 경북의 맨 뒤). */
  function renderSido() {
    const list = sidos.get(state.sido).slice().sort((a, b) => a.label.localeCompare(b.label, 'ko'));
    const all = list.concat(specials().filter((region) => region.sido === state.sido));
    const visited = list.filter(summaryOf).length; // 독도는 시·군 수에 세지 않고 뒤에 따로 적는다
    const marks = (visited ? [visited + '곳'] : []).concat(all.filter((region) => region.special && summaryOf(region)).map((region) => region.label));
    $('sido-back').textContent = backLabel();
    $('sido-title').textContent = state.sido + ' 시·군 ' + list.length + '곳';
    $('sido-summary').textContent = '지도에서 누르거나 아래에서 골라 주세요.' + (marks.length ? ' ✓ 표시는 다녀온 곳입니다(' + marks.join(' · ') + ').' : '');
    $('sido-list').replaceChildren(...all.map(sidoButton));
  }

  /* ---------- 여행 한 줄 (여행 탭과 지역 상세가 같이 쓴다) ---------- */

  /** visit 을 주면(지역 상세) 그 지역에 준 별점을 보여 주고, 없으면(여행 탭) 장소 수와 다녀온 지역들을 보여 준다. */
  function tripRow(trip, visit) {
    const li = h('li', 'trip');
    const btn = h('button', 'trip__btn');
    btn.type = 'button';
    const head = h('span', 'trip__head');
    const name = h('span', 'trip__name');
    name.append(h('span', 'trip__title', tripTitle(trip)));
    if (trip.liked) name.append(heartNode('좋았던 여행'));
    head.append(name);
    if (visit) head.append(ratingNode(visit.rating));
    const placeCount = visit ? 0 : placesOf(trip).length;
    btn.append(head, h('span', 'trip__meta', fmtPeriod(trip.startDate, trip.endDate, !visit) + (placeCount ? ' · 장소 ' + placeCount + '곳' : '')));
    const names = trip.regions.map(stopName).join(' · ');
    if (!visit && names !== tripTitle(trip)) btn.append(h('span', 'trip__meta', names)); // 제목을 비운 한 곳짜리 여행은 제목이 곧 지역 이름이다
    addRowThumb(btn, trip, tripTitle(trip));
    btn.addEventListener('click', () => openTrip(trip));
    li.append(btn);
    return li;
  }

  /* ---------- 여행 탭 ---------- */

  function renderTrips() {
    const liked = state.tripFilter === 'liked';
    const list = liked ? state.agg.trips.filter((trip) => trip.liked) : state.agg.trips;
    const groups = []; // 연도별 묶음(최근 연도부터)
    list.forEach((trip) => {
      const year = dateParts(trip.startDate).y;
      const last = groups[groups.length - 1];
      if (last && last.year === year) last.trips.push(trip); else groups.push({ year: year, trips: [trip] });
    });
    markPressed('filter', state.tripFilter);
    $('trips-count').textContent = list.length ? String(list.length) : '';
    $('trip-groups').replaceChildren(...groups.map((group) => {
      const section = h('section', 'year');
      const rows = h('ul', 'trip-list');
      rows.append(...group.trips.map((trip) => tripRow(trip, null)));
      section.append(h('h3', 'year__title', group.year + '년'), rows);
      return section;
    }));
    const empty = $('trips-empty');
    empty.hidden = list.length > 0;
    if (!state.loaded) empty.textContent = '기록을 불러오는 중…';
    else if (liked && state.agg.trips.length) empty.textContent = '아직 좋았던 여행으로 표시한 여행이 없습니다. 여행을 열어 하트를 눌러 보세요.';
    else empty.textContent = '아직 여행 기록이 없습니다. 위의 + 여행 기록을 눌러 첫 여행을 남겨 보세요.';
  }

  /* ---------- 장소 한 줄 (장소 탭 · 지역 상세 · 여행 상세가 같이 쓴다) ---------- */

  /** hide 는 그 화면에서 이미 보이는 것: 지역 상세면 'region'(도시만 보여 준다), 도시를 고른 지역 상세면 'city'(지역을 뺀다), 여행 상세면 'trip'(날짜를 뺀다) */
  function placeRow(place, hide) {
    const li = h('li', 'place');
    const btn = h('button', 'place__btn');
    btn.type = 'button';
    const head = h('span', 'place__head');
    const name = h('span', 'place__name');
    const trip = hide === 'trip' ? null : tripOf(place);
    name.append(h('span', 'place__title', place.name));
    if (place.liked) name.append(heartNode('좋았던 곳'));
    head.append(name, ratingNode(place.rating));
    btn.append(head, h('span', 'place__meta', [KIND_LABEL[place.kind], hide === 'city' ? '' : hide === 'region' ? place.city : stopName(place)].filter(Boolean).join(' · ')));
    if (trip) btn.append(h('span', 'place__meta', fmtPeriod(trip.startDate, trip.endDate, false)));
    addRowThumb(btn, place, place.name);
    btn.addEventListener('click', () => openPlace(place));
    li.append(btn);
    return li;
  }

  /* ---------- 장소 탭 ---------- */

  function isTasty(place) { return place.liked && TASTY_KINDS.includes(place.kind); }

  /** 최근순: 연결된 여행이 늦게 끝난 것부터. 여행이 없는 장소는 뒤에, 적은 때가 최근인 것부터. */
  function byRecentPlace(a, b) {
    const endOf = (place) => { const trip = tripOf(place); return trip ? trip.endDate : ''; };
    return endOf(b).localeCompare(endOf(a)) || b.createdAt.localeCompare(a.createdAt) || a.name.localeCompare(b.name, 'ko');
  }

  const PLACE_SORTERS = {
    recent: byRecentPlace,
    rating: (a, b) => (b.rating || 0) - (a.rating || 0) || byRecentPlace(a, b), // 별점 없는 곳(null)은 맨 뒤
  };

  /** 거르기 조건을 모두 만족하는 장소들을 고른 순서로 */
  function filteredPlaces() {
    const f = state.placeFilter;
    const q = norm(f.query);
    return state.agg.places.filter((place) => (f.pick === 'all' || (f.pick === 'liked' ? place.liked : isTasty(place)))
      && (!f.kind || place.kind === f.kind)
      && (!f.region || regionId(place.region.scope, place.region.key) === f.region)
      && (!q || norm(place.name).includes(q) || norm(place.memo).includes(q))).sort(PLACE_SORTERS[state.placeSort]);
  }

  /** 지역 거르기의 선택지: 장소가 있는 지역만(국내 먼저, 이름순). 고른 지역의 장소가 모두 없어졌으면 전체로 돌린다. */
  function renderPlaceRegionFilter() {
    const list = Array.from(new Set(state.agg.places.map((place) => place.region)))
      .sort((a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name, 'ko'));
    const ids = list.map((region) => regionId(region.scope, region.key));
    if (!ids.includes(state.placeFilter.region)) state.placeFilter.region = '';
    $('places-region').replaceChildren(option('', '전체 지역'), ...list.map((region, i) => option(ids[i], region.name)));
    $('places-region').value = state.placeFilter.region;
  }

  function renderPlaces() {
    renderPlaceRegionFilter();
    const list = filteredPlaces();
    const total = state.agg.places.length;
    const empty = $('places-empty');
    markPressed('pick', state.placeFilter.pick);
    $('places-count').textContent = list.length ? String(list.length) : '';
    $('places-list').replaceChildren(...list.map((place) => placeRow(place, '')));
    empty.hidden = list.length > 0;
    $('places-clear').hidden = list.length > 0 || !total;
    if (!state.loaded) empty.textContent = '기록을 불러오는 중…';
    else if (!total) empty.textContent = '아직 장소 기록이 없습니다. 위의 + 장소를 눌러 다녀온 식당이나 카페를 남겨 보세요.';
    else empty.textContent = '조건에 맞는 장소가 없습니다.' + (state.placeFilter.pick === 'tasty' ? ' 맛집에는 하트를 누른 식당과 카페가 모입니다.' : '');
  }

  function setPlaceFilter(change) {
    Object.assign(state.placeFilter, change);
    renderPlaces();
  }

  /** 거르기와 검색을 처음 상태로 돌린다. 정렬은 그대로 둔다. */
  function clearPlaceFilter() {
    $('places-search').value = '';
    $('places-kind').value = '';
    setPlaceFilter(noPlaceFilter());
  }

  /* ---------- 지역 상세 ---------- */

  function fillList(listId, countId, rows, emptyText) {
    $(countId).textContent = rows.length ? String(rows.length) : '';
    $(listId).replaceChildren(...(rows.length ? rows : [h('li', 'empty', emptyText)]));
  }

  function renderRegion() {
    const region = state.selected;
    const entry = summaryOf(region);
    const summary = $('region-summary');
    $('region-back').textContent = backLabel();
    $('region-name').textContent = region.name;
    summary.replaceChildren();
    if (entry) {
      const facts = [entry.tripCount ? '여행 ' + entry.tripCount + '회' : '여행 기록 없음'];
      if (entry.lastVisit) facts.push('최근 ' + fmtDate(entry.lastVisit));
      summary.append(ratingNode(entry.avg), h('span', '', facts.join(' · ')));
    } else {
      summary.textContent = '아직 기록이 없습니다.';
    }
    // 도시를 골랐으면 그 도시의 여행과 장소만 보여 준다. 나라만 적은 기록은 나라 전체에서 본다.
    const city = state.city;
    const shown = city ? summaryOfCity(city) : entry;
    renderPickedCity(city, shown);
    $('region-cities-box').hidden = !!city || !entry || !entry.cities.length;
    fillList('region-cities', 'region-city-count', entry && !city ? entry.cities.map(cityRow) : [], '');
    fillList('region-trips', 'region-trip-count', shown ? shown.visits.map((visit) => tripRow(visit.trip, visit)) : [],
      (city ? city.name : '이 지역') + '에 다녀온 여행을 남겨 보세요.');
    fillList('place-list', 'place-count', shown ? shown.places.map((place) => placeRow(place, city ? 'city' : 'region')) : [], '식당·카페·숙소 같은 장소를 남겨 보세요.');
  }

  /** 고른 도시의 안내와, 아래 목록이 그 도시의 것임을 알리는 제목. 기록 버튼 둘은 그 도시가 채워진 폼을 연다는 것을 글로 알린다. */
  function renderPickedCity(city, record) {
    $('region-picked').hidden = !city;
    $('region-picked-name').textContent = city ? city.name : '';
    $('region-picked-meta').textContent = !city ? '' : record ? metaLine(record) : '아직 기록이 없습니다.';
    $('region-picked-clear').textContent = city ? city.region.name + ' 전체 보기' : '';
    $('region-trips-title').textContent = city ? city.name + ' 여행' : '여행';
    $('region-places-title').textContent = city ? city.name + ' 장소' : '장소';
    $('btn-add-region-trip').textContent = city ? '+ ' + city.name + ' 여행 기록' : '+ 이 지역으로 여행 기록';
    $('btn-add-place').textContent = city ? '+ ' + city.name + ' 장소' : '+ 장소';
  }

  /* ---------- 여행 상세 · 장소 상세 ---------- */

  /** 눌러서 다른 상세로 가는 한 줄. side 는 오른쪽에 붙는 것(별점), meta 는 아랫줄 글자(둘 다 없어도 된다). */
  function linkRow(name, side, meta, onOpen) {
    const li = h('li', 'region');
    const btn = h('button', 'region__btn');
    btn.type = 'button';
    const head = h('span', 'region__head');
    head.append(h('span', 'region__name', name));
    if (side) head.append(side);
    btn.append(head);
    if (meta) btn.append(h('span', 'region__meta', meta));
    btn.addEventListener('click', onOpen);
    li.append(btn);
    return li;
  }

  function renderMemo(prefix, memo) {
    $(prefix + '-memo-box').hidden = !memo;
    $(prefix + '-memo').textContent = memo;
  }

  function renderTripDetail() {
    const trip = currentTrip();
    $('trip-back').textContent = backLabel();
    $('trip-title').textContent = tripTitle(trip);
    $('trip-period').textContent = fmtPeriod(trip.startDate, trip.endDate, false);
    renderLike('trip-like', trip, '♥ 좋았던 여행');
    fillList('trip-regions', 'trip-region-count', trip.regions.map((stop) => linkRow(stopName(stop), ratingNode(stop.rating), '', () => selectRegion(stop.region, true, listedCity(stop)))), '');
    fillList('trip-places', 'trip-place-count', placesOf(trip).map((place) => placeRow(place, 'trip')), '이 여행에서 들른 식당·카페·숙소를 남겨 보세요.');
    // 사진: 이 여행의 사진, 그리고 연결된 장소의 사진(장소 이름 아래에). 크게 보기에서는 이어서 넘겨 볼 수 있다.
    const own = viewerItems(trip, tripTitle(trip));
    const groups = placesOf(trip).filter((place) => place.photos.length).map((place) => viewerItems(place, place.name));
    const all = own.concat(...groups);
    renderPhotoStrip('trip', own, all);
    $('trip-place-photos-box').hidden = !groups.length;
    $('trip-place-photo-count').textContent = groups.length ? String(sum(groups, (items) => items.length)) : '';
    $('trip-place-photos').replaceChildren(...groups.map((items) => {
      const group = h('div', 'photo-group');
      const strip = h('ul', 'photo-strip');
      strip.append(...photoButtons(items, all));
      group.append(h('p', 'photo-group__name', items[0].name), strip);
      return group;
    }));
    renderMemo('trip', trip.memo);
  }

  function renderPlaceDetail() {
    const place = currentPlace();
    const trip = tripOf(place);
    $('place-back').textContent = backLabel();
    $('place-name').textContent = place.name;
    $('place-summary').replaceChildren(h('span', '', KIND_LABEL[place.kind]), ratingNode(place.rating));
    renderLike('place-like', place, '♥ 좋았던 곳');
    $('place-region').replaceChildren(linkRow(stopName(place), null, '', () => selectRegion(place.region, true, listedCity(place))));
    $('place-trip').replaceChildren(trip
      ? linkRow(tripTitle(trip), null, fmtPeriod(trip.startDate, trip.endDate, false), () => openTrip(trip))
      : h('li', 'empty', '연결된 여행이 없습니다.'));
    const photos = viewerItems(place, place.name);
    renderPhotoStrip('place', photos, photos);
    renderMemo('place', place.memo);
  }

  /* ---------- 좋았어요(하트) 켜고 끄기: 여행 상세와 장소 상세가 같이 쓴다 ---------- */

  let likeBusy = false;

  function renderLike(buttonId, record, onText) {
    const like = $(buttonId);
    like.textContent = record.liked ? onText : '♡ 좋았어요';
    like.classList.toggle('is-on', record.liked);
    like.setAttribute('aria-pressed', String(record.liked));
    like.disabled = likeBusy;
  }

  /** 하트를 켜거나 끈다. 누른 순간의 기록을 기준으로 보내고, 서버가 성공을 돌려준 뒤에만 화면이 바뀐다. */
  async function toggleLiked() {
    const target = currentTrip() || currentPlace();
    if (!target || likeBusy || !ensureWritable()) return;
    likeBusy = true;
    renderPanel();
    const record = Object.assign({}, target.raw, { liked: !target.liked, updatedAt: nowISO() });
    try {
      const sweep = () => sweepPhotos(photoIdsIn(target.raw).concat(theirPhotoIds(target.id))); // 내 내용으로 덮으면서 빠진 사진
      await perform({ id: target.id, record: record, base: target.raw, version: state.serverVersion },
        { done: sweep, kept: () => toast(KEPT_TEXT), failed: dropLostPhotos });
    } catch (err) {
      toast(err.message);
    } finally {
      likeBusy = false;
      renderPanel();
    }
  }

  /* ---------- 배너 · 토스트 · 새로고침 버튼 ---------- */

  let bannerAction = null;
  let toastTimer = null;

  function showBanner(text, actionLabel, onAction) {
    $('banner-text').textContent = text;
    $('banner-action').textContent = actionLabel;
    bannerAction = onAction;
    $('banner').hidden = false;
    if (map) map.invalidateSize();
  }

  function hideBanner() {
    if ($('banner').hidden) return;
    $('banner').hidden = true;
    if (map) map.invalidateSize();
  }

  function toast(text) {
    const node = $('toast');
    node.textContent = text;
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { node.hidden = true; }, TOAST_MS);
  }

  /** 조용한 동기화 때는 버튼을 바꾸지 않는다. */
  function renderRefreshButton(busy) {
    $('btn-refresh').disabled = busy;
    $('btn-refresh').textContent = busy ? '불러오는 중…' : '새로고침';
  }

  /* ========== 폼 공통 ========== */

  /** 쓰기 전에 확인: 암호가 없으면 암호 화면으로 보내고, 읽기 전용이면 알린다. */
  function ensureWritable() {
    if (!state.token) { openGate(); return false; }
    if (state.offline) { toast('서버에 연결되지 않아 지금은 읽기 전용입니다. 다시 시도를 눌러 주세요.'); return false; }
    return true;
  }

  /**
   * 별점 입력. 터치 대상이 44px 이 되도록 별 하나가 버튼 하나이고, 같은 별을 다시 누르면 반 개로 바뀐다.
   * 별점은 선택이므로, 매긴 뒤에는 지우는 버튼이 나타난다.
   */
  function starInput(label) {
    let value = 0;
    const row = h('div', 'star-row');
    const box = h('div', 'star-input');
    const text = h('span', 'star-row__text');
    const clear = h('button', 'btn btn--quiet btn--small', '지우기');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', label);
    text.setAttribute('aria-live', 'polite');
    clear.type = 'button';
    clear.setAttribute('aria-label', label + ' 지우기');
    const buttons = [1, 2, 3, 4, 5].map((n) => {
      const btn = h('button', 'star-btn');
      btn.type = 'button';
      btn.setAttribute('aria-label', '별 ' + n + '개');
      const fill = h('span', 'star-btn__fill');
      fill.append(h('span', 'star-btn__glyph', '★'));
      btn.append(h('span', 'star-btn__glyph', '★'), fill);
      btn.addEventListener('click', () => set(value === n ? n - 0.5 : n));
      return btn;
    });
    function set(next) {
      value = next || 0;
      buttons.forEach((btn, i) => { btn.dataset.fill = value >= i + 1 ? 'full' : value >= i + 0.5 ? 'half' : 'none'; });
      text.textContent = value ? fmtRating(value) + '점' : '별점 없음';
      clear.hidden = !value;
    }
    clear.addEventListener('click', () => set(0));
    box.append(...buttons);
    row.append(box, text, clear);
    set(0);
    return { node: row, set: set, get: () => value || null };
  }

  /** 도시 이름 칸에 적은 글자로 그 나라의 도시를 추천한다. 이미 정확히 맞은 도시는 뺀다. */
  function suggestCities(region, text) {
    const q = norm(text);
    const country = cities.byCountry.get(region.key);
    if (!q || !country) return [];
    const already = resolveCity(region, text);
    return country.list.map((city) => ({ city: city, rank: matchRank(city, q) }))
      .filter((hit) => hit.rank < NO_MATCH && hit.city !== already)
      .sort((a, b) => a.rank - b.rank).slice(0, CITY_SUGGEST_LIMIT).map((hit) => hit.city);
  }

  /**
   * 도시 이름 칸의 도우미: 추천 목록과, 지도에 점이 찍히는지 알리는 한 줄. 목록에 없는 이름도 그대로 저장할 수 있다.
   * getStop 은 지금 입력된 { region, city, cityId }(지역을 고르기 전이면 null), onChange 는 글자가 바뀐 뒤에 부른다.
   */
  function cityHelper(input, getStop, onChange) {
    const node = h('div');
    const list = h('ul', 'search__results');
    const note = h('span', 'field__note');
    note.setAttribute('aria-live', 'polite');
    node.append(list, note);
    function render(suggest) {
      const stop = getStop();
      const found = suggest && stop ? suggestCities(stop.region, stop.city) : [];
      list.replaceChildren(...found.map((city) => pickRow(city.name, '', () => {
        input.value = city.name;
        render(false);
        onChange();
        input.focus();
      })));
      list.hidden = !found.length;
      const listed = stop && listedCity(stop);
      note.hidden = !stop || !stop.city || !cities.loaded;
      note.textContent = note.hidden ? '' : listed ? '지도에 점으로 표시됩니다' : found.length ? '위에서 고르면 지도에 점으로 표시됩니다' : '목록에 없는 이름이라 지도에 점은 찍히지 않습니다';
    }
    input.addEventListener('input', () => { render(true); onChange(); });
    input.addEventListener('keydown', (event) => { if (event.key === 'Enter') event.preventDefault(); }); // 도시를 적는 중에 저장되지 않게
    render(false);
    return { node: node, render: render };
  }

  /** 폼 안에 실패 이유를 보여 준다. prefix 는 폼의 id 머리글자(tf, pf). */
  function showFormError(prefix, err) {
    $(prefix + '-error-text').textContent = err.message;
    $(prefix + '-error-token').hidden = err.status !== 401;
    $(prefix + '-error').hidden = false;
  }

  function setFormBusy(prefix, formState, busy) {
    formState.busy = busy;
    $(prefix + '-submit').disabled = $(prefix + '-cancel').disabled = busy;
    $(prefix + '-submit').textContent = busy ? '저장 중…' : '저장';
    $(prefix + '-progress').textContent = '';
  }

  /* ---------- 다른 기기와 겹쳤을 때 묻기 ---------- */

  const conflict = { op: null, info: null, hooks: null, busy: false };

  /**
   * 쓰기 한 건을 끝까지 처리한다. 끝나면 hooks.done(), 다른 기기가 같은 기록을 먼저 바꿨으면 어느 쪽을 남길지 묻고
   * 답에 따라 hooks.done()(내 내용으로 저장됨) 또는 hooks.kept()(다른 기기 내용을 둠)을 부른다. 실패는 던진다.
   * hooks.failed(err, op) 가 있으면 "내 내용으로 저장"이 실패했을 때 부른다(서버에 없는 사진을 보낼 내용에서 빼는 데 쓴다).
   */
  async function perform(op, hooks) {
    const out = await runWrite(op);
    if (out.conflict) openConflict(op, out.conflict, hooks); else hooks.done();
  }

  /** 다른 기기에 있는 내용을 한 줄로 */
  function describeRaw(raw) {
    const record = sanitizeRecord(raw);
    if (!record) return '';
    return record.type === 'trip'
      ? tripTitle(record) + ' · ' + fmtPeriod(record.startDate, record.endDate, false)
      : record.name + ' · ' + KIND_LABEL[record.kind];
  }

  /** 기록에서 사람이 고칠 수 있는 항목들: [이름, 보여 줄 값, (보여 줄 값과 다르면) 비교할 값] */
  function editableFields(raw) {
    const r = sanitizeRecord(raw);
    if (!r) return [];
    const memo = ['메모', r.memo.length > MEMO_PREVIEW ? r.memo.slice(0, MEMO_PREVIEW) + '…' : r.memo || '없음', r.memo];
    const score = (rating) => (rating === null ? '별점 없음' : fmtRating(rating) + '점');
    const liked = ['좋았어요', r.liked ? '표시함' : '표시 안 함'];
    const photos = ['사진', r.photos.length ? r.photos.length + '장' : '없음', r.photos.map((photo) => photo.id).join(' ')]; // 장수가 같아도 사진이나 순서가 다르면 다른 것이다
    if (r.type === 'place') {
      const trip = tripOf(r);
      return [
        ['이름', r.name], ['유형', KIND_LABEL[r.kind]],
        ['여행', trip ? tripTitle(trip) + ' · ' + fmtPeriod(trip.startDate, trip.endDate, false) : '연결 안 함', trip ? trip.id : ''],
        ['지역', stopName(r)], ['별점', score(r.rating)], liked, memo, photos,
      ];
    }
    return [
      ['제목', tripTitle(r)], ['기간', fmtPeriod(r.startDate, r.endDate, false)],
      ['지역', r.regions.map((stop) => stopName(stop) + ' ' + score(stop.rating)).join(', ')],
      liked, memo, photos,
    ];
  }

  /** 다른 기기의 기록이 내 것과 다른 항목만, 다른 기기의 값으로 */
  function differences(theirs, mine) {
    const other = editableFields(mine);
    return editableFields(theirs).filter((field, i) => {
      const last = field.length - 1; // 줄여 보여 주는 메모는 전체 내용으로, 여행은 id 로 비교한다
      return !other[i] || field[last] !== other[i][last];
    }).map((field) => field[0] + ': ' + field[1]);
  }

  function openConflict(op, info, hooks) {
    Object.assign(conflict, { op: op, info: info, hooks: hooks });
    const theirs = info.theirs ? describeRaw(info.theirs) : '';
    $('cx-text').textContent = op.remove ? '다른 기기에서 이 기록을 먼저 고쳤습니다. 그래도 삭제할까요?'
      : info.theirs ? '다른 기기에서 이 기록을 먼저 고쳤습니다. 내 내용으로 저장하면 다른 기기에서 고친 내용은 사라집니다.'
      : '다른 기기에서 이 기록을 지웠습니다. 내 내용으로 저장하면 기록이 다시 생깁니다.';
    $('cx-theirs').textContent = '다른 기기의 내용: ' + theirs;
    $('cx-theirs').hidden = !theirs;
    // 저장이면 내가 보내려는 내용과, 삭제면 내가 보고 있던 내용과 견준다.
    const diff = theirs ? differences(info.theirs, op.remove ? op.base : op.record) : [];
    $('cx-diff').replaceChildren(...diff.map((line) => h('li', '', line)));
    $('cx-diff-box').hidden = !diff.length;
    $('cx-mine').textContent = op.remove ? '그래도 삭제' : '내 내용으로 저장';
    $('cx-keep').textContent = info.theirs ? '다른 기기 내용 두기' : '지운 채로 두기';
    $('cx-error').hidden = true;
    setConflictBusy(false);
    if (!$('dlg-conflict').open) $('dlg-conflict').showModal();
  }

  function setConflictBusy(busy) {
    conflict.busy = busy;
    $('cx-mine').disabled = $('cx-keep').disabled = busy;
  }

  /** "내 내용으로 저장": 방금 받은 서버 내용을 기준으로 다시 보낸다. 그 사이 또 바뀌면 다시 묻는다. */
  async function resolveMine() {
    if (conflict.busy) return;
    const op = Object.assign({}, conflict.op, { base: conflict.info.theirs, version: conflict.info.version });
    const hooks = conflict.hooks;
    $('cx-error').hidden = true;
    setConflictBusy(true);
    try {
      const out = await runWrite(op);
      if (out.conflict) { openConflict(op, out.conflict, hooks); return; }
      $('dlg-conflict').close();
      hooks.done();
    } catch (err) {
      if (hooks.failed) hooks.failed(err, conflict.op);
      $('cx-error').textContent = err.message;
      $('cx-error').hidden = false;
    } finally {
      setConflictBusy(false);
    }
  }

  /** "다른 기기 내용 두기": 화면은 이미 서버 내용으로 맞춰져 있으므로 닫기만 한다. */
  function resolveKeep() {
    if (conflict.busy) return;
    $('dlg-conflict').close();
    conflict.hooks.kept();
  }

  /* ========== 여행 폼 ========== */

  // base·version 은 폼을 열 때의 원본과 문서 번호다. 폼이 열려 있는 동안 화면 데이터가 새로 받아져도 바뀌지 않는다.
  // photos 는 사진 칸(photoField). 고른 사진과 올린 상태를 들고 있어, 저장이 실패해도 폼이 열려 있는 동안 남는다.
  const tripForm = { id: '', base: null, version: null, keep: [], rows: [], busy: false, photos: null };

  /** 새 여행(trip 없음)이나 수정 폼을 연다. preset 을 주면 그 지역(city 도 주면 그 도시까지)이 이미 담겨 있다. */
  function openTripForm(trip, preset, city) {
    if (!ensureWritable()) return;
    Object.assign(tripForm, {
      id: trip ? trip.id : newId('t'),       // 새 기록의 id 도 여기서 정한다(다시 저장해도 같은 기록)
      base: trip ? trip.raw : null,
      version: trip ? state.serverVersion : null,
      keep: trip ? trip.unknownRegions : [], // 앱이 모르는 지역은 그대로 다시 저장한다
      rows: [],
    });
    $('tf-heading').textContent = trip ? '여행 수정' : '여행 기록';
    $('tf-start').value = trip ? trip.startDate : todayISO();
    $('tf-end').value = trip ? trip.endDate : todayISO();
    $('tf-end').min = $('tf-start').value;
    $('tf-title').value = trip ? trip.title : '';
    $('tf-liked').checked = trip ? trip.liked : false;
    $('tf-memo').value = trip ? trip.memo : '';
    $('tf-search').value = '';
    $('tf-error').hidden = true;
    $('tf-regions').replaceChildren();
    showSearchNote('tf', '');
    renderFormSearch();
    if (trip) trip.regions.forEach((stop) => addTripRow(stop.region, stop));
    else if (preset) addTripRow(preset, city ? pickedStop(preset, city) : null);
    renderTripRows();
    tripForm.photos.open(trip);
    setFormBusy('tf', tripForm, false);
    $('dlg-trip').showModal();
  }

  /** 시작일을 종료일보다 뒤로 바꾸면 종료일이 따라간다. */
  function onStartDateChange() {
    const start = $('tf-start').value;
    $('tf-end').min = start;
    if (start && (!$('tf-end').value || $('tf-end').value < start)) $('tf-end').value = start;
  }

  /** 지역 검색 칸 아래의 안내. prefix 는 폼의 id 머리글자(tf, pf). */
  function showSearchNote(prefix, text) {
    $(prefix + '-search-note').textContent = text;
    $(prefix + '-search-note').hidden = !text;
  }

  const FORM_SEARCH_NONE = '찾는 지역이 없습니다. 해외라면 나라를 고른 뒤 도시 이름을 직접 적을 수 있습니다.';

  function renderFormSearch() { fillSearchResults($('tf-results'), $('tf-search').value, addTripRegion, FORM_SEARCH_NONE); }

  /** 검색에서 고른 것을 폼에 채울 값으로. 도시를 골랐으면 이름과 번호가 들어 있다. */
  function pickedStop(region, city) { return { region: region, city: city ? city.name : '', cityId: city ? city.id : '', rating: null }; }

  /** 검색 결과에서 고른 지역을 담는다(도시를 골랐으면 나라에 도시 이름을 채워서). 담을 수 없으면 이유를 알려 준다. */
  function addTripRegion(region, city) {
    const picked = pickedStop(region, city);
    const again = tripForm.rows.some((row) => (city ? sameStop(rowStop(row), picked) : row.region === region));
    if (isHomeCountry(region)) { showSearchNote('tf', '대한민국은 해외 지역으로 담을 수 없습니다. 다녀온 시·군 이름으로 찾아 주세요.'); return; }
    if (again && (city || region.scope === 'kr')) { showSearchNote('tf', '이미 담은 지역입니다.'); return; }
    if (tripForm.rows.length + tripForm.keep.length >= MAX_TRIP_REGIONS) { showSearchNote('tf', '지역은 ' + MAX_TRIP_REGIONS + '곳까지 담을 수 있습니다.'); return; }
    addTripRow(region, picked);
    renderTripRows();
    showSearchNote('tf', again ? '같은 나라를 한 번 더 담았습니다. 도시 이름을 서로 다르게 적어 주세요.' : '');
    $('tf-search').value = '';
    renderFormSearch();
    $('tf-search').focus();
  }

  /** 담은 지역 한 줄: 이름 · 빼기 · (해외면) 도시 이름 · 별점. stop 은 처음 값(수정할 때의 원래 값, 검색에서 고른 것). */
  function addTripRow(region, stop) {
    const row = { region: region, stop: stop, raw: stop ? stop.raw : null, city: null, stars: starInput(region.name + ' 별점') };
    const li = h('li', 'trip-row');
    const head = h('div', 'trip-row__head');
    const remove = h('button', 'btn btn--small', '빼기');
    remove.type = 'button';
    remove.setAttribute('aria-label', region.name + ' 빼기');
    remove.addEventListener('click', () => {
      tripForm.rows = tripForm.rows.filter((other) => other !== row);
      li.remove();
      renderTripRows();
    });
    head.append(h('span', 'trip-row__name', region.name), remove);
    li.append(head);
    if (region.scope === 'world') {
      row.city = h('input', 'input');
      row.city.type = 'text';
      row.city.maxLength = 40;
      row.city.autocomplete = 'off';
      row.city.placeholder = '도시 이름 (선택) 예: 오사카';
      row.city.setAttribute('aria-label', region.name + ' 도시 이름');
      row.city.value = stop ? stop.city : '';
      li.append(row.city, cityHelper(row.city, () => rowStop(row), renderTripRows).node);
    }
    row.stars.set(stop ? stop.rating : 0);
    li.append(row.stars.node);
    tripForm.rows.push(row);
    $('tf-regions').append(li);
  }

  function rowStop(row) {
    const city = row.city ? row.city.value.trim() : '';
    return { region: row.region, city: city, cityId: cityIdToSave(row.region, city, [row.stop]), rating: row.stars.get() };
  }

  /** 담은 지역이 바뀔 때: 개수와, 제목을 비웠을 때 쓰일 자동 제목(placeholder)을 맞춘다. */
  function renderTripRows() {
    $('tf-region-count').textContent = tripForm.rows.length ? String(tripForm.rows.length) : '';
    $('tf-title').placeholder = autoTitle(tripForm.rows.map(rowStop)) || '비워 두면 지역 이름으로 정해집니다';
  }

  /** 폼 입력을 레코드로 만든다. 입력이 모자라면 안내 문구를 담아 던진다. */
  function readTripForm() {
    const start = $('tf-start').value, end = $('tf-end').value;
    if (!isDate(start)) throw new Error('시작일을 입력해 주세요.');
    if (!isDate(end)) throw new Error('종료일을 입력해 주세요.');
    if (end < start) throw new Error('종료일이 시작일보다 앞섭니다. 날짜를 확인해 주세요.');
    if (!tripForm.rows.length) throw new Error('다녀온 지역을 한 곳 이상 담아 주세요.');
    const stops = tripForm.rows.map(rowStop);
    stops.forEach((stop, i) => {
      const twin = stops.slice(0, i).find((other) => sameStop(other, stop));
      if (!twin) return;
      throw new Error(norm(twin.city) === norm(stop.city)
        ? stop.region.name + '을(를) 여러 번 담았습니다. 도시 이름을 서로 다르게 적어 주세요.'
        : '"' + twin.city + '"과(와) "' + stop.city + '"은(는) 같은 도시입니다. 한 곳만 남겨 주세요.');
    });
    const old = tripForm.base;
    const now = nowISO();
    // 원본 위에 덮어써서, 앱이 모르는 필드를 그대로 보존한다.
    return withPhotos(tripForm.photos, old, Object.assign({}, old, {
      id: tripForm.id, type: 'trip',
      title: $('tf-title').value.trim(), // 비우면 빈 문자열로 두고, 보여 줄 때 자동 제목을 만든다
      startDate: start, endDate: end,
      memo: $('tf-memo').value.trim(),
      liked: $('tf-liked').checked,
      regions: stops.map((stop, i) => Object.assign({}, tripForm.rows[i].raw, {
        scope: stop.region.scope, key: stop.region.key, city: stop.city, cityId: stop.cityId, rating: stop.rating,
      })).concat(tripForm.keep),
      createdAt: (old && old.createdAt) || now,
      updatedAt: now,
    }));
  }

  /**
   * 서버 저장이 성공한 뒤에만 폼을 닫는다. 실패하면 입력과 고른 사진을 그대로 두고 폼 안에 이유를 보여 준다.
   * 사진이 있으면 순서는: 새 사진을 모두 올린다 → 기록을 저장한다 → 저장이 끝난 뒤에만 빠진 사진을 지운다.
   * 올리다 실패해 다시 누르면 이미 올린 사진은 건너뛴다. 사진을 지우지 못해도 기록 저장은 성공이다.
   */
  async function submitForm(event, prefix, dialogId, formState, read) {
    event.preventDefault();
    if (formState.busy) return;
    $(prefix + '-error').hidden = true;
    const field = formState.photos;
    let record;
    try {
      if (field.busy) throw new Error('사진을 준비하고 있습니다. 잠시 뒤 다시 눌러 주세요.');
      record = read();
    } catch (err) { showFormError(prefix, err); return; }
    const closeWith = (text) => () => {
      // 저장(또는 다른 기기 내용 두기)이 끝난 지금의 기록을 기준으로, 이 폼이 알던 사진 가운데 쓰이지 않게 된 것을 지운다.
      sweepPhotos(field.touched().concat(theirPhotoIds(record.id)));
      field.reset(); // 닫힐 때 같은 사진을 한 번 더 지우려 하지 않게
      $(dialogId).close();
      if (record.id === state.tripId || record.id === state.placeId) { matchMode(); focusMap(); } // 보고 있는 기록의 지역이 바뀌었을 수 있다
      toast(text);
    };
    setFormBusy(prefix, formState, true);
    try {
      await field.upload((at, total) => { $(prefix + '-progress').textContent = '사진을 올리고 있습니다… ' + total + '장 중 ' + at + '장'; });
      $(prefix + '-progress').textContent = '';
      await perform({ id: record.id, record: record, base: formState.base, version: formState.version }, {
        done: closeWith('저장했습니다.'), kept: closeWith(KEPT_TEXT),
        failed: (err, op) => { if (dropLostPhotos(err, op)) field.lost(err.payload.missing); },
      });
      // 새 여행을 저장했으면 그 여행을 열어, 다녀온 장소를 이어서 추가할 수 있게 한다.
      const added = formState.base ? null : state.agg.tripById.get(record.id);
      if (added) openTrip(added);
    } catch (err) {
      if (err.payload && err.payload.code === 'photo_missing' && Array.isArray(err.payload.missing)) {
        err.message = field.lost(err.payload.missing)
          ? '다른 기기에서 지운 사진은 되살릴 수 없어 뺐습니다. 내용을 확인하고 저장을 한 번 더 눌러 주세요.'
          : '올린 사진을 서버에서 찾지 못해 다시 올립니다. 저장을 한 번 더 눌러 주세요.';
      }
      showFormError(prefix, err);
    } finally {
      setFormBusy(prefix, formState, false);
    }
  }

  /* ========== 장소 폼 ========== */

  /**
   * base·version 은 여행 폼과 같다. trips 는 폼을 열 때의 여행 목록(고르는 칸의 선택지)이고 trip 은 고른 여행이다.
   * 여행을 골랐으면 지역은 stops(그 여행의 지역들) 중에서 고르고, 아니면 이름으로 검색해 고른다. 도시는 입력 칸(pf-city)에 있다.
   * saved 는 수정할 때 원래 저장돼 있던 여행과 지역 — 그 지역이 여행에서 빠졌더라도 선택지에 남긴다.
   * stop 은 마지막으로 고른 지역(도시 번호를 잃지 않게 들고 있는다). 저장할 값은 언제나 placeStop() 이다.
   */
  const placeForm = {
    id: '', base: null, version: null, trips: [], trip: null, tripTouched: false, stops: [], saved: null, stop: null, region: null,
    stars: null, cityHelp: null, busy: false, photos: null,
  };

  /**
   * 새 장소(place 없음)나 수정 폼을 연다. preset 은 연 자리: { trip }(여행 상세) | { region, city }(지역 상세. city 는 고른 도시) | 없음(장소 탭).
   * 지역 상세에서 열면 그 지역이 담긴 여행을 앞쪽에 두고, 딱 하나면 미리 고른다. 도시를 골랐으면 다른 도시만 다녀온 여행은 치지 않는다.
   */
  function openPlaceForm(place, preset) {
    if (!ensureWritable()) return;
    const from = preset || {};
    const picked = from.city ? pickedStop(from.region, from.city) : null;
    const fits = (stop) => stop.region === from.region && (!picked || !stop.city || sameStop(stop, picked));
    const near = from.region ? state.agg.trips.filter((trip) => trip.regions.some(fits)) : [];
    Object.assign(placeForm, {
      id: place ? place.id : newId('p'),
      base: place ? place.raw : null,
      version: place ? state.serverVersion : null,
      trips: near.concat(state.agg.trips.filter((trip) => !near.includes(trip))),
      tripTouched: false,
      saved: place ? { tripId: place.tripId, region: place.region, city: place.city, cityId: place.cityId } : null,
      stop: picked,
      region: place ? place.region : from.region || null,
    });
    $('pf-heading').textContent = place ? '장소 수정' : '장소 추가';
    $('pf-name').value = place ? place.name : '';
    $('pf-kind').value = place ? place.kind : 'restaurant';
    $('pf-trip').replaceChildren(option('', '연결 안 함'),
      ...placeForm.trips.map((trip) => option(trip.id, tripTitle(trip) + ' · ' + fmtPeriod(trip.startDate, trip.endDate, false))));
    $('pf-city').value = place ? place.city : picked ? picked.city : '';
    $('pf-liked').checked = place ? place.liked : false;
    $('pf-memo').value = place ? place.memo : '';
    $('pf-search').value = '';
    $('pf-error').hidden = true;
    placeForm.stars.set(place ? place.rating : 0);
    showSearchNote('pf', '');
    renderPlaceSearch();
    setPlaceTrip(place ? tripOf(place) : from.trip || (near.length === 1 ? near[0] : null));
    placeForm.photos.open(place);
    setFormBusy('pf', placeForm, false);
    $('dlg-place').showModal();
  }

  function sameStop(a, b) { return a.region === b.region && cityKey(a) === cityKey(b); }

  /** 장소 폼에 지금 입력된 지역과 도시. 지역을 고르기 전이면 null. */
  function placeStop() {
    const region = placeForm.region;
    if (!region) return null;
    const city = region.scope === 'world' ? $('pf-city').value.trim() : '';
    return { region: region, city: city, cityId: cityIdToSave(region, city, [placeForm.stop, placeForm.saved]) };
  }

  /**
   * 여행을 고르거나 연결을 끊는다. 지금 지역은 되도록 그대로 두고, 새 여행에 없는 지역일 때만 다시 고르게 한다
   * (한 곳뿐인 여행이면 그곳을 고른다). 여행 목록에 없지만 남겨 두는 지역은 선택지 끝에 둔다. 수정할 때는 "(지금 지역)"이라고 적는다.
   */
  function setPlaceTrip(trip) {
    const saved = placeForm.saved && trip && placeForm.saved.tripId === trip.id ? placeForm.saved : null;
    let now = placeStop();
    placeForm.trip = trip;
    $('pf-trip').value = trip ? trip.id : '';
    $('pf-stop-field').hidden = !trip;
    $('pf-search-field').hidden = !!trip;
    if (trip) {
      // 같은 나라라도 도시가 서로 다르게 적혀 있으면 다른 곳이다(일본 오사카 ↔ 일본 교토)
      const inTrip = now ? trip.regions.filter((stop) => stop.region === now.region && (!now.city || !stop.city || sameStop(stop, now))) : [];
      if (now && !inTrip.length && !(saved && sameStop(now, saved))) now = null;
      else if (now && !now.city && !placeForm.base && inTrip.length === 1) now = inTrip[0]; // 새 장소면 여행에 적힌 도시까지 채운다
      if (!now && trip.regions.length === 1) now = trip.regions[0];
      const extra = [];
      [now, saved].forEach((stop) => { if (stop && !trip.regions.concat(extra).some((other) => sameStop(other, stop))) extra.push(stop); });
      placeForm.stops = trip.regions.concat(extra);
      $('pf-stop').replaceChildren(option('', '지역을 골라 주세요'), ...placeForm.stops.map((stop, i) =>
        option(String(i), stopName(stop) + (placeForm.base && extra.includes(stop) ? ' (지금 지역)' : ''))));
      $('pf-stop').value = now ? String(placeForm.stops.findIndex((stop) => sameStop(stop, now))) : '';
    }
    setPlaceStop(now);
  }

  /** 장소의 지역과 도시를 정한다(null 이면 아직 고르지 않음). 해외면 도시 칸이 나타난다. */
  function setPlaceStop(stop) {
    placeForm.stop = stop;
    placeForm.region = stop ? stop.region : null;
    $('pf-city').value = stop ? stop.city : '';
    $('pf-region').textContent = stop ? '고른 지역: ' + stop.region.name : '';
    $('pf-region').hidden = !stop;
    $('pf-city-field').hidden = !stop || stop.region.scope !== 'world';
    placeForm.cityHelp.render(false);
    renderCityChips();
  }

  function renderPlaceSearch() { fillSearchResults($('pf-results'), $('pf-search').value, pickPlaceRegion, FORM_SEARCH_NONE); }

  /** 검색 결과에서 장소의 지역을 고른다. 도시를 골랐으면 도시까지 채우고, 다른 지역으로 바꾸면 도시는 비운다. */
  function pickPlaceRegion(region, city) {
    if (isHomeCountry(region)) { showSearchNote('pf', '대한민국은 고를 수 없습니다. 장소가 있는 시·군 이름으로 찾아 주세요.'); return; }
    if (city || region !== placeForm.region) setPlaceStop(pickedStop(region, city));
    showSearchNote('pf', '');
    $('pf-search').value = '';
    renderPlaceSearch();
  }

  /** 그 나라에서 이미 쓴 도시명을 추천 칩으로 보여 준다. 누르면 입력칸에 채워진다. 여행에서 도시까지 정해졌으면 필요 없다. */
  function renderCityChips() {
    const entry = placeForm.region && !(placeForm.trip && $('pf-city').value) ? summaryOf(placeForm.region) : null;
    const names = entry ? entry.cities.map((c) => c.name) : [];
    $('pf-city-chips').hidden = !names.length;
    $('pf-city-chips').replaceChildren(...names.map((name) => {
      const chip = h('button', 'chip', name);
      chip.type = 'button';
      chip.addEventListener('click', () => { $('pf-city').value = name; placeForm.cityHelp.render(false); });
      return chip;
    }));
  }

  /** 저장할 tripId. 여행 칸을 건드리지 않았으면, 가리키던 여행이 지금 없더라도 원래 값을 지킨다. */
  function placeTripId() {
    const old = placeForm.base;
    if (placeForm.trip) return placeForm.trip.id;
    return !placeForm.tripTouched && old && typeof old.tripId === 'string' ? old.tripId : '';
  }

  function readPlaceForm() {
    const old = placeForm.base;
    const now = nowISO();
    const name = $('pf-name').value.trim();
    const stop = placeStop();
    if (!name) throw new Error('장소 이름을 입력해 주세요.');
    if (!stop) throw new Error(placeForm.trip ? '지역을 골라 주세요.' : '지역을 이름으로 찾아 골라 주세요.');
    return withPhotos(placeForm.photos, old, Object.assign({}, old, {
      id: placeForm.id, type: 'place', tripId: placeTripId(),
      scope: stop.region.scope, regionKey: stop.region.key, city: stop.city, cityId: stop.cityId,
      name: name, kind: $('pf-kind').value, rating: placeForm.stars.get(),
      liked: $('pf-liked').checked,
      memo: $('pf-memo').value.trim(),
      createdAt: (old && old.createdAt) || now,
      updatedAt: now,
    }));
  }

  /* ========== 삭제 확인 ========== */

  const confirmState = { record: null, version: null, busy: false };

  function openDeleteConfirm(record) {
    if (!ensureWritable()) return;
    Object.assign(confirmState, { record: record, version: state.serverVersion });
    const linked = record.type === 'trip' ? placesOf(record) : [];
    const photos = record.photos.length ? ' 이 ' + (record.type === 'trip' ? '여행' : '장소') + '의 사진 ' + record.photos.length + '장도 함께 지워집니다.' : '';
    $('cf-text').textContent = record.type === 'trip'
      ? '여행 "' + tripTitle(record) + '"을(를) 삭제합니다. 되돌릴 수 없습니다.' + photos
        + (linked.length ? ' 연결된 장소 ' + linked.length + '곳은 지워지지 않고 장소 화면에 남습니다.' : '')
        + (linked.some((place) => place.photos.length) ? ' 장소의 사진도 그대로 남습니다.' : '')
      : '장소 "' + record.name + '"을(를) 삭제합니다. 되돌릴 수 없습니다.' + photos;
    $('cf-error').hidden = true;
    setConfirmBusy(false);
    $('dlg-confirm').showModal();
  }

  function setConfirmBusy(busy) {
    confirmState.busy = busy;
    $('cf-ok').disabled = $('cf-cancel').disabled = busy;
    $('cf-ok').textContent = busy ? '삭제 중…' : '삭제';
  }

  async function confirmDelete() {
    if (confirmState.busy) return;
    const record = confirmState.record;
    // 기록 삭제가 성공한 뒤에만 그 기록의 사진을 지운다(다른 기기가 그 사이 넣은 사진 포함). 기록을 남겼으면 남은 기록이 쓰는 사진은 건드리지 않는다.
    const sweep = () => sweepPhotos(photoIdsIn(record.raw).concat(theirPhotoIds(record.id)));
    setConfirmBusy(true);
    try {
      await perform({ id: record.id, remove: true, base: record.raw, version: confirmState.version }, {
        done: () => { sweep(); $('dlg-confirm').close(); toast('삭제했습니다.'); }, // 보고 있던 상세는 renderAll 이 이미 닫았다
        kept: () => { sweep(); $('dlg-confirm').close(); toast(KEPT_TEXT); },
      });
    } catch (err) {
      $('cf-error').textContent = err.message;
      $('cf-error').hidden = false;
    } finally {
      setConfirmBusy(false);
    }
  }

  /* ========== 가족 암호 화면 ========== */

  const gate = { busy: false };

  /** 암호 칸의 글자를 보이거나 가린다. 한글 암호는 보이는 상태에서만 한글로 입력된다(가린 칸은 영문 자판만 받는다). */
  function showPass(on) {
    $('gate-pass').type = on ? 'text' : 'password';
    $('gate-toggle').textContent = on ? '숨기기' : '보기';
    $('gate-toggle').setAttribute('aria-label', on ? '암호 숨기기' : '암호 보기');
  }

  /** 암호 화면을 띄운다. 화면 전체를 덮고, 암호가 확인될 때까지 닫히지 않는다. note 는 왜 다시 묻는지 알리는 글. */
  function openGate(note) {
    const dialog = $('dlg-gate');
    if (note || !dialog.open) $('gate-note').textContent = note || GATE_NOTE;
    if (dialog.open) return;
    $('gate-pass').value = '';
    $('gate-error').hidden = true;
    showPass(false);
    dialog.showModal();
    $('gate-pass').focus();
  }

  function closeGate() {
    $('gate-pass').value = '';
    showPass(false);
    ['tf', 'pf'].forEach((prefix) => { $(prefix + '-error-token').hidden = true; });
    if ($('dlg-gate').open) $('dlg-gate').close();
  }

  function showGateError(text) {
    $('gate-error').textContent = text;
    $('gate-error').hidden = false;
  }

  /**
   * 이 기기에서 암호와 기록을 치우고 암호 화면으로 간다: 저장된 암호, 받아 둔 사본, 화면의 기록(목록·통계·지도 색),
   * 보관한 사진과 화면에 떠 있는 사진.
   * 열려 있는 폼은 닫지 않는다(적던 내용과 새로 고른 사진을 지킨다). 암호 화면이 그 위를 덮고, 암호를 다시 넣으면 폼으로 돌아온다.
   */
  function lock(note) {
    lsRemove(LS.token);
    lsRemove(LS.cache);
    state.token = '';
    state.tokenBase = '';
    state.tokenKept = false;
    state.serverVersion = null;
    state.lastSync = 0;
    state.offline = false;
    state.photosOn = false;
    hideBanner();
    applyRaw([]);
    state.loaded = false;
    forgetPhotos();
    if (map) clearScreens();
    openGate(note);
  }

  // 기록의 글자가 남아 있을 수 있는 자리: 상세 화면들, 그리고 닫혀 있는 대화상자(마지막으로 열었을 때의 내용)
  const DETAIL_IDS = ['sido-title', 'sido-summary', 'sido-list', 'region-name', 'region-summary',
    'region-picked-name', 'region-picked-meta', 'region-picked-clear', 'region-trips-title', 'region-places-title', 'btn-add-region-trip', 'btn-add-place', 'region-cities', 'region-trips', 'place-list',
    'trip-title', 'trip-period', 'trip-regions', 'trip-places', 'trip-memo', 'place-name', 'place-summary', 'place-region', 'place-trip', 'place-memo', 'hover-pill',
    'trip-photos', 'trip-place-photos', 'place-photos'];
  const DIALOG_IDS = {
    'dlg-trip': ['tf-title', 'tf-memo', 'tf-regions', 'tf-start', 'tf-end', 'tf-photos', 'tf-photo-note'],
    'dlg-place': ['pf-name', 'pf-memo', 'pf-city', 'pf-region', 'pf-trip', 'pf-stop', 'pf-photos', 'pf-photo-note'],
    'dlg-confirm': ['cf-text'],
    'dlg-conflict': ['cx-text', 'cx-theirs', 'cx-diff'],
  };

  /** 암호를 치울 때: 보고 있던 상세를 닫고, 가려져 있는 화면과 닫힌 대화상자에 남은 기록의 글자까지 비운다. */
  function clearScreens() {
    const wipe = (id) => { $(id).replaceChildren(); $(id).value = ''; };
    state.trail = [];
    state.hover = null;
    hideHoverPill();
    showScreen(listScreen(state.tab), false);
    [renderHome, renderTrips, renderPlaces].forEach((render) => render());
    DETAIL_IDS.forEach(wipe);
    Object.keys(DIALOG_IDS).forEach((dialogId) => { if (!$(dialogId).open) DIALOG_IDS[dialogId].forEach(wipe); });
  }

  /** 암호 화면의 "열기": 적은 암호로 기록을 받아 본다. 서버가 맞다고 한 암호만 저장한다. */
  async function submitGate(event) {
    event.preventDefault();
    if (gate.busy) return;
    const auth = { token: normalizePass($('gate-pass').value), base: apiBase() };
    if (!auth.token) { showGateError('암호를 입력해 주세요.'); return; }
    try { encodeURIComponent(auth.token); } catch (err) { showGateError('암호에 쓸 수 없는 글자가 있습니다.'); return; }
    $('gate-error').hidden = true;
    gate.busy = true;
    $('gate-submit').disabled = true;
    $('gate-submit').textContent = '확인 중…';
    try {
      const doc = await apiRequest('GET', '/api/places', undefined, undefined, auth);
      if (!Array.isArray(doc.places)) throw apiError('서버 응답을 이해하지 못했습니다.', 200);
      unlock(auth, doc);
    } catch (err) {
      showGateError(err.status === 401 ? '암호가 맞지 않습니다.' : err.message);
    } finally {
      gate.busy = false;
      $('gate-submit').disabled = false;
      $('gate-submit').textContent = '열기';
    }
  }

  /** 확인된 암호를 저장하고, 함께 받은 기록으로 화면을 채운다. */
  function unlock(auth, doc) {
    state.tokenKept = savePass(auth.token, auth.base);
    state.token = auth.token;
    state.tokenBase = auth.base;
    closeGate();
    if (!state.tokenKept) toast('이 브라우저에는 암호를 저장할 수 없어, 다음에 열 때 다시 입력해야 합니다.');
    if (!map) return; // 지도가 준비되기 전이다. 준비되면 init 이 기록을 받는다
    state.offline = false;
    hideBanner();
    state.photosOn = doc.photosEnabled === true;
    adoptDocument(doc);
    [tripForm, placeForm].forEach((form) => form.photos.render()); // 열려 있던 폼의 저장된 사진을 다시 받아 보여 준다
  }

  /** 다른 탭에서 암호를 지우거나 바꿨으면(또는 서버 주소가 바뀌었으면) 이 탭도 따라간다. */
  function followSavedPass() {
    if (state.token && !state.tokenKept) return; // 저장하지 못해 이 탭만 기억하는 암호
    const saved = readSavedPass();
    if (saved === state.token) return;
    if (!saved) { lock('다른 탭에서 암호를 지웠습니다. 다시 보려면 가족 암호를 입력해 주세요.'); return; }
    state.token = saved;
    state.tokenBase = apiBase();
    state.tokenKept = true;
    closeGate();
    if (map) sync({});
  }

  /* ========== 설정 (가족 암호 · 새로고침 · 백업) ========== */

  function openSettings() {
    $('st-pass-status').textContent = state.tokenKept
      ? '이 기기에 가족 암호가 저장되어 있습니다.'
      : '이 브라우저에는 암호를 저장할 수 없어, 창을 닫으면 다시 입력해야 합니다.';
    $('st-photo-field').hidden = !state.photosOn;
    $('st-photo-clean').hidden = true;
    if (state.photosOn && state.offline) $('st-photo-status').textContent = '서버에 연결되지 않아 지금은 확인할 수 없습니다.';
    else if (state.photosOn) { $('st-photo-status').textContent = '확인하고 있습니다…'; askPhotoServer('GET', '/api/photos', null); }
    if (!$('dlg-settings').open) $('dlg-settings').showModal();
  }

  const photoAdmin = { busy: false };

  /** 설정의 사진 저장 공간: 쓰는 용량과, 정리할 수 있는(올린 지 오래됐고 어느 기록에도 쓰이지 않는) 사진을 알려 준다. */
  function showPhotoUsage(info, head) {
    const unused = info.unused || { photos: 0, bytes: 0, olderThanDays: 7 };
    $('st-photo-status').textContent = (head ? head + ' ' : '')
      + '사진 ' + info.photos + '장, ' + fmtBytes(info.bytes) + '를 쓰고 있습니다(한도 ' + fmtBytes(info.limitBytes) + '). '
      + (unused.photos
        ? '올린 지 ' + unused.olderThanDays + '일이 넘었고 어느 기록에도 쓰이지 않는 사진이 ' + unused.photos + '장(' + fmtBytes(unused.bytes) + ') 있습니다.'
        : '정리할 사진이 없습니다.');
    $('st-photo-clean').hidden = !unused.photos;
  }

  /** 용량을 묻거나(GET) 쓰이지 않는 사진을 정리한다(POST). head 는 결과 앞에 붙일 말을 만든다. */
  async function askPhotoServer(method, path, head) {
    if (photoAdmin.busy) return;
    photoAdmin.busy = true;
    $('st-photo-clean').disabled = true;
    try {
      const info = await apiRequest(method, path);
      showPhotoUsage(info, head ? head(info) : '');
    } catch (err) {
      $('st-photo-status').textContent = err.message;
    } finally {
      photoAdmin.busy = false;
      $('st-photo-clean').disabled = false;
    }
  }

  /** "쓰이지 않는 사진 정리": 사용자가 눌렀을 때만 지운다. 어느 사진을 지울지는 서버가 고르고, 쓰이는 사진은 서버가 지우지 않는다. */
  function tidyPhotos() {
    if (state.offline) return Promise.resolve();
    // 한 번에 다 지우지 못할 수 있다(서버는 한 번에 50장까지 지우고, 사진 저장소의 하루 지우기 한도도 있다).
    // 남은 것은 다시 눌렀을 때 지운다 — 저절로 되풀이하지 않는다. 못 지운 것이 있으면 서버가 준 이유를 그대로 알린다.
    return askPhotoServer('POST', '/api/photos/cleanup', (info) => (info.deleted && info.deleted.photos
      ? '쓰이지 않는 사진 ' + info.deleted.photos + '장(' + fmtBytes(info.deleted.bytes) + ')을 지웠습니다.'
      : '지운 사진이 없습니다.')
      + (info.failed && info.failed.photos
        ? ' ' + info.failed.photos + '장은 지우지 못했습니다: ' + (info.failed.error || PHOTO_ERRORS[info.failed.code] || PHOTO_ERRORS.photo_store_unavailable)
        : ''));
  }

  /** "이 기기에서 암호 지우기": 암호와 받아 둔 사본을 지우고 암호 화면으로 간다. 서버의 암호와 기록은 그대로다. */
  function forgetPass() {
    $('dlg-settings').close();
    lock('이 기기에서 암호와 기록 사본을 지웠습니다. 다시 보려면 가족 암호를 입력해 주세요.');
  }

  /** 설정을 닫고 서버에서 전체를 다시 받는다(결과 안내가 설정 창에 가리지 않게). */
  function refreshNow() {
    $('dlg-settings').close();
    sync({ announce: true });
  }

  /** 백업용: 서버에서 받은 레코드 원본 전체를 파일로 내려받는다. 사진 파일은 들어가지 않는다(기록에 적힌 사진 번호만). */
  function exportJson() {
    const doc = { exportedAt: nowISO(), places: state.raw };
    const url = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }));
    const link = h('a');
    link.href = url;
    link.download = 'travel-log-' + todayISO() + '.json';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ========== 초기화 ========== */

  function bindEvents() {
    const onClick = (id, handler) => $(id).addEventListener('click', handler);
    const rePass = () => { if (!state.token) openGate(); }; // 폼은 그대로 두고 암호만 다시 묻는다
    const keepWhileBusy = (dialogId, formState) => $(dialogId).addEventListener('cancel', (event) => { if (formState.busy) event.preventDefault(); });

    document.querySelectorAll('[data-tab]').forEach((btn) => btn.addEventListener('click', () => setTab(btn.dataset.tab)));
    document.querySelectorAll('[data-mode]').forEach((btn) => btn.addEventListener('click', () => setMode(btn.dataset.mode)));
    document.querySelectorAll('[data-filter]').forEach((btn) => btn.addEventListener('click', () => {
      state.tripFilter = btn.dataset.filter;
      renderTrips();
    }));
    onClick('btn-new-trip', () => openTripForm(null, null));
    onClick('btn-settings', openSettings);
    onClick('banner-action', () => { if (bannerAction) bannerAction(); });

    $('search-input').addEventListener('input', renderSearchResults);
    $('search-input').addEventListener('keydown', (event) => onSearchEnter(event, $('search-input'), pickSearchResult));
    $('sort-select').addEventListener('change', () => { state.sort = $('sort-select').value; renderRegionList(); });

    ['sido-back', 'region-back', 'trip-back', 'place-back'].forEach((id) => onClick(id, goBack));
    onClick('region-picked-clear', () => selectRegion(state.selected, true));
    onClick('btn-add-region-trip', () => openTripForm(null, state.selected, state.city));
    onClick('btn-add-place', () => openPlaceForm(null, { region: state.selected, city: state.city }));

    onClick('trip-like', toggleLiked);
    onClick('trip-edit', () => { const trip = currentTrip(); if (trip) openTripForm(trip, null); });
    onClick('trip-delete', () => { const trip = currentTrip(); if (trip) openDeleteConfirm(trip); });
    onClick('btn-add-trip-place', () => { const trip = currentTrip(); if (trip) openPlaceForm(null, { trip: trip }); });

    document.querySelectorAll('[data-pick]').forEach((btn) => btn.addEventListener('click', () => setPlaceFilter({ pick: btn.dataset.pick })));
    onClick('btn-new-place', () => openPlaceForm(null, null));
    onClick('places-clear', clearPlaceFilter);
    $('places-search').addEventListener('input', () => setPlaceFilter({ query: $('places-search').value }));
    $('places-kind').addEventListener('change', () => setPlaceFilter({ kind: $('places-kind').value }));
    $('places-region').addEventListener('change', () => setPlaceFilter({ region: $('places-region').value }));
    $('places-sort').addEventListener('change', () => { state.placeSort = $('places-sort').value; renderPlaces(); });

    onClick('place-like', toggleLiked);
    onClick('place-edit', () => { const place = currentPlace(); if (place) openPlaceForm(place, null); });
    onClick('place-delete', () => { const place = currentPlace(); if (place) openDeleteConfirm(place); });

    $('trip-form').addEventListener('submit', (event) => submitForm(event, 'tf', 'dlg-trip', tripForm, readTripForm));
    $('tf-start').addEventListener('change', onStartDateChange);
    $('tf-search').addEventListener('input', () => { showSearchNote('tf', ''); renderFormSearch(); });
    $('tf-search').addEventListener('keydown', (event) => onSearchEnter(event, $('tf-search'), addTripRegion));
    onClick('tf-cancel', () => $('dlg-trip').close());
    onClick('tf-error-token', rePass);
    keepWhileBusy('dlg-trip', tripForm);
    onFormClosed('dlg-trip', tripForm);

    $('place-form').addEventListener('submit', (event) => submitForm(event, 'pf', 'dlg-place', placeForm, readPlaceForm));
    $('pf-trip').addEventListener('change', () => {
      placeForm.tripTouched = true;
      setPlaceTrip(placeForm.trips.find((trip) => trip.id === $('pf-trip').value) || null);
    });
    $('pf-stop').addEventListener('change', () => setPlaceStop(placeForm.stops[$('pf-stop').value] || null));
    $('pf-search').addEventListener('input', () => { showSearchNote('pf', ''); renderPlaceSearch(); });
    $('pf-search').addEventListener('keydown', (event) => onSearchEnter(event, $('pf-search'), pickPlaceRegion));
    onClick('pf-cancel', () => $('dlg-place').close());
    onClick('pf-error-token', rePass);
    keepWhileBusy('dlg-place', placeForm);
    onFormClosed('dlg-place', placeForm);

    // 사진 크게 보기: 이전·다음 버튼, 화살표 키, 손가락으로 옆으로 밀기. Esc 와 닫기 버튼으로 닫는다.
    onClick('pv-prev', () => stepViewer(-1));
    onClick('pv-next', () => stepViewer(1));
    onClick('pv-close', closeViewer);
    $('dlg-photo').addEventListener('close', closeViewer);
    $('dlg-photo').addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft') stepViewer(-1);
      else if (event.key === 'ArrowRight') stepViewer(1);
    });
    $('pv-stage').addEventListener('touchstart', (event) => {
      const finger = event.touches && event.touches.length === 1 ? event.touches[0] : null;
      viewer.touch = finger ? { x: finger.clientX, y: finger.clientY } : null;
    }, { passive: true });
    $('pv-stage').addEventListener('touchend', (event) => {
      const from = viewer.touch, finger = event.changedTouches && event.changedTouches[0];
      viewer.touch = null;
      if (!from || !finger) return;
      const dx = finger.clientX - from.x, dy = finger.clientY - from.y;
      if (Math.abs(dx) >= SWIPE_PX && Math.abs(dx) > Math.abs(dy) * 1.5) stepViewer(dx < 0 ? 1 : -1);
    });

    onClick('cf-ok', confirmDelete);
    onClick('cf-cancel', () => $('dlg-confirm').close());
    keepWhileBusy('dlg-confirm', confirmState);

    onClick('cx-mine', resolveMine);
    onClick('cx-keep', resolveKeep);
    keepWhileBusy('dlg-conflict', conflict);

    $('gate-form').addEventListener('submit', submitGate);
    onClick('gate-toggle', () => showPass($('gate-pass').type === 'password'));
    // 암호 화면은 Esc 로 닫히지 않는다. 그래도 닫혔다면(브라우저가 강제로 닫음) 암호가 없는 동안에는 다시 띄운다.
    $('dlg-gate').addEventListener('cancel', (event) => event.preventDefault());
    $('dlg-gate').addEventListener('close', () => { if (!state.token) openGate(); });
    onClick('st-pass-clear', forgetPass);
    onClick('btn-refresh', refreshNow);
    onClick('st-export', exportJson);
    onClick('st-photo-clean', tidyPhotos);
    onClick('st-close', () => $('dlg-settings').close());

    // 기기를 돌리면(세로↔가로) 배치가 자리 잡은 뒤 지도 크기를 다시 잰다. 다시 맞추는 일은 지도의 resize 가 한다.
    window.matchMedia('(orientation: portrait)').addEventListener('change', () => {
      if (!map) return;
      setTimeout(() => { map.invalidateSize(); renderMarks(); }, 200);
    });

    // 다른 탭에서 암호를 지우거나 바꾸면 따라간다. 뒤에 있던 탭은 알림을 놓칠 수 있어 다시 보일 때도 확인한다.
    window.addEventListener('storage', (event) => {
      if (event.key === null || event.key === LS.token || event.key === LS.apiBase) followSavedPass();
    });

    // 다른 기기에서 바뀐 내용 받아오기: 탭이 다시 보일 때, 폼이 열려 있지 않으면 조용히 다시 받는다.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') followSavedPass();
      const stale = Date.now() - state.lastSync >= SYNC_STALE_MS;
      if (document.visibilityState === 'visible' && map && stale && !isDialogOpen()) sync({ silent: !state.offline, announce: false });
    });
  }

  /** 범례: 미방문 · 별점 없음 · 별점 세 단계(색 사이의 숫자가 경계 점수) */
  function buildLegend() {
    const swatch = (color, extraClass) => {
      const node = h('i', 'legend__swatch' + (extraClass ? ' ' + extraClass : ''));
      node.style.background = color;
      return node;
    };
    const item = (...parts) => { const node = h('span', 'legend__item'); node.append(...parts); return node; };
    $('legend').append(
      item(swatch(COLOR.land, 'legend__swatch--line'), '미방문'),
      item(swatch(FILL.none.color), '별점 없음'),
      item('별점', swatch(FILL.low.color), h('span', 'legend__num', '3.5'), swatch(FILL.mid.color), h('span', 'legend__num', '4.5'), swatch(FILL.high.color))
    );
    $('legend').setAttribute('aria-label', '지도 색 범례: 미방문, 별점 없음, 평균 별점 3.5 미만, 3.5 이상 4.5 미만, 4.5 이상');
  }

  function buildStaticParts() {
    KINDS.forEach(([value, label]) => { $('pf-kind').append(option(value, label)); $('places-kind').append(option(value, label)); });
    placeForm.stars = starInput('별점');
    $('pf-stars').append(placeForm.stars.node);
    placeForm.cityHelp = cityHelper($('pf-city'), placeStop, () => {});
    $('pf-city-help').append(placeForm.cityHelp.node);
    tripForm.photos = photoField('tf');
    placeForm.photos = photoField('pf');
    buildLegend();
  }

  async function fetchJson(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(url);
    return res.json();
  }

  async function init() {
    LEGACY_KEYS.forEach(lsRemove);
    // 다른 사이트가 이 앱을 틀(iframe)에 넣어 누르게 만들지 못하게 한다(GitHub Pages 는 응답 헤더로 막을 수 없다). 로컬 개발은 그대로 둔다.
    if (window.top !== window.self && !isLocalHost(window.location.hostname)) {
      document.body.replaceChildren(h('p', 'empty', '이 페이지는 다른 사이트 안에서는 열 수 없습니다.'));
      return;
    }
    state.token = readSavedPass();
    state.tokenBase = state.token ? apiBase() : '';
    state.tokenKept = !!state.token;
    // 암호가 없는 기기에는 아무것도 남기지 않는다(공개로 쓰던 때에 받아 둔 사본, 다른 서버 주소의 암호 포함).
    if (!state.token) { lsRemove(LS.token); lsRemove(LS.cache); }
    if (!state.token) dropPhotoCopies();
    state.agg = computeAgg([]);
    buildStaticParts();
    bindEvents();
    if (!state.token) openGate(); // 지도가 준비되기를 기다리지 않고 바로 묻는다
    const reload = () => window.location.reload();
    if (!window.L) { showBanner('지도 도구를 불러오지 못했습니다. 인터넷 연결을 확인해 주세요.', '다시 열기', reload); return; }
    const cityRows = fetchJson(DATA_URL.cities).catch(() => null); // 도시 목록은 없어도 되므로 기다리지 않고 실패도 넘긴다
    const majorRows = fetchJson(DATA_URL.majors).catch(() => null);
    let geo;
    try {
      const loaded = await Promise.all([fetchJson(DATA_URL.kr), fetchJson(DATA_URL.world)]);
      geo = { kr: loaded[0], world: loaded[1] };
    } catch (err) {
      showBanner('지도 경계 데이터를 불러오지 못했습니다. 잠시 뒤 다시 열어 주세요.', '다시 열기', reload);
      return;
    }
    buildRegions('kr', geo.kr);
    buildRegions('world', geo.world);
    buildSidos();
    sidoLabels = buildSidoLabels(geo.kr);
    initMap(geo);
    setMode('kr');
    await Promise.all([sync({}), cityRows.then(adoptCities).then(() => majorRows).then(adoptMajors)]);
  }

  init();
})();
