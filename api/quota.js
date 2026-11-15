import { googleQuotaStatus, quotaStatus } from "./_quota.js";

export default async function handler(_req, res) {
  res.setHeader("Cache-Control", "no-store");
  try {
    const quota = await quotaStatus();
    let google = null;
    try {
      google = await googleQuotaStatus();
    } catch {
      google = null;
    }
    res.status(200).json({ ...quota, google });
  } catch {
    res.status(503).json({ blocked: true, error: "quota unavailable" });
  }
}
