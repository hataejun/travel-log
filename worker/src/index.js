/**
 * travel-log-api — Cloudflare Workers + D1 저장 API (의존성 0)
 *
 * 모든 요청(OPTIONS 제외)은 가족 암호가 있어야 한다: Authorization: Bearer <암호>
 * 암호는 한글도 쓸 수 있도록 "앞뒤 공백 제거 → NFC → 퍼센트 인코딩"해서 보낸다(encodeURIComponent).
 *
 *   GET    /api/places       → { version, updatedAt, places:[...] }   (data/places.json 과 같은 모양)
 *   PUT    /api/places       → 전체 목록 교체. If-Match: <version> 필수. 불일치 시 409
 *   POST   /api/places       → 장소 1개 upsert (If-Match 는 선택)
 *   DELETE /api/places/:id   → 장소 1개 삭제 (If-Match 는 선택)
 *
 * 사진(Workers KV). PUBLIC_READ 가 "true" 여도 사진 경로는 언제나 가족 암호가 필요하다.
 *   PUT    /api/photos/:id/:size  → 사진 파일 1개 올리기. size 는 full(긴 쪽 1600) | thumb(목록용). 본문은 JPEG 바이트
 *   GET    /api/photos/:id/:size  → 사진 파일 받기(image/jpeg)
 *   DELETE /api/photos/:id        → 사진 1장(두 크기)을 지운다. 기록이 쓰고 있으면 409
 *   GET    /api/photos            → 쓰는 용량과, 오래된 쓰이지 않는 사진의 수·용량
 *   POST   /api/photos/cleanup    → 오래된 쓰이지 않는 사진을 지운다(한 번에 50장까지)
 *   KV 의 무료 한도(하루 쓰기·지우기 각 1,000번 등)에 걸리면 503 과 code(photo_daily_limit 등)로 답한다. 요금은 나오지 않는다.
 *
 * 바인딩/환경:
 *   DB               D1 데이터베이스 (schema.sql)
 *   WRITE_TOKEN      secret. 가족 암호(이름은 예전 그대로). 읽기·쓰기 요청의 Bearer 값과 비교한다.
 *                    없으면 읽기와 쓰기를 모두 거부한다(503).
 *   ALLOWED_ORIGINS  쉼표 구분 origin 목록. 정확히 일치하는 origin 만 CORS 허용
 *   PUBLIC_READ      정확히 "true" 일 때만 GET 을 암호 없이 연다. 없거나 다른 값이면 비공개(기본).
 *   PHOTOS           (선택) Workers KV 네임스페이스. 없으면 사진 경로만 503 이고 나머지는 그대로 동작한다.
 *                    KV 에는 공개 주소가 없다 — 사진은 이 Worker 를 거쳐서만 나간다.
 *   PHOTO_LIMIT_BYTES (선택) 사진 전체 용량 상한을 더 낮출 때만 쓴다(바이트). 900MB 보다 크게는 못 한다.
 *   AUTH_LIMITER     (선택) rate limiting 바인딩. 틀린 암호를 되풀이해 보내는 주소를 잠시 막는다.
 *                    바인딩이 없거나 실패해도 인증은 그대로 동작한다.
 */

const MAX_PLACES = 5000;              // 전체 장소 개수 상한
const MAX_PLACE_BYTES = 16 * 1024;    // 장소 1개 직렬화 크기 상한
const MAX_BODY_BYTES = 8 * 1024 * 1024; // 요청 본문 전체 상한
const MAX_ID_LENGTH = 200;
// D1 은 바인딩 문자열 1개가 2MB 를 넘을 수 없다. 여유를 두고 잘라 넣는다.
const INSERT_CHUNK_BYTES = 900 * 1024;

// 암호 추측 막기: 한 주소에서 틀린 암호를 이 횟수까지는 401 로 답하고, 넘으면 그 주소를 잠시 막는다(429).
// wrangler.toml 의 [[ratelimits]] 값과 맞춰 둔다.
const AUTH_FAIL_LIMIT = 10;
const AUTH_WINDOW_SECONDS = 60;
const MAX_AUTH_HEADER_LENGTH = 2048;  // 이보다 긴 Authorization 값은 풀어 보지 않고 거절한다
const MAX_TRACKED_CLIENTS = 5000;     // 실패를 기억해 두는 주소 수의 상한(메모리)

// 사진. 번호는 앱이 만든다(f_ 로 시작). 이 모양이 아니면 받지 않으므로 경로를 조작할 수 없다.
const PHOTO_ID_RE = /^f_[a-z0-9_]{6,60}$/;
const PHOTO_MAX_BYTES = { full: 3 * 1024 * 1024, thumb: 400 * 1024 }; // 크기별 파일 1개의 상한
const PHOTO_TOTAL_BYTES = 900 * 1000 * 1000; // 전체 용량 상한(KV 무료 1GB 안쪽). 넘으면 올리기를 거절한다
const PHOTO_ORPHAN_DAYS = 7;       // 올린 지 이만큼 지났고 어느 기록도 쓰지 않는 사진만 정리 대상이다
// 정리 한 번에 지우는 사진 수. 사진 1장 = KV 지우기 2번이라 한 번에 100번까지다
// (KV 무료: 요청 1건에 1,000번, 하루에 1,000번 — 하루에 500장까지 지울 수 있다).
const PHOTO_CLEANUP_BATCH = 50;
const PHOTO_DELETE_MAX_FAILS = 3;  // KV 지우기가 이만큼 실패하면 그 요청에서는 더 시도하지 않는다
const PHOTO_RACE_MARK = ' upload-race'; // 올리기와 지우기가 겹쳤을 때 남기는 지움 표시의 꼬리(지우던 쪽의 표시 값과 달라야 한다)

const ALLOW_METHODS = 'GET, PUT, POST, DELETE, OPTIONS';
const ALLOW_HEADERS = 'authorization, content-type, if-match';

const encoder = new TextEncoder();

class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra || null; // { body?: object, headers?: object }
  }
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    try {
      return await handle(request, env, cors);
    } catch (err) {
      if (err instanceof HttpError) {
        const body = Object.assign({ error: err.message, code: err.code }, err.extra && err.extra.body);
        return json(err.status, body, cors, err.extra && err.extra.headers);
      }
      // 내부 에러(D1 문구, 스택)는 로그에만 남기고 클라이언트에는 노출하지 않는다.
      console.error('unhandled error:', err && err.stack ? err.stack : err);
      return json(500, { error: '서버 내부 오류가 발생했습니다.', code: 'internal_error' }, cors);
    }
  },
};

/* ------------------------------------------------------------------ 라우팅 */

async function handle(request, env, cors) {
  const url = new URL(request.url);
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
  const method = request.method.toUpperCase();

  const route = matchRoute(path);
  if (!route) throw new HttpError(404, 'not_found', '존재하지 않는 경로입니다.');

  const allowed = route.methods.concat(['OPTIONS']);
  if (allowed.indexOf(method) === -1) {
    throw new HttpError(405, 'method_not_allowed', '허용되지 않는 메서드입니다.', {
      headers: { Allow: allowed.join(', ') },
    });
  }

  // 브라우저가 보낸 요청(Origin 헤더 있음)인데 허용 목록에 없으면 거부한다.
  // Origin 이 없는 요청(curl, seed.mjs)은 CORS 대상이 아니므로 통과 — 읽기와 쓰기는 어차피 가족 암호가 막는다.
  const origin = request.headers.get('Origin');
  if (origin && !cors['Access-Control-Allow-Origin']) {
    throw new HttpError(403, 'origin_not_allowed', '허용되지 않은 origin 입니다.');
  }

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: Object.assign({ Allow: allowed.join(', ') }, cors) });
  }

  // 기록(409 응답에 실리는 최신 문서 포함)은 여기를 통과한 요청에만 나간다.
  // 안전한 쪽이 기본이다: PUBLIC_READ 가 정확히 "true" 일 때만 GET 을 암호 없이 연다.
  // 사진은 PUBLIC_READ 와 상관없이 언제나 암호가 필요하다(아이 얼굴이 나올 수 있다).
  const secret = familySecret(env);
  if (route.photo || method !== 'GET' || env.PUBLIC_READ !== 'true') {
    await requireAuth(request, env, secret);
  }

  // 여기부터는 암호가 확인된 요청이다. 사진 번호 검사와 "있다/없다" 응답도 인증 뒤에만 나간다.
  if (route.photo) return handlePhoto(route, method, request, env, cors);

  if (method === 'GET') return getPlaces(env, cors);
  if (method === 'PUT') return putPlaces(request, env, cors);
  if (method === 'POST') return upsertPlace(request, env, cors);
  return deletePlace(request, env, cors, route.placeId);
}

/** 경로 → { methods, ... }. 모르는 경로는 null. 사진 경로의 번호는 여기서 풀지 않고(퍼센트 인코딩 그대로) 인증 뒤에 검사한다. */
function matchRoute(path) {
  if (path === '/api/places') return { methods: ['GET', 'PUT', 'POST'] };
  if (path.startsWith('/api/places/') && path.indexOf('/', '/api/places/'.length) === -1) {
    let placeId;
    try {
      placeId = decodeURIComponent(path.slice('/api/places/'.length));
    } catch (e) {
      throw new HttpError(400, 'invalid_id', 'id 를 해석할 수 없습니다.');
    }
    return { methods: ['DELETE'], placeId: placeId };
  }
  if (path === '/api/photos') return { photo: 'usage', methods: ['GET'] };
  if (path === '/api/photos/cleanup') return { photo: 'cleanup', methods: ['POST'] };
  if (path.startsWith('/api/photos/')) {
    const parts = path.slice('/api/photos/'.length).split('/');
    if (parts.length === 1) return { photo: 'item', methods: ['DELETE'], id: parts[0] };
    if (parts.length === 2) return { photo: 'file', methods: ['GET', 'PUT'], id: parts[0], size: parts[1] };
  }
  return null;
}

/* ------------------------------------------------------------------ 핸들러 */

async function getPlaces(env, cors) {
  const doc = await readDocument(env);
  // 앱은 이 값이 true 일 때만 사진 넣기를 보여 준다. KV 가 묶여 있고 사진 목록 테이블(schema.sql)도 있어야 한다.
  doc.photosEnabled = hasPhotoStore(env) && (await hasPhotoTable(env));
  return documentResponse(200, doc, cors);
}

async function putPlaces(request, env, cors) {
  const expected = requireIfMatch(request);
  const body = await readJsonBody(request);
  if (!body || typeof body !== 'object' || !Array.isArray(body.places)) {
    throw new HttpError(400, 'invalid_body', '본문은 { "places": [...] } 형태여야 합니다.');
  }
  const places = body.places;
  if (places.length > MAX_PLACES) {
    throw new HttpError(413, 'too_many_places', '장소는 최대 ' + MAX_PLACES + '개까지 저장할 수 있습니다.');
  }

  const seen = new Set();
  const serialized = [];
  for (let i = 0; i < places.length; i++) {
    const text = validatePlace(places[i], 'places[' + i + ']');
    if (seen.has(places[i].id)) {
      throw new HttpError(400, 'duplicate_id', 'places[' + i + ']: id 가 중복됩니다.');
    }
    seen.add(places[i].id);
    serialized.push(text);
  }

  const now = new Date().toISOString();
  const db = env.DB;
  // 장소 수만큼 INSERT 문을 만들지 않고, JSON 배열을 json_each 로 풀어 한 문장에 넣는다.
  // (무료 플랜은 요청 1건당 D1 쿼리 50개 제한이 있어 장소별 INSERT 는 금방 한도를 넘는다.)
  const statements = [versionGuard(db, expected), db.prepare('DELETE FROM places')];
  for (const chunk of chunkJsonArrays(serialized)) {
    statements.push(
      db
        .prepare(
          "INSERT INTO places (id, data, updated_at) SELECT json_extract(value, '$.id'), value, ?2 FROM json_each(?1)"
        )
        .bind(chunk, now)
    );
  }
  statements.push(bumpVersion(db, now));

  await runGuardedBatch(env, statements, expected);
  // 방금 쓴 내용을 다시 읽어 돌려준다(직후에 다른 기기가 또 썼다면 그 최신 상태가 나간다).
  return documentResponse(200, await readDocument(env), cors);
}

async function upsertPlace(request, env, cors) {
  const expected = optionalIfMatch(request);
  const place = await readJsonBody(request);
  const text = validatePlace(place, 'place');

  const db = env.DB;
  const existing = await db.prepare('SELECT 1 AS x FROM places WHERE id = ?1').bind(place.id).first();
  if (!existing) {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM places').first();
    if (row && row.n >= MAX_PLACES) {
      throw new HttpError(413, 'too_many_places', '장소는 최대 ' + MAX_PLACES + '개까지 저장할 수 있습니다.');
    }
  }

  const now = new Date().toISOString();
  const statements = [];
  if (expected !== null) statements.push(versionGuard(db, expected));
  // 이 저장으로 기록에 새로 들어오는 사진은 서버에 살아 있어야 한다(사진 지우기와 겹쳐도 없는 사진을 가리키지 않게).
  const photoIds = hasPhotoStore(env) ? photoIdsOf(place) : [];
  if (photoIds.length) statements.push(photoGuard(db, place.id, photoIds));
  statements.push(
    db
      .prepare(
        'INSERT INTO places (id, data, updated_at) VALUES (?1, ?2, ?3) ' +
          'ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'
      )
      .bind(place.id, text, now)
  );
  statements.push(bumpVersion(db, now));
  statements.push(db.prepare('SELECT k, v FROM meta'));

  let results;
  try {
    results = await runGuardedBatch(env, statements, expected);
  } catch (err) {
    // version 불일치(409)가 먼저다. 그게 아니면 사진 가드에 걸렸는지 실제로 다시 읽어 판정한다.
    if (err instanceof HttpError || !photoIds.length) throw err;
    const missing = await missingPhotos(env, place.id, photoIds);
    if (!missing.length) throw err;
    throw new HttpError(422, 'photo_missing', '기록에 넣은 사진 중 서버에 없는 것이 있습니다. 다른 기기에서 지웠을 수 있습니다.', {
      body: { missing: missing },
    });
  }
  const meta = metaFromRows(results[results.length - 1].results);
  return json(
    existing ? 200 : 201,
    { version: meta.version, updatedAt: meta.updatedAt, place: place },
    cors,
    { ETag: etag(meta.version) }
  );
}

async function deletePlace(request, env, cors, id) {
  const expected = optionalIfMatch(request);
  if (!id || id.length > MAX_ID_LENGTH) {
    throw new HttpError(400, 'invalid_id', 'id 는 1~' + MAX_ID_LENGTH + '자 문자열이어야 합니다.');
  }
  const db = env.DB;
  const existing = await db.prepare('SELECT 1 AS x FROM places WHERE id = ?1').bind(id).first();
  if (!existing) throw new HttpError(404, 'place_not_found', '해당 id 의 장소가 없습니다.');

  const now = new Date().toISOString();
  const statements = [];
  if (expected !== null) statements.push(versionGuard(db, expected));
  statements.push(db.prepare('DELETE FROM places WHERE id = ?1').bind(id));
  statements.push(bumpVersion(db, now));
  statements.push(db.prepare('SELECT k, v FROM meta'));

  const results = await runGuardedBatch(env, statements, expected);
  const meta = metaFromRows(results[results.length - 1].results);
  return json(200, { version: meta.version, updatedAt: meta.updatedAt, deleted: id }, cors, {
    ETag: etag(meta.version),
  });
}

/* ------------------------------------------------------------------ 사진 (Workers KV + D1 photo_files) */

/**
 * 사진 파일은 Workers KV 에, 그 목록(번호·크기·내용 지문·올린 때)은 D1 의 photo_files 에 둔다.
 * KV 는 무료 한도를 넘으면 과금되지 않고 그 종류의 호출이 실패할 뿐이라, 요금이 나올 길이 없다.
 * "있다/없다/지워도 된다"는 판단은 모두 D1 이 한다(D1 은 쓰자마자 읽힌다). KV 는 파일 내용만 들고 있다 —
 * KV 는 바꾼 내용이 다른 지역에 보이기까지 1분쯤 걸릴 수 있어서 판단의 근거로 쓰지 않는다.
 * 지켜야 할 순서:
 *   올리기  D1 에 행을 먼저 넣고(용량 상한과 덮어쓰기 금지를 이 한 문장이 판정한다) 그다음 KV 에 넣는다.
 *           → photo_files 는 언제나 KV 에 있는 것을 모두 담는다(용량을 적게 세지 않고, 정리가 놓치는 파일이 없다).
 *           KV 에 넣은 뒤 행이 그대로인지 한 번 더 본다. 그 사이 지우기가 끼어들었으면 "지우는 중" 행을 남겨
 *           방금 넣은 파일이 목록에서 빠지지 않게 한다(putPhoto 의 설명 참고).
 *   지우기  D1 에서 "어느 기록도 쓰지 않을 때만" 지움 표시(deleted_at)를 하고 → KV 에서 파일을 하나씩 지우고
 *           → KV 에서 지우는 데 성공한 파일의 행만 지운다. 실패한 파일은 지움 표시가 남아 다음 지우기·정리 때 다시 지운다.
 *           기록 저장(POST)은 새로 넣는 사진이 살아 있는지를 같은 D1 트랜잭션에서 확인한다(photoGuard).
 *           D1 이 한 번에 하나씩 쓰므로, "쓰는지 확인"과 "기록 저장"이 엇갈려 기록이 지워진 사진을 가리키는 일이 없다.
 */

function hasPhotoStore(env) {
  // getWithMetadata 는 KV 에만 있다. 다른 종류의 저장소가 PHOTOS 로 묶여 있으면 사진을 꺼 둔다.
  return !!env.PHOTOS && typeof env.PHOTOS.get === 'function' && typeof env.PHOTOS.getWithMetadata === 'function';
}

async function hasPhotoTable(env) {
  const row = await env.DB.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'photo_files'").first();
  return !!row;
}

function photoKey(id, size) {
  return 'photos/' + id + '/' + size + '.jpg';
}

/** 기록 속에서 사진 번호를 찾을 때 쓰는 글자: JSON 안의 "f_…" (따옴표 포함) */
function quotedId(id) {
  return '"' + id + '"';
}

/** 전체 용량 상한. PHOTO_LIMIT_BYTES 로는 낮출 수만 있다. */
function photoLimit(env) {
  const custom = Number(env.PHOTO_LIMIT_BYTES);
  return Number.isFinite(custom) && custom > 0 ? Math.min(custom, PHOTO_TOTAL_BYTES) : PHOTO_TOTAL_BYTES;
}

/* ---------- KV 호출이 실패했을 때 ---------- */

const KV_LIMIT_RESET = '한국 시간 오전 9시';
const KV_FAILURE_TEXT = {
  put: {
    daily: '오늘 올릴 수 있는 사진 수(무료 한도)를 다 썼습니다. ' + KV_LIMIT_RESET + '가 지난 뒤에 다시 올려 주세요. 새로 넣은 사진을 빼면 기록은 지금도 저장됩니다.',
    busy: '같은 사진을 너무 빨리 다시 올렸습니다. 조금 뒤에 다시 시도해 주세요. 계속 안 되면 오늘 올릴 수 있는 한도를 다 쓴 것일 수 있습니다(' + KV_LIMIT_RESET + '에 풀립니다).',
    unknown: '사진 저장소에 사진을 넣지 못했습니다. 조금 뒤에 다시 시도해 주세요. 계속 안 되면 오늘 올릴 수 있는 한도를 다 쓴 것일 수 있습니다(' + KV_LIMIT_RESET + '에 풀립니다).',
  },
  delete: {
    daily: '오늘 지울 수 있는 사진 수(무료 한도)를 다 썼습니다. ' + KV_LIMIT_RESET + '가 지난 뒤에 다시 시도해 주세요.',
    busy: '사진 저장소가 잠시 바쁩니다. 조금 뒤에 다시 시도해 주세요. 계속 안 되면 오늘 지울 수 있는 한도를 다 쓴 것일 수 있습니다(' + KV_LIMIT_RESET + '에 풀립니다).',
    unknown: '사진 저장소에서 사진을 지우지 못했습니다. 조금 뒤에 다시 시도해 주세요. 계속 안 되면 오늘 지울 수 있는 한도를 다 쓴 것일 수 있습니다(' + KV_LIMIT_RESET + '에 풀립니다).',
  },
  get: {
    daily: '오늘 사진을 받을 수 있는 횟수(무료 한도)를 다 썼습니다. ' + KV_LIMIT_RESET + '가 지난 뒤에 다시 보입니다.',
    busy: '사진 저장소가 잠시 바쁩니다. 조금 뒤에 다시 시도해 주세요.',
    unknown: '사진 저장소에서 사진을 받지 못했습니다. 조금 뒤에 다시 시도해 주세요.',
  },
};
const KV_FAILURE_CODE = { daily: 'photo_daily_limit', busy: 'photo_busy', unknown: 'photo_store_unavailable' };

/**
 * KV 가 던진 오류의 종류: daily(하루 한도를 다 씀) | busy(같은 키를 1초에 두 번 이상 씀 등, 429) | unknown.
 * 문구로 가르지만 문구에 기대지는 않는다 — 어느 쪽인지 모르면 unknown 이고, 그때도 "잠시 뒤 다시"로 답한다(500 이 아니다).
 */
function kvFailureKind(err) {
  const text = String((err && err.message) || err || '').toLowerCase();
  if (/limit exceeded|exceeded[^.]*limit|for the day|daily|quota/.test(text)) return 'daily';
  if (/\b429\b|too many requests|rate limit/.test(text)) return 'busy';
  return 'unknown';
}

/** 다음 00:00 UTC(= 한국 시간 오전 9시, KV 하루 한도가 풀리는 때)까지 남은 초 */
function secondsToKvReset() {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

function kvRetryAfter(kind) {
  return kind === 'daily' ? secondsToKvReset() : kind === 'busy' ? 2 : 10;
}

/**
 * KV 호출(op: put | delete | get) 실패를 응답으로 바꾼다. 셋 다 503 + Retry-After 이고 code 로 가른다.
 * 로그에는 어느 호출이 어떤 종류로 실패했는지만 남긴다(KV 가 준 문구에는 사진 내용이 없다. 길이는 자른다).
 */
function kvFailure(op, err) {
  const kind = kvFailureKind(err);
  console.error('KV ' + op + ' 실패(' + kind + '):', String((err && err.message) || err || '').slice(0, 200));
  return new HttpError(503, KV_FAILURE_CODE[kind], KV_FAILURE_TEXT[op][kind], {
    headers: { 'Retry-After': String(kvRetryAfter(kind)) },
  });
}

async function handlePhoto(route, method, request, env, cors) {
  if (!hasPhotoStore(env)) {
    throw new HttpError(503, 'photos_disabled', '이 서버에는 사진 저장 공간이 연결되어 있지 않습니다.');
  }
  if (route.id !== undefined && !PHOTO_ID_RE.test(route.id)) {
    throw new HttpError(400, 'invalid_photo_id', '사진 번호가 올바르지 않습니다.');
  }
  if (route.size !== undefined && !Object.prototype.hasOwnProperty.call(PHOTO_MAX_BYTES, route.size)) {
    throw new HttpError(400, 'invalid_photo_size', '사진 크기는 full 또는 thumb 이어야 합니다.');
  }
  try {
    if (route.photo === 'usage') return await photoUsage(env, cors);
    if (route.photo === 'cleanup') return await cleanupPhotos(env, cors);
    if (route.photo === 'item') return await deletePhoto(env, cors, route.id);
    if (method === 'PUT') return await putPhoto(request, env, cors, route.id, route.size);
    return await getPhoto(env, cors, route.id, route.size);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (!(await hasPhotoTable(env))) {
      throw new HttpError(503, 'photos_not_ready', '사진 목록 테이블이 없습니다. schema.sql 을 적용해 주세요.');
    }
    throw err;
  }
}

async function putPhoto(request, env, cors, id, size) {
  const max = PHOTO_MAX_BYTES[size];
  const tooLarge = () => new HttpError(413, 'photo_too_large', '사진 파일이 너무 큽니다(' + Math.round(max / 1024) + 'KB 까지).');
  if (Number(request.headers.get('Content-Length')) > max) throw tooLarge();
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > max) throw tooLarge();
  // 확장자나 Content-Type 이 아니라 실제 내용의 앞부분으로 JPEG 인지 본다.
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    throw new HttpError(415, 'not_jpeg', 'JPEG 사진만 올릴 수 있습니다.');
  }
  // 앱은 사진을 다시 그려 올리므로 촬영 위치가 남지 않는다. 그래도 위치 정보가 든 파일이 오면 받지 않는다.
  if (jpegHasLocation(bytes)) {
    throw new HttpError(400, 'photo_has_location', '촬영 위치 정보가 들어 있는 사진은 받지 않습니다.');
  }
  const sha = await sha256Hex(bytes);
  const now = new Date().toISOString();
  const db = env.DB;
  const exists = () => new HttpError(409, 'photo_exists', '같은 번호의 다른 사진이 이미 있습니다.');

  // 한 문장으로: 전체 용량이 상한 안쪽일 때만, 같은 번호·크기가 아직 없을 때만, 그 번호를 지우는 중이 아닐 때만 행을 넣는다.
  const inserted = await db
    .prepare(
      'INSERT INTO photo_files (id, size, bytes, sha256, created_at) ' +
        'SELECT ?1, ?2, ?3, ?4, ?5 WHERE (SELECT COALESCE(SUM(bytes), 0) FROM photo_files) + ?3 <= ?6 ' +
        'AND NOT EXISTS (SELECT 1 FROM photo_files WHERE id = ?1 AND deleted_at IS NOT NULL) ' +
        'ON CONFLICT(id, size) DO NOTHING'
    )
    .bind(id, size, bytes.length, sha, now, photoLimit(env))
    .run();
  const isNew = inserted.meta.changes > 0;
  if (!isNew) {
    const row = await db
      .prepare(
        'SELECT (SELECT sha256 FROM photo_files WHERE id = ?1 AND size = ?2) AS sha256, ' +
          '(SELECT COUNT(*) FROM photo_files WHERE id = ?1 AND deleted_at IS NOT NULL) AS dying'
      )
      .bind(id, size)
      .first();
    // 지우는 중인 번호(한쪽 크기만 지워진 경우 포함)에는 올리지 못한다.
    if (row && row.dying) throw exists();
    if (!row || !row.sha256) {
      throw new HttpError(507, 'photo_storage_full', '사진 저장 공간이 가득 찼습니다. 설정에서 쓰이지 않는 사진을 정리하거나, 사진이 있는 기록을 지운 뒤 다시 올려 주세요.');
    }
    // 이미 있는 번호: 같은 내용을 다시 보낸 것(끊긴 뒤의 재시도)만 받아 주고, 다른 내용으로는 덮어쓰지 않는다.
    if (row.sha256 !== sha) throw exists();
  }
  // KV 에 넣는다. 종류(image/jpeg)는 저장하지 않는다 — 내보낼 때 서버가 정한다.
  // 실패하면(하루 쓰기 한도, 같은 키 1초 1번 제한, 그 밖의 오류) 행은 그대로 둔다: 실제로는 들어갔을 수도 있기 때문이다.
  // 같은 내용을 다시 올리면 채워지고, 아니면 올린 지 7일 뒤 정리 대상이 된다.
  try {
    await env.PHOTOS.put(photoKey(id, size), bytes, { metadata: { bytes: bytes.length, sha256: sha } });
  } catch (err) {
    throw kvFailure('put', err);
  }
  // 넣는 사이에 다른 요청이 이 번호를 지웠을 수 있다(지움 표시 → KV 에서 지움 → 행을 지움).
  // 그 지우기가 KV 를 먼저 지나갔다면 방금 넣은 파일이 목록에 없는 채로 남는다. 그래서 행이 살아 있는지 다시 보고,
  // 아니면 "지우는 중" 행을 (새 표시 값으로) 남긴다 — 지우던 쪽은 자기가 본 표시 값의 행만 지우므로 이 행은 남고,
  // 다음 정리가 파일과 함께 치운다. 올린 쪽에는 번호가 겹친 것으로 답한다(앱은 새 번호로 다시 올린다).
  const live = await db
    .prepare('SELECT 1 AS x FROM photo_files WHERE id = ?1 AND size = ?2 AND deleted_at IS NULL')
    .bind(id, size)
    .first();
  if (!live) {
    await db
      .prepare(
        'INSERT INTO photo_files (id, size, bytes, sha256, created_at, deleted_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ' +
          'ON CONFLICT(id, size) DO UPDATE SET deleted_at = excluded.deleted_at'
      )
      .bind(id, size, bytes.length, sha, now, new Date().toISOString() + PHOTO_RACE_MARK)
      .run();
    throw exists();
  }
  return json(isNew ? 201 : 200, { id: id, size: size, bytes: bytes.length }, cors);
}

async function getPhoto(env, cors, id, size) {
  // 있는지는 D1 이 답한다: 지운(지우는 중인) 사진은 KV 에 아직 남아 보이더라도 내보내지 않는다.
  const row = await env.DB
    .prepare('SELECT 1 AS x FROM photo_files WHERE id = ?1 AND size = ?2 AND deleted_at IS NULL')
    .bind(id, size)
    .first();
  if (!row) throw new HttpError(404, 'photo_not_found', '해당 번호의 사진이 없습니다.');
  let data;
  try {
    data = await env.PHOTOS.get(photoKey(id, size), 'arrayBuffer');
  } catch (err) {
    throw kvFailure('get', err);
  }
  // 목록에는 있는데 KV 에 아직 안 보인다: 다른 기기가 방금 올린 사진은 1분쯤 뒤에 보일 수 있다(또는 올리다 만 사진).
  if (!data) throw new HttpError(404, 'photo_not_found', '사진을 찾지 못했습니다. 방금 올린 사진이면 1분쯤 뒤에 보입니다.');
  const headers = Object.assign(
    {
      // 저장된 값이 아니라 서버가 정한 종류로만 내보낸다. 브라우저가 내용을 보고 다른 종류로 풀지 못하게 한다.
      'Content-Type': 'image/jpeg',
      'Content-Length': String(data.byteLength),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
      'Content-Security-Policy': "default-src 'none'",
    },
    cors
  );
  return new Response(data, { status: 200, headers: headers });
}

/**
 * 지움 표시가 된 행들({ id, size, bytes, deleted_at })의 파일을 KV 에서 하나씩 지운다(KV 의 delete 는 키 하나만 받는다).
 * → { done: 지운 행들, failed: 못 지운 행들, error: 첫 오류 }
 * 하루 지우기 한도에 걸렸거나 실패가 PHOTO_DELETE_MAX_FAILS 번 쌓이면 남은 것은 시도하지 않는다(안 될 호출을 되풀이하지 않는다).
 * KV 에 없는 키를 지우는 것은 성공이다.
 */
async function deleteFiles(env, rows) {
  const done = [];
  const failed = [];
  let error = null;
  let stop = false;
  for (const row of rows) {
    if (stop) { failed.push(row); continue; }
    try {
      await env.PHOTOS.delete(photoKey(row.id, row.size));
      done.push(row);
    } catch (err) {
      failed.push(row);
      if (!error) error = err;
      if (kvFailureKind(err) === 'daily' || failed.length >= PHOTO_DELETE_MAX_FAILS) stop = true;
    }
  }
  return { done: done, failed: failed, error: error };
}

/** KV 에서 지우는 데 성공한 파일의 행만 지운다. 그 사이 표시 값이 바뀐 행(올리기와 겹친 행)은 남긴다. */
async function removeRows(db, rows) {
  if (!rows.length) return;
  const list = JSON.stringify(rows.map(function (row) { return { id: row.id, size: row.size, mark: row.deleted_at }; }));
  await db
    .prepare(
      'DELETE FROM photo_files WHERE EXISTS (SELECT 1 FROM json_each(?1) AS j ' +
        "WHERE json_extract(j.value, '$.id') = photo_files.id AND json_extract(j.value, '$.size') = photo_files.size " +
        "AND json_extract(j.value, '$.mark') = photo_files.deleted_at)"
    )
    .bind(list)
    .run();
}

async function deletePhoto(env, cors, id) {
  const db = env.DB;
  const now = new Date().toISOString();
  // "어느 기록도 쓰지 않는다"는 확인과 지움 표시를 한 문장(한 트랜잭션)으로 한다.
  // 기록의 어느 자리에 있든(앱이 모르는 필드 포함) 번호가 보이면 쓰는 것으로 본다.
  const marked = await db
    .prepare(
      'UPDATE photo_files SET deleted_at = COALESCE(deleted_at, ?2) ' +
        'WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM places WHERE instr(data, ?3) > 0)'
    )
    .bind(id, now, quotedId(id))
    .run();
  if (!marked.meta.changes) {
    const row = await db
      .prepare('SELECT EXISTS (SELECT 1 FROM places WHERE instr(data, ?1) > 0) AS used')
      .bind(quotedId(id))
      .first();
    if (row && row.used) {
      throw new HttpError(409, 'photo_in_use', '기록에서 쓰고 있는 사진은 지울 수 없습니다.');
    }
    // 이미 없는 사진: 지운 것으로 답한다(같은 요청을 다시 보내도 성공).
    return json(200, { deleted: id, existed: false }, cors);
  }
  const rows = await db
    .prepare('SELECT id, size, bytes, deleted_at FROM photo_files WHERE id = ?1 AND deleted_at IS NOT NULL ORDER BY size')
    .bind(id)
    .all();
  const outcome = await deleteFiles(env, rows.results);
  await removeRows(db, outcome.done);
  // 하나라도 못 지웠으면 실패로 답한다. 못 지운 파일의 행은 지움 표시와 함께 남아, 같은 요청을 다시 보내거나 정리하면 마저 지워진다.
  if (outcome.failed.length) throw kvFailure('delete', outcome.error);
  return json(200, { deleted: id, existed: true }, cors);
}

// 기록의 photos 배열에 번호가 적힌 사진들(쓰이는 사진). 요약과 정리 후보를 고를 때 쓴다.
const USED_PHOTOS_SQL =
  "SELECT CASE WHEN j.type = 'object' THEN json_extract(j.value, '$.id') END AS id " +
  "FROM places, json_each(places.data, '$.photos') AS j";
// 정리 후보: 어느 기록도 쓰지 않고, 올린 지 오래됐거나(?1 = 기준 시각) 지우다 만 것(지움 표시가 남은 것).
const ORPHANS_SQL =
  'SELECT id, SUM(bytes) AS bytes FROM photo_files ' +
  'WHERE id NOT IN (SELECT id FROM (' + USED_PHOTOS_SQL + ') WHERE id IS NOT NULL) ' +
  'GROUP BY id HAVING MAX(created_at) < ?1 OR COUNT(deleted_at) > 0';

function orphanCutoff() {
  return new Date(Date.now() - PHOTO_ORPHAN_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

async function photoSummary(env) {
  const db = env.DB;
  const results = await db.batch([
    db.prepare('SELECT COUNT(DISTINCT id) AS photos, COALESCE(SUM(bytes), 0) AS bytes FROM photo_files'),
    db.prepare('SELECT COUNT(*) AS photos, COALESCE(SUM(bytes), 0) AS bytes FROM (' + ORPHANS_SQL + ')').bind(orphanCutoff()),
  ]);
  const total = results[0].results[0];
  const unused = results[1].results[0];
  return {
    photos: total.photos,
    bytes: total.bytes,
    limitBytes: photoLimit(env),
    unused: { photos: unused.photos, bytes: unused.bytes, olderThanDays: PHOTO_ORPHAN_DAYS },
  };
}

async function photoUsage(env, cors) {
  return json(200, await photoSummary(env), cors);
}

/**
 * 오래된 쓰이지 않는 사진을 한 번에 PHOTO_CLEANUP_BATCH 장까지 지운다. 지우기 전 확인은 deletePhoto 와 같다.
 * KV 에서 지우다 일부가 실패해도(하루 지우기 한도 등) 200 으로 답하고, 지운 만큼만 deleted 에, 못 지운 것은 failed 에 적는다.
 * 못 지운 사진은 지움 표시가 남아 다음 정리 때 맨 먼저 다시 지운다.
 */
async function cleanupPhotos(env, cors) {
  const db = env.DB;
  const now = new Date().toISOString();
  const found = await db.prepare(ORPHANS_SQL + ' ORDER BY MIN(created_at) LIMIT ?2').bind(orphanCutoff(), PHOTO_CLEANUP_BATCH).all();
  const candidates = JSON.stringify(found.results.map(function (row) { return row.id; }));
  let outcome = { done: [], failed: [], error: null };
  if (found.results.length) {
    await db
      .prepare(
        'UPDATE photo_files SET deleted_at = COALESCE(deleted_at, ?2) ' +
          'WHERE id IN (SELECT value FROM json_each(?1)) ' +
          "AND NOT EXISTS (SELECT 1 FROM places WHERE instr(places.data, '\"' || photo_files.id || '\"') > 0)"
      )
      .bind(candidates, now)
      .run();
    const marked = await db
      .prepare(
        'SELECT id, size, bytes, deleted_at FROM photo_files ' +
          'WHERE deleted_at IS NOT NULL AND id IN (SELECT value FROM json_each(?1)) ORDER BY created_at, id, size'
      )
      .bind(candidates)
      .all();
    outcome = await deleteFiles(env, marked.results);
    await removeRows(db, outcome.done);
  }
  const idsOf = function (rows) { return new Set(rows.map(function (row) { return row.id; })); };
  const left = idsOf(outcome.failed); // 한쪽 크기라도 못 지운 사진은 지운 것으로 세지 않는다
  const gone = Array.from(idsOf(outcome.done)).filter(function (id) { return !left.has(id); });
  const bytes = outcome.done.reduce(function (acc, row) { return acc + row.bytes; }, 0);
  const body = { deleted: { photos: gone.length, bytes: bytes } };
  if (outcome.failed.length) {
    const kind = kvFailureKind(outcome.error);
    console.error('KV delete 실패(' + kind + '):', String((outcome.error && outcome.error.message) || outcome.error || '').slice(0, 200));
    body.failed = { photos: left.size, code: KV_FAILURE_CODE[kind], error: KV_FAILURE_TEXT.delete[kind], retryAfter: kvRetryAfter(kind) };
  }
  return json(200, Object.assign(body, await photoSummary(env)), cors);
}

/** 기록의 photos 배열에 적힌 사진 번호들(모양이 맞는 것만, 겹치지 않게). */
function photoIdsOf(place) {
  if (!Array.isArray(place.photos)) return [];
  const ids = [];
  for (const item of place.photos) {
    const id = item && typeof item === 'object' ? item.id : null;
    if (typeof id === 'string' && PHOTO_ID_RE.test(id) && ids.indexOf(id) === -1) ids.push(id);
  }
  return ids;
}

// 살아 있는 사진 = 두 크기의 행이 모두 있고 지움 표시가 없다.
// 저장돼 있는 그 기록이 이미 가리키던 번호는 따지지 않는다(이번 저장으로 새로 들어오는 것만 본다).
const MISSING_PHOTOS_SQL =
  'SELECT want.value AS id FROM json_each(?1) AS want ' +
  'WHERE (SELECT COUNT(*) FROM photo_files f WHERE f.id = want.value AND f.deleted_at IS NULL) < 2 ' +
  "AND NOT EXISTS (SELECT 1 FROM places p WHERE p.id = ?2 AND instr(p.data, '\"' || want.value || '\"') > 0)";

/** versionGuard 와 같은 방식: 없는 사진을 새로 가리키면 meta.v(NOT NULL)에 NULL 을 넣으려다 batch 전체가 롤백된다. */
function photoGuard(db, placeId, photoIds) {
  return db
    .prepare("INSERT INTO meta (k, v) SELECT 'photo_guard', NULL WHERE EXISTS (" + MISSING_PHOTOS_SQL + ')')
    .bind(JSON.stringify(photoIds), placeId);
}

async function missingPhotos(env, placeId, photoIds) {
  let found;
  try {
    found = await env.DB.prepare(MISSING_PHOTOS_SQL).bind(JSON.stringify(photoIds), placeId).all();
  } catch (err) {
    if (await hasPhotoTable(env)) throw err;
    throw new HttpError(503, 'photos_not_ready', '사진 목록 테이블이 없습니다. schema.sql 을 적용해 주세요.');
  }
  return found.results.map(function (row) { return row.id; });
}

async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let i = 0; i < digest.length; i++) hex += digest[i].toString(16).padStart(2, '0');
  return hex;
}

/**
 * JPEG 머리 부분(화소 데이터 앞)의 APP1 조각에 촬영 위치가 들어 있는가.
 *   Exif: 첫 목록(IFD0)에 GPS 목록을 가리키는 항목(0x8825)이 있으면 위치가 있는 것이다.
 *   XMP: 글자 안에 GPS 가 보이면 위치가 있는 것으로 본다.
 * 사파리가 다시 그린 사진에도 크기만 적힌 작은 Exif 가 붙으므로 APP1 이 있다는 것만으로 거절하지 않는다.
 * 구조가 깨져 읽을 수 없으면 false 다(이 검사는 마지막 안전망이고, 위치를 지우는 일은 앱이 사진을 다시 그려서 한다).
 */
function jpegHasLocation(b) {
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return false;
    const marker = b[i + 1];
    if (marker === 0xff) { i += 1; continue; }             // 채움 바이트
    if (marker === 0xda || marker === 0xd9) return false;   // 화소 데이터 시작 또는 끝
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; } // 길이가 없는 조각
    const length = (b[i + 2] << 8) | b[i + 3];
    if (length < 2) return false;
    if (marker === 0xe1 && app1HasLocation(b.subarray(i + 4, Math.min(b.length, i + 2 + length)))) return true;
    i += 2 + length;
  }
  return false;
}

function app1HasLocation(data) {
  const startsWith = function (text) {
    if (data.length < text.length) return false;
    for (let k = 0; k < text.length; k++) if (data[k] !== text.charCodeAt(k)) return false;
    return true;
  };
  if (startsWith('http://ns.adobe.com/xap/1.0/')) {
    for (let k = 0; k + 2 < data.length; k++) {
      if (data[k] === 0x47 && data[k + 1] === 0x50 && data[k + 2] === 0x53) return true; // "GPS"
    }
    return false;
  }
  if (!startsWith('Exif\0\0')) return false;
  const tiff = data.subarray(6);
  if (tiff.length < 8) return false;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return false;
  const u16 = function (at) { return little ? tiff[at] | (tiff[at + 1] << 8) : (tiff[at] << 8) | tiff[at + 1]; };
  const u32 = function (at) {
    return little
      ? (tiff[at] | (tiff[at + 1] << 8) | (tiff[at + 2] << 16)) + tiff[at + 3] * 0x1000000
      : tiff[at] * 0x1000000 + ((tiff[at + 1] << 16) | (tiff[at + 2] << 8) | tiff[at + 3]);
  };
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return false;
  const count = u16(ifd);
  for (let n = 0; n < count; n++) {
    const at = ifd + 2 + n * 12;
    if (at + 12 > tiff.length) return false;
    if (u16(at) === 0x8825) return true; // GPSInfo
  }
  return false;
}

/* ------------------------------------------------------------------ D1 */

/**
 * 낙관적 동시성 가드. 현재 version 이 expected 와 다르면 meta.v(NOT NULL)에 NULL 을
 * 넣으려다 제약 위반으로 실패 → D1 batch(트랜잭션) 전체가 롤백된다.
 * "version 을 읽고 → 비교하고 → 쓴다"를 따로 하면 그 사이에 다른 기기가 끼어들 수 있으므로
 * 비교를 쓰기와 같은 트랜잭션 안에 넣는다.
 */
function versionGuard(db, expected) {
  return db
    .prepare(
      "INSERT INTO meta (k, v) SELECT 'version', NULL " +
        "WHERE NOT EXISTS (SELECT 1 FROM meta WHERE k = 'version' AND v = ?1)"
    )
    .bind(String(expected));
}

function bumpVersion(db, now) {
  return db
    .prepare(
      "UPDATE meta SET v = CASE k WHEN 'version' THEN CAST(CAST(v AS INTEGER) + 1 AS TEXT) ELSE ?1 END " +
        "WHERE k IN ('version', 'updatedAt')"
    )
    .bind(now);
}

/** batch 실행. 실패 원인이 version 불일치였는지는 에러 문구가 아니라 실제 version 을 다시 읽어 판정한다. */
async function runGuardedBatch(env, statements, expected) {
  try {
    return await env.DB.batch(statements);
  } catch (err) {
    if (expected !== null) {
      const current = await readDocument(env);
      if (current.version !== expected) throw conflict(current);
    }
    throw err;
  }
}

function conflict(current) {
  return new HttpError(
    409,
    'version_conflict',
    '다른 기기에서 먼저 저장했습니다. 최신 문서를 다시 받아 확인하세요.',
    {
      body: {
        current: { version: current.version, updatedAt: current.updatedAt, places: current.places },
      },
      headers: { ETag: etag(current.version) },
    }
  );
}

async function readDocument(env) {
  const db = env.DB;
  const results = await db.batch([
    db.prepare('SELECT k, v FROM meta'),
    db.prepare('SELECT data FROM places ORDER BY rowid'),
  ]);
  const meta = metaFromRows(results[0].results);
  const places = results[1].results.map(function (row) {
    return JSON.parse(row.data);
  });
  return { version: meta.version, updatedAt: meta.updatedAt, places: places };
}

function metaFromRows(rows) {
  const map = {};
  for (const row of rows || []) map[row.k] = row.v;
  const version = Number(map.version);
  if (!Number.isInteger(version)) throw new Error('meta.version 행이 없습니다 — schema.sql 을 적용했는지 확인');
  return { version: version, updatedAt: map.updatedAt || new Date(0).toISOString() };
}

function chunkJsonArrays(serialized) {
  const chunks = [];
  let current = [];
  let size = 0;
  for (const text of serialized) {
    const bytes = encoder.encode(text).length + 1;
    if (current.length && size + bytes > INSERT_CHUNK_BYTES) {
      chunks.push('[' + current.join(',') + ']');
      current = [];
      size = 0;
    }
    current.push(text);
    size += bytes;
  }
  if (current.length) chunks.push('[' + current.join(',') + ']');
  return chunks;
}

/* ------------------------------------------------------------------ 검증 */

/** 장소 1개 검증. 통과하면 직렬화된 JSON 문자열을 돌려준다. */
function validatePlace(place, label) {
  if (!place || typeof place !== 'object' || Array.isArray(place)) {
    throw new HttpError(400, 'invalid_place', label + ': 장소는 객체여야 합니다.');
  }
  if (typeof place.id !== 'string' || place.id.length < 1 || place.id.length > MAX_ID_LENGTH) {
    throw new HttpError(400, 'invalid_place', label + ': id 는 1~' + MAX_ID_LENGTH + '자 문자열이어야 합니다.');
  }
  const text = JSON.stringify(place);
  if (encoder.encode(text).length > MAX_PLACE_BYTES) {
    throw new HttpError(413, 'place_too_large', label + ': 장소 1개는 ' + MAX_PLACE_BYTES + '바이트를 넘을 수 없습니다.');
  }
  return text;
}

async function readJsonBody(request) {
  const declared = Number(request.headers.get('Content-Length'));
  if (declared > MAX_BODY_BYTES) {
    throw new HttpError(413, 'body_too_large', '요청 본문이 너무 큽니다.');
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > MAX_BODY_BYTES) {
    throw new HttpError(413, 'body_too_large', '요청 본문이 너무 큽니다.');
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
  } catch (e) {
    throw new HttpError(400, 'invalid_json', '본문이 올바른 JSON 이 아닙니다.');
  }
}

/** If-Match 값 파싱: 3, "3", W/"3" 모두 허용. 헤더가 없으면 null. */
function optionalIfMatch(request) {
  const raw = request.headers.get('If-Match');
  if (raw === null) return null;
  const match = /^\s*(?:W\/)?"?(\d{1,15})"?\s*$/.exec(raw);
  if (!match) throw new HttpError(400, 'invalid_if_match', 'If-Match 는 version 숫자여야 합니다.');
  return Number(match[1]);
}

function requireIfMatch(request) {
  const expected = optionalIfMatch(request);
  if (expected === null) {
    throw new HttpError(428, 'if_match_required', 'If-Match: <version> 헤더가 필요합니다.');
  }
  return expected;
}

/* ------------------------------------------------------------------ 인증 */

/** 암호를 견주기 전에 맞추는 모양: 앞뒤 공백 제거 + NFC(맥에서 붙여 넣으면 한글 자모가 풀려 있을 수 있다). */
function normalizePass(text) {
  return String(text).trim().normalize('NFC');
}

/** 서버에 등록된 가족 암호. 없으면 읽기와 쓰기를 모두 거부한다(fail closed). */
function familySecret(env) {
  const secret = typeof env.WRITE_TOKEN === 'string' ? normalizePass(env.WRITE_TOKEN) : '';
  if (!secret) {
    console.error('WRITE_TOKEN secret 이 설정되지 않았습니다.');
    throw new HttpError(503, 'not_configured', '서버 설정이 완료되지 않았습니다.');
  }
  return secret;
}

/**
 * 가족 암호 확인. 오류 문구와 로그에는 받은 헤더나 암호를 싣지 않는다.
 * 틀린 암호를 보낸 요청만 센다 — 맞는 암호를 쓰는 가족은 세지 않는다.
 * 다만 이미 막힌 주소에서 온 요청은 암호가 맞아도 막힌 동안에는 거절한다(그래야 추측이 느려진다).
 */
async function requireAuth(request, env, secret) {
  const client = clientKey(request);
  const waitSeconds = blockedSeconds(client);
  if (waitSeconds > 0) throw tooManyAttempts(waitSeconds);

  const header = request.headers.get('Authorization');
  if (header === null) throw unauthorized(); // 암호를 보내지 않은 요청은 추측이 아니므로 세지 않는다
  if (passMatches(header, secret)) return;

  if (await noteFailure(env, client)) throw tooManyAttempts(AUTH_WINDOW_SECONDS);
  throw unauthorized();
}

function unauthorized() {
  return new HttpError(401, 'unauthorized', '가족 암호가 없거나 맞지 않습니다.', {
    headers: { 'WWW-Authenticate': 'Bearer' },
  });
}

function tooManyAttempts(seconds) {
  return new HttpError(429, 'too_many_attempts', '암호를 여러 번 틀려 잠시 막았습니다. 잠시 뒤 다시 시도해 주세요.', {
    headers: { 'Retry-After': String(seconds) },
  });
}

/**
 * Authorization 값이 가족 암호와 같은가.
 * 앱은 암호를 퍼센트 인코딩해 보낸다(헤더에는 한글을 그대로 실을 수 없다). 풀어서 NFC 로 맞춘 뒤 견준다.
 * 인코딩하지 않고 보낸 값(curl 로 보낸 영문·숫자 암호)도 통하도록 받은 글자 그대로도 견준다.
 * 풀 수 없는 인코딩은 오류가 아니라 틀린 암호다.
 */
function passMatches(header, secret) {
  if (header.length > MAX_AUTH_HEADER_LENGTH) return false;
  const match = /^Bearer[ ]+(.+)$/i.exec(header);
  if (!match) return false;
  const raw = normalizePass(match[1]);
  let decoded = raw;
  try {
    decoded = normalizePass(decodeURIComponent(match[1]));
  } catch (e) {
    /* 잘못된 퍼센트 인코딩 */
  }
  // 한쪽이 맞아도 다른 쪽을 끝까지 견준다(걸린 시간으로 어느 쪽인지 드러나지 않게).
  const sameDecoded = timingSafeEqual(decoded, secret);
  const sameRaw = timingSafeEqual(raw, secret);
  return sameDecoded || sameRaw;
}

/* ---------- 암호 추측 막기 ---------- */

// 이 Worker 인스턴스가 기억하는 실패: 주소 → { count, resetAt, blockedUntil }.
// 인스턴스마다 따로이고 언제든 사라질 수 있다. rate limiting 바인딩이 없을 때(로컬 개발)의 대비이자,
// 바인딩이 "넘었다"고 한 주소를 맞는 암호까지 잠시 막아 두는 자리다(바인딩에는 세지 않고 물어보는 방법이 없다).
const authFailures = new Map();

/** 요청을 보낸 주소. IPv6 는 한 가입자가 주소를 마음대로 바꿀 수 있으므로 앞 64비트로 묶는다. */
function clientKey(request) {
  const ip = (request.headers.get('CF-Connecting-IP') || '').trim().toLowerCase();
  if (!ip) return 'unknown';
  if (ip.indexOf(':') === -1 || ip.indexOf('.') !== -1) return ip;
  const halves = ip.split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length > 1 ? new Array(Math.max(0, 8 - head.length - tail.length)).fill('0') : [];
  return head.concat(fill, tail).slice(0, 4).map(function (part) { return part.replace(/^0+(?=.)/, ''); }).join(':') + '::/64';
}

/** 이 주소가 막혀 있으면 남은 시간(초), 아니면 0 */
function blockedSeconds(client) {
  const entry = authFailures.get(client);
  if (!entry) return 0;
  const left = entry.blockedUntil - Date.now();
  return left > 0 ? Math.ceil(left / 1000) : 0;
}

/** 틀린 암호 한 번을 적는다. 한도를 넘었으면 그 주소를 잠시 막고 true 를 돌려준다. */
async function noteFailure(env, client) {
  const now = Date.now();
  let entry = authFailures.get(client);
  if (!entry || entry.resetAt <= now) {
    if (authFailures.size >= MAX_TRACKED_CLIENTS) forgetExpired(now);
    entry = { count: 0, resetAt: now + AUTH_WINDOW_SECONDS * 1000, blockedUntil: 0 };
    authFailures.set(client, entry);
  }
  entry.count += 1;
  let over = entry.count > AUTH_FAIL_LIMIT;

  // Cloudflare rate limiting 바인딩: 같은 지역(데이터센터)의 인스턴스들이 횟수를 함께 센다.
  // 없거나 실패해도 인증은 그대로 동작해야 하므로 오류는 삼킨다.
  const limiter = env.AUTH_LIMITER;
  if (limiter && typeof limiter.limit === 'function') {
    try {
      const outcome = await limiter.limit({ key: 'auth:' + client });
      if (outcome && outcome.success === false) over = true;
    } catch (e) {
      console.error('AUTH_LIMITER 호출 실패');
    }
  }
  if (over) entry.blockedUntil = now + AUTH_WINDOW_SECONDS * 1000;
  return over;
}

/** 기억해 둔 주소가 너무 많으면 끝난 것을 버리고, 그래도 많으면 모두 버린다(메모리 상한). */
function forgetExpired(now) {
  authFailures.forEach(function (entry, key) {
    if (entry.resetAt <= now && entry.blockedUntil <= now) authFailures.delete(key);
  });
  if (authFailures.size >= MAX_TRACKED_CLIENTS) authFailures.clear();
}

/**
 * 타이밍 안전 비교. 길이 차이를 먼저 결과에 섞고, 일치 여부와 무관하게 항상
 * 기대값 길이만큼 XOR 를 누적한다(첫 불일치 바이트에서 일찍 끝나지 않는다).
 */
function timingSafeEqual(given, expected) {
  const a = encoder.encode(given);
  const b = encoder.encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) {
    diff |= (a.length ? a[i % a.length] : 0) ^ b[i];
  }
  return diff === 0;
}

/* ------------------------------------------------------------------ CORS / 응답 */

function corsHeaders(request, env) {
  const headers = { Vary: 'Origin' };
  const origin = request.headers.get('Origin');
  if (!origin) return headers;
  const allowed = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(function (s) { return s.trim(); })
    .filter(Boolean);
  // 정확히 일치하는 origin 만 허용하고 그 값을 그대로 에코한다. 와일드카드/부분 일치 없음.
  if (allowed.indexOf(origin) === -1) return headers;
  headers['Access-Control-Allow-Origin'] = origin;
  headers['Access-Control-Allow-Methods'] = ALLOW_METHODS;
  headers['Access-Control-Allow-Headers'] = ALLOW_HEADERS;
  headers['Access-Control-Expose-Headers'] = 'ETag, Retry-After';
  headers['Access-Control-Max-Age'] = '86400';
  return headers;
}

function etag(version) {
  return '"' + version + '"';
}

function documentResponse(status, doc, cors) {
  const body = { version: doc.version, updatedAt: doc.updatedAt, places: doc.places };
  if (typeof doc.photosEnabled === 'boolean') body.photosEnabled = doc.photosEnabled;
  return json(status, body, cors, { ETag: etag(doc.version) });
}

function json(status, body, cors, extraHeaders) {
  const headers = Object.assign(
    {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
    },
    cors,
    extraHeaders
  );
  return new Response(JSON.stringify(body), { status: status, headers: headers });
}
