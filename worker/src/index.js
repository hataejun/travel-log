/**
 * travel-log-api — Cloudflare Workers + D1 저장 API (의존성 0)
 *
 *   GET    /api/places       → { version, updatedAt, places:[...] }   (data/places.json 과 같은 모양)
 *   PUT    /api/places       → 전체 목록 교체. If-Match: <version> 필수. 불일치 시 409
 *   POST   /api/places       → 장소 1개 upsert (If-Match 는 선택)
 *   DELETE /api/places/:id   → 장소 1개 삭제 (If-Match 는 선택)
 *
 * 바인딩/환경:
 *   DB               D1 데이터베이스 (schema.sql)
 *   WRITE_TOKEN      secret. 쓰기 요청의 Authorization: Bearer <token> 과 비교
 *   ALLOWED_ORIGINS  쉼표 구분 origin 목록. 정확히 일치하는 origin 만 CORS 허용
 *   PUBLIC_READ      "false" 로 두면 GET 도 토큰을 요구 (기본: 공개)
 */

const MAX_PLACES = 5000;              // 전체 장소 개수 상한
const MAX_PLACE_BYTES = 16 * 1024;    // 장소 1개 직렬화 크기 상한
const MAX_BODY_BYTES = 8 * 1024 * 1024; // 요청 본문 전체 상한
const MAX_ID_LENGTH = 200;
// D1 은 바인딩 문자열 1개가 2MB 를 넘을 수 없다. 여유를 두고 잘라 넣는다.
const INSERT_CHUNK_BYTES = 900 * 1024;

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

  let route = null;
  let placeId = null;
  if (path === '/api/places') {
    route = 'collection';
  } else if (path.startsWith('/api/places/') && path.indexOf('/', '/api/places/'.length) === -1) {
    route = 'item';
    try {
      placeId = decodeURIComponent(path.slice('/api/places/'.length));
    } catch (e) {
      throw new HttpError(400, 'invalid_id', 'id 를 해석할 수 없습니다.');
    }
  }
  if (!route) throw new HttpError(404, 'not_found', '존재하지 않는 경로입니다.');

  const allowed = route === 'collection' ? ['GET', 'PUT', 'POST', 'OPTIONS'] : ['DELETE', 'OPTIONS'];
  if (allowed.indexOf(method) === -1) {
    throw new HttpError(405, 'method_not_allowed', '허용되지 않는 메서드입니다.', {
      headers: { Allow: allowed.join(', ') },
    });
  }

  // 브라우저가 보낸 요청(Origin 헤더 있음)인데 허용 목록에 없으면 거부한다.
  // Origin 이 없는 요청(curl, seed.mjs)은 CORS 대상이 아니므로 통과 — 쓰기는 어차피 토큰이 막는다.
  const origin = request.headers.get('Origin');
  if (origin && !cors['Access-Control-Allow-Origin']) {
    throw new HttpError(403, 'origin_not_allowed', '허용되지 않은 origin 입니다.');
  }

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: Object.assign({ Allow: allowed.join(', ') }, cors) });
  }

  if (method !== 'GET' || env.PUBLIC_READ === 'false') {
    requireAuth(request, env);
  }

  if (method === 'GET') return getPlaces(env, cors);
  if (method === 'PUT') return putPlaces(request, env, cors);
  if (method === 'POST') return upsertPlace(request, env, cors);
  return deletePlace(request, env, cors, placeId);
}

/* ------------------------------------------------------------------ 핸들러 */

async function getPlaces(env, cors) {
  const doc = await readDocument(env);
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

  const results = await runGuardedBatch(env, statements, expected);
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

function requireAuth(request, env) {
  const secret = env.WRITE_TOKEN;
  if (typeof secret !== 'string' || secret.length === 0) {
    // 토큰이 설정되지 않은 배포에서 쓰기가 열려 버리는 일을 막는다(fail closed).
    console.error('WRITE_TOKEN secret 이 설정되지 않았습니다.');
    throw new HttpError(503, 'not_configured', '서버 설정이 완료되지 않았습니다.');
  }
  const header = request.headers.get('Authorization') || '';
  const match = /^Bearer[ ]+(.+)$/i.exec(header);
  if (!match || !timingSafeEqual(match[1].trim(), secret)) {
    throw new HttpError(401, 'unauthorized', '인증 토큰이 없거나 올바르지 않습니다.', {
      headers: { 'WWW-Authenticate': 'Bearer' },
    });
  }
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
  headers['Access-Control-Expose-Headers'] = 'ETag';
  headers['Access-Control-Max-Age'] = '86400';
  return headers;
}

function etag(version) {
  return '"' + version + '"';
}

function documentResponse(status, doc, cors) {
  return json(status, { version: doc.version, updatedAt: doc.updatedAt, places: doc.places }, cors, {
    ETag: etag(doc.version),
  });
}

function json(status, body, cors, extraHeaders) {
  const headers = Object.assign(
    { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    cors,
    extraHeaders
  );
  return new Response(JSON.stringify(body), { status: status, headers: headers });
}
