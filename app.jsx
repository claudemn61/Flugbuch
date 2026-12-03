const { useState, useEffect } = React;

// ── Home Screen ──────────────────────────────────────────────────────────
// Landing page shown before the Flugbuch app. Each tile links to its own
// page (Flugbuch, Statistik, Ausrüstung, Reisen) — all fully built now.

function useIsWide() {
  const [isWide, setIsWide] = useState(typeof window !== "undefined" ? window.innerWidth >= 768 : false);
  useEffect(() => {
    const onResize = () => setIsWide(window.innerWidth >= 768);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return isWide;
}

// Reads flight keys from the same IndexedDB database the Flugbuch app's
// storage shim uses (flugbuch-db / store "kv", keys prefixed "flugbuch:").
// Falls back to localStorage if IndexedDB has nothing (e.g. very first load
// before any migration has happened).
// Bewusst ein eigener Massen-Scan statt window.storage.list()+get() pro
// Flug: window.storage hat keine Bulk-Lesefunktion, ein Einzel-Get pro Flug
// wäre bei vielen Flügen spürbar langsamer als der eine Bulk-Read hier
// (getAllKeys+getAll in einer Transaktion). readServiceUrgency direkt
// darunter liest dagegen nur 3 Einzelschlüssel und nutzt darum window.storage.
async function readFlightStatsFromStorage() {
  const PREFIX = "flugbuch:";
  let total = 0, biplace = 0, hikeFlights = 0, found = false;
  const startSites = new Set(), endSites = new Set(), gliders = new Set(), reisen = new Set();

  function tally(f) {
    total++;
    if (f?.customFields?.passagier && String(f.customFields.passagier).trim()) biplace++;
    if (f?.hikeTrack?.length > 1) hikeFlights++;
    if (f?.site) startSites.add(f.site);
    if (f?.customFields?.landung) endSites.add(f.customFields.landung);
    if (f?.glider) gliders.add(f.glider);
    if (f?.customFields?.reise) reisen.add(f.customFields.reise);
  }

  try {
    if (window.indexedDB) {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open("flugbuch-db", 1);
        req.onupgradeneeded = () => { req.result.createObjectStore("kv"); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const entries = await new Promise((resolve, reject) => {
        const tx = db.transaction("kv", "readonly");
        const store = tx.objectStore("kv");
        const keysReq = store.getAllKeys();
        const valsReq = store.getAll();
        let keys, vals;
        keysReq.onsuccess = () => { keys = keysReq.result; if (vals) resolve({keys, vals}); };
        valsReq.onsuccess = () => { vals = valsReq.result; if (keys) resolve({keys, vals}); };
        tx.onerror = () => reject(tx.error);
      });
      entries.keys.forEach((k, i) => {
        if (typeof k === "string" && k.startsWith(PREFIX + "flight:")) {
          found = true;
          try { tally(JSON.parse(entries.vals[i])); } catch {}
        }
      });
    }
  } catch (e) {
    console.error("IndexedDB read error:", e);
  }

  // Fallback: check localStorage too, in case IndexedDB is empty/unavailable
  // (e.g. right after an update, before flugbuch.html has run its migration).
  if (!found) {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(PREFIX + "flight:")) continue;
        try { tally(JSON.parse(localStorage.getItem(key))); } catch {}
      }
    } catch {}
  }

  return { total, biplace, hikeFlights, startSites: startSites.size, endSites: endSites.size, gliders: gliders.size, reisen: reisen.size };
}

const GERMAN_MONTHS = {
  "januar":1,"februar":2,"märz":3,"maerz":3,"april":4,"mai":5,"juni":6,
  "juli":7,"august":8,"september":9,"oktober":10,"november":11,"dezember":12,
  "jan":1,"feb":2,"mär":3,"mar":3,"apr":4,"jun":6,"jul":7,"aug":8,"sep":9,"sept":9,"okt":10,"nov":11,"dez":12,
};
function parseDateStr(s) {
  if (!s) return null;
  const str = String(s).trim();
  const m = str.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/);
  if (m) {
    let [_, dd, mm, yy] = m;
    yy = yy.length === 2 ? "20"+yy : yy;
    return new Date(+yy, +mm-1, +dd);
  }
  const m2 = str.match(/^(\d{1,2})\.?\s+([a-zA-ZäöüÄÖÜ]+)\.?\s+(\d{2,4})$/);
  if (m2) {
    const [_, dd, monthName, yy] = m2;
    const monthNum = GERMAN_MONTHS[monthName.toLowerCase()];
    if (monthNum) {
      const year = yy.length === 2 ? "20"+yy : yy;
      return new Date(+year, monthNum-1, +dd);
    }
  }
  return null;
}
function addMonthsToDate(date, months) {
  const d = new Date(date);
  d.setMonth(d.getMonth() + months);
  return d;
}
function daysUntilDate(d) {
  if (!d) return null;
  const now = new Date(); now.setHours(0,0,0,0);
  const target = new Date(d); target.setHours(0,0,0,0);
  return Math.round((target - now) / 86400000);
}

const RESERVE_LABELS = { solo_int: "Solo integriert", solo_ext: "Solo extern", biplace: "Biplace" };

// Reads Reserve + Schirm data from the same IndexedDB the Service page uses,
// and returns the single most urgent entry (soonest due date, overdue takes
// priority) so the Home tile can show a live "Nächster Check: <name>"
// preview instead of a generic placeholder.
async function readServiceUrgency() {
  let reserves = null, schirme = null;

  // Single-key reads (nicht der Massen-Scan, den readFlightStatsFromStorage
  // braucht) — dafür reicht window.storage.get direkt, inkl. dessen
  // eingebautem localStorage-Fallback.
  async function readKV(key) {
    try {
      const r = await window.storage.get(key);
      if (r) return JSON.parse(r.value);
    } catch {}
    return null;
  }

  reserves = await readKV("service:reserves");
  schirme = await readKV("service:schirme");
  const gurtzeuge = await readKV("service:gurtzeuge");

  const candidates = [];
  if (reserves) {
    Object.keys(reserves).forEach(id => {
      const slot = reserves[id];
      const lastCheck = (slot.checks && slot.checks.length ? parseDateStr(slot.checks[0].date) : null) || parseDateStr(slot.purchaseDate);
      const nextDue = lastCheck ? addMonthsToDate(lastCheck, slot.intervalMonths||12) : null;
      if (nextDue) candidates.push({ name: slot.title || RESERVE_LABELS[id] || slot.name || id, nextDue, days: daysUntilDate(nextDue), kind: "reserve" });
    });
  }
  if (schirme) {
    Object.keys(schirme).forEach(id => {
      const slot = schirme[id];
      if (!slot.title && (!slot.category || slot.category === "–")) return;
      const lastCheck = (slot.checks && slot.checks.length ? parseDateStr(slot.checks[0].date) : null) || parseDateStr(slot.purchaseDate);
      const nextDue = lastCheck ? addMonthsToDate(lastCheck, slot.intervalMonths||12) : null;
      if (nextDue) candidates.push({ name: slot.title || slot.name || slot.category, nextDue, days: daysUntilDate(nextDue), kind: "schirm" });
    });
  }
  if (gurtzeuge) {
    Object.keys(gurtzeuge).forEach(id => {
      const slot = gurtzeuge[id];
      const lastCheck = (slot.checks && slot.checks.length ? parseDateStr(slot.checks[0].date) : null) || parseDateStr(slot.purchaseDate);
      const nextDue = lastCheck ? addMonthsToDate(lastCheck, slot.intervalMonths||12) : null;
      if (nextDue) candidates.push({ name: slot.title || slot.name || id, nextDue, days: daysUntilDate(nextDue), kind: "gurtzeug" });
    });
  }

  const KIND_LABELS = { reserve: "Reserve", schirm: "Schirm", gurtzeug: "Gurtzeug" };
  const overdue = candidates
    .filter(c => c.days < 0)
    .map(c => ({ ...c, categoryLabel: KIND_LABELS[c.kind] }))
    .sort((a,b) => a.days - b.days); // most overdue first

  // Next upcoming (not yet overdue) Reserve packing date — separate from
  // the overdue list, always shown so a Reserve check due soon doesn't
  // stay invisible until the day it's already overdue.
  const upcomingReserve = candidates
    .filter(c => c.kind === "reserve" && c.days >= 0)
    .sort((a,b) => a.days - b.days)[0] || null;
  let nextReserve = null;
  if (upcomingReserve) {
    const soonDue = upcomingReserve.days <= 30; // gleiche Schwelle wie unter Wartung
    nextReserve = { ...upcomingReserve, categoryLabel: "Reserve", color: soonDue ? "#fcd34d" : "#4ade80" };
  }

  return { overdue, nextReserve };
}

// Selectable glider marker variants — colour/pattern options the person
// photographed and cropped themselves (see Settings > Schirme). Background
// removal: erode the white mask slightly first (border_value=1, treating
// "beyond the image edge" as background too) to break thin bridges between
// the true background and enclosed white design elements near notches in
// the silhouette, then dilate the border-touching regions back out — this
// keeps chevron patterns etc. opaque while still clearing the real
// background. Chosen variant is persisted ("gliderVariant" storage key)
// and used everywhere the glider marker/reference-point icon appears.
const GLIDER_VARIANTS = [
    { id: "custom", label: "Eigenes Symbol", type: "text", char: "" },
    { id: "wisp2", label: "Wisp 2", type: "image", dataUrl: "data:image/png;base64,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" },
{ id: "v3", label: "Artik", type: "image", dataUrl: "data:image/png;base64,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" },
{ id: "v10", label: "Pi3", type: "image", dataUrl: "data:image/png;base64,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" },
{ id: "v11", label: "BiGolden", type: "image", dataUrl: "data:image/png;base64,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" },
{ id: "v12", label: "Mentor", type: "image", dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABeCAYAAACkVx9EAAAi3UlEQVR42u2daZgdV3nn/+85p6ru2vtubZZkS7pt5E02tnFwyywBbAdCuI2TSfJABsyiDM8kEBgmD3QLkkwWhkyeiZnEkwAPSSZW3zAJGDwQYqtlggFbNsZ2tzes3Vp6X+5SyznnnQ91u9VqS0KWJbG4Xn3o7ntLdeue+p3/u9RZgMReihEACQC9vb2vyeVyj3uex42NjTs2b97cUT9GJs2U2PkyVYdvUzabfVgIERJRKIQoZ7PZvy0UCrmlkCaW2Lk0CUBs3rw529LScreUkgFoABEAllKGbW1tv0VEi8cmTZbYuXS9ioiwbt26PsdxZpbCByAgIk6lUo8WCoWupWqZ2Okt6aVn3k72qquuykxOTv6mMaahDt5C+0lmtlrrDXNzc1uFEEn7JgCecwW0s7Oz3dVq9WZmpmXtRwCstTY9PT39jubm5jwAW389sQTAl99GzEyzs7M3GGPamJmXwSUQE0hhGF6Tz+d76gAmlgB4TtTPXH755ZkgCN5grc0AMCdRNwLA1toW3/dfXVdJSto4AfBcAMhE1BRF0ZYl4ImTgWqtzVQqlV/o6elJJ244AfBcwEcAMDU1dXEURZ2x9z0pVIvxYBRFV6bT6VzihhMAz0nywcwUhuEVdfd7WqiYGcaYFdba7iXnSCwB8Ozd7/XXX5+q1WqbAXg/xq0uxIFZrfWmpByTAHguzB46dCittd64pPxyOlWz1trU/Px84T3veY+DuF6YqGAC4FkrIKSUDVrrlctfP5UCAlDW2o27du1KJXFgAuDLTkAAdFtr86dJQF4EZhRFa+bm5rw6kIklAJ5d/EdE8H1/FTOfCUy0xA93KKUak0QkAfDlGO/YsUNqrdcws3OG7pSYGdbanBCi/Qzc9ivakhEbP0YBP/vZz3pa61XM7MYAUn3E1WmojX21y8wXCUGwlpfGh4m9kgFcyGQHBwcJGMToaImA0uL7Y2Nj1NGxjed/8Hk13vgNW6vVPGbuEUQUy99J+Ft4gRf/ZmZWtVrQfd8nPqn+5B/+QeavvFIUATNSKNAwgI7R0SUwFlEoFOt/D2JwcJCJiF8pvfznErLBQdBSuAqFAgHDAPoADGN0dBsDRZQKdWy2S/tigWIAyJEQX2drX4t4DKD8Me1mFv6zctUf6FBvP3WTEwBDGAAVR0FACYXCCMVXuHCtwGgd1kJhiH/eAKWfbcgGaXS0l4ASxsYK1IdhAEDvtg4ulYooFYqM7WBA8HKJIkG4/xO/oACoPPJizxHfmZ0uy4zyRJt/UHA2bFjX0IBvPjfZ+rlHp74UGFzqStKSoECAJMATAmIZT5FhGxpmzZArcuKrH+/r+VPhZeek1VZyGETlWuA7qSDK90RRVTLJyHQ0Wn399StDcfuXDQOAZbyofDhgRXG0REUA7YU7aRh9GB4GOjpGOVbQEf5ZBPNnBsCBgQERwwYUCiMUszaM0Y5tXBoqWtBSyAR46G753e9+1rWqQ82Up5Sa2pNrzOWaTRhkDTl5yeFqrbndgtuZOV/T3G0ZOTAyRKQIaFSCnchCTdZMOwDpSgEpKM5EmOGKBYfMYBCICJYBbS2sZQhC2ODJebashYABSGvLoQCXpaAZQeRbYE4QJlyJA0RiRghn3nVwLNTe0VBPl0XkBZW2lYE1TcFt3VeH4tN/oNnaJYASACMGbuoT6OtD7+golxbd+k8/lPTTD1wJhbEx6u3o4JFSgbdj8LiiSQnWkfrXj7zRS0/tzTiubZquilyTNCtsZDbWtFnNoK7I2BZjuceR1EQgBbCUQrgQpKxhZZiFtQwhCCQkjDEw1gJCLQw1BRFBEMFGPnQUgdw0pFJgrusqW9igBrCFTGUhpARbA0CABEFHERQB0nHA1gIcn5OIABIsiCOwMQJkAI4CA99aripJVTAmlBDPpRw6IJUcV0oesIafn6aGGcdpCw9d/x+Cd7/nvT6MXrytAwOfFBgeFuhbcOO9XCiM8Pbt220C4Clcan9/SQAlFIsASsBIqcTbF0of0sVf6MBb/dE/db3DX8i1N2ZXBX71Uh3WVluj1weaezXbLmvJdSQ8IqQZ0gERmboiMTOYBCwAE/iWdMhWumDlsKMUYDWiyhzgZkCOR7o8xSABKE+yDomYkVtxKdzmDsw+/0Po8gxIKhhjIBwPzeteBZnKYuqp70MHNXjpDCOKbKRDVo3tUAQEMxMkvTSTl4GABekQUeCTJSI3nYNSitgaAghSCihBAANsDZREKMDGMEJtMCuIJiTRUSj1rJdK/SCTkj8KVeOxmezlU+K/fa76FscLoKO6Hr5DFm4aI6APo3W3PTRUtD9pdaSfCuiKwAdH7qTh7bvsUuB+59tBuvDNwfRVte902iC6Ymbq2FVhUFnH1qxzBXqIkDIM10K6bC0sAG0ZmglEZNmvcBiGTMqBdFxIx0FYrVIUBmheswHZjlWYP/gcVWfGAX+e0k1taO59DVa86d2Ubu3CzNMPY+KxXZjd+yRyKy/FiptvR/PGV8PJNqJ88BlMPHY/pp74NrKrNqHjmjehcd3lIOVi5pmHMbb7XzH+0L1oWLURjZuuR+vlrwUJhaMPfgVHHrwHM/ueYtfzkGm7iBs2XIWgUuXxH9wHEdUg3CxCaxhRCAcaEBLWyZByXAgwASyEEHClgCSGNcYCqIE4AIt5IWivl0o/lG1sezJQ2ecOmtV7g9/5m9l3X+L5MZCMIiA/OHATDaMPo6OjPDQ09BOBkX4y0PWLYrGIkZE7CYvQCfwnNt6mP/4/mS2Vf+nw545cE0xPvjryy5uZzVpXcJNhpAMDyai7QxJcC0Jrghp7ngcIAU0KulYhqQO09l5H6ZUbaf7AM4gmDpKZm0BqxQasvuV96Hr1m6AyDYjmJlE5th+zz+xGc+E6NG24BlaHYGsg3DRgDcK5STjZJpBS0LUy2GpILwPhpMA6AikFNhrarwBsodJ5COkgmBmDyjZBuh5MUI37lZdBODeJ8R/sRKqpHfnVm+DkW8BGY37/KF74xucx/ui3YN08Mj3r0HrJFahNvMAvfPde9mfGOZ3OAEQIwoCN1nAdRSqdh4kxpZSkODEiGIdQM8yBgdzneN6/59q6H2HV+sTjrb+4/9r/8oHyFqEisEURvAzGkiW6MDVLupAxHQD0jo5S7FrJgiS+YKOUHBxsuNR/6LLK5MQv+nMT18KG6yTZZsvIhpYoYhFH/Uw2YGZBBMdqCiuz4Fwr2tZfTtH4PjJBlSrTE2i6+DJcfOt70XXDW6GyDdB+FeHMGGpH9yK/djPcxnZElRlYoyGUC+l4EMqFiXzo2jyIJIgUrA0AIgjpgk0EZoZSWRBJGFOFtRGIBJgtiASkzIBIQusKmONzs9FgthDCAwBY60MoDyqdBxsNE9ZgdQQQoNJ5kFAIJg9DKBduQytIOWCjURs7gEP3342xB4YAa6DaV8HruYTt7DjGHrqXQ8PMXg6eEiyJ4QchCeWIjKtIsoFl5rRA1RCVQ5ZP5ppavpNr6XrwUNj2+Oo///uJLUJGYEaxyPKDYzfReEcHFy+AKp53AHlgQGB0lAbHxmj7rgc0SOBJq90XPvKBpjZ66qqJyelbwvnpGxTpNQQ0BpZkoOMHWiBpq0HI7JeRch2ylqnqh+RKplxTK7pu+CWsuuUONKzaiGB2Ero6i8rRA2jecDXcxjaE5Smw0SAhIZQL4XgwQQVWR1AqB0EOjA1gOQRbDSFcKJmD4Rq0rcCTbTE0HECQCwCYC55GZMpoTG2CI/Kw0CBIWI4wHzwLbatoTBXgyByMDSEonqMemAkAQEq1w9gAxlRBJCGEVz83Q5sKLEcQyouTGhMB9flP0ktDeVkE08dgdQS3qQ1CeWATYerxXdj71b/CCz94AJINHEeyyLfz/NQEKxsi3dDIgY5dd9ZVRMwgNlFKohJB7HNT+Xvzre33HVBdo8U/G5ogEhpg8FBRlkpAsVBgOk/JC50fNwsq9RdF+9gY9e3qs4TtVigHj32k2OwHBzbPTk68Rdfmb5aw633DjYEVZEGwUWh8Y5mEQtZV5JdnSDtZWv+6Iq288a3w56cxvfcpKCXRueUNaNpwDUxQhQ4qEMoFCQXpuIhq82Bj4KgGCOGA2cDaENaGkDINQQoz/pOoRofR4G2Ap1qgRA6hmcF45QEcmvsaQj2F5vSVaE5fjobUBsz5z2C88u+Yqj4CzT7y7sVozVyHlszVKAfPY7zy75gLnoHlAHnvEnTlXo+m9GYEehITlQcxVXsEAKEjdxO68q9D3r0Exlbg63FM134IQQoduT64shmWQxAEBDng+vwnayNoU4ZQLkAEq8PFSoyTbQIbg6mnHoLxK1COg9zKDZg98DT2fuV/YeaJXRwYcMCCXY79SSRdyqTTMiUs2FjjSpqLIPamUpl71nc1fn1t26U/ot8fmoY14OIOOTx2J/X19dlzDeI5B3CoWJTtYwUa7oPdvv1Tdvfuh52r7/3dNY8dmd56aHzybZLo2kjbJg2ShgHfCKODKjscUaq5iwIIEkGZVDCP9hvfjnVv/xAaL74MbC2IAJJO/LghqEL7ZSiZhRApMOtYydhAySwYFhOVBzHjP4Gcux5ZdzUyTjdm/CdxaPZfMFV9FJGdhyubkFKdyLprMBc8jUq4DwQFQQqGfQAER+QR2fn42aXIgCBg2K+D4oDrKihFGgSCZh/MIaTIwNoQDANJKQCAtjU4MocGbxNCMw1fH4O2ZRAE0k4PuvNvRkfutdBmDvPhHswFT4EgsbqpH3lvA5jjBy2CFLierxlTheEQTroBJAQsW9jQh3RTAAQmHvkWnvr7P0S1UkHTyvWQgnh871N27tDzaGxuYUuKAJZpRdDGRsbyzMYW94cN+cyXni5H3yh//rmpfhJmqPgO2V4Yoz6cOxDpXLra4eFhMdw3bLdvF3b3wC2Z9PjzF6c5+LVj8+Ht+2aj7pTrpIMwRDkwxhHESpCYn59D00VrxeZf/yhar9gKEMGfPApTm0dL72vAbGBqFZCIwWOrwYghkyKFGf9xzPhPIOtejLTqghJZTNZ248jcNzFZ2w1rAxApKJFFSrWjFh2GYR9KZGPXCQPmKHZ95EKSVy9nM4hEHHrCgOrrDS3cdAIB9fcXxhkcf08ARGA2S35feJIs4u9k/dgFk1M/N8NwCMs+lMjDcgjDfvz/wVAii+78G9GR2wrmCOVwLyrhXriqDasai0ipThhTAcPG34EErI3P4WSboCvzMKEPr6kNBII/dRTP3/t5HPj6XQjKc9a3gl0FdglUgScz6RTWNVBZCBqxkP+cz2W+3HvnyB4iYYeGdkiUSjgXMSKdi6y21N8vRgpDvH27sHsHfjNVOfLdLVXf/48AXj/l6+798ywVG6uiskWunVh5lHVAAkxdN70T62+7A6nWLmg/VpnYzQiYWhlK5MBkEJqpOIsUWTgij/ngWRyY+SccLd+HyM5DwIEjGyHIga/H6mqViwu9dYgsawhyQRB117aIUjyCAHzBBqzE17D882gR0IXfwVwHWEPbah1IgkVU/90ipbqwovGt6M6/CUQS1fAALIfwVDsavI0wxoelEEQC1kQgEEg5cNJ5zD7/OPbf+zeYPrIfJBU8R5nJPU/x+P7nwblmeXGTS90ZRDWNfSlH/m1bY+OOh1/z+wf7+99pdg58UvUBL0sN6WWrHiC2bv+U5oFPqqfHdlw+XQ5+Qwi+XQjqfHYiwGxgrROV2UllsPHtHxRrXv9rJJQbZ45CItXSCRPWgIigVAYMBtsIIAGGxVRtN/ZP/yPmg+dBRHBlKzzVihn/CYRmBo7Ig0gCzLDQADMEOSeo1Ylf92f3GT4tHb5JtBgDxkpXhSfbQKQQmikwW0iRQVfuZqxqegfy3qWLHY/ZgiChTQXCc+JyktEAA6QkqscO4Om7/zsf2rnDHp4LeFVrjtY0KBkajlzP3eNJ+UXh5T5/xV8/OQY2tHOgT/YNDpuzUcOzBnBoaEiOjIzw9k992j7725vbK+XZO0LGtlq10slBVTw3FemyddCRhmi+8nXiVe8aQNO6y6D9St0d1WEwBCUymAufwlj521Ayh7x7CbSt4IW5r2Ki8n0AXC9jcJxQsIYSaRCpxZjo5OOiXikWq6XlOGsmUiAQGBbaxl6kM3czsu4KVMMXUI0OoTl9BVY0vg2ebIc2ZWAxfJAgR0GmMpj54S48/nd/zM88+6x9VU+eFQz5k0dlUy4VKi/7UE7SXxau3XQPve/r1d1//V7nnsPd5qU+6qOzcbnDw4Ny69ZPaX5yh/vUndtvrfrV3w3C6NqxiQmnef2Vuv3Vt9ARn2jVxs1CKhdNm66FcBxwLYJUmRM+PtDHsHf67/DC3NcQmXkQCRA5QN0NKZFdjMmOXzCdRN0SO1kHJJKL7pvZxDXOuhJ6qgNrm38DPQ23Qoo4SQrNNBTlQAwg7cD6VQTzswAJSCXN+KP38wv/9CfEkwdlU3PLvPTcf0x1rv2DV/3RfQd3P/x9Z8+ePba/v9+cFwB5YEA80tMjt3xgW/TAr7S15zz8nq/tHXOVWmMgs6bzLe/nNbe9V6RbOoWEhdY6dql+BEkeZsOnMV75Tr2XSmhbwbHyfahFR+rxmlx4sn/8MxPQzhGackkEEseVC0lKXIqKa57lcB8aU5uwtvldyDvrYMg/PnGDAZnOonrsoNkz9Gc88e2ScK0vBJtHsjX/9268Hzt3MisMDmLr9u36nALIAwOiVOxV/Zf9avjE1WZd+bI1fxXK9Ot8rwnprov1ylvfL1pfdYM0lSrIEBgCQsRjNwMzdoLKLY1fFGUghLvMlSZ2wVw3qF5S0vFKSuTCcggp0ljV1I/VTe+EIxrrlQACLMAOgzyPpx/9NzP/9Pc5pYQjJ/fuT88d/PBfD9z3FTDbvuFhsXXrVn1OABwaGpJri0WxhSj60S24OvvuP/lL94o3X6e9fCRSWXKyDZKNJgolAjOOcrQHgR5DNToCQRKH576JSrgPjmyIVe4El26RTJX46QBxsfxUd9GRmUPeuxRppxvMBowIzekrsbrxdkjywB4BUlkAGka7ZurwrP+9//vZo/0f+8wW5hpjWBKdHsIfCyAzCwCCiPTzf/art+Xf+P4/9y65Zp3RiGCMIFhJNobqaOV+7Jn6AsrhXhAIlvVi8VYIL1G5nzUsScJYH5ajJYAaNHgbsL71DrSlrwNBgpmZiQ0UlDW1SB96+nNT/+/zn9j0sS/MM1tFRPqsAFwK39Effu+tsq3rr7zm7i72bRjoScWkBTOjGh3EgZkvY6yyC4IcSEovxhmJyv38qONC+cfYGpgNuvJvQM69GAyLvLseOXddlHFXCkNVaH/+LuVmP97c3DwHQJ4KwlPOihsYGBCPPHKX3LLlfdGxYwd/RTrpO12V74wq5XDf7N3Okfl7yXI82DEwkwAzHJFf7CWvyGrIz6XxYgViMRGhFECMI/P/CmYdF8xBSDs9zsVNv6kvarwFXqrtfUb7OHz48Efuuusin5klEZkzUsB46uIjimhLFM7xjb7Vd0shLhov7w6fmfifzqz/OElKLyYTpy78JvbzrY1i0cuB41FDhn00p7foS9veT2mnxyiRH2xuzn+mhJItoojlEJ4MQNq5c6fcuvVm/fQLpY1s3B2WpjZPV54Lj83f71iEpER28dlmInWJneCuSUCbeQiRjjzZIFzZVrVsP/ymy//xfzNbBcAuTrE+GYDMOxXQZ/75oV9ugZy6W6jg9X5QDQnCcWSO4gwpUbrETq+MDAtmHUJYFywPOsi87Ze27Hx0585Pqq19gwb1x3b0oqSjBBpuH6ap7CcGQPa/EglDEAIEmWSxib208JEYQKQcuFrzToXm/tuuvmdyeHhYLtQIxdK4b3h4UFA/mdn8J38RZH+bFocZmQS+xM5CCplAVmptNYN/IcL0uwYHQX19fcwcT9FYBLCEkrj55k/rr+6+tc2w/X3HEU1E0MzJAkaJvSwKJcckSjC2XfaWGzcRCfPIIz1yEcABHhBFANYa0jz7DoCv0pE1DJZEybJiib1cIYRksBECa4Tk3xl68D+nr77nDjM0VJQCAPqGIYhuN1977HU9ILNNSvJAZAFKth1N7FxlJfG8RqbbHPnoBtpOdu3a1wsxMDAg+sZ7GTAUGfMWBtYbAwtwsnhlYueOwcX5q2iD1Hd89au3Zq6++g4jgGFB/e80X37s7e1A9C4pRYoIBkwJgImdSxNMYCIIBv9y1BWsJRJW3HbbrxHAUHrqWgZdxpYtmAWS2C+xc+6JQdayZUYzKLgKAGhoiOWR3JvVyra5P4WgbfFKOEQnTkBILLFzYpbBVkmhImO/tH/PRe8ngPC1R968OuDZb0pBG4y1Ol7CLLHEzr0xWCsplNZ2v0fuOwVACE35dQCvsYYtJau5J3ae3TBbBggiFMFa8Tf/cmsepG91HOkxseUk+UjsfKkfx+t5SiUA0EMajf8mOtfUVoPoVfVdgJAUnhM7j+rH4HidYoD3jcx+bFpoXXstmButYRAn8CV2Pglkpngjn4CsGh3s6zPCsr0VhEx9G7QEwMQuQCICGGZDJFkQ0Q0MStc1Mon/ErsQrhgL0yMVgMZE9hK7kOoHBoGtBAiCORlPn9gF1T8iQiQFjQEGgsCWwToBMbELoH4sBAhAjcjbAwCKBEmlCNZgYVfHxBI7X7EfAQAzlOvoDEAQlnlCR3bEGjsOxHu5JE2V2HlTwXjZ2Hyo7XXMloSS2bc5MvVbDN4vFRGBLRIIX46fObN/C8e+otqGBDPY86RiRG/8+hO3NtFuZmf/7hv/UEp8yBo4HO+/Rz8NN5JfFL4un6TPeCkbqvBLmcDMy+sGxxuRTlOuYrA+i+96qsVbCQQ+r8/n+Xjtl5d9zvnhgI0QQlprD4Hlbyv/6Y+mALQLQV59JIzA2X7hOjQLoJwOkBfBsGx30oXflz6d4TiBP34Ix7uJnCbfAurzXug0d5FO8ubCS8sv3mg+eaxc77mOK9SZ1fP5jHqFNSfpiSd1bSc/zQntv+yg+D1mrh9zQlvTyT/2pM0YD9+Ll32kH7feECjet48aiczbVXl6n0MuX0RCLDTIKU/BHG9UBjrx2hbbkE5gKd7IlOu3g+iEC1zcZ5cWt5Z6UfdbLoNs4yB1aTxBgD45WgyAIwY0GJZBlgDDzESg49fLgAVH8XkAJiaALJhrRLALgC/cSOnKnrRDzXUtXpy5SgQylnUY2FG2PA9iyfakayYzmCUEeQREDE6BIYnASztT/Dd5RGgAs8OnLWxA0Ek2cmcGgVnw8Tsq6gKzpA9DiYV7Io/fhMXT1aFd2va8ML8jvjuMxZ/xKePmWEg4iLDEqxItfD5nwXi7qrhHPWZ0LPaA4xdr6ydeELP60+R4g4KFQatEgKD4ay1ctDUMa5kBWGJoBhuqL5HFDF3/DgYgQ9ayJvLBXMOSFZQItsqgWTAHdT1iMJdBCEBMxGQtizEInhEnvykWLMcI8oiU8HVkQ9f1aoCzeIyOLCnHYx3N1ayIATShJaGMVZJ9wwGDABM6Iu822oA8Gn1074cj337oOCwkY7dCisEvdK9s/o3u/KqDVZ5Symt/0RISmazLshLSnPqRVHqN9c2PlJQpYlQBygCoAsiAUYWhlEM21coIGqABpQCllg/VVLBW54DIPZFyYimEsMwN9SUlmQVSzDYHgIjJErMD4k7LyAOAjdAIYlXX8wzATSBywXAJyIGgGKyAeOfZ+tMMxQwlBZGQcS9iS/XdScExR7D13WnrAJMgIkGEnFLUlDV22mMDgMlwTFi94ShmS4CkjLu7MRbMHMWqQREzIstcg6EqwJMAagAmQJgGYZ4tpqUUkwQZsbRVYdxZy1HFIVlVbkYba20tmK8oyT452gQ1S15a8Myxbm0VG5XO2ep8SJm8y14ttH44w0Anmloz7KenNUZhnhgZIwD1/dLjje57ezu4v/+fzNmvW3MqT+I+AQQhgNSLPTQdA1YeBL4zDVg6vlP7qex7Z+KqD5zZtZ7qo8Tiu8yGSugXI8Nj1NvXwe3DY7QPa5QMD0sAICNl1ckTMA1XZcmFUbnWcSkMKbItDUzkgmoeM1o1wiZr0SRg28FotwbtxtguIrSBqZlhMxBwBaynXKFYAMZasGVLRIbr3k1JVe4JVS1NSliWRAIkpBCCLWACCpnJZ0O1KJATRHwoCrKHhZT7XYcPu649zIjGwWIaVK5OTWR9q3LGzLJp6PD0kZl5+6E357WgL5vjSR+/jJtvafmbxWJpsfU76q+NoojRXmDnzmG1iGV94+a+Oqh99WOHAWB4GH19vSdc2PDwyOLnPPvsEXrwwWfkF784HG68bP2R/c8fCiMdZQCYhVxICIFcLnd48+aLedu2z8hSqV8WiztOuZxEe/sIjY/3cnv7yOkDxr4+YHgYSzvY8YuMf/QO9p68UUvAnSN3UkfvNgZK6O8vARgCAB79XAkAuFQaCYEvLolblneaxT9fWH6PmC3dddf71KVvDOTzP5x20q1GtbTOpdhmm23Y0FOdcVePz6lLw4ALrb5/SSpAOzybkW1+CpZgyRr62n0fuIGP2R0iClfUojCEMhWr7LEwLUZm9OpHmxrcEVeY/Q/u2nSsaqrVvY/+kg7DruCBXa6ue9OTgGMJGCRgMAakWEJhpEDAcL1BT2zB3t5tPDIyQsN1Mvr6gNHPjZ6RdBUKhZMcNwgMAhgcxODgIC9JNl5O2UMB0CtXruw9evTot6Io6q4DSIg38KWGhoa/uO666z7+jW98I6q/fi7WMyFeDKRxRgnJYisMDtJJ26b+c3R09LTwj43FG1zHffe4fxkc7OXBwTtptLeDS6UiUCrycXh5CQsKBYSu34z0hy97oKFwTWV1kB3fUg3GbiIhr1Upp50e+odvr61NHf5KeXLWsVqWMrL92zPf7xj93sOvns1chtr2XVLjxNWwRLEIKhaLQBEYGSxQb28vj4yM0Ojoi6FZDsgCEPWA4GepDqYA6FWrVnUfO3bsW2EY9jKzrrc0CSHC1tbWj46Njf1lPdBeiH9+7h5oMPMi3MshLhSOC83o+HYujIA/9SnYhY7DzHJ4pJTmfc4G+HQrPfbNL2Ujt/sajfK+6/redogE6bqnpGI/RKFwEy04rKWAFQoFHhwcrFeR6JVQUJUATGNjY1MYhjt8339jHUAAUFLKuc7Ozl8/cuTIPcws6/C9Ygv6zEyDg4O0AOgHCwXCMDDeMcr9pVI9IWW1LJ4qyg8WCgQAn6vD9pPayv2nFEDu7u5Olcvl/1Eul9/D8ZJhDMBxHGesp6fnTfv37//BglomTXZyKHtHR2kk5iz2EENDQ3LnwIAqFosyXp43sVMAKAcGBlRLS8vHhRBBHbKAiNjzvGd6enpWLnHXif04IAfiJdqQQHdGJhCv9o7Ozs7bpZTz9SQjICJOp9O7GhoaWpbAmtgZNioSF3tmHXYhAPc87yARhUsLcEqpgytWrAiRzKt+6QAmdsYAct1jHBVClOuPvwiAFkLsvfHGG4OkTRM733Eguru721Kp1O665willJXOzs5310tLKoEwUcDzaRQEQSilPLiQcAghAqXU/mVqmVgC4PkBMJ/Ph0S0t54FExFVM5nMkSUjdRIAEwDPXyKyb9++MJ1O7yWigIgghJgIw3A6aZ4EwAsBIIQQ1nGcvfVMGFLKQwD8RP0SAC+IAjIzHMc5VC9GQym1r62tLUzaMwHwgqmg67rjQogZANZxnD0f+9jHApx+YF5iiZ0TkwDQ0tLSkE6nH5BSBt3d3b8s4ikNSQkmUcAL024tLS0BER0lIi2lPGStTTLgBMALZvTcc8+FSqnDSqnA9/2Z5S46sQTA85qICCFYSnlACHG4XC4nGfBZWjJs6OwA5IVBCcz8XBiGUdIsiQJe8Ew4nU7va2ho+G5bW1uQNEmigBcUPgDo7Ow87Lruw5VKJThw4ACAZCv5l2r/H5esEkS8HSaAAAAAAElFTkSuQmCC" },
{ id: "v13", label: "Mistral", type: "image", dataUrl: "data:image/png;base64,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" },
{ id: "v16", label: "Xi", type: "image", dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABeCAYAAACkVx9EAAANGElEQVR42u2da4wkV3XHf6eqp3dm9mF2vF68xgSbEZYz7bAEEmfFq3sNSBZO4kioxxIKGPKwIllKZCniA7JUNSIk+QDiq2NFCkFItrpJAoggkKJ0T6KAV7JZXr3AenvsNdhrr9cM3rV359V98qFubdfUdnu6e6Z7Xucvlapnqqum5tav/ueee6vuBVOv8tz6vcAcsAJ8LQiCfW6bWBGZBgmfALcC5wEFlt265Ps+gG/FZBqUfAfZt1LwLbn1tPtexorKtOHwJUKvutCric9NoPbkk0+OWBg2DQRAEQF43MG2nAAwCeQfpoA1mdat2NHeDFx0oDVTAC6735UcqAagacMU1+k+2Sb8agrI+XvuuedgClyTaaDhNx2G77Uw3H2zgmnt8Nt45JFHxoEPup87lVsM4ofNAU0bnf2+p0PdL7k03PopVRUD0BxwIxOQP3DrRhffvV1EbnQwWhkbgOskMKr/3dklrE1gHMhZGDYAN0INz/MA7ugSqKZbv8sANAA3IvzqfffddxB4e49l9k7nnCbTum/Qo10kIOlE5AnXb2wUmgOuOwG5NRVeu9nnbQ8//PC4g9EgNPWluAfkb1n99MsbLbFLLvURts0BTW012Wu9ERgBjlgiYgCuR+oy4Lf0CFIcqm82AA3A9ajpMtkbewRJUwCaDMC+EhA9ceLECHBDn8e4yYrRtK4MuFgsTgDzdN8Mk0xWvmrPBprWGx1uARb7BPDbrg5pAFoI7lv7gWyPdcD4exPOAZtWjAZgXyEYuC6VWPSy774+9t1V2p2vD6qKAmEYCoTkcmWp1W4QqAIFoMqJE7/2r1yZkNnZmQMJiHptTtn32GP/O1arfXf53LlzcuTIEQXI5XIKUKsVFULCMFQAEdHdepfvILZUwhCJoKoJQLUKs1Rh9rBCudHT8ep8VCb5T6I+3m7rck0XXV6g1YbY5fUoevn8eaFQoOBgrdWKGoZoFM13FqSyfSELJZfLSa1Wk2oVZmdnkklCR42NZrl8ZTELjInIQRcmr3fLqEs6PBcdDgK3AXf36YBLwJeBX7lz+w3wCvCS2/Yq8Kqqvgosjo2OLC4srqx1TJ9ikfzUlBQACJsRnNsTTNkusAFeBNqpti7mASPZDAuLy9eJyE1EjccTwG85F3ozsJeoW+2AA+9AIsHYLC0Al4DLDs7nHJhniIb/OOOagV5S1fOeyEon0vL5fKZQKJDL5bRYLDa3A5SyFYGbLpe987WazM7MNNtlkKqaFZGbiTr730L08OdtwGHgrQ62XpR0Tm1TRutpRllpczzpIwl8HTgHPO2c9Gngp8AvgAvjo9kXLi8sXbtXsegHU1MCNMMw3HJOKVsBuHK57NVqNZlJAecJNJo6KiJvJXop6HeBdwDvdM420gVU2uHiyxYpA22z1pS5e13A+TTwQ+AZ4CTw1NjoyAtXFpbTRPqlUpFaraauvHcfgEEQeIB36tQpLZdb4dT3YKWh14vIJNErkMeB3ybqUx1ZA7K0q+y0BCvd2L2WO19yUP4M+G/g/1T1rIgsrA7bQebBB7dPyF4XdEEQZNJ3s6oecG0ffw18B7hA55e+l926Qfe9ErthaboyWU6UUbvemTmgBHwcuH18LJuK1iW/VCr57pXSndEkUiqVfIpFPxlWnaN9HPgnlyG2K1CDbeOg7ATkSWAGuEtV961yxiDIlEolf9u6XT5yu6RuAf4C+IYLD+n3KOKCMtgGC+RKByDPAl8C7k7DuG1cMQh0VYXZhdci8JU20MUh1YDbfIdspLY9A3wOeN/Y6J5VIXpLglgslvy40u9C7B1ACDzbBjpzua25dILxCeATqnqodb2LvkskNz/Uxo43kvEA3g38G6tf3jHoti+MyWt2Hvh7Ek955/NBZlMcUVWlFLle7HgfAiqpE253N9myPWFM1hl/A/wziRe1gmCIIOrqzOgY8M02YdbcbmfWGZORbd4lLbdcZaOPsCy9uB4iItGJ3AL8FdH7sn7iBK9J27W+BfsfJ9my2grltUb5xK4Yt3JcAD6rqo+LyKVKEGSOz8ysbCiApVLJn56ebiAeeqb5aeALwIRMgtZ7ekxp22kjYN2KN+FG3Csy2QJR69RkkvuBpwLwQtWu+p3XBDAmWlUnmJNHgY+5TSvs8vkwYjh3KGC9dBHGIF4GPie3Zf+RxhKq6onIG/Y3e93AB/w+czLr4IsTi10/GYvWdz18sYllaI2L+A96eqn0qur1ItLUNXpTZE3nq/MnRINz7zHXM3XhhitED478XCb5KPCMlkq+TE83unbABHx/Cvy7g69h8Jm6cMMRB+HtWqcC3CHT041OTniNA1YqQeb48avO9x/OWm3AbVOvipPTF2WSY8DZdnXC1Y9GlUr+8eMzK0AeeIzWw6EGn6lX+c4Jb9Q63wYOhyKku/BaDw4EgSfT003gJq3zONELOmsmKibTGyjjIJzSOl+d8UeaBSqeJgzNA9fIPPVTUVXPwXejs1CDz7QREC4DH9HTy58/PvM/K5RK3qo6YJylaJ0/J+rns2zXtNHZcRPwZJLfAWpxfdDTIPAoTjeJ3ib7Iuzsng3TpmXHAKJ1HlXVEcIwCsFV8ERQrfMg0TgoNqi2aZBJyXuZk3tlZqZZqQSZuHnlZq3zE5lkv9atycU0MMV5xUnersfCUBoeoFrnU879mgafaZAuKJM0gXczJ3fNzND0VDUD/LFM2sR6puEkJI61jwF4zMmHgN9zGw1A0zDqggLcp3Vu9oAPuMeKbBRP07AyYiUaGOpdHvD+VKpsMg1aTReGCx6teXAt/JqG6YICHIvtsFVDtAcsTYMkL6ruxW3NvzTXM22m9hqAps0KwQAHM2tYZVeysL3rQ2q/jMg1dcBBySDdmWBthBVqEo5hvrRtUO4u2NLXXCajx2N0M07E4Ny5kPUEYQzgkE9Q23zWDtvXAlPafE4ec70N7HGbVdxT5K1xTO3ws/ZZPu3+z47H63AdpcfPQ4Mws8FAdVpLm6Wvf7zTjTIEx/R7AJZhXNgBmEbzDa4dbPzMAg3ROk2ZXPOA7UZoj0/E6+OErhDNFLQIvOZ+fo1o0pbXiYZ4eN1tj78z7/a96H4H0QOO8e8bbp8sMKp1RolmurzkjtvtjRS7nZc41wXgENG7DXcTDaiefHI83m8RuJdoopk4wfOIRgzY06Uj76f1QljsuE3gguu+inXQGchedx5jtKZ0OOC2TRC9p3vQrePfH0ic0163LdMnrO2mwVjrmVJ10fdipoO1ayrkdBN25h0Al9wFeMmB80Oi2X9ecdteAy4+//zzi9lsdvHQoUMLIrK8jeo8Kw7AduCeB7671euDquoBe+bn57MTExN7Hbx7HZj73ed40p87gTcRTWW2j9b0tV4XN3NjDaM6Jw6c69yXO807seQK9zngl249B7wIPA+8pqovAlf2j48vLDeWWV5a6enxGjfAoZTLZSkWi1Sr1asnWygUrn6vWq2u2q9QKLTuwHI5GpG6DFU3USFAwc1OuR49Ov9f3gMHP9yU6enbtc6PZXLVBYjd8Huq+v4wDP1c4m8We/g7yfNe9X/mckqxmCwHSZfNNcdyZfXyyy9rsVi86la9zAcy4kMmM8LlhaU9tObXO+Dc9YgD9W3ATW592C17O7hm7JwjRPOX8KNUeF0AfgD8i7vT7wJuVdXxPdlMt7E2Ajmfz1QqlUylUsmoajwHhRcEgaeqEi/bJZEEuP/++9/k3Dw5OWI8cOO/ugmqM1vcAa+WvbsWnqp67vr47nplKpVKptsqlgB7shlUNetgfB/wZ0SDWFadWaVHXv2yuJDxEaIJTL4FfH98LFu/fGWpw98pevn8lFCAw7mcUoapqZrukjlvRVURkZPA0YTzxa+xPgx8ntYL2TtGsVGEYSiEIblyNB1ulQgvN4lk29lKRzI+S8sr14nInUSzX/0R0UD2fyfA3xANy//NVXvl85nAzbxYq0WA7cYJldOZsIg0VPXrLtmIwYtBnI4qADsPwF5ADcNQTp3KyfmpmlCtMjs7u2oOQFXNiMhngB8ndi36QRBktsTw+1tXcWj9Qir0xnf+exKJmykFZqlU8vP51ARGbg43K7DeAPzLBIAxfBeBGwzA7mHcMXPSDTMEu/VdiYp0PGLsz1TVTyYsprVld2qPN69bP+vqeF6ibnPW9/24LqhWVAbgwAB86KGHzhE1tJMA8IyqmvuZBt8U43kewPdptZsqrd4RG1XMHHCw9UDndHOp359JhWmTATiwLA7gdCIxiac4NQANwKHpdCLkvvLAAw+8YACahhKC3fpOWv2aJ33/6jMcloSYAw5Ucdb7HFHjM0DdhWVrgjEAB18FBKhUKheAOOyebjab5n6m4d247rGr7zggP5moD5rMAYdWbnFTjDXBGIBDjsNRnS9+FepZA9AAHHo9EDgLXCyVShcMQNNm3LjHgO+5rjlLQMwBh+6A54EnXDi2sjQAhwvg0aNHfw1UHIAWfvvQ/wN0cGS0X4p/0wAAAABJRU5ErkJggg==" },
{ id: "v18", label: "Pi", type: "image", dataUrl: "data:image/png;base64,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" },

];
// Früher aktive Schirm-Icons, aktuell nicht auswaehlbar (aus der Einstellungen-
// Auswahl entfernt, aber fuer eine spätere Wiederverwendung aufbewahrt statt
// geloescht).
const GLIDER_VARIANTS_RESERVE = [
{ id: "v14", label: "Zenith", type: "image", dataUrl: "data:image/png;base64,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" },
{ id: "v15", label: "HP927", type: "image", dataUrl: "data:image/png;base64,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" },
{ id: "v17", label: "Vibe", type: "image", dataUrl: "data:image/png;base64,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" },
{ id: "v1", label: "Dunkelblau", type: "image", dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABdCAYAAAAiw23qAAABWGlDQ1BJQ0MgUHJvZmlsZQAAeJx9kLFLw1AQxr9WpaB1EB0cHDKJQ5SSCro4tBVEcQhVweqUviapkMSQpEjBzX+g4H+ggrObxaGODg6C6CS6OTkpuGh53ksiqYje47gf3/vuOA5Ij1vM9vsB2E7glZeK0mZlS8o8I0UvDI35bkFVVwV/15/xfh95b6fFrN///8ZgTfcZ1U/KHHO9AEjJxOpe4AreJx7zaCnilmAz4hPB1YjPQ896uUR8TSyxulYjfiGWqz262cO21WDxDmL7rO5srIk5lBNYxA58uLCgoQkJKvJ/+GdDfwm75G7Coz4TdQTUUyBFTNCJl+GAYQYysYIcpSLuHN/vLr6fnGgHT8BCh3N+kWgrHeBsjk7WTrSpeWBkCLhqu5qnhVIfZdowgNdTYLgCjN5Qz7Zv5JVo+2wRGHjk/G0SyBwC3RbnH0ecd4+p+QG4dL4AC1tiFx89eYkAACeGSURBVHja7X15lB1Xeefv++6tt/XrVreWtiXLQrYsEJJlzBLbkEDbECADieNJaBMCh8SEJTGTSYYJCZkhaWtiCCcZQgiMM0zOEEKYSSIRkpglDCSxFEzYjA0EKbZs2ZZla7PUknp5S1Xd75s/7q336r1+vWmDzLx7Tp/T9Wq7det3f996vwL6bTmNAPCGDRtGjDHfACBEJKVS6S4iAgDTH6J+u5CNiQhRFH0SgAJIAaREpJVK5c3hmD4I++2CNAMAg4ODP0pECiAJIHQAxBhz6qqrrloTWJL6w9Vv5539VJWiKPoKAAnsp+EvAaCVSuU3wrG2P1z9dt7Zb+XKldcxc8Z6mvvLWPCxsbGxUp8F++18NwsApVLpg3nG6wYhEenQ0NAr+rpgv51vy5fe+ta3RsaYh3OM1w3ABIAUCoU/7Ivhfjuvuh8ArF69+nnMLEH/014MCECNMQ9NTEzYvhjut/Mqfsvl8n9YQPxmf8LMbmRk5Oo8ePttkdndbws2JSIkSfLiJRzrVJWbzeYN/fHtA/B86X/uNa95TUFVr13KmKkq0jS9oT90/XY+9b/NzLyQ6M3+UgAaRdF9ITTX1wH7DHjODIhGo7FVVW0wNBYdTxHZdNlll60MoOyDsA/AcwNgmqbbVBUBUIsdr6o6PD09fUX+Gv3WB+BZNxF59nIOD3rg5v4Y9wF4rs0REZxzVy6DzVRV4Zzb3B++PgDPVfzqK1/5yiKA9csVpyKyqT+EfQCes/63d+/eVaq6ehkApECDG4IlLP2h7APwrNvU1NSoqlaWYdFSYMC1IkIBgH1DpA/AsxobUtVLMt1uOcwJYNXmzZsH+8O4cPvXmLFBADAxMdFilX379hEAHD++dRGm2d36b8/oqGLX1gCqHfOBS+M4Hg0uGFnOhBWRoZMnZ4cBTIfzFJjwO8f30djx47m+3jjvdUZHtymwCwCwdavv7x133KFBvC9nYnz/vszveR9UMXHHHeSBNI7jx/dSHjQeLLvkQg92dlMiwMkEA3dgxYoVvzo7W/ttBVIorDdNOk8ISh8AAjFBxYGIsHb10NVPHju1Vy/GGI6Pswf1jR7PuzMA79MMuDt2tCaa/v8EQJqYmKB9+/ZRnqH2jO5bNqgMMz79mc8Uv/a1h4tTSTo43awVGtIcmp6pDRRtoZLAjNQbtSKUCpZpVTOWIkNLylSG0oBIWk4FBKiJjF1BjLJLUutA1rMUGVUwQQwxWxAVarMzo2mzMQxiVShlvSXy/6oqCAQOkTciQJwHYGVw6CFiPkNQYWNTZkqJKBWRaSjNEEjBKtaaGVKdEedqhlWsLU47hzORjeJCierN1J0sRpQUCgMzxvJMtVSNV6+hqfEbR+PnXPPa2Mly8TTB4+Pt95Gx7NatWzWAVP81ArALaLuxZ88eWcgKJACf/dznil964IGhydNueCpOVrs4vaQWp6uT2K0FdERVVqcqI+KwSomGRGQQoiUQDTpRS0QRCCAmgAxEvc7fIioFNEdZHjCAhuP88QCBoSAIEkDZ986jCUwKj1FAJfWDxiZs++gcGQKD4JyAiMFMCD5Ef3XDYGK4wI7MBgSCC/1hYzrAy8wgKER87qtlAxFB6tI4MjZloilR12TmKeZo2pCehuqkMeaUMTgBNieKLCesLR+PCubUYKUyue05pVNvH3/7bFhUteC7HB8f5wygN94I2XHHHYrFz7uoAKSJiQnavXs3BxHZM056zz33lD6/+2ujT882L5uZSZ7h0uYzUqXLm6lcHqfxulR0DUSH0zStOrBRMKwxICaICLz+pRBRCCSE/RUqAhCgfvarEil5uAXIcQa5lk1B1AaeRxcACdvM/mdJQWBSJhAIKo4Cgvz5Lg2XMyDisK0AWxgCRBxUvSgmIpGMnojAxkCdg6iCDSuxgUv9+cQMDttKnu0ZTC5NoABZawlElKYpmBlRFEFV4URgTQRjLVwAbxRZqCpEUlhmkCicSxtRITpVsPY0VI5ZEx0pFe1TBD1oLJ4arJSfXFMtHn7PLa98mq6+Op7vnY+NTZgWKM8DWy4XgDQ+Ps67du0CugLzqkq3v/vO9ccnZ58dJ+nWRtzcSmKfFTvZONOojaqgpMpIReBE4ASwpDCWkSQpBooRVlTLytbKmelZTRIHDSRESqSqII8JqCKfbEIAQTxcgMBoSsYfFBhKyQPQb7MHHPy2AiA2IGhgNA/IAEA/xmRAzFCXhJHIttv7jSGIc5DQcWMY4hwgChgGGwNJU8/CzDAmAK57GwAzwzAjzbaNgWFGkiQKAMZaEEHTOAGzURNZOOfUOQdrDZgN0jghJlAURexEUKvVYQoRAIY4RaEQwRgDIkHEBEOoRcYcLxSip9jQY+XI7o+YHyyX6KHrNq87+La3ve1ML81obGyMbrzxRtmxY4dcEABOTEzwjh07GD7dKAOcef3rX7/94MHHfjAtrb6+unrD82PBRhhTSVXByqg1G4jjJp65YS1WDFU1TWJ59lVX6KqRITQaDXrmxssxumYVTc/O0soVK/CsKy+nL371W9jx+x+FOA3oo+yGbd0r/3/Yp8TBGJDwQg2UPMNRNwCVEZS2HGAZTORFngLE3BLBeQCKSxEQAhO2NRzPhiGpg6hXCYzxABXxz2KshTjn2ZvZb6cpVMQD0FoPQBGQMX5/kkACQK21cGHbGOMnb5xAQbDWqwhJksAYgyiKkCaJn63MWDk8oL/4hh9HuVjUBw8c0mMnJ3WwWsGhIyfw6BOHqVwq8kytTsdOnkaxVEbiHEgJq1YModGsIbLmWGTMw8ba+8tU+2b98CPfvPvuu/cTUZJ3XY2Pj9OuZej2tATgtbz59913X+XOO+/8oWPHjt0yOzt7U702syVauQGD67dAYSCSwo8eSaMZY9OG1fQrb/ppeu62Z1G5VCJRaQ1Ur7b3sUP4+Xf9DmZqDRgTgMamJXY9gsiDRhVg9k8p4tmOuSWeMwCpSOslKJEXuWG7ez+IAqN5QFHYVnhAI2O8cHzGgBmDdTNcS+SG/pko8gwZRGXHdgbI/HYUQdLUbxvTBqAI2FoYY5AmcdAALJgZSbMJYkZUKECcQ5qmiIoFpEmCW15+A37j9p/tcjQ5zMzWYS1jampWDx09rjayevjpU/qpz/0jvrnvAFWqVeNcglKpBKeKUmQwc+RxTU8efCQy9JWRNWu+8MxNm3Z/4AMfeCrPjBMTE7oYK9ICvzNCMP4tb3nL9v3797/x1KlTP1mr165wqWB25gyq667C8BXPTS0T4rjJkbWkqtRMEqwfXYmPvPedWH/pJWg2m/6lEMGJdLoxFDCGcHq2jje+83049NTTGBwoI0mSoGoZaDeonAuGQA8AirQAMAdgeQAZkznsWsdTFwNSOF9Vlg9AInCO8bJtFVkQgOoEzqUgJtjIg8ilKRD0PpcDZBRFSOMYIgITeXEaN5sgItgoAlSRxDFMFKFQKOCpo0fx73/mFrzjZ2/F7GwNYIbNmFy9ocPWBO3Kj88ffPxT+NhffQFFa9QaIw6qTkHFYsnUjh/CzMFvwzChVCpPDQwM7Fm5cuWuW2655dO33XbbaQAYHx83CzHinLWr4+PjZt++fQJAX/e6111XrVY/+PDDD//eyZMnXzwzMzMSN2NJ4tjZygqMbrmeiMCiwlCQsZZSEUBS/M6v/Ty2bt6EmZlZGMOZ0gYmAgfx5H9TlEplvOeuP8O9X/s2RoaHkGagIfLAUW9bMOf8wNm+IIIpiGvNbzODcuKaKCiQAbzBKmkxXvc25bfD+ZkVjWCpahDxWX809DXfd+2x3TJKsv1hsgHqLW0isLGtyed1StPB8MaYlqHW2g46ozEGIGqD2xiUigV8/VsPYvuWTdi8cT3SNIUBBTeFQlSQpimSRJCmCVQVL3re1Thw6Cnse/gJKhQKzMZymqRsmJVKVTWRdU8/8YiqojwzM/2sWq32b++///43btu2be3NN9984KMf/ehkDle6IAADWt0HP/jBNfV6/Q8OHDjw4cnJyW31et2ISOqcg40ibtZqPPKMq6kwPOoV7AAuawymZmbx6pdch9tu/THU63VEUW+R69lG/aB89xG8/4/+AgOVUstnQ0HEdoAm3IdyICJVkCqU2QO0B8BaYMwA1Y4itMDQAdAA5hbggtHc3qY5gMtAmwcoZQydMaLJXDfSAmDLEg9WMEDB1UNgEwUPgDex2FpAwzYxrI08Q+cA6YIKwcaAMzdQDrxJkuLgk0fwI2M3IDIcDDDqmGR+uDwrMhG2bt6I//OP30C9EaNQiDxwjSFxQsXqMNdPH+e0Pq0KSBzHWq/XV9Tr9RcdPnz457Zv3776TW960wMf+tCHZsbGxuzBgwelZyx4bGzM7tq1y73hDW94+Sc+8YlvHjp06OempqbIOefUa/1WRFjFAaUKqmvWQdIEzARVATMB5JXyV41dvyQLKDMWdn1+N+IkbtkFlDM+erFQiwEzUOb/79Yvun7TjCXz1+qcGT3+pzkgnXNO/i/LXMj61SV/8s/X3WHf5zB5oG03EvXqJqGdcEOdz6QABcOMQCBiiCjK5RK+e+Ag/vEb30ahWGz5QTv6lnP8N+IY6y9Zgxdfdw2mZ2bRFjoKJoXCYnDNZWg0ZoiYTJqmRlW1Vqulk5OT1SeffPIdn/70p79+6623/uSePXvSLMbeAcCxsTG7Z8+e9DWvec2bv/Od73zhyJEjlzebzZSISFWNiFA2IEIGa7b8AKKBQahLPfBUYY3BmalZ3PzSF+GFP/AcNBqNTpHZ1ZwTVCpl3PvAPuz+6rcwMFCGE+2tlNISvUV6/h3484I0B7QlWXrzHT/n+jrnoM6oLy18p44x6IR/xuDGRPirL34JzaQJY3jR5xcR/PhLb8BAOULqBEyAiIKZkCYJhtZdheLwpZDUG0gASESsqmq9Xk9PnDix8eGHH/7kq171qvcaY1qOWAAw4+Pj5nOf+5wbHx9/64MPPvg/JicnJRTgMZn15jttkcRNrNiwBSvWbgaceIoOinWaOlx2yQh+9z/9AqqVgZZTNP8CM51PFLCRxdOnp/HL7/kwpmdqMMRt4yEDU2YIqAZRkdvXMdu1rRNqK1bmdbTcdrcLp7tv2fEadFUi8i6Qec5n5iAeEUQot3W67Hp5EZzbn/VvjkgOIpZbIlrhXKcOKOK8G8dYqLgggUynH9EYMBNc6vVJYy1UBc45VCplPHroMFQEL3reNUiSJCd+22pGNj7OCTasuxQminDv/d9FIYqgKrDGIE1TFEplROUhxGeOIG3G3lp3DsxM8FXFpNFouGazObZ9+/YNTzzxxN+IiAEA3rVrl3vjG9/4kv3799916tQpZ7xeMmdaqAjUFlAdfQZUNIiyAGRixHGMt4y/CqOrVqERLLGFZmlkLT70ib/CY088hYFysePFLsYsLfd7TsTlmUa7jp3DMjnxrj2ujS4RqfPdv23IL8ja2oNRO1ixqx95yd+zvwuSIHV0TIMgz0sIEUF1oIr/ufPzuH/vfpSKxYy5euelMSGJY7zhx1+Ga7dsQqOewJAPFYIASWMUhlZhcO1VSNOkQ8UKRhITkZ2amoqPHj36ple84hXvB+DGxsYM33fffZVHHnnkI6dOnTLGW2XcmqWtASMoHIwtwBaqUHUtDmUiNJMUG9eP4mU/9HzvCF1A9IoISsUiHnjwEXz27+7FimoVzum8IFlokFuA69apuvW+HuKUuo6nJdxvPj2RluhYnW9y0ZKjAks8krqekeZOBMOEZurwh//rr5GKLKguAYATQSkq4LWvfimcpGGiZ+FOgoqitGIUZKht6Xfp+8xcmJ6eTo4ePfqO1772tT+xZ8+elN/73vf+yqlTp7Zkzp9O+g0qbFC8o+oI2HrLrOVWYUKSOGy6fB2GBoeQBspfONWT8cnPfwn1RuIjFqAFgaLz7DsbHa4Fgnn0xYWuT/MAVbvB32sC9AAxZeHD1ghwK3qtRPDJN9QyaLJR0A6Ucc56ae9rX7lLE8yJ1YFKCV//5/342rf2olAozGHB/BgRMVya4gVXb8boyhEkLm1JQAVDFTCmCFA0Z4Jk1/GqnDFnzpzRQ4cO/e5dd901wkePHr29VqspEXHHC1AFNIVKAhc3oLaEVVdcDUPSyn1rM7vgBdu3LC46FbDWYHJ6Gvf987+gXGw/9Nm8+IticJxD1sZS+qxdxKbdd1vEsFpoIrXLc1FP9icQUqf4h6/e31Md6Sb91DmMDFYwunoQSeKQM7ih4hBVV6C6ai2ca7YIrPPdEVSERUSmp6ev/MxnPvM2npycvISyo0W8JeMchAy4PITC8KUYWLsJa7Zcj3J1GFAHDulGhhn1ZoprNm/ELa98yeLiVx2iqIBPfeFeHDl6AoWC7ZpltCBrnU9wLeWa3W6f8wG4OQzfcplQK3+Meqhz804IXXyKtDllrlgsl8v4yrcfwtGnT6IQWR+3nqe/IgprLH7i1S/1vdTsfXkjSUBYecXVMOVhOCdwaYw0ieHSOCR1CNQbX1yv1/X06dNvt2maqoiQiCAqD6IysgbFoTUolodhCyWQNZAwleJ6A2Is4jSFgBGnKZqNBn765ltRrVRQbzTA87wEVUWxUMAjTx3DH+/6LErlUpZKteDLOxfwLRVkejbum2X0a9F+UD5nMeQ6dItr6o1AbblYcr7VnAWvPVSazLWiqigVIhw6chIf+fO7MfGLtyFNm/P2nQ0jSRL86Euux91f/DL2PvQ4yuUimAjWeKFfrI7gsmtfhsbsKaTNGuLaNOLZM3D1KbhmDZAEHEXkcwdkvVUVKq64BENrr4KpDiMlA5c41F0CajRC2IxQLhZRLZVQKZegcBioVBA3Y2y5Yj1e8eIfQBw3YbrcEPkX65VQg49+8rM4cXIKa1atRDOO/RAuAIDufYsxWf6+iwHrbMCtZ8uwpJm63qWZeT2PWpCjnIJPGcnkxKiiu+5RW1+fI3Pm+AO7dWARweBABX/9d1/GLa94Ma555iY0mk0Ypp7+SOcEpVIRP/Xqm/CO+z+MJE3BBCSp87Fql8LaArg0jKiyGuU1BgwFXIy0NoXaycOYnXwSLp5FnCZqB9ZtAY+sgxqDoWoZ60dX4fJ1o1g3uhqXrhrByPAghgYqGKhUUC4WUChGMAxEkQURoViMoA5IU/HrIcKDcc6fJKIoRBaPPHkE/3DvfahWynAhvNQzOrIEQ2EprEVdvrtzYrwLkEqe17u87UIL2TI5lZDa+9tuzi51MRdGzIw8bd+n5eUI76rWSPBnf/P3uOadm0J4ce7Eo5CnGMdN3HT9Nfhvd7wdk2emkTpFrVZHnKQ4MzWNmVodp6dncWamhqnpGqZm66glQFqoorj+2RhYtxmzRx6CNk+TrVyyAT947bPx6huvxzVbn4VVI8PnXblXcSA22PP17+DM1AwGq9XgjF06cM7qvj3OV70wyx20y/Uwh7lbFiN1AGI+p8xS+qmt5QYE7XIG9YoY9mRtIjhxGChX8E/f2ocjT5/AutHVqDeaLXXKgzRYsUwQZURMeNmLrlvg6oI4TTBba+D0mRkcPTGJRx4/hL0PH8R3HzmEVLegkpyGfd9/fAvGbngeAMWTxyZx/75HMHlmGtOzdTSaCRpxDBVBkiSwkUWSJCgWS0iSGIPVKhrNBoYGq3AuRaVYQrlURJKmWDk81MpTLpVKeOBf9mPnZ/4elcqATyNnuyz3x3mxZC+gJd3N2tRTaaN8oAZEvUR61/mq86ucPcRzPk6c8VZ3BKe7nyIKYxjT9Qb+4vNfws//1I+hXCzBifgkW+cQJw7GRqjHDRAIAkUS18GGkCQpjLFIXQprDBSKyPqE2sHBIYwMrcAVl1+GFz53OwCg3mjgk1/4Ev7yc/fAXnLppbjjQ3+C7zx4AJOnp1BvJN7IcD5VPQvHZZkRWdhIRMGG4VKHqFBAHMcoFiM4EWgIejebTRSs9XHi6RlUq4OwxiDJ1kHM5xheriW5yLlz/IqL6JXLPX9pzN0Rk+hgsXzMpH1ut9M6M0S05ZejvNGBrvtSHmRzNdhOVce/50qpgo9/6ovY/ZUHcMWGy3BmasrrdaI4fWYaAwNVTM/M+BxOy6jV6qiUy6jVaigUIjSTBKViEc45FCMDNhbFYhHlYoTqQBmrR4axds0Itl61EW+4+eV4wdWbYW9/93/FydMzKBUtjGHYyCCKTMv57OOz5NdwGL/qi5nhnIMxBkmS+ps3LWxk4ARQJ37RjACR9YMzWK3CWNMz5NOLNXrpbr329QLPUgHVy1haLiCX5uLJ2Eh6Gw0dx2tuk8MKPdfTJTh3W3s8X1sfVO01cX2WTDZ5CpHFY08dw5PHTqIZxyBiFAsR4jhGoVBoXSeyFkmaoBhNewPEWiSSwLKBE4UJKwAVBFKfa6jBf2ytwYa1a3D7629Ry9ZgeMiH1yQATuBz7lqdVu8DSkFIU4fIkjc6iJE6gRGBEwWLQMFwIjDh4UMIxu/vMjB6sVgvX9VS9p21EXCOOuHSr0E5ICry6/XmmjX5580ZEtS2ZInm+k5V0e3R7mDOvKHTOa6S8/UJysUiisWiJyRrYZjARCgVSz5tLviAiYBCyPcsFCyQApExQUoaFBABpGDi0P22X/XQkadx15/+JfHw4BCSkP3abUW11sbOm+CTWWI+NUdFW44GtFwh7UHIxPm5gGAhC/n8Oqwp9/KWH4mY12VIi1vSbebquoYuoUQroQOg/hVyBwPOJ3G63TPiBKqAC8sOsuQCgJA6CcEFCZEQ37lsCYRC/J8onApEBM75zB4R0XKlhHK5eISt5VY4aL662ln60DxpHyEyF/TEvNneMSvngm4+xb07HagX682372K2swoR6lInAc2ZDAvppUTo0B9V53isu87TDqadTy3hXJa4du0nYvhMMe68Rg4rik5XURbOZjDWrFx1jOuNpnKHThIqB3REJbuU28ytkO8MyC/IzumO+c5zl9IyH1jOldkW18+WymI658V3X0tVFwF9/ngGiDsiHp3IWMi1oz0RrC29Kq9ndk3ksEtyYjbTxbJs9k5JxC1AZZPAn8stpSELGxIDCukgFPFrVANYO9GjQZ8jAqkqJk+dvoRVpV3FQnsMDnVZTggl79iDtHXzrgVDGQNKbtZID/ZaLAS3VIfz4iyo3wP3DC2QeZD9Ri0vYU83zLyPQfMc220tZ6v55zPgutdbawcAvWRDG1wtQCtMIBgOki4jMsqRl1cJtAMXqqLGGExNn3mCi5aPRYUCQf0SzA4XfE7qctD1KJTDyKPes13Xy9f53Sy9wnQX2k/Xygu5KKWq2o7n+cVmp3tmPsu25QombZUVmevu6Z6s1FpJmMk9hc45r0PU5rLHsxImRKGunMIbEq136i16CmlYGSBbVcK0S4q2EmO9z0mJFMTCpCf58tHVrxseKE3bqGCUkILmI0DN6XWZTzAvgtsj13oY6tQh8yJrOfHfpTLiQlbxRdcPl3CEdvn50NMfuPS8iPzyA22R69xxy/+fd4vlVwhCehgvoh2s2cIIkItZ55+uczr68k8qAKNaKvCKcvGz/IGJX7rnyksHf3jVYHn/QLlqyUPOMZEycUdyaptgqaWUEuWTIMPMAQJdU9tZ2oMZ9SzcMssVz3OAeE4su7RzFXNLgvUsF63zh9iI8hzSFtK6qB7dHvMWOKA9x7o7/S2TZIRMZ+z0doiKz38NBgggudJPnQmvmgvjEQFMUBClbCIeHiibEet+449//7fu4vHxneYDO9719R+97srr1wzYPxwsF7VYLBkQkZKmgEp+wUoejKLtfLbMis7rg3mv13yrwi5E7t/Zxonnd58oFitIujxjh+Zxz2gPS7UTmT1zBTOwzvHtta3Y+ca2WxxT7lrM7YX43uDwolha7hxp65ukLR9ly3wj8sADUoCpXK7YFaXo8NpqYfxjH37PnfqbE8y7dt3qJiYm+Lbbbjv9vz/8W7dv2zh6w0i1uKtSKsalctWyiVgVotAUmZHTchGGrIwsC6brITr0jEVYbylZMOfm11v+dVWXx3zL61fXYqWu++RBSDmJ0xFJCWoOYS74W0ZEzprOO5u7V8DlrWPkSKPTtdPObuLQn1YxgNx6axCUiJwSnLKhQqliK6VCc6RMd1171fDzP/L+3/zk+PhOgx07xAKALyCjND5+K79/4p3fAHDrL7/7fdsOnay9oYb0NUlkr0qVOE4SqHP+48yqxEQhuMGteikiCpvz/3HXMr9zjV4sJRqxHOf2+UrPWqoTcPF76fySX7XrWosz+lK8DK3loartolDh3bWCB9rlgjHsF6ex8aE8ZhFVMUQEssYWIhMZAwN3uFrEn1++ZvCPfm/Hf34QAMbHd5pdu251QEeRctJdu+AmJiZ4x7599Pt3vmsvgF9/7J57dtx59+4bT842b6kZ98OJ400Ca9M0AamDqHNEpCJChg2ncJQFy7OSEZKmHQ/NufW++f97OZu7E1yXA+ALAfbzrAf0ZL98ulaWstVyafXwVbbdLrpgQkQvT4Rffp1LJGbuzKoWQVgtGUQqZelZ6hRCIBWoscZygS1HhkCanC4XsHvFAO964eb1f3v77bef8sAbNzt37hQiatWWnFO4JSunNTExwbt3g6+46aYGgM8D+Pw99/xx6WOffeL5U2eaP1KP3csapM9RjioOBknS9Mp36ssTEUCiShSmVy8Q9UoCWOyYuQN4YUT3csXufNb9/A536ljUs9B9qUdcrjPxhTtCqR643lAgYl9tKweoFkGor7qbl0wdrNe+v4qKEpOICBQwYEvGWFOIIsDFiBgHS5HsqRQKf3vF2oE97333u48AwJ8Gxtu6da/u2LHDdT/LvMX6AhAFoSoqANx0020NAF8G8GUm/Ma/+9X3bTg2O339bKP5gw2iFyYO26JyaUA5YuLUL3BSQEFOVJRApGGFSSj7MQeYZxMDvhhiVZWWGIajjjBXuy89oiqU1/G4g+3yYOk0ErJFl9RKRvVl6EJRIqa58fyWnUqtxAN/P2nrl97ZF+wXUWJWUQ2xB181qRBFbA2hIE1YlsMR8zcHiumXBouVe2952fpv33zz22qtW09M8Pi+bbRr57jsyjHeuU3zXPHqPXt2uPzkZQJ+6dfvvOzw5NQ1tRg3NNL4umYi26F0mcAXh3ShXl3QC50Tp9YaqCiJCAeqpzztS1g03S74jY6yZL32aauCVLt8Rl7XyV5sXvfJtlvlzshXqxJJ29uGQxHOkI+Xuy+H0hxpUDeYDYgMnIvDtvW1VELlAGOsT3NL4lB2IwIAJEkMZl/5ygfwEzD74pRpmgaRaGGNRRzXAWJEUQEivhiltRbGWMRxE8QG1lg4l0DEZ6yIcz4h2BZUJVURURtFmvq6h2yjAosqrI1gTSjSDokJOFAq8AOVIn11oFT4xou3rdj75jf/2nQeHOPj4wYYx86d40JLLGh+TgrSxMQE79u3jY4f3zsHkADw8Y9/fGDPfQc2Tdaa2xtp/ILUyfZGkj5LRNexLXAqfmb6wYuzgpAiqpIBS1zmBSLKCt90AjBbUSodTvD59Mj8djcgO+rthUr2vuh4BkiGqAtlfUPtlRwAuwFJZHMANEEcZgCMAAYkB0CfeeLrtLQB6IuSG2uQJikUCsM21OppgNjAGAuRtKWvMRskcRNsIrXGaJLECma1xiD1JYbZ2og1FEfPilkyBAwXk+KgsfbBUqTfqtrovpHh4nfv+u07Hici6QIAj+0Gj47u011n+R2X86qhe0D6zzTs2QMB5pZnvfvuuyt//aWvXz49U7+qXtdnN5N0uxO6KnayUSBriE0kwWdOaKXvIKuTp54qpVU3j/xXOlQc+driJhPttBgg8+Gn/HY7WM+tgH8bkB4EBG4l5mYiMr/tAZjpXwCFoukuVNk3xms/4pJQqMhXnMj0NQ8qgYjrBqAatmAiTZMEZIyysSouhagHIIE4dSmbXPV8G0r6QpxfKiGaEMtxw/RYFPF+JrO3XOC9lwyXH77rt298guimtPvdjY+Pm+PHt5IH3E45H4HNC20ihk85+GSY+UBJAP7k4x8fuGffgUtq040NtVp9UzOlK1NxG0Ww3jlclkJHIVoFW8rKUWj4fIOvuKXtSlVtfbIVlFDosoIgvSxoApGqmLxellfYmVhdUMYoFEXP+9yAsECLGCADQNqqAhmfGq8BgOG7IH4pBBMzkRMhIiIKbCrqYI0Fs/UukVB9llSy2o3TlnESoMPW0BPW2kcj4NFKwR5YOVJ64t9cse7ozW/L6W2daDNjx7fS6Og2DQbEBfmAzffCR9HrgzZuoYdTvcf+wq/sXllvxitrTVxSi+vrU9F1Im5UlS51zl3qgJWqGBaRFQIeUEIJCC82K7BE5+JcVvSqhdUJ1EzJ53bhpKDo58uYUKgo5svxamf1VbSd/D4B1dfjg2SSQFJjeBaiU8bQlFGcYGOPq3FPF4w5FLE5YgwdqZaiwysH8PRbn/vcU9tvvTVeADk0NjZmgBtbn/W6mF9L+n5yks35pFfQLXqFVuc0JsB94yPRr3/yseqJ2eJATRojtcZsmbS4ppmmQ0p2RSOJq1kmb4/ILLjnbwynKRtiOfHUoy88dfzIT1D+w4Xt7HpiE01ecfULfoeYnQ/P50WUQMCte3A7G6D9zZKwJ1yYCsVCag2dZIPpEuwJw5gdqJjTIyuKU9s3YubNP/dfGkv8TFf4llx7XL8Xn+X6fgfgIqkj7Q8adn4Vczf27LlRwhcvL/Rg3gTgH5AvI+9btv1lAD90cYdmgv3XN9tj0gKY/7wW8H38Rc3/1z6kTIBiYuIOApbzGdeF29NP7+M1a7bKgw/+9y1PnzjxbRXtrsCUArCFQvSJG971rtse/9huu3Hjjen5eqj8xwQB4F8DsPrtAkzUK6+8cgUzn8gZNxnrJgC0VCq9ezEHf7/NVXv6bWkWCB5//PEzzPwkekTQvOvE7O8PVR+AF6pl1WMf7WHDmADAR3uBs9/6ADwvYjg4q/f38s8Q0cyqVasOzWNg91u/nXOzAFCpVN6U1/uCBazGmId27txp+sPUbxdMBANAtVp9SQi0Z87zFIBaa78QHNJ9qdIXwRfOEBkYGHiCiGK01+EoADDzwyH81x/TPgAvHAC3bNlylIiO5X/rW8D9dtEMkQC2e3PiNyUiHRwcfFVeVPdbnwEviB4YPrZyIMeAhog0iqLH8qzYb30AXrhBY34o/Ju5W06uXLnyqT4A++1iWcLjwRJuwrtgHqD5atv1W58Bz7chYox5NO9yYeZH++PZB+BFA2CIeExnjJhzwfQZsN8uAgpV2RjzIAAlIq1UKreFXf0smD4DXgwbhIWZH8/9cKBvgPQBeNHGLGTFPAwARFSrVqsH+wDsA/DimsNeBIOIjl177bVH+wDst4uGPQAYGhp6eXBA7+m7YPoMeNEt4WKx+FhYSvl4sID7Ibg+AC8eADds2HCYiJKcD7Df+u2iNfL1W+wjpVLpZ8JvfRdMnwEvriVsrd1rjOmn4Z9D68/acxk8a/8JwOG+BXyOFl2/LV8EA9C1a9e6YrH4xNTUVL1vBZ9d+7/MCKKxuKc1YQAAAABJRU5ErkJggg==" },
{ id: "v2", label: "Türkis", type: "image", dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABeCAYAAACkVx9EAAAzKUlEQVR42u29e5RdV3kn+Pv23uec+7516yVV6S3bxJZkI2xjiLFbkscEQpNmsozUoTvQTcKsJGNY6fGCZDLDpCRmdc8KmSwm3YsJhKyGZHqSjio9kyYDtOMGlyxwjNKAX7Isy7LeKrlet+rWfZzX3t/8cR733KuSkR+YNLlbS6vq1D33nH2+/ft+32N/ex9g0F5tEwCwadOme3O53CUiCkul0rE77rhjIvv5oA3ajwp8dM8992x3HGcOAAMIAHCpVPrOF7/4RSs5ZyCqQftRNCmEwNDQ0Ney4APgExFPTEz8RnyeGohq0N5w8AHAzTff/E6lFAMIY/AxAA1A53K5+f3791djBhyw4KC9sQAkItRqtX/Xx37J/yBmwf9uwIKD9kY3AoD3v//9o47jLMeAM30ADAGYYrF4VAgxCEYG7Q1tCgAmJyf/sRCi3/xm/xvLsvw77rjjhkFE/CpSCoP2QxsTEVqt1vuNMQnY1mpaa23Nzs7+zEC+g/aGmt+vf/3rTqFQOJcJOtZiwAAAF4vFaSJKA5dBG7TXbSV27tz51jj6NdcAXwpMx3HOffnLX85lATxog/a6/L+JiYmPEdFa0e9afqC59dZbbx2Y4YEP+MbYYCK02+07mfl6Tjdaa1paWto9kPEAgG9EM0IIBEFw23XKjI0xaLVauweiGwDwjQhAzEMPPVTWWt9wnT4dAUAYhrvifKAZiHHQXpeC7t69e4dlWfqH+H49gUg+n3+RmQezIQMGfN0MiPn5+S1aa3GdbEYAoLWefPe73z0+kPMAgK8bgGEY3hgHINcLQDbG5M+fP7/hOs32AICDdu3m+/6264yAk6bjQGTTAIADAL6exkSEMAw3veovMiMIgs0DEQ4A+HqaEULAGDP5apmMmeH7/oaBCAcAfF0MGIahMMaMvhZTyswT8ZzwoA0A+NoCkAcffLCgta6+xuBlLAYgD8Q5AOBrak8++WQFQOU1BhPDMQAHyegBAF8bA66urpaNMc5r+a7WuhqGIcUMOLDFAwBeN3hoz549YmpqSvi+XyYiIYRgihp+2H8hBMXTcMVPfvKTBXQXKQ1AuJam/kRHEcx08OBBAoCdO3fS8ePHCQBmZmYAAEeOHOmfSsvKhoeGhu5dXl5+DNEU2/UWmCaMt1yr1bbW6/WVfoBngI69e/ci7h8fP36cAeDgwYP898F/pJ8UgD333HO0Y8cOmpmZwZEjRxK/i3/YAAohIKWEUgrMjE6nY8UfyQsXLox86lOfuu+pp576E2bWrutKrXX6nSAI0msopWCMARHBsiy2bZuklO2Pf/zjd37sYx87E/dHO46jtdYwxuA6k9syC9QEpDFAeQDAN7GvU1NTlLDYoUOHgG5p/NWjJiUsy0Kn0yk+99xzoz/4wQ9qAGqXLl3a2G63t7iuW3Vdt9BoNLZ0Op2yUqrcaDRks9msNJvNBJTjnudZSilLSolOp4MwDFPAuq4LZoZlWbAsKwVksViE4zgIw5A9z2s4jtNwHEcLIUIhxOL4+PgqEbWZuV6pVK6MjY3NElFjdHR0eXJy8vw73/nOl0dGRpYBtKSUbIx5pfGTGRY1/7UBk/4uM9uBAwfE3NwcxWZS959j2zY8z7POnz+/6eGHH96wurq6ZXZ2dnxhYeHWxcXFCQDjruuOr66ujvm+byul0G634bpuykCdTgda65SNksEmovSc5G9CCBBRem6S42NmMHN6nAWMEAKxPwhmhlIKUspUSRzHQS6XAzPDtm3k83lYluUaY5aGhoYaxWLxtG3bC8Vi8eyGDRvO33rrrae2b98+d9ttt83mcrmG53lrEvuePXvEgw8+yMePH+dDhw6ZAQCvA3DT09Pi85//PB05csT0py6YWb7wwgtbTpw4seX555/feeHChTsWFxdvDIJgcnFxcVO9XreMMQiCAKurqwiCAMyMxNzFzRCRSQARg4Di2Q4CAKWiCqowDCGEoNi0UmJ6lVLQWkNrDaUUhBAIwxDGGCilEE/dpQBjZg7DkBMgaq05MdUAOOlfDHiKA8M02MnlciAiKKVQKpVQrVYBwJRKpfnR0dGzo6OjLxSLxZduvPHG5+6///7/snnz5kuWZXlJH5K2Z88elbDk3yVA0o8TcAcPHqSZmRlx5MiRHlOqlEIQBLUvfelLbzt37tydzWbztnPnzt25sLCwjZntRqOBer0O3/eTKS8IIVLQxixDWmsiIti2TQDI8zxYloVcLgff9+H7PgqFAhzHQbPZhNYa1WoVQgisrKxASomhoSEEQYBGo4FCoYByuYxWq4V2u41SqYRCoYCVlRX4vo9yuQzLslCv12GMQaVSATOjXq/Dtm0Ui0W4rotWq4VCoQDLstButxEEAfL5PJgZMaOxZVkIw5DDMExNahiGYGbBzIKI4DgO8vk8hBCoVqsYHR31bdu+XK1WX9y8efO33/KWtzx+yy23nLrvvvvOdjqdqwD54IMP8v79+82P02SrHwfLTU9Pg4gS0BnHceC67vAf/dEf3fXkk0/e12g0bn/f+963a3Z2dp3ruvB9H8vLywlTGEQLf0BExMxUKBTItm3huq4wxqBUKsG2bdTrdSilMDw8jDAMMTc3h2KxiPHxcSwuLqJer2NkZATVahXnz59HEARYv349hBDodDpQSmFsbAzNZhPLy8vpQLuui06ng3K5jHK5jKWlJbiui9HRUZRKJdTrdViWhZGREQBAq9VCqVTCxMQEGo0GPM9DtVpFtVrFlStXsLKyguHhYQghcOXKFRhjaHh4GJ1Oh5aXl1OgtVotBEEA27YZAHzfN81mkwFgaWmJzp07ZwshthLR1uHh4ftrtRqMMe79999/Ytu2bUdqtdr33vve937vvvvuO3HkyJEwDtYAQE5NTdGPgx3fDABS7M9RDDodg9E+duzYjq9//ev/6PTp0/f//M///C0XL14cnZ+fBzOj1WpBa22UUib2j4QQgnzfF1JKUSqV4HkeOp0O8vk8hoeHcenSJQDA6Ogo8vk86vU68vk8Nm7ciNXVVSwsLKBarWJychKdTgfz8/MoFAqoVCrwfR+tVgu2bQMAOp0OxsfHsXHjRtTrdQRBgF27duHmm2/Gyy+/jOXlZdx+++0YHx/Hs88+izNnzmDTpk2wbRvHjh3Dyy+/jLGxMRhjcOrUKbiuC8dxQERoNpuYnJzE8PAwVlZWsLKygtHRUeRyOTQaDbiui8nJSTQaDTQaDTiOgw0bNuDy5ctYXFxEsVgkx3GwsLAggyBAuVxGEATwPI/jfCXPzc3xwsKCMMbkXnrppbedOnXqbZZl4eGHH9b79+//wfr1649t27bt0V/91V+dkVIuxEFd6j/OzMzoN4MZ1Y+S7fbu3SuPHDkSJg/CzKWHH3747Y8++uj+D37wg/c3m82bzpw5g0ajAQBwXddYlmUozvzm83nh+74wxqBQKICI4Lou8vk81q1bhytXrqDT6aBWq2FiYgJXrlyBUgrr1q2DbdupL1apVJCY7a1bt6JcLoOZMT4+jt27d2N4eBilUglbtmzB7t27U5DccMMNGB8fT6PbkZERWJaV+pSJz/ee97wHQRAkPh+azSaWlpbgOA601jh58iRmZ2cxNjaGhYUFHD16FEopbN68GUEQpIqTz+fheR6azSbK5XKS1IZt29i4cSNc18XS0hJKpRLWrVuHZrMJz/NQq9UQBAGuXLlCRESVSgWrq6sIwxCO47DWmufn502swPLChQt3lsvlOx3H+e8feeSR+U984hNPTE5OfvMTn/jEX5bL5XNHjhwxycL6/fv3Y3p6Wv9XA8CpqSlx6NChhO1CZlYzMzN3fu1rX/vwBz/4wfevrq5uPnnyJHzfRxAE0FqHjuOQ1lrkcjkhhBCe58FxHBSLRXieByLC8PAwPM/D0tISisUi1q9fj4Qti8UiisUiVlZWYFlWymKWZeGWW27BbbfdhomJCdx99924++67MTo6ilarhXXr1mFsbAxSShhj4DgO4oAk/Z9EwVprBEGAMAzTwCbJB2aDjiRQmZycTKPmDRs2pL8DwIEDB+B5HqSUaLVaOHnyJDzPQy6Xw2233YZjx45h8+bNaDabeO6551JmTsBNRBgfH8f58+fRaDQwNDQEIQTm5+cBAGNjY9Bao16vo1gskhCCGo2GEEKgWCyy53kchqHxPI8uXbo0Njw8/HNKqZ87evTo//rggw9+Z3Jy8qu/+Zu/eZiIFqenp5NxVQcPHnzDWfENC0L2798vp6enk50DwMwTv/3bv/3h06dP/7N6vb7jxIkTiZkwxhiTy+VEEAQiSQAHQYBSqQQAqVBHR0dx9uxZWJaFXbt2YWFhAcePH8fGjRvxtre9DUePHgUzY9++fZicnMSFCxdw++23461vfSuEEMjlcti+fTscx0lTIAkIwjBEEATpcRLQWFaUh04YLUkwh2GYRr0JODORLZgZUso0Cs4eJwyaPGsSQSfHyX2SvrTb7RTkFy9exMmTJ1GpVHDu3Dl885vfhOd52LFjBx577DEcP34c9957L2q1Gp544gkAwF133YWLFy/i7NmzGB0dRaVSwfnz50FESNjRGJPkLllKaYIgYGZWY2NjsCwLN9544+xNN9306Pbt2//vhx566OtJEBNH02+Yr/i6AXj48GF54MABA4CFEPjKV75y97e//e2PLy0t/eyzzz47FOfdOAxDnc/nhed5IhlUYwyKxRJcN0rwjo+Ppyw3MTGB0dFRPPPMM9Ba46677sL8/DyMMbjnnnuwc+dOaK2xa9eu1PeyLAuFQiEdZN/zYdhACgE/Zi/LsnpmMeJgJgVjViGklCk7ZmdAkuOE8RKwJMdZRkwASUSpiY5TPJBSQmudJreT7zJzysZJn5LfO50O5ubmAACzs7N4/PHHU1Z85JFHcPbsWdxzzz2YnZ3FSy+9hA0bNmBiYgInTpxAqDU2btiAxcXFNIoPggC+78O2bQRBwEopE8tGTkxMwLZt3Hrrrd+96aab/uzXf/3X/7xUKl1JCOfw4cOvO4Km12lqkUSxn/vXn3vg9Aunf+mJJ5742YWFRWp32mg2V3WpVCbXdVPQJcJ1XReCCNWhIawsL0NrjY2bNmG10cDi4iK2btuKnJPDiy++iF/4hV/Avffei1KphG3bt2FkZAREyWAZMEfJ306nDSEkbNuC1iYFnKUUgjCE0RqWZSFeaN7jx/m+3wPALEiS4wQk/QyYHCeA01qnAEzYNgvAfjAn104AGTGkBSLADwIYreE4TnqubdtwHAcgApgRxG7B0tISnnzySaw2Gnjx9Gn8xV9MQwiJt771rXj6qafQ7nRw4403YnFxEYuLixgZGYHWGo1GI02GB0EAy1Lw/YAd2zae51E+nxebN29GqVSae9e73vV/PvDA+/90587bT70RQKTXElwcmJ4W0wcOaMu2cfjP//x935qZ+Rff//733t1cXcX5c+dQLpV1q9kUSlqkwwBhEMB2HLix35N3HDTbbdiOg6FqFQtLixBCYvOmjVhYWMTKagNbNm/BcK2GX/u1X8PPfeAfIfA9BJ4P1/chiCCJ4Pl+ZL4sC8QGQRCbSSmhQ41Qa0gVgcbzfbBhSCVBQsD3AzAASykQAUEYgEBQlgW8SgD2m+C1TDIAyD5wCyHSYyUlpFDQJgKTZSlIktA6gDEM23YAMHR8LWVZYM0IAg9KSVi2DQFACAmhJISQOHnieUwdnILn+zhx4gRWVpaxY8dOLC4u4srlWaxbvx6CBObm51AsFaGUQrPZQj6fg4lndJxcDq7rmVKpaNrtttq6bRs2bNjQvunGG//gd37nd36fiC4AwGFmeSDy+390AIzNrQaAS2fO3PyZf/kv//fz5879w2eeeRaB72tIQhCyLFQqYFtBWTbUUAWFahXEBlStolqrgYMQgW1heHQEQhuseB2Uh4cx6uRxZXEBOmdjolTBcKmC2raNEJqxqVLDQquBZmiwvlTGeCGPiyvLEEJislxG2bIw12qiYFkYL5ZhC4GW56No2xhychDE0Jrh2AqOsGC0BmBgKRVtbxqEACECrzEIMqylMyZX9jFeaoLZRINPhLAfkGEIIkBJBREDVJKAVBJgA60ZQhAgJAIdwIQGwhIINNAKIt/UsRSafoBltwNbSORsG4udNlY9FxXbgWPZuNhcge/5mKxU0Q4D+Erh7MmTePZ738flxgoW5uaxZXQUAREuvXwFOQCFfAELi4vQrTYcJbGy2oRut0E6gOf6ID+A73aglIQgwW7H00O1IZUr5HHXO96xcvOOHX/4P/3Wb32GiJqYmhL8KueirxuAU49OqUP7DoXMnP9/n3v6d448/Ne/8tUvfMkub9hguJjj4uiorGzZBGXlwDkHI5MT0EEITwLDw6NwOy24WmOkWkPgeVjptDBcKcMC4crKCiqFIsYKBVxaXoImgc3VGtpuGy+8/DLWVarYWC7jpcUFtA1jc6WKmu3gmbkrsG0bN1SHQDA4Pr+AoUIBN1SH0PZ9nF5exES5iq2VKlY6HdQ9D5sqFUwWSmh5PjQbTFaqqDkO2DCUEBjKOcgrC4KjY0tJEBO0DkGCwCSgwxChNiAhIATBMIONgaUigLLhqNZKCDABWhsYBgIYuGGItufDECMwBnXPx2KnjYJlIWSNy80WVjou1peKcNng9MoKdBjiLcMjqHseXlqpIy8kfmpkBBeaq7jQaGCiWMJkuYJTy3UstlvYMTwCCIGTS4vIK4GdGzbhSruDxeYqNhZLgG1hdmUFDgNDlQrmW6sIW22MVCpY6bTRXKqjkiui5bbRuDwLiwit1QaaZy8icNtAq81XTr9kyoWCLCqFu/buef6XfuOhf3XP1pv+L+4jqtedhkmKAg7tOxR+9+Txf/B/PPqf//W5duuts9UK7vwfPq5FqSQLwzW0G03IYh7SAI3GClDIw3Rc+F4HntuB3/bghR48peC7LjzXg68UtAH8dgc+SXhM8NsdsFDw7DZC30fBdmBLCYsEbKlgJMMWEkoQCiry7ywRvZrDUQqOVJAEGGaQkDAguDrEnNvGQseHVBLtMMDp+jI8o7G5tYqcFDjfaEBKia2lChwpsOr5KOUcbCyWUVQWLEEo2w6GnDzyQsCWMjabAqE2CMBY8Xx0jEHDc9EKA3hhiGYYYLbdgtEMSwishgEuNldRsiwM5XKoex5mm01MFguo5fKYbbex3OkgJMBSEq0wQKA12iaAQfxMAmAClJSwlYIUBCmAvFLIKwUlCRACJccBghBeqwW/3YHXbMITAhQouK02SBJC14Lf6cAYDc2AZoIqFZEfqiHwChiqDWF4qIZGuwn504xCuYjl+Xm6peNLHXg898yz+lwxf/PDp178ky/9zbd/9pff+a6HiOjK1KOPqkP79oWvC4DMTHFqQH/1qR88+J9Onfo3Z9pt6rjtkIoFqYoF2fF9iGYbnWYTOQEEgYYJArDRCMMgYgKKqtKJBIgEIARIxL8Td6tMBMBEgOgWDxs2MMwITfSTmaHZRMeGYdggZAYMR35L8hkDzBRXqgACBCkEVPzTUQrEApaMq1WIQCD4bLDqB7iwuoqia2HZ89AMAix02qg5eazL5xGygWDCaL6AimNjod1G3Y+qUgQJzLab8HSI0VweSipcbq3CEgITxSJCBkJmaAZIEBwhkbcs2NKCFBJ2DG5JBGJE/i4oCrTi5wcTjI6uYcAwzNDGIGQDNtHvTIRkN2ETDQIgBDgqdQCJjPEjApuIxUFAGAYIfR8mCOC32/CkQuB24IUhSAKhMSjWKjBS0tbxcSVytnnh8mVeGB7+0PJ/fnjfo88//9F9N9/8n/YfPiyn9+83eAWTrF4pyiUiw8zqK0dn/vixC+f+yaXFRcNKGjZGgRm+6wFKAGxgKAIYWEdVoBz9T8qQNHM08cuRwAziY3SPk92Xk/KmTA1LNGDZz1LhEwwbgAHiBIRJJWoEvpAZJtroCiGAMAauNgxtGCKWD8fXFyDYMmY5IWEpA1sqCEEIYFD3PCx7Hua8Diq2woLnwg0Zo/k8SpYCSQELCpaKmNpRFhTFisjRUxl0QaONiZVKQ3OsVDBdGXLUz5BjqcXPFIEx6nMYKxwysmfEMjEUS5uhDSBFfBIoHYcM6QBMYETgB1FEClKAA0BAgEEIXBfk2HCbLRR0SbAgrDRWw6eajfV1z//6Xxw79j9/8K67/rf9hw/Lw8zXjJLVK6RYmJmdP5j55p8/31j5wOxyPVTMkqFEqDUUEbTRAIuuZiKaNYiHM06RcPo//msqHY4llYjAZM4zzJEGc/QdkzlPw0Aj8rMYEbipD+wmcz+TGTjm5FrRIBg2MCbqkiGGRsSwHLOKZh0zLcesijigkLCEghIKtlDQQkcQT64ffx8AtGEQATrD4mCTyqfL9Cbtt2EDQsTghrqWIMYNdHx+grbkukyc+qQMjjM1JgVaOh6pgnKP0qcrCrIAz45PfF3NgCKKiICiZ5XCqECzOV1fhFH0r/7d49+ufPjue36L9u+XfA0QqmuYXWZm+flv/fU3nl5Z2be80gikEpYfhpCxNkqOTCARRdSdMlx3sHtrleNHZiAal7iIM1l8kQog0tauZiZMaTKMiggUYMgUz/HggFMWodhsaRMPdtw/3TPwCWMaMEQKxi47x32L+5+AMGFtzd1zIpDI1OzHnkG6RMSkzx7v48aAjnqeKlJc6hp9N/0E6X2iJ6XMcayEJlqBQKmpRjomOpVNt+/R01DKmoklQua5uiQRXysGMgiRyQZiJTIwiEwzQEKB+fTcXOAFwf/45aOPrf/Y3n0fPTA9vSYI1Ro1epKZ+Qvf+ua/P16v71turAYQsBKfS5iuljIzKMtiGdx1mQ+9PxNccu85XfrPAqMrfM68HYF7GA6x4Ewvi3IGvMn9YwAZ7tvUuXvl9NiAMs9jeu5rMgzBGZBkByy5DqVcQ5n7xYoY/54CIwZeCvT4PMFdeSRKnCpR5jOTuCDoyhqJ9cgQgknHDKnyJJ3grEKjSxSpHiXPZ5J7d+/L2sBIATJMUpB1cXEpYEH//I+PPLrwT+/5B5/6lehljkFP6Xb24ODMjDx06FD4x4899tnnVpcfmFupB0SwQqPjh060BH1mtRdQyDxAd5C6/kyXA5AKPAvOhE263kn3vunDZpg1ZSHiDKC6YM2CvvuDUq1n9PqAnBkgzpje1GwhikJ7fN0+MKYsngkeTEZRM0YhHfj0GowecPeAPQVRDOQ4ltCpXDgFBTKKnR2rHp8PXaWPnqkL1qypzpydAXcMXpNR9MS3NQxJsC7OzQdP1pc++adHj/yLP/yVXwmmHn1UrQnAw4cPy0P79oX/8XvHfvHphZcfurQ4H0gSlo5NbWL7IxCYrg+VmiXKjHBXUCkdUJeBuGdAKH0gw1GkkVY0IAtmThczcsYvyYICSYSY0VhGN5ghStgnI3Sgxz81XSOYETn1Dl4WOOlQUM/gpsBJv89dnwvco6zoUbwYYDHIwFkFzwA/Dba6bgvHfnFi7hkMga670GsRen/v3jPyGyMFNV2FMqYPmJy6NZwBfvR59M3QGAgS6uz8vH56Yf53Z048s+/Qvn3h4cOHZQ8Ap5jFgQMHDDOv+9vz5/7gXH2RBZMyOgrru8FElq77NThjStdcZtsFZM+GPbEf2KPhfUyZvTaZvqAm459ltbqroXHggIwr0OOW9vur3MOEnAmwumY9pb1e5z1zPmVZHz2+PZgQBRbgjD/Wy9z9z8IZ8064ehy69yUkHi2YI8+kZ3x6xyZ7P85ag+w9+pQ0tVxZcuAuFbDJBGLMJMF0plFXj73w4p8y8/Dx48d5amqq94V6koh/92v/8ffPNlslGGhmJpM4nZzRaEI34qW+TmbUOfoz9URR2cFMNLj/u0QJXxAo7l4vs/QCLPVpYno0yEThyGh2fzCUua/pGYTEY6O+oaIug8emL114TBmgJHzJFLFxj1lGnEvqTkEx8VWBWtbt4HiQEsCmCpsobzwmJklTpf9MSjFMlN7TcLyWNQFy7IdSxpVYayebq1I1WdcrVloyWcsQ/4wsp9BBGJ7z2+v/8FuPTB06dMjs3LmTAEAcZpaHiMz/8/1j72pp/Y/LRFoboxj90WVWhbt379H+JELq/53XngFMz+kBbSaVkWWdV15enkk6ose09bfEtNFVgu3jHlp7CNZiqP5BygIWffdKlYX7ZcNXLVTnDFBwle/JKZsiYdNM1/v9xbSf1NvrXuaMgUrXCBCz8qWMpesPZPrIRkefyeZKQ79UX/7EY88//64DBw6Yw3xYiukDByCIcOzUyf/lHVu285ahGrwg6EmNcCYpmiHa+Om7IEpZrze07jGXJgNMcMI1CatkuYsznhhSZzvrpPcKJI7I14JNNive74JzFzDZ4Mlw/9ndqLjXge+9ZNovWotF+BW3aUgBlxlEZECHJN+ZgI645zbdXCdlfHLqCYzSNE3iCnFXvpRhXRBl/MGMq0Td38lkfVjuY/tobE3M0oE2NJov846JCXrs+Wc/TQBPH5iGmJ6e1n/06F+/faw49J67JjYyg2VXkJkoqC9RGSVkk+meNfw5wxDUBVCyoJv7R4ey+Fi7NiLVYMrgKJ6qyoYslDX5/RQXS5K4Nza6msm6SnXNWg2mNf9E/bMK/V2Ile1aVSG8Bv3SGiAVSbqGqfvd7HOLjKx75ECpHLLA4SSDQJlgD928bKKRSWI8zdfGGkNEqVlJUkUwXcJJQBkalu/auMUUHPvdX3z04d3T09NaAMD5+YUP3r59O3JKmuwMAmfNLaHHzPU4s/FcLyfTBD1P2E04p04WdXNqPVtGcQao6aU4Y4Kpl9XWYBhkmJj6I1NGGicyXc2IKa4ocydeI59+FY8lMqNepqNM/uxaO6Xy9dco8RpOQ//QrKVOSRI5TfobZMYt+jyaYkuGpzsqlMVCph8ReZoe14wyFov6JiQiQgJVHcf89A03y5eXG78MAOL/e/rpWlFZv7CxXEa705GCqc+365pe9OTq0DWlyUObNERL51SR1RKgzyfiDAtm3f3e9Adi4KROdnxzihmWmUBMaXS51rCJPqBfRWIZc0TXmMV5RS5LFSQd5j5WQ89nVwOSUh+Vqbev/aDqZ1nKEjd3x8yAIeJ5XZPuk0nxHHFvSEaIZIgMUBPWSy2ioK7842k4ipmQsw5nJsEekaFInYFWx5UbSiUM2bn/9ujTT9fEk2dPvvOG9Rs25yHYCwIycdIZ2QwFc59Euo4rs8ngJNthpMyYNYHg7jm9g8aJEb2mn9Q7Zn3GnNYyXLw2sxC6/VyLcKj/9xhwdG0DSnR9xZX9TkiWddfqs+lJW3Vdn6zjTyR6Aq9UiplIt2uCu3EypZYrtbrdPW6S6Uzq+raCes2uYdPj+3b3zRFr5koZgB8ElCMy29at33j0zIvvFWWy37F9fD0HOjTamG7+KiNOEbMMxxqU5pYp463HN0+Fk8nSJ9BK/BIi6gFO6udRV9hJUpUyad7uZ7F5o6yJpAx3mpTQGL0+IfdxUTJcIjMLDaaee1G/vaTuQDNRb7Y46Y2gxFvLMLDJuAfJlFkiD1rT/mZlkBCDiGXLBAjTx2REadBCzECyMVL2yRPgQnSDFSIY6gYg3fgyk4SnbC63m07gGLCcBCZJFE3Z6JQh2ECbEJ7v8/bxcc4DbxejheL7hvM56ngucXYbsD7qp24Kq4t0ol72iU1b+mfqTbf0R5XZ3F+qsRlTmPXjwNmpm6hHIsOqV1MkXX3cw6b95pCuwabXoMa1GIv6v/vKDh6t+efubMZaMTP1WJPkMa+2G73BeFbxKSvevjQM+qbsYkCnM1GUMlqX7egq3z4iWsbVHYq+33FdKiuLtgyN/DdiYqh6A+kQfhAQM8fJRO5J3VJP9Bp3lns7EWmTif+GHoAmzJgKiqhrnakvuOimqkAZDJmo2jPSzgxDGuo30X1gWsNnW2uvXMoY9X4uEkl/M+DsyR+TiJQh61gyrmL5XgBfO9Kg+H498sgEVNSTqkIP2wvqpu+7cwEEij0lXsMrymSZeogjE0cChmM+59jf7vVzKR6wrOUj5q43mMwOMcMPAmGCAMPF4q1ivFgt+74f+Z4clY1zOsWku5UkxkSTznG9komrZ9lkIiDOCIQzmsx9OUHqnY/ITs2lJiSp4s34c6Ivqu0BThbI3B9XcBeWvBarUFoRnaZkCWuAOAvgrpkWGT8wAZBIzGrsb4r4gomfLIh6PF+B3n0HE+feEHqrl3vjpVQAHM+I9JO0yCoerTWrsUYQlvE5k9+TynaTQa9h0/ULk2fh7JRj1wkyiFYyJnPTvu9jrFImJZWwdBCm3XJkFN0ox44KBaQAawNh29CSoPL5CNmODQlAaA2SCpDUncJKi/4E2GjAaECqXqCtYaX6TUGvT9g3HcdR+XvWSeg3N1lAJvJNiw1IIFuNJwCElF44Uhzq+rq9g05dP5aRMno/y4IyLnIWwNSb98tOP2a/y1nFyTxHVHl+tY+WaGKSAE7AlC1a6Mo5/oyyJMA9OVuTpm2625QgjImIswUqsfyFiBROiEhphIwFEG326cSrBgEgjLekU17gIwcRddJo5CwbliWxcvIU/NUm/HiHAA0BpQTYsmApC2xbyBeL8I2BbQAONSRZUJaCncvByhfgWBZcHULlcpGGx5PUEUOIlEVEEo2BeoSUnS4yiW/R9xniheld8HcjcMrM0SYuAGcGNjFPSUoncTUihhIZn4y6jMddk9w10ZwKlvsZHcg8Y68Pyn2BTeLoC+4LxImuUjSDXrZMgB4l/ynrQKUlbL33TFJXUd+l6Ge62JzbFmTOhvLzcApFsCRobZDPF6KxlBpSiIhptQb70cagHAQwJEFsIB0HKufAkSrNrGhjYEID1fF8VItFEBhWoYA8G7z47/8D/HMXYMIAHdeFY1totlvI5wtot9vIF4twXQ9OLlqdz5aCky+AlUJ+aAjkOHAqZVTGxxDYFsqjoygND6FUKoEYCMIQbhhA+5GW+FHZTlTwGi86pzjvJwRlCg66Gm9iOiAQNLoATcrZRcb4JGVD6PN/qM/spYFOvC4q7QN1TWjyuexOnUKAIKg7bSUyqRuKXYcsAEVqojldyCSIosVV3Qv05ju5JzOaAVXcj+zWwtyrdADHShMreuxjaDD8UMMNQwgZQjCjEwRQUsEGoDsuvHYHrXYbjbl5rGpGu9GAu9qACAK0VxogY+A1W1Ag+K4LiWibk5xjwfMD5HN5kKUw9LZdKL/nH6LgONBuNB5eGEARgDP1Or5z6TwaKyv4/l/8B3RefBF2IQ8SNmyKtq+wjYZl27C1hpISSgpAR+XYutOB22wh9AO0z58DG0AbDSElhJRotNr4xY9+FA998pOot5possHLjRU0jUbLGMwu19EIfTAYrtbwAw0IH8ayEBodgTNeI5EAUifhNlNc4UGQJNIKaklRdh/cBW8CApNhsaR0KhqsbAVKfAyGIAFJXedfpoCi9Loyw4oiBVlUdt8TxMRgEJmASSQGOk7ei0xVdhfG3RygyMxmJAqomZO9fdMKJiKCBhBoDS8MAMOw/QB+GEAyoygVRh0bW2wH60oVDOVyGMoX8P3H/wZf+cJnIcIQxgsQtNrQoQ8CoONdHDJvBIDv+8gXCvB9H7lcDp7vQxQKCHwfMpcDDOPcufN4zinimY2bII3BhuoQFAB19PQpfO/CedTBuPzNR1H/3pPIlUrx9hKZgCPefyW7aXcUmguQlCAZ2fdkKwvJDCUlPM/Dpg2T+LVf+ijKSqJYKsGxbISVKoSQICnQ9n24oUaHDeY7Lcy3W2gGGkuBj8sQaOsQgTEIwgDtMASTgCVV6m+kCe44JxUVREY0xsn8ZMaPSxKo6abi3A0MUpYSmVwYRUs506CDRM9x9LmMVpMRR59lomohIuWIEs8RWJMqZhAjcel0ho2TAk8SySKk2FeNzahOXAMhovUYzAjYAJrRDD14QQg2DJsEao6DrbkCKo6DTeUqyspCUUkM54soSAXBBralYjfJYNe+ffjGl76I02cvoVgqReweb+oULT4S6QSFVApKCgjbhmCGsKJF/aQUyBgIpWAAVAt5fOsv/xInGivYcu/d2KxsvPvmnVB/e/o0PFshPHUa7WeOozw0BM/3Ij/DmJT+s7vD9/7sOqRgjre8iD+TEs1mEx/60Iewdds2zM/Pw7JtmDBEGAQgoaGMBDGjqCSGlIMN+TxzbQSCJEIwmr6Hlta8Gvh4udXExVaT656HltFY9Dy4gR+tY7VtuDqEJRQHMCSMgIzzAWHGPzLp4h9KjwOOlmYSE0cV4JTW9EVrgE20NhcgHe+2JaO0E2kGJEUTXgwDmGjprRRAMr0vY6vKcTVLtAw5KuQgROa8OzsBEiBKFlLF1S8cRGXvbAjkGYNQG7RCH0ZryksFhwiVXAEjuTw2VCqoKZtqjo1aroCybcOKga+EgNYm2ulBKoRGI9QhvCCilI7nYnz9OvziP/8lfPrTnwZJCY537DLGRAFJ1jfXOl1TnF3OkPxPAh7NjHyuiKXv/i1qGzbg5MQY5r/7OFRpqMJBvU6XHv+b7u6ffamKhPH6f2ZfTYC+qhci4jAMUavVzAMPPADXdVmIuG6PTXbDRgJAodbEmdBVCEAKgUouh2EhKNlGTYDgx6a67rmYc13MdzpY8NqYbTWxEoSRgAkQMmIdLWXktwkBAQFtCZAClFYQkiAsG7ZxIOMNh5SSKDJH6xoEot0WdDToUgC2suAYINABGBwtcieKVoXFC84J0ffBBhYAS0hoo2EZQMTuSWgY0sS+qlKAFmnRqA9CQASWEgaSdLQ3CwpSYTSfR8WyULVsjOcLmCyWUVUKBUshJ1W0UtAYhEYzANbMHGqNAGBB3a1EZDpWInKnQbCkotZqE+99z3voy//23+Ly5ctkWdbVtYp9ZJTFRPa1FdmpPbIE4Lq4fPQ7uHH/B+ALghoqFOmFx74NbrYgLRvG6GgPFJMJ47uvFYAQgjlau8nGGM7uIMocrbtnZpJSUqPRwEc+8hF55513otVqYXh4ON12NvumoOwrFbTWzMwumLXWOggBzwdC9rzVaGMgtASMZykb64TUE8VyS5SHAh+Glz0Ps+12cLHVyF3pdIaavkdKSigiWFJBg6FIQElAkYwWrRvTJqI2MSgIdUezgVIyCLT2NIy0hNSKBKQjcraUpWaz2Q5aHSEFbFvZFc0a3PFamnUnMBDCsdsSMszbTpWJLD8Iol22APgkYJjJKRSGBLFs+wE0KwAc7fZlAFm0RyxhVQHDntEIQwPJQM6Sc+O5QueG6tDQSK6Aqm3lcyQkiCxmI0KjHcOQvu+DgQIRCdu2iQDKxQBKNkvKkkcydsmuXvHu/Fi/fj0+8IEP4LOf/ayu1Wo9L8uJl+52s0oZFspeN51DTqYDjYHK59G6dAmNky9iy9t2Q4l2Z7l97sKQbdvxFk2R062h49V9zPG2tKS1lsYYSl7al+zsKaWEbdupUxqzVXPjxo3t9773vWeazeZCq9VaUkotGWOWLctqEdFKGIYtpdRqGIZ127YDIUS7VCq5ruu2bNsOfd8PNm3a5AHQROTS2nnk69516aoSQbz696hK4Gc08PvxV61soXV86b0A5q+nf3yN7VAA5Pv/bAsZKUfsh4XPPGPPFOfFWGFMSbGOyPedISllp9MhpVTZGGMTUNZaS631kDFGEVGNmR0hRCUMw4JSqhoEwTCAkpSyYoypGGOqzFzsdDqV973vffm/+qu/spM3FCSbaSYbcmZcNI6Jw2ReyiNEFDFS5iWOEEKgkMth8dkTeMvu3VDe/MLLDvOQLOQ5DI0JtWattQqCQCRbkJVKJTiOA9u2USgUGrZtz5bL5YZt22dqtdp8/G6KOSHEufHx8ea2bdtWNm7cWL/jjjuaRLSKN6jFU3zpywcPHjyI6elp2r9/P6YBIN7PeBrA9IEDjCkAh65desfRNhDYH69PSNrc8eO0d+9ezMzMpC8SfG5mRmDnTv3U1JQ+c/r0zf0vgonfR9L5+Q9/mN/yoQ+pmZkZjO/cuaa6TB8/zoxDAKbWqPghA6B9Ldz6WkcZpV27/L7PsnK+8tplzATAmZ2dLb/97W8vfuxjH9t96tSpsWazOez7/sTq6uqI1nq967pjnueNua5bCYKg5Ps+eZ4nkq2PfT/qXrwBqBZCsBRCWMoiIYhMsw2nsQr6xKc+9ciLTz97X7O1KnQG1Y7jXCoWiydrtdrx0dHR52644YaLO3bsOHPffffNA1jI5/PG87zreeEeMbOYmZkhAOmAJm+r3Lt3LycbYe/fvz95UyQOHjzIfQPz437/mQBg7rzzzk1PPfXUC0EQOJmpWQ1AFovFpz3P290PzlfZaC2Z9j8/M9MPMwDT09MUyzWRec8YJOOwd+/edM7seuScWLlWq1WYn5+vPvHEExNnzpwZnZ2d3b6wsLBldXX1htXV1bc0m83NzWazFm9GDyFE8qKgwLYcueOn77qgSrY6u/3G7aLT6Sw5jvPo2NjYI7t27fru/v37T9m23Uq2sr3GQ4o9e/akghgfH2cA2LFjBycAIiKm17BzZua9FX9XGgPAZz7zmbkHHnhgPgiCTX3VWiSEeCnenldijXfbXe99iH54ZeEPAQq/QQpA09PT9PnPfz7t0JEjRxAEgQmCwBBRO2br2X5rEL9YZ/TP/uzPNh0/fvy2hYWFd8zNzd0RhuHtQgjLsi3AdU/Q5z73uc84jrP9Ix/5yKcqlcps35sZxZ49ewQAJC+++/vyHttrsaCU0uRyuaOtVusedN8hHAJQw8PDv7u0tPQbiLY8CX/ShZGw8MGDB2nnzp0pUK/1cslcLoevfvWrtzz99NM/02w2PymEOIJvfOMbP/Xd7353BIi24N+zZ4+ampoSP4Ti/742Fb/q4CuxAgbJTyLidevW/XJy3kBUEUCnpqZEgqtsbHj48OEdX/jCF37uen2KQcsAa2ho6NN9ADRSSt66deuebrA8aGu1qakpMTU1lSqoSoD3k/D27TfLD7Qs62ScfkhL+oQQQbVaPfcG+GA/0S1+wY1JtuYYtFcfCWNiYuJ2IURSNq4BsOM4F3/v934v/wppyEEbtDcGgLfddtu4Umo1ZroQABeLxe/EL6YZgG/QfmQtXufNwnGc52MAegC4Uqn8SZwdGAQgr1ajB+1V+YBSCGGEEGfjvxkAsG37BeaB6zcA4JvAgvHE/qnkOH5F68lBADIA4JvWlFIvxCZXCCFQrVbPDKQyAOCbZYZhWVYCQEsI0dywYcOFAQMO2pumtFu3bv0pKWUAgPP5/Mm4FnIQBQ8Y8M1hwMnJyctCiPnYBp+RUppYngMGHLQffSAipYTjOMcAcK1W+zeJazgQzYAB3xS5xcW6p+NC1OcHIhkA8E1lwDgV86IQAvl8/tQgABkA8M0XnhCnpZQYGho6MwDgAIBveiAC4KyUsnn77bdfGQBw0N50xZ2YmLi5Wq0+kawEG7QBA76pDJjP55eKxeLj/ErvmBi0AQB/VACs1WrN7du3f2tQhPDa2/8PCRwdBW0NkwUAAAAASUVORK5CYII=" },
{ id: "v8", label: "Orange/Blau", type: "image", dataUrl: "data:image/png;base64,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" }
];
const DEFAULT_GLIDER_VARIANT = "v3";

// Single source of truth for the version number shown next to the title.
const APP_VERSION = "6.19.15";

// Chronological changelog, newest first, matching what's actually been
// built and shipped in this app over the course of development. Kept here
// so the in-app "Log Files" folder can show it without needing any backend.
const VERSION_LOG = [
  { v: "6.19.15", note: "GPX-Import (Hike): eine Datei mit lesbarem Zeitstempel, aber ohne Flug an diesem Datum, wurde bisher nur in der Sammelmeldung als \"nicht zugeordnet\" erwähnt und die Route ging verloren. Landet jetzt wie der \"kein Zeitstempel\"-Fall im Zuordnungs-Dialog — dort zusätzlich neu: \"➕ Neuen Flug mit dieser GPX anlegen\" legt direkt einen neuen Flug an (Datum aus der GPX, falls vorhanden) und hängt die Route daran." },
  { v: "6.19.14", note: "Flugliste ▸ ➕ Neuer Flug: die Nachfrage fragte bisher nur \"IGC importieren oder ohne IGC anlegen\". Jetzt optional je eine IGC- und/oder eine GPX-Datei (Hike) wählbar, alle vier Kombinationen möglich — der \"✈️ Anlegen\"-Knopf zeigt den gewählten Zustand. Mit IGC: Name = IGC-Dateiname (falls frei, sonst nächste Nummer), Datum/Daten aus der IGC übernommen. Mit GPX ohne IGC: Datum aus dem ersten GPX-Zeitstempel, falls vorhanden. GPX ohne lesbare Trackpunkte legt den Flug trotzdem an, mit Hinweis." },
  { v: "6.19.13", note: "Einstellungen ▸ Dateien: ein Tipp öffnete bisher nur ein Badge mit einem zweiten, identisch beschrifteten Button darin, der erst den eigentlichen Datei-Browser öffnete. Jetzt wie \"❓ Hilfe\" ein Direktaufruf — ein Tipp öffnet sofort den Datei-Browser." },
  { v: "6.19.12", note: "Einstellungen: Dateien (Ordner/jpg/pdf aus v6.19.10) sind jetzt ein eigenes Badge \"📎 Dateien\" statt unter Notizen verschachtelt zu sein — inhaltlich unabhängig von den freien Textnotizen. Bereits angelegte Ordner/Dateien bleiben erhalten (gleicher Speicherort, nur an anderer Stelle in der Oberfläche)." },
  { v: "6.19.11", note: "Bugfix (v6.19.10): Einstellungen ▸ Notizen aufklappen löste einen Skriptfehler aus (dunkler Bildschirm) — der neue 📎 Dateien-Button nutzte useRef ungeschützt, app.jsx destrukturiert aber nur useState/useEffect direkt aus React (gleiches Bugmuster schon einmal in v1.19, damals in statistik.jsx). Auf React.useRef umgestellt." },
  { v: "6.19.10", note: "Einstellungen ▸ Notizen: neuer 📎 Dateien-Button — jpg/heic/pdf importieren, in Ordnern organisieren (anlegen, umbenennen, per ▲▼ sortieren, per ⇄ in einen anderen Ordner verschieben), löschen. Gleiches Muster wie Anleitung-Dateien in Ausrüstung ▸ Wartung." },
  { v: "6.19.9", note: "Flugdetail, Schirm-Feld: Autovervollständigung nutzte ein natives <input list>/<datalist>, das auf iOS Safari unzuverlässig bis gar nicht sichtbar ist. Auf dieselbe selbstgebaute Vorschlagsliste wie Startplatz/Landeplatz umgestellt (Ghost-Vervollständigung beim Tippen + Dropdown mit Treffern darunter) — Tippfehler-Warnung unverändert." },
  { v: "6.19.8", note: "Flugdetail ▸ Vollbild-Karte ▸ 3D-Satellit: temporäre Debug-Anzeige (🐞 oben rechts) zeigt GPS-Höhe am Startpunkt gegen die von der Karte tatsächlich gerenderte Geländehöhe an derselben Stelle, inkl. Differenz — hilft, einen gemeldeten Höhenversatz (Linie liegt teils im Gelände) mit echten Zahlen statt Vermutungen einzugrenzen. Wird wieder entfernt, sobald die Ursache geklärt ist." },
  { v: "6.19.7", note: "Flugdetail ▸ Vollbild-Karte ▸ 3D-Satellit: Höhen-Linie versank stellenweise nachträglich im Gelände, sobald die Terrain-Kacheln fertig geladen waren — Ursache war eine 1.4-fache Geländeüberhöhung, die das sichtbare Gelände über seine echte Höhe hinauswachsen liess, während die Linie auf der echten (nicht überhöhten) GPS-Höhe blieb. Geländeüberhöhung jetzt auf 1.0 (echte Höhe) reduziert." },
  { v: "6.19.6", note: "Flugdetail ▸ Vollbild-Karte ▸ 3D-Satellit: tatsächlicher Grund für \"Track am Boden fixiert\" gefunden (MapLibre-Quelltext direkt geprüft, nicht mehr geraten) — die Kamera-Matrix für eigene 3D-Objekte erwartet die Koordinaten in einer anderen Skalierung (× Weltgrösse, abhängig vom Zoom) als bisher verwendet; dadurch kollabierte die ganze Höhen-Linie praktisch auf einen Punkt und war faktisch unsichtbar, übrig blieb nur die bodengebundene 2D-Linie. Jetzt korrekt skaliert." },
  { v: "6.19.5", note: "Flugdetail ▸ Vollbild-Karte ▸ 3D-Satellit: wahrscheinlichster Grund gefunden, warum die neue Höhen-Linie aus v6.19.4 gar nicht erschien — sie verliess sich auf eine SDK-Klasse (MercatorCoordinate), deren Verfügbarkeit auf dem Karten-Objekt sich aus dieser Sandbox nie direkt prüfen liess; fehlte sie, blieb die Linie lautlos unsichtbar und nur die bodengebundene 2D-Linie war weiterhin zu sehen — genau das gemeldete Symptom. Die nötige Lon/Lat/Höhe-Umrechnung jetzt selbst nachgebaut (Formel 1:1 aus dem MapLibre-Quelltext übernommen und geprüft), ohne jede Abhängigkeit von dieser SDK-Klasse." },
  { v: "6.19.4", note: "Flugdetail ▸ Vollbild-Karte ▸ 3D-Satellit: Höhen-Track grundlegend neu umgesetzt — die bisherigen fill-extrusion-\"Vorhänge\" (v6.18.1–v6.19.3) waren immer massive 3D-Blöcke und sahen darum zwangsläufig nach Balken statt nach einer Linie aus. Jetzt eine echte, direkt per WebGL gezeichnete 3D-Linie durch die tatsächlichen IGC-Trackpunkte (leicht geglättete Höhe), unabhängig vom Gelände positioniert — kein Geländeabgleich mehr nötig, darum auch keine der früheren Lücken/Verschwinde-Probleme." },
  { v: "6.19.3", note: "Flugdetail ▸ Vollbild-Karte ▸ 3D-Satellit: das Höhenband war streckenweise unsichtbar — teils weil eine bekannte MapLibre-Macke für noch nicht geladene Terrain-Kacheln 0 statt eines Fehlers zurückgab (wurde als falsche, winzige Höhe übernommen), teils weil kurz nach dem Start/beim Hangsoaring die errechnete Höhe über Gelände durch GPS-/Geländedaten-Ungenauigkeit nahe 0 werden kann. Werte unter 200 m Geländehöhe gelten jetzt als \"Kachel noch nicht geladen\" und werden übersprungen (das Band überbrückt die Lücke), eine Mindesthöhe sorgt dafür, dass das Band nicht mehr ganz im Gelände verschwindet, und der Vorhang wird nach dem Kamera-Sprung dreimal mit wachsendem Abstand neu aufgebaut, damit auch bei einem langen Streckenflug alle Terrain-Kacheln Zeit zum Laden bekommen." },
  { v: "6.19.2", note: "Flugdetail ▸ Vollbild-Karte ▸ 3D-Satellit: das lückenlose Band aus v6.19.1 reichte durchgehend vom Boden bis zur Flughöhe — bei 100-500+ m Höhe über Gelände (normale Thermikhöhen) wirkte das aus der Kamera nicht wie eine Linie, sondern wie eine massive Wand (Nutzer-Screenshot). Zeigt jetzt nur noch ein dünnes, frei schwebendes Band exakt auf der echten Flughöhe (10 m dick), ohne Verbindung zum Boden." },
  { v: "6.19.1", note: "Flugdetail ▸ Vollbild-Karte ▸ 3D-Satellit: Track-Vorhang aus v6.18.1 nachgebessert — war als einzelne, durch Lücken getrennte Säulen kaum als zusammenhängende Linie erkennbar, zudem liess ein in dieser SDK-Version fehlerhaftes Verlaufs-Shading (fill-extrusion-vertical-gradient über Terrain) die Spur zu dunkel wirken. Jetzt ein lückenloses Band aus aneinander anschliessenden Segmenten in kräftigem, voll deckendem Gelb statt einzelner Säulen mit Verlauf. Die Boden-Trackline (zwangsläufig weiterhin am Boden) ist dafür im 3D-Satellit deutlich schmaler/blasser als in 2D, damit sie nicht mehr mit dem erhöhten Track konkurriert." },
  { v: "6.19", note: "Statistik ▸ Startplätze/Landeplätze/Passagiere: eigenes Suchfeld pro Kachel (gleiche Syntax wie überall sonst in der App: feld:wert, +wort, -wort, UND/ODER) — filtert direkt, welche Flüge in die Gruppierung einfliessen." },
  { v: "6.18.1", note: "Flugdetail ▸ Vollbild-Karte ▸ 3D-Satellit: Track lag wieder flach am Boden statt über dem Gelände. MapLibre kann Linien in dieser SDK-Version nicht in echter Höhe über Terrain zeichnen — stattdessen jetzt ein \"Vorhang\" aus vielen schmalen, einzeln auf die tatsächliche GPS-Höhe extrudierten Säulen entlang des Tracks (oben heller auslaufend), der die reale Flughöhe über dem Gelände zeigt. Normale 2D-Ansicht unverändert." },
  { v: "6.18", note: "Statistik ▸ Saison: Kacheldesign durch eine Liste ersetzt (Bezeichnung links, Wert rechtsbündig hervorgehoben) — kompakter, besser lesbar bei vielen aktivierten Kennzahlen. Flugdetail ▸ Vollbild-Karte: neuer 🛰️-Knopf schaltet auf eine 3D-Satellit-Ansicht um (schräge Kamera, Gelände-Relief) — zoom-/schwenkbar wie gewohnt, Abspielen/Wendepunkte/GPS-Visualizer unverändert; die kleine Vorschau-Karte bleibt immer 2D." },
  { v: "6.17", note: "Statistik ▸ Saison: die separate Box \"Persönliche Rekorde\" entfernt und mit den Hauptkacheln zu einer einzigen, frei konfigurierbaren Liste zusammengeführt (ein Rekord war ja nur eine Kachel mit Flugname als Zusatz) — dabei gleich deutlich erweitert, u.a. um Ø/stärkstes Sinken und Ø Steigen, auf jetzt 23 wählbare Kacheln total." },
  { v: "6.16", note: "Statistik ▸ Saison: die 4 Hauptkacheln und die 3 Rekorde (Längster/Weitester/Höchster Flug) sind jetzt beide per ⚙️ frei wählbar und per ↑/↓ sortierbar, aus insgesamt 18 Kacheln-Kennzahlen bzw. 6 Rekorden. Neu bei den Rekorden: Schnellster Flug und Meister Höhengewinn." },
  { v: "6.15.2", note: "XContest-Button im Flugdetail verlinkt jetzt wieder auf die eigene Flugliste statt auf einen Direktlink zum Flug — XContest braucht dafür die exakte Startminute, die sich nicht zuverlässig genug vorhersagen lässt (sonst \"Invalid flight ident\"). Flug in der kurzen Liste selbst antippen ist zuverlässiger." },
  { v: "6.15.1", note: "IGC-Import: Abhebe-Erkennung aus v6.15 wieder zurückgenommen — bei zwei Testflügen schätzte sie den Startzeitpunkt mal zu früh, mal (bei schnellen Wettkampf-Starts) 26 Sekunden zu spät, was den XContest-Link mal in die eine, mal in die andere Richtung verfehlte. Startzeit/-höhe/-ort kommen wieder vom allerersten Track-Punkt, wie vor v6.15." },
  { v: "6.15", note: "IGC-Import: Startzeit/-höhe/-ort werden jetzt per echter Abhebe-Erkennung ermittelt (erste Bodengeschwindigkeit über 15 km/h, mehrere Sekunden am Stück), statt einfach den allerersten Track-Punkt zu nehmen — der lag oft schon vor dem eigentlichen Start, je nachdem wann die Flugsoftware zu loggen beginnt. Flugdauer passt sich entsprechend an; bringt die Startzeit näher an XContests eigene Erkennung (exakte Übereinstimmung aber nicht garantiert, da andere Algorithmen)." },
  { v: "6.14.7", note: "XContest-Link im Flugdetail: Startzeit wurde auf die Minute abgeschnitten statt gerundet (z.B. 12:17:41 → 12:17 statt korrekt 12:18) — traf dadurch nicht immer den Flug bei XContest. Rundet jetzt korrekt." },
  { v: "6.14.6", note: "XContest-Link im Flugdetail: die Oktober-Jahrgang-Anpassung aus v6.14.5 war falsch (ein Flug vom 12.10.2026 braucht nachweislich weiterhin Jahr 2026, nicht 2027) und wurde zurückgenommen — Jahreszahl im Link entspricht wieder einfach dem Flugdatum." },
  { v: "6.14.5", note: "XContest-Link im Flugdetail: Flüge ab 1. Oktober verweisen jetzt auf den Jahrgang des Folgejahres (XContest eröffnet jeweils um diese Zeit die neue Saison) statt auf den Jahrgang des Kalenderjahres." },
  { v: "6.14.4", note: "App-Icon erneut überarbeitet (Home-Bildschirm-Icon der PWA): Schriftzug \"flugbuch\" jetzt zweizeilig (flug/buch) und grösser. Alle Auflösungen (1024, 180, 167, 152, 120)." },
  { v: "6.14.3", note: "App-Icon nochmals überarbeitet (Home-Bildschirm-Icon der PWA): Akzentform rechts (Dreieck/Viertelkreis) entfernt, jetzt nur noch Bogen + Schriftzug \"flugbuch\" auf dunkelblauem Hintergrund. Alle Auflösungen (1024, 180, 167, 152, 120)." },
  { v: "6.14.2", note: "App-Icon aktualisiert (Home-Bildschirm-Icon der PWA), gleicher Look (dunkelblauer Hintergrund, weisser Bogen, Schriftzug \"flugbuch\"), Akzentform rechts jetzt ein schlichtes Dreieck statt Viertelkreis. Alle Auflösungen (1024, 180, 167, 152, 120)." },
  { v: "6.14.1", note: "Anleitung-Kacheln (Ausrüstung ▸ Wartung): Bugfix — eine einzelne Kachel mit ungewöhnlich grossem Vorschaubild oder langem Dateinamen sprengte die ganze Grid-Spalte und machte dabei auch andere Kacheln in derselben Spalte (andere Zeile) übergross." },
  { v: "6.14", note: "Backup: die Dateiinhalte der Anleitung-Anhänge (Fotos/PDFs aus Ausrüstung ▸ Wartung) sind nicht mehr im normalen Backup enthalten — die konnten es stark aufblähen. Stattdessen neues, separates \"📎 Wartungs-Dateien sichern/importieren\" im Backup-Menü (Flugliste ▸ 💾), das nur diese Anhänge auf Anfrage sichert." },
  { v: "6.13", note: "Ausrüstung ▸ Wartung (Reserve/Schirm/Sitz): neue Kachel \"📎 Anleitung\" neben Check-Intervall — pro Position lassen sich mp4/jpg/pdf-Dateien importieren, umbenennen und per ▲▼ sortieren, mit Vorschau direkt in der App. Wird wie die übrigen Wartungsdaten automatisch vom Backup-Export/Import erfasst." },
  { v: "6.12.3", note: "Titelzeile von Flugbuch/Statistik/Ausrüstung/Reisen: das rote ❓ (Hilfe) rechts entfernt, stattdessen je 3 Icons zu den anderen Hauptkapiteln (direkte Querverlinkung). In Flugbuch blenden diese 3 Icons aus, solange eines der Funktions-Icons (💡📥💾☑️🔍) aktiv angezeigt wird." },
  { v: "6.12.2", note: "Neues App-Icon fürs Home-Bildschirm-Icon (PWA): dunkelblauer Hintergrund mit weissem Bogen (\"Flugkurve\"), kleinem Akzent-Viertelkreis und dem Schriftzug \"flugbuch\" (flug in Amber, buch in Weiss), in allen bisherigen Auflösungen (1024, 180, 167, 152, 120)." },
  { v: "6.12.1", note: "Flugliste, ➕ Neuer Flug: fragt jetzt zuerst, ob eine IGC-Datei importiert oder ein leerer Flug ohne IGC angelegt werden soll — beide Wege bleiben danach in der Flugliste, statt direkt ins Flugdetail zu springen." },
  { v: "6.12", note: "Flugliste-Header grundlegend neu: statt fester Icon-Reihen jetzt nur noch der antippbare Titel \"Flugbuch\" — öffnet ein Klappmenü mit allen 9 Kacheln (Start/Gespeicherte Darstellungen/Minimal/Neuer Flug/Import/Backup/Auswahl/Suchen/Weltkarte). Start, Neuer Flug und Weltkarte lösen sofort ihre Aktion aus; die übrigen bleiben als angeheftete Icons rechts im Header sichtbar, auch mehrere gleichzeitig — Antippen irgendeines davon schliesst alle wieder. Minimal nur auf dem iPhone, nicht bei iPad/Mac." },
  { v: "6.11", note: "Flugliste-Header: das grüne ➕ (Neuer Flug) leuchtet jetzt deutlich heller/stärker (hellgrün statt dunkler, mit Leuchteffekt). hilfe.jsx (Voll- und Kurzfassung) auf den neuen Header mit ➕/⚙️/🔡·🔤 statt der bisherigen \"+Flug\"/\"+Edit\"-Pillen nachgeführt." },
  { v: "6.10.1", note: "Flugliste-Header: \"+ Flug\" und \"+/-Edit\" durch gleich grosse Icon-Buttons wie 🏠 ersetzt (➕ Neuer Flug, ⚙️ Werkzeugleiste ein-/ausblenden), dazu neu das 🔡/🔤-Icon für die Minimal-Ansicht (zeigt den aktuellen Zustand) — dafür aus der Icon-Zeile im 💡-Menü entfernt, dort jetzt wieder 4 statt 5 Icons. Alle drei rechts im Header nebeneinander." },
  { v: "6.10", note: "Flugliste: neue \"Minimal\"-Listenansicht, über das 🔡/🔤-Icon in der Icon-Zeile des 💡-Menüs (\"Gespeicherte Darstellungen\", 3. von 5, zeigt den aktuellen Zustand) ein-/ausschaltbar — zeigt jeden Flug nur noch einzeilig mit Nr./Datum (kurz)/Startplatz/Passagier-Symbol (ohne Namen)/Hike-Symbol/Bewertung/Distanz/Dauer, Schrift und Farben identisch zur normalen Ansicht. Bleibt über Neustarts erhalten." },
  { v: "6.9.1", note: "Statistik, Graph, Modus Frei: der sichtbare Bereich (Min/Max) von X- und Y-Achse ist jetzt einzeln über \"Bereich\" im jeweiligen Achsen-Popup manuell editierbar, unabhängig vom Pinch-Zoom — beim Datum-Feld über einen Datums-Picker, sonst als Zahl." },
  { v: "6.9", note: "Statistik: es ist immer genau eine der 7 Hauptkacheln aktiv, mit deutlich grösserem Pfeil, Details permanent darunter sichtbar (Standard beim Öffnen: Schirm) — das bisherige separate ☰-Ein-/Ausblenden-Badge entfällt dafür. Antippen der aktiven Kachel zeigt kurz alle 7 zur Auswahl; Tippen auf eine davon macht sie zur neuen aktiven Kachel samt Details, die übrigen schliessen automatisch. Graph (eigene Vollbild-Ebene statt Details inline) fügt sich gleich ein: \"Schliessen\" öffnet die Auswahl, ein erneuter Tipp auf Graph öffnet direkt wieder das Vollbild." },
  { v: "6.8.3", note: "Statistik: die Kacheln Passagiere/Startplätze/Landeplätze zeigen jetzt dieselben Zusatzwerte wie Schirm (Gesamte Flugzeit, Längster Flug, Gesamte Distanz, Weitester Flug, Zeit/Flug, km/Flug, Grösste Höhe, Startplätze, Landeplätze) — bisher nur Erster/Letzter Flug bzw. bei Start-/Landeplätzen zusätzlich m.ü.M." },
  { v: "6.8.2", note: "Offline-Modus: zwei Bugs im Service Worker behoben. 1) Von Statistik/Reisen aus per Klick geöffnete Flüge (URL mit Filter-Parametern) liessen sich offline nicht öffnen, wenn nicht exakt diese URL zuvor online besucht wurde — der Cache-Fallback ignoriert Query-Parameter jetzt. 2) Extern geladene Dateien ohne CORS-Freigabe (React/Babel/tz-lookup/MapTiler) wurden vom Cache stillschweigend übersprungen, weil solche \"opaken\" Antworten technisch nie als \"ok\" gelten — werden jetzt trotzdem gecacht, war u.a. die Ursache dafür, dass die Karte offline manchmal leer blieb." },
  { v: "6.8.1", note: "Flugbuch: die 6er-Icon-Zeile (Import/Backup/Auswahl/Weltkarte/Darstellungen/Suchen) ist jetzt als Ganzes ein-/ausblendbar (▾/▸-Button neben \"+ Flug\"), um mehr Platz für die Flugliste zu schaffen — Zustand bleibt über Neustarts erhalten." },
  { v: "6.8", note: "Home-Header (Telefon-Layout) neu geordnet: schmaler Streifen zwischen Bild und Flugbuch-Kachel (Hintergrund wie die Home-Grundfarbe) mit Zahnrad links und Backup-Datum/-Zeit rechts, einzeilig statt bisher auf dem Bild überlagert — Bildhöhe passt sich automatisch an. Versionsnummer jetzt direkt an den Titel angehängt statt eigener Zeile, mit eigener Farbe und eigener, unabhängig einstellbarer Schriftgrösse im Titel-Editor." },
  { v: "6.7.2", note: "Flugdetail, Höhenprofil: mit 2-Finger-Spreizgeste zoombar (bis 7×), im gezoomten Zustand mit einem Finger verschiebbar — bisher nur über die Zoomstufen-Auswahl möglich. Dabei den alten Konflikt mit dem Wischen zwischen Flügen behoben (ein Finger einer beginnenden Zwei-Finger-Geste wurde fälschlich als Wisch-Start erkannt)." },
  { v: "6.7.1", note: "Flugbuch (Schirm-Feld) und Ausrüstung ▸ Wartung (Name-Feld bei Reserve/Schirm/Sitz) warnen jetzt, wenn ein eingetippter Name einem bereits verwendeten Namen sehr ähnlich, aber nicht identisch ist (z.B. fehlendes Leerzeichen oder eine falsche Ziffer) — ein Hinweis auf einen möglichen Tippfehler statt einer zweiten, abweichenden Schreibweise für denselben Schirm. Bleibt bewusst Freitext, keine Auswahlpflicht." },
  { v: "6.6.8", note: "Home-Seite: readServiceUrgency (Reserve/Schirm/Sitz-Fälligkeit fürs Home-Tile) nutzt jetzt window.storage statt einem eigenen, doppelten rohen IndexedDB-Zugriff — spart die zweite indexedDB.open-Implementierung. readFlightStatsFromStorage bleibt bewusst beim eigenen Massen-Scan (window.storage hat keine Bulk-Lesefunktion, wäre bei vielen Flügen langsamer). Per Timing-Test verifiziert, dass window.storage schon vor dem ersten Mount der Home-Seite bereitsteht (keine Race Condition), und per Vergleichstest, dass die Fälligkeitsanzeige identisch bleibt." },
  { v: "6.6.7", note: "Ausrüstung, Wartung: die dreifach duplizierte CRUD-Logik und Fälligkeits-Berechnung für Reserve/Schirm/Sitz zu einer gemeinsamen, pro Kategorie parametrisierten Implementierung zusammengeführt (WARTUNG_KINDS-Konfiguration, computeDueStatus-Helfer, neue SlotTabsView-Komponente für die schmale Ansicht analog zur bestehenden SlotColumnsView). Rein intern — per Vergleichstest (identischer gerenderter DOM alt/neu, alle drei Kategorien, beide Layouts) und Persistenz-Test über einen Reload verifiziert, keine sichtbare Änderung." },
  { v: "6.6.6", note: "Weitere Code-Bereinigung nach dem Gesamt-Durchgang: toter Code entfernt (u.a. ungenutzte Hilfsfunktionen/Variablen in app.jsx und flugbuch.jsx), doppelte Logik zusammengeführt (Distanzberechnung, Dauer-Parser, ResizeObserver-Aufbau in flugbuch.jsx), veraltete Kommentare korrigiert. Ausrüstung, Reserve (iPhone-Ansicht): Beschriftung \"Packen\" vereinheitlicht zu \"Check\", passend zur iPad-Ansicht und zu Schirm/Sitz." },
  { v: "6.6.5", note: "wartung.jsx entfernt (verwaist seit dem Umzug der Wartung in den Ausrüstung-Tab, v5.0 — wartung.html bleibt als Weiterleitung bestehen). Dabei aufgefallen und mitbehoben: ausruestung.html/.jsx fehlten in der Service-Worker-Precache-Liste — die Seite war ohne vorherigen Online-Besuch nicht offline nutzbar." },
  { v: "6.6.4", note: "Bugfixes aus dem Code-Audit: Wartungs-Checks wurden nach Datums-Korrektur nicht neu sortiert (falsches Fälligkeitsdatum); addMonths berücksichtigte Monatslänge nicht (31.01. + 1 Monat sprang in den März statt Ende Februar); Starthöhe eines Hike-Flugs konnte beim Durchwischen der Flüge fälschlich gelöscht werden; Kachel-Layout im Flugdetail (settings:tileConfig) fehlte im Backup; Reise umbenennen löste bei jedem Tastendruck unnötig viele Schreibzugriffe aus statt erst beim Verlassen des Felds." },
  { v: "6.6.3", note: "Statistik: Code-Bereinigung nach vollständigem Durchgang durch statistik.jsx — Bugfix (Zoom-Wiederherstellung nach Flugdetail-Rücksprung ging verloren, wenn Gr. 1° nicht \"Jahr\" war), ~330 Zeilen nie verwendeter Code entfernt (ungenutzte Suchleisten-Komponente, verwaistes Sortier-Feature), doppelte Y-Achsen- und Label-Logik zusammengeführt." },
  { v: "6.6.2", note: "Weltkarte: IGC-Tracks antippbar — färbt den Track gelb und zeigt die Flugnummer, nochmaliges Antippen öffnet das Flugdetail." },
  { v: "6.6.1", note: "Flugliste: bei aktiver Suche zeigt die Treffer-Zeile den Suchfilter-Text neben der Trefferzahl an, beide in Rot." },
  { v: "6.6", note: "Flugliste/Weltkarte: neue \"IGC\"-Kachel neben Startplätze/Landeplätze, zeigt die IGC-Tracks der ausgewählten (bzw. gesuchten) Flüge als königsblaue Linien auf der Karte an." },
  { v: "6.5", note: "Graph, Modus Frei: im Zoom lässt sich ein einzelner Punkt antippen, um seine Flugnummer einzublenden — ein weiterer Tipp darauf öffnet den Flug direkt im Flugdetail (mit Zurück-Pfeil wieder zum Graph). Verschieben per Finger wieder einheitlich \"Inhalt folgt dem Finger\" auf beiden Achsen und in beiden Modi." },
  { v: "6.4", note: "Graph: der Achsen-Auslöser (bisher klein \"X-Achse ⋯\" oberhalb) ist jetzt ein grosser, fetter \"X\"- bzw. \"Y\"-Button links neben dem Auswahl-Dropdown, in gleicher Zeile — deutlich leichter zu treffen. hilfe.jsx entsprechend nachgeführt." },
  { v: "6.3.1", note: "Graph, Gruppiert: das X-Achsen-Sortierfeld (\"nach Y-Wert sortieren\") gibt es jetzt auch bei numerischen X-Feldern (z.B. Jahr), nicht mehr nur bei kategorischen — damit lässt sich z.B. eine Rangfolge \"Jahre mit den längsten Flügen\" statt der chronologischen Reihenfolge anzeigen." },
  { v: "6.3", note: "Graph, Modus Frei: neues \"Wert\"/\"Rang\"-Feld je Achse (neben ⇅) — bei \"Rang\" wird die Achse statt am eigenen Feldwert nach dem Rang der jeweils anderen Achse angeordnet (z.B. X = Rang nach Distanz statt Flugnummer), ergibt eine sortierte Verteilungskurve statt eines Streudiagramms. Richtung läuft über den bestehenden ⇅-Button." },
  { v: "6.2.4", note: "Graph: Verschieberichtung per Finger jetzt in Gruppiert und Frei sowie auf beiden Achsen einheitlich (Inhalt bewegt sich mit dem Finger). Auswahllisten-Icon (X-/Y-Achse) verkleinert zu ⚙️ und auf die Achsen-Titelzeile verschoben; an dessen alter Stelle bei kategorischem X (Gruppiert) neu ein kompaktes A-Z/Wert-Sortierfeld statt der bisherigen Checkbox-Zeile." },
  { v: "6.2.3", note: "Statistik, Graph: die Auswahllisten für X-/Y-Achse (Gruppiert und Frei) lassen sich jetzt per neuem ≡-Button frei umsortieren (↑/↓), unabhängig von der festen Standard-Reihenfolge im Code." },
  { v: "6.2.2", note: "Ausrüstung, Gewichte: jede Kategorie (Schirm, Sitz, ...) klappt jetzt unabhängig per Klick auf den Namen auf/zu, statt über einen gemeinsamen ✏️/✓-Button für alle Kategorien gleichzeitig. Flugliste: die Kurzstatistik-Kachel unter der Flug-Anzahl öffnet die Werte-Auswahl jetzt per Klick auf die Werte selbst statt über ein eigenes ⚙️-Icon; deren Popup schliesst jetzt über \"Schliessen\" (speichert automatisch), auch bei Klick daneben." },
  { v: "6.2.1", note: "Fix Home/Ausrüstung-Kachel: die gelb/grün-Einfärbung des nächsten Reserve-Packdatums nutzt jetzt dieselbe Schwelle (fällig innert 30 Tagen) wie unter Wartung, statt \"noch im laufenden Kalendermonat\"." },
  { v: "6.2", note: "Neue Kachel \"🎓 Brevet\" in Ausrüstung (neben Gewichte und Wartung): Ausweise/Brevets mit Foto erfassen, inkl. Perspektiv-Korrektur beim Fotografieren (analog Tauchbuch). Im Backup-Export/-Import enthalten." },
  { v: "6.1.4", note: "Gespeicherte Darstellungen (Flugliste): neuer ✏️-Bearbeiten-Modus zum Ändern von Name und Filter einer bestehenden Darstellung, ohne sie löschen und neu speichern zu müssen." },
  { v: "6.1.3", note: "Fix Flugdetail: der Schirm-Name liess sich in der Inline-Schnellbearbeitung nur aus der Ausrüstungsliste auswählen (reines Dropdown), nicht mehr frei eintippen. Jetzt ein Textfeld mit Autovervollständigung — beliebiger Name überschreibbar." },
  { v: "6.1.2", note: "Statistik, Schirm-Zeitleiste: Klick auf ein Jahr im Balken eines Schirms öffnet die Flugliste gefiltert auf diesen Schirm UND dieses Jahr, gleicher Rücksprung wie beim Schirmnamen." },
  { v: "6.1.1", note: "Statistik, Schirm-Zeitleiste: Schirmnamen sind jetzt anklickbar und öffnen die Flugliste gefiltert auf diesen Schirm, mit Rücksprung wieder zur Zeitleiste." },
  { v: "6.1", note: "Schirm-Icon auf der Karte/Cine-Wiedergabe wird jetzt automatisch anhand des Schirm-Namens im Flug gewählt (z.B. \"Mentor\" bei \"Ozone Mentor 7\") statt eines fest gewählten Icons. Ohne Treffer kommt das eigene Symbol aus den Einstellungen zum Einsatz." },
  { v: "6.0", note: "Graph-Badge (Statistik) fertig ausgebaut: öffnet jetzt formatfüllend über der ganzen Seite statt als Kachel, die Zeichenfläche misst ihre Breite laufend und nutzt beim Drehen ins Querformat den ganzen Bildschirm. Zwei Modi — \"Gruppiert\" (Balken je X-Wert; X/Y frei wählbar aus allen Flugdatenfeldern inkl. Flugnummer; bei Namensfeldern wie Reise/Schirm wahlweise alphabetisch oder nach dem angezeigten Y-Wert sortierbar) und \"Frei\" (ein Punkt pro Flug, X/Y teilen sich dieselbe Feldliste) — beide mit echtem Bereichs-Zoom per Pinch, Verschieben per Finger (X und Y mit je eigener Scrollrichtung), Achsen-Umkehr, und einer optionalen gestrichelten Trendlinie (lineare Regression, nur wo statistisch sinnvoll, ausblendbar). Bezug-Zeile führt direkt zur entsprechend gefilterten Flugliste und wieder zurück." },
  { v: "5.9", note: "Statistik: neues Badge \"📈 Graph\" — zeigt die gerade in der Flugliste aktive Gruppierung (Gr. 1°) und Filterung als Balkendiagramm; X-/Y-Achse danach im Badge selbst frei wählbar, bei gesetzter Gr. 2° zusätzlich ein \"Aufschlüsseln nach…\"-Dropdown zum Einschränken auf einen einzelnen Gr.-2°-Wert. Erste Ausbaustufe — weitere Darstellungen und Pinch-Zoom folgen. Ausserdem (statistik.jsx): derselbe Fix wie in 5.8.3 für mehrere Suchbegriffe ohne UND/&& sowie Klammern ohne Leerzeichen, und \"Monat\" auch hier als reguläres Suchfeld." },
  { v: "5.8.3", note: "Suche: \"Monat\" ist jetzt regulär als Feld wählbar (auch mit \"zwischen\"-Option, z.B. für Flüge in der ersten Jahreshälfte über alle Jahre). Fix: mehrere Suchbegriffe ohne UND/&& dazwischen (z.B. \"monat>=1 monat<=6\") wurden bisher stillschweigend auf den ersten Begriff reduziert statt kombiniert; ebenso wurden Klammern ohne Leerzeichen (z.B. \"(a)\") beim Zerlegen der Suchanfrage falsch behandelt." },
  { v: "5.8.2", note: "Flugdetail: der \"XContest\"-Button führt jetzt direkt zum passenden Flug (statt nur zur eigenen \"Meine Flüge\"-Übersicht) — Datum und Startzeit werden dafür automatisch in das von XContest erwartete Format bzw. in UTC umgerechnet (Zeitzone anhand Startkoordinate + Datum bestimmt, wie beim IGC-Import). Ohne Startkoordinate oder Startzeit bleibt der Link wie bisher auf der allgemeinen Übersicht." },
  { v: "5.8.1", note: "Flugliste, Suchen/Sortieren/Gruppieren-Panel: Gr. 1°/2° ~15% schmaler, Suchfeld dafür verbreitert — beide jetzt exakt gleich breit, ebenso die kleinen \"Gruppen sortieren nach…\"-Felder von Gr. 1° und Gr. 2° untereinander (vorher je nach gewähltem Feld unterschiedlich breit). Flugdetail: die \"☰ Sortieren\"-Kachel über den Flugdaten zeigt jetzt nur noch das Symbol, ohne Text." },
  { v: "5.8", note: "Flugliste: die Statistik-Kachel unter der Flug-Anzahl (Zeitraum/Gesamtzeit/Ges.Distanz/Ø Dauer/Ø Distanz/max. Dauer/max. km/max. Höhe/Startplätze/Schirme) ist jetzt über ⚙️ konfigurierbar — einzelne Werte aus-/einblendbar und per ↑/↓ neu anordenbar, wie bei den Kopieren-Spalten." },
  { v: "5.7.20", note: "Fix Gruppierung nach Bewertung: bei manchen Flügen war die Bewertung als Text statt als Zahl gespeichert (vermutlich Altlast einer sehr frühen App-Version) — dadurch behandelte die Gruppierung z.B. 4 Sterne als Zahl und 4 Sterne als Text als zwei verschiedene, gleich beschriftete Gruppen, was in der Flugliste wie eine mittendrin unterbrochene Gruppe aussah. Bewertung wird jetzt überall konsequent als Zahl behandelt, einmalige Nachkorrektur beim nächsten App-Start bereinigt bestehende Flüge." },
  { v: "5.7.19", note: "Fix: Datum eines Flugs bearbeiten (einzeln oder in der Massenbearbeitung) liess Jahr/Monat für die Jahr-/Monat-Gruppierung unverändert — ein auf ein anderes Jahr umdatierter Flug blieb dadurch dauerhaft in der alten Jahresgruppe hängen, obwohl das Datum selbst korrekt angezeigt wurde. Jahr/Monat werden jetzt bei jeder Datum-Änderung neu abgeleitet. Einmalige Nachkorrektur beim nächsten App-Start gleicht bereits betroffene Flüge rückwirkend an." },
  { v: "5.7.18", note: "Fix: der Zeilen-Baukasten der Suche übernahm eine über Suchen/Sortieren-Panel geladene gespeicherte Darstellung, einen freien Text-Edit im Suchfeld oder ✕ Löschen nicht — bearbeitete man danach eine Baukasten-Zeile, wurde der gerade erst gesetzte Filter durch den alten, im Baukasten noch hinterlegten Stand überschrieben. Baukasten gleicht sich jetzt bei jeder externen Änderung des Suchtexts korrekt ab." },
  { v: "5.7.17", note: "Flugliste: vor der Distanz-Anzeige (egal ob als Haupt- oder Nebenwert, je nach Sortierung) erscheint jetzt bei bekannter Routenart ein kleines Symbol — ▲ für ein Dreieck (grün bei FAI, sonst wie die Distanz-Anzeige eingefärbt), ▬ für eine Freie Strecke." },
  { v: "5.7.16", note: "Fix Dreieck-Route auf der Karte: zeichnete bisher einen künstlichen 4. Punkt ein (nächster späterer Trackpunkt zu Turnpoint 1), der bei manchen Flügen eine viel zu weit offen wirkende, irreführende Form ergab, obwohl die berechnete FAI-/Flach-Einstufung selbst stimmte. Zeigt jetzt das echte, geschlossene 3-Punkte-Dreieck (Turnpoint 1-2-3, Schliessung direkt zurück zu Turnpoint 1) — wie auf XContest selbst. Einmalige Nachkorrektur beim nächsten App-Start aktualisiert bestehende Flüge entsprechend." },
  { v: "5.7.15", note: "Beim Setzen der Routenart zieht jetzt auch die auf der Karte gezeichnete Route (nicht nur Distanz) automatisch mit — bleibt weiterhin über die Kartenansicht editierbar. Einmalige Nachkorrektur beim nächsten App-Start gleicht das bei allen bestehenden Flügen mit einer der drei automatisch vergebenen Routenarten entsprechend an." },
  { v: "5.7.14", note: "Distanz passt sich beim Setzen der Routenart (Freie Strecke/Flaches Dreieck/FAI-Dreieck) automatisch an die dazu berechnete Streckenlänge an, bleibt danach aber ganz normal frei überschreibbar. Einmalige Nachkorrektur beim nächsten App-Start gleicht Distanz bei allen bestehenden Flügen mit einer der drei Routenarten entsprechend an." },
  { v: "5.7.13", note: "Fix: die Nachkorrektur-Migration (5.7.11/12) blockierte bei vielen Flügen mit GPS-Track den Hauptthread so lange, dass die App beim Start einfror. Läuft jetzt erst nach dem ersten Render, Flug für Flug mit kurzer Pause dazwischen — die Liste erscheint sofort und aktualisiert sich währenddessen laufend." },
  { v: "5.7.12", note: "Kritischer Fix: die Nachkorrektur-Migration (5.7.11) konnte bei Flügen mit >400 Track-Punkten abstürzen (Index-Fehler durch Fliesskomma-Rundung) und liess dadurch die ganze Flugliste leer erscheinen — Skalierung korrigiert und Migration pro Flug abgesichert, damit ein einzelner Track nie mehr das Laden aller Flüge verhindern kann." },
  { v: "5.7.11", note: "Einmalige Nachkorrektur beim nächsten App-Start: Routenart und eingezeichnete Route bestehender Flüge mit GPS-Track werden mit dem korrigierten Dreieck-Algorithmus neu bestimmt — nur bei Flügen, deren Routenart noch automatisch vergeben ist (nicht von Hand geändert)." },
  { v: "5.7.10", note: "Fix Flaches/FAI-Dreieck-Berechnung (Nachbesserung): Die Schliessungs-Prüfung lässt laut XContest auch Turnpoint 1 selbst leicht verschieben (nächstes Punktpaar zwischen dem ganzen bisherigen Track und dem Track ab Turnpoint 3, nicht nur die Distanz zu Turnpoint 1 selbst). Am realen 8.77-km-FAI-Flug jetzt praktisch exakt: 8.77 km / 12.27 statt 12.28 Punkte." },
  { v: "5.7.9", note: "Fix Flaches/FAI-Dreieck-Berechnung: Grundlegend falsches Modell korrigiert (XContest-Dreiecke haben 3 Turnpoints, nicht 4 — die Schliessungs-Lücke ist der Abstand, den der geflogene Track später zum ersten Turnpoint wieder erreicht, kein separat gewählter 4. Punkt). An einem realen 8.77-km-FAI-Flug verifiziert: statt vorher 1.16 km jetzt 8.33 km (~5% Näherung)." },
  { v: "5.7.8", note: "Flugdetail: unter Distanz werden jetzt (bei vorhandenem GPS-Track) zusätzlich das grösstmögliche Flache Dreieck und das grösstmögliche FAI-Dreieck gemäss XContest-Vorgaben berechnet und mit ihren XContest-Punkten angezeigt." },
  { v: "5.7.7", note: "Flugdetail: GPS-Visualizer-Link und die ASL/m/s-Filter zu einer gemeinsamen Kachel zusammengefasst und ans rechte Ende der Reihe verschoben, die Zoom-Kachel rückt dadurch nach links vor." },
  { v: "5.7.6", note: "Flugdetail: Startzeit, Startplatz und Start müM sind jetzt grün eingefärbt, Landezeit, Landeplatz und Landung müM rot — wie schon bei den Start-/Landung-Koordinaten-Kacheln, zur besseren Übersicht in der Flugdaten-Liste." },
  { v: "5.7.5", note: "Fix: Antippen eines Eintrags in Statistik (Schirm/Start-/Landeplatz/Passagier/Hike-Ort) filterte die Flugliste auf \"enthält\" statt \"exakt\" — z.B. zog \"Fiesch\" auch alle \"Fiescheralp\"-Flüge mit rein." },
  { v: "5.7.4", note: "Fix (eigentliche Ursache des Marker/Linie-Versatzes): die Routen-Punkte hatten ein inline position:relative statt position:absolute im Marker-Element — das überschrieb MapLibres eigene Positionierungs-Regel, wodurch der Marker statt exakt auf der Kartenkoordinate an seiner Position im Dokumentfluss landete (Versatz wuchs mit jedem weiteren Punkt). Gleicher Fix auch beim Flug-Positionsmarker (Gleitschirm-/Wanderschuh-Symbol) während der Wiedergabe angewendet." },
  { v: "5.7.3", note: "Fix: Routen-Linie auf der Karte konnte an den Wendepunkten sichtbar von der gelben Nummern-Markierung abweichen (schlimmer bei kleinem Zoom, besser aber nie ganz deckungsgleich bei starkem Zoom) — Ursache war eine interne Vereinfachung/Rundung der Linie durch die Kartenbibliothek, die bei nur 2-5 exakten Punkten unnötig ist und jetzt abgeschaltet ist." },
  { v: "5.7.2", note: "IGC-Import schlägt jetzt auch Startplatz und Landung vor: liegt der Start-/Landepunkt innerhalb 5km eines bereits bekannten, benannten Platzes aus einem anderen Flug, wird dessen Name übernommen (nur wenn das Feld leer ist) — bei einem komplett neuen Ort bleibt es leer statt zu raten." },
  { v: "5.7.1", note: "Kartenbearbeitung der Route (5.7): Punkte lassen sich jetzt auch hinzufügen (\"+ Punkt\"-Knopf im Vollbild, dann Karte antippen) und löschen (×-Symbol am Punkt) — nötig, um eine offene freie Strecke in ein tatsächlich geschlossenes Dreieck umzuwandeln oder umgekehrt. Ausserdem: Linie folgt beim Ziehen jetzt zuverlässig auch bei mehreren Änderungen hintereinander (vorher konnte eine zweite Korrektur die erste überschreiben)." },
  { v: "5.7", note: "Kartenansicht im Flugdetail zeigt jetzt die automatisch erkannte Route (freie Strecke/Dreieck) als gestrichelte gelbe Linie über dem Flug-Track, nummerierte Punkte für die einzelnen Wendepunkte. Im Vollbild sind diese Punkte per Drag verschiebbar — Distanz und Routenart werden dabei live neu berechnet, so lässt sich eine falsch erkannte Route direkt auf der Karte korrigieren." },
  { v: "5.6", note: "IGC-Import erkennt jetzt auch geschlossene Dreiecke (Flach/FAI, nach XContest-Bonuspunkten bewertet) und schlägt die bestbewertete Route als Distanz vor, nicht mehr nur die freie Strecke. Neues Feld \"Routenart\" im Flugdetail (Freie Strecke/Flaches Dreieck/FAI-Dreieck) — wie Distanz ein überschreibbarer Vorschlag, kein automatischer Endwert." },
  { v: "5.5.1", note: "IGC-Import: Distanz-Feld wird jetzt als editierbarer Vorschlag vorausgefüllt (freie Streckenberechnung über bis zu 3 Wendepunkte, ~78% exakte Treffer gegen bekannte XContest-Werte) statt komplett leer zu bleiben — bestehende oder manuell eingetragene Werte werden nie überschrieben. Ausserdem: Max.Steigen/Max.Sinken-Berechnung nutzt jetzt Druckhöhe statt GPS-Höhe (deutlich genauer) und das Weltkarte-Icon in der Flugliste ist neu ein Globus." },
  { v: "5.5", note: "Schirm-Zeitleiste: Einstellungen (Farben, Reihenfolge, Ausblenden, Gruppierung/Sortierung) sind jetzt Teil des normalen Backups. Antippen eines Schirm-Eintrags in Statistik öffnet neu direkt die (vorgefilterte) Flugliste statt einer eigenen Übersicht — Flug-Details/Zurück verhalten sich wie gewohnt, \"Zurück\" aus der Liste führt wieder zu Statistik/Schirm zurück." },
  { v: "5.4", note: "Statistik ▸ Schirm: neue Zeitleisten-Grafik über der Schirm-Liste — eine Zeile pro Schirm, eine Spalte pro Jahr, Zelle = Anzahl Flüge; farblich nach Kategorie gruppiert (Standard/Tandem/Leicht), automatisch aus dem Typ (Solo/Biplace/Hike) der jeweiligen Flüge abgeleitet. Schirm-Name und Startjahr bleiben beim horizontalen Scrollen durch die Jahre fixiert. Eigenes Suchfeld darüber (identisches Filter-/Zeilen-Baukasten-System wie in der Flugliste, inkl. UND/ODER/Klammern) filtert, welche Flüge in die Jahres-Zellen einfliessen. ✏️ Bearbeiten-Modus: Balkenfarbe pro Schirm frei wählbar (auch zweifarbig, als Verlauf), Reihenfolge der Schirme innerhalb ihrer Kategorie per ▲▼ verschiebbar. Alles wird gespeichert." },
  { v: "5.3", note: "Suche unterstützt jetzt echte Klammerung: \"dauer>2h UND (schirm:XI ODER schirm:Artik)\" funktioniert direkt (Freitext oder Baukasten) statt nur über die alte UND-bindet-stärker-als-ODER-Regel. Die Such-Engine wertet dafür nicht mehr flach aus, sondern baut einen echten UND/ODER-Baum (rekursiver Parser). Im Zeilen-Baukasten neu ein \"( )\"-Kästchen pro Zeile — ab 2 benachbart markierten Zeilen entsteht eine Klammer-Gruppe, sichtbar als violette Linie am linken Rand." },
  { v: "5.2.1", note: "Suchen-Baukasten: jede Zeile hat jetzt ihre eigene UND/ODER-Verknüpfung zur vorherigen Zeile (antippbar), statt einem einzigen Schalter für alle Zeilen — gemischte Verknüpfungen wie \"A UND B ODER C\" lassen sich damit erstmals per Baukasten statt nur per Freitext bauen. Ausserdem: bei aktiver Suche neben \"X Treffer\" ein aufklappbares Statistik-Feld (Gesamtdauer/-distanz, Ø Dauer/Distanz, längster/weitester Flug, Max. Höhe, Anzahl Startplätze/Schirme, Ø Bewertung, Zeitraum) über genau die gefundene Auswahl." },
  { v: "5.2", note: "Flugbuch: Zustand (offener Flug/Ansicht, Scroll-Position) wird laufend gesichert. Beendet iOS die App unerwartet (z.B. wegen Speicherdruck) und man öffnet sie danach neu, springt Home jetzt automatisch zurück zur zuletzt offenen Flug-Detailansicht statt stur auf der Startseite zu landen — bewusstes Antippen von 🏠 bleibt davon unberührt und führt weiterhin ganz normal nach Home." },
  { v: "5.1.4", note: "Ausrüstung ▸ Gewichte ▸ Schirm: \"Gewichtslimite\" ist jetzt ein Range (min/max) statt eines einzelnen Werts. Neu in der Gesamtgewicht-Kachel unter Reserve: klein und grau der prozentuale Anteil innerhalb dieser Range (0% = Min, 100% = Max, kann auch ausserhalb liegen)." },
  { v: "5.1.3", note: "Massenbearbeitung (markierte Flüge, ✎ Bearbeiten) um alle bisher fehlenden Datenfelder erweitert: Startzeit, Landezeit, Start müM, Landung müM, Max. Höhe, Distanz, Ø Speed, Max.Steigen, Max.Sinken, H.Gew. sowie alle frei definierten eigenen Felder. Dauer, H.Diff. und Ø Speed werden dabei wie bei der Einzel-Bearbeitung automatisch neu berechnet, wenn die zugrundeliegenden Werte (Zeiten/Höhen/Distanz) geändert werden." },
  { v: "5.1.2", note: "Import-Panel: IGC-Icon 📂 → 🪂. Flug-Detail: separater \"🥾 Import\"-Button zum direkten Zuordnen einer Hike-GPX-Route entfernt (Doppelspurigkeit zum Import-Panel in der Liste) — dort steht nur noch das GPX-Badge, wenn eine Route bereits zugeordnet ist." },
  { v: "5.1.1", note: "Flugliste: Farben der Badges/Angaben getauscht — Startplatz jetzt rot (zuvor GPX-Farbe), GPX-Badge und Hike-Dauer jetzt grün (zuvor IGC-Farbe), IGC-Badge jetzt königsblau." },
  { v: "5.1", note: "Einstellungen ▸ Schirme: Modelle \"Orange/Türkis\" und \"Navy/Gelbgrün\" entfernt. Dafür zwei neue Symbol-Optionen ganz vorne: \"Eigenes Symbol\" (frei eintippbarer Buchstabe/Emoji) und ein fixes 🪂-Emoji. Beide werden wie die Foto-Varianten als Kartenmarker (Referenzpunkt, Cine-Wiedergabe) verwendet." },
  { v: "5.0", note: "Neue Seite \"🎒 Ausrüstung\" ersetzt die bisherige \"Wartung\"-Kachel auf Home. Zwei Tabs: \"⚖️ Ausrüstung, Gewichte\" (neu) und \"🛠️ Wartung\" (unverändert, nur umgezogen von wartung.html). Gewichte: 8 Kategorien (Schirm/Sitz/Reserve/Packhilfen/Geräte/Kleidung/Zubehör/Körpergewicht, farblich unterschieden), frei benennbare/erweiterbare Setups (z.B. Tandem/Solo/H&F) mit je eigener Positions-Auswahl, Gesamtgewicht, Gewichtslimite und Reserve — immer nur ein Setup gleichzeitig sichtbar. Positionsnamen und -gewichte werden manuell erfasst. Alte wartung.html leitet automatisch auf ausruestung.html weiter." },
  { v: "4.13", note: "Flugliste: neue 💡-Kachel zwischen Suchen und Sortieren — gespeicherte Darstellungen der Flugliste (kompletter Suchen/Sortieren/Gr.1°/Gr.2°-Zustand unter einem Namen sicherbar, per Tippen sofort wieder anwendbar). Liste mit \"Speichern als…\" oben, sowie Verschieben- und Löschen-Modus zum Verwalten." },
  { v: "4.12", note: "Gr. 1°/Gr. 2° in der Flugliste: die Gruppen lassen sich jetzt nach jedem beliebigen Datenfeld sortieren (nicht mehr nur alphabetisch nach dem Gruppierfeld selbst) — neue Auswahlliste (⇅) neben Gr. 1°/Gr. 2° zeigt alle Sortieren-Felder. Zahlenfelder (Dauer, Distanz, Höhe, Bewertung, …) werden dabei über die Gruppe summiert, Textfelder nehmen den alphabetisch ersten Wert. Gleiches Feld nochmals antippen kehrt die Richtung um (erst absteigend, dann aufsteigend)." },
  { v: "4.11", note: "Flugliste komplett neu strukturiert: statt fester Jahres-Gruppierung + einer Zusatz-Gruppierung jetzt zwei gleichwertige, frei wählbare Gruppierungs-Ebenen (Gr. 1° / Gr. 2°, jeweils inkl. \"Keine\"), beide um Jahr und Bewertung erweitert, jede mit eigener Sortierrichtung und eigenem Alle-ein-/ausklappen. Reihenfolge-Kachel aus der oberen Icon-Zeile entfernt und ins Suchen-Panel verschoben (neben Sortieren); \"alle Jahre\"-Kachel entfällt dadurch (Funktion jetzt in Gr. 1°/Gr. 2°)." },
  { v: "4.10.7", note: "Flugliste: Untergruppen (Gruppieren-Funktion) jetzt sortierbar — neuer ↑↓-Button neben \"Gruppieren\" ordnet die Untergruppen alphabetisch/numerisch auf- oder absteigend. Sortieren- und Gruppieren-Felder um Hike-Ort, Hike-Starthöhe, Hike-Höhenmeter und Hike-Dauer erweitert." },
  { v: "4.10.6", note: "Flugliste: die 7 Icon-Kacheln oben (Import, Backup, Auswahl, Weltkarte, Reihenfolge, alle Jahre, Suchen) einheitlich gestaltet — grauer Rand im Ruhezustand, offene Kachel jetzt mit rotem Rand und flächig leicht rot eingefärbtem Hintergrund statt der bisherigen uneinheitlichen Farben." },
  { v: "4.10.5", note: "Backup: Export wird jetzt gzip-komprimiert (deutlich kleinere Datei), Import erkennt sowohl komprimierte als auch alte unkomprimierte Backups automatisch. Neu: roter Punkt am 💾-Button, sobald es seit dem letzten Backup ungesicherte Änderungen an Flügen/Feldern gibt — verschwindet nach erfolgreichem Backup oder Import." },
  { v: "4.10.4", note: "Home/Statistik-Kachel: neue Info-Kachel \"X Hike-Flüge\" (nur sichtbar wenn >0). Kleine Info-Kacheln überall leicht verkleinert, damit auch 5 davon eher auf einer Zeile Platz haben." },
  { v: "4.10.3", note: "Höhenprofil: Hike-Bodenprofil kommt jetzt direkt aus den eigenen GPX-Höhenwerten statt der externen Terrain-API — braucht keine Anfrage mehr und der grüne Hike-Track liegt garantiert exakt am Boden. Flug-Teil behält 80 Abtastpunkte, plus ein automatischer Wiederholungsversuch bei Fehlschlag, da der kostenlose Höhendaten-Dienst keine Verfügbarkeits-Garantie bietet." },
  { v: "4.10.2", note: "Automatisches Reverse-Geocoding für Hike-Ort entfernt (MapTiler-Zuordnung erwies sich als unzuverlässig). \"Ort\" ist jetzt manuell editierbar wie Startpunkt — beim Import mit dem GPX-eigenen Routennamen vorbefüllt, falls die Wander-App einen gespeichert hat, sonst leer." },
  { v: "4.10.1", note: "Flugliste: Suchfilter, Sortierfeld/-richtung, Jahres-Gruppierung ein/aus und Untergruppierung bleiben jetzt beim erneuten Öffnen erhalten (gleiches Prinzip wie schon bei der Statistik)." },
  { v: "4.10", note: "Hike-Daten-Kachel: neues \"Ort\"-Feld (Reverse-Geocoding via MapTiler, Dorf/Ort-Bezeichnung aus Startpunkt-Koordinaten). Statistik: neue helle gelbe \"🥾 Hike\"-Hauptkachel nach Passagiere — gruppiert nach Ort, mit Höhenmeter, Hike-Dauer, erster/letzter Flug." },
  { v: "4.9.4", note: "\"Empf. Zeit\"-Berechnung aus v4.9.3 wieder entfernt — die Näherungsformel traf die eigenen tatsächlichen Werte nicht ausreichend. Hike-Daten-Kachel wieder wie in v4.9.2 (Dauer nur manuell)." },
  { v: "4.9.3", note: "Hike-Daten-Kachel: neues \"Empf. Zeit\"-Feld, berechnet nach der Swisstopo-Faustregel-Näherung (15 Min./km Ebene, 15 Min./100 Hm Aufstieg, 15 Min./200 Hm Abstieg) aus dem importierten Track. Füllt das Dauer-Feld automatisch, solange dieses noch leer ist." },
  { v: "4.9.2", note: "Flugdetail: bei Hike-Flügen mit importierter GPX-Route erscheint die Hike-Dauer rot und kleiner direkt neben der Flugzeit (zwischen Flugzeit und Bewertung) — bleibt garantiert auf einer Zeile, notfalls mit Auslassungspunkten." },
  { v: "4.9.1", note: "Hike-GPX-Import füllt Startpunkt (Koordinaten des ersten Track-Punkts) und damit auch Starthöhe automatisch aus, wenn noch nicht manuell gesetzt — bei allen drei Import-Wegen (Datums-Abgleich, Flugnummer, Direkt-Import)." },
  { v: "4.9", note: "Neue \"🥾 Hike-Daten\"-Kachel im Flugdetail, nur sichtbar wenn eine Hike-GPX-Route importiert wurde — direkt über den Flugdaten. Felder: Startpunkt, Starthöhe, Höhenmeter (live berechnet aus Startplatzhöhe minus Starthöhe), Dauer, und \"Zusatz\" mit frei umbenennbarem Titel." },
  { v: "4.8.3", note: "Flugdetail-Kopfzeile umgebaut: IGC-Badge jetzt blau (Track-Farbe), neues GPX-Badge grün (Hike-Farbe, wenn vorhanden), neuer 🥾 Import-Button (grün, ordnet GPX direkt diesem Flug zu, ohne Datums-Abgleich), XContest-Button jetzt gelb. Reihenfolge: Bewertung, IGC, GPX, Import, XContest." },
  { v: "4.8.2", note: "Wisch-Geste zum nächsten/vorherigen Flug wirkt nicht mehr innerhalb der Karte oder des Höhenprofils (vorher nur bei aktivem Zoom deaktiviert, jetzt generell). Erweiterte Suche: mehrzeilige Suchen bleiben beim Ein-/Ausblenden der Suchzeile erhalten und erscheinen wieder als bearbeitbare Zeilen statt nur als Kurz-Code." },
  { v: "4.8.1", note: "Hike/Flug-Profil-Fixes: Wanderschuh-Marker auf Karte erscheint jetzt auch beim manuellen Verschieben im Hike-Bereich; Karte und Profil zeigen immer denselben einen Referenzpunkt statt möglicherweise zwei Marker gleichzeitig; grüner Hike-Track liegt jetzt am braunen Bodenprofil an (kein künstlicher Abstand mehr); Cine-Übergang Hike→Flug bleibt beim Pausieren am echten Hike-Ende stehen statt sofort zum Flug-Start zu springen." },
  { v: "4.8", note: "Hike-GPX wird jetzt auch auf der Karte angezeigt (grün, gestrichelt). Cine-Wiedergabe kombiniert Hike + Flug bei vorhandenem Hike-Track: Hike-Phase (🥾, fixes Icon, keine Drehung) spielt zuerst, pausiert automatisch am Übergang, dann Flug-Phase (🪂) wie bisher. Export-/Löschen-Kacheln im Flugdetail verkleinert (mehr Platz auf iOS)." },
  { v: "4.7", note: "Neu: Import von Hike-GPX-Routen (🥾-Kachel, 3. Import-Option neben CSV/IGC), per Datum dem passenden Flug zugeordnet, bei mehreren Kandidaten Nachfrage. Flugdetail: Export als \"⬇ GPX Hike\" analog zu IGC/GPX. Löschen-Kacheln konsolidiert zu einer einzigen (🗑 ▾) mit Auswahl: IGC-Track, GPX Hike, oder ganzer Flug." },
  { v: "4.6", note: "Flugbuch/Liste: optionale Untergruppierung innerhalb jedes Jahres — \"📁 Gruppieren\" (unter Suchen/Sortieren) wählt aus Schirm, Typ, Startplatz, Landeplatz oder Reise, standardmässig \"Keine\" (unverändertes Verhalten). Jahr bleibt weiterhin die fixe Hauptgruppierung." },
  { v: "4.5.4", note: "Echter Suchfehler behoben: mehrwortige Werte wie \"Advance Pi 23\" wurden nie korrekt gefunden, weil sie beim Aufbau der Suchanfrage nicht in Anführungszeichen gesetzt und der Such-Tokenizer solche Anführungszeichen direkt nach einem Feldnamen ohnehin falsch gelesen hätte — beides jetzt behoben. Erweiterte Suche zeigt bei \"Schirm\" zusätzlich eine Liste der vorhandenen Schirme zur Auswahl." },
  { v: "4.5.3", note: "Höhenprofil: die rote Höhenangabe (Y-Achse) und Flugzeit/Distanz-Angabe (unter X-Achse) am Referenzpunkt sind jetzt auch in der unvergrösserten Übersicht sichtbar, nicht mehr nur bei aktivem Zoom — gleiche Formatierung wie bisher." },
  { v: "4.5.2", note: "Flugbuch/Liste: \"Alle\"-Button (Mehrfachauswahl) markiert bei aktiver Suche jetzt nur noch die aktuell angezeigten Suchergebnisse, nicht mehr das ganze Flugbuch." },
  { v: "4.5.1", note: "Flugbuch/Liste: Das Kat.1/Kat.2-Sortiersystem aus v4.5 war zu kompliziert und wurde vollständig zurückgenommen — wieder wie v4.4.8: feste Jahres-Gruppierung, ein Sortierfeld, einfacher ↑/↓-Umschalter ohne Dropdown." },
  { v: "4.5", note: "Flugbuch/Liste: grundlegend neues Gruppierungs-/Sortiersystem — \"Kat.1\" (Gruppierung, bisher fest Jahr) und \"Kat.2\" (Sortierfeld, bisher Nummer) sind jetzt beide unabhängig aus allen Feldern frei wählbar (inkl. \"Leer\"). Reihenfolge-Dropdown zeigt \"1°\"/\"2°\" mit den tatsächlich gewählten Feldnamen, nur verfügbar wenn beide gesetzt sind." },
  { v: "4.4.9", note: "Flugbuch/Liste: Reihenfolge-Taste (↑/↓) öffnet jetzt ein Dropdown mit \"1° Jahr\", \"2° Sortierfeld\" und \"Beide\" — Jahresgruppen-Reihenfolge war bisher fest auf absteigend fixiert, jetzt separat umkehrbar. Als erweiterbare Liste angelegt für künftige weitere Kategorien." },
  { v: "4.4.8", note: "Flugbuch/Liste: Reise-Feld im Bearbeiten-Menü (Mehrfachauswahl) jetzt ein Aufklappmenü mit bereits definierten Reisen statt Freitext. Eigenständige Reise-Kachel entfernt (nicht mehr nötig), dafür neuer \"Alle\"-Button zur Auswahl aller Flüge. Import: Zellen-Kachel entfernt. Backup: Text \"In iCloud sichern\" → \"Backup sichern\", Wolken-Icon bleibt." },
  { v: "4.4.7", note: "Flugdetail-Bedienleiste: Play-Zurücksetzen und Zoom-Zurücksetzen sind jetzt farblich statt per Text unterschieden — Play-Reset grün wie der Play-Button, Zoom-Kachel und Zoom-Reset beide rot, beide nur noch mit \"↺\" beschriftet." },
  { v: "4.4.6", note: "Flugdetail-Bedienleiste: 6 fest gleich breite Spalten (CSS Grid, gilt jetzt auf allen Bildschirmgrössen) statt variabler Flexbox-Breiten. Play-Zurücksetzen und Zoom-Zurücksetzen haben je eine eigene, immer reservierte Spalte, die leer bleibt statt zu verschwinden, wenn nicht anwendbar." },
  { v: "4.4.5", note: "Flugdetail: Höhenprofil rückt direkt unter die Karte, alle Bedienelemente (Play/Speed/Zurücksetzen/GPS Visualizer/Höhe·Steigen-Sinken/Zoom/Zoom zurücksetzen) sitzen jetzt kompakt mit Icons in einer gemeinsamen Zeile darunter." },
  { v: "4.4.4", note: "Flugliste: grauer Sekundärwert unter dem blauen Primärwert ist jetzt für jede Sortierung individuell definiert (z.B. bei Sortierung nach Startplatz erscheint darunter die Startzeit statt immer der Distanz)." },
  { v: "4.4.3", note: "Schirm-Auswahl (Settings): alle 9 Bilder neu freigestellt (Flood-Fill vom Rand statt globalem Weiss-Schwellwert, damit weisse Chevron-Muster im Design erhalten bleiben statt fälschlich transparent zu werden), Fusssack durchgehend korrekt schwarz, Beschriftungen korrigiert." },
  { v: "4.4.2", note: "Settings > 🪂 Schirme: Auswahl aus 9 Farb-/Muster-Varianten für den Gleitschirm-Marker (Referenzpunkt auf der Karte, Cine-Wiedergabe) — wirkt sofort app-weit, gespeichert für künftige Aufrufe." },
  { v: "4.4.1", note: "Cine-Wiedergabe im Vollbild: aktuelle Höhe (nur Zahl, rot, ohne Rahmen/Badge — analog zur Y-Achse im Profil) jetzt direkt neben dem Gleitschirm-Marker." },
  { v: "4.4", note: "Flugdetail-Karte (Vollbild): neue Cine-Wiedergabe — ▶-Button spielt den Flug mit 1×/2×/5×/10×/20×/50×/100× Geschwindigkeit ab, der Gleitschirm-Marker folgt dabei der Strecke und dreht sich live in Flugrichtung. ↺-Button springt zurück zum Start." },
  { v: "4.3.1", note: "Flugdetail-Karte: Referenzpunkt zeigt jetzt einen stilisierten Gleitschirm (eigenes Foto, freigestellt) statt eines roten Punkts — dreht sich beim Bewegen im Höhenprofil live in die tatsächliche Flugrichtung." },
  { v: "4.3", note: "Flugdetail-Karte läuft jetzt ebenfalls auf dem MapTiler SDK statt der eigenen Canvas-Lösung: native Pinch/Zoom im Vollbild, zuverlässigeres Laden, Geländestil mit deutscher Beschriftung. Höhenprofil-Synchronisierung (Referenzpunkt, Kartenausschnitt folgt dem Zoom-Fenster) vollständig erhalten." },
  { v: "4.2.9", note: "Weltkarte läuft jetzt auf dem MapTiler SDK (wie meintauchbuch) statt Leaflet/OpenTopoMap: Geländestil (Höhenlinien/Relief) mit deutscher Beschriftung, zuverlässigeres Kachel-Laden über MapTilers Infrastruktur." },
  { v: "4.2.8", note: "Weltkarte läuft jetzt auf Leaflet (echtes Pinch-/Doppeltipp-Zoom, träges Pan) statt eigenem Canvas-Renderer. Die Flugdetail-Karte (Höhenprofil-Synchronisierung) ist davon komplett unberührt, bleibt wie bisher." },
  { v: "4.2.7", note: "Weltkarte: Suche hat jetzt dieselbe erweiterbare Zeilen-Baukasten-Ansicht wie die Flugliste (mehrere Bedingungen, UND/ODER) statt nur eines Textfelds. Die drei Umschalter (Start-/Landeplätze, eigener Filter) bleiben jetzt immer auf einer Zeile." },
  { v: "4.2.6", note: "Weltkarte: Suche nutzt jetzt dieselbe erweiterte Syntax wie die Flugliste (feld:wert, Vergleiche, UND/ODER, +/-Wort). Neuer dritter, gelber Filter-Umschalter neben Start-/Landeplätze — frei mit einer eigenen Bedingung (gleiche Syntax) konfigurierbar, z.B. \"passagier:*\", gespeichert für künftige Aufrufe." },
  { v: "4.2.5", note: "Höhenprofil-Zoom: Verschieben per Maus (Klicken+Ziehen) funktioniert jetzt auch am Mac, nicht mehr nur per Touch. Flugbuch-Desktop-Layout deutlich breiter (Liste bis 1400px, Detail bis 1100px, Seitenleiste leicht mitwachsend) statt fest begrenzt." },
  { v: "4.2.4", note: "IGC-Import: Max. Steigen/Sinken wird jetzt über ein 30-Sekunden-Zeitfenster berechnet statt Momentanwert bzw. Thermik-Segment-Mittel — empirisch anhand von 83 eigenen Flügen mit bekannten XContest-Werten hergeleitet (deutlich näher an XContest als vorher). Weiterhin manuell überschreibbar. Hilfe entsprechend ergänzt." },
  { v: "4.2.3", note: "Flugbuch/Detail: neues Feld \"Typ\" direkt nach Gerät/Schirm — nur sichtbar wenn befüllt, sonst dezenter \"+ Typ\"-Link zum erstmaligen Eintragen. Auch per flexiblem CSV-Import befüllbar (Spalten Typ/Type/Schirmtyp/Kategorie)." },
  { v: "4.2.2", note: "IGC-Import: wenn eine Datei zu keiner Flug-Nr. passt, wird jetzt zusätzlich nach Datum abgeglichen (gegen Flüge ohne GPS-Track). Bei mehreren Treffern am gleichen Tag fragt die App aktiv nach, welchem Flug zugeordnet werden soll, statt zu raten. Mehrere IGC-Dateien gleichzeitig laden war bereits möglich." },
  { v: "4.2.1", note: "Flugbuch: \"Kopieren\" (Mehrfachauswahl) hat jetzt eine ⚙️-Spaltenkonfiguration — Spalten an-/abwählbar und per ↑/↓ neu anordenbar, gespeichert und automatisch im Backup erfasst, damit die kopierte Tabelle an externe Tabellenkalkulationen angepasst werden kann." },
  { v: "4.2", note: "Tablet/Desktop-Optimierung (ab 768px Breite): Home mit Foto+Kacheln nebeneinander, Flugbuch mit Master-Detail-Ansicht und kompakter einzeiliger Liste, Statistik-Badges nebeneinander, Wartung-Unterkacheln als feste offene Spalten statt Tabs. iPhone-Ansicht überall unverändert." },
  { v: "4.1.12", note: "Wartung/Reserve: Platzhalter-Titel jetzt \"Reserve 1-3\" statt der alten festen Namen (Schirm 1-4 und Sitz 1-5 waren bereits so). Alle Unterkacheln bleiben editierbar, Werte werden automatisch im Backup erfasst." },
  { v: "4.1.11", note: "Statistik: Passagiere-Badge blendet sich aus, wenn kein Flug einen Passagier hat (Saison rutscht nach). Home: Reisen-Kachel blendet sich aus, wenn keine Reisen erfasst sind." },
  { v: "4.1.10", note: "Statistik/Saison: Kachel \"Total Distanz\" ersetzt durch \"Flugtage\" (Anzahl unterschiedlicher Tage mit mindestens einem Flug)." },
  { v: "4.1.9", note: "Höhenprofil-Zoom: Zeitangabe an der gestrichelten Linie zeigt jetzt Flugdauer seit Start statt absoluter Uhrzeit. Beim Aktivieren eines Zoom-Levels springt die Markierung auf Flugstart (0:00)." },
  { v: "4.1.8", note: "CSV-Import: erkennt jetzt Kopfzeilen und ordnet Spalten flexibel zu (deutsche/englische Bezeichnungen, beliebige Reihenfolge) — nicht mehr auf das feste 53-Spalten-Format angewiesen. Fällt auf das bisherige feste Format zurück, wenn keine Kopfzeile erkannt wird." },
  { v: "4.1.7", note: "Flugdetail: neuer XContest-Button (königsblau) neben dem IGC-Badge, öffnet direkt xcontest.org/world/en/my-flights/." },
  { v: "4.1.6", note: "Kartenansicht (Übersicht + Vollbild): Trackspur jetzt einheitliches kräftiges Dunkelblau statt Höhen-Farbverlauf, etwas breiter. Das Höhenprofil-Diagramm behält seinen eigenen Farbverlauf." },
  { v: "4.1.5", note: "Höhenprofil: Bodenprofil-Raster verdichtet von 40 auf 80 Stützpunkte über die Flugstrecke." },
  { v: "4.1.4", note: "Home/Wartung-Kachel zeigt jetzt zusätzlich zu überfälligen Positionen (rot) auch das nächste anstehende Reserve-Packdatum an — grün, oder gelb falls es noch im laufenden Kalendermonat fällig ist." },
  { v: "4.1.3", note: "Höhenprofil-Zoom: zeigt jetzt zusätzlich Uhrzeit/Distanz (z.B. \"14:33/23.4km\") in Rot unter der X-Achse an der gestrichelten Mittellinie." },
  { v: "4.1.2", note: "Höhenprofil-Zoom: zeigt jetzt zusätzlich die Höhe am Schnittpunkt der gestrichelten Mittellinie mit der Flugspur, neben Minimum/Maximum auf der Y-Achse." },
  { v: "4.1.1", note: "Home/Wartung-Kachel vereinfacht: zeigt nur noch überfällige Positionen (Format \"Reserve Solo extern T.M.JJ\"), sonst \"Alles aktuell\"." },
  { v: "4.1", note: "Wartung: neues Kapitel 🎒 Gurtzeug (5 Positionen, orange), identisch zu Schirm aufgebaut. Titel bei Schirm/Gurtzeug direkt editierbar (nochmal auf den bereits aktiven Titel tippen). Hilfe (ausführlich + Kurzfassung) entsprechend aktualisiert." },
  { v: "4.0.2", note: "Wartung/Reserve: neues Kategorie-Feld vor dem Namen, editierbar, analog zu Schirm." },
  { v: "4.0.1", note: "Höhenprofil: Bodenprofil (Fläche und Linie) konnte bei Zoom über den linken/rechten Achsen-Rand hinausragen, während die Flugspur korrekt am Rand endete — jetzt symmetrisch auf den sichtbaren Bereich begrenzt." },
  { v: "4.0", note: "Neu: Offline-Fähigkeit über Service Worker (network-first mit Cache-Fallback, wie meintauchbuch) — ab dem zweiten erfolgreichen Online-Start funktioniert die App auch ohne Internetverbindung. Nach einem Redeploy wird stets sofort die neueste Version geladen, keine veraltete gecachte Version mehr sichtbar." },
  { v: "3.2.5", note: "Wartung: Schirm/Reserve jetzt echter Umschalter (immer genau eine Sektion offen, statt beide schliessbar). Check-Daten werden auf ein einheitliches Format (TT.MM.JJJJ) normalisiert, auch bereits vorhandene mit uneinheitlichem Format. Statistik: Saison-Auswahl hat jetzt eine \"Alle\"-Option ganz links, danach aktuelles Jahr, -1, -2, -3, ältere unter \"Mehr\"." },
  { v: "3.2.4", note: "Kurzfassung der Anleitung ist jetzt ein Umschalter innerhalb von hilfe.html statt eines separaten PDFs — keine zusätzliche Datei im Repo mehr nötig. Einstellungen → Kurzfassung öffnet direkt diese Ansicht." },
  { v: "3.2.3", note: "Home: Titel jetzt editierbar (antippen öffnet Editor) — beliebige Textteile mit je eigener Farbe, Schriftart (6 Stile) und Schriftgrösse, analog Tauchbuch. Zurücksetzen stellt \"meinflugbuch\" in Standard-Optik wieder her." },
  { v: "3.2.2", note: "Home: Kacheln 20% höher (Foto passt sich automatisch an). Hilfe-Badge auf Flugbuch/Statistik/Reisen/Wartung jetzt inline auf gleicher Zeile wie der Titel statt überlappend darüber schwebend; \"+ Flug\" dafür etwas schmaler." },
  { v: "3.2.1", note: "Ausführliche Anleitung ist jetzt eine eigene In-App-Seite (hilfe.html), analog Tauchbuch — mit Inhaltsverzeichnis und Sprungmarken, kein PDF-Download mehr nötig. Alle ❓-Buttons (Flugbuch/Statistik/Reisen/Wartung/Einstellungen) verlinken jetzt dorthin. Kurzfassung bleibt als PDF." },
  { v: "3.2", note: "Home: Foto füllt jetzt den restlichen Platz (wie Tauchbuch), Kacheln haben feste Höhe. Neu: ❓ Hilfe-Sektion in Einstellungen mit beiden PDF-Anleitungen (ausführlich + Kurzfassung). Roter \"?\"-Hilfe-Badge oben rechts auf Flugbuch/Statistik/Reisen/Wartung, öffnet direkt die ausführliche Anleitung." },
  { v: "3.1.1", note: "Weltkarte-Suche: logische Verknüpfung — mehrere Wörter mit Leerzeichen sind automatisch UND-verknüpft, \"oder\" trennt Alternativen (z.B. \"2026 Brasilien oder Wallis\")." },
  { v: "3.1", note: "Höhenprofil-Zoom: Karte zoomt jetzt synchron mit auf denselben Streckenabschnitt, statt nur einen Punkt zu markieren. Referenzpunkt kräftiges Rot mit weissem Rand. Im Profil selbst zeigt eine dünne gestrichelte Linie die Mitte des Ausschnitts (entspricht dem Kartenpunkt)." },
  { v: "3.0.5", note: "Karte zeigt jetzt einen gelben Referenzpunkt, wenn das Höhenprofil gezoomt ist — folgt dynamisch der Mitte des sichtbaren Ausschnitts, sowohl in der kleinen Vorschau als auch im Vollbild." },
  { v: "3.0.4", note: "Höhenprofil: Verschieben-Regler entfernt — bei aktivem Zoom (>1×) wird stattdessen direkt im Profil per Wischen verschoben, Wischen zwischen Flügen bleibt währenddessen weiterhin komplett blockiert." },
  { v: "3.0.3", note: "Höhenprofil: Wischen zwischen Flügen ist jetzt komplett blockiert, solange das Profil gezoomt ist (>1×) — verhindert Konflikte beim Verschieben im Profil. Zoom-Regler durch einen Button mit Listenauswahl (1-8×) ersetzt." },
  { v: "3.0.2", note: "Höhenprofil: neuer Verschieben-Regler (bei Zoom >1×) — verschiebt das sichtbare Fenster entlang der ganzen Strecke, statt fest auf die Flugmitte zentriert zu bleiben." },
  { v: "3.0.1", note: "Höhenprofil-Zoom: Bodenprofil zeigte beim Zoomen ein Zickzack-Muster (alle Bodenpunkte der ganzen Strecke wurden mitgezeichnet statt nur die sichtbaren) — jetzt korrekt gefiltert. Zoom-/Wisch-Geste zuverlässiger, blockiert das Wischen zwischen Flügen jetzt konsequent während der Geste." },
  { v: "3.0", note: "Neu: Weltkarte (🗺️-Button ersetzt den bisherigen Saison-Button im Flugbuch) — zeigt Start-/Landeplätze aller Flüge (grün/rot), oder nur der in der Listen-Auswahl markierten. Umschalter Start-/Landeplätze, Suche nach Platzname. Saison-Übersicht ist dafür 1:1 in die Statistik-Seite umgezogen (neuer 5. Badge)." },
  { v: "2.9.1", note: "Home: Einstellungen-Zahnrad + Versionsnummer jetzt unten rechts auf dem Foto, auf gleicher Höhe wie der Titel (statt oben). \"flug\" im Titel kräftigeres Orange (#ff9500)." },
  { v: "2.9", note: "Home: Titel \"meinflugbuch\" liegt jetzt direkt auf dem Foto (mit Verlaufs-Schatten für Lesbarkeit), statt in einer eigenen Box darüber." },
  { v: "2.8", note: "Home-Hintergrund auf dasselbe Dunkelblau wie Flugbuch (#040e20) umgestellt, statt dem bisherigen Grau-Blau." },
  { v: "2.7", note: "Neu: Höhenprofil in der Flugdetailansicht (nur bei IGC-Flügen) — zeigt zusätzlich zur Karte den Flugverlauf höhenfarbig über der Strecke, plus braunes Bodenprofil aus echten Höhendaten (Open-Meteo, weltweit). Achsen: m.ü.M. (Höhe) und km (Distanz)." },
  { v: "2.6.1", note: "Import: CSV-Datei- und Zellen-Einfügen-Import nutzen jetzt dieselbe Verarbeitungslogik statt zwei getrennter, leicht auseinandergedrifteter Implementierungen — dabei einen echten Bug gefunden und behoben (Strecken-Feld las in der CSV-Variante die falsche Spalte)." },
  { v: "2.6", note: "IGC-Kennzeichnung in der Detailansicht auf Höhe der Bewertungssterne verschoben (über der Notiz). Suche: alle Felder haben jetzt Operatoren (>, <, >=, <=, ≠, zwischen) — inkl. Start-/Landekoordinaten, Datum (chronologisch statt alphabetisch), Zeit und Text-Felder (alphabetisch)." },
  { v: "2.5", note: "Flugdetail: Abschnitt \"Ausrüstung & Ort\" heisst jetzt \"Flugdaten\", neu mit Entfernung Start-Landung (Luftlinie), Rang+%-Dauer und Rang+%-Distanz (100% = längster/weitester Flug). Suche/Sortierung deckt jetzt alle Flugdaten-Felder ab, inkl. der neuen. Passagier-Suche: \"beliebig\"-Option für Biplace-Flüge unabhängig vom Namen. Die 9 Daten-Kacheln scrollen jetzt zur Flugdaten-Liste. Reisen: Distanz pro Flug ergänzt, Schirm-Name (hellgrün) neben \"Flüge\"-Titel." },
  { v: "2.4", note: "Flugliste: bei aktiver Suche zeigt eine kleine Zeile zwischen Suchfeld und Ergebnissen jetzt die Anzahl Treffer an." },
  { v: "2.3.2", note: "Neu: Flugdetail hat jetzt einen zusätzlichen \"🗺️ In GPS Visualizer öffnen\"-Button (kleine Vorschau + Vollbild) — öffnet den Track in einem neuen Tab bei gpsvisualizer.com, höhenfarbig, metrisch. Läuft direkt aus den lokal gespeicherten Trackdaten, ohne Datei-Hosting." },
  { v: "2.3.1", note: "IGC-Import: Startzeit/Landezeit werden jetzt korrekt von UTC auf Lokalzeit umgerechnet — Geräte-Zeitzone aus dem IGC-Header, falls vorhanden; sonst per echter Zeitzonen-Bibliothek (Koordinaten → Zeitzone → korrekte Sommerzeit-Regel des jeweiligen Landes) statt einer groben Schätzung." },
  { v: "2.3", note: "Kartenkacheln: neuer 🔄-Button in der Vollbildkarte lädt gezielt nur die fehlenden Kacheln nach (statt die ganze Karte neu zu öffnen); ausserdem Gleichzeitigkeit begrenzt und ein zweiter Nachlade-Durchgang, um Serverüberlastung zu vermeiden. IGC-Import liest jetzt auch Schirm-Typ und Passagier (Crew2) aus dem Datei-Header aus, bleibt editierbar." },
  { v: "2.2.3", note: "Startplatz/Landeplatz: bei mehreren unterschiedlichen gespeicherten Koordinaten für denselben Namen wird jetzt nachgefragt, welche gelten soll, statt automatisch die neueste zu übernehmen. Neu: Höhengewinn wird aus dem IGC-Track berechnet (Summe aller Steigraten-Abschnitte), editierbar, erscheint auch als Kachel in der Detailansicht." },
  { v: "2.2.2", note: "IGC-Import: Höhenfeld-Bug behoben — die Höhen-Farbcodierung (und Max-Höhe/Thermik) las bisher versehentlich die Druckhöhe statt der GPS-Höhe, zusätzlich wurden vereinzelte Sensor-Aussetzer (0m) nicht mehr herausgefiltert. Betrifft nur neu importierte IGC-Dateien — bereits vorhandene Flüge müssten für die Korrektur neu importiert werden. Track-Farbskala zusätzlich kräftiger (100% statt 85% Sättigung)." },
  { v: "2.2.1", note: "Flugdetail: Notizen jetzt ohne Feld-Label, volle Breite, linksbündig. Kopfbereich: Import/Backup/Auswahl/Saison/Richtung/Jahr jetzt 6 quadratische Icon-Buttons in einer Zeile, Suchen+Sortieren je halbe Zeilenbreite darunter. Settings-Notizen: Speicherfehler werden jetzt geloggt statt verschluckt." },
  { v: "2.2", note: "Statistik/Reisen: Flug antippen öffnet jetzt die Flugbuch-Detailansicht, Zurück-Pfeil führt genau zur vorherigen Statistik-Kategorie bzw. zu Reisen zurück. Flugbuch-Kopfbereich neu geordnet: Zeile 1 nur Home/Titel/+Flug, Zeile 2 (Import/Backup/Auswahl/Saison) und Zeile 3 (Suchen/Sortierung/Richtung/Jahr) je 4 gleich grosse Buttons. Detailansicht: die 9 Daten-Kacheln kompakter, Bemerkung jetzt zwischen Bewertung und Karte. Koordinaten-Felder: Löschen funktioniert jetzt zuverlässig, Speichern stabiler (kein Doppel-Trigger mehr)." },
  { v: "2.1.1", note: "Erweiterte Suche: kein separater Aufklapp-Button mehr — das Suchfeld erweitert sich automatisch, sobald etwas eingetippt wird, und bleibt dabei weiterhin frei für Freitext." },
  { v: "2.1", note: "Neu: Mehrere Flüge nach Auswahl gemeinsam bearbeiten (gleiche Felder wie Einzelflug, leere Felder bleiben unverändert). Datum jetzt editierbar — nach Änderung werden alle Flüge automatisch chronologisch neu und lückenlos durchnummeriert. Erweiterte Suche in der Flugliste: beliebig viele kombinierbare Suchfelder (UND/ODER), aufklappbar, standardmässig einzeilig." },
  { v: "2.0", note: "App-Titel umbenannt: meinflugApp → meinflugbuch (alles klein, mein/buch weiss, flug weiterhin orange). Kachel/Seite \"Service\" umbenannt in \"Wartung\" (service.html → wartung.html)." },
  { v: "1.22", note: "Flugdetail: Lat/Lon jetzt als ein kombiniertes Eingabefeld, erkennt sowohl \"47.219903, 8.453543\" als auch \"41.86336° 21.52994°\". Auswahl kopieren: Start-/Landung-Spalte enthält jetzt Ortsname, m.ü.M. und Lat/Lon (5 Nachkommastellen) kombiniert, Numbers-freundlich formatiert." },
  { v: "1.21", note: "Flugdetail/Schirm: importierter Schirmname wird jetzt immer korrekt angezeigt, auch wenn er nicht in der Service-Liste registriert ist. Feld zeigt standardmässig nur den Namen als Text; Auswahlliste erscheint erst beim Antippen zum Ändern." },
  { v: "1.20", note: "Kartenvollbild: Wisch-Geste löst nicht mehr versehentlich Flugwechsel aus. Flugliste/Statistik/Reisen: alle Bewertungen (nicht nur 4-5⭐️) werden jetzt überall angezeigt, auch bei Landeplätze. Backup: Notizen werden jetzt mitgesichert und wiederhergestellt." },
  { v: "1.19", note: "Statistik: fehlenden useRef-Import behoben, der beim Öffnen der Tabellen einen Skriptfehler auslöste." },
  { v: "1.18", note: "Flugbuch: eigentliche Ursache der Track/Karten-Dezentrierung behoben — Track wurde durch doppelte Zentrierung auf einer Achse verkleinert statt den Letterbox-Bereich zu füllen." },
  { v: "1.17", note: "Flugbuch: Vollbild-Kartenansicht mit Pinch-Zoom/Verschieben per Fingergeste, Track dort in kräftigem Rot und dicker gezeichnet." },
  { v: "1.16", note: "Flugbuch: Track/Karte-Zentrierung repariert. Settings: Notizen-Feld ergänzt. CSV-Export aus Detailansicht entfernt. Statistik/Schirm: Chip-Zeilen scrollen synchron, Namen bleiben fixiert." },
  { v: "1.15", note: "Flugbuch: Löschen/Leeren bei Start-/Landeplatz-Autovervollständigung repariert (Backspace/Delete löste vorher sofort erneute Vorschläge aus)." },
  { v: "1.14", note: "Flugbuch: Autovervollständigung bei Start-/Landeplatz übernimmt automatisch Koordinaten und Höhe des zuletzt genutzten gleichnamigen Ortes." },
  { v: "1.13", note: "Flugbuch: Feld 'Pilot' entfernt." },
  { v: "1.12", note: "Flugbuch: Startzeit/Landezeit editierbar; Dauer/H.Diff./Ø-Speed automatisch berechnet (nur ohne IGC-Track); Startplatz/Landeplatz mit Inline-Autovervollständigung wie in Tabellenkalkulationen." },
  { v: "1.11", note: "Flugbuch: Ursache behoben, warum CSV-Badge verschwand — IGC-Import überschrieb pdfOnly fälschlich; CSV-Re-Import stellt es korrekt wieder her." },
  { v: "1.10", note: "Flugbuch: PDF-Badge zu CSV umbenannt (nur bei Import, nicht manuell), Import-Badge 'CSV/PDF'→'CSV', Bewertungszahl gelb und kleinerer Stern." },
  { v: "1.9", note: "Flugbuch/Liste: Bewertung ab 4 Sternen direkt vor der Flugzeit angezeigt (orange, z.B. '5⭐️ 1:54')." },
  { v: "1.8", note: "Flugbuch: Pfeile in Detailansicht durch Wisch-Geste ersetzt (links = vorheriger, rechts = nächster Flug)." },
  { v: "1.7", note: "Home/Service: Schirmname statt Kategorie bei Nächster Check. Statistik: Antippen eines Werts öffnet sortierbare Flugliste als Vollbild." },
  { v: "1.6", note: "Flugbuch: ganze Jahres-Gruppen auf einmal auswählbar; Mehrfach-Löschen fragt jetzt nach ganzem Flug oder nur IGC-Track." },
  { v: "1.5", note: "Flugbuch: Bewertungssterne lassen sich durch erneutes Antippen auf 0 zurücksetzen." },
  { v: "1.4", note: "Flugbuch: einzelner Flug als CSV exportierbar, in exakt gleicher Spaltenstruktur wie beim Import (für Numbers/Excel)." },
  { v: "1.3", note: "Flugbuch: Schirm-Feld als Dropdown mit den in Service/Schirm angelegten Namen, analog zu Reise." },
  { v: "1.2", note: "Flugbuch: IGC-Track löschbar (Start/Landung bleiben), zuverlässigeres Springen zum nächsten Feld, doppeltes Kommentarfeld entfernt." },
  { v: "1.1", note: "Home/Service: Kategorie statt Name, Datum in eigener zweiter Zeile. Home/Flugbuch: Chip-Farbe an Statistik angeglichen." },
  { v: "1.0", note: "Erste vollständige Version: Flugbuch, Statistik, Service, Reisen — alle Kernfunktionen umgesetzt und stabil." },
  { v: "0.35", note: "Backup: 'title'-Parameter aus dem Teilen-Aufruf entfernt (vermutliche Ursache der zusätzlichen leeren .txt-Datei)." },
  { v: "0.34", note: "Reisen/Flugbuch: Nummerierung der Flüge innerhalb einer Reise nach Flugnummer statt Datum (robust gegen fehlende Zeitangaben)." },
  { v: "0.33", note: "Flugbuch: kompletter oberer Bereich (inkl. aufgeklappter Menüs) bleibt beim Scrollen fixiert; Jahresgruppierung auch bei Nummer-Sortierung." },
  { v: "0.32", note: "Flugbuch: Sortierung nach Nummer ergänzt und als Standard gesetzt, obere 3 Zeilen beim Scrollen fixiert." },
  { v: "0.31", note: "Home: erneute Prüfung der Zählungen kurz nach dem Laden, damit Reisen-Anzahl auch beim ersten Öffnen korrekt ist." },
  { v: "0.30", note: "Home: Settings-Button mit Log-Files/Versionshistorie. Reisen: Verwaltung auf-/zuklappbar, Anzahl Reisen sichtbar." },
  { v: "0.29", note: "Reisen: Badge+Statistik zu horizontal scrollbaren Spalten zusammengeführt, Verwaltungsbereich separat." },
  { v: "0.28", note: "Flugbuch: Reise-Nr./Reise-Flug-Nr. nach Flugnummer, spaltenartig ausgerichtet, IGC leuchtend grün." },
  { v: "0.27", note: "Reisen: Reihenfolge der Karten per Auf/Ab-Pfeile verschiebbar, Nummerierung passt sich automatisch an." },
  { v: "0.26", note: "Reisen: Dropdown mit bestehenden Reisen + Neuanlage, 'Von...bis...' im Titelfeld der Karte." },
  { v: "0.25", note: "Flugbuch: Massenzuordnung ausgewählter Flüge zu einer Reise über Dropdown im Auswahl-Modus." },
  { v: "0.24", note: "Neue Reisen-Seite: Flüge einer Reise zuordnen (Flugbuch-Dropdown), automatische Auswertung wie Vorlage." },
  { v: "0.23", note: "Statistik/Schirm: Erster Flug und Letzter Flug als Chips ergänzt." },
  { v: "0.22", note: "Flugbuch-Detailansicht: grüner GPX-Download-Button neben IGC-Download." },
  { v: "0.21", note: "Kartenkacheln: automatische Wiederholung bei fehlgeschlagenen OpenTopoMap-Anfragen." },
  { v: "0.20", note: "Backup: Service-Daten (Reserve/Schirm) und künftige Reisen-Daten werden mitgesichert." },
  { v: "0.19", note: "Kartenkacheln: komplette Neufassung der Zeichenlogik gegen Lücken (Offscreen-Kachelraster)." },
  { v: "0.18", note: "Kartenkacheln: Skalierungsfehler behoben, der die Karte in eine Ecke schrumpfen liess." },
  { v: "0.17", note: "Kartenkacheln: lineare Tile-Pixel-Positionierung gegen Rundungsfehler-Lücken." },
  { v: "0.16", note: "Kartenansicht: GPS-Ausreisser werden bei der Kartengrenzen-Berechnung gefiltert." },
  { v: "0.15", note: "Vollbild-Karte: GPX-Button-Position und Deckkraft korrigiert." },
  { v: "0.14", note: "Vollbild-Karte: Doppeltipp durch sichtbaren GPX-Download-Button ersetzt." },
  { v: "0.13", note: "GPX-Export vereinfacht: nur noch Download, kein automatisches Öffnen von gpx.studio." },
  { v: "0.12", note: "GPX-Export: Download statt fragiler URL-Übergabe an gpx.studio (Längenlimit)." },
  { v: "0.11", note: "Flug-Track in der Karte deutlich dicker gezeichnet." },
  { v: "0.10", note: "Flugkarte: Vollbildansicht bei Antippen, leeres Kartenfeld ohne IGC in Flugbuch-Blau." },
  { v: "0.9", note: "Echte Geländekarte (OpenTopoMap) hinter dem GPS-Track im Flugbuch." },
  { v: "0.8", note: "Statistik-Badges neu angeordnet, Home-Service-Kachel zeigt Fälligkeitsdatum." },
  { v: "0.7", note: "Service: Zahlen-Eingabefehler behoben, Statistik-Chips zweizeilig, Koordinaten-Position." },
  { v: "0.6", note: "CSV-Import: Dauer-Format 'Xh Ym' korrekt erkannt (vorher 0h 00m)." },
  { v: "0.5", note: "Diagnose für CSV-Dauer-Werte eingebaut, Statistik-Chips gegen Zeilenumbruch abgesichert." },
  { v: "0.4", note: "CSV-Import: Flugdauer-Format 'H:MM' korrekt in Sekunden umgerechnet." },
  { v: "0.3", note: "Statistik/Schirm: alle Kennzahlen (Zeit/Flug, km/Flug, Höhe, Plätze), Sortierfunktion." },
  { v: "0.2", note: "Neue Statistik-Seite: Schirm, Passagiere, Land-/Startplätze, live aus Flugdaten." },
  { v: "0.1", note: "Erste Versionsnummer eingeführt, Startpunkt der Versionshistorie." },
];

// ── Editable title (ported from Tauchbuch's home.jsx) ──────────────────────
// Each text segment gets its own colour; font family/size apply to the
// whole title. Segments/font are stored together so a full custom title
// (text, colours, font, size) round-trips through Reset cleanly.
const DEFAULT_TITLE_CFG = {
  segments: [
    { text: "flug", color: "#f59e0b" },
    { text: "buch", color: "#ffffff" },
  ],
  fontFamily: "-apple-system,BlinkMacSystemFont,sans-serif",
  fontSize: 26,
};
const TITLE_FONTS = [
  { label: "Standard", value: "-apple-system,BlinkMacSystemFont,sans-serif" },
  { label: "Serifenschrift", value: "Georgia, 'Times New Roman', serif" },
  { label: "Rund (Verdana)", value: "Verdana, Geneva, sans-serif" },
  { label: "Schreibmaschine", value: "'Courier New', monospace" },
  { label: "Handschrift", value: "'Comic Sans MS', 'Comic Sans', cursive" },
  { label: "Elegant", value: "Didot, Georgia, serif" },
];
const TITLE_SWATCHES = ["#ffffff", "#f59e0b", "#38bdf8", "#4ade80", "#f87171", "#a78bfa"];
let segIdCounter = 0;
const newSegId = () => `seg${Date.now()}_${segIdCounter++}`;

function TitleEditor({ current, onSave, onReset, onClose }) {
  const [segments, setSegments] = useState(
    current.segments.map(s => ({ ...s, _id: newSegId() }))
  );
  const [fontFamily, setFontFamily] = useState(current.fontFamily);
  const [fontSize, setFontSize] = useState(current.fontSize);

  const updateSeg = (id, patch) => setSegments(segs => segs.map(s => s._id===id ? {...s, ...patch} : s));
  const addSeg = () => setSegments(segs => [...segs, { _id: newSegId(), text: "neu", color: "#ffffff" }]);
  const removeSeg = (id) => setSegments(segs => segs.length>1 ? segs.filter(s=>s._id!==id) : segs);

  return (
    <div onClick={onClose} style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",zIndex:300,display:"flex",alignItems:"center",justifyContent:"center",padding:24}}>
      <div onClick={e=>e.stopPropagation()}
        style={{background:"#0a1628",borderRadius:16,padding:"18px 20px",maxWidth:380,width:"100%",border:"1px solid rgba(255,255,255,0.1)",maxHeight:"85vh",overflowY:"auto"}}>
        <div style={{fontSize:15,fontWeight:800,marginBottom:14}}>Titel bearbeiten</div>

        <div style={{marginBottom:12}}>
          <div style={{fontSize:11,color:"rgba(232,244,253,0.5)",marginBottom:6}}>Textteile (je mit eigener Farbe)</div>
          <div style={{display:"flex",flexDirection:"column",gap:8}}>
            {segments.map(seg => (
              <div key={seg._id} style={{display:"flex",alignItems:"center",gap:8}}>
                <input value={seg.text} onChange={e=>updateSeg(seg._id,{text:e.target.value})}
                  style={{flex:1,minWidth:0,boxSizing:"border-box",background:"rgba(255,255,255,0.08)",border:"1px solid rgba(56,189,248,0.4)",borderRadius:8,padding:"6px 9px",color:"#e8f4fd",fontSize:13}} />
                <input type="color" value={seg.color} onChange={e=>updateSeg(seg._id,{color:e.target.value})}
                  style={{width:28,height:26,border:"none",background:"none",cursor:"pointer",padding:0,flexShrink:0}} />
                <button onClick={()=>removeSeg(seg._id)} disabled={segments.length<=1}
                  style={{background:"none",border:"none",color:segments.length<=1?"rgba(232,244,253,0.15)":"#f87171",fontSize:15,cursor:segments.length<=1?"default":"pointer",flexShrink:0,padding:"2px 4px"}}>✕</button>
              </div>
            ))}
          </div>
          <div style={{display:"flex",gap:6,marginTop:8,flexWrap:"wrap"}}>
            {segments.map(seg => (
              <div key={seg._id} style={{display:"flex",gap:4}}>
                {TITLE_SWATCHES.map(c => (
                  <div key={c} onClick={()=>updateSeg(seg._id,{color:c})}
                    title={`"${seg.text}" einfärben`}
                    style={{width:16,height:16,borderRadius:"50%",background:c,cursor:"pointer",border:seg.color===c?"2px solid #7dd3fc":"1px solid rgba(255,255,255,0.25)"}} />
                ))}
              </div>
            ))}
          </div>
          <button onClick={addSeg}
            style={{marginTop:8,background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:8,padding:"5px 10px",color:"rgba(232,244,253,0.7)",fontSize:12,cursor:"pointer"}}>
            + Textteil
          </button>
        </div>

        <div style={{marginBottom:12}}>
          <div style={{fontSize:11,color:"rgba(232,244,253,0.5)",marginBottom:4}}>Schriftart (für den ganzen Titel)</div>
          <select value={fontFamily} onChange={e=>setFontFamily(e.target.value)}
            style={{width:"100%",boxSizing:"border-box",background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:8,padding:"7px 10px",color:"#e8f4fd",fontSize:14}}>
            {TITLE_FONTS.map(f => <option key={f.value} value={f.value} style={{background:"#0a1628"}}>{f.label}</option>)}
          </select>
        </div>

        <div style={{marginBottom:16}}>
          <div style={{fontSize:11,color:"rgba(232,244,253,0.5)",marginBottom:4}}>Schriftgrösse: {fontSize}px</div>
          <input type="range" min="16" max="40" value={fontSize} onChange={e=>setFontSize(+e.target.value)}
            style={{width:"100%"}} />
        </div>

        <div style={{textAlign:"center",marginBottom:16,padding:"14px 0",background:"rgba(255,255,255,0.03)",borderRadius:10,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>
          <span style={{fontFamily,fontSize,fontWeight:900,letterSpacing:-0.5}}>
            {segments.map(seg => <span key={seg._id} style={{color:seg.color}}>{seg.text}</span>)}
          </span>
        </div>

        <div style={{display:"flex",gap:8}}>
          <button onClick={onReset}
            style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"9px",color:"rgba(232,244,253,0.7)",fontSize:13,cursor:"pointer"}}>
            Zurücksetzen
          </button>
          <button onClick={()=>onSave({ segments: segments.map(({_id,...s})=>s), fontFamily, fontSize })}
            style={{flex:1,background:"linear-gradient(135deg,#0ea5e9,#0284c7)",color:"#fff",border:"none",borderRadius:10,padding:9,fontSize:13,fontWeight:800,cursor:"pointer"}}>
            Speichern
          </button>
        </div>
      </div>
    </div>
  );
}

// Editierbarer Name unter einem Schirm-Icon (Einstellungen ▸ Schirme) —
// eigener Draft-State, damit Tippen nicht bei jedem Tastendruck committet
// (würde beim Leeren zwischenzeitlich auf den Default zurückspringen);
// commitet erst bei Blur/Enter, analog TripNameInput in reisen.jsx.
function GliderNameInput({ defaultLabel, value, onRename, color, fontWeight }) {
  const shown = value || defaultLabel;
  const [draft, setDraft] = useState(shown);
  useEffect(() => { setDraft(shown); }, [shown]);
  return (
    <input value={draft} onChange={e=>setDraft(e.target.value)}
      onClick={e=>e.stopPropagation()}
      onBlur={()=>onRename(draft.trim())}
      onKeyDown={e=>{ if (e.key==="Enter") e.currentTarget.blur(); }}
      style={{width:"100%",background:"transparent",border:"none",borderBottom:"1px dashed rgba(255,255,255,0.25)",color,fontSize:10,fontWeight,textAlign:"center",padding:"1px 0",fontFamily:"inherit"}} />
  );
}

// ── Notizen-Dateien (Einstellungen ▸ Dateien) ────────────────────────────
// open/onClose als Props statt eigenem State: SettingsOverlay öffnet das
// Modal direkt beim Antippen des "📎 Dateien"-Badges (wie "❓ Hilfe" ein
// Direktaufruf), statt ein Badge aufzuklappen, das nur einen zweiten,
// identisch beschrifteten Button zum eigentlichen Öffnen zeigt.
// Gleiches Muster wie die Anleitung-Dateien in Ausrüstung ▸ Wartung
// (ausruestung.jsx, AnleitungButton) — dort pro Ausrüstungs-Slot, hier aber
// ohne übergeordnetes Slot-Objekt, darum selbst ladend/speichernd statt
// über attachments/onChange-Props gesteuert. Metadaten (Name, Typ, Ordner,
// Reihenfolge) unter "service:notizenFiles", der Dateiinhalt separat pro
// Datei unter "service:notizen_file_<id>" — sonst würde jede Umbenennung
// den kompletten, womöglich grossen Dateiinhalt neu schreiben. Beide tragen
// das "service:"-Präfix, landen also automatisch im Backup-Export/Import.
function todayStr() {
  const d = new Date();
  return `${String(d.getDate()).padStart(2,"0")}.${String(d.getMonth()+1).padStart(2,"0")}.${d.getFullYear()}`;
}
const NOTIZEN_FILE_ICON = { jpg: "🖼️", pdf: "📄" };
const NOTIZEN_FILE_MIME = { jpg: "image/jpeg", pdf: "application/pdf" };
function notizenFileKey(id) { return `service:notizen_file_${id}`; }
function notizenTypeFor(file) {
  const ext = (file.name.split(".").pop()||"").toLowerCase();
  if (file.type==="application/pdf" || ext==="pdf") return "pdf";
  if (file.type==="image/jpeg" || ext==="jpg" || ext==="jpeg") return "jpg";
  // .heic/.heif (iPhone-Kamera-Standardformat) läuft über denselben
  // jpg-Pfad: compressJpegDataUrl versucht die Umwandlung nach JPEG (klappt
  // v.a. in Safari, das HEIC nativ decodieren kann); scheitert es, greift
  // dessen eigener Fallback (Originaldatei unverändert übernehmen).
  if (file.type==="image/heic" || file.type==="image/heif" || ext==="heic" || ext==="heif") return "jpg";
  return null;
}
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
function canvasToCompressed(canvas, maxDim, quality) {
  maxDim = maxDim || 1600;
  quality = quality || 0.85;
  let w = canvas.width, h = canvas.height;
  if (w > maxDim || h > maxDim) {
    if (w > h) { h = Math.round(h * maxDim / w); w = maxDim; }
    else { w = Math.round(w * maxDim / h); h = maxDim; }
    const small = document.createElement("canvas");
    small.width = w; small.height = h;
    small.getContext("2d").drawImage(canvas, 0, 0, w, h);
    return small.toDataURL("image/jpeg", quality);
  }
  return canvas.toDataURL("image/jpeg", quality);
}
function compressJpegDataUrl(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      canvas.getContext("2d").drawImage(img, 0, 0);
      resolve(canvasToCompressed(canvas, 1600, 0.85));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}
// Kleine Vorschau fürs Listen-Icon (ca. 100px, stärker komprimiert) — wird
// direkt in den Metadaten gespeichert (also im selben service:*-Blob wie
// Name/Ordner), da so klein, dass das unproblematisch ist.
function makeThumbnailDataUrl(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      canvas.getContext("2d").drawImage(img, 0, 0);
      resolve(canvasToCompressed(canvas, 120, 0.6));
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}
// data:-URL → Blob-URL: iOS Safari zeigt PDFs in einem <iframe> mit
// data:-URL als src oft einfach nicht an (stiller Fehlschlag) — mit einer
// echten Blob-URL funktioniert es zuverlässig, ausserdem lässt sie sich als
// "↗ Öffnen"-Link anbieten, der den systemeigenen Betrachter aufruft, falls
// die Inline-Vorschau trotzdem leer bleibt.
function dataUrlToBlobUrl(dataUrl, mime) {
  const comma = dataUrl.indexOf(",");
  const base64 = dataUrl.slice(comma+1);
  const byteStr = atob(base64);
  const bytes = new Uint8Array(byteStr.length);
  for (let i=0;i<byteStr.length;i++) bytes[i] = byteStr.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mime || "application/octet-stream" }));
}

function NotizenFilesButton({ open, onClose }) {
  const [list, setList] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editMode, setEditMode] = useState(false);
  const [preview, setPreview] = useState(null); // {type, name, blobUrl} | null
  // Navigations-Pfad in Unterordner — Array von Ordner-IDs, [] = Wurzel.
  const [folderStack, setFolderStack] = useState([]);
  const [confirmDeleteFolder, setConfirmDeleteFolder] = useState(null); // {id, name, count} | null
  const fileRef = React.useRef(null);

  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("service:notizenFiles");
        if (r) setList(JSON.parse(r.value) || []);
      } catch (e) { console.error("Notizen-Dateien: Laden fehlgeschlagen:", e); }
      setLoaded(true);
    })();
  }, []);
  const save = (next) => {
    setList(next);
    try { window.storage.set("service:notizenFiles", JSON.stringify(next)); } catch (e) { console.error("Notizen-Dateien: Speichern fehlgeschlagen:", e); }
  };

  const currentFolder = folderStack.length ? folderStack[folderStack.length-1] : null;
  const visibleList = list.filter(a => (a.parentId||null) === currentFolder);

  const enterFolder = (id) => { setFolderStack(s => [...s, id]); setEditingId(null); };
  const goToStackIndex = (i) => { setFolderStack(s => i<0 ? [] : s.slice(0, i+1)); setEditingId(null); };

  const addFiles = async (files) => {
    setErr("");
    setBusy(true);
    // Läuft über eine lokale Kopie statt über "list" selbst, das sich
    // während dieser Schleife nicht aktualisiert (erst beim nächsten
    // Render) — sonst würde bei mehreren gleichzeitig gewählten Dateien
    // jeder Zwischenstand wieder vom selben alten Stand ausgehen und nur
    // die zuletzt verarbeitete Datei überleben.
    let acc = list;
    for (const file of Array.from(files)) {
      const type = notizenTypeFor(file);
      if (!type) { setErr(`Nicht unterstützter Dateityp: ${file.name}`); continue; }
      try {
        let dataUrl = await readFileAsDataUrl(file);
        let thumb = null;
        if (type === "jpg") {
          dataUrl = await compressJpegDataUrl(dataUrl);
          thumb = await makeThumbnailDataUrl(dataUrl);
        }
        const id = `not_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
        const saved = await window.storage.set(notizenFileKey(id), JSON.stringify(dataUrl));
        if (!saved) { setErr(`„${file.name}" konnte nicht gespeichert werden (evtl. zu gross).`); continue; }
        const name = file.name.replace(/\.[^.]+$/, "");
        acc = [...acc, { id, name, type, mime: file.type, thumb, parentId: currentFolder, addedAt: todayStr() }];
        save(acc);
      } catch (e) {
        console.error("Notizen-Datei-Upload error:", e);
        setErr(`„${file.name}" konnte nicht gelesen werden.`);
      }
    }
    setBusy(false);
  };

  const addFolder = () => {
    const id = `notf_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
    save([...list, { id, name: "Neuer Ordner", isFolder: true, parentId: currentFolder, addedAt: todayStr() }]);
    setEditingId(id);
  };

  // Alle Nachfahren (Dateien UND Unterordner, beliebig tief) eines Ordners —
  // bestimmt, ob "✕" sofort löscht (leer) oder erst eine Bestätigung zeigt.
  const collectDescendantIds = (id) => {
    const result = [];
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop();
      for (const a of list) {
        if (a.parentId === cur) { result.push(a.id); if (a.isFolder) stack.push(a.id); }
      }
    }
    return result;
  };

  const deleteEntries = async (ids) => {
    const idSet = new Set(ids);
    for (const a of list) {
      if (idSet.has(a.id) && !a.isFolder) {
        try { await window.storage.delete(notizenFileKey(a.id)); } catch (e) { console.error("Notizen-Datei löschen error:", e); }
      }
    }
    save(list.filter(a => !idSet.has(a.id)));
  };

  const requestDelete = (att) => {
    if (!att.isFolder) { deleteEntries([att.id]); return; }
    const desc = collectDescendantIds(att.id);
    if (desc.length === 0) { deleteEntries([att.id]); return; }
    setConfirmDeleteFolder({ id: att.id, name: att.name, count: desc.length });
  };

  const confirmDeleteFolderNow = () => {
    if (!confirmDeleteFolder) return;
    deleteEntries([confirmDeleteFolder.id, ...collectDescendantIds(confirmDeleteFolder.id)]);
    setConfirmDeleteFolder(null);
  };

  const renameEntry = (id, name) => save(list.map(a => a.id===id ? {...a, name} : a));

  // Verschiebt in einen anderen Ordner (inkl. Wurzel) — eigener Picker statt
  // Drag&Drop, zuverlässiger auf Touch-Geräten. Nur Ordner wählbar, die
  // nicht der Eintrag selbst oder einer seiner eigenen Nachfahren sind
  // (sonst würde sich ein Ordner in sich selbst verschieben).
  const [movingEntry, setMovingEntry] = useState(null); // attachment | null
  const moveTo = (att, newParentId) => {
    save(list.map(a => a.id===att.id ? {...a, parentId: newParentId} : a));
    setMovingEntry(null);
  };
  const validMoveTargets = (att) => {
    const blocked = new Set([att.id, ...(att.isFolder ? collectDescendantIds(att.id) : [])]);
    return list.filter(a => a.isFolder && !blocked.has(a.id));
  };

  // Sortiert nur innerhalb derselben Ebene (Geschwister mit gleichem
  // parentId) — sonst würde "hoch/runter" bei geöffnetem Unterordner
  // versehentlich Einträge einer anderen Ebene vertauschen.
  const move = (att, dir) => {
    const siblings = list.filter(a => (a.parentId||null) === (att.parentId||null));
    const idx = siblings.findIndex(a => a.id===att.id);
    const j = idx + dir;
    if (j < 0 || j >= siblings.length) return;
    const iFull = list.findIndex(a => a.id===att.id);
    const jFull = list.findIndex(a => a.id===siblings[j].id);
    const next = [...list];
    [next[iFull], next[jFull]] = [next[jFull], next[iFull]];
    save(next);
  };

  const closePreview = () => {
    if (preview?.blobUrl) { try { URL.revokeObjectURL(preview.blobUrl); } catch {} }
    setPreview(null);
  };

  const openPreview = async (att) => {
    setBusy(true); setErr("");
    try {
      const r = await window.storage.get(notizenFileKey(att.id));
      if (!r) { setErr("Datei nicht gefunden."); setBusy(false); return; }
      const dataUrl = JSON.parse(r.value);
      const blobUrl = dataUrlToBlobUrl(dataUrl, att.mime || NOTIZEN_FILE_MIME[att.type]);
      // Alte Blob-URL erst jetzt freigeben (nicht in closePreview/vorher),
      // damit ein Wisch-Wechsel zum nächsten Element nicht kurz das Bild
      // des vorherigen verliert, während die neue Datei noch lädt.
      setPreview(prev => {
        if (prev?.blobUrl) { try { URL.revokeObjectURL(prev.blobUrl); } catch {} }
        return { id: att.id, type: att.type, name: att.name, blobUrl };
      });
    } catch (e) { console.error("Notizen-Datei-Vorschau error:", e); setErr("Datei konnte nicht geladen werden."); }
    setBusy(false);
  };

  // Wischen zwischen den Dateien derselben Ordner-Ebene (Ordner selbst
  // werden dabei übersprungen) — ersetzt Schliessen+erneutes Antippen.
  const previewableList = visibleList.filter(a => !a.isFolder);
  const goToPreview = (delta) => {
    if (!preview) return;
    const idx = previewableList.findIndex(a => a.id===preview.id);
    const next = previewableList[idx+delta];
    if (next) openPreview(next);
  };
  const previewTouchStart = React.useRef(null);
  const onPreviewTouchStart = (e) => {
    if (e.touches.length !== 1) { previewTouchStart.current = null; return; }
    const t = e.touches[0];
    previewTouchStart.current = { x: t.clientX, y: t.clientY };
  };
  const onPreviewTouchEnd = (e) => {
    if (!previewTouchStart.current) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - previewTouchStart.current.x;
    const dy = t.clientY - previewTouchStart.current.y;
    previewTouchStart.current = null;
    const SWIPE_THRESHOLD = 60;
    if (Math.abs(dx) < SWIPE_THRESHOLD || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    if (dx < 0) goToPreview(1);  // nach links wischen -> nächste Datei
    else goToPreview(-1);        // nach rechts wischen -> vorherige Datei
  };

  if (!loaded) return null;

  return (
    <>
      {open && (
        <div onClick={onClose}
          style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",zIndex:310,display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
          <div onClick={e=>e.stopPropagation()}
            style={{background:"#0a1628",borderRadius:16,padding:"18px 16px",maxWidth:420,width:"100%",border:"1px solid rgba(255,255,255,0.1)",maxHeight:"85vh",display:"flex",flexDirection:"column"}}>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:4}}>
              <div style={{fontSize:15,fontWeight:800}}>📎 Notizen-Dateien</div>
              <button onClick={()=>{ setEditMode(e=>!e); setEditingId(null); }}
                style={{background: editMode ? "rgba(74,222,128,0.15)" : "rgba(255,255,255,0.08)",border:`1px solid ${editMode?"rgba(74,222,128,0.35)":"rgba(255,255,255,0.12)"}`,borderRadius:8,padding:"4px 10px",color: editMode ? "#4ade80" : "rgba(232,244,253,0.7)",fontSize:12,fontWeight:700,cursor:"pointer"}}>
                {editMode ? "✓ Fertig" : "✏️ Bearbeiten"}
              </button>
            </div>
            <div style={{fontSize:12,color:"rgba(232,244,253,0.5)",marginBottom:10}}>jpg, heic, pdf — importieren, umbenennen, per ▲▼ sortieren/⇄ verschieben, in Ordnern organisieren.</div>

            <div style={{display:"flex",flexWrap:"wrap",alignItems:"center",gap:4,marginBottom:10,fontSize:12}}>
              <span onClick={()=>goToStackIndex(-1)}
                style={{cursor: currentFolder ? "pointer" : "default",color: currentFolder ? "#c4b5fd" : "#e8f4fd",textDecoration: currentFolder ? "underline" : "none"}}>
                📎 Notizen-Dateien
              </span>
              {folderStack.map((id,i) => {
                const f = list.find(a=>a.id===id);
                const isLast = i===folderStack.length-1;
                return (
                  <React.Fragment key={id}>
                    <span style={{color:"rgba(232,244,253,0.3)"}}>›</span>
                    <span onClick={()=>!isLast && goToStackIndex(i)}
                      style={{cursor:isLast?"default":"pointer",color:isLast?"#e8f4fd":"#c4b5fd",textDecoration:isLast?"none":"underline"}}>
                      📁 {f?.name||"Ordner"}
                    </span>
                  </React.Fragment>
                );
              })}
            </div>

            {visibleList.length===0 && (
              <div style={{fontSize:12,color:"rgba(232,244,253,0.3)",padding:"0 0 14px"}}>{currentFolder ? "Dieser Ordner ist leer." : "Noch keine Datei hinterlegt."}</div>
            )}

            <div style={{overflowY:"auto",display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:10,marginBottom:14}}>
              {visibleList.map((att, idx) => (
                <div key={att.id} style={{position:"relative",display:"flex",flexDirection:"column",alignItems:"center",gap:3,minWidth:0}}>
                  {editMode && (
                    <button onClick={()=>requestDelete(att)} title="Löschen"
                      style={{position:"absolute",top:-6,right:-6,zIndex:2,background:"#ef4444",border:"2px solid #0a1628",borderRadius:"50%",width:20,height:20,color:"#fff",fontSize:11,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",padding:0}}>✕</button>
                  )}
                  <div onClick={()=> !editMode && (att.isFolder ? enterFolder(att.id) : openPreview(att))}
                    style={{width:"100%",aspectRatio:"1",borderRadius:10,background:"rgba(255,255,255,0.04)",display:"flex",alignItems:"center",justifyContent:"center",overflow:"hidden",cursor:editMode?"default":"pointer"}}>
                    {att.type==="jpg" && att.thumb ? (
                      <img src={att.thumb} alt="" style={{width:"100%",height:"100%",objectFit:"cover"}} />
                    ) : (
                      <span style={{fontSize:32,lineHeight:1}}>{att.isFolder ? "📁" : NOTIZEN_FILE_ICON[att.type]}</span>
                    )}
                  </div>
                  {editingId===att.id ? (
                    <input autoFocus value={att.name}
                      onChange={e=>renameEntry(att.id, e.target.value)}
                      onBlur={()=>setEditingId(null)}
                      onKeyDown={e=>{ if (e.key==="Enter") e.currentTarget.blur(); }}
                      style={{width:"100%",background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.15)",borderRadius:5,padding:"3px 4px",color:"#e8f4fd",fontSize:10,textAlign:"center",boxSizing:"border-box"}} />
                  ) : (
                    <span onClick={()=> editMode && setEditingId(att.id)}
                      style={{width:"100%",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",fontSize:10,color:"#e8f4fd",textAlign:"center",cursor:editMode?"text":"default"}}>
                      {att.name}
                    </span>
                  )}
                  {editMode && (
                    <div style={{display:"flex",gap:4}}>
                      <button onClick={()=>move(att,-1)} disabled={idx===0}
                        style={{background:"rgba(255,255,255,0.06)",border:"none",borderRadius:4,width:20,height:16,color:idx===0?"rgba(232,244,253,0.2)":"#e8f4fd",fontSize:9,cursor:idx===0?"default":"pointer",padding:0}}>▲</button>
                      <button onClick={()=>move(att,1)} disabled={idx===visibleList.length-1}
                        style={{background:"rgba(255,255,255,0.06)",border:"none",borderRadius:4,width:20,height:16,color:idx===visibleList.length-1?"rgba(232,244,253,0.2)":"#e8f4fd",fontSize:9,cursor:idx===visibleList.length-1?"default":"pointer",padding:0}}>▼</button>
                      <button onClick={()=>setMovingEntry(att)} title="In anderen Ordner verschieben"
                        style={{background:"rgba(255,255,255,0.06)",border:"none",borderRadius:4,width:20,height:16,color:"#e8f4fd",fontSize:9,cursor:"pointer",padding:0}}>⇄</button>
                    </div>
                  )}
                </div>
              ))}
            </div>

            {err && <div style={{fontSize:12,color:"#fcd34d",marginBottom:10}}>{err}</div>}

            <input ref={fileRef} type="file" accept=".jpg,.jpeg,.heic,.heif,.pdf" multiple style={{display:"none"}}
              onChange={e=>{ if (e.target.files.length) addFiles(e.target.files); e.target.value=""; }} />
            <div style={{display:"flex",gap:8}}>
              <button onClick={()=>fileRef.current?.click()} disabled={busy}
                style={{flex:1,background:"rgba(167,139,250,0.15)",border:"1px solid rgba(167,139,250,0.35)",borderRadius:10,padding:"10px",color:"#c4b5fd",fontSize:13,fontWeight:700,cursor:busy?"default":"pointer",opacity:busy?0.6:1}}>
                {busy ? "⏳ …" : "+ Datei"}
              </button>
              <button onClick={addFolder}
                style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.15)",borderRadius:10,padding:"10px",color:"#e8f4fd",fontSize:13,fontWeight:700,cursor:"pointer"}}>
                + Ordner
              </button>
              <button onClick={onClose}
                style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px",color:"#e8f4fd",fontSize:13,cursor:"pointer"}}>
                Schliessen
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmDeleteFolder && (
        <div onClick={()=>setConfirmDeleteFolder(null)}
          style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",zIndex:350,display:"flex",alignItems:"center",justifyContent:"center",padding:24}}>
          <div onClick={e=>e.stopPropagation()}
            style={{background:"#0d2a17",borderRadius:16,padding:"20px 22px",maxWidth:320,width:"100%",border:"1px solid rgba(255,255,255,0.1)"}}>
            <div style={{fontSize:16,fontWeight:700,marginBottom:6}}>Ordner löschen?</div>
            <div style={{fontSize:13,color:"rgba(232,244,253,0.6)",marginBottom:18}}>
              „{confirmDeleteFolder.name}" enthält {confirmDeleteFolder.count} Element{confirmDeleteFolder.count===1?"":"e"} — werden mit gelöscht.
            </div>
            <div style={{display:"flex",gap:10}}>
              <button onClick={()=>setConfirmDeleteFolder(null)}
                style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px",color:"#e8f4fd",fontSize:14,cursor:"pointer"}}>Abbrechen</button>
              <button onClick={confirmDeleteFolderNow}
                style={{flex:1,background:"rgba(239,68,68,0.2)",border:"1px solid rgba(239,68,68,0.4)",borderRadius:10,padding:"10px",color:"#f87171",fontSize:14,fontWeight:700,cursor:"pointer"}}>Löschen</button>
            </div>
          </div>
        </div>
      )}

      {movingEntry && (
        <div onClick={()=>setMovingEntry(null)}
          style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",zIndex:350,display:"flex",alignItems:"center",justifyContent:"center",padding:24}}>
          <div onClick={e=>e.stopPropagation()}
            style={{background:"#14253a",borderRadius:16,padding:"18px 20px",maxWidth:320,width:"100%",maxHeight:"70vh",overflowY:"auto",border:"1px solid rgba(255,255,255,0.1)"}}>
            <div style={{fontSize:15,fontWeight:700,marginBottom:12}}>„{movingEntry.name}" verschieben nach:</div>
            <div style={{display:"flex",flexDirection:"column",gap:6}}>
              <button onClick={()=>moveTo(movingEntry, null)} disabled={(movingEntry.parentId||null)===null}
                style={{textAlign:"left",background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px 12px",color:(movingEntry.parentId||null)===null?"rgba(232,244,253,0.3)":"#e8f4fd",cursor:(movingEntry.parentId||null)===null?"default":"pointer"}}>
                📎 Notizen-Dateien (Wurzel)
              </button>
              {validMoveTargets(movingEntry).map(f => (
                <button key={f.id} onClick={()=>moveTo(movingEntry, f.id)} disabled={movingEntry.parentId===f.id}
                  style={{textAlign:"left",background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px 12px",color:movingEntry.parentId===f.id?"rgba(232,244,253,0.3)":"#e8f4fd",cursor:movingEntry.parentId===f.id?"default":"pointer"}}>
                  📁 {f.name}
                </button>
              ))}
              <button onClick={()=>setMovingEntry(null)}
                style={{textAlign:"center",background:"none",border:"none",color:"rgba(232,244,253,0.4)",fontSize:12,cursor:"pointer",marginTop:4}}>
                Abbrechen
              </button>
            </div>
          </div>
        </div>
      )}

      {preview && (
        <div onClick={closePreview} onTouchStart={onPreviewTouchStart} onTouchEnd={onPreviewTouchEnd}
          style={{position:"fixed",inset:0,background:"#000",zIndex:400,display:"flex",flexDirection:"column"}}>
          <div style={{padding:"calc(14px + env(safe-area-inset-top, 0px)) 16px 10px",display:"flex",alignItems:"center",justifyContent:"space-between",flexShrink:0,gap:10}}>
            <span style={{color:"#fff",fontSize:13,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",flex:1}}>{preview.name}</span>
            <a onClick={e=>e.stopPropagation()} href={preview.blobUrl} target="_blank" rel="noopener noreferrer"
              style={{background:"rgba(255,255,255,0.15)",borderRadius:20,padding:"7px 12px",color:"#fff",fontSize:12,fontWeight:700,textDecoration:"none",flexShrink:0}}>
              ↗ Öffnen
            </a>
            <button onClick={closePreview} title="Vorschau schliessen"
              style={{background:"rgba(255,255,255,0.15)",border:"none",borderRadius:20,width:32,height:32,color:"#fff",fontSize:16,cursor:"pointer",flexShrink:0}}>✕</button>
          </div>
          {previewableList.length>1 && (
            <div style={{textAlign:"center",fontSize:11,color:"rgba(255,255,255,0.4)",flexShrink:0}}>‹ wischen ›</div>
          )}
          <div onClick={e=>e.stopPropagation()} style={{flex:1,display:"flex",alignItems:"center",justifyContent:"center",overflow:"hidden",padding:preview.type==="pdf"?0:16}}>
            {preview.type==="jpg" && <img src={preview.blobUrl} alt={preview.name} style={{maxWidth:"100%",maxHeight:"100%",objectFit:"contain"}} />}
            {preview.type==="pdf" && <iframe src={preview.blobUrl} title={preview.name} style={{width:"100%",height:"100%",border:"none",background:"#fff"}} />}
          </div>
        </div>
      )}
    </>
  );
}

function SettingsOverlay({ onClose }) {

  const [openFolder, setOpenFolder] = useState(null); // "logfiles" | "notes" | "gliders" | null
  // Eigenes Modal statt eines expandierenden Badges wie die übrigen
  // Abschnitte — ein Tipp auf "Dateien" soll direkt den Datei-Browser
  // öffnen, nicht erst eine Zeile mit einem zweiten, identisch
  // beschrifteten Button aufklappen (genau das wurde gemeldet).
  const [filesModalOpen, setFilesModalOpen] = useState(false);
  const [notes, setNotes] = useState("");
  const [notesLoaded, setNotesLoaded] = useState(false);
  const [notesDirty, setNotesDirty] = useState(false);
  const [saveStatus, setSaveStatus] = useState(""); // "", "saving", "saved", "error"
  const [gliderVariant, setGliderVariant] = useState(DEFAULT_GLIDER_VARIANT);
  // Reserve-Icons (frühere Varianten) sind standardmässig eingeklappt, um
  // die Auswahl nicht mit selten gebrauchten Icons zu überladen.
  const [showReserve, setShowReserve] = useState(false);
  // Eigenes Flugsymbol (1 von 9, "custom"): ein frei eintippbarer Buchstabe
  // oder Emoji, separat vom gewählten gliderVariant gespeichert, damit man
  // ihn bearbeiten kann ohne ihn zwangsläufig sofort auszuwählen.
  const [gliderCustomChar, setGliderCustomChar] = useState("");
  // Überschreibt den fest einprogrammierten Namen einzelner Schirm-Icons
  // (z.B. "Artik" → "Ozone Artik 2") — als {id: name}-Map, "service:"-
  // Präfix damit sie im Backup landet. Wichtig: dieselbe Map wird auch in
  // flugbuch.jsx gelesen, da der (Original- oder überschriebene) Name als
  // Suchbegriff dient, um beim Öffnen eines Flugs automatisch das
  // passende Icon anhand des Schirm-Namens im Flug zu wählen.
  const [gliderVariantNames, setGliderVariantNames] = useState({});
  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("gliderVariant");
        if (r && r.value) setGliderVariant(r.value);
        const c = await window.storage.get("gliderCustomChar");
        if (c && c.value) setGliderCustomChar(c.value);
        const n = await window.storage.get("service:gliderVariantNames");
        if (n && n.value) { try { setGliderVariantNames(JSON.parse(n.value) || {}); } catch {} }
      } catch (e) { console.error("Schirm-Auswahl: Laden fehlgeschlagen:", e); }
    })();
  }, []);
  const chooseGlider = async (id) => {
    setGliderVariant(id);
    try { await window.storage.set("gliderVariant", id); } catch (e) { console.error("Schirm-Auswahl: Speichern fehlgeschlagen:", e); }
  };
  const setCustomChar = async (char) => {
    setGliderCustomChar(char);
    try { await window.storage.set("gliderCustomChar", char); } catch (e) { console.error("Eigenes Symbol: Speichern fehlgeschlagen:", e); }
  };
  const renameGliderVariant = async (id, name) => {
    setGliderVariantNames(prev => {
      const next = { ...prev };
      if (name.trim()) next[id] = name.trim(); else delete next[id];
      try { window.storage.set("service:gliderVariantNames", JSON.stringify(next)); } catch (e) { console.error("Schirm-Name: Speichern fehlgeschlagen:", e); }
      return next;
    });
  };

  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("settings:notes");
        if (r) setNotes(r.value || "");
      } catch (e) { console.error("Notizen: Laden fehlgeschlagen:", e); }
      setNotesLoaded(true);
    })();
  }, []);

  // Deliberately NOT auto-saving on every keystroke anymore — typed text
  // only lives in local state until "Speichern" is tapped, which is the
  // one and only place that writes to storage. Simpler to reason about
  // and reliable regardless of what caused the earlier silent data loss.
  const saveNotes = async () => {
    setSaveStatus("saving");
    try {
      await window.storage.set("settings:notes", notes);
      setNotesDirty(false);
      setSaveStatus("saved");
      setTimeout(() => setSaveStatus(""), 1500);
    } catch (e) {
      console.error("Notizen: Speichern fehlgeschlagen:", e);
      setSaveStatus("error");
    }
  };

  const logText = VERSION_LOG.map(e => `v${e.v} — ${e.note}`).join("\n");

  return (
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",zIndex:300,display:"flex",alignItems:"flex-end",justifyContent:"center"}}
      onClick={onClose}>
      <div onClick={e=>e.stopPropagation()}
        style={{background:"#1a1f2b",borderTopLeftRadius:20,borderTopRightRadius:20,width:"100%",maxWidth:480,maxHeight:"80vh",overflowY:"auto",padding:"16px 16px calc(24px + env(safe-area-inset-bottom, 0px))"}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
          <span style={{fontSize:17,fontWeight:800,color:"#fff"}}>⚙️ Einstellungen</span>
          <button onClick={onClose} style={{background:"rgba(255,255,255,0.08)",border:"none",borderRadius:20,width:30,height:30,color:"#fff",fontSize:16,cursor:"pointer"}}>✕</button>
        </div>
        <div style={{
            fontSize:13, color:"#fff", marginBottom:14,
            WebkitUserSelect:"text", userSelect:"text", WebkitTouchCallout:"default",
          }}>
          {typeof window!=="undefined" ? window.location.href.substring(0, window.location.href.lastIndexOf("/")+1) : ""}
        </div>

        {/* Hilfe: direct link to the in-app help page */}
        <div style={{background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:12,overflow:"hidden",marginBottom:10}}>
          <div
            style={{padding:"12px 14px",display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer"}}
            onClick={()=>window.location.href="hilfe.html"}>
            <span style={{fontSize:14,fontWeight:700,color:"#e8f4fd"}}>❓ Hilfe</span>
            <span style={{color:"rgba(232,244,253,0.4)",fontSize:13}}>›</span>
          </div>
        </div>

        {/* Schirme: choose which glider marker image is used on the map
            (Weltkarte reference point, cine playback) app-wide */}
        <div style={{background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:12,overflow:"hidden",marginBottom:10}}>
          <div onClick={()=>setOpenFolder(openFolder==="gliders"?null:"gliders")}
            style={{padding:"12px 14px",display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer"}}>
            <span style={{fontSize:14,fontWeight:700,color:"#e8f4fd"}}>🪂 Schirme</span>
            <span style={{color:"rgba(232,244,253,0.4)",fontSize:13}}>{openFolder==="gliders"?"▾":"▸"}</span>
          </div>
          {openFolder==="gliders" && (
            <div style={{padding:"0 14px 14px"}}>
              <div style={{fontSize:12,color:"rgba(232,244,253,0.5)",marginBottom:10}}>Wird für den Referenzpunkt auf der Karte und die Cine-Wiedergabe automatisch anhand des Schirm-Namens im Flug gewählt (z.B. "Mentor" bei "Ozone Mentor 7"). Ohne Treffer kommt das eigene Symbol unten zum Einsatz — die Auswahl hier legt nur dessen Zeichen fest.</div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:8}}>
                {GLIDER_VARIANTS.map(v => {
                  const isCustom = v.id === "custom";
                  const isActive = v.id === gliderVariant;
                  const Wrapper = isCustom ? "div" : "button";
                  return (
                    <Wrapper key={v.id} onClick={isCustom ? undefined : ()=>chooseGlider(v.id)}
                      style={{background:isActive?"rgba(74,222,128,0.15)":"rgba(255,255,255,0.05)",border:`2px solid ${isActive?"#4ade80":"rgba(255,255,255,0.1)"}`,borderRadius:10,padding:"8px 6px",cursor:isCustom?"default":"pointer",display:"flex",flexDirection:"column",alignItems:"center",gap:6}}>
                      {v.type === "image" ? (
                        <img src={v.dataUrl} alt={v.label} style={{width:"100%",height:56,objectFit:"contain"}} />
                      ) : isCustom ? (
                        <input value={gliderCustomChar} onChange={e=>setCustomChar(e.target.value.slice(-2))}
                          onFocus={()=>{ if (!isActive) chooseGlider("custom"); }}
                          placeholder="+"
                          style={{width:"100%",height:56,background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:8,color:"#fff",fontSize:28,textAlign:"center",boxSizing:"border-box"}} />
                      ) : (
                        <div style={{width:"100%",height:56,display:"flex",alignItems:"center",justifyContent:"center",fontSize:32}}>{v.char}</div>
                      )}
                      {v.type === "image" ? (
                        <GliderNameInput defaultLabel={v.label} value={gliderVariantNames[v.id]}
                          onRename={name=>renameGliderVariant(v.id, name)}
                          color={isActive?"#4ade80":"rgba(232,244,253,0.7)"} fontWeight={isActive?800:500} />
                      ) : (
                        <span style={{fontSize:10,fontWeight:isActive?800:500,color:isActive?"#4ade80":"rgba(232,244,253,0.7)",textAlign:"center"}}>{v.label}</span>
                      )}
                    </Wrapper>
                  );
                })}
              </div>
              <div onClick={()=>setShowReserve(!showReserve)}
                style={{marginTop:10,fontSize:12,color:"rgba(232,244,253,0.5)",cursor:"pointer",textAlign:"center"}}>
                {showReserve ? "▾ Weitere Icons ausblenden" : "▸ Weitere Icons"}
              </div>
              {showReserve && (
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:8,marginTop:8}}>
                  {GLIDER_VARIANTS_RESERVE.map(v => {
                    const isActive = v.id === gliderVariant;
                    return (
                      <button key={v.id} onClick={()=>chooseGlider(v.id)}
                        style={{background:isActive?"rgba(74,222,128,0.15)":"rgba(255,255,255,0.05)",border:`2px solid ${isActive?"#4ade80":"rgba(255,255,255,0.1)"}`,borderRadius:10,padding:"8px 6px",cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",gap:6}}>
                        <img src={v.dataUrl} alt={v.label} style={{width:"100%",height:56,objectFit:"contain"}} />
                        <GliderNameInput defaultLabel={v.label} value={gliderVariantNames[v.id]}
                          onRename={name=>renameGliderVariant(v.id, name)}
                          color={isActive?"#4ade80":"rgba(232,244,253,0.7)"} fontWeight={isActive?800:500} />
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Log Files folder */}
        <div style={{background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:12,overflow:"hidden",marginBottom:10}}>
          <div onClick={()=>setOpenFolder(openFolder==="logfiles"?null:"logfiles")}
            style={{padding:"12px 14px",display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer"}}>
            <span style={{fontSize:14,fontWeight:700,color:"#e8f4fd"}}>📁 Log Files</span>
            <span style={{color:"rgba(232,244,253,0.4)",fontSize:13}}>{openFolder==="logfiles"?"▾":"▸"}</span>
          </div>
          {openFolder==="logfiles" && (
            <div style={{padding:"0 14px 14px"}}>
              <div style={{background:"rgba(0,0,0,0.3)",borderRadius:8,padding:"10px 12px",fontFamily:"monospace",fontSize:11,color:"rgba(232,244,253,0.75)",whiteSpace:"pre-wrap",maxHeight:280,overflowY:"auto"}}>
                {logText}
              </div>
            </div>
          )}
        </div>

        {/* Notizen: small free-text notes field, persisted across sessions */}
        <div style={{background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:12,overflow:"hidden",marginBottom:10}}>
          <div onClick={()=>setOpenFolder(openFolder==="notes"?null:"notes")}
            style={{padding:"12px 14px",display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer"}}>
            <span style={{fontSize:14,fontWeight:700,color:"#e8f4fd"}}>📝 Notizen{notesDirty?" •":""}</span>
            <span style={{color:"rgba(232,244,253,0.4)",fontSize:13}}>{openFolder==="notes"?"▾":"▸"}</span>
          </div>
          {openFolder==="notes" && notesLoaded && (
            <div style={{padding:"0 14px 14px"}}>
              <textarea value={notes} onChange={e=>{ setNotes(e.target.value); setNotesDirty(true); setSaveStatus(""); }}
                placeholder="Freie Notizen…"
                style={{width:"100%",minHeight:120,background:"rgba(0,0,0,0.3)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,padding:"10px 12px",color:"#e8f4fd",fontSize:13,resize:"vertical",boxSizing:"border-box",fontFamily:"inherit"}} />
              <div style={{display:"flex",alignItems:"center",gap:10,marginTop:8}}>
                <button onClick={saveNotes} disabled={saveStatus==="saving"}
                  style={{background:"rgba(34,197,94,0.18)",border:"1px solid rgba(34,197,94,0.4)",borderRadius:10,padding:"8px 16px",color:"#4ade80",fontSize:13,fontWeight:700,cursor:saveStatus==="saving"?"default":"pointer"}}>
                  💾 Speichern
                </button>
                {saveStatus==="saving" && <span style={{fontSize:12,color:"rgba(232,244,253,0.5)"}}>Speichert…</span>}
                {saveStatus==="saved" && <span style={{fontSize:12,color:"#4ade80"}}>✓ Gespeichert</span>}
                {saveStatus==="error" && <span style={{fontSize:12,color:"#f87171"}}>Fehler beim Speichern — nochmal versuchen</span>}
                {saveStatus==="" && notesDirty && <span style={{fontSize:12,color:"rgba(251,191,36,0.8)"}}>Ungespeicherte Änderungen</span>}
              </div>
            </div>
          )}
        </div>

        {/* Dateien: wie Hilfe ein Direktaufruf statt eines aufklappenden
            Badges — ein Tipp öffnet sofort den Datei-Browser (eigenes
            Modal in NotizenFilesButton), statt erst eine Zeile mit einem
            zweiten, identisch beschrifteten Button aufzuklappen. Storage-
            Keys bleiben bewusst unverändert (service:notizenFiles/
            service:notizen_file_*), damit bereits angelegte Ordner/
            Dateien hier automatisch weiter auftauchen. */}
        <div style={{background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:12,overflow:"hidden"}}>
          <div onClick={()=>setFilesModalOpen(true)}
            style={{padding:"12px 14px",display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer"}}>
            <span style={{fontSize:14,fontWeight:700,color:"#e8f4fd"}}>📎 Dateien</span>
            <span style={{color:"rgba(232,244,253,0.4)",fontSize:13}}>›</span>
          </div>
        </div>
      </div>
      <NotizenFilesButton open={filesModalOpen} onClose={()=>setFilesModalOpen(false)} />
    </div>
  );
}

function fmtDateCompact(date) {
  if (!date) return "";
  const d = new Date(date);
  return `${d.getDate()}.${d.getMonth()+1}.${String(d.getFullYear()).slice(-2)}`;
}

// "tt.m.jj" / "h:mm" für die Backup-Zeitanzeige auf der Home-Seite — Tag
// zweistellig, Monat und Stunde bewusst ohne führende Null (so angefragt).
function fmtBackupDate(d) {
  return `${String(d.getDate()).padStart(2,"0")}.${d.getMonth()+1}.${String(d.getFullYear()).slice(-2)}`;
}
function fmtBackupTime(d) {
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2,"0")}`;
}

function formatServiceStat(entry) {
  return { line1: `${entry.categoryLabel} ${entry.name} ${fmtDateCompact(entry.nextDue)}`, line2: null, color: entry.color || "#f87171" };
}

function HomeApp() {
  const isWide = useIsWide();
  const [photoUrl, setPhotoUrl] = useState(null);
  const fileRef = React.useRef(null);
  const photoCardRef = React.useRef(null);
  const [photoTopOffset, setPhotoTopOffset] = useState(20);
  const [flightCount, setFlightCount] = useState(null);
  const [biplaceCount, setBiplaceCount] = useState(null);
  const [serviceUrgency, setServiceUrgency] = useState({ overdue: [], nextReserve: null });
  const [statistikCounts, setStatistikCounts] = useState({ startSites: null, endSites: null, gliders: null, biplace: null, hikeFlights: null });
  const [showSettings, setShowSettings] = useState(false);
  const [titleCfg, setTitleCfg] = useState(null);
  const [editingTitle, setEditingTitle] = useState(false);
  // Zeitpunkt der letzten Datensicherung (Export oder Import, siehe
  // exportBackup/importBackup in flugbuch.jsx) — bei Fokus-Rückkehr neu
  // geladen, damit ein frisch im Flugbuch erstelltes/eingespieltes Backup
  // hier ohne kompletten Reload sichtbar wird.
  const [lastBackupAt, setLastBackupAt] = useState(null);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const r = await window.storage.get("settings:lastBackupAt");
        if (!cancelled && r?.value) setLastBackupAt(new Date(r.value));
      } catch {}
    };
    load();
    window.addEventListener("focus", load);
    return () => { cancelled = true; window.removeEventListener("focus", load); };
  }, []);

  // "service:"-Präfix, damit Titel-Editor und Home-Foto vom Backup-Export/
  // Import erfasst werden (siehe exportBackup/importBackup in flugbuch.jsx).
  // Waren vorher direkt (ohne Präfix) in localStorage abgelegt und dadurch
  // nie Teil eines Backups — beim ersten Laden nach diesem Update wird ein
  // dort noch vorhandener alter Wert einmalig übernommen.
  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("service:titleConfig");
        let cfg = r ? JSON.parse(r.value) : null;
        if (!cfg) {
          const legacy = localStorage.getItem("flugbuch:titleConfig");
          if (legacy) {
            cfg = JSON.parse(legacy);
            if (cfg) window.storage.set("service:titleConfig", JSON.stringify(cfg)).catch(()=>{});
          }
        }
        if (cfg && cfg.segments) setTitleCfg(cfg);
      } catch {}
    })();
  }, []);
  const saveTitleCfg = (cfg) => {
    setTitleCfg(cfg);
    setEditingTitle(false);
    window.storage.set("service:titleConfig", JSON.stringify(cfg)).catch(e => console.error("Titel-Speicherfehler:", e));
  };
  const resetTitleCfg = () => {
    setTitleCfg(null);
    setEditingTitle(false);
    window.storage.delete("service:titleConfig").catch(()=>{});
  };

  useEffect(() => {
    readServiceUrgency().then(setServiceUrgency);
  }, []);

  useEffect(() => {
    if (!isWide) return; // only relevant for the wide side-by-side layout
    const measure = () => {
      if (photoCardRef.current) setPhotoTopOffset(photoCardRef.current.getBoundingClientRect().top);
    };
    measure();
    window.addEventListener("resize", measure);
    // iOS Safari's address bar/toolbar showing or hiding changes the
    // effective viewport height without always firing a plain "resize"
    // event — visualViewport's own resize event catches that reliably.
    if (window.visualViewport) window.visualViewport.addEventListener("resize", measure);
    // ResizeObserver reacts to the photo card's actual rendered box
    // changing (image finishing decode, font load, layout shift, etc.)
    // rather than guessing with fixed delays — reliable regardless of how
    // long the photo itself takes to load.
    let ro;
    if (photoCardRef.current && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(measure);
      ro.observe(photoCardRef.current);
    }
    return () => {
      window.removeEventListener("resize", measure);
      if (window.visualViewport) window.visualViewport.removeEventListener("resize", measure);
      if (ro) ro.disconnect();
    };
  }, [isWide, photoUrl]);

  useEffect(() => {
    // Load previously saved photo (stored as a base64 data URL, since blob:
    // URLs from createObjectURL don't survive a reload). "service:"-Präfix
    // fürs Backup — siehe Kommentar bei titleConfig oben, gleiche einmalige
    // Übernahme aus dem alten, unpräfixierten localStorage-Key.
    (async () => {
      try {
        // Als JSON-String abgelegt (nicht roh) — der generische "service:"-
        // Sammeltopf im Backup-Export parst jeden Wert per JSON.parse, ein
        // rohes data:-URL würde dort scheitern und stillschweigend fehlen.
        const r = await window.storage.get("service:homePhoto");
        let dataUrl = r ? JSON.parse(r.value) : null;
        if (!dataUrl) {
          const legacy = localStorage.getItem("flugbuch:homePhoto");
          if (legacy) {
            dataUrl = legacy;
            window.storage.set("service:homePhoto", JSON.stringify(dataUrl)).catch(()=>{});
          }
        }
        if (dataUrl) setPhotoUrl(dataUrl);
      } catch {}
    })();
  }, []);

  useEffect(() => {
    readFlightStatsFromStorage().then(({ total, biplace, startSites, endSites, gliders, reisen, hikeFlights }) => {
      setFlightCount(total);
      setBiplaceCount(biplace);
      setStatistikCounts({ startSites, endSites, gliders, biplace, reisen, hikeFlights });
    });
    // Safety net: on a very first load, the IndexedDB migration inside the
    // storage shim (flugbuch:* keys copied over from localStorage) can still
    // be in progress when this first read runs, showing stale/zero counts
    // until some other page (e.g. Reisen) has triggered the migration.
    // Re-check once, shortly after, so Home is correct without needing a
    // visit to another page first.
    const t = setTimeout(() => {
      readFlightStatsFromStorage().then(({ total, biplace, startSites, endSites, gliders, reisen, hikeFlights }) => {
        setFlightCount(total);
        setBiplaceCount(biplace);
        setStatistikCounts({ startSites, endSites, gliders, biplace, reisen, hikeFlights });
      });
    }, 1200);
    return () => clearTimeout(t);
  }, []);

  const onPickPhoto = (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const img = new Image();
    const reader = new FileReader();
    reader.onload = () => {
      img.onload = () => {
        // Downscale to a sane max width and re-encode as JPEG — a raw phone
        // photo can be several MB as base64, which alone can exceed the
        // localStorage quota shared with all saved flights. A resized,
        // compressed copy looks identical as a background image but is
        // typically well under 200KB.
        const MAX_W = 1200;
        const scale = Math.min(1, MAX_W / img.width);
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.8);
        setPhotoUrl(dataUrl);
        window.storage.set("service:homePhoto", JSON.stringify(dataUrl)).catch(err => {
          console.error("Photo save error:", err);
          alert("Foto konnte nicht gespeichert werden (Speicherplatz voll?). Es bleibt nur bis zum nächsten Laden sichtbar.");
        });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  };

  const TILES = [
    {
      id: "flugbuch",
      label: "Flugbuch",
      icon: "✈️",
      color: "#1e5fd6",
      glow: "rgba(30,95,214,0.55)",
      stats: [
        { label: `${flightCount ?? "—"} Flüge` },
        { label: `${biplaceCount ?? "—"} Biplace` },
      ],
      href: "flugbuch.html",
      ready: true,
    },
    {
      id: "statistik",
      label: "Statistik",
      icon: "📊",
      color: "#e0304a",
      glow: "rgba(224,48,74,0.55)",
      stats: [
        { label: `${statistikCounts.startSites ?? "—"} Startplätze` },
        { label: `${statistikCounts.endSites ?? "—"} Landeplätze` },
        { label: `${statistikCounts.biplace ?? "—"} Passagierflüge` },
        { label: `${statistikCounts.gliders ?? "—"} Schirme` },
        ...(statistikCounts.hikeFlights ? [{ label: `${statistikCounts.hikeFlights} Hike-Flüge` }] : []),
      ],
      href: "statistik.html",
      ready: true,
    },
    {
      id: "service",
      label: "Ausrüstung, Brevet",
      icon: "🎒",
      color: "#22c55e",
      glow: "rgba(34,197,94,0.5)",
      stats: (() => {
        const overdueStats = (serviceUrgency.overdue||[]).map(formatServiceStat);
        const nextReserveStat = serviceUrgency.nextReserve ? [formatServiceStat(serviceUrgency.nextReserve)] : [];
        const all = [...overdueStats, ...nextReserveStat];
        return all.length ? all : [{ label: "Alles aktuell" }];
      })(),
      href: "ausruestung.html",
      ready: true,
    },
    {
      id: "reisen",
      label: "Reisen",
      icon: "🧭",
      color: "#f5a623",
      glow: "rgba(245,166,35,0.55)",
      stats: [{ label: `${statistikCounts.reisen ?? "—"} Reisen` }],
      href: "reisen.html",
      ready: true,
    },
  ].filter(t => t.id !== "reisen" || statistikCounts.reisen !== 0);

  return (
    <div style={{
      height: "100dvh",
      overflow: "hidden",
      display: "flex",
      flexDirection: isWide ? "row" : "column",
      background: "#040e20",
      color: "#e8f4fd",
      fontFamily: "-apple-system,BlinkMacSystemFont,sans-serif",
    }}>
      {showSettings && <SettingsOverlay onClose={()=>setShowSettings(false)} />}
      {editingTitle && (
        <TitleEditor
          current={titleCfg || DEFAULT_TITLE_CFG}
          onSave={saveTitleCfg}
          onReset={resetTitleCfg}
          onClose={()=>setEditingTitle(false)}
        />
      )}

      {/* Full-bleed photo: extends to the screen's top/left/right edges
          (no padding, no border, no rounding on those sides) so it reads as
          a true hero image rather than a card floating in the layout —
          only the bottom edge is rounded/bordered, where it meets the rest
          of the page. Title sits bottom-left over it. Still tappable
          anywhere on the image to change the photo — just without the
          former small "Bild ändern" caption spelling that out. */}
      <div style={isWide
        ? { flex: "0 0 42%", display: "flex", alignItems: "center", justifyContent: "center", padding: "20px 28px 28px" }
        : { flex: "1 1 auto", minHeight: 0 }}>
        <input ref={fileRef} type="file" accept="image/*" style={{ display: "none" }} onChange={onPickPhoto} />
        <div
          ref={photoCardRef}
          onClick={() => fileRef.current && fileRef.current.click()}
          style={{
            position: "relative",
            overflow: "hidden",
            height: isWide ? undefined : "100%",
            width: isWide ? "100%" : undefined,
            aspectRatio: isWide ? "3/4" : undefined,
            maxHeight: isWide ? "100%" : undefined,
            borderRadius: isWide ? 20 : 0,
            boxShadow: isWide ? "0 12px 40px rgba(0,0,0,0.5)" : "none",
            background: photoUrl
              ? `#000 url(${photoUrl}) center/cover no-repeat`
              : "linear-gradient(180deg, #4a5260 0%, #3d4552 60%, #333a45 100%)",
            cursor: "pointer",
          }}
        >
          {!photoUrl && (
            <svg
              style={{ position: "absolute", inset: 0, width: "100%", height: "100%", opacity: 0.5 }}
              viewBox="0 0 400 171" preserveAspectRatio="none"
            >
              <path d="M0,110 Q100,80 200,100 T400,90" stroke="#7dd3fc" strokeWidth="1.5" fill="none" opacity="0.35" />
              <circle cx="320" cy="35" r="16" fill="#fcd34d" opacity="0.5" />
              <path d="M40,135 L90,112 L120,122 L200,90" stroke="#e8f4fd" strokeWidth="1" fill="none" opacity="0.15" />
            </svg>
          )}
          <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, padding: "16px 20px 10px", background: "linear-gradient(0deg, rgba(0,0,0,0.45) 0%, transparent 100%)" }}>
            {isWide && (
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 10, marginBottom: 3 }}>
                <button onClick={(e)=>{ e.stopPropagation(); setShowSettings(true); }} title="Einstellungen"
                  style={{ background: "rgba(255,255,255,0.22)", border: "1px solid rgba(255,255,255,0.4)", borderRadius: 10, width: 32, height: 32, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 17, cursor: "pointer", boxShadow: "0 2px 6px rgba(0,0,0,0.4)", flexShrink: 0, opacity: 0.8 }}>
                  ⚙️
                </button>
                <div style={{ fontSize: 11, color: "rgba(232,244,253,0.55)", fontWeight: 700, textShadow: "0 2px 6px rgba(0,0,0,0.85)", flexShrink: 0, lineHeight: 1.35, textAlign: "right" }}>
                  {lastBackupAt && (<>
                    <div>{fmtBackupDate(lastBackupAt)}</div>
                    <div>{fmtBackupTime(lastBackupAt)}</div>
                  </>)}
                </div>
              </div>
            )}
            <div onClick={(e)=>{ e.stopPropagation(); setEditingTitle(true); }}
              style={{ fontSize: (titleCfg||DEFAULT_TITLE_CFG).fontSize, fontFamily: (titleCfg||DEFAULT_TITLE_CFG).fontFamily, fontWeight: 800, letterSpacing: -0.5, textShadow: "0 2px 8px rgba(0,0,0,0.6)", textAlign: "center", cursor: "pointer" }}>
              {(titleCfg||DEFAULT_TITLE_CFG).segments.map((seg,i) => <span key={i} style={{ color: seg.color }}>{seg.text}</span>)}
            </div>
            {isWide && (
              <div style={{ textAlign: "center", fontSize: 11, color: "rgba(232,244,253,0.55)", fontWeight: 700, textShadow: "0 2px 6px rgba(0,0,0,0.85)", marginTop: 3 }}>
                v{APP_VERSION}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Schmaler Streifen zwischen Bild und erster Kachel (nur Telefon-
          Layout — im Tablet/Desktop-Layout liegen Bild und Kacheln
          nebeneinander statt übereinander) — Hintergrund wie die
          Home-Grundfarbe, 3 Spalten: Version links, Zahnrad eingemittet,
          Backup-Datum/-Zeit rechts, alles einzeilig. */}
      {!isWide && (
        <div style={{ display: "grid", gridTemplateColumns: "1fr auto 1fr", alignItems: "center", padding: "6px 20px", background: "#040e20" }}>
          <div style={{ fontSize: 12, color: "rgba(232,244,253,0.55)", fontWeight: 400, lineHeight: 1, textAlign: "left" }}>
            v{APP_VERSION}
          </div>
          <div onClick={()=>setShowSettings(true)} title="Einstellungen"
            style={{ fontSize: 20, lineHeight: 1, cursor: "pointer", opacity: 0.8 }}>
            ⚙️
          </div>
          <div style={{ fontSize: 12, color: "rgba(232,244,253,0.55)", fontWeight: 400, lineHeight: 1, textAlign: "right" }}>
            {lastBackupAt && `${fmtBackupDate(lastBackupAt)} · ${fmtBackupTime(lastBackupAt)}`}
          </div>
        </div>
      )}

      <div style={isWide
        ? { width: 1, background: "rgba(255,255,255,0.08)", margin: "20px 0", flexShrink: 0 }
        : { height: 1, background: "rgba(255,255,255,0.08)", margin: "0 20px", flexShrink: 0 }} />

      {/* Tiles — on phone: stacked, each proportionally sized to fill
          remaining space. On tablet/desktop (isWide): still stacked
          (single column) next to the photo, but each tile has a fixed,
          modest height instead of stretching to fill the available space. */}
      <div style={isWide
        ? { padding: `${photoTopOffset}px 24px 20px`, display: "flex", flexDirection: "column", gap: 12, flex: "1 1 auto", minHeight: 0, overflowY: "auto" }
        : { padding: "10px 20px", display: "flex", flexDirection: "column", gap: 9, flex: "0 0 auto" }}>
        {TILES.map((t) => (
          <div
            key={t.id}
            onClick={() => {
              if (t.ready && t.href) window.location.href = t.href;
            }}
            style={{
              position: "relative",
              display: "flex",
              alignItems: "stretch",
              flex: isWide ? "0 0 auto" : "0 0 auto",
              height: isWide ? 96 : "calc((100vw - 40px) * 0.3326)",
              borderRadius: 14,
              background: "rgba(255,255,255,0.035)",
              border: `1px solid ${t.ready ? "rgba(255,255,255,0.09)" : "rgba(255,255,255,0.05)"}`,
              overflow: "hidden",
              cursor: t.ready ? "pointer" : "default",
              opacity: t.ready ? 1 : 0.75,
              transition: "transform 0.15s, background 0.15s",
            }}
          >
            {/* Accent rail */}
            <div style={{ width: 5, background: t.color, opacity: t.ready ? 1 : 0.5, flexShrink: 0, boxShadow: t.ready ? `0 0 12px ${t.color}` : "none" }} />

            {/* Icon block */}
            <div
              style={{
                width: 92,
                flexShrink: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 26,
                background: `radial-gradient(circle, ${t.glow} 0%, ${t.glow} 40%, transparent 85%)`,
              }}
            >
              {t.icon}
            </div>

            {/* Label + stats */}
            <div style={{ flex: 1, padding: "8px 14px 8px 4px", minWidth: 0, display: "flex", flexDirection: "column", justifyContent: "center", alignItems: "flex-start", textAlign: "left" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 5 }}>
                <div style={{ fontSize: 16, fontWeight: 700, color: t.ready ? "#e8f4fd" : "rgba(232,244,253,0.6)", textAlign: "left" }}>
                  {t.label}
                </div>
                {!t.ready && (
                  <span style={{
                    fontSize: 9, fontWeight: 700, letterSpacing: 0.5,
                    color: "rgba(232,244,253,0.4)",
                    border: "1px solid rgba(232,244,253,0.15)",
                    borderRadius: 20, padding: "1px 7px",
                  }}>
                    BALD
                  </span>
                )}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, justifyContent: "flex-start" }}>
                {t.stats.map((s, si) => (
                  <span
                    key={si + ":" + (s.label || s.line1)}
                    style={{
                      fontSize: 9,
                      fontWeight: s.color ? 700 : 400,
                      color: s.color || "rgba(232,244,253,0.75)",
                      background: "rgba(255,255,255,0.04)",
                      border: "1px solid rgba(255,255,255,0.06)",
                      borderRadius: s.line2 ? 10 : 20,
                      padding: s.line2 ? "2px 6px" : "2px 6px",
                      display: s.line2 ? "flex" : undefined,
                      flexDirection: s.line2 ? "column" : undefined,
                      alignItems: s.line2 ? "flex-start" : undefined,
                      gap: s.line2 ? 1 : undefined,
                    }}
                  >
                    {s.line2 ? (<>
                      <span>{s.line1}</span>
                      <span style={{ opacity: 0.7, fontSize: 8 }}>{s.line2}</span>
                    </>) : (s.label || s.line1)}
                  </span>
                ))}
              </div>
            </div>

            {/* Chevron */}
            <div style={{ display: "flex", alignItems: "center", paddingRight: 16, color: t.ready ? t.color : "rgba(232,244,253,0.25)", fontSize: 16 }}>
              {t.ready ? "›" : "·"}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
