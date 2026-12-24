/* ==========================================================================
   도윤이 가족 여행 기록 — app.js
   지도에서 다녀온 지역(국내 시·군 / 해외 국가)을 눌러 방문 기록과 장소를 남긴다.
   빌드 도구 없음. Leaflet 1.9.4 를 타일 없이 경계 도형을 그리는 데만 쓴다.
   기록은 저장 서버(worker/)에 레코드 단위로 POST / DELETE 한다.
   ========================================================================== */
(function () {
  'use strict';

  /* ========== 상수 ========== */

  const API_BASE = 'https://travel-log-api.ddoddo.workers.dev';
  const LS = { token: 'travel-log:token', cache: 'travel-log:cache', apiBase: 'travel-log:api-base' };
  const LEGACY_KEYS = ['travel-log:data', 'travel-log:gh']; // 이전 버전이 남긴 키(지운다)
  const DATA_URL = { kr: 'data/kr-regions.json', world: 'data/world.json' };

  const KINDS = [['restaurant', '식당'], ['cafe', '카페'], ['stay', '숙소'], ['sight', '관광지'], ['shop', '상점'], ['etc', '기타']];
  const KIND_LABEL = Object.fromEntries(KINDS);
  const COUNTRY_ALIAS = { CN: '중국', TW: '대만', KP: '북한', AU: '호주' }; // 경계 데이터의 정식 국호 대신 쓰는 통칭
  const HOME_COUNTRY = 'KR'; // 세계 지도에서 누르면 국내 지도로 넘어가는 나라
  const NO_ISO = '-99';      // 경계 데이터에서 국가 코드가 없는 영토(기록 불가)
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  const LEVEL_COLORS = ['#c9e4d0', '#98d0b1', '#62b591', '#2f9277', '#0f6b5c']; // 평균 별점 5단계
  const COLOR = { land: '#f8f6f1', landHover: '#ebe6d9', line: '#b9b4a8', hoverLine: '#2b3238', selectedLine: '#0f3447' };
  const MAP_RULES = {
    kr: { maxZoom: 12, focusZoom: 10, sggLabelZoom: 9 },
    world: { maxZoom: 7, focusZoom: 5 },
  };
  const MAIN_PIECE_RATIO = 0.2;  // 가장 큰 조각 대비 이 비율 이상인 조각만 중심·범위 계산에 쓴다
  const FIT_PAD = { topLeft: [12, 12], bottomRight: [12, 58] }; // 아래쪽은 범례·출처 줄 자리
  const SEAM_PX = 2.5;           // 강조된 지역의 채움 테두리 굵기(채움 가장자리로 밑선이 비치지 않게)
  const LABEL_PX = 12;
  const HOVER_LABEL_PX = 14;
  const SEARCH_LIMIT = 12;
  const SYNC_STALE_MS = 30 * 1000;
  const FETCH_TIMEOUT_MS = 12 * 1000;
  const TOAST_MS = 2600;
  const CAN_HOVER = window.matchMedia('(hover: hover)').matches;

  /* ========== 유틸 ========== */

  function $(id) { return document.getElementById(id); }

  /** 요소 생성. 글자는 항상 textContent 로 넣는다(사용자 입력을 HTML 로 해석하지 않는다). */
  function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function sum(list, pick) { return list.reduce((acc, item) => acc + pick(item), 0); }
  function nowISO() { return new Date().toISOString(); }

  function todayISO() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function newId(type) {
    return (type === 'visit' ? 'v_' : 'p_') + Date.now() + '_' + Math.random().toString(36).slice(2, 6).padEnd(4, '0');
  }

  function fmtRating(value) { return Number(value).toFixed(1); }

  function fmtDate(iso) {
    if (!DATE_RE.test(iso)) return '날짜 없음';
    const [y, m, d] = iso.split('-').map(Number);
    return y + '년 ' + m + '월 ' + d + '일';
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

  function isDialogOpen() { return !!document.querySelector('dialog[open]'); }

  /* ========== 상태 ========== */

  const state = {
    mode: 'kr',          // 'kr' | 'world'
    selected: null,      // 선택된 지역(region 객체)
    hover: null,         // 마우스가 올라가 있는 지역
    raw: [],             // 서버가 준 레코드 원본(백업 내보내기용)
    records: [],         // 정리된 레코드(화면에 쓰는 것)
    agg: null,           // 집계 결과
    serverVersion: null, // 서버 리비전(쓰기마다 +1). 데이터 스키마 버전이 아니다
    lastSync: 0,
    loaded: false,       // 서버 또는 캐시에서 한 번이라도 불러왔는가
    offline: false,      // 서버에 못 닿아 저장된 사본을 보는 중(읽기 전용)
    syncing: false,
    token: '',
    sort: 'recent',
  };

  const regions = { kr: new Map(), world: new Map() }; // key → region
  let sidoLabels = [];                                 // 낮은 줌에서 쓰는 시도 이름표 후보
  let map = null;
  let labelLayer = null;
  let hoverMarker = null;
  let shownLabels = new Map();                         // key → { marker, box }
  const layers = { kr: null, world: null };

  function regionId(scope, key) { return scope + '|' + key; }

  /* ========== 레코드 정리 ========== */

  function cleanText(value, max) { return typeof value === 'string' ? value.trim().slice(0, max) : ''; }

  function cleanRating(value) {
    const n = Math.round(Number(value) * 2) / 2;
    return Number.isFinite(n) && n >= 0.5 && n <= 5 ? n : null;
  }

  /** 서버 레코드 하나를 화면용으로 정리한다. 쓸 수 없는 레코드는 null(화면에서만 제외, 서버에서 지우지 않는다). */
  function sanitizeRecord(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) return null;
    if (raw.type !== 'visit' && raw.type !== 'place') return null;
    if (raw.scope !== 'kr' && raw.scope !== 'world') return null;
    if (typeof raw.regionKey !== 'string' || !regions[raw.scope].has(raw.regionKey)) return null;
    if (raw.scope === 'world' && raw.regionKey === HOME_COUNTRY) return null; // 한국은 시·군 단위로만 기록한다
    const rating = cleanRating(raw.rating);
    if (rating === null) return null;

    const record = {
      id: raw.id, type: raw.type, scope: raw.scope, regionKey: raw.regionKey,
      city: raw.scope === 'world' ? cleanText(raw.city, 40) : '',
      rating: rating,
      memo: cleanText(raw.memo, 1000),
      createdAt: cleanText(raw.createdAt, 40),
      updatedAt: cleanText(raw.updatedAt, 40),
    };
    if (raw.type === 'visit') {
      record.visitedAt = DATE_RE.test(raw.visitedAt) ? raw.visitedAt : '';
    } else {
      record.name = cleanText(raw.name, 80);
      record.kind = KIND_LABEL[raw.kind] ? raw.kind : 'etc';
      if (!record.name) return null;
    }
    return record;
  }

  /* ========== API (저장 서버) ========== */

  function apiBase() { return (lsGet(LS.apiBase) || API_BASE).replace(/\/+$/, ''); }

  function apiError(message, status) {
    const err = new Error(message);
    err.status = status || 0; // 0 = 서버에 닿지 못함
    return err;
  }

  function describeHttpError(status, payload) {
    if (status === 401) return '토큰이 올바르지 않습니다. 설정에서 쓰기 토큰을 다시 입력해 주세요.';
    if (status === 403) return '이 주소에서는 저장 서버를 쓸 수 없습니다(허용되지 않은 주소).';
    if (status === 413) return '내용이 너무 깁니다. 메모를 줄여 주세요.';
    if (status >= 500) return '저장 서버에 문제가 생겼습니다. 잠시 뒤 다시 시도해 주세요.';
    return (payload && payload.error) || '요청을 처리하지 못했습니다(오류 ' + status + ').';
  }

  /** 읽기(GET)는 인증 없이, 쓰기(POST·DELETE)는 Bearer 토큰으로 보낸다. 실패는 한국어 메시지를 담아 던진다. */
  async function apiRequest(method, path, body) {
    const headers = {};
    if (method !== 'GET') headers.Authorization = 'Bearer ' + state.token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(apiBase() + path, {
        method: method, headers: headers, cache: 'no-store', signal: ctrl.signal,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw apiError('서버에 연결하지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.', 0);
    } finally {
      clearTimeout(timer);
    }
    let payload = null;
    try { payload = await res.json(); } catch (err) { /* 본문이 없거나 JSON 이 아님 */ }
    if (!res.ok) throw apiError(describeHttpError(res.status, payload), res.status);
    if (!payload || typeof payload !== 'object') throw apiError('서버 응답을 이해하지 못했습니다.', res.status);
    return payload;
  }

  function readCache() {
    try {
      const doc = JSON.parse(lsGet(LS.cache) || 'null');
      return doc && Array.isArray(doc.places) ? doc : null;
    } catch (err) { return null; }
  }

  function writeCache() {
    lsSet(LS.cache, JSON.stringify({ savedAt: nowISO(), version: state.serverVersion, places: state.raw }));
  }

  /** 서버에서 전체를 다시 받는다. silent 면 실패해도 화면을 건드리지 않는다. */
  async function sync(opts) {
    if (state.syncing) return;
    state.syncing = true;
    renderRefreshButton(!opts.silent);
    try {
      const doc = await apiRequest('GET', '/api/places');
      if (!Array.isArray(doc.places)) throw apiError('서버 응답을 이해하지 못했습니다.', 200);
      state.serverVersion = doc.version;
      state.lastSync = Date.now();
      state.offline = false;
      hideBanner();
      applyRaw(doc.places);
      writeCache();
      if (opts.announce) toast('최신 기록을 불러왔습니다.');
    } catch (err) {
      if (!opts.silent) enterOffline();
    } finally {
      state.syncing = false;
      renderRefreshButton(false);
    }
  }

  /** 서버에 못 닿았을 때: 저장된 사본으로 보여 주고 쓰기를 막는다. */
  function enterOffline() {
    const cache = state.loaded ? null : readCache();
    const hasCopy = state.loaded || !!cache;
    state.offline = true;
    if (!state.loaded) applyRaw(cache ? cache.places : []);
    showBanner(hasCopy
      ? '서버에 연결하지 못해 저장된 사본을 보여 줍니다(읽기 전용).'
      : '서버에 연결하지 못했습니다. 저장된 사본이 없어 빈 화면을 보여 줍니다(읽기 전용).',
    '다시 시도', () => sync({ announce: true }));
  }

  /** 쓰기가 성공한 뒤에만 화면 데이터를 바꾼다. 그 사이 다른 기기가 썼으면 조용히 전체를 다시 받는다. */
  function commitWrite(version, mutate) {
    const inOrder = typeof version === 'number' && version === state.serverVersion + 1;
    if (typeof version === 'number') state.serverVersion = version;
    state.lastSync = Date.now();
    applyRaw(mutate(state.raw));
    writeCache();
    if (!inOrder) sync({ silent: true });
  }

  async function saveRecord(record) {
    const res = await apiRequest('POST', '/api/places', record);
    const saved = res.place && res.place.id === record.id ? res.place : record;
    commitWrite(res.version, (raw) => (raw.some((r) => r.id === saved.id)
      ? raw.map((r) => (r.id === saved.id ? saved : r))
      : raw.concat([saved])));
  }

  async function deleteRecord(id) {
    const drop = (raw) => raw.filter((r) => r.id !== id);
    try {
      const res = await apiRequest('DELETE', '/api/places/' + encodeURIComponent(id));
      commitWrite(res.version, drop);
    } catch (err) {
      if (err.status !== 404) throw err;
      commitWrite(null, drop); // 다른 기기에서 이미 지운 기록
    }
  }

  /* ========== 집계 (레코드가 바뀔 때 한 번 계산해 지도와 패널이 같이 쓴다) ========== */

  /** 평균은 방문 기록 기준, 방문 기록이 없으면 장소 기준 */
  function summarize(visits, places) {
    const rated = visits.length ? visits : places;
    return {
      visitCount: visits.length,
      placeCount: places.length,
      avg: rated.length ? sum(rated, (r) => r.rating) / rated.length : 0,
      lastVisit: visits.reduce((latest, v) => (v.visitedAt > latest ? v.visitedAt : latest), ''),
    };
  }

  /** 한 나라 안의 도시별 묶음(도시를 적은 기록만). 많이 쓴 도시가 앞에 온다. */
  function groupCities(entry) {
    const byCity = new Map();
    const bucket = (city) => byCity.get(city) || byCity.set(city, { visits: [], places: [] }).get(city);
    entry.visits.forEach((r) => { if (r.city) bucket(r.city).visits.push(r); });
    entry.places.forEach((r) => { if (r.city) bucket(r.city).places.push(r); });
    return Array.from(byCity, ([name, b]) => Object.assign({ name: name }, summarize(b.visits, b.places)))
      .sort((a, b) => (b.visitCount + b.placeCount) - (a.visitCount + a.placeCount) || a.name.localeCompare(b.name, 'ko'));
  }

  function computeAgg(records) {
    const byRegion = new Map();
    records.forEach((r) => {
      const id = regionId(r.scope, r.regionKey);
      if (!byRegion.has(id)) byRegion.set(id, { region: regions[r.scope].get(r.regionKey), visits: [], places: [] });
      byRegion.get(id)[r.type === 'visit' ? 'visits' : 'places'].push(r);
    });
    byRegion.forEach((entry) => {
      entry.visits.sort((a, b) => b.visitedAt.localeCompare(a.visitedAt) || b.createdAt.localeCompare(a.createdAt));
      entry.places.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
      Object.assign(entry, summarize(entry.visits, entry.places), { cities: groupCities(entry) });
    });
    const entries = Array.from(byRegion.values());
    const kr = entries.filter((e) => e.region.scope === 'kr');
    const visits = records.filter((r) => r.type === 'visit');
    const krVisits = visits.filter((r) => r.scope === 'kr');
    const krPlaces = records.filter((r) => r.type === 'place' && r.scope === 'kr');
    return {
      byRegion: byRegion,
      kr: kr,
      world: entries.filter((e) => e.region.scope === 'world'),
      home: kr.length ? Object.assign({ regionCount: kr.length }, summarize(krVisits, krPlaces)) : null, // 세계 지도의 대한민국
      visitTotal: visits.length,
      placeTotal: records.length - visits.length,
    };
  }

  /** 지역의 집계. 기록이 없으면 null. 세계 지도의 대한민국은 국내 기록 전체를 본다. */
  function summaryOf(region) {
    if (region.scope === 'world' && region.key === HOME_COUNTRY) return state.agg.home;
    return state.agg.byRegion.get(regionId(region.scope, region.key)) || null;
  }

  function applyRaw(rawList) {
    state.raw = rawList;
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

  /** 도형의 가장 큰 조각(섬이 여럿이면 본토) */
  function mainPiece(geometry) {
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
    return polygons.map((p) => ringStats(p[0])).reduce((best, cur) => (cur.area > best.area ? cur : best));
  }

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
      if (!index.has(key)) index.set(key, { scope: scope, key: key, layers: [], pieces: [], name: '', label: '', search: '', guTerms: [] });
      const region = index.get(key);
      const piece = mainPiece(feature.geometry);
      if (!region.pieces.length || piece.area > Math.max.apply(null, region.pieces.map((x) => x.area))) {
        region.name = scope === 'kr' ? p.key : (COUNTRY_ALIAS[key] || p.name_ko); // 패널·검색에 쓰는 이름
        region.label = scope === 'kr' ? p.label : region.name;                    // 지도 이름표
        region.sido = scope === 'kr' ? p.sido_short : '';
        region.search = norm(scope === 'kr' ? krNames(p).join('|') : region.name + '|' + p.name_ko + '|' + p.name);
        if (scope === 'kr') region.guTerms = krGuTerms(p);
      }
      region.pieces.push(piece);
    });
    index.forEach(finishRegion);
  }

  /** 지역의 이름표 위치(면적 중심)와 지도 이동용 범위를 정한다. 멀리 떨어진 작은 조각은 뺀다. */
  function finishRegion(region) {
    const top = Math.max.apply(null, region.pieces.map((p) => p.area));
    const main = region.pieces.filter((p) => p.area >= top * MAIN_PIECE_RATIO);
    region.area = sum(main, (p) => p.area) || 1e-9;
    region.center = region.area > 1e-9
      ? [sum(main, (p) => p.lat * p.area) / region.area, sum(main, (p) => p.lng * p.area) / region.area]
      : [main[0].lat, main[0].lng];
    region.bounds = [
      [Math.min.apply(null, main.map((p) => p.s)), Math.min.apply(null, main.map((p) => p.w))],
      [Math.max.apply(null, main.map((p) => p.n)), Math.max.apply(null, main.map((p) => p.e))],
    ];
    delete region.pieces;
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
   */
  function buildSidoLabels(geojson) {
    const groups = new Map();
    regions.kr.forEach((r) => { (groups.get(r.sido) || groups.set(r.sido, []).get(r.sido)).push(r); });
    return Array.from(groups, ([name, list]) => {
      const city = regions.kr.get(name);
      // key 를 지역과 같게 두어, 도시에 마우스를 올리면 새 이름표를 겹치지 않고 이 이름표가 굵어진다
      if (city) {
        const feature = geojson.features.find((f) => f.properties.key === name);
        return { key: city.key, text: name, grain: 0, positions: citySpots(city, feature) };
      }
      const lat = median(list.map((r) => r.center[0]));
      const lng = median(list.map((r) => r.center[1]));
      const far = (r) => Math.hypot(r.center[0] - lat, r.center[1] - lng);
      const near = list.slice().sort((a, b) => far(a) - far(b)).slice(0, Math.ceil(list.length / 2));
      return { key: 'sido:' + name, text: name, grain: sum(list, (r) => r.area) / list.length, positions: near.map((r) => r.center) };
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
    labelLayer = L.layerGroup().addTo(map);
    layers.kr = buildLayer('kr', geo.kr);
    layers.world = buildLayer('world', geo.world);
    map.on('zoomend', renderLabels);
    map.on('resize', updateZoomLimits);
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
          click: () => selectRegion(region, false),
        });
      },
    });
  }

  function levelOf(avg) { return avg < 1.5 ? 0 : avg < 2.5 ? 1 : avg < 3.5 ? 2 : avg < 4.5 ? 3 : 4; }

  /**
   * 강조(선택·hover)용 덧그림: 굵은 테두리 선 + 그 위를 덮는 채움. 처음 강조될 때 한 번 만든다.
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
    const summary = summaryOf(region);
    const selected = state.selected === region;
    const hover = state.hover === region;
    const fill = summary ? LEVEL_COLORS[levelOf(summary.avg)] : (hover ? COLOR.landHover : COLOR.land);
    const base = { fillColor: fill, fillOpacity: summary ? 0.86 : 1, color: COLOR.line, weight: 0.7 };
    region.layers.forEach((layer) => layer.setStyle(base));
    if (!selected && !hover) {
      if (region.overlay) region.overlay.lines.concat(region.overlay.caps).forEach((shape) => shape.remove());
      return;
    }
    const outline = { color: selected ? COLOR.selectedLine : COLOR.hoverLine, weight: (selected ? 6 : 4.5) + SEAM_PX };
    const overlay = overlayOf(region);
    overlay.lines.forEach((line) => line.setStyle(outline).addTo(map).bringToFront());
    overlay.caps.forEach((cap) => cap.setStyle({ fillColor: fill, color: fill }).addTo(map).bringToFront());
  }

  /** 선택된 지역의 테두리는 언제나 맨 위에 둔다(hover 강조가 그 위로 올라가지 않게). */
  function raiseSelected() { if (state.selected) paintRegion(state.selected); }

  function paintAllRegions() {
    regions[state.mode].forEach(paintRegion);
    raiseSelected();
  }

  function modeBounds() { return layers[state.mode].getBounds(); }

  function updateZoomLimits() {
    map.setMinZoom(0);
    const pad = L.point(FIT_PAD.topLeft).add(FIT_PAD.bottomRight);
    map.setMinZoom(map.getBoundsZoom(modeBounds(), false, pad) - 0.25); // 전체 보기보다 조금만 더 축소 가능
  }

  function setMode(mode) {
    const stale = [state.hover, state.selected].filter(Boolean);
    if (state.selected && state.selected.scope !== mode) state.selected = null;
    state.mode = mode;
    state.hover = null;
    stale.forEach(paintRegion); // 앞 모드에 남은 강조 테두리를 치운다
    hideHoverPill();
    document.querySelectorAll('.mode-btn').forEach((btn) => {
      const on = btn.dataset.mode === mode;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', String(on));
    });
    Object.keys(layers).forEach((scope) => {
      if (scope === mode) layers[scope].addTo(map); else layers[scope].remove();
    });
    fitModeView();
    renderAll();
  }

  /** 현재 모드의 전체 지도가 화면에 들어오게 맞춘다(모드 전환, 기기 회전 때). */
  function fitModeView() {
    // 앞 모드의 제한을 먼저 풀고 → 화면을 맞춘 뒤 → 새 제한을 건다.
    // (제한부터 걸면 Leaflet 이 줌 애니메이션을 시작해, 방금 맞춘 화면을 애니메이션이 끝나며 되돌린다.)
    const bounds = modeBounds();
    map.setMinZoom(0).setMaxZoom(MAP_RULES.kr.maxZoom).setMaxBounds(null);
    map.fitBounds(bounds, { animate: false, paddingTopLeft: FIT_PAD.topLeft, paddingBottomRight: FIT_PAD.bottomRight });
    map.setMaxBounds(bounds.pad(0.25)).setMaxZoom(MAP_RULES[state.mode].maxZoom);
    updateZoomLimits();
  }

  function selectRegion(region, moveMap) {
    if (region.scope === 'world' && region.key === HOME_COUNTRY) { setMode('kr'); return; }
    if (region.scope !== state.mode) setMode(region.scope);
    const previous = state.selected;
    state.selected = region;
    if (previous && previous !== region) paintRegion(previous);
    paintRegion(region);
    if (moveMap) map.fitBounds(region.bounds, { maxZoom: MAP_RULES[region.scope].focusZoom, padding: [48, 48] });
    renderPanel();
    $('panel').scrollTop = 0;
  }

  function clearSelection() {
    const previous = state.selected;
    state.selected = null;
    if (previous) paintRegion(previous);
    renderPanel();
  }

  /* ---------- hover: 도형 강조 + 글자 이름표 + 한 줄 요약(터치 기기에서는 쓰지 않는다) ---------- */

  function onRegionOver(region) {
    if (!CAN_HOVER || state.hover === region) return;
    state.hover = region;
    paintRegion(region);
    raiseSelected();
    showHoverLabel(region);
    showHoverPill(region);
  }

  function onRegionOut(region) {
    if (state.hover !== region) return;
    state.hover = null;
    paintRegion(region);
    raiseSelected();
    clearHoverLabel();
    hideHoverPill();
  }

  function hoverPillText(region) {
    const summary = summaryOf(region);
    const parts = [region.name];
    if (region.scope === 'world' && region.key === HOME_COUNTRY) {
      parts.push(summary ? '시·군 ' + summary.regionCount + '곳 방문' : '누르면 국내 지도로');
    } else if (summary) {
      parts.push(summary.visitCount ? '방문 ' + summary.visitCount + '회' : '장소 ' + summary.placeCount + '곳');
    }
    if (summary) parts.push('평균 ' + fmtRating(summary.avg));
    return parts.join(' · ');
  }

  function showHoverPill(region) {
    $('hover-pill').textContent = hoverPillText(region);
    $('hover-pill').hidden = false;
  }

  function hideHoverPill() { $('hover-pill').hidden = true; }

  /* ---------- 이름표 ---------- */

  /** 이름표가 차지할 화면 상자(겹침 판정용 어림값: 한글 한 글자 ≈ 글자 크기) */
  function labelBox(latlng, text, px) {
    const p = map.project(latlng, map.getZoom());
    const w = text.length * px + 6, hgt = px + 6;
    return { x1: p.x - w / 2, x2: p.x + w / 2, y1: p.y - hgt / 2, y2: p.y + hgt / 2 };
  }

  function boxesOverlap(a, b) { return a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2; }

  function addLabel(latlng, text, extraClass) {
    const icon = L.divIcon({ className: 'map-label' + (extraClass ? ' ' + extraClass : ''), html: h('span', '', text), iconSize: [0, 0] });
    return L.marker(latlng, { icon: icon, pane: 'labels', interactive: false, keyboard: false }).addTo(labelLayer);
  }

  /** 지금 줌·모드에서 보여 줄 이름표 후보. 앞에 있을수록 먼저 자리를 잡는다. */
  function labelCandidates() {
    if (state.mode === 'kr' && map.getZoom() < MAP_RULES.kr.sggLabelZoom) return sidoLabels;
    const list = Array.from(regions[state.mode].values());
    const shown = state.mode === 'kr' ? list : list.filter(summaryOf); // 세계는 방문한 나라만
    const rank = (r) => (summaryOf(r) ? 1e9 : 0) + r.area;             // 방문한 곳 먼저, 그다음 넓은 곳
    return shown.sort((a, b) => rank(b) - rank(a)).map((r) => ({ key: r.key, text: r.label, positions: [r.center] }));
  }

  /** 후보를 차례로 놓되, 이미 놓인 이름표와 겹치면 다음 자리를 시도하고 없으면 숨긴다. */
  function renderLabels() {
    labelLayer.clearLayers();
    hoverMarker = null;
    shownLabels = new Map();
    const taken = [];
    labelCandidates().forEach((cand) => {
      for (const pos of cand.positions) {
        const box = labelBox(pos, cand.text, LABEL_PX);
        if (taken.some((other) => boxesOverlap(other, box))) continue;
        taken.push(box);
        shownLabels.set(cand.key, { marker: addLabel(pos, cand.text), box: box });
        break;
      }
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
    hoverMarker = addLabel(region.center, region.label, 'is-hover');
  }

  function clearHoverLabel() {
    if (hoverMarker) { labelLayer.removeLayer(hoverMarker); hoverMarker = null; }
    shownLabels.forEach((shown) => shown.marker.getElement().classList.remove('is-hover', 'is-dim'));
  }

  /* ========== 패널 ========== */

  function renderAll() {
    if (!map || !state.agg) return;
    paintAllRegions();
    renderLabels();
    renderPanel();
  }

  function renderPanel() {
    const detail = !!state.selected;
    $('view-home').hidden = detail;
    $('view-detail').hidden = !detail;
    if (detail) renderDetail(state.selected); else renderHome();
  }

  function renderHome() {
    renderStats();
    renderSearchResults();
    renderRegionList();
  }

  function renderStats() {
    const agg = state.agg;
    const total = regions.kr.size;
    $('stat-kr').textContent = agg.kr.length;
    $('stat-kr-total').textContent = total;
    $('stat-kr-bar').style.width = (total ? agg.kr.length / total * 100 : 0) + '%';
    $('stat-world').textContent = agg.world.length + (agg.home ? 1 : 0); // 국내 기록이 있으면 대한민국도 한 나라
    $('stat-visits').textContent = agg.visitTotal;
    $('stat-places').textContent = agg.placeTotal;
  }

  /* ---------- 지역 검색 ---------- */

  function searchRegions(query) {
    const q = norm(query);
    if (!q) return [];
    const hits = [];
    ['kr', 'world'].forEach((scope) => regions[scope].forEach((region) => {
      if (region.search.includes(q) || region.guTerms.some((term) => term.startsWith(q))) hits.push(region);
    }));
    const rank = (r) => (norm(r.name) === q ? 0 : norm(r.label).startsWith(q) || norm(r.name).startsWith(q) ? 1 : 2);
    return hits.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'ko')).slice(0, SEARCH_LIMIT);
  }

  function renderSearchResults() {
    const box = $('search-results');
    const query = $('search-input').value.trim();
    box.replaceChildren();
    box.hidden = !query;
    if (!query) return;
    const found = searchRegions(query);
    if (!found.length) { box.append(h('li', 'search__none', '찾는 지역이 없습니다.')); return; }
    found.forEach((region) => {
      const btn = h('button', 'search__item');
      btn.type = 'button';
      btn.append(h('span', 'search__name', region.name), h('span', 'tag', region.scope === 'kr' ? '국내' : '해외'));
      btn.addEventListener('click', () => pickSearchResult(region));
      const li = h('li');
      li.append(btn);
      box.append(li);
    });
  }

  function pickSearchResult(region) {
    $('search-input').value = '';
    $('search-input').blur();
    selectRegion(region, true);
  }

  /* ---------- 다녀온 지역 목록 ---------- */

  function metaLine(summary) {
    const parts = [];
    if (summary.visitCount) parts.push('방문 ' + summary.visitCount + '회');
    if (summary.lastVisit) parts.push('최근 ' + fmtDate(summary.lastVisit));
    if (summary.placeCount) parts.push('장소 ' + summary.placeCount + '곳');
    return parts.join(' · ');
  }

  const SORTERS = {
    recent: (a, b) => b.lastVisit.localeCompare(a.lastVisit) || a.region.name.localeCompare(b.region.name, 'ko'),
    rating: (a, b) => b.avg - a.avg || a.region.name.localeCompare(b.region.name, 'ko'),
    name: (a, b) => a.region.name.localeCompare(b.region.name, 'ko'),
  };

  /** 현재 모드의 목록 항목. 세계 모드에는 국내 기록을 한 줄(대한민국)로 넣는다. */
  function listEntries() {
    if (state.mode === 'kr') return state.agg.kr.slice();
    const entries = state.agg.world.slice();
    if (state.agg.home) entries.push(Object.assign({ region: regions.world.get(HOME_COUNTRY), cities: [], isHome: true }, state.agg.home));
    return entries.filter((e) => e.region);
  }

  function regionRow(entry) {
    const li = h('li', 'region');
    const btn = h('button', 'region__btn');
    btn.type = 'button';
    const head = h('span', 'region__head');
    head.append(h('span', 'region__name', entry.region.name), starsNode(entry.avg));
    btn.append(head, h('span', 'region__meta', entry.isHome ? '시·군 ' + entry.regionCount + '곳 방문 · 국내 지도에서 보기' : metaLine(entry)));
    btn.addEventListener('click', () => selectRegion(entry.region, true));
    li.append(btn);
    if (entry.cities.length) {
      const cities = h('ul', 'cities');
      entry.cities.forEach((city) => {
        const row = h('li', 'city');
        row.append(h('span', 'city__name', city.name), h('span', 'city__meta', [metaLine(city), '평균 ' + fmtRating(city.avg)].filter(Boolean).join(' · ')));
        cities.append(row);
      });
      li.append(cities);
    }
    return li;
  }

  function renderRegionList() {
    const entries = listEntries().sort(SORTERS[state.sort]);
    const empty = $('list-empty');
    $('list-title').textContent = state.mode === 'kr' ? '다녀온 시·군' : '다녀온 나라';
    $('region-list').replaceChildren.apply($('region-list'), entries.map(regionRow));
    empty.hidden = entries.length > 0;
    if (!state.loaded) empty.textContent = '기록을 불러오는 중…';
    else if (!state.records.length) empty.textContent = '지도에서 다녀온 지역을 눌러 첫 기록을 남겨 보세요.';
    else empty.textContent = state.mode === 'kr' ? '아직 국내 기록이 없습니다. 지도에서 시·군을 눌러 보세요.' : '아직 해외 기록이 없습니다. 지도에서 나라를 눌러 보세요.';
  }

  /* ---------- 지역 상세 ---------- */

  function actionButtons(record) {
    const box = h('div', 'record__actions');
    const edit = h('button', 'btn btn--small', '수정');
    const del = h('button', 'btn btn--small btn--danger', '삭제');
    edit.type = del.type = 'button';
    edit.addEventListener('click', () => openRecordForm(record.type, record));
    del.addEventListener('click', () => openDeleteConfirm(record));
    box.append(edit, del);
    return box;
  }

  function recordRow(record) {
    const li = h('li', 'record');
    const head = h('div', 'record__head');
    if (record.type === 'place') head.append(h('span', 'record__name', record.name), h('span', 'tag', KIND_LABEL[record.kind]));
    head.append(starsNode(record.rating));
    const facts = [record.type === 'visit' ? fmtDate(record.visitedAt) : '', record.city].filter(Boolean);
    if (facts.length) head.append(h('span', 'record__facts', facts.join(' · ')));
    li.append(head);
    if (record.memo) li.append(h('p', 'record__memo', record.memo));
    li.append(actionButtons(record));
    return li;
  }

  function fillRecordList(listId, countId, records, emptyText) {
    $(countId).textContent = records.length ? String(records.length) : '';
    $(listId).replaceChildren.apply($(listId), records.length ? records.map(recordRow) : [h('li', 'empty', emptyText)]);
  }

  function renderDetail(region) {
    const entry = summaryOf(region);
    const summary = $('detail-summary');
    $('detail-name').textContent = region.name;
    summary.replaceChildren();
    if (entry) {
      const facts = [entry.visitCount ? '방문 ' + entry.visitCount + '회' : '방문 기록 없음'];
      if (entry.lastVisit) facts.push('최근 방문 ' + fmtDate(entry.lastVisit));
      summary.append(starsNode(entry.avg), h('span', '', facts.join(' · ')));
    } else {
      summary.textContent = '아직 기록이 없습니다.';
    }
    fillRecordList('visit-list', 'visit-count', entry ? entry.visits : [], '방문 기록을 남겨 보세요.');
    fillRecordList('place-list', 'place-count', entry ? entry.places : [], '식당·카페·숙소 같은 장소를 남겨 보세요.');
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

  /* ========== 폼 (방문 기록 · 장소 · 삭제 확인) ========== */

  const form = { type: 'visit', record: null, region: null, rating: 0, busy: false };
  const confirmState = { record: null, busy: false };

  /** 쓰기 전에 확인: 읽기 전용이면 알리고, 토큰이 없으면 토큰 입력으로 안내한다. */
  function ensureWritable() {
    if (state.offline) { toast('서버에 연결되지 않아 지금은 읽기 전용입니다. 다시 시도를 눌러 주세요.'); return false; }
    if (!state.token) { openSettings('기록을 남기려면 쓰기 토큰이 필요합니다. 아래에 토큰을 입력해 주세요.'); return false; }
    return true;
  }

  /** ★ 다섯 개. 터치 대상이 44px 이 되도록 별 하나가 버튼 하나이고, 같은 별을 다시 누르면 반 개로 바뀐다. */
  function buildStarInput() {
    for (let n = 1; n <= 5; n++) {
      const btn = h('button', 'star-btn');
      btn.type = 'button';
      btn.dataset.star = n;
      btn.setAttribute('aria-label', '별 ' + n + '개');
      const fill = h('span', 'star-btn__fill');
      fill.append(h('span', 'star-btn__glyph', '★'));
      btn.append(h('span', 'star-btn__glyph', '★'), fill);
      btn.addEventListener('click', () => setFormRating(form.rating === n ? n - 0.5 : n));
      $('rf-stars').append(btn);
    }
  }

  function setFormRating(value) {
    form.rating = value;
    $('rf-stars').querySelectorAll('.star-btn').forEach((btn) => {
      const n = Number(btn.dataset.star);
      btn.dataset.fill = value >= n ? 'full' : value >= n - 0.5 ? 'half' : 'none';
    });
    $('rf-rating-text').textContent = value ? fmtRating(value) + '점' : '별을 눌러 주세요';
  }

  /** 그 나라에서 이미 쓴 도시명을 추천 칩으로 보여 준다. 누르면 입력칸에 채워진다. */
  function renderCityChips(region) {
    const entry = summaryOf(region);
    const names = entry ? entry.cities.map((c) => c.name) : [];
    $('rf-city-chips').hidden = !names.length;
    $('rf-city-chips').replaceChildren.apply($('rf-city-chips'), names.map((name) => {
      const chip = h('button', 'chip', name);
      chip.type = 'button';
      chip.addEventListener('click', () => { $('rf-city').value = name; });
      return chip;
    }));
  }

  function showFormError(err) {
    $('rf-error-text').textContent = err.message;
    $('rf-error-token').hidden = err.status !== 401;
    $('rf-error').hidden = false;
  }

  function setFormBusy(busy) {
    form.busy = busy;
    $('rf-submit').disabled = $('rf-cancel').disabled = busy;
    $('rf-submit').textContent = busy ? '저장 중…' : '저장';
  }

  function openRecordForm(type, record) {
    if (!state.selected || !ensureWritable()) return;
    const region = state.selected;
    const isVisit = type === 'visit';
    Object.assign(form, { type: type, record: record || null, region: region });
    $('rf-title').textContent = (isVisit ? '방문 기록 ' : '장소 ') + (record ? '수정' : '추가');
    $('rf-region').textContent = region.name;
    $('rf-name-field').hidden = $('rf-kind-field').hidden = isVisit;
    $('rf-date-field').hidden = !isVisit;
    $('rf-city-field').hidden = region.scope !== 'world';
    $('rf-name').value = record && record.name || '';
    $('rf-kind').value = record && record.kind || 'restaurant';
    $('rf-date').value = record && record.visitedAt || todayISO();
    $('rf-city').value = record && record.city || '';
    $('rf-memo').value = record && record.memo || '';
    $('rf-error').hidden = true;
    setFormRating(record ? record.rating : 0);
    setFormBusy(false);
    renderCityChips(region);
    $('dlg-record').showModal();
  }

  /** 폼 입력을 레코드로 만든다. 입력이 모자라면 안내 문구를 담아 던진다. */
  function readRecordForm() {
    const old = form.record;
    const now = nowISO();
    const record = {
      id: old ? old.id : newId(form.type), type: form.type,
      scope: form.region.scope, regionKey: form.region.key,
      city: form.region.scope === 'world' ? $('rf-city').value.trim() : '',
    };
    if (form.type === 'place') {
      record.name = $('rf-name').value.trim();
      record.kind = $('rf-kind').value;
      if (!record.name) throw new Error('장소 이름을 입력해 주세요.');
    }
    if (!form.rating) throw new Error('별점을 선택해 주세요.');
    record.rating = form.rating;
    if (form.type === 'visit') {
      record.visitedAt = $('rf-date').value;
      if (!DATE_RE.test(record.visitedAt)) throw new Error('방문일을 입력해 주세요.');
    }
    record.memo = $('rf-memo').value.trim();
    record.createdAt = (old && old.createdAt) || now;
    record.updatedAt = now;
    return record;
  }

  /** 서버 저장이 성공한 뒤에만 폼을 닫는다. 실패하면 입력을 그대로 두고 폼 안에 이유를 보여 준다. */
  async function submitRecordForm(event) {
    event.preventDefault();
    if (form.busy) return;
    $('rf-error').hidden = true;
    let record;
    try { record = readRecordForm(); } catch (err) { showFormError(err); return; }
    setFormBusy(true);
    try {
      await saveRecord(record);
      $('dlg-record').close();
      toast('저장했습니다.');
    } catch (err) {
      showFormError(err);
    } finally {
      setFormBusy(false);
    }
  }

  function openDeleteConfirm(record) {
    if (!ensureWritable()) return;
    confirmState.record = record;
    $('cf-text').textContent = record.type === 'visit'
      ? fmtDate(record.visitedAt) + ' 방문 기록을 삭제합니다. 되돌릴 수 없습니다.'
      : '장소 "' + record.name + '"을(를) 삭제합니다. 되돌릴 수 없습니다.';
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
    setConfirmBusy(true);
    try {
      await deleteRecord(confirmState.record.id);
      $('dlg-confirm').close();
      toast('삭제했습니다.');
    } catch (err) {
      $('cf-error').textContent = err.message;
      $('cf-error').hidden = false;
    } finally {
      setConfirmBusy(false);
    }
  }

  /* ========== 설정 (쓰기 토큰 · 백업) ========== */

  function maskToken(token) {
    return token.length < 8 ? '•'.repeat(token.length) : token.slice(0, 2) + '•'.repeat(6) + token.slice(-2);
  }

  function renderTokenStatus() {
    $('st-token-status').textContent = state.token
      ? '저장된 토큰: ' + maskToken(state.token)
      : '저장된 토큰이 없습니다(읽기 전용).';
    $('st-token-clear').hidden = !state.token;
  }

  function openSettings(notice) {
    $('st-notice').textContent = notice || '';
    $('st-notice').hidden = !notice;
    $('st-token').value = '';
    $('st-token-error').hidden = true;
    renderTokenStatus();
    if (!$('dlg-settings').open) $('dlg-settings').showModal();
  }

  function saveToken(event) {
    event.preventDefault();
    const token = $('st-token').value.trim();
    const problem = !token ? '토큰을 입력해 주세요.'
      : !/^[\x21-\x7e]+$/.test(token) ? '토큰에는 영문·숫자·기호만 쓸 수 있습니다.'
      : !lsSet(LS.token, token) ? '이 브라우저에는 토큰을 저장할 수 없습니다(개인정보 보호 모드인지 확인해 주세요).'
      : '';
    $('st-token-error').textContent = problem;
    $('st-token-error').hidden = !problem;
    if (problem) return;
    state.token = token;
    $('st-token').value = '';
    $('st-notice').hidden = true;
    renderTokenStatus();
    toast('토큰을 저장했습니다.');
  }

  function clearToken() {
    lsRemove(LS.token);
    state.token = '';
    renderTokenStatus();
    toast('토큰을 지웠습니다.');
  }

  /** 백업용: 서버에서 받은 레코드 원본 전체를 파일로 내려받는다. */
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
    document.querySelectorAll('.mode-btn').forEach((btn) => btn.addEventListener('click', () => setMode(btn.dataset.mode)));
    $('btn-refresh').addEventListener('click', () => sync({ announce: true }));
    $('btn-settings').addEventListener('click', () => openSettings(''));
    $('banner-action').addEventListener('click', () => { if (bannerAction) bannerAction(); });

    $('search-input').addEventListener('input', renderSearchResults);
    $('search-input').addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      const first = searchRegions($('search-input').value)[0];
      if (first) pickSearchResult(first);
    });
    $('sort-select').addEventListener('change', () => { state.sort = $('sort-select').value; renderRegionList(); });

    $('detail-back').addEventListener('click', clearSelection);
    $('btn-add-visit').addEventListener('click', () => openRecordForm('visit', null));
    $('btn-add-place').addEventListener('click', () => openRecordForm('place', null));

    $('record-form').addEventListener('submit', submitRecordForm);
    $('rf-cancel').addEventListener('click', () => $('dlg-record').close());
    $('rf-error-token').addEventListener('click', () => openSettings('토큰을 다시 입력한 뒤 닫고 저장을 다시 눌러 주세요.'));
    $('dlg-record').addEventListener('cancel', (event) => { if (form.busy) event.preventDefault(); });

    $('cf-ok').addEventListener('click', confirmDelete);
    $('cf-cancel').addEventListener('click', () => $('dlg-confirm').close());
    $('dlg-confirm').addEventListener('cancel', (event) => { if (confirmState.busy) event.preventDefault(); });

    $('token-form').addEventListener('submit', saveToken);
    $('st-token-clear').addEventListener('click', clearToken);
    $('st-export').addEventListener('click', exportJson);
    $('st-close').addEventListener('click', () => $('dlg-settings').close());

    // 기기를 돌리면(세로↔가로) 지도 전체가 다시 화면에 들어오게 맞춘다.
    window.matchMedia('(orientation: portrait)').addEventListener('change', () => {
      if (!map) return;
      setTimeout(() => { map.invalidateSize(); fitModeView(); renderLabels(); }, 200);
    });

    // 다른 기기에서 바뀐 내용 받아오기: 탭이 다시 보일 때, 폼이 열려 있지 않으면 조용히 다시 받는다.
    document.addEventListener('visibilitychange', () => {
      const stale = Date.now() - state.lastSync >= SYNC_STALE_MS;
      if (document.visibilityState === 'visible' && map && stale && !isDialogOpen()) sync({ silent: !state.offline, announce: false });
    });
  }

  function buildStaticParts() {
    KINDS.forEach(([value, label]) => { const opt = h('option', '', label); opt.value = value; $('rf-kind').append(opt); });
    LEVEL_COLORS.forEach((color) => { const sw = h('i', 'legend__swatch'); sw.style.background = color; $('legend-ramp').append(sw); });
    buildStarInput();
  }

  async function fetchJson(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(url);
    return res.json();
  }

  async function init() {
    LEGACY_KEYS.forEach(lsRemove);
    state.token = lsGet(LS.token) || '';
    state.agg = computeAgg([]);
    buildStaticParts();
    bindEvents();
    const reload = () => window.location.reload();
    if (!window.L) { showBanner('지도 도구를 불러오지 못했습니다. 인터넷 연결을 확인해 주세요.', '다시 열기', reload); return; }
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
    sidoLabels = buildSidoLabels(geo.kr);
    initMap(geo);
    setMode('kr');
    await sync({});
  }

  init();
})();
