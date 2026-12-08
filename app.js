/* ==========================================================================
   도윤이 가족 여행 기록 — app.js
   바닐라 JS + Leaflet 1.9.4. 빌드 도구 없음.

   섹션 구성
     1. 상수
     2. 유틸
     3. 지오메트리 판정 (point-in-polygon)
     4. 상태
     5. 데이터 정규화 / 저장소(localStorage, places.json)
     6. 집계
     7. 알림 배너
     8. 지도
     9. 사이드 패널(목록·필터)
    10. 장소 폼(추가·수정·삭제)
    11. GitHub 저장
    12. JSON 내보내기 / 가져오기
    13. 설정 패널
    14. 초기화
   ========================================================================== */

(function () {
  'use strict';

  /* ======================================================================
     1. 상수
     ====================================================================== */

  var KINDS = [
    { id: 'restaurant', label: '식당', emoji: '🍜' },
    { id: 'cafe', label: '카페', emoji: '☕' },
    { id: 'stay', label: '숙소', emoji: '🛏' },
    { id: 'sight', label: '관광지', emoji: '⛰' },
    { id: 'shop', label: '상점', emoji: '🛍' },
    { id: 'etc', label: '기타', emoji: '📍' }
  ];

  var KIND_IDS = KINDS.map(function (k) { return k.id; });

  var BY_OPTIONS = [
    { id: '함께', label: '함께' },
    { id: '태준', label: '나' },
    { id: '배우자', label: '배우자' }
  ];

  var STORAGE_KEY = 'travel-log:data';
  var GH_KEY = 'travel-log:gh';
  var PLACES_PATH = 'data/places.json';
  var KR_PATH = 'data/kr-sgg.json';
  var WORLD_PATH = 'data/world.json';

  // 베이스 레이어: OpenFreeMap 벡터 타일(한국어 라벨) → 실패 시 OSM 래스터
  var OFM_STYLE_URL = 'https://tiles.openfreemap.org/styles/bright';
  var OSM_RASTER_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  var VECTOR_ATTRIBUTION = '지도 © <a href="https://openfreemap.org/">OpenFreeMap</a>' +
    ' · 타일 데이터 © <a href="https://openmaptiles.org/">OpenMapTiles</a>' +
    ' · © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> 기여자';
  var RASTER_ATTRIBUTION = '지도 데이터 © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> 기여자';
  var LEAFLET_PREFIX = '<a href="https://leafletjs.com/" title="Leaflet 지도 라이브러리">리플릿</a>';

  var PIN_ZOOM = 9;              // 이 줌 이상에서 개별 핀 표시
  var KR_DETAIL_ZOOM = 6;        // 세계 모드에서 이 줌 이상이면 한국을 시군구로 그린다
  var RATING_BREAKS = [2, 3, 4, 4.5]; // 평균 별점 5단계 경계
  var CHORO_COLORS = ['#dfe6e2', '#b9cfc8', '#8fb6b1', '#5f9699', '#2f6f7c'];
  var KR_VIEW = { center: [36.4, 127.9], zoom: 7 };
  var WORLD_VIEW = { center: [25, 60], zoom: 2 };

  /* ======================================================================
     2. 유틸
     ====================================================================== */

  function el(id) { return document.getElementById(id); }

  function create(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function nowISO() { return new Date().toISOString(); }

  function todayISO() {
    var d = new Date();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + m + '-' + day;
  }

  function newId() {
    var rand = Math.random().toString(36).slice(2, 6);
    return 'p_' + Date.now() + '_' + rand;
  }

  function clampRating(value) {
    var n = Number(value);
    if (!isFinite(n)) return 3;
    n = Math.round(n * 2) / 2;
    if (n < 0.5) return 0.5;
    if (n > 5) return 5;
    return n;
  }

  function fmtRating(value) { return Number(value).toFixed(1); }

  function kindOf(id) {
    for (var i = 0; i < KINDS.length; i++) if (KINDS[i].id === id) return KINDS[i];
    return KINDS[KINDS.length - 1];
  }

  function byLabel(id) {
    for (var i = 0; i < BY_OPTIONS.length; i++) if (BY_OPTIONS[i].id === id) return BY_OPTIONS[i].label;
    return id || '';
  }

  /** 별점 표시용 노드. 채움 폭으로 반개까지 또렷하게 보여준다. */
  function starsNode(rating, withNumber) {
    var wrap = create('span', 'stars');
    var bar = create('span', 'stars__bar');
    bar.setAttribute('aria-hidden', 'true');
    bar.appendChild(create('span', 'stars__base', '★★★★★'));
    var fill = create('span', 'stars__fill', '★★★★★');
    fill.style.width = (Number(rating) / 5 * 100).toFixed(2) + '%';
    bar.appendChild(fill);
    wrap.appendChild(bar);
    if (withNumber !== false) wrap.appendChild(create('span', 'stars__num', fmtRating(rating)));
    wrap.title = fmtRating(rating) + '점';
    wrap.setAttribute('aria-label', '별점 ' + fmtRating(rating) + '점');
    return wrap;
  }

  function debounce(fn, wait) {
    var timer = null;
    return function () {
      var args = arguments;
      var self = this;
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { timer = null; fn.apply(self, args); }, wait);
    };
  }

  function yearOf(dateString) {
    return typeof dateString === 'string' && dateString.length >= 4 ? dateString.slice(0, 4) : '';
  }

  function uniqueSorted(list) {
    return Object.keys(list.reduce(function (acc, v) { acc[v] = 1; return acc; }, {})).sort();
  }

  /* ======================================================================
     3. 지오메트리 판정 (point-in-polygon)
        외부 라이브러리 없이 ray casting으로 직접 구현한다.
        아래 geo:begin ~ geo:end 블록은 바깥 스코프에 의존하지 않는다
        (검증 스크립트가 이 블록만 떼어 실행한다).
     ====================================================================== */

  // ---- geo:begin ----
  /** 단일 링 내부 판정(ray casting). 경계선 위의 점은 한쪽으로만 포함된다. */
  function ringContainsPoint(ring, lng, lat) {
    var inside = false;
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      var xi = ring[i][0], yi = ring[i][1];
      var xj = ring[j][0], yj = ring[j][1];
      if ((yi > lat) !== (yj > lat)) {
        var xCross = (xj - xi) * (lat - yi) / (yj - yi) + xi;
        if (lng < xCross) inside = !inside;
      }
    }
    return inside;
  }

  /** 폴리곤 판정: 첫 링은 외곽, 나머지 링은 구멍(hole). */
  function polygonContainsPoint(rings, lng, lat) {
    if (!rings || !rings.length) return false;
    if (!ringContainsPoint(rings[0], lng, lat)) return false;
    for (var i = 1; i < rings.length; i++) {
      if (ringContainsPoint(rings[i], lng, lat)) return false;
    }
    return true;
  }

  /** Polygon / MultiPolygon 모두 처리. */
  function geometryContainsPoint(geometry, lng, lat) {
    if (!geometry) return false;
    if (geometry.type === 'Polygon') {
      return polygonContainsPoint(geometry.coordinates, lng, lat);
    }
    if (geometry.type === 'MultiPolygon') {
      for (var i = 0; i < geometry.coordinates.length; i++) {
        if (polygonContainsPoint(geometry.coordinates[i], lng, lat)) return true;
      }
    }
    return false;
  }

  /** [minLng, minLat, maxLng, maxLat]. 판정 전 1차 걸러내기용. */
  function geometryBBox(geometry) {
    if (!geometry) return null;
    var polygons = geometry.type === 'Polygon' ? [geometry.coordinates]
      : geometry.type === 'MultiPolygon' ? geometry.coordinates : null;
    if (!polygons) return null;
    var minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;
    for (var p = 0; p < polygons.length; p++) {
      var outer = polygons[p][0] || [];
      for (var i = 0; i < outer.length; i++) {
        var lng = outer[i][0], lat = outer[i][1];
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
    }
    if (minLng === Infinity) return null;
    return [minLng, minLat, maxLng, maxLat];
  }

  /** feature 목록을 bbox와 함께 색인한다. */
  function buildGeoIndex(features) {
    var index = [];
    for (var i = 0; i < features.length; i++) {
      var bbox = geometryBBox(features[i].geometry);
      if (bbox) index.push({ feature: features[i], bbox: bbox });
    }
    return index;
  }

  /** 좌표를 포함하는 첫 feature. 없으면 null. */
  function findFeatureAt(index, lat, lng) {
    for (var i = 0; i < index.length; i++) {
      var b = index[i].bbox;
      if (lng < b[0] || lng > b[2] || lat < b[1] || lat > b[3]) continue;
      if (geometryContainsPoint(index[i].feature.geometry, lng, lat)) return index[i].feature;
    }
    return null;
  }
  // ---- geo:end ----

  /* ======================================================================
     4. 상태
     ====================================================================== */

  var state = {
    mode: 'kr',                 // 'kr' | 'world'
    tab: 'regions',             // 'regions' | 'places'
    data: { version: 1, updatedAt: nowISO(), places: [] },
    fileUpdatedAt: null,        // data/places.json 의 updatedAt
    dirty: false,               // 저장소에 반영되지 않은 로컬 변경
    kr: null,                   // kr-sgg GeoJSON
    world: null,                // world GeoJSON
    krIndex: [],
    worldIndex: [],
    krRegionTotal: 0,           // key 고유값 개수 (로드 시 계산)
    krLabelByKey: {},
    countryNameByIso: {},
    filters: { q: '', kinds: [], minRating: 0, year: '', by: '' },
    regionFilter: null,         // 선택된 지역 값 (시군구 key 또는 국가 iso)
    regionFilterKind: null,     // 'sgg' | 'country' — regionFilter 가 무엇인지
    regionSort: 'rating',
    krBBox: null,               // 시군구 전체를 감싸는 [minLng, minLat, maxLng, maxLat]
    krDetail: false,            // 세계 모드에서 한국을 시군구로 그리는 중인지
    picking: false,
    editingId: null,
    pendingLocation: null,
    formRating: 3
  };

  var map = null;
  var baseLayer = null;         // 벡터 또는 래스터 베이스 레이어 (하나만)
  var krLayer = null;
  var worldLayer = null;
  var krCountryLayers = [];     // worldLayer 안의 대한민국 폴리곤 서브레이어
  var krBoundsCache = null;
  var pinLayer = null;
  var cityLayer = null;
  var legendControl = null;
  var pinMarkers = {};          // id -> marker

  /* ======================================================================
     5. 데이터 정규화 / 저장소
     ====================================================================== */

  function asText(value, max) {
    if (value === undefined || value === null) return '';
    var text = String(value).trim();
    return max ? text.slice(0, max) : text;
  }

  /** 외부에서 들어온 장소 한 건을 스키마에 맞춰 정리한다. 유효하지 않으면 null. */
  function sanitizePlace(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var lat = Number(raw.lat);
    var lng = Number(raw.lng);
    if (!isFinite(lat) || !isFinite(lng)) return null;
    var name = asText(raw.name, 80);
    if (!name) return null;
    var kind = KIND_IDS.indexOf(raw.kind) >= 0 ? raw.kind : 'etc';
    var scope = raw.scope === 'world' ? 'world' : 'kr';
    var stamp = asText(raw.updatedAt) || asText(raw.createdAt) || nowISO();
    return {
      id: asText(raw.id) || newId(),
      name: name,
      kind: kind,
      rating: clampRating(raw.rating),
      lat: lat,
      lng: lng,
      scope: scope,
      regionKey: asText(raw.regionKey, 80),
      country: asText(raw.country, 8),
      city: asText(raw.city, 60),
      visitedAt: /^\d{4}-\d{2}-\d{2}$/.test(asText(raw.visitedAt)) ? raw.visitedAt : '',
      memo: asText(raw.memo, 500),
      by: raw.by === '태준' || raw.by === '배우자' ? raw.by : '함께',
      createdAt: asText(raw.createdAt) || stamp,
      updatedAt: stamp
    };
  }

  function sanitizeData(raw) {
    var places = raw && Array.isArray(raw.places) ? raw.places : [];
    var cleaned = [];
    var seen = {};
    places.forEach(function (item) {
      var place = sanitizePlace(item);
      if (!place || seen[place.id]) return;
      seen[place.id] = true;
      cleaned.push(place);
    });
    return {
      version: 1,
      updatedAt: (raw && asText(raw.updatedAt)) || nowISO(),
      places: cleaned
    };
  }

  function readLocal() {
    var text;
    try { text = window.localStorage.getItem(STORAGE_KEY); } catch (err) { return null; }
    if (!text) return null;
    try { return sanitizeData(JSON.parse(text)); } catch (err) { return null; }
  }

  function writeLocal() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state.data));
      return true;
    } catch (err) {
      showAlert('error', '로컬 저장에 실패했습니다: ' + err.message);
      return false;
    }
  }

  function clearLocal() {
    try { window.localStorage.removeItem(STORAGE_KEY); } catch (err) { /* 무시 */ }
  }

  /** 변경 반영: 타임스탬프 갱신 → localStorage → 화면 전체 갱신. */
  function commitChange() {
    state.data.updatedAt = nowISO();
    state.dirty = true;
    writeLocal();
    refreshAll();
    renderDirtyBanner();
  }

  async function fetchJson(path) {
    var res;
    try {
      res = await fetch(path, { cache: 'no-store' });
    } catch (err) {
      throw new Error(path + ' 요청 실패 (네트워크): ' + err.message);
    }
    if (!res.ok) throw new Error(path + ' 응답 오류 (HTTP ' + res.status + ')');
    try {
      return await res.json();
    } catch (err) {
      throw new Error(path + ' JSON 파싱 실패: ' + err.message);
    }
  }

  /* ======================================================================
     6. 집계
     ====================================================================== */

  function allPlaces() { return state.data.places; }

  /** 현재 모드에서 다룰 장소. 국내 모드는 scope=kr만 본다. */
  function modePlaces() {
    if (state.mode === 'kr') {
      return allPlaces().filter(function (p) { return p.scope === 'kr'; });
    }
    return allPlaces();
  }

  /** regionFilter 가 시군구 key 인지 국가 iso 인지. */
  function regionFilterKind() {
    if (state.regionFilterKind) return state.regionFilterKind;
    return state.mode === 'kr' ? 'sgg' : 'country';
  }

  function matchesFilters(place) {
    var f = state.filters;
    if (f.kinds.length && f.kinds.indexOf(place.kind) < 0) return false;
    if (f.minRating && place.rating < f.minRating) return false;
    if (f.year && yearOf(place.visitedAt) !== f.year) return false;
    if (f.by && place.by !== f.by) return false;
    if (f.q) {
      var needle = f.q.toLowerCase();
      var hay = (place.name + ' ' + place.memo + ' ' + place.city + ' ' + place.regionKey).toLowerCase();
      if (hay.indexOf(needle) < 0) return false;
    }
    if (state.regionFilter) {
      var target = regionFilterKind() === 'sgg' ? place.regionKey : place.country;
      if (target !== state.regionFilter) return false;
    }
    return true;
  }

  function filteredPlaces() { return modePlaces().filter(matchesFilters); }

  function summarize(places) {
    var sum = 0;
    var recent = '';
    places.forEach(function (p) {
      sum += p.rating;
      if (p.visitedAt > recent) recent = p.visitedAt;
    });
    return {
      count: places.length,
      avg: places.length ? sum / places.length : 0,
      recent: recent
    };
  }

  /** 지역(key 또는 국가 iso) 단위 묶음. */
  function groupBy(places, keyFn) {
    var groups = {};
    places.forEach(function (p) {
      var key = keyFn(p);
      if (!key) return;
      if (!groups[key]) groups[key] = [];
      groups[key].push(p);
    });
    return groups;
  }

  /** 국내: key 기준 통계. 필터 적용 여부를 인자로 받는다. */
  function krRegionStats(useFilters) {
    var source = allPlaces().filter(function (p) {
      return p.scope === 'kr' && (!useFilters || matchesFilters(p));
    });
    var groups = groupBy(source, function (p) { return p.regionKey; });
    var stats = {};
    Object.keys(groups).forEach(function (key) {
      stats[key] = summarize(groups[key]);
      stats[key].places = groups[key];
    });
    return stats;
  }

  /** 세계: 국가 iso 기준 통계(도시 묶음 포함). */
  function countryStats(useFilters) {
    var source = allPlaces().filter(function (p) {
      return !useFilters || matchesFilters(p);
    });
    var groups = groupBy(source, function (p) { return p.country; });
    var stats = {};
    Object.keys(groups).forEach(function (iso) {
      var entry = summarize(groups[iso]);
      entry.places = groups[iso];
      entry.cities = groupBy(groups[iso], cityKeyOf);
      stats[iso] = entry;
    });
    return stats;
  }

  /** 세계 모드 도시 그룹키. 국내 기록은 도시가 없으므로 지역명으로 대체한다. */
  function cityKeyOf(place) {
    return place.city || place.regionKey || '기타';
  }

  function choroColor(avg) {
    var step = 0;
    while (step < RATING_BREAKS.length && avg >= RATING_BREAKS[step]) step++;
    return CHORO_COLORS[step];
  }

  function countryLabel(iso) {
    return state.countryNameByIso[iso] || iso || '미분류';
  }

  /* ======================================================================
     7. 알림 배너
     ====================================================================== */

  var dirtyBannerNode = null;

  function showAlert(level, message, keepId) {
    var box = el('alerts');
    if (keepId) {
      var existing = box.querySelector('[data-keep="' + keepId + '"]');
      if (existing) existing.remove();
    }
    var node = create('div', 'alert alert--' + level);
    if (keepId) node.dataset.keep = keepId;
    node.appendChild(create('span', null, message));
    var close = create('button', 'alert__close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', '닫기');
    close.addEventListener('click', function () { node.remove(); });
    node.appendChild(close);
    box.appendChild(node);
    return node;
  }

  function renderDirtyBanner() {
    if (dirtyBannerNode) {
      dirtyBannerNode.remove();
      dirtyBannerNode = null;
    }
    if (!state.dirty) return;
    dirtyBannerNode = showAlert('warn',
      '저장소에 반영되지 않은 로컬 변경이 있습니다. 설정에서 GitHub에 저장하거나 JSON으로 내보내세요.',
      'dirty');
  }

  /* ======================================================================
     8. 지도
     ====================================================================== */

  function initMap() {
    map = L.map('map', { zoomControl: false, minZoom: 2, maxZoom: 18 })
      .setView(KR_VIEW.center, KR_VIEW.zoom);

    // 줌 버튼 title/aria-label 을 한국어로 두려면 컨트롤을 직접 만들어야 한다.
    L.control.zoom({ zoomInTitle: '확대', zoomOutTitle: '축소' }).addTo(map);
    if (map.attributionControl) map.attributionControl.setPrefix(LEAFLET_PREFIX);

    setupBaseLayer();

    pinLayer = L.layerGroup().addTo(map);
    cityLayer = L.layerGroup();

    krLayer = L.geoJSON(state.kr, {
      style: krFeatureStyle,
      onEachFeature: bindKrFeature
    });

    worldLayer = L.geoJSON(state.world, {
      style: worldFeatureStyle,
      onEachFeature: bindWorldFeature
    });

    krCountryLayers = [];
    worldLayer.eachLayer(function (layer) {
      var props = layer.feature && layer.feature.properties;
      if (props && props.iso === 'KR') krCountryLayers.push(layer);
    });

    addLegend();

    map.on('click', onMapClick);
    map.on('moveend zoomend', debounce(function () {
      updateKrDetail();
      renderMarkers();
    }, 120));
    applyMode();
    updateKrDetail();
  }

  /** maplibre-gl 과 Leaflet 플러그인이 모두 떠 있는지. */
  function canUseVectorBase() {
    return !!(window.maplibregl && typeof L.maplibreGL === 'function');
  }

  /** 라벨용 text-field 식. name:ko → name:latin → name 순으로 고른다. */
  function koreanTextField() {
    return ['coalesce', ['get', 'name:ko'], ['get', 'name:latin'], ['get', 'name']];
  }

  /**
   * OpenFreeMap bright 스타일을 런타임에 받아 라벨만 한국어 우선으로 바꾼다.
   * 스타일 JSON은 저장소에 두지 않는다.
   */
  async function fetchKoreanStyle() {
    var style = await fetchJson(OFM_STYLE_URL);
    if (!style || !Array.isArray(style.layers)) throw new Error('스타일 형식이 올바르지 않습니다.');
    var patched = 0;
    style.layers.forEach(function (layer) {
      if (layer.type !== 'symbol') return;
      if (!layer.layout || !layer.layout['text-field']) return;
      layer.layout['text-field'] = koreanTextField();
      patched++;
    });
    if (!patched) throw new Error('라벨(symbol) 레이어를 찾지 못했습니다.');
    return style;
  }

  /** 베이스 레이어 장착. 벡터가 안 되면 조용히 OSM 래스터로 되돌린다. */
  function setupBaseLayer() {
    if (!canUseVectorBase()) {
      useRasterBase('maplibre-gl 또는 maplibre-gl-leaflet 을 불러오지 못했습니다.');
      return;
    }
    fetchKoreanStyle().then(function (style) {
      if (!map || baseLayer) return;
      try {
        baseLayer = L.maplibreGL({
          style: style,
          // 플러그인이 maplibre 쪽 영문 attribution 을 가져오지 않도록 직접 지정한다.
          attributionControl: { customAttribution: VECTOR_ATTRIBUTION }
        }).addTo(map);
      } catch (err) {
        baseLayer = null;
        useRasterBase('벡터 레이어 초기화 실패: ' + err.message);
      }
    }, function (err) {
      useRasterBase('스타일을 받지 못했습니다: ' + err.message);
    });
  }

  function useRasterBase(reason) {
    if (!map || baseLayer) return;
    if (window.console && window.console.warn) {
      window.console.warn('[지도] OSM 래스터 타일로 대체합니다 — ' + reason);
    }
    baseLayer = L.tileLayer(OSM_RASTER_URL, {
      maxZoom: 19,
      attribution: RASTER_ATTRIBUTION
    }).addTo(map);
  }

  function krFeatureStyle(feature) {
    var stats = state.krStatsCache || {};
    var entry = stats[feature.properties.key];
    if (!entry) {
      return { color: '#c9c5bd', weight: 0.6, fillColor: '#f0efec', fillOpacity: 0.55 };
    }
    return { color: '#ffffff', weight: 0.8, fillColor: choroColor(entry.avg), fillOpacity: 0.82 };
  }

  function worldFeatureStyle(feature) {
    var stats = state.countryStatsCache || {};
    var iso = feature.properties.iso;
    var entry = iso && iso !== '-99' ? stats[iso] : null;
    if (!entry) {
      return { color: '#c9c5bd', weight: 0.5, fillColor: '#f0efec', fillOpacity: 0.35 };
    }
    return { color: '#ffffff', weight: 0.8, fillColor: choroColor(entry.avg), fillOpacity: 0.8 };
  }

  function bindKrFeature(feature, layer) {
    var key = feature.properties.key;
    layer.bindTooltip(function () { return krTooltipHtml(key); }, {
      sticky: true, className: 'region-tooltip', direction: 'top'
    });
    layer.on('click', function (event) {
      if (handlePickIfActive(event)) return;
      selectRegion(key, 'sgg');
    });
  }

  function bindWorldFeature(feature, layer) {
    var iso = feature.properties.iso;
    var name = feature.properties.name_ko || feature.properties.name || iso;
    layer.bindTooltip(function () { return worldTooltipHtml(iso, name); }, {
      sticky: true, className: 'region-tooltip', direction: 'top'
    });
    layer.on('click', function (event) {
      if (handlePickIfActive(event)) return;
      if (iso && iso !== '-99') selectRegion(iso, 'country');
    });
  }

  function krTooltipHtml(key) {
    var entry = (state.krStatsCache || {})[key];
    var label = escapeHtml(key);
    if (!entry) return '<strong>' + label + '</strong><br>기록 없음';
    return '<strong>' + label + '</strong><br>장소 ' + entry.count + '곳 · 평균 ' + fmtRating(entry.avg) + '점';
  }

  function worldTooltipHtml(iso, name) {
    var entry = iso && iso !== '-99' ? (state.countryStatsCache || {})[iso] : null;
    var label = escapeHtml(name);
    if (!entry) return '<strong>' + label + '</strong><br>기록 없음';
    var cityCount = Object.keys(entry.cities).length;
    return '<strong>' + label + '</strong><br>도시 ' + cityCount + '곳 · 장소 ' + entry.count +
      '곳 · 평균 ' + fmtRating(entry.avg) + '점';
  }

  function addLegend() {
    legendControl = L.control({ position: 'bottomright' });
    legendControl.onAdd = function () {
      var box = L.DomUtil.create('div', 'legend');
      var html = '<div class="legend__title">평균 별점</div><div class="legend__scale">';
      CHORO_COLORS.forEach(function (color) {
        html += '<span class="legend__swatch" style="background:' + color + '"></span>';
      });
      html += '</div><div class="legend__ends"><span>낮음</span><span>높음</span></div>';
      box.innerHTML = html;
      return box;
    };
    legendControl.addTo(map);
  }

  /** 모드 전환: 경계 레이어 교체 + 뷰 이동. */
  function applyMode() {
    state.krDetail = false;
    restoreKrCountryLayers();
    if (state.mode === 'kr') {
      if (map.hasLayer(worldLayer)) map.removeLayer(worldLayer);
      if (map.hasLayer(cityLayer)) map.removeLayer(cityLayer);
      if (!map.hasLayer(krLayer)) krLayer.addTo(map);
      krLayer.bringToBack();
    } else {
      if (map.hasLayer(krLayer)) map.removeLayer(krLayer);
      if (!map.hasLayer(worldLayer)) worldLayer.addTo(map);
      if (!map.hasLayer(cityLayer)) cityLayer.addTo(map);
      worldLayer.bringToBack();
    }
  }

  /** 시군구 전체를 감싸는 LatLngBounds (한 번만 만든다). */
  function krLatLngBounds() {
    if (!state.krBBox) return null;
    if (!krBoundsCache) {
      krBoundsCache = L.latLngBounds(
        [state.krBBox[1], state.krBBox[0]],
        [state.krBBox[3], state.krBBox[2]]
      );
    }
    return krBoundsCache;
  }

  /** worldLayer 에서 빼 둔 대한민국 폴리곤을 되돌린다. */
  function restoreKrCountryLayers() {
    if (!worldLayer) return;
    var restored = false;
    krCountryLayers.forEach(function (layer) {
      if (!worldLayer.hasLayer(layer)) {
        worldLayer.addLayer(layer);
        restored = true;
      }
    });
    if (restored) worldLayer.setStyle(worldFeatureStyle);
  }

  /**
   * 세계 모드에서 한국을 국가 폴리곤 ↔ 시군구 코로플레스로 토글한다.
   * 레이어는 미리 만들어 둔 것을 add/remove 만 한다.
   */
  function updateKrDetail() {
    if (!map || !krLayer || !worldLayer) return;
    var bounds = krLatLngBounds();
    var want = state.mode === 'world' &&
      map.getZoom() >= KR_DETAIL_ZOOM &&
      !!bounds && map.getBounds().intersects(bounds);
    if (want === state.krDetail) return;
    state.krDetail = want;
    if (want) {
      krCountryLayers.forEach(function (layer) {
        if (worldLayer.hasLayer(layer)) worldLayer.removeLayer(layer);
      });
      if (!map.hasLayer(krLayer)) krLayer.addTo(map);
      krLayer.bringToFront();
    } else {
      if (map.hasLayer(krLayer)) map.removeLayer(krLayer);
      restoreKrCountryLayers();
    }
  }

  function restyleBoundaries() {
    if (krLayer) krLayer.setStyle(krFeatureStyle);
    if (worldLayer) worldLayer.setStyle(worldFeatureStyle);
  }

  /** 핀·도시 마커 갱신. 보이는 영역 + 필터에 맞는 것만 그린다. */
  function renderMarkers() {
    if (!map) return;
    renderPins();
    renderCityMarkers();
    renderMapHint();
  }

  function renderPins() {
    var zoom = map.getZoom();
    var wanted = {};
    if (zoom >= PIN_ZOOM) {
      var bounds = map.getBounds().pad(0.15);
      filteredPlaces().forEach(function (place) {
        if (bounds.contains(L.latLng(place.lat, place.lng))) wanted[place.id] = place;
      });
    }
    Object.keys(pinMarkers).forEach(function (id) {
      if (!wanted[id]) {
        pinLayer.removeLayer(pinMarkers[id]);
        delete pinMarkers[id];
      }
    });
    Object.keys(wanted).forEach(function (id) {
      if (pinMarkers[id]) return;
      var marker = createPinMarker(wanted[id]);
      pinMarkers[id] = marker;
      pinLayer.addLayer(marker);
    });
  }

  function createPinMarker(place) {
    var kind = kindOf(place.kind);
    var icon = L.divIcon({
      className: 'pin-wrap',
      html: '<div class="pin pin--' + kind.id + '"><span>' + kind.emoji + '</span></div>',
      iconSize: [26, 26],
      iconAnchor: [13, 26],
      popupAnchor: [0, -24]
    });
    var marker = L.marker([place.lat, place.lng], { icon: icon, title: place.name });
    marker.on('click', function () {
      marker.bindPopup(buildPopup(place.id), { closeButton: true }).openPopup();
    });
    return marker;
  }

  /** 팝업은 DOM으로 만들어 사용자 입력을 textContent로만 넣는다. */
  function buildPopup(placeId) {
    var place = findPlace(placeId);
    var box = create('div', 'popup');
    if (!place) {
      box.appendChild(create('div', 'popup__name', '삭제된 기록입니다'));
      return box;
    }
    var kind = kindOf(place.kind);
    box.appendChild(create('div', 'popup__name', place.name));
    var line = create('div', 'popup__meta');
    line.appendChild(create('span', 'badge badge--' + kind.id, kind.label));
    box.appendChild(line);
    box.appendChild(starsNode(place.rating));
    var meta = create('div', 'popup__meta');
    var bits = [];
    if (place.visitedAt) bits.push(place.visitedAt + ' 방문');
    bits.push(byLabel(place.by));
    bits.push(place.scope === 'kr' ? place.regionKey : (place.city ? place.city + ', ' : '') + countryLabel(place.country));
    meta.textContent = bits.filter(Boolean).join(' · ');
    box.appendChild(meta);
    if (place.memo) box.appendChild(create('div', 'popup__memo', place.memo));

    var actions = create('div', 'popup__actions');
    var edit = create('button', 'btn btn--small', '수정');
    edit.type = 'button';
    edit.addEventListener('click', function () { openEditForm(place.id); });
    var del = create('button', 'btn btn--small btn--danger', '삭제');
    del.type = 'button';
    del.addEventListener('click', function () { confirmDelete(place.id); });
    actions.appendChild(edit);
    actions.appendChild(del);
    box.appendChild(actions);
    return box;
  }

  /** 세계 모드 도시 마커: 도시별 장소 수를 하나의 원형 마커로. */
  function renderCityMarkers() {
    cityLayer.clearLayers();
    if (state.mode !== 'world') return;
    if (map.getZoom() >= PIN_ZOOM) return;

    // 시군구 코로플레스를 그리는 동안은 국내 기록을 도시 마커로 뭉쳐 보여주지 않는다.
    var source = filteredPlaces().filter(function (p) {
      return !(state.krDetail && p.scope === 'kr');
    });
    var groups = groupBy(source, function (p) { return p.country + '|' + cityKeyOf(p); });
    Object.keys(groups).forEach(function (groupKey) {
      var places = groups[groupKey];
      var latSum = 0, lngSum = 0;
      places.forEach(function (p) { latSum += p.lat; lngSum += p.lng; });
      var cityName = cityKeyOf(places[0]);
      var icon = L.divIcon({
        className: 'city-wrap',
        html: '<div class="city-marker">' + places.length +
          '<small>' + escapeHtml(cityName) + '</small></div>',
        iconSize: [38, 38],
        iconAnchor: [19, 19]
      });
      var marker = L.marker([latSum / places.length, lngSum / places.length], {
        icon: icon,
        title: cityName + ' · ' + places.length + '곳'
      });
      marker.on('click', function () {
        map.setView([latSum / places.length, lngSum / places.length], Math.max(PIN_ZOOM + 1, 11));
      });
      cityLayer.addLayer(marker);
    });
  }

  function renderMapHint() {
    var hint = el('map-hint');
    var zoom = map.getZoom();
    var total = filteredPlaces().length;
    if (!allPlaces().length) {
      hint.textContent = '아직 기록이 없습니다. "+ 장소 추가"로 첫 기록을 남겨 보세요.';
      return;
    }
    if (zoom < PIN_ZOOM) {
      hint.textContent = '줌을 더 올리면 개별 장소 핀이 표시됩니다 (조건에 맞는 장소 ' + total + '곳).';
      return;
    }
    hint.textContent = '표시 중인 핀 ' + Object.keys(pinMarkers).length + '개 / 조건에 맞는 ' + total + '곳';
  }

  function focusPlace(placeId) {
    var place = findPlace(placeId);
    if (!place) return;
    map.setView([place.lat, place.lng], Math.max(map.getZoom(), 13));
    renderMarkers();
    var marker = pinMarkers[placeId];
    if (marker) marker.bindPopup(buildPopup(placeId), { closeButton: true }).openPopup();
  }

  /** 지역 클릭/카드 클릭 공통: 필터 지정 + 지도 확대 + 장소 탭으로. */
  function selectRegion(regionKey, kind) {
    state.regionFilter = regionKey;
    state.regionFilterKind = kind || (state.mode === 'kr' ? 'sgg' : 'country');
    setTab('places');
    zoomToRegion(regionKey, state.regionFilterKind);
    refreshAll();
  }

  function zoomToRegion(regionKey, kind) {
    var useSgg = (kind || (state.mode === 'kr' ? 'sgg' : 'country')) === 'sgg';
    var target = null;
    function consider(layer) {
      var props = layer.feature && layer.feature.properties;
      if (!props) return;
      var match = useSgg ? props.key === regionKey : props.iso === regionKey;
      if (!match) return;
      var bounds = layer.getBounds();
      target = target ? target.extend(bounds) : L.latLngBounds(bounds.getSouthWest(), bounds.getNorthEast());
    }
    var layerGroup = useSgg ? krLayer : worldLayer;
    if (layerGroup) layerGroup.eachLayer(consider);
    // 시군구를 그리는 동안 대한민국 폴리곤은 worldLayer 에서 빠져 있다.
    if (!useSgg) krCountryLayers.forEach(consider);
    if (target) map.fitBounds(target, { padding: [24, 24], maxZoom: 12 });
  }

  /* ======================================================================
     9. 사이드 패널(목록·필터)
     ====================================================================== */

  function findPlace(placeId) {
    var list = allPlaces();
    for (var i = 0; i < list.length; i++) if (list[i].id === placeId) return list[i];
    return null;
  }

  /** 지역 선택 필터만 잠시 꺼두고 계산한다(지도 색칠은 선택과 무관하게 유지). */
  function withoutRegionFilter(fn) {
    var saved = state.regionFilter;
    state.regionFilter = null;
    try { return fn(); } finally { state.regionFilter = saved; }
  }

  function renderStats() {
    var places = allPlaces();
    var krKeys = {};
    var countries = {};
    var sum = 0;
    places.forEach(function (p) {
      if (p.scope === 'kr' && p.regionKey) krKeys[p.regionKey] = 1;
      if (p.country) countries[p.country] = 1;
      sum += p.rating;
    });
    el('stat-regions').textContent = Object.keys(krKeys).length + '/' + state.krRegionTotal;
    el('stat-countries').textContent = String(Object.keys(countries).length);
    el('stat-places').textContent = String(places.length);
    el('stat-rating').textContent = places.length ? fmtRating(sum / places.length) : '-';
  }

  function sortRegionEntries(entries) {
    var mode = state.regionSort;
    return entries.sort(function (a, b) {
      if (mode === 'count') return b.stats.count - a.stats.count || a.name.localeCompare(b.name, 'ko');
      if (mode === 'recent') return (b.stats.recent || '').localeCompare(a.stats.recent || '') || a.name.localeCompare(b.name, 'ko');
      return b.stats.avg - a.stats.avg || b.stats.count - a.stats.count || a.name.localeCompare(b.name, 'ko');
    });
  }

  function regionCard(name, stats, onClick) {
    var item = create('li');
    var card = create('button', 'card');
    card.type = 'button';
    var top = create('div', 'card__top');
    top.appendChild(create('span', 'card__name', name));
    top.appendChild(create('span', 'card__count', '장소 ' + stats.count + '곳'));
    card.appendChild(top);
    var meta = create('div', 'card__meta');
    meta.appendChild(starsNode(stats.avg));
    if (stats.recent) meta.appendChild(create('span', null, '최근 ' + stats.recent));
    card.appendChild(meta);
    card.addEventListener('click', onClick);
    item.appendChild(card);
    return item;
  }

  function renderRegionTab() {
    var list = el('region-list');
    clearNode(list);

    if (state.mode === 'kr') {
      var stats = krRegionStats(true);
      var entries = Object.keys(stats).map(function (key) {
        return { name: key, stats: stats[key] };
      });
      if (!entries.length) {
        list.appendChild(emptyNote('방문한 지역이 없습니다',
          allPlaces().length ? '필터를 바꾸면 다른 지역이 보일 수 있습니다.' : '지도를 눌러 첫 기록을 남겨 보세요.'));
        return;
      }
      sortRegionEntries(entries).forEach(function (entry) {
        list.appendChild(regionCard(entry.name, entry.stats, function () { selectRegion(entry.name, 'sgg'); }));
      });
      return;
    }

    var cstats = countryStats(true);
    var countryEntries = Object.keys(cstats).map(function (iso) {
      return { name: countryLabel(iso), iso: iso, stats: cstats[iso] };
    });
    if (!countryEntries.length) {
      list.appendChild(emptyNote('방문한 국가가 없습니다',
        allPlaces().length ? '필터를 바꾸면 다른 국가가 보일 수 있습니다.' : '지도를 눌러 첫 기록을 남겨 보세요.'));
      return;
    }
    sortRegionEntries(countryEntries).forEach(function (entry) {
      var item = regionCard(entry.name, entry.stats, function () { selectRegion(entry.iso, 'country'); });
      var group = create('div', 'card__group');
      var cities = entry.stats.cities;
      Object.keys(cities).sort(function (a, b) { return cities[b].length - cities[a].length; })
        .forEach(function (cityName) {
          var cityPlaces = cities[cityName];
          var sum = summarize(cityPlaces);
          var row = create('div', 'card__group-row');
          row.appendChild(create('span', null, cityName));
          row.appendChild(starsNode(sum.avg));
          row.appendChild(create('span', null, cityPlaces.length + '곳'));
          group.appendChild(row);
        });
      item.querySelector('.card').appendChild(group);
      list.appendChild(item);
    });
  }

  function renderPlaceTab() {
    var list = el('place-list');
    clearNode(list);
    var places = filteredPlaces().slice().sort(function (a, b) {
      return (b.visitedAt || '').localeCompare(a.visitedAt || '') || b.rating - a.rating;
    });
    if (!places.length) {
      list.appendChild(emptyNote('표시할 장소가 없습니다',
        allPlaces().length ? '필터 조건을 완화해 보세요.' : '"+ 장소 추가"로 첫 기록을 남겨 보세요.'));
      return;
    }
    places.forEach(function (place) {
      var kind = kindOf(place.kind);
      var item = create('li');
      var card = create('button', 'card');
      card.type = 'button';
      var top = create('div', 'card__top');
      top.appendChild(create('span', 'card__name', place.name));
      top.appendChild(create('span', 'card__count', kind.label));
      card.appendChild(top);
      var meta = create('div', 'card__meta');
      meta.appendChild(starsNode(place.rating));
      var where = place.scope === 'kr'
        ? place.regionKey
        : (place.city ? place.city + ', ' : '') + countryLabel(place.country);
      meta.appendChild(create('span', null, where));
      if (place.visitedAt) meta.appendChild(create('span', null, place.visitedAt));
      meta.appendChild(create('span', null, byLabel(place.by)));
      card.appendChild(meta);
      if (place.memo) card.appendChild(create('div', 'card__memo', place.memo));
      card.addEventListener('click', function () { focusPlace(place.id); });
      item.appendChild(card);
      list.appendChild(item);
    });
  }

  function emptyNote(title, detail) {
    var box = create('li', 'empty');
    box.appendChild(create('strong', null, title));
    box.appendChild(create('span', null, detail));
    return box;
  }

  function setTab(tab) {
    state.tab = tab;
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (btn) {
      var on = btn.dataset.tab === tab;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    el('tab-regions').hidden = tab !== 'regions';
    el('tab-places').hidden = tab !== 'places';
  }

  function renderRegionFilterChip() {
    var box = el('region-filter');
    if (!state.regionFilter) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    var label = regionFilterKind() === 'sgg' ? state.regionFilter : countryLabel(state.regionFilter);
    el('region-filter-label').textContent = label + ' 만 보기';
  }

  function renderKindChips() {
    var box = el('f-kinds');
    clearNode(box);
    KINDS.forEach(function (kind) {
      var chip = create('button', 'chip', kind.emoji + ' ' + kind.label);
      chip.type = 'button';
      chip.dataset.kind = kind.id;
      chip.setAttribute('aria-pressed', 'false');
      chip.addEventListener('click', function () {
        var at = state.filters.kinds.indexOf(kind.id);
        if (at >= 0) state.filters.kinds.splice(at, 1);
        else state.filters.kinds.push(kind.id);
        syncKindChips();
        refreshAll();
      });
      box.appendChild(chip);
    });
  }

  function syncKindChips() {
    Array.prototype.forEach.call(el('f-kinds').children, function (chip) {
      var on = state.filters.kinds.indexOf(chip.dataset.kind) >= 0;
      chip.classList.toggle('is-on', on);
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function renderYearOptions() {
    var select = el('f-year');
    var years = uniqueSorted(allPlaces().map(function (p) { return yearOf(p.visitedAt); })
      .filter(Boolean)).reverse();
    var current = state.filters.year;
    clearNode(select);
    select.appendChild(new Option('전체', ''));
    years.forEach(function (year) { select.appendChild(new Option(year + '년', year)); });
    if (years.indexOf(current) < 0) state.filters.year = '';
    select.value = state.filters.year;
  }

  function resetFilters() {
    state.filters = { q: '', kinds: [], minRating: 0, year: '', by: '' };
    state.regionFilter = null;
    state.regionFilterKind = null;
    el('f-q').value = '';
    el('f-rating').value = '0';
    el('f-by').value = '';
    el('f-year').value = '';
    syncKindChips();
    refreshAll();
  }

  /* ======================================================================
    10. 장소 폼(추가·수정·삭제)
     ====================================================================== */

  /** 좌표 → 지역 판정. 어느 폴리곤에도 없으면 null. */
  function resolveLocation(lat, lng) {
    var krFeature = findFeatureAt(state.krIndex, lat, lng);
    if (krFeature) {
      return {
        scope: 'kr',
        regionKey: krFeature.properties.key,
        country: 'KR',
        label: krFeature.properties.key +
          (krFeature.properties.gu ? ' (' + krFeature.properties.label + ')' : '')
      };
    }
    var worldFeature = findFeatureAt(state.worldIndex, lat, lng);
    if (worldFeature) {
      var iso = worldFeature.properties.iso;
      if (!iso || iso === '-99') {
        return {
          scope: null,
          label: (worldFeature.properties.name_ko || worldFeature.properties.name || '이 지역') +
            ' 은 국가 코드가 없어 기록할 수 없습니다.'
        };
      }
      return {
        scope: 'world',
        regionKey: iso,
        country: iso,
        label: (worldFeature.properties.name_ko || worldFeature.properties.name || iso) + ' (' + iso + ')'
      };
    }
    return null;
  }

  function startPicking() {
    if (!map) return;
    state.picking = true;
    document.body.classList.add('is-picking');
    el('pick-banner').hidden = false;
  }

  function stopPicking() {
    state.picking = false;
    document.body.classList.remove('is-picking');
    el('pick-banner').hidden = true;
  }

  /** 경계 레이어 클릭이 지도 클릭보다 먼저 올 수 있어 공통 처리한다. */
  function handlePickIfActive(event) {
    if (!state.picking) return false;
    stopPicking();
    openAddForm(event.latlng.lat, event.latlng.lng);
    return true;
  }

  function onMapClick(event) {
    handlePickIfActive(event);
  }

  function openAddForm(lat, lng) {
    var location = resolveLocation(lat, lng);
    if (!location) {
      showAlert('warn', '육지 경계 안에서 선택해 주세요. 바다나 경계 밖은 지역을 판정할 수 없습니다.');
      return;
    }
    if (!location.scope) {
      showAlert('warn', location.label);
      return;
    }
    state.editingId = null;
    state.pendingLocation = { lat: lat, lng: lng, location: location };
    el('form-title').textContent = '장소 추가';
    el('form-loc').textContent = location.label + ' · ' + lat.toFixed(5) + ', ' + lng.toFixed(5);
    el('pf-name').value = '';
    el('pf-kind').value = 'restaurant';
    el('pf-visited').value = todayISO();
    el('pf-by').value = '함께';
    el('pf-memo').value = '';
    el('pf-city').value = '';
    el('pf-city-note').textContent = '';
    el('pf-delete').hidden = true;
    setFormRating(3);
    toggleCityField(location.scope === 'world');
    openModal('form');
    el('pf-name').focus();
  }

  function openEditForm(placeId) {
    var place = findPlace(placeId);
    if (!place) return;
    state.editingId = placeId;
    state.pendingLocation = {
      lat: place.lat,
      lng: place.lng,
      location: {
        scope: place.scope,
        regionKey: place.regionKey,
        country: place.country,
        label: place.scope === 'kr' ? place.regionKey : countryLabel(place.country) + ' (' + place.country + ')'
      }
    };
    el('form-title').textContent = '장소 수정';
    el('form-loc').textContent = state.pendingLocation.location.label + ' · ' +
      place.lat.toFixed(5) + ', ' + place.lng.toFixed(5);
    el('pf-name').value = place.name;
    el('pf-kind').value = place.kind;
    el('pf-visited').value = place.visitedAt || todayISO();
    el('pf-by').value = place.by;
    el('pf-memo').value = place.memo;
    el('pf-city').value = place.city;
    el('pf-city-note').textContent = '';
    el('pf-delete').hidden = false;
    setFormRating(place.rating);
    toggleCityField(place.scope === 'world');
    openModal('form');
    el('pf-name').focus();
  }

  function toggleCityField(show) {
    el('pf-city-wrap').hidden = !show;
  }

  function buildKindOptions() {
    var select = el('pf-kind');
    clearNode(select);
    KINDS.forEach(function (kind) {
      select.appendChild(new Option(kind.emoji + ' ' + kind.label, kind.id));
    });
  }

  /** 별점 입력: 별 5개를 10개 반쪽 버튼으로 덮는다. */
  function buildStarInput() {
    var box = el('pf-stars');
    clearNode(box);
    var bar = create('span', 'stars-input__bar');
    var base = create('span', 'stars-input__base', '★★★★★');
    base.setAttribute('aria-hidden', 'true');
    bar.appendChild(base);
    var fill = create('span', 'stars-input__fill', '★★★★★');
    fill.setAttribute('aria-hidden', 'true');
    fill.id = 'pf-stars-fill';
    bar.appendChild(fill);
    var hits = create('span', 'stars-input__hits');
    for (var i = 1; i <= 10; i++) {
      var value = i * 0.5;
      var hit = create('button', 'stars-input__hit');
      hit.type = 'button';
      hit.dataset.value = String(value);
      hit.setAttribute('aria-label', fmtRating(value) + '점');
      hit.addEventListener('click', function (event) {
        setFormRating(Number(event.currentTarget.dataset.value));
      });
      hits.appendChild(hit);
    }
    bar.appendChild(hits);
    box.appendChild(bar);
  }

  function setFormRating(value) {
    state.formRating = clampRating(value);
    var fill = el('pf-stars-fill');
    if (fill) fill.style.width = (state.formRating / 5 * 100).toFixed(2) + '%';
    el('pf-stars-value').textContent = fmtRating(state.formRating);
  }

  function submitForm(event) {
    event.preventDefault();
    var error = el('pf-error');
    error.hidden = true;
    var pending = state.pendingLocation;
    if (!pending) return;

    var name = el('pf-name').value.trim();
    if (!name) {
      error.textContent = '이름을 입력해 주세요.';
      error.hidden = false;
      el('pf-name').focus();
      return;
    }
    var city = el('pf-city').value.trim();
    if (pending.location.scope === 'world' && !city) {
      error.textContent = '세계 모드 기록은 도시명이 필요합니다.';
      error.hidden = false;
      el('pf-city').focus();
      return;
    }

    var stamp = nowISO();
    var base = {
      name: name,
      kind: el('pf-kind').value,
      rating: state.formRating,
      lat: pending.lat,
      lng: pending.lng,
      scope: pending.location.scope,
      regionKey: pending.location.regionKey,
      country: pending.location.country,
      city: pending.location.scope === 'world' ? city : '',
      visitedAt: el('pf-visited').value || todayISO(),
      memo: el('pf-memo').value.trim(),
      by: el('pf-by').value,
      updatedAt: stamp
    };

    if (state.editingId) {
      var existing = findPlace(state.editingId);
      if (existing) {
        Object.keys(base).forEach(function (key) { existing[key] = base[key]; });
      }
    } else {
      base.id = newId();
      base.createdAt = stamp;
      allPlaces().push(sanitizePlace(base));
    }

    closeModal('form');
    map.closePopup();
    commitChange();
    showAlert('info', '"' + name + '" 기록을 저장했습니다. (아직 브라우저에만 저장됨)', 'saved');
  }

  function confirmDelete(placeId) {
    var place = findPlace(placeId);
    if (!place) return;
    openConfirm('"' + place.name + '" 기록을 삭제할까요?\n이 동작은 되돌릴 수 없습니다.', [
      { label: '취소', variant: '' },
      {
        label: '삭제',
        variant: 'btn--danger',
        onClick: function () {
          state.data.places = allPlaces().filter(function (p) { return p.id !== placeId; });
          closeModal('form');
          map.closePopup();
          commitChange();
          showAlert('info', '기록을 삭제했습니다.', 'saved');
        }
      }
    ]);
  }

  /** Nominatim 역지오코딩. 버튼을 눌렀을 때만 1회 호출한다. */
  async function autofillCity() {
    var pending = state.pendingLocation;
    if (!pending) return;
    var note = el('pf-city-note');
    var button = el('pf-city-auto');
    note.textContent = '조회 중…';
    button.disabled = true;
    try {
      var url = 'https://nominatim.openstreetmap.org/reverse?format=jsonv2' +
        '&lat=' + encodeURIComponent(pending.lat) +
        '&lon=' + encodeURIComponent(pending.lng) +
        '&accept-language=ko';
      var res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var json = await res.json();
      var address = json.address || {};
      var city = address.city || address.town || address.village || address.county || address.state || '';
      if (city) {
        el('pf-city').value = String(city).slice(0, 60);
        note.textContent = '자동으로 채웠습니다. 필요하면 고쳐 주세요.';
      } else {
        note.textContent = '도시명을 찾지 못했습니다. 직접 입력해 주세요.';
      }
    } catch (err) {
      note.textContent = '자동 채우기에 실패했습니다. 직접 입력해 주세요.';
    } finally {
      button.disabled = false;
    }
  }

  /* ======================================================================
    11. GitHub 저장 (Contents API)
     ====================================================================== */

  function readGhConfig() {
    try {
      var raw = window.localStorage.getItem(GH_KEY);
      if (!raw) return { repo: '', branch: 'main', token: '' };
      var parsed = JSON.parse(raw);
      return {
        repo: asText(parsed.repo),
        branch: asText(parsed.branch) || 'main',
        token: asText(parsed.token)
      };
    } catch (err) {
      return { repo: '', branch: 'main', token: '' };
    }
  }

  function writeGhConfig(config) {
    try {
      window.localStorage.setItem(GH_KEY, JSON.stringify(config));
    } catch (err) {
      showAlert('error', 'GitHub 설정 저장에 실패했습니다: ' + err.message);
    }
  }

  /** UTF-8 안전 base64 인코딩 (TextEncoder → 바이트 → btoa). */
  function utf8ToBase64(text) {
    var bytes = new TextEncoder().encode(text);
    var chunk = 0x8000;
    var parts = [];
    for (var i = 0; i < bytes.length; i += chunk) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
    }
    return btoa(parts.join(''));
  }

  function base64ToUtf8(base64) {
    var binary = atob(String(base64).replace(/\s/g, ''));
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }

  function ghStatus(message) { el('gh-status').textContent = message; }

  function ghHeaders(token) {
    return {
      'Authorization': 'Bearer ' + token,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
  }

  function ghContentsUrl(config) {
    return 'https://api.github.com/repos/' + config.repo + '/contents/' + PLACES_PATH;
  }

  function validateGhConfig(config) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(config.repo)) {
      ghStatus('owner/repo 형식으로 저장소를 입력해 주세요.');
      return false;
    }
    if (!config.token) {
      ghStatus('fine-grained PAT를 입력해 주세요.');
      return false;
    }
    return true;
  }

  /** 현재 파일의 sha와 내용을 읽는다. 파일이 없으면 sha=null. */
  async function ghFetchFile(config) {
    var url = ghContentsUrl(config) + '?ref=' + encodeURIComponent(config.branch);
    var res = await fetch(url, { headers: ghHeaders(config.token), cache: 'no-store' });
    if (res.status === 404) return { sha: null, data: null };
    if (!res.ok) throw new Error('파일 조회 실패 (HTTP ' + res.status + ')');
    var json = await res.json();
    var parsed = null;
    try {
      parsed = sanitizeData(JSON.parse(base64ToUtf8(json.content || '')));
    } catch (err) {
      parsed = null;
    }
    return { sha: json.sha, data: parsed };
  }

  async function ghPut(config, sha) {
    var body = {
      message: '기록 업데이트: ' + allPlaces().length + '곳 (' + todayISO() + ')',
      content: utf8ToBase64(JSON.stringify(state.data, null, 2) + '\n'),
      branch: config.branch
    };
    if (sha) body.sha = sha;
    var res = await fetch(ghContentsUrl(config), {
      method: 'PUT',
      headers: Object.assign({ 'Content-Type': 'application/json' }, ghHeaders(config.token)),
      body: JSON.stringify(body)
    });
    return res;
  }

  async function ghCommit(force) {
    var config = readGhConfig();
    if (!validateGhConfig(config)) return;
    ghStatus('저장소 상태를 확인하는 중…');
    try {
      var current = await ghFetchFile(config);
      if (!force && current.data && current.data.updatedAt > state.data.updatedAt) {
        askRemoteNewer(current);
        return;
      }
      ghStatus('커밋 중…');
      var res = await ghPut(config, current.sha);
      if (res.status === 409 || res.status === 412) {
        askRemoteNewer(null);
        return;
      }
      if (!res.ok) {
        var detail = await res.text();
        throw new Error('HTTP ' + res.status + ' ' + detail.slice(0, 200));
      }
      state.fileUpdatedAt = state.data.updatedAt;
      state.dirty = false;
      renderDirtyBanner();
      ghStatus('저장 완료: ' + allPlaces().length + '곳을 커밋했습니다.');
    } catch (err) {
      ghStatus('저장 실패: ' + err.message);
    }
  }

  function askRemoteNewer(current) {
    ghStatus('저장소 쪽이 더 최신입니다.');
    var detail = current && current.data
      ? '\n저장소: ' + current.data.places.length + '곳 / 로컬: ' + allPlaces().length + '곳'
      : '';
    openConfirm('저장소 쪽이 더 최신입니다. 어떻게 할까요?' + detail, [
      { label: '취소', variant: '' },
      { label: '저장소에서 불러오기', variant: '', onClick: function () { ghPull(); } },
      { label: '로컬로 덮어쓰기', variant: 'btn--danger', onClick: function () { ghCommit(true); } }
    ]);
  }

  async function ghPull() {
    var config = readGhConfig();
    if (!validateGhConfig(config)) return;
    ghStatus('불러오는 중…');
    try {
      var current = await ghFetchFile(config);
      if (!current.data) {
        ghStatus('저장소에서 읽을 수 있는 기록 파일이 없습니다.');
        return;
      }
      state.data = current.data;
      state.fileUpdatedAt = current.data.updatedAt;
      state.dirty = false;
      writeLocal();
      renderDirtyBanner();
      refreshAll();
      ghStatus('저장소에서 ' + current.data.places.length + '곳을 불러왔습니다.');
    } catch (err) {
      ghStatus('불러오기 실패: ' + err.message);
    }
  }

  /* ======================================================================
    12. JSON 내보내기 / 가져오기
     ====================================================================== */

  function exportJson() {
    var text = JSON.stringify(state.data, null, 2) + '\n';
    var blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = 'places-' + todayISO() + '.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    el('io-status').textContent = '내보냈습니다: places-' + todayISO() + '.json';
  }

  /** id 기준 병합. 중복 id는 updatedAt 최신 우선. */
  function mergePlaces(incoming) {
    var byId = {};
    allPlaces().forEach(function (p) { byId[p.id] = p; });
    var added = [];
    var updated = [];
    incoming.forEach(function (p) {
      var existing = byId[p.id];
      if (!existing) {
        added.push(p);
        return;
      }
      if ((p.updatedAt || '') > (existing.updatedAt || '')) updated.push(p);
    });
    return { added: added, updated: updated };
  }

  function applyMerge(plan) {
    var updatedById = {};
    plan.updated.forEach(function (p) { updatedById[p.id] = p; });
    state.data.places = allPlaces().map(function (p) {
      return updatedById[p.id] ? updatedById[p.id] : p;
    }).concat(plan.added);
    commitChange();
  }

  function handleImportFile(file) {
    var status = el('io-status');
    var reader = new FileReader();
    reader.onerror = function () { status.textContent = '파일을 읽지 못했습니다.'; };
    reader.onload = function () {
      var parsed;
      try {
        parsed = sanitizeData(JSON.parse(String(reader.result)));
      } catch (err) {
        status.textContent = 'JSON 파싱 실패: ' + err.message;
        return;
      }
      var plan = mergePlaces(parsed.places);
      if (!plan.added.length && !plan.updated.length) {
        status.textContent = '새로 반영할 기록이 없습니다 (파일 안 ' + parsed.places.length + '곳).';
        return;
      }
      openConfirm('장소 ' + plan.added.length + '개 추가, ' + plan.updated.length + '개 갱신합니다.\n적용할까요?', [
        { label: '취소', variant: '' },
        {
          label: '적용',
          variant: 'btn--primary',
          onClick: function () {
            applyMerge(plan);
            status.textContent = '가져오기 완료: ' + plan.added.length + '개 추가, ' + plan.updated.length + '개 갱신.';
          }
        }
      ]);
    };
    reader.readAsText(file, 'utf-8');
  }

  /* ======================================================================
    13. 모달 / 설정 패널
     ====================================================================== */

  function openModal(name) { el(name + '-modal').hidden = false; }

  function closeModal(name) { el(name + '-modal').hidden = true; }

  function openConfirm(text, buttons) {
    el('confirm-text').textContent = text;
    var actions = el('confirm-actions');
    clearNode(actions);
    actions.appendChild(create('span', 'spacer'));
    buttons.forEach(function (spec) {
      var button = create('button', 'btn ' + (spec.variant || ''), spec.label);
      button.type = 'button';
      button.addEventListener('click', function () {
        closeModal('confirm');
        if (spec.onClick) spec.onClick();
      });
      actions.appendChild(button);
    });
    openModal('confirm');
  }

  function renderSettings() {
    var config = readGhConfig();
    el('gh-repo').value = config.repo;
    el('gh-branch').value = config.branch;
    el('gh-token').value = '';
    el('gh-token-state').textContent = config.token
      ? '저장된 토큰: ' + maskToken(config.token) + ' (비워 두면 그대로 사용)'
      : '저장된 토큰이 없습니다.';
    var local = readLocal();
    el('cache-state').textContent = local
      ? '로컬 캐시에 ' + local.places.length + '곳 (갱신 ' + local.updatedAt + ')'
      : '로컬 캐시가 비어 있습니다.';
    ghStatus('');
    el('io-status').textContent = '';
  }

  function maskToken(token) {
    if (token.length <= 8) return '••••';
    return token.slice(0, 4) + '••••••••' + token.slice(-4);
  }

  function saveGhSettings() {
    var typed = el('gh-token').value.trim();
    var previous = readGhConfig();
    var config = {
      repo: el('gh-repo').value.trim(),
      branch: el('gh-branch').value.trim() || 'main',
      token: typed || previous.token
    };
    writeGhConfig(config);
    renderSettings();
    ghStatus('설정을 저장했습니다.');
  }

  function clearGhToken() {
    var config = readGhConfig();
    config.token = '';
    writeGhConfig(config);
    renderSettings();
    ghStatus('저장된 토큰을 지웠습니다.');
  }

  /* ======================================================================
    14. 초기화
     ====================================================================== */

  function refreshAll() {
    state.krStatsCache = withoutRegionFilter(function () { return krRegionStats(true); });
    state.countryStatsCache = withoutRegionFilter(function () { return countryStats(true); });
    restyleBoundaries();
    renderMarkers();
    renderStats();
    renderYearOptions();
    renderRegionFilterChip();
    renderRegionTab();
    renderPlaceTab();
  }

  function setMode(mode) {
    if (!map || state.mode === mode) return;
    state.mode = mode;
    state.regionFilter = null;
    state.regionFilterKind = null;
    Array.prototype.forEach.call(document.querySelectorAll('.mode-btn'), function (btn) {
      var on = btn.dataset.mode === mode;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    map.closePopup();
    pinLayer.clearLayers();
    pinMarkers = {};
    applyMode();
    var view = mode === 'kr' ? KR_VIEW : WORLD_VIEW;
    map.setView(view.center, view.zoom);
    updateKrDetail();
    refreshAll();
  }

  function wireEvents() {
    Array.prototype.forEach.call(document.querySelectorAll('.mode-btn'), function (btn) {
      btn.addEventListener('click', function () { setMode(btn.dataset.mode); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (btn) {
      btn.addEventListener('click', function () { setTab(btn.dataset.tab); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-close]'), function (node) {
      node.addEventListener('click', function () { closeModal(node.dataset.close); });
    });

    el('btn-add').addEventListener('click', startPicking);
    el('pick-cancel').addEventListener('click', stopPicking);
    el('btn-settings').addEventListener('click', function () {
      renderSettings();
      openModal('settings');
    });

    el('panel-toggle').addEventListener('click', function () {
      var collapsed = el('layout').classList.toggle('is-collapsed');
      el('panel-toggle').textContent = collapsed ? '목록 펼치기' : '목록 접기';
      el('panel-toggle').setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      if (map) setTimeout(function () { map.invalidateSize(); }, 50);
    });

    el('f-q').addEventListener('input', debounce(function (event) {
      state.filters.q = event.target.value.trim();
      refreshAll();
    }, 200));
    el('f-rating').addEventListener('change', function (event) {
      state.filters.minRating = Number(event.target.value) || 0;
      refreshAll();
    });
    el('f-year').addEventListener('change', function (event) {
      state.filters.year = event.target.value;
      refreshAll();
    });
    el('f-by').addEventListener('change', function (event) {
      state.filters.by = event.target.value;
      refreshAll();
    });
    el('f-reset').addEventListener('click', resetFilters);
    el('region-filter-clear').addEventListener('click', function () {
      state.regionFilter = null;
      state.regionFilterKind = null;
      refreshAll();
    });
    el('region-sort').addEventListener('change', function (event) {
      state.regionSort = event.target.value;
      renderRegionTab();
    });

    el('place-form').addEventListener('submit', submitForm);
    el('pf-delete').addEventListener('click', function () {
      if (state.editingId) confirmDelete(state.editingId);
    });
    el('pf-city-auto').addEventListener('click', autofillCity);

    el('gh-save-settings').addEventListener('click', saveGhSettings);
    el('gh-clear-token').addEventListener('click', clearGhToken);
    el('gh-commit').addEventListener('click', function () { ghCommit(false); });
    el('gh-pull').addEventListener('click', function () { ghPull(); });
    el('btn-export').addEventListener('click', exportJson);
    el('import-file').addEventListener('change', function (event) {
      var file = event.target.files && event.target.files[0];
      if (file) handleImportFile(file);
      event.target.value = '';
    });
    el('btn-clear-cache').addEventListener('click', function () {
      openConfirm('로컬 캐시를 비울까요?\n브라우저에만 있던 변경은 사라지고 저장소의 파일 내용으로 돌아갑니다.', [
        { label: '취소', variant: '' },
        {
          label: '비우기',
          variant: 'btn--danger',
          onClick: function () {
            clearLocal();
            window.location.reload();
          }
        }
      ]);
    });

    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      if (state.picking) { stopPicking(); return; }
      ['form', 'settings', 'confirm'].forEach(function (name) { closeModal(name); });
    });
  }

  /** 경계 데이터에서 파생 정보를 뽑아 둔다(지역 총수는 하드코딩하지 않는다). */
  function indexBoundaries() {
    var keys = {};
    state.kr.features.forEach(function (feature) {
      var props = feature.properties;
      keys[props.key] = 1;
      if (!state.krLabelByKey[props.key]) state.krLabelByKey[props.key] = props.sgg || props.label;
    });
    state.krRegionTotal = Object.keys(keys).length;
    state.krIndex = buildGeoIndex(state.kr.features);

    // 시군구 전체 bbox (세계 모드에서 화면이 한국에 걸치는지 판정용)
    var box = null;
    state.krIndex.forEach(function (entry) {
      if (!box) { box = entry.bbox.slice(); return; }
      if (entry.bbox[0] < box[0]) box[0] = entry.bbox[0];
      if (entry.bbox[1] < box[1]) box[1] = entry.bbox[1];
      if (entry.bbox[2] > box[2]) box[2] = entry.bbox[2];
      if (entry.bbox[3] > box[3]) box[3] = entry.bbox[3];
    });
    state.krBBox = box;
    krBoundsCache = null;

    state.world.features.forEach(function (feature) {
      var props = feature.properties;
      if (!props.iso || props.iso === '-99') return;
      if (!state.countryNameByIso[props.iso]) {
        state.countryNameByIso[props.iso] = props.name_ko || props.name || props.iso;
      }
    });
    state.worldIndex = buildGeoIndex(state.world.features);
  }

  /** 파일과 로컬 캐시 중 updatedAt이 최신인 쪽을 쓴다. */
  function chooseDataSource(fileData, localData) {
    if (fileData) state.fileUpdatedAt = fileData.updatedAt;
    if (!localData) {
      state.data = fileData || { version: 1, updatedAt: nowISO(), places: [] };
      state.dirty = false;
      return;
    }
    if (!fileData || localData.updatedAt > fileData.updatedAt) {
      state.data = localData;
      state.dirty = !!fileData && localData.updatedAt > fileData.updatedAt;
      return;
    }
    state.data = fileData;
    state.dirty = false;
    writeLocal();
  }

  async function init() {
    buildKindOptions();
    buildStarInput();
    renderKindChips();
    syncKindChips();
    setTab('regions');
    wireEvents();

    var kr, world, fileData = null;
    try {
      var loaded = await Promise.all([fetchJson(KR_PATH), fetchJson(WORLD_PATH)]);
      kr = loaded[0];
      world = loaded[1];
    } catch (err) {
      showAlert('error', '경계 데이터를 불러오지 못했습니다. ' + err.message +
        ' (정적 서버로 열었는지 확인해 주세요.)');
      return;
    }
    state.kr = kr;
    state.world = world;
    indexBoundaries();

    try {
      fileData = sanitizeData(await fetchJson(PLACES_PATH));
    } catch (err) {
      showAlert('warn', '기록 파일을 불러오지 못했습니다. ' + err.message +
        ' 브라우저에 저장된 기록만 사용합니다.');
    }
    chooseDataSource(fileData, readLocal());
    renderDirtyBanner();

    initMap();
    refreshAll();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
