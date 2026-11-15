import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const QUOTA_PATH = path.join(os.tmpdir(), "mymap-pin-quota.json");
const GOOGLE_QUOTA_PATH = path.join(os.tmpdir(), "mymap-pin-google-quota.json");
const DAILY_QUOTA_LIMIT = Number(process.env.DAILY_QUOTA_LIMIT || 20000);
const GOOGLE_PLACES_DAILY_LIMIT = Number(process.env.GOOGLE_PLACES_DAILY_LIMIT || 161);
const GOOGLE_GEOCODE_DAILY_LIMIT = Number(process.env.GOOGLE_GEOCODE_DAILY_LIMIT || 322);
const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
const BLOB_TOKEN = process.env.BLOB_READ_WRITE_TOKEN || "";
const BLOB_NAME = "mymap-pin-quota.json";
const GOOGLE_BLOB_NAME = "mymap-pin-google-quota.json";

function jstDateKey() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function quotaKey(date = jstDateKey()) {
  return `mymap-pin-quota:${date}`;
}

function withRemaining(quota) {
  const remaining = Math.max(0, quota.limit - quota.count);
  return {
    ...quota,
    remaining,
    blocked: quota.count >= quota.limit,
  };
}

function kvEnabled() {
  return Boolean(KV_URL && KV_TOKEN);
}

function blobEnabled() {
  return Boolean(BLOB_TOKEN);
}

function blobStoreId() {
  return String(BLOB_TOKEN).split("_")[3] || "";
}

async function kvCommand(args) {
  const response = await fetch(KV_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${KV_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!response.ok) {
    throw new Error("quota store unavailable");
  }
  const data = await response.json();
  if (data.error) throw new Error(String(data.error));
  return data.result;
}

async function readQuotaFile() {
  const today = jstDateKey();
  try {
    const data = JSON.parse(await fs.readFile(QUOTA_PATH, "utf8"));
    if (data.date === today) {
      return {
        date: today,
        count: Number(data.count) || 0,
        limit: DAILY_QUOTA_LIMIT,
      };
    }
  } catch {
    // new file
  }
  return { date: today, count: 0, limit: DAILY_QUOTA_LIMIT };
}

async function quotaStatusKv() {
  const today = jstDateKey();
  const raw = await kvCommand(["GET", quotaKey(today)]);
  const count = Number(raw) || 0;
  return withRemaining({ date: today, count, limit: DAILY_QUOTA_LIMIT });
}

async function consumeQuotaKv(amount) {
  const today = jstDateKey();
  const key = quotaKey(today);
  let consumed = 0;
  let count = 0;
  for (let i = 0; i < amount; i += 1) {
    count = Number(await kvCommand(["INCR", key])) || 0;
    if (count === 1) {
      await kvCommand(["EXPIRE", key, 60 * 60 * 48]);
    }
    if (count > DAILY_QUOTA_LIMIT) {
      count = Number(await kvCommand(["DECR", key])) || DAILY_QUOTA_LIMIT;
      break;
    }
    consumed += 1;
  }
  return {
    ...withRemaining({ date: today, count, limit: DAILY_QUOTA_LIMIT }),
    consumed,
  };
}

async function blobPut(body, name = BLOB_NAME) {
  const storeId = blobStoreId();
  const headers = {
    Authorization: `Bearer ${BLOB_TOKEN}`,
    "x-api-version": "12",
    "x-vercel-blob-access": "private",
    "x-allow-overwrite": "1",
    "x-add-random-suffix": "0",
    "x-content-type": "application/json",
  };
  if (storeId) headers["x-vercel-blob-store-id"] = storeId;
  const response = await fetch(
    `https://vercel.com/api/blob/?pathname=${encodeURIComponent(name)}`,
    { method: "PUT", headers, body }
  );
  if (response.ok) return response;
  const legacy = await fetch(`https://blob.vercel-storage.com/${name}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${BLOB_TOKEN}`,
      "x-api-version": "7",
      "x-vercel-blob-access": "private",
      "x-allow-overwrite": "1",
      "x-add-random-suffix": "0",
      "x-content-type": "application/json",
    },
    body,
  });
  return legacy.ok ? legacy : response;
}

async function blobGet(name = BLOB_NAME) {
  const storeId = blobStoreId();
  const urls = [];
  if (storeId) {
    urls.push(
      `https://${storeId}.private.blob.vercel-storage.com/${name}?cache=0`
    );
    urls.push(`https://${storeId}.public.blob.vercel-storage.com/${name}`);
  }
  urls.push(`https://blob.vercel-storage.com/${name}`);
  let last = null;
  for (const url of urls) {
    last = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${BLOB_TOKEN}`,
        "x-api-version": "12",
      },
    });
    if (last.ok || last.status === 404) return last;
  }
  return last;
}

async function readQuotaBlob() {
  const today = jstDateKey();
  const response = await blobGet();
  if (!response || response.status === 404) {
    return { date: today, count: 0, limit: DAILY_QUOTA_LIMIT };
  }
  if (!response.ok) {
    throw new Error("quota store unavailable");
  }
  const data = await response.json();
  if (data.date === today) {
    return {
      date: today,
      count: Number(data.count) || 0,
      limit: DAILY_QUOTA_LIMIT,
    };
  }
  return { date: today, count: 0, limit: DAILY_QUOTA_LIMIT };
}

async function writeQuotaBlob(quota) {
  const response = await blobPut(JSON.stringify({ date: quota.date, count: quota.count }));
  if (!response.ok) {
    throw new Error("quota store unavailable");
  }
}

async function quotaStatusBlob() {
  return withRemaining(await readQuotaBlob());
}

async function consumeQuotaBlob(amount) {
  const quota = await readQuotaBlob();
  const remaining = Math.max(0, quota.limit - quota.count);
  if (remaining <= 0) {
    return { ...withRemaining(quota), consumed: 0 };
  }
  const consumed = Math.min(amount, remaining);
  quota.count += consumed;
  await writeQuotaBlob(quota);
  return { ...withRemaining(quota), consumed };
}

export async function quotaStatus() {
  if (blobEnabled()) {
    try {
      return await quotaStatusBlob();
    } catch {
      // try the next store
    }
  }
  if (kvEnabled()) {
    try {
      return await quotaStatusKv();
    } catch {
      // try the next store
    }
  }
  if (!blobEnabled() && !kvEnabled()) {
    return withRemaining(await readQuotaFile());
  }
  return withRemaining({ date: jstDateKey(), count: 0, limit: DAILY_QUOTA_LIMIT });
}

export async function consumeQuota(amount = 1) {
  const take = Math.max(1, Math.min(5000, Number(amount) || 1));
  if (blobEnabled()) {
    try {
      return await consumeQuotaBlob(take);
    } catch {
      // try the next store
    }
  }
  if (kvEnabled()) {
    try {
      return await consumeQuotaKv(take);
    } catch {
      // try the next store
    }
  }
  if (!blobEnabled() && !kvEnabled()) {
    const quota = await readQuotaFile();
    const remaining = Math.max(0, quota.limit - quota.count);
    if (remaining <= 0) {
      return { ...withRemaining(quota), consumed: 0 };
    }
    const consumed = Math.min(take, remaining);
    quota.count += consumed;
    await fs.writeFile(
      QUOTA_PATH,
      JSON.stringify({ date: quota.date, count: quota.count }, null, 2)
    );
    return { ...withRemaining(quota), consumed };
  }
  throw new Error("quota store unavailable");
}

function emptyGoogleQuota(date = jstDateKey()) {
  return withGoogleRemaining({
    date,
    places: 0,
    geocode: 0,
    placesLimit: GOOGLE_PLACES_DAILY_LIMIT,
    geocodeLimit: GOOGLE_GEOCODE_DAILY_LIMIT,
  });
}

function withGoogleRemaining(quota) {
  const placesLimit = Number(quota.placesLimit) || GOOGLE_PLACES_DAILY_LIMIT;
  const geocodeLimit = Number(quota.geocodeLimit) || GOOGLE_GEOCODE_DAILY_LIMIT;
  const places = Number(quota.places) || 0;
  const geocode = Number(quota.geocode) || 0;
  return {
    date: quota.date,
    places,
    geocode,
    placesLimit,
    geocodeLimit,
    placesRemaining: Math.max(0, placesLimit - places),
    geocodeRemaining: Math.max(0, geocodeLimit - geocode),
    configured: Boolean(process.env.GOOGLE_MAPS_API_KEY),
  };
}

async function readGoogleQuotaFile() {
  const today = jstDateKey();
  try {
    const data = JSON.parse(await fs.readFile(GOOGLE_QUOTA_PATH, "utf8"));
    if (data.date === today) {
      return withGoogleRemaining({
        date: today,
        places: data.places,
        geocode: data.geocode,
      });
    }
  } catch {
    // new file
  }
  return emptyGoogleQuota(today);
}

async function readGoogleQuotaBlob() {
  const today = jstDateKey();
  const response = await blobGet(GOOGLE_BLOB_NAME);
  if (!response || response.status === 404) {
    return emptyGoogleQuota(today);
  }
  if (!response.ok) {
    throw new Error("quota store unavailable");
  }
  const data = await response.json();
  if (data.date === today) {
    return withGoogleRemaining({
      date: today,
      places: data.places,
      geocode: data.geocode,
    });
  }
  return emptyGoogleQuota(today);
}

async function writeGoogleQuotaBlob(quota) {
  const response = await blobPut(
    JSON.stringify({
      date: quota.date,
      places: quota.places,
      geocode: quota.geocode,
    }),
    GOOGLE_BLOB_NAME
  );
  if (!response.ok) {
    throw new Error("quota store unavailable");
  }
}

async function consumeGoogleQuotaStore(kind, readFn, writeFn) {
  const quota = await readFn();
  const field = kind === "geocode" ? "geocode" : "places";
  const remainingKey = field === "geocode" ? "geocodeRemaining" : "placesRemaining";
  if (quota[remainingKey] <= 0) {
    return { ...quota, consumed: 0, kind: field };
  }
  quota[field] += 1;
  const next = withGoogleRemaining(quota);
  await writeFn(next);
  return { ...next, consumed: 1, kind: field };
}

export async function googleQuotaStatus() {
  if (blobEnabled()) {
    try {
      return await readGoogleQuotaBlob();
    } catch {
      // try the next store
    }
  }
  if (!blobEnabled() && !kvEnabled()) {
    return readGoogleQuotaFile();
  }
  return emptyGoogleQuota();
}

export async function consumeGoogleQuota(kind = "places") {
  const field = kind === "geocode" ? "geocode" : "places";
  if (blobEnabled()) {
    try {
      return await consumeGoogleQuotaStore(field, readGoogleQuotaBlob, writeGoogleQuotaBlob);
    } catch {
      // try the next store
    }
  }
  if (!blobEnabled() && !kvEnabled()) {
    return consumeGoogleQuotaStore(field, readGoogleQuotaFile, async (quota) => {
      await fs.writeFile(
        GOOGLE_QUOTA_PATH,
        JSON.stringify({ date: quota.date, places: quota.places, geocode: quota.geocode }, null, 2)
      );
    });
  }
  return { ...(await googleQuotaStatus()), consumed: 0, kind: field };
}
