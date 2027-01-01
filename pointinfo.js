/*
 * pointinfo.js - replaces soilMoistureHandler.php + fetchSoilMoisture.py
 * GET or POST  /point-info?lat=..&lon=..   ->  { soil_moisture, NDVI, mean_emissivity }   (same keys as before)
 *
 * The Earth Engine service-account key NEVER goes in a file of the site or of the repository:
 * put the WHOLE content of the key json in the environment variable  EE_PRIVATE_KEY_JSON  (Render > Environment).
 * Optional: EE_PROJECT (default: the project_id of the key), ALLOWED_ORIGINS="https://mapgisonline.com,https://www.mapgisonline.com"
 *           POINTINFO_RPM (requests per minute and per IP, default 30)
 */
const ee = require("@google/earthengine");

const DAY = 86400000;
const cache = new Map();                      // key "lat,lon (rounded)" -> { t, v }   (the values change slowly: 6 h)
const CACHE_MS = 6 * 3600 * 1000, CACHE_MAX = 5000;
const hits = new Map();                       // ip -> [timestamps]
const RPM = +process.env.POINTINFO_RPM || 30;

let ready = null;
function init() {
  if (ready) return ready;
  ready = new Promise((resolve, reject) => {
    let key;
    try { key = JSON.parse(process.env.EE_PRIVATE_KEY_JSON || ""); } catch (e) { return reject(new Error("EE_PRIVATE_KEY_JSON is missing or is not valid JSON")); }
    ee.data.authenticateViaPrivateKey(key, () => {
      ee.initialize(null, null, () => resolve(), err => reject(new Error(String(err))), null, process.env.EE_PROJECT || key.project_id);
    }, err => reject(new Error(String(err))));
  }).catch(e => { ready = null; throw e; });         // allows a new attempt at the next request
  return ready;
}

function compute(lat, lon) {
  const point = ee.Geometry.Point([lon, lat]);
  const now = Date.now(), iso = d => new Date(d).toISOString().slice(0, 10);
  // latest valid pixel of a collection (the most recent image is drawn on top); empty collection -> null
  const latest = (col, band, scale) => ee.Algorithms.If(col.size().gt(0),
    col.sort("system:time_start", false).mosaic().select(band).reduceRegion({ reducer: ee.Reducer.first(), geometry: point, scale, bestEffort: true, maxPixels: 1e9 }).get(band), null);

  const sm = latest(ee.ImageCollection("NASA/SMAP/SPL4SMGP/008").filterDate(iso(now - 10 * DAY), iso(now + DAY)).select("sm_surface"), "sm_surface", 11000);
  const nd = latest(ee.ImageCollection("MODIS/061/MOD13A1").filterDate(iso(now - 120 * DAY), iso(now + DAY)).select("NDVI"), "NDVI", 500);
  const em = ee.Image("NASA/ASTER_GED/AG100_003").select(["emissivity_band10", "emissivity_band11", "emissivity_band12", "emissivity_band13", "emissivity_band14"])
    .reduce(ee.Reducer.mean()).reduceRegion({ reducer: ee.Reducer.first(), geometry: point, scale: 100, bestEffort: true, maxPixels: 1e9 }).get("mean");

  return new Promise((resolve, reject) => {
    ee.Dictionary({ sm, nd, em }).evaluate((r, err) => {                  // ONE round trip for the three values
      if (err) return reject(new Error(String(err)));
      const num = v => (typeof v === "number" && isFinite(v)) ? v : null;
      const o = { soil_moisture: num(r.sm), NDVI: num(r.nd), mean_emissivity: num(r.em) };
      if (o.NDVI !== null) o.NDVI = o.NDVI / 10000;
      if (o.mean_emissivity !== null) o.mean_emissivity = o.mean_emissivity / 1000;
      resolve(o);
    });
  });
}

module.exports = function mount(app) {
  const origins = (process.env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);

  app.all("/point-info", async (req, res) => {
    try {
      if (origins.length) {                                              // browsers only: the site itself (other sites cannot use the service through a browser)
        const o = req.headers.origin;
        if (o && origins.indexOf(o) < 0) return res.status(403).json({ error: "Origin not allowed" });
      }
      const ip = (req.headers["x-forwarded-for"] || req.ip || "").toString().split(",")[0].trim();
      const t = Date.now(), arr = (hits.get(ip) || []).filter(x => t - x < 60000);
      arr.push(t); hits.set(ip, arr);
      if (hits.size > 20000) hits.clear();
      if (arr.length > RPM) return res.status(429).json({ error: "Too many requests, try again in a minute" });

      const src = req.method === "GET" ? req.query : req.body || {};
      const lat = parseFloat(src.lat), lon = parseFloat(src.lon);
      if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return res.status(400).json({ error: "Invalid lat/lon" });

      const k = lat.toFixed(2) + "," + lon.toFixed(2), c = cache.get(k);        // ~1 km grid
      if (c && t - c.t < CACHE_MS) return res.json(c.v);

      await init();
      const v = await compute(lat, lon);
      if (cache.size > CACHE_MAX) cache.clear();
      cache.set(k, { t, v });
      res.json(v);
    } catch (e) {
      console.error("point-info:", e.message);
      res.status(500).json({ error: "Earth Engine request failed" });        // details stay in the server log
    }
  });
};
