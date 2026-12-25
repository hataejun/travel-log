#!/usr/bin/env node
/* ==========================================================================
   Natural Earth 도시 자료 + data/cities-extra.txt(보완 목록)
     → data/cities.json(앱이 읽는 해외 도시 목록), data/cities-major.json(지도를 확대하면 보일 주요 도시)
   사용법: node tools/build-cities.js <ne_10m_populated_places.dbf 경로>
   외부 패키지 없음. 같은 입력이면 몇 번을 돌려도 같은 결과가 나온다.

   자료 받는 곳(퍼블릭 도메인, 2.8MB): https://naciscdn.org/naturalearth/10m/cultural/ne_10m_populated_places.zip
   압축을 풀면 나오는 .dbf 하나만 쓴다. 크기가 커서 저장소에는 넣지 않는다.

   결과는 도시 하나가 배열 하나다: [번호, 나라코드, 이름, 영어 이름, 위도, 경도, 다른 이름…]
   앞에 있을수록 먼저 보여 준다(보완 목록 → 사람이 많은 도시 순). 한 나라 안에서 이름은 겹치지 않는다.
   주요 도시는 [번호, 등급]만 중요한 순으로 적는다. 등급은 자료의 SCALERANK(0 이 가장 중요)이고, 보완 목록의 * 줄로 바꾼다.
   홍콩, 싱가포르처럼 도시 이름이 나라 이름과 같아 도시가 하나도 남지 않은 나라는 번호 대신 나라코드를 적는다(나라 자체가 도시처럼 보인다).
   ========================================================================== */
'use strict';

const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, '..', 'data');
const EXTRA = path.join(DATA, 'cities-extra.txt');
const WORLD = path.join(DATA, 'world.json');
const OUT = path.join(DATA, 'cities.json');
const OUT_MAJOR = path.join(DATA, 'cities-major.json');

const HOME = 'KR';           // 국내는 시·군으로 기록하므로 뺀다
const NO_ISO = '-99';
const MAJOR_RANK = 6;        // 등급이 이 숫자 이하인 도시가 주요 도시다. 그런 도시가 없는 나라는 가장 중요한 한 곳을 이 등급으로 넣는다
const EXTRA_RANK = 5;        // 보완 목록에서 더한 여행지의 등급(* 줄로 따로 정하지 않았을 때)
const FAR_DEG = 0.5;         // 보완 목록의 위치가 그 나라 땅에서 이보다 멀면 잘못 적은 것으로 본다

function fail(message) { console.error('실패: ' + message); process.exit(1); }

/* ========== 읽기 ========== */

/** dBase 파일에서 필요한 칸만 읽는다. 글자는 UTF-8. */
function readDbf(file, wanted) {
  const buf = fs.readFileSync(file);
  const count = buf.readUInt32LE(4), head = buf.readUInt16LE(8), size = buf.readUInt16LE(10);
  const columns = [];
  let offset = 1; // 첫 바이트는 삭제 표시
  for (let at = 32; buf[at] !== 0x0d; at += 32) {
    const name = buf.toString('latin1', at, at + 11).replace(/\0.*$/, '');
    if (wanted.includes(name)) columns.push({ name: name, from: offset, to: offset + buf[at + 16] });
    offset += buf[at + 16];
  }
  if (columns.length !== wanted.length) fail('자료에 필요한 칸이 없습니다: ' + wanted.join(', '));
  return Array.from({ length: count }, (_, i) => {
    const row = {};
    columns.forEach((c) => { row[c.name] = buf.toString('utf8', head + i * size + c.from, head + i * size + c.to).replace(/\0/g, '').trim(); });
    return row;
  });
}

const splitNames = (text) => (text || '').split(',').map((s) => s.trim()).filter(Boolean);

function readExtra() {
  const add = [], edit = [], rank = [];
  fs.readFileSync(EXTRA, 'utf8').split('\n').forEach((line, i) => {
    if (!line.trim() || line.startsWith('#')) return;
    const cells = line.slice(1).split('|').map((s) => s.trim());
    const where = 'cities-extra.txt ' + (i + 1) + '번째 줄: ';
    if (line[0] === '+') {
      const [iso, name, en, lat, lng, also] = cells;
      if (!iso || !name || !en || !lat || !lng || !Number.isFinite(+lat) || !Number.isFinite(+lng)) fail(where + '빠진 칸이 있습니다.');
      add.push({ id: 'x_' + iso.toLowerCase() + '_' + en.toLowerCase().replace(/[^a-z]+/g, ''), iso: iso, name: name, en: en, lat: +lat, lng: +lng, also: splitNames(also), where: where });
    } else if (line[0] === '=') {
      const [iso, en, name, also] = cells;
      if (!iso || !en) fail(where + '빠진 칸이 있습니다.');
      edit.push({ iso: iso, en: en, name: name, also: splitNames(also), where: where });
    } else if (line[0] === '*') {
      const [iso, en, level] = cells;
      if (!iso || !/^[0-6]$/.test(level || '')) fail(where + '나라코드 | 영어 이름 | 등급(0~6) 이어야 합니다.');
      rank.push({ iso: iso, en: en, rank: +level, where: where });
    } else fail(where + '+ 나 = 나 * 로 시작해야 합니다.');
  });
  return { add: add, edit: edit, rank: rank };
}

/* ========== 이름 다듬기 ========== */

/** "오사카시", "타이난시"처럼 붙은 행정구역 이름을 뗀다. '시'까지가 본래 이름인 곳(룽시, 안시)은 그대로 둔다. */
function plainName(name, iso, en) {
  if (['JP', 'CN', 'TW', 'KP'].includes(iso)) {
    if (/시시$/.test(name)) return name.slice(0, -1);
    if (/시$/.test(name) && !(iso === 'CN' && /(xi|shi|si)$/i.test(en))) return name.replace(/ ?시$/, '');
  }
  if (iso === 'VN') return name.replace(/시$/, '');
  return name;
}

/* ========== 위치 확인 ========== */

function ringDistance(lat, lng, ring) {
  let inside = false, near = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x1, y1] = ring[j], [x2, y2] = ring[i];
    if ((y1 > lat) !== (y2 > lat) && lng < x1 + (lat - y1) / (y2 - y1) * (x2 - x1)) inside = !inside;
    const dx = x2 - x1, dy = y2 - y1, len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((lng - x1) * dx + (lat - y1) * dy) / len)) : 0;
    near = Math.min(near, Math.hypot(lng - x1 - t * dx, lat - y1 - t * dy));
  }
  return inside ? 0 : near;
}

/* ========== 만들기 ========== */

/** "이름" 또는 "이름 @번호"로 적은 도시 하나를 찾는다. 없거나 여럿이면 알리고 멈춘다. */
function pickCity(cities, line) {
  const [en, id] = line.en.split(/ *@ */); // 같은 영어 이름이 여럿이면 "Suzhou @1159149145"처럼 번호까지 적는다
  const same = cities.filter((c) => c.iso === line.iso && c.en === en && (!id || c.id === 'ne_' + id));
  if (!same.length) fail(line.where + '자료에 ' + line.iso + ' ' + line.en + ' 이 없습니다.');
  if (same.length > 1) fail(line.where + en + ' 이 여럿입니다. @번호를 붙여 고르세요: ' + same.map((c) => '@' + c.id.slice(3) + ' (' + c.lat.toFixed(2) + ', ' + c.lng.toFixed(2) + ')').join(' / '));
  return same[0];
}

/**
 * 주요 도시를 고른다. kept 는 cities.json 에 담긴 순서라, 등급이 같으면 앞의 것(보완 목록, 큰 도시)이 먼저다.
 * 도시가 하나도 없는 나라(isos 가운데)는 나라 자체를 넣는다. 등급은 영어 이름을 비운 * 줄(wholeRank), 없으면 MAJOR_RANK.
 */
function majorsOf(kept, isos, wholeRank) {
  const best = new Map();
  kept.forEach((c) => { if (!best.has(c.iso) || c.rank < best.get(c.iso).rank) best.set(c.iso, c); });
  wholeRank.forEach((rank, iso) => { if (!isos.includes(iso) || best.has(iso)) fail(iso + ' 은(는) 도시가 있는 나라거나 없는 나라입니다. * 줄에 도시의 영어 이름을 적으세요.'); });
  const whole = isos.filter((iso) => !best.has(iso)).sort().map((iso) => [iso, wholeRank.has(iso) ? wholeRank.get(iso) : MAJOR_RANK]);
  return whole.concat(kept.filter((c) => c.rank <= MAJOR_RANK || best.get(c.iso) === c).map((c) => [c.id, Math.min(c.rank, MAJOR_RANK)]))
    .sort((a, b) => a[1] - b[1]);
}

function main() {
  const src = process.argv[2];
  if (!src) fail('사용법: node tools/build-cities.js <ne_10m_populated_places.dbf 경로>');

  const rings = new Map(), countryName = new Map();
  JSON.parse(fs.readFileSync(WORLD, 'utf8')).features.forEach((f) => {
    const iso = f.properties.iso;
    if (iso === NO_ISO) return;
    const polygons = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    rings.set(iso, (rings.get(iso) || []).concat(polygons.map((p) => p[0])));
    countryName.set(iso, f.properties.name_ko);
  });

  const extra = readExtra();
  const cities = readDbf(src, ['ISO_A2', 'NAMEASCII', 'NAME_KO', 'LATITUDE', 'LONGITUDE', 'POP_MAX', 'SCALERANK', 'NE_ID'])
    .filter((r) => rings.has(r.ISO_A2) && r.ISO_A2 !== HOME && r.NAME_KO)
    .map((r) => ({
      id: 'ne_' + parseInt(r.NE_ID, 10), iso: r.ISO_A2, name: plainName(r.NAME_KO, r.ISO_A2, r.NAMEASCII), en: r.NAMEASCII,
      lat: +r.LATITUDE, lng: +r.LONGITUDE, pop: +r.POP_MAX, rank: +r.SCALERANK, also: [],
    }))
    .sort((a, b) => b.pop - a.pop || (a.id < b.id ? -1 : 1));

  const edited = new Set();
  extra.edit.forEach((e) => {
    const city = pickCity(cities, e);
    edited.add(city);
    if (e.name) city.name = e.name;
    city.also = e.also;
  });
  extra.add.forEach((c) => {
    if (!rings.has(c.iso)) fail(c.where + '경계 데이터에 없는 나라입니다: ' + c.iso);
    const far = Math.min(...rings.get(c.iso).map((ring) => ringDistance(c.lat, c.lng, ring)));
    if (far > FAR_DEG) fail(c.where + c.name + ' 위치가 ' + countryName.get(c.iso) + ' 땅에서 ' + far.toFixed(2) + '도 떨어져 있습니다.');
    const same = cities.find((x) => x.iso === c.iso && x.name === c.name);
    if (same) console.log('알림: ' + c.where + c.name + ' 은(는) 자료에도 있습니다(' + same.en + '). 보완 목록의 것을 씁니다.');
  });

  // 나라 이름과 같은 도시(싱가포르, 홍콩)는 나라로만 기록하고, 한 나라 안에서 이름이 겹치면 앞의 것(보완 목록에 적은 곳, 큰 도시)만 둔다.
  // 보완 목록에 적은 다른 이름(뉴욕의 '맨해튼')과 이름이 같은 다른 도시(캔자스의 맨해튼)도 뺀다. 그 이름은 보완 목록에 적은 곳을 가리킨다.
  const keyOf = (iso, name) => iso + '|' + name.replace(/\s+/g, '');
  const claimed = new Set([].concat(...extra.add.concat(extra.edit).map((c) => c.also.map((name) => keyOf(c.iso, name)))));
  const handmade = new Set(extra.add);
  const seen = new Set(), ids = new Set();
  let dropped = 0;
  const kept = extra.add.concat(Array.from(edited), cities.filter((c) => !edited.has(c))).filter((c) => {
    const key = keyOf(c.iso, c.name);
    const taken = claimed.has(key) && !handmade.has(c) && !edited.has(c);
    if (seen.has(key) || taken || c.name === countryName.get(c.iso)) { dropped++; return false; }
    if (ids.has(c.id)) fail('번호가 겹칩니다: ' + c.id);
    seen.add(key); ids.add(c.id);
    return true;
  });

  kept.forEach((c) => { if (handmade.has(c)) c.rank = EXTRA_RANK; });
  extra.rank.filter((line) => line.en).forEach((line) => { pickCity(kept, line).rank = line.rank; });
  const wholeRank = new Map(extra.rank.filter((line) => !line.en).map((line) => [line.iso, line.rank]));
  const majors = majorsOf(kept, Array.from(rings.keys()).filter((iso) => iso !== HOME && iso !== NO_ISO), wholeRank);

  const round = (n) => Math.round(n * 100) / 100; // 0.01도 ≈ 1km. 세계 지도의 점에는 충분하다
  const text = '[\n' + kept.map((c) => JSON.stringify([c.id, c.iso, c.name, c.en, round(c.lat), round(c.lng)].concat(c.also))).join(',\n') + '\n]\n';
  fs.writeFileSync(OUT, text);
  console.log('도시 ' + kept.length + '곳(보완 ' + extra.add.length + '곳 포함, 겹치는 이름 ' + dropped + '곳 뺌), ' + Math.round(Buffer.byteLength(text) / 1024) + 'KB → data/cities.json');
  const majorText = '[\n' + majors.map((row) => JSON.stringify(row)).join(',\n') + '\n]\n';
  fs.writeFileSync(OUT_MAJOR, majorText);
  console.log('주요 도시 ' + majors.length + '곳, ' + Math.round(Buffer.byteLength(majorText) / 1024) + 'KB → data/cities-major.json');
}

main();
