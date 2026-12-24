#!/usr/bin/env node
/**
 * data/places.json → D1 일회성 시딩 스크립트 (의존성 0, Node 18+)
 *
 *   TRAVEL_LOG_TOKEN='<가족 암호>' node seed.mjs --url https://travel-log-api.<계정>.workers.dev
 *
 * 옵션:
 *   --url    API 주소 (끝의 /api/places 는 붙이지 않는다)
 *   --token  가족 암호(WRITE_TOKEN). 셸 기록에 남으므로 환경변수 TRAVEL_LOG_TOKEN 으로 주는 쪽을 권한다.
 *            한글·띄어쓰기가 있어도 된다. 앱과 같은 규칙(앞뒤 공백 제거 → NFC → 퍼센트 인코딩)으로 보낸다.
 *   --file   읽을 파일 (기본: ../data/places.json)
 *   --force  서버에 이미 장소가 있어도 덮어쓴다 (기본: 중단)
 *
 * 동작: GET 으로 현재 version 을 읽고 → PUT(If-Match)으로 전체 목록을 교체한다.
 * places 가 빈 배열이어도 정상 동작한다(빈 목록으로 교체, version +1).
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

function parseArgs(argv) {
  const args = { force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force') args.force = true;
    else if (a === '--url' || a === '--token' || a === '--file') args[a.slice(2)] = argv[++i];
    else throw new Error('알 수 없는 인자: ' + a);
  }
  return args;
}

async function readJson(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { error: text.slice(0, 200) }; }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const token = args.token || process.env.TRAVEL_LOG_TOKEN;
  if (!args.url || !token) {
    console.error("사용법: TRAVEL_LOG_TOKEN='<가족 암호>' node seed.mjs --url <API> [--file <경로>] [--force]");
    process.exit(2);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const file = path.resolve(args.file || path.join(here, '..', 'data', 'places.json'));
  const endpoint = args.url.replace(/\/+$/, '') + '/api/places';

  const local = JSON.parse(await readFile(file, 'utf8'));
  if (!local || !Array.isArray(local.places)) throw new Error(file + ': places 배열이 없습니다.');
  console.log('읽음: ' + file + ' (장소 ' + local.places.length + '개)');

  // 헤더에는 한글을 그대로 실을 수 없다. 서버가 풀 수 있게 앱과 같은 규칙으로 바꿔 보낸다.
  const auth = { Authorization: 'Bearer ' + encodeURIComponent(token.trim().normalize('NFC')) };
  const getRes = await fetch(endpoint, { headers: auth });
  const current = await readJson(getRes);
  if (!getRes.ok) throw new Error('GET 실패 (HTTP ' + getRes.status + '): ' + (current.error || ''));
  console.log('서버 현재 상태: version ' + current.version + ', 장소 ' + current.places.length + '개');

  if (current.places.length > 0 && !args.force) {
    console.error('서버에 이미 장소가 있습니다. 덮어쓰려면 --force 를 붙이세요. (중단)');
    process.exit(1);
  }

  const putRes = await fetch(endpoint, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json', 'If-Match': String(current.version) },
    body: JSON.stringify({ places: local.places }),
  });
  const saved = await readJson(putRes);
  if (!putRes.ok) {
    throw new Error('PUT 실패 (HTTP ' + putRes.status + ', ' + (saved.code || '?') + '): ' + (saved.error || ''));
  }
  console.log('완료: version ' + saved.version + ', 장소 ' + saved.places.length + '개, updatedAt ' + saved.updatedAt);
}

main().catch((err) => {
  console.error('실패: ' + err.message);
  process.exit(1);
});
