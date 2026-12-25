#!/usr/bin/env node
/* ==========================================================================
   data/kr-sgg.json(시군구 경계 250개) → data/kr-regions.json(앱이 쓰는 시·군 167곳과 독도)
   사용법: node tools/build-kr-regions.js
   외부 패키지 없음. 원본은 고치지 않으며, 몇 번을 돌려도 같은 결과가 나온다.

   원본은 도형마다 따로 단순화돼 이웃한 구의 경계가 0.05~0.4km 씩 어긋난다(틈과 겹침).
   그래서 공유 변을 지우는 대신, 합칠 구들의 변을 교차점에서 모두 쪼개 평면 그래프로 만들고
   이어진 덩어리마다 바깥 윤곽만 한 바퀴 따라간다. 안쪽 경계와 틈은 저절로 사라진다.
   도시 가장자리에서 바깥으로 트인 좁은 틈은 다리 선분을 놓아 막는다(bridges).
   좌표는 소수 4자리이므로 10000 을 곱한 정수로 계산한다(외적이 2^53 보다 작아 오차가 없다).
   ========================================================================== */
'use strict';

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'data', 'kr-sgg.json');
const OUT = path.join(__dirname, '..', 'data', 'kr-regions.json');

const GRID = 10000;          // 좌표 1도 = 10000칸(1칸 ≈ 10m)
const EXPECTED = 167;        // 시·군 수(독도는 따로 더한다)
const METRO = new Set(['서울', '부산', '대구', '인천', '광주', '대전', '울산']);
const AREA_WARN_PCT = 1;     // 합치기 전후 넓이 차이가 이보다 크면 눈에 띄게 표시
const AREA_FAIL_PCT = 3;     // 이보다 크면 실패
const GAP = 40;              // 구 사이가 이보다 좁으면(약 0.4km) 바깥으로 트인 틈도 메운다
const SAMPLE_STEP = 10;      // 틈을 찾으려고 변을 훑는 간격(칸)
const BRIDGE_OVERSHOOT = 3;  // 다리 선분을 도형 안으로 밀어 넣는 길이(칸)
const LNG_SCALE = 0.81;      // 북위 36도에서 경도 1도 ÷ 위도 1도의 실제 길이 비
const VERTEX_TOLERANCE = 1;  // 교차점을 격자에 맞추며 생기는 오차(칸)

/* ========== 지역 단위 ========== */

/** 원본 feature 하나가 어느 지역에 들어가는지. gu 는 합쳐져 사라지는 구 이름(없으면 null). */
function regionOf(p) {
  if (p.key === '경북 군위군') { // 2023년 대구 편입
    return { key: '대구 군위군', sido: '대구광역시', sido_short: '대구', label: '군위군', gu: null };
  }
  const base = { key: p.key, sido: p.sido, sido_short: p.sido_short, label: p.sgg, gu: p.gu };
  if (p.sido_short === '세종') return Object.assign(base, { key: '세종', label: '세종' });
  if (METRO.has(p.sido_short) && p.sgg.endsWith('구')) {
    return Object.assign(base, { key: p.sido_short, label: p.sido_short, gu: p.sgg });
  }
  return base;
}

/** 원본 뒤에 이름이 바뀐 구. 옛 이름과 새 이름 모두로 찾을 수 있게 함께 남긴다. */
const RENAMED_GU = { '인천 남구': '미추홀구' }; // 2018년 7월

/**
 * 원본에는 독도가 없다(경계를 단순화하며 빠졌다). 울릉군에 딸린 섬이지만 따로 기록할 수 있게 별도 지역으로 넣는다.
 * special 은 시·군이 아니라는 표시다: 앱은 시·군 수에 세지 않고, 작은 지도에서는 모양 그대로 키워 그린다.
 * 윤곽은 서도와 동도의 실제 위치와 넓이(약 0.089km², 0.073km²)에 맞춘 어림값이다.
 */
const DOKDO = {
  type: 'Feature',
  properties: { key: '경북 독도', sido: '경상북도', sido_short: '경북', label: '독도', gu: [], special: true },
  geometry: {
    type: 'MultiPolygon',
    coordinates: [
      [[[131.863, 37.2424], [131.8634, 37.241], [131.8643, 37.2404], [131.8654, 37.2405], [131.8663, 37.2412], [131.8667, 37.2423],
        [131.8659, 37.243], [131.8653, 37.2438], [131.8643, 37.2434], [131.8635, 37.2432], [131.863, 37.2424]]],
      [[[131.8678, 37.2391], [131.8683, 37.2381], [131.8693, 37.2376], [131.8702, 37.238], [131.8711, 37.2387], [131.8708, 37.2397],
        [131.8713, 37.2406], [131.8703, 37.2409], [131.8694, 37.2404], [131.8685, 37.2402], [131.8678, 37.2391]]],
    ],
  },
};

function polygonsOf(geometry) { return geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates; }

/* ========== 기하(정수 격자) ========== */

const toGrid = (pt) => [Math.round(pt[0] * GRID), Math.round(pt[1] * GRID)];
const toDegree = (pt) => [pt[0] / GRID, pt[1] / GRID];
const idOf = (pt) => pt[0] + ',' + pt[1];
const same = (a, b) => a[0] === b[0] && a[1] === b[1];
const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

/** 고리의 부호 있는 넓이(반시계 방향이 양수). 첫 점을 원점으로 삼아 큰 수의 뺄셈 오차를 피한다. */
function signedArea(ring) {
  let twice = 0;
  for (let i = 1; i < ring.length - 1; i++) twice += cross(ring[0], ring[i], ring[i + 1]);
  return twice / 2;
}

function totalArea(rings) { return rings.reduce((acc, ring) => acc + Math.abs(signedArea(ring)), 0); }

/** p 가 선분 ab 위(끝점 포함)에 있는가 */
function onSegment(p, a, b) {
  return cross(a, b, p) === 0
    && p[0] >= Math.min(a[0], b[0]) && p[0] <= Math.max(a[0], b[0])
    && p[1] >= Math.min(a[1], b[1]) && p[1] <= Math.max(a[1], b[1]);
}

function boxesApart(a, b, c, d) {
  return Math.max(a[0], b[0]) < Math.min(c[0], d[0]) || Math.max(c[0], d[0]) < Math.min(a[0], b[0])
    || Math.max(a[1], b[1]) < Math.min(c[1], d[1]) || Math.max(c[1], d[1]) < Math.min(a[1], b[1]);
}

/** 두 선분이 서로의 안쪽을 가로지르는가(끝점이 닿는 것은 제외) */
function crossesProperly(a, b, c, d) {
  const s1 = Math.sign(cross(a, b, c)), s2 = Math.sign(cross(a, b, d));
  const s3 = Math.sign(cross(c, d, a)), s4 = Math.sign(cross(c, d, b));
  return s1 * s2 < 0 && s3 * s4 < 0;
}

/** p 에서 선분 ab 까지 가장 가까운 점 */
function nearestOnSegment(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
  return [a[0] + t * dx, a[1] + t * dy];
}

function distanceToSegment(p, a, b) {
  const q = nearestOnSegment(p, a, b);
  return Math.hypot(p[0] - q[0], p[1] - q[1]);
}

function distanceToRing(p, ring) {
  let best = Infinity;
  for (let i = 0; i < ring.length - 1; i++) best = Math.min(best, distanceToSegment(p, ring[i], ring[i + 1]));
  return best;
}

/** 점과 고리의 관계: 1 안, 0 경계 위, -1 밖 */
function locate(p, ring) {
  let inside = false;
  for (let i = 0; i < ring.length - 1; i++) {
    const a = ring[i], b = ring[i + 1];
    if (onSegment(p, a, b)) return 0;
    if ((a[1] > p[1]) !== (b[1] > p[1]) && (cross(a, b, p) > 0) === (b[1] > a[1])) inside = !inside;
  }
  return inside ? 1 : -1;
}

/* ========== 합치기 ========== */

/**
 * 모든 변을 서로 만나는 점에서 쪼갠다. 교차점을 격자에 맞추면 변이 아주 조금 휘어
 * 새 교차가 생길 수 있으므로, 더 쪼갤 것이 없을 때까지 되풀이한다.
 */
function splitEdges(rings) {
  let edges = new Map();
  const add = (into, a, b) => {
    if (same(a, b)) return;
    const [p, q] = a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]) ? [a, b] : [b, a]; // 방향이 반대인 같은 변은 하나로
    into.set(idOf(p) + '|' + idOf(q), [p, q]);
  };
  rings.forEach((ring) => { for (let i = 0; i < ring.length - 1; i++) add(edges, ring[i], ring[i + 1]); });

  for (let round = 0; round < 50; round++) {
    const list = Array.from(edges.values());
    const cuts = list.map(() => []);
    let found = 0;
    const cut = (i, pt) => {
      if (!same(pt, list[i][0]) && !same(pt, list[i][1])) { cuts[i].push(pt); found++; }
    };
    for (let i = 0; i < list.length; i++) {
      const [a, b] = list[i];
      for (let j = i + 1; j < list.length; j++) {
        const [c, d] = list[j];
        if (boxesApart(a, b, c, d)) continue;
        if (onSegment(c, a, b)) cut(i, c);
        if (onSegment(d, a, b)) cut(i, d);
        if (onSegment(a, c, d)) cut(j, a);
        if (onSegment(b, c, d)) cut(j, b);
        if (crossesProperly(a, b, c, d)) {
          const t = cross(c, d, a) / (cross(c, d, a) - cross(c, d, b));
          const pt = [Math.round(a[0] + t * (b[0] - a[0])), Math.round(a[1] + t * (b[1] - a[1]))];
          cut(i, pt);
          cut(j, pt);
        }
      }
    }
    if (!found) return list;
    const next = new Map();
    list.forEach(([a, b], i) => {
      const along = (p) => (p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1]);
      const stops = [a].concat(cuts[i].sort((p, q) => along(p) - along(q)), [b]);
      for (let k = 0; k < stops.length - 1; k++) add(next, stops[k], stops[k + 1]);
    });
    edges = next;
  }
  throw new Error('변 쪼개기가 끝나지 않습니다.');
}

/** 이어진 덩어리마다 바깥 면을 따라 한 바퀴 돈 고리(반시계 방향). 한 점에서 만나는 곳은 같은 점을 두 번 지난다. */
function outerRings(edges) {
  const nodes = new Map(); // id → { pt, next: [이웃 점] }
  const node = (pt) => nodes.get(idOf(pt)) || nodes.set(idOf(pt), { pt: pt, next: [] }).get(idOf(pt));
  edges.forEach(([a, b]) => { node(a).next.push(b); node(b).next.push(a); });
  nodes.forEach((n) => n.next.sort((p, q) => Math.atan2(p[1] - n.pt[1], p[0] - n.pt[0]) - Math.atan2(q[1] - n.pt[1], q[0] - n.pt[0])));

  const seen = new Set();
  const rings = [];
  nodes.forEach((start) => {
    if (seen.has(idOf(start.pt))) return;
    const stack = [start];
    let first = start; // 덩어리에서 가장 왼쪽(같으면 아래쪽) 점은 반드시 바깥 윤곽에 있다
    seen.add(idOf(start.pt));
    while (stack.length) {
      const cur = stack.pop();
      if (cur.pt[0] < first.pt[0] || (cur.pt[0] === first.pt[0] && cur.pt[1] < first.pt[1])) first = cur;
      cur.next.forEach((pt) => { if (!seen.has(idOf(pt))) { seen.add(idOf(pt)); stack.push(nodes.get(idOf(pt))); } });
    }
    // 가장 왼쪽 점에서 가장 아래로 향하는 변으로 출발해, 매번 온 길의 바로 다음 반시계 변을 고르면 바깥을 돈다.
    const ring = [first.pt];
    let from = first.pt, to = first.next[0];
    const startTo = to;
    do {
      ring.push(to);
      const around = nodes.get(idOf(to)).next;
      const back = around.findIndex((pt) => same(pt, from));
      from = to;
      to = around[(back + 1) % around.length];
    } while (!(same(from, first.pt) && same(to, startTo)));
    rings.push(ring);
  });
  return rings;
}

/** 같은 점을 두 번 지나는 고리를 그 점에서 나눠 단순한 고리들로 만든다. 넓이가 없는 조각은 버린다. */
function toSimpleRings(ring) {
  const out = [];
  const trail = [];
  const at = new Map();
  ring.forEach((pt) => {
    const id = idOf(pt);
    if (at.has(id)) {
      const loop = trail.splice(at.get(id));
      loop.forEach((p) => at.delete(idOf(p)));
      loop.push(pt);
      if (loop.length >= 4 && signedArea(loop) !== 0) out.push(loop);
    }
    at.set(id, trail.length);
    trail.push(pt);
  });
  return out;
}

/**
 * 바깥으로 트인 틈을 막는 다리 선분. 바깥 윤곽만 따라가면 도시 가장자리에서 시작하는 틈은 그대로
 * 파고들어 구 경계선처럼 보인다. 그래서 한 구의 변을 촘촘히 훑어, 다른 구가 GAP 안에 있으면 둘을 잇는다.
 * 다리로 막힌 틈은 안쪽 면이 되어 메워진다. 끝은 도형 안으로 조금 밀어 넣어 확실히 만나게 한다.
 * outline 은 다리 없이 합친 바깥 윤곽이다. 윤곽에 드러난 변끼리만 잇는다.
 */
function bridges(parts, outline) {
  const out = [];
  const exposed = (p) => outline.some((ring) => distanceToRing(p, ring) <= 1);
  const extend = (from, to) => {
    const len = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const k = (len + BRIDGE_OVERSHOOT) / len;
    return [Math.round(from[0] + (to[0] - from[0]) * k), Math.round(from[1] + (to[1] - from[1]) * k)];
  };
  parts.forEach((ringsA, ia) => parts.forEach((ringsB, ib) => {
    if (ia === ib) return;
    ringsA.forEach((ring) => {
      for (let i = 0; i < ring.length - 1; i++) {
        const a = ring[i], b = ring[i + 1];
        const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / SAMPLE_STEP));
        for (let k = 0; k < steps; k++) {
          const p = [a[0] + (b[0] - a[0]) * k / steps, a[1] + (b[1] - a[1]) * k / steps];
          if (!exposed(p)) continue;
          let best = null, bestDist = GAP;
          ringsB.forEach((other) => {
            for (let j = 0; j < other.length - 1; j++) {
              const q = nearestOnSegment(p, other[j], other[j + 1]);
              const dist = Math.hypot((q[0] - p[0]) * LNG_SCALE, q[1] - p[1]);
              if (dist < bestDist) { best = q; bestDist = dist; }
            }
          });
          if (best && bestDist > 0 && exposed(best)) out.push([extend(best, p), extend(p, best)]);
        }
      }
    });
  }));
  return out;
}

/**
 * 쪼개며 생긴 점 가운데 앞뒤를 바로 이어도 모양이 그대로인 것을 뺀다. 원래 구의 정점은 남기고,
 * 새로 이은 변이 다른 변에 닿게 되면 빼지 않는다.
 */
function dropNeedless(ring, original) {
  const out = [ring[0]];
  let skipped = [];
  for (let i = 1; i < ring.length - 1; i++) {
    const from = out[out.length - 1], next = ring[i + 1];
    const flat = !original.has(idOf(ring[i]))
      && skipped.concat([ring[i]]).every((p) => distanceToSegment(p, from, next) <= VERTEX_TOLERANCE);
    if (flat && !ringProblem(out.concat(ring.slice(i + 1)))) skipped.push(ring[i]);
    else { out.push(ring[i]); skipped = []; }
  }
  return out.concat([ring[0]]);
}

/** 구들을 합친 바깥 고리들(넓은 것부터). parts[i] 는 구 하나의 고리 목록이다. */
function union(parts) {
  const rings = [].concat(...parts);
  const trace = (lines) => [].concat(...outerRings(splitEdges(lines)).map(toSimpleRings));
  const original = new Set([].concat(...rings).map(idOf));
  const outline = trace(rings);
  const pieces = trace(rings.concat(bridges(parts, outline))).map((ring) => dropNeedless(ring, original));
  // 다른 덩어리 안에 완전히 들어간 덩어리는 버린다(한 점에서만 닿은 조각은 남긴다).
  const kept = pieces
    .filter((ring) => !pieces.some((other) => other !== ring
      && ring.every((p) => locate(p, other) >= 0) && ring.some((p) => locate(p, other) > 0)))
    .sort((a, b) => signedArea(b) - signedArea(a) || a[0][0] - b[0][0] || a[0][1] - b[0][1]);
  return { rings: kept, areaBeforeBridges: totalArea(outline) };
}

/* ========== 검사 ========== */

/** 고리의 문제를 글로 돌려준다(없으면 빈 문자열). */
function ringProblem(ring) {
  if (ring.length < 4 || !same(ring[0], ring[ring.length - 1])) return '닫히지 않은 고리';
  if (new Set(ring.slice(1).map(idOf)).size !== ring.length - 1) return '같은 점을 두 번 지나는 고리';
  const n = ring.length - 1;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const [a, b, c, d] = [ring[i], ring[i + 1], ring[j], ring[j + 1]];
      if (boxesApart(a, b, c, d)) continue;
      const touches = (j !== i + 1 && (onSegment(c, a, b) || onSegment(b, c, d)))
        || (!(i === 0 && j === n - 1) && (onSegment(d, a, b) || onSegment(a, c, d)));
      if (touches || crossesProperly(a, b, c, d)) return '스스로 교차하는 고리(' + toDegree(a) + ' 부근)';
    }
  }
  return '';
}

/** 서로 다른 두 고리의 변이 가로지르는가 */
function ringsCross(r1, r2) {
  for (let i = 0; i < r1.length - 1; i++) {
    for (let j = 0; j < r2.length - 1; j++) if (crossesProperly(r1[i], r1[i + 1], r2[j], r2[j + 1])) return true;
  }
  return false;
}

/** 합친 지역 하나를 검사해 문제 목록과 넓이 변화를 돌려준다. */
function inspect(merged) {
  const { parts, rings, areaBeforeBridges } = merged;
  const problems = rings.map(ringProblem).filter(Boolean);
  if (rings.some((r, i) => rings.slice(i + 1).some((other) => ringsCross(r, other)))) problems.push('조각끼리 교차');
  const lost = [].concat(...[].concat(...parts))
    .filter((p) => !rings.some((ring) => locate(p, ring) >= 0 || distanceToRing(p, ring) <= VERTEX_TOLERANCE));
  if (lost.length) problems.push('도형 밖으로 나간 원래 정점 ' + lost.length + '개(' + toDegree(lost[0]) + ' 등)');
  const before = totalArea([].concat(...parts));
  const pct = (area) => (area / before - 1) * 100;
  const total = pct(totalArea(rings));
  if (Math.abs(total) > AREA_FAIL_PCT) problems.push('넓이 차이 ' + total.toFixed(2) + '%');
  return { problems: problems, total: total, seams: pct(areaBeforeBridges), bridged: total - pct(areaBeforeBridges) };
}

/* ========== 실행 ========== */

function main() {
  const source = JSON.parse(fs.readFileSync(SRC, 'utf8'));
  const groups = new Map(); // key → { info, features, gu }
  source.features.forEach((feature) => {
    const info = regionOf(feature.properties);
    if (!groups.has(info.key)) groups.set(info.key, { info: info, features: [], gu: [] });
    groups.get(info.key).features.push(feature);
    if (info.gu) groups.get(info.key).gu.push(info.gu);
    const renamed = RENAMED_GU[feature.properties.key];
    if (renamed) groups.get(info.key).gu.push(renamed);
  });

  const errors = [];
  const report = [];
  const features = Array.from(groups.values(), ({ info, features: members, gu }) => {
    let geometry = members[0].geometry; // 하나짜리 지역은 도형을 그대로 둔다(구멍 포함)
    if (members.length > 1) {
      if (members.some((f) => polygonsOf(f.geometry).some((polygon) => polygon.length > 1))) {
        throw new Error(info.key + ': 구멍이 있는 구는 합칠 수 없습니다.'); // 지금 원본에는 없다
      }
      const parts = members.map((f) => polygonsOf(f.geometry).map((polygon) => polygon[0].map(toGrid)));
      const merged = Object.assign({ parts: parts }, union(parts));
      const result = inspect(merged);
      result.problems.forEach((text) => errors.push(info.key + ': ' + text));
      report.push(Object.assign({ key: info.key, count: members.length, pieces: merged.rings.length }, result));
      const polygons = merged.rings.map((ring) => [ring.map(toDegree)]);
      geometry = polygons.length === 1
        ? { type: 'Polygon', coordinates: polygons[0] }
        : { type: 'MultiPolygon', coordinates: polygons };
    }
    polygonsOf(geometry).forEach((polygon) => polygon.forEach((ring) => {
      if (ring.length < 4 || idOf(ring[0]) !== idOf(ring[ring.length - 1])) errors.push(info.key + ': 닫히지 않은 고리');
    }));
    return {
      type: 'Feature',
      properties: { key: info.key, sido: info.sido, sido_short: info.sido_short, label: info.label, gu: gu },
      geometry: geometry,
    };
  });

  if (features.length !== EXPECTED) errors.push('지역 수가 ' + features.length + '곳입니다(기대값 ' + EXPECTED + ').');
  features.push(DOKDO);
  DOKDO.geometry.coordinates.map((polygon) => ringProblem(polygon[0].map(toGrid))).filter(Boolean).forEach((text) => errors.push('독도: ' + text));
  if (new Set(features.map((f) => f.properties.key)).size !== features.length) errors.push('key 가 겹칩니다.');

  console.log('합친 지역의 넓이 변화(원래 구 넓이 합 대비): 전체 = 구 사이 겹침·안쪽 틈 + 바깥으로 트인 틈 메움');
  report.sort((a, b) => Math.abs(b.total) - Math.abs(a.total)).forEach((r) => {
    const signed = (v) => (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
    console.log('  ' + (Math.abs(r.total) > AREA_WARN_PCT ? '! ' : '  ') + signed(r.total) + ' = ' + signed(r.seams) + ' ' + signed(r.bridged)
      + '  ' + r.key + ' (구 ' + r.count + '개 → 조각 ' + r.pieces + '개)');
  });
  if (errors.length) {
    console.error('검사 실패 ' + errors.length + '건, 파일을 쓰지 않았습니다.\n  ' + errors.join('\n  '));
    process.exit(1);
  }
  // 한 줄에 지역 하나씩 써서 바뀐 곳을 비교하기 쉽게 한다.
  fs.writeFileSync(OUT, '{"type":"FeatureCollection","features":[\n' + features.map((f) => JSON.stringify(f)).join(',\n') + '\n]}\n');
  console.log('검사 통과: 시·군 ' + (features.length - 1) + '곳과 독도(합친 곳 ' + report.length + ') → ' + path.relative(process.cwd(), OUT));
}

main();
