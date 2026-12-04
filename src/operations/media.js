const fs = require('fs');
const path = require('path');

const UPLOAD_HOST = 'upload.twitter.com';
const UPLOAD_PATH = '/i/media/upload.json';
const CHUNK_SIZE = 4 * 1024 * 1024; // 4MB per APPEND segment (X chunked-upload limit)
const MAX_STATUS_POLLS = 10;

const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5MB
const MAX_GIF_BYTES = 15 * 1024 * 1024; // 15MB
const MAX_VIDEO_BYTES = 512 * 1024 * 1024; // 512MB

// Extension -> X media_type / media_category. Unknown extensions are rejected
// before any request so a typo never burns write budget.
const EXTENSION_MAP = {
  '.jpg': { mediaType: 'image/jpeg', category: 'tweet_image', kind: 'image', maxBytes: MAX_IMAGE_BYTES },
  '.jpeg': { mediaType: 'image/jpeg', category: 'tweet_image', kind: 'image', maxBytes: MAX_IMAGE_BYTES },
  '.png': { mediaType: 'image/png', category: 'tweet_image', kind: 'image', maxBytes: MAX_IMAGE_BYTES },
  '.webp': { mediaType: 'image/webp', category: 'tweet_image', kind: 'image', maxBytes: MAX_IMAGE_BYTES },
  '.gif': { mediaType: 'image/gif', category: 'tweet_gif', kind: 'gif', maxBytes: MAX_GIF_BYTES },
  '.mp4': { mediaType: 'video/mp4', category: 'tweet_video', kind: 'video', maxBytes: MAX_VIDEO_BYTES },
  '.mov': { mediaType: 'video/quicktime', category: 'tweet_video', kind: 'video', maxBytes: MAX_VIDEO_BYTES }
};

/**
 * Build a multipart/form-data body by hand (no new dependencies).
 * @param {Object<string,string>} fields - Plain-text form fields.
 * @param {{ data: Buffer }|null} filePart - Binary `media` part, or null.
 * @returns {{ body: Buffer, contentType: string }}
 */
function buildMultipart(fields, filePart) {
  const boundary = `----xuse${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  if (filePart) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="media"; filename="blob"\r\nContent-Type: application/octet-stream\r\n\r\n`
      )
    );
    parts.push(filePart.data);
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * One POST to the chunked-upload endpoint. Routes through the client's
 * `_httpRequest` so the circuit breaker and rate-limit ledger still apply
 * (each step is a POST, i.e. a write event). `strict: false` lets the
 * limiter sleep the 15–30s write gap instead of exiting mid-upload with a
 * pacing error — the same pattern postThread uses for tweets #2..N.
 * A network drop mid-upload is NOT an ambiguous write: no tweet exists yet,
 * so the AMBIGUOUS_WRITE_RESULT wrapper is translated to a plain retryable
 * media error (the breaker recording itself is preserved).
 */
async function _uploadPost(client, fields, filePart, { strict = false } = {}) {
  const { body, contentType } = buildMultipart(fields, filePart);
  const headers = await client._getHeaders('POST', UPLOAD_PATH, true);
  let res;
  try {
    res = await client._httpRequest(
      {
        hostname: UPLOAD_HOST,
        path: UPLOAD_PATH,
        method: 'POST',
        operationName: 'MediaUpload',
        strict,
        headers: {
          ...headers,
          'content-type': contentType,
          'content-length': String(body.length)
        }
      },
      body
    );
  } catch (err) {
    if (err.code === 'AMBIGUOUS_WRITE_RESULT') {
      const mediaErr = new Error(
        `Media upload request failed (${err.message}). No tweet was published — the upload can be retried.`
      );
      mediaErr.code = 'MEDIA_UPLOAD_FAILED';
      throw mediaErr;
    }
    throw err;
  }
  return res;
}

/**
 * Parse a media-upload response. Unlike GraphQL, this endpoint returns
 * HTTP 202 Accepted for INIT/FINALIZE (with the media_id in the body) and
 * 204 No Content for APPEND — so the standard GraphQL parser (which
 * requires exactly 200) cannot be used here. Non-2xx responses are still
 * surfaced through `client._parseGraphQL` so breaker/cooldown accounting
 * applies; 2xx successes record a breaker success.
 */
async function _uploadParse(client, res, actionName) {
  if (res.statusCode === 204 || !res.body) {
    client.circuitBreaker?.recordSuccess?.();
    return {};
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    return await client._parseGraphQL(res, actionName);
  }
  let data;
  try {
    data = JSON.parse(res.body);
  } catch (_) {
    throw new Error(`${actionName} returned a non-JSON response (status ${res.statusCode}).`);
  }
  if (Array.isArray(data.errors) && data.errors.length > 0) {
    const err = new Error(`${actionName} error: ${data.errors.map((e) => e.message).join(' | ')}`);
    err.graphqlErrors = data.errors;
    if (typeof client._recordFailureWithStatus === 'function') {
      // Records the failure (and trips the breaker if warranted); always throws.
      await client._recordFailureWithStatus(err, res.statusCode, res.headers);
    }
    throw err;
  }
  client.circuitBreaker?.recordSuccess?.();
  return data;
}

/**
 * One upload step that returns a JSON body (INIT / FINALIZE / STATUS).
 * APPEND returns HTTP 204 with an empty body and is handled separately.
 */
async function _uploadJson(client, fields, { strict = false } = {}) {
  const res = await _uploadPost(client, fields, null, { strict });
  const data = await _uploadParse(client, res, 'uploadMedia');
  if (data && typeof data.error === 'string') {
    throw new Error(`Media upload failed: ${data.error}`);
  }
  return data;
}

/**
 * Poll STATUS until video/gif processing succeeds. Bounded: at most
 * MAX_STATUS_POLLS attempts, sleeping X's check_after_secs between them.
 */
async function _pollStatus(client, mediaId) {
  for (let attempt = 0; attempt < MAX_STATUS_POLLS; attempt++) {
    const headers = await client._getHeaders('GET', UPLOAD_PATH, true);
    const res = await client._httpRequest({
      hostname: UPLOAD_HOST,
      path: `${UPLOAD_PATH}?command=STATUS&media_id=${encodeURIComponent(mediaId)}`,
      method: 'GET',
      operationName: 'MediaUploadStatus',
      strict: false,
      headers
    });
    const data = await _uploadParse(client, res, 'uploadMediaStatus');
    const info = data.processing_info;
    if (!info || info.state === 'succeeded') return;
    if (info.state === 'failed') {
      const detail = info.error?.message || info.error?.name || 'unknown error';
      throw new Error(`Media processing failed (media_id ${mediaId}): ${detail}`);
    }
    const waitSecs = Number.isFinite(Number(info.check_after_secs))
      ? Number(info.check_after_secs)
      : 5;
    await sleep(waitSecs * 1000);
  }
  throw new Error(`Media processing timed out after ${MAX_STATUS_POLLS} STATUS checks (media_id ${mediaId}).`);
}

/**
 * Upload a photo, GIF, or video via X's chunked media endpoint and return its
 * media_id. The media is only stored — nothing is posted; attach the returned
 * media_id to a tweet via createTweet/replyTweet `mediaIds`, or let it expire
 * unused. Never logs file bytes or cookies.
 * @param {Object} client - XUseClient (uses _getHeaders/_httpRequest/_parseGraphQL).
 * @param {string} filePath - Local file to upload.
 * @returns {Promise<{ mediaId: string, type: string, category: string }>}
 */
async function uploadMedia(client, filePath) {
  const resolved = path.resolve(String(filePath));
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (_) {
    throw new Error(`Media file not found: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Media path is not a file: ${filePath}`);
  }
  if (stat.size === 0) {
    throw new Error(`Media file is empty: ${filePath}`);
  }
  const ext = path.extname(resolved).toLowerCase();
  const spec = EXTENSION_MAP[ext];
  if (!spec) {
    throw new Error(
      `Unsupported media type "${ext || '(no extension)'}". Supported: .jpg .jpeg .png .webp .gif .mp4 .mov`
    );
  }
  if (stat.size > spec.maxBytes) {
    throw new Error(
      `${spec.kind} is ${(stat.size / 1024 / 1024).toFixed(1)}MB, over the X limit of ${(spec.maxBytes / 1024 / 1024).toFixed(0)}MB for ${spec.kind}s.`
    );
  }
  const buffer = fs.readFileSync(resolved);

  // INIT
  const init = await _uploadJson(client, {
    command: 'INIT',
    total_bytes: String(buffer.length),
    media_type: spec.mediaType,
    media_category: spec.category
  });
  const mediaId = String(init.media_id_string || init.media_id || '');
  if (!mediaId) {
    throw new Error('Media INIT returned no media_id.');
  }

  // APPEND in 4MB chunks. X answers 204 No Content with an empty body, so
  // only the status is checked — parsing it as JSON would fail every time.
  const segments = Math.ceil(buffer.length / CHUNK_SIZE);
  for (let i = 0; i < segments; i++) {
    const chunk = buffer.subarray(i * CHUNK_SIZE, Math.min(buffer.length, (i + 1) * CHUNK_SIZE));
    const res = await _uploadPost(
      client,
      { command: 'APPEND', media_id: mediaId, segment_index: String(i) },
      { data: chunk }
    );
    await _uploadParse(client, res, 'uploadMediaAppend');
  }

  // FINALIZE, then wait for processing when X reports it (video/gif).
  const fin = await _uploadJson(client, { command: 'FINALIZE', media_id: mediaId });
  const info = fin.processing_info;
  if (info && info.state === 'failed') {
    const detail = info.error?.message || info.error?.name || 'unknown error';
    throw new Error(`Media processing failed (media_id ${mediaId}): ${detail}`);
  }
  if (info && info.state !== 'succeeded') {
    await _pollStatus(client, mediaId);
  }

  return { mediaId, type: spec.mediaType, category: spec.category };
}

module.exports = {
  uploadMedia,
  buildMultipart,
  EXTENSION_MAP,
  CHUNK_SIZE,
  MAX_IMAGE_BYTES,
  MAX_GIF_BYTES,
  MAX_VIDEO_BYTES,
  MAX_STATUS_POLLS
};
