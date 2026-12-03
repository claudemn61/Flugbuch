const { useState, useEffect, useRef, useCallback, useMemo } = React;

// Setzt ein Flag, das index.html liest (und sofort wieder löscht), um ein
// bewusstes Antippen von 🏠 von einem ungewollten Neustart (der iOS
// erzwingt und immer auf Home landet) zu unterscheiden — nur im zweiten
// Fall soll automatisch zurück zu Flugbuch gesprungen werden.
function goHome() {
  try { localStorage.setItem("fb_explicitHome", "1"); } catch (e) {}
  window.location.href = "index.html";
}

// ── IGC Parser ─────────────────────────────────────────────────────────────
// Set by FlightProfile while its zoom level is above 1×, checked by the
// swipe-between-flights handler further down so a horizontal drag inside a
// zoomed profile chart can never also trigger navigating to the next/
// previous flight. A plain module-level flag rather than React state/
// context since this is a short-lived interaction lock between two
// components that don't otherwise need to know about each other.
let profileZoomActive = false;

function parseIGC(text) {
  const lines = text.split("\n");
  const track = [];
  let date = "", pilot = "", glider = "", passagier = "", tzOffsetHours = null;
  for (const line of lines) {
    if (line.startsWith("HFDTE")) {
      const m = line.match(/HFDTE(?:DATE:)?(\d{2})(\d{2})(\d{2})/);
      if (m) date = `${m[1]}.${m[2]}.20${m[3]}`;
    }
    // Header records carry more than just the date — pilot name and glider
    // type are standard IGC fields (every logger writes them), and CM2
    // ("Crew 2") is the co-pilot/passenger seat on a tandem/biplace flight.
    // Reading these means a fresh IGC import can fill in Pilot/Schirm/
    // Passagier immediately instead of leaving them blank for manual entry.
    if (line.startsWith("HFPLT")) {
      const m = line.match(/HFPLT(?:PILOTINCHARGE:|PILOT:)?(.+)/);
      if (m) pilot = m[1].trim();
    }
    if (line.startsWith("HFGTY")) {
      const m = line.match(/HFGTY(?:GLIDERTYPE:)?(.+)/);
      if (m) glider = m[1].trim();
    }
    if (line.startsWith("HFCM2")) {
      const m = line.match(/HFCM2(?:CREW2:)?(.+)/);
      if (m && m[1].trim() && !/^nil$/i.test(m[1].trim())) passagier = m[1].trim();
    }
    // B-record times are always UTC per the IGC spec — HFTZN is the
    // timezone the pilot's own device was set to for that flight, used to
    // convert Startzeit/Landezeit to local time. Always trusted as given,
    // including 0 (UTC), since that can be the pilot's genuinely correct
    // setting rather than a misconfiguration.
    if (line.startsWith("HFTZN")) {
      const m = line.match(/HFTZN(?:TIMEZONE:)?(-?\d+(?:\.\d+)?)/);
      if (m) tzOffsetHours = parseFloat(m[1]);
    }
    if (line.startsWith("B") && line.length >= 35) {
      const hh = +line.slice(1,3), mm = +line.slice(3,5), ss = +line.slice(5,7);
      const latD = +line.slice(7,9), latM = +line.slice(9,14)/1000;
      const lonD = +line.slice(15,18), lonM = +line.slice(18,23)/1000;
      const latS = line[14], lonS = line[23];
      const lat = (latD + latM/60) * (latS==="S"?-1:1);
      const lon = (lonD + lonM/60) * (lonS==="W"?-1:1);
      // IGC B-record layout: time(6) + lat(7)+N/S(1) + lon(8)+E/W(1) +
      // validity(1) + pressure-altitude PPPPP(5) + GPS-altitude GGGGG(5).
      // This was reading columns 25-29 (pressure altitude) while calling
      // the result "gpsAlt" — the actual GPS altitude field is 30-34.
      // Mixing them up doesn't just mislabel a value: pressure altitude
      // can drift from true GPS altitude by hundreds of meters depending
      // on the day's air pressure, and a single dropout in either field
      // reading exactly 0 (a common "no fix" sentinel) can silently
      // become the "minimum altitude" for an entire flight, throwing off
      // every altitude-based feature (height-coded track colour, max
      // altitude stat, thermal detection). Real altitude readings are
      // never exactly 0m for a flight anywhere the app is actually used,
      // so a 0 reading is always treated as a glitch and skipped rather
      // than kept as a real data point.
      const gpsAlt = +line.slice(30,35);
      // Pressure altitude, kept alongside gpsAlt: barometric altitude is
      // far less noisy than GPS altitude second-to-second, which matters
      // for the Max.Steigen/Max.Sinken calculation in analyzeIGC below.
      // 0 here means "no baro sensor" or a dropout, same convention as
      // gpsAlt, so it's treated as missing rather than a real reading.
      const pAltRaw = +line.slice(25,30);
      const pAlt = (!isNaN(pAltRaw) && pAltRaw>0) ? pAltRaw : null;
      if (!isNaN(lat)&&!isNaN(lon)&&!isNaN(gpsAlt)&&gpsAlt>0)
        track.push({ lat, lon, gpsAlt, pAlt, timeSec: hh*3600+mm*60+ss });
    }
  }
  return { track, date, pilot, glider, passagier, tzOffsetHours };
}

// No HFTZN in the file: look up the real IANA timezone for the takeoff
// point (via the tz-lookup library, loaded in index.html/flugbuch.html)
// and ask the browser's own Intl API for the correct UTC offset on that
// exact date — this gets the right DST rule for whatever country the
// flight was actually in, not just a rough guess. Falls back to a plain
// longitude estimate (~15° per hour) only if the library isn't loaded or
// the lookup fails for some reason.
function estimateTzOffset(firstPt, dateStr) {
  if (!firstPt) return 0;
  try {
    if (typeof window !== "undefined" && window.tzlookup) {
      const zoneName = window.tzlookup(firstPt.lat, firstPt.lon);
      const m = String(dateStr).match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/);
      const d = m ? new Date(Date.UTC(+m[3], +m[2]-1, +m[1], 12)) : new Date();
      const parts = new Intl.DateTimeFormat("en-US", { timeZone: zoneName, timeZoneName: "shortOffset" }).formatToParts(d);
      const tzPart = parts.find(p => p.type === "timeZoneName")?.value || "";
      const om = tzPart.match(/GMT([+-]\d+)(?::(\d+))?/);
      if (om) {
        const h = parseInt(om[1], 10);
        const extraMin = om[2] ? parseInt(om[2],10)/60 : 0;
        return h >= 0 ? h + extraMin : h - extraMin;
      }
      if (tzPart === "GMT") return 0;
    }
  } catch {}
  return Math.round((firstPt.lon || 0) / 15);
}

// Baute früher einen XContest-Deep-Link zu genau diesem Flug
// (flights/detail:user/datum/zeit) — XContest verlangt dafür aber die
// exakte Startminute, exakt wie XContest selbst sie intern führt. Weder
// der allererste Track-Punkt noch eine eigene Abhebe-Erkennung treffen
// die zuverlässig genug (an echten Flügen beobachtet: mal zu früh, mal
// über 20s zu spät) — und ohne Zeit funktioniert der Deep-Link bei
// XContest gar nicht erst ("Invalid flight ident"). Verlinkt darum
// bewusst nur noch auf die eigene Flugliste, in der sich der Flug (meist
// eh nur einer pro Tag) selbst zuverlässig antippen lässt.
function buildXContestLink(fl) {
  return "https://www.xcontest.org/world/en/my-flights/";
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371.0088;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1))*Math.cos(toRad(lat2))*Math.sin(dLon/2)**2;
  return 2 * R * Math.asin(Math.sqrt(Math.min(1, a)));
}

// Estimates the "free distance via up to 3 turnpoints" metric XContest uses
// for scoring: the longest chronologically-ordered chain of up to 5 points
// (4 legs) found anywhere in the track. Solved via dynamic programming — for
// each additional leg, dp[i] holds the best total distance of a chain ending
// at point i, built from the previous leg's dp array plus the distance to
// every earlier point. The track is subsampled to ~700 points first since
// this is O(n²) per leg and a full-resolution multi-thousand-point track
// would be too slow/memory-heavy to run in the browser.
// Verified against 41 flights with known XContest distances: matches to
// within 0.3 km on 78% of them. The rest (mostly short local/thermal
// flights) likely scored via a different XContest category (e.g. a closed
// triangle) that this doesn't attempt to detect — so this is only ever used
// as an editable suggestion, never as a trusted final value (see
// analyzeIGC below).
// Returns { length, path } — path is the actual sequence of {lat,lon}
// turnpoints (2 to 5 points depending on how many legs won) making up the
// best chain found, reconstructed via backpointers kept alongside the DP
// values. The path is what lets the app draw the route on the map and
// makes it editable (dragging a point re-sums the same haversine legs).
function estimateFreeDistance(track, maxLegs = 4, targetPoints = 700) {
  if (track.length < 2) return { length: 0, path: [] };
  let pts = track;
  if (track.length > targetPoints) {
    const step = track.length / targetPoints;
    pts = [];
    for (let x = 0; x < track.length; x += step) pts.push(track[Math.floor(x)]);
  }
  const n = pts.length;
  const dist = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dkm = haversineKm(pts[i].lat, pts[i].lon, pts[j].lat, pts[j].lon);
      dist[i * n + j] = dkm;
      dist[j * n + i] = dkm;
    }
  }
  let dpPrev = new Float64Array(n);
  let best = 0, bestLeg = 0, bestEnd = 0;
  const backpointers = [];
  for (let leg = 1; leg <= maxLegs; leg++) {
    const dpCur = new Float64Array(n).fill(-Infinity);
    const back = new Int32Array(n).fill(-1);
    for (let i = 1; i < n; i++) {
      let mx = -Infinity, mxJ = -1;
      for (let j = 0; j < i; j++) {
        const v = dpPrev[j] + dist[j * n + i];
        if (v > mx) { mx = v; mxJ = j; }
      }
      dpCur[i] = mx; back[i] = mxJ;
    }
    backpointers.push(back);
    for (let i = 0; i < n; i++) if (dpCur[i] > best) { best = dpCur[i]; bestLeg = leg; bestEnd = i; }
    dpPrev = dpCur;
  }
  const idxChain = [bestEnd];
  let cur = bestEnd;
  for (let leg = bestLeg; leg >= 1; leg--) {
    cur = backpointers[leg - 1][cur];
    idxChain.unshift(cur);
  }
  const path = bestLeg > 0 ? idxChain.map(idx => ({ lat: pts[idx].lat, lon: pts[idx].lon })) : [];
  return { length: +best.toFixed(2), path };
}

// Finds the best-scoring closed triangle in the track: three chronologically
// -ordered turnpoints (i,j,k) where the flight closes the loop directly back
// to turnpoint i's own coordinates (leg3 = k→i) — this is XContest's actual
// triangle model (confirmed against igc-xc-score, a well-known open-source
// reimplementation of XC scoring rules, and cross-checked exactly against a
// real XContest-scored flight, see below): a triangle has 3 turnpoints, not
// 4. Two earlier versions of this function got the "closing gap" (how close
// the ACTUALLY FLOWN track comes back to turnpoint i) wrong in two
// different ways:
//   1. modelled it as a distance to a separately-chosen 4th point instead
//      of a search over the actual later track — chronically under-found
//      real triangles (routinely off by 2× or more);
//   2. modelled it as "closest point AFTER turnpoint k back to turnpoint i
//      specifically" — better, but XContest's own check (igc-xc-score's
//      isTriangleClosed/findClosestPairIn2Segments) is looser: the closest
//      pair between the ENTIRE flown track UP TO turnpoint i and the flown
//      track FROM turnpoint k onward, i.e. turnpoint i itself is also free
//      to shift earlier if that finds a tighter close.
// Both were found and fixed by reverse-engineering a real flight the pilot
// scored 8.77 km/FAI (12.28 points) on XContest: version 1 found only
// ~1-4 km at any sampling resolution, version 2 converged to ~8.34 km
// (~5% under). This version reproduces 8.77 km/12.27 points exactly.
//
// Scoring per XContest's own published rules (xcontest.org/world/en/rules):
//   - the closing gap must be ≤20% of the 3-leg perimeter to count as a
//     triangle at all;
//   - the SCORED distance is (perimeter − gap), not the raw perimeter;
//   - "FAI triangle" requires every leg ≥28% of the perimeter;
//   - a tight closing gap (≤5% of the perimeter) gives a bonus multiplier
//     on top of either category ("closed" triangle):
//     free/closed-free 1.20×/1.40×, FAI/closed-FAI 1.40×/1.60×.
//
// Solved via an exhaustive search over every (i,j,k) triple in a
// downsampled (≤targetPoints) copy of the track, with each candidate's
// closing gap read from a precomputed table: suffixMin[i][k] = the closest
// the track ever comes, at or after k, back to point i; gap[i][k] = the
// running minimum of that over every i' ≤ i (i.e. the closest pair between
// the track-so-far and the track-from-k-on) — both O(targetPoints²) to
// build, reused by every (i,j,k) triple in the O(targetPoints³) search.
// targetPoints=400 keeps that search well under 100ms even on a slow
// device while already matching the real flight above almost exactly, with
// no further per-flight refinement pass needed.
function estimateTriangleDistance(track, targetPoints = 400) {
  if (track.length < 3) return null;
  let pts = track;
  if (track.length > targetPoints) {
    const step = track.length / targetPoints;
    pts = [];
    for (let x = 0; x < track.length; x += step) pts.push(track[Math.floor(x)]);
  }
  const n = pts.length;
  if (n < 3) return null;

  const dist = new Float64Array(n * n);
  for (let a = 0; a < n; a++) {
    for (let b = a + 1; b < n; b++) {
      const dkm = haversineKm(pts[a].lat, pts[a].lon, pts[b].lat, pts[b].lon);
      dist[a * n + b] = dkm;
      dist[b * n + a] = dkm;
    }
  }
  const suffixMin = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    let mn = Infinity;
    for (let p = n - 1; p >= 0; p--) {
      const d = dist[i * n + p];
      if (d < mn) mn = d;
      suffixMin[i * n + p] = mn;
    }
  }
  const gap = new Float64Array(n * n);
  for (let k = 0; k < n; k++) {
    let mn = Infinity;
    for (let i = 0; i < n; i++) {
      const v = suffixMin[i * n + k];
      if (v < mn) mn = v;
      gap[i * n + k] = mn;
    }
  }

  // Bestes flaches Dreieck (nur closing≤20% verlangt, keine Bein-Ratio) und
  // bestes FAI-Dreieck (zusätzlich kürzestes Bein ≥28% des Umfangs) werden
  // unabhängig voneinander mitgeführt — die jeweils gewinnende Form kann
  // sich unterscheiden.
  let bestFlat = null, bestFlatPoints = -1;
  let bestFai = null, bestFaiPoints = -1;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      for (let k = j + 1; k < n; k++) {
        const leg1 = dist[i * n + j], leg2 = dist[j * n + k], leg3 = dist[k * n + i];
        const perimeter = leg1 + leg2 + leg3;
        if (perimeter <= 0) continue;
        const g = gap[i * n + k];
        if (g > 0.20 * perimeter) continue;
        const shortestLeg = Math.min(leg1, leg2, leg3);
        const isFai = shortestLeg >= 0.28 * perimeter;
        const isTight = g <= 0.05 * perimeter;
        const score = perimeter - g;
        const flatPoints = score * (isTight ? 1.40 : 1.20);
        if (flatPoints > bestFlatPoints) { bestFlatPoints = flatPoints; bestFlat = { i, j, k, score, isTight }; }
        if (isFai) {
          const faiPoints = score * (isTight ? 1.60 : 1.40);
          if (faiPoints > bestFaiPoints) { bestFaiPoints = faiPoints; bestFai = { i, j, k, score, isTight }; }
        }
      }
    }
  }
  if (!bestFlat) return null;

  // scale muss auf n (die tatsächliche Länge von pts) statt auf targetPoints
  // gehen — das Downsampling oben trifft targetPoints wegen Fliesskomma-
  // Rundung nicht immer exakt (n kann z.B. targetPoints+1 sein), sonst
  // rechnet sich ein Kandidat-Index nahe n-1 auf einen Track-Index ≥
  // track.length hoch und track[...] wird undefined. clamp ist zusätzliche
  // Absicherung gegen genau dieses Szenario.
  const scale = track.length > targetPoints ? track.length / n : 1;
  const clamp = (idx) => Math.max(0, Math.min(track.length - 1, idx));
  const toResult = (cand, faiFamily) => {
    if (!cand) return null;
    const i = clamp(Math.floor(cand.i * scale)), j = clamp(Math.floor(cand.j * scale)), k = clamp(Math.floor(cand.k * scale));
    const points = +(cand.score * (faiFamily ? (cand.isTight ? 1.60 : 1.40) : (cand.isTight ? 1.40 : 1.20))).toFixed(2);
    // Nur die 3 echten Turnpoints — die Schliessung ist die direkte Strecke
    // vom 3. zurück zum 1. Turnpoint (leg3 = dist(k,i), Teil des oben
    // gescorten Umfangs). Eine frühere Version zeichnete stattdessen einen
    // künstlichen 4. Punkt ein (den nächstgelegenen späteren Trackpunkt zu
    // Turnpoint 1) — das ergab bei manchen Flügen eine irreführende, viel
    // zu "offen" wirkende Karte: die tatsächlich für die Gültigkeitsprüfung
    // (20%-Regel) verwendete Schliessungs-Lücke kann nämlich einen Punkt
    // VOR Turnpoint 1 als engste Annäherung finden (siehe gap-Tabelle
    // oben), der mit dem 4.-Punkt-Modell gar nicht sichtbar war.
    return {
      length: +cand.score.toFixed(2), points,
      path: [track[i], track[j], track[k]].map(p => ({ lat: p.lat, lon: p.lon })),
    };
  };
  const flach = toResult(bestFlat, false);
  const fai = toResult(bestFai, true);
  // The overall best (used to auto-classify Routenart on import) is
  // whichever of the two categories scores more points for this flight —
  // matching how XContest itself picks the best-scoring category.
  const overallIsFai = fai && fai.points >= flach.points;
  const overall = overallIsFai ? fai : flach;
  return { length: overall.length, points: overall.points, category: overallIsFai ? "fai" : "flach", path: overall.path, flach, fai };
}

function analyzeIGC(track, tzOffsetHours, dateStr) {
  const tz = tzOffsetHours != null ? tzOffsetHours : estimateTzOffset(track[0], dateStr);
  if (!track.length) return {};
  const alts = track.map(p=>p.gpsAlt);
  const maxAlt = Math.max(...alts), minAlt = Math.min(...alts);
  const startAlt = track[0].gpsAlt, endAlt = track[track.length-1].gpsAlt;
  const startPt = track[0], endPt = track[track.length-1];
  // Max.Steigen / Max.Sinken: take the raw second-to-second climb rate and
  // smooth it with a simple moving average over the last 30 samples (~30s),
  // then take the best/worst smoothed value found anywhere in the flight.
  // Uses barometric altitude (pAlt) rather than GPS altitude — baro is far
  // less noisy second-to-second, which is what makes the 30-sample average
  // land on the instrument's own reading instead of a GPS-noise-inflated
  // one. Verified against 4 flights' known Max.Steigen/Max.Sinken values
  // (XC Tracer / XContest): exact match (to 0.1 m/s) on all 4, vs. the
  // previous GPS-altitude/endpoint-window approach which was off by
  // 0.1–0.4 m/s on the same flights. Falls back to GPS altitude for loggers
  // without a pressure sensor (pAlt missing on every point).
  const VARIO_SMA_SAMPLES = 30;
  const hasBaro = track.some(p => p.pAlt != null);
  const altKey = hasBaro ? "pAlt" : "gpsAlt";
  let maxClimb = -Infinity, maxSinkRate = Infinity;
  {
    let sum = 0;
    const buf = [];
    for (let i=1; i<track.length; i++) {
      const a = track[i-1][altKey], b = track[i][altKey];
      if (a==null || b==null) continue;
      const dt = track[i].timeSec - track[i-1].timeSec;
      if (dt <= 0) continue;
      const rate = (b - a) / dt;
      buf.push(rate);
      sum += rate;
      if (buf.length > VARIO_SMA_SAMPLES) sum -= buf.shift();
      const avg = sum / buf.length;
      if (avg > maxClimb) maxClimb = avg;
      if (avg < maxSinkRate) maxSinkRate = avg;
    }
  }
  maxClimb = isFinite(maxClimb) ? +maxClimb.toFixed(1) : 0;
  maxSinkRate = isFinite(maxSinkRate) ? +maxSinkRate.toFixed(1) : 0;
  // Thermal count (separate from the climb/sink rate calc above) — counts
  // sustained climb segments using a simple threshold-crossing detector.
  const thermals=[]; let inT=false, tStart=null;
  for(let i=1;i<track.length;i++){
    const rate=(track[i].gpsAlt-track[i-1].gpsAlt)/(track[i].timeSec-track[i-1].timeSec||1);
    if(rate>0.5&&!inT){inT=true;tStart=i;}
    else if(rate<=0.5&&inT){inT=false;if(tStart)thermals.push({start:tStart,end:i});}
  }
  // Total height gain ("Höhengewinn"): sum of every positive altitude step
  // across the whole track, not just within detected thermals — this is
  // the standard "total climb" metric (matches what tools like XCSoar/
  // SeeYou report), so a flight with several separate climbs adds them
  // all up rather than only counting the single best one.
  let totalGain = 0;
  for (let i=1;i<track.length;i++) {
    const diff = track[i].gpsAlt - track[i-1].gpsAlt;
    if (diff > 0) totalGain += diff;
  }
  // Startzeit/Landezeit include seconds (HH:MM:SS), and Dauer is derived
  // from those two strings via the same formula used for manually-entered
  // flights — rather than independently from the raw track timestamps —
  // so it stays consistent if either time is edited by hand afterwards.
  const fmtClock = (sec) => {
    // Applying the offset here (not to the underlying timeSec/durationSec)
    // keeps duration math simple and correct regardless of timezone, since
    // a constant offset cancels out in any time difference — only the
    // displayed clock time needs to shift to local time.
    const local = ((sec + tz*3600) % 86400 + 86400) % 86400;
    const h = Math.floor(local/3600), m = Math.floor((local%3600)/60), s = Math.floor(local%60);
    return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
  };
  const startTime = fmtClock(track[0].timeSec);
  const endTime = fmtClock(track[track.length-1].timeSec);
  let durationSec = track[track.length-1].timeSec - track[0].timeSec;
  if (durationSec < 0) durationSec += 24*3600; // landing past midnight
  const durH = Math.floor(durationSec/3600), durM = Math.floor((durationSec%3600)/60), durS = durationSec%60;
  const durationStr = `${durH}h ${String(durM).padStart(2,"0")}m`;
  // H.Diff. is computed from Start-/Landeplatz-Höhe (same as the manual-
  // entry formula). Distanz (distEstimate) is only ever used to pre-fill the
  // Distanz field as an editable suggestion when it's still empty — never
  // written to totalDist directly, since both the free-distance and the
  // triangle estimate are approximations (see estimateFreeDistance and
  // estimateTriangleDistance above), not trusted final values. Whichever of
  // the two scores more points (free distance always 1.0×/km, triangle per
  // its own multiplier) wins, matching how XContest itself picks the best
  // category for a flight. Ø Speed only gets filled in once a real
  // (confirmed) distance exists (via saveComputedField, same as for any
  // other flight).
  const hDiff = Math.abs(startAlt - endAlt);
  const freeDist = estimateFreeDistance(track);
  const triangle = estimateTriangleDistance(track);
  const isTriangle = triangle && triangle.points > freeDist.length;
  const distEstimate = isTriangle ? triangle.length : freeDist.length;
  const routeType = isTriangle ? (triangle.category === "fai" ? "FAI-Dreieck" : "Flaches Dreieck") : "Freie Strecke";
  const routePath = isTriangle ? triangle.path : freeDist.path;
  return { maxAlt, minAlt, startAlt, endAlt, startPt, endPt, durationSec, durationStr, startTime, endTime,
    thermalCount: thermals.length, maxClimb, maxSinkRate, totalGain: Math.round(totalGain), hDiff, distEstimate, routeType, routePath };
}

// ── FlightMap ──────────────────────────────────────────────────────────────
// Builds a minimal valid GPX 1.1 track file from a flight's IGC track
// points, so it can be opened in an external map viewer (gpx.studio) that
// renders real map tiles reliably instead of our own hand-drawn canvas tiles.
function buildGpxFromFlight(flight) {
  const track = flight?.track || [];
  if (!track.length) return null;
  const points = track.map(p => {
    const h = Math.floor(p.timeSec/3600)%24, m = Math.floor((p.timeSec%3600)/60), s = p.timeSec%60;
    const timeStr = `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}Z`;
    return `<trkpt lat="${p.lat}" lon="${p.lon}"><ele>${p.gpsAlt}</ele><time>1970-01-01T${timeStr}</time></trkpt>`;
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="meinflugApp" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><name>${flight?.name || "Flug"}</name><trkseg>${points}</trkseg></trk>
</gpx>`;
}

// Parses a GPX file's <trkpt> elements into a simple {lat, lon, ele, timeSec}
// track — used for imported "Hike"-Strecken (the hike up to launch, kept as
// its own separate track from the flight's own IGC-derived track). Basic
// regex extraction rather than full XML parsing, matching the style already
// used elsewhere in this file (parseIGC etc.) and keeping this dependency-
// free for a browser-only environment.
function parseGpxTrack(text) {
  const points = [];
  const trkptRe = /<trkpt\b[^>]*\blat="(-?[\d.]+)"[^>]*\blon="(-?[\d.]+)"[^>]*>([\s\S]*?)<\/trkpt>/gi;
  let m;
  while ((m = trkptRe.exec(text))) {
    const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
    if (isNaN(lat) || isNaN(lon)) continue;
    const inner = m[3];
    const eleMatch = inner.match(/<ele>([\d.-]+)<\/ele>/i);
    const timeMatch = inner.match(/<time>([^<]+)<\/time>/i);
    let timeSec = null;
    if (timeMatch) {
      const d = new Date(timeMatch[1]);
      if (!isNaN(d.getTime())) timeSec = d.getUTCHours()*3600 + d.getUTCMinutes()*60 + d.getUTCSeconds();
    }
    points.push({ lat, lon, ele: eleMatch ? parseFloat(eleMatch[1]) : null, timeSec });
  }
  // Fallback for GPX route files (<rtept> instead of <trkpt>) — hiking apps
  // sometimes export a planned route rather than a recorded track.
  if (!points.length) {
    const rteptRe = /<rtept\b[^>]*\blat="(-?[\d.]+)"[^>]*\blon="(-?[\d.]+)"[^>]*>([\s\S]*?)<\/rtept>/gi;
    while ((m = rteptRe.exec(text))) {
      const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
      if (isNaN(lat) || isNaN(lon)) continue;
      const eleMatch = m[3].match(/<ele>([\d.-]+)<\/ele>/i);
      points.push({ lat, lon, ele: eleMatch ? parseFloat(eleMatch[1]) : null, timeSec: null });
    }
  }
  const nameMatch = text.match(/<(?:trk|rte)>\s*<name>([^<]*)<\/name>/i);
  return { points, name: nameMatch ? nameMatch[1].trim() : "" };
}

// Exports a flight's stored Hike-GPX track (separate from the flight's own
// track — see parseGpxTrack above) back out as a .gpx file, mirroring
// buildGpxFromFlight's structure.
function buildHikeGpxFromFlight(flight) {
  const track = flight?.hikeTrack || [];
  if (!track.length) return null;
  const points = track.map(p => {
    let timeTag = "";
    if (p.timeSec != null) {
      const h = Math.floor(p.timeSec/3600)%24, m = Math.floor((p.timeSec%3600)/60), s = p.timeSec%60;
      timeTag = `<time>1970-01-01T${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}Z</time>`;
    }
    return `<trkpt lat="${p.lat}" lon="${p.lon}">${p.ele!=null?`<ele>${p.ele}</ele>`:""}${timeTag}</trkpt>`;
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="meinflugApp" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><name>${flight?.name || "Hike"} (Hike)</name><trkseg>${points}</trkseg></trk>
</gpx>`;
}

// ── WorldMapView ───────────────────────────────────────────────────────────
// Shows Startplatz/Landeplatz markers across all (or just the currently
// multi-selected) flights, rendered with the MapTiler SDK (loaded via CDN
// in flugbuch.html) — same approach as meintauchbuch's MiniMap component,
// using the OUTDOOR (terrain/relief) style with German-language labels.
// Separate from FlightMap's own custom canvas renderer used in the flight
// detail view, which stays exactly as it was (it needs the height-profile
// zoom sync, which this map has no equivalent of).
const MAPTILER_API_KEY = "HFElbKEufz9KOHI4w2jB";

// Stylised paraglider wing icon (top-down view, transparent background,
// user-provided photo/render) used as the profile-sync reference marker in
// the flight-detail map — replaces the plain red dot, and rotates to face
// the actual flight direction at that point in the track.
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
{ id: "v3", label: "Artik", type: "image", dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABdCAYAAAAiw23qAAAvcklEQVR42u19a5Adx3Xed073zNx7973YxZOESFikSYKUTYmWacmSQEeKIitSrEoBqahc5UrsyOVKqhLnWeWojEXFSSpOVBUnluPITlxOKrYLsGXLdhy9Yi5tPSKJlCVRBAkIfAIkHgtgsa/7mJnukx/dPdNzd/EgBdJycrsKhd29986d6fn6nPN955weYDReziAASmuNPXv2fJSZDTPb6enpX2VmAFD+PaMxGq/KUABw6623/rRSSgAYACURyfbt23+WiKr3jMZo3OzBAOgd73jHbVmW9T34rP9Xpmlq77333ru8BeTRdI3GTbd+RIS5ubn/CEAAFP7/6uepqalfH1nB0Xi1Yj+8973vnUnT9GJk+QIALQCbZdnGD/3QD+2JPzMao3EzhgaAnTt3/igzC4AyAl9lBYlI5ufn/278mdEYjZsS/zEzJicnf9dbu2ILAJYAbKfT+WPPiEdx4GjcPPf7oQ99aCrLsouRyx0GoAUgaZpuvO1tb9sVEZfRGI1vj3wAwF133fUurXWQXuQq/0pmll27dn0g/uxoXFtaGI0bsIAXL158izEG3tJdbYi1Fr1e7+0jIjIC4M0alpkxGAx+QESuByoCgKIovl8pBW8tR2M0vj3r92u/9mutLMtOezd7LRdsAUir1Vr+4Ac/ODOygqNxUzzEm970pruSJLkW8Bog1FrLvn37Hhh5mZELvikW8OzZs3cYY/gGXaqx1mIwGNwzmuMRAG8KAIuiuMdaC2/hrh80OiJy92j6RgD89hFIhKIo7ni5nyuK4g6fFx6NEQBfOQMmIpRlue9lEAryVvA2nxEZMeERAF+x+7XGGGWMeTkFBg51xuz6+Z//+bZ32yNTOBqvLP774Ac/OJNl2WVcPQW3pRSTJEnvwQcf3DNa6NcefyErNkTEW5QFAhb8X4/R4uITlaU5EH/gwHHBsWPRHw5e9zs+9tln+EPv3Gff8YvH5wCZUEwvB7jCjJbkGzvl6MFz/lhbHMCd0+L8O+hA84yxOPTOpaX9cvDgwUCCJHwV0Y0Ro+/oVf6dA6oFwrH9hIMAPJgW/e04sPiIxRGEVMRrOOl73gC8+HVv2W7UkhkACtj5DuDcn7yq8xbu4dGDvDh/oQLyIoADB/YLcFDcIl0QIpL/bwFYAQz7qQbXIpaWHpGDh2BvDFTaH6sYB8D9/sq8MWvj+fIJIfRmSfMOs34eJr8MlUzfZkGTyC+LTpK9VvSUlBtCZY+MDGBMD2xyWBkAdgBlcogYQAbOh1ohxSwXlov5rz25/AMiIgBR7YV5ExSIGCIWEAgR0f47Zx/bs2PsRREmVi0RlQHUApQGqQysMyGeIjEb58QOljidBvQEIFixMjgn6OTt9gykNW2U4Wdta65I0x1UjG0/PwZ0AawRaY/B8gbuAQgA4dhBwvw9VAMVFliQPw+L+qoAUA4fZiw4oC1iEQ899IjBVQFGADRE8vF+/8pc3j2+W/oXxzBYub0sN8ZssbGHbL7Nlv3tIJmTwRVSWt9qi1wDZkorScQUSDQhSwDYEkICJgYkB4EgoiBSwto+iBIQt0BQsGYdxNr9TgmM2XCf4xaINEQGEGtAnIFJQ8RApARxAgIDsLBiQaTc5YmBQECUAGIhkoMgACXuZSkAFCCkELKAlBAxYJVAkYbA+EkiGHEAJ1YQaHT7OQQJWGUoynIVqpVDzAWQXqdkAmLKUyrbllvYF3U2dYmYz6r2rktEYxfU5L0rrdb0CpFavnYtBSCHwYsH3sEHcABwFtS+mpaTbo5lAy0uLvDS0hE5dGgr2SGDSH+ij/6cLP/Z3v6Vp2+T/OKdMrg8Y8v1fXZwcYIovQ2k5lJl0kQZaLZgFLC2AECwxqIs+yBSKIwCRGDKDVhJQXoSsLm1Zl2gOlB6DiLrYso1sBp3v9semeIiWE+B1QwAgzI/C1ITUGoaRIQyPwdwy72HFEyxDIEAPKmIFMRswNoCrCZBLBAbANpx1s92nU9UDuDAhoUUQmoKIILYLsR0wXoGIA2x6xCzBqWmBNyCmFWIWQNxG6wmYMpVErvmAM3jDLtBsF1onYK4BcUFFBsIFBKdgsgAzABplIZhSaPXt7Dczlknq1L0nqLW3IZFdilNp15CNv1MMnHLBUuzJ8Znv+csgMtESrYC6dGjUAfnDxOW9gsO3jxQ0isH3TFeXPwoPfTQI03bzxnE9G9ZP//Ju8r1p++33Uv3GrNyt+mv3ArTnWnpMks1wKxAsDDoAHoKJTIMrjwFW3QFnAixtmJyECuAW4BYEhm4m0FtFslBMgAoJeIOxPYAyQF2bo5sHyIDgDMQZRDJIbZfWTsRA9geQBpEqQOa7QOk/N8IYnOnoVDimIUYQEqAUhC5zJyIBUh5wAkEBSAKRBog4y0hu+uAgGBgoQG46ycyENH+89a5UkrdeUgJSAniDAJnkUkMQImAEsD2BWQElAIgEemDxAIgCJggPWJiJhIQEdqZctZat8EoISKwwljdsBDVvsLJxFmdjj9H2fTzur3jeGti33E9/ZYnOBk/J+XG5tjz4cMKBxYsQPJKXTe9POAdZhw7TnTomInAmKL45vesnv36D0r/wlsH62duR37lu1M1GMuyNog0SrQgyR6InoblcavHXmc5nQU4AakJUp15DM4v0saJf0tMRCCub3jociQA4uMvYu/QpYrHnNhm60si8u/3l0kCkeiCiQCR6HVExwyvN3937rw+JjFDrK2oAJHyMaDjK8wKAobY3H2eGEQJrM1dQMYEosxb+C6INIgzEGcw5RUQCOQtcllcAlCCeAxKz8LkSwAKME+AkimY/DwgFqynQJzA5JdBnIC5Ayu5WDuA4sRaa9C69QOSzL4ZZuMMTP8swa4rLlfBxVko9MBUAqaLQQF0c15VWes53dl7SrV3P67G93ymPfvQk0TJ5TjulIcP61cCxhtS9kWOMtGhGHQzWP3Dt1068+T7pH/27WzX7+zwOqztoRysI8ccsn0/ZfX4HZb1GEh1SEgzuRCYXDwEQAyIFEz3Oax+45+AbRcgBRHjLQhBrGu/JUoDAfGxUQqREvAgJcq89fGnSZmzJlJ6AGtnYcLrUABJBdIQx0n1O/vviwBHMQCdFbc2ijjYL4xwDFYgMKwtPUkhZ81s6WJJcgATMMRsOIByBuIxlMVlEAmI21B6G8r8AoABiMeQpHtQ5C9BbBespqBbt6LoPQOxfah0N3Qyg0HvKRAS6NbrANtHMTgNnewEqzYKyTG5/8Pg9s6wht3tkFLI5iJmILZ/FmXvLCtZZZW/AFn9ChKlsFG2UWD8omrteEp15j/dmr73U8nUA1+JXbLIUXWjseM1AShHjyo65ICndAvl6m+/BReO/8SZ8y+9s1eu3bo7vYyy30MvL4VVYgCQEaKJew5TNvdmsmXpkWYja1QnBgQAK43V4z8Hc+nzUNkOWNsHbA/EYyDSsGYDgAXraYgtALsGIQ1WMy6Gsn0ACqynYc0aSHIIGKSmIHYdkAIEAngMIrlz04B3uwBk4MGlnesKACeGgCJAszeqUl0DM8MGCwjyhEEAD0rndpU7b8+SiVOINRApKsAJCGJ6HpApiDswxRUHQErByTYHSBm42C/diXJwHiIbYJ6Ezm5BMTgDsevgZB5JugN59xQAA53dDmZC3j0F1nPQ7b0o1r8JmroPU/f8DKxxrpiInAV3ptyfu+NOpCD9lx6W/jO/LCxGaQ1KU4U062Ct7IDV+J9Nzu9bxM43/ibwfY8G4N0IEPVVY7xjh5gOHTIiorDxuz96+uQ3/t6nF//nA0+vlPjU04L33XLFHnz9wPaMYtYpE7G25Tpat/5NZNveDDPogpgjFzckW4iF0m0MLn4exeUvQyeTLpgXC0EPzGMuFrJdQAikxiHoQuwaAAbpCUg+ANAFKAGpccD2INKHQEGpNoz0gMpiOsvjFgS5OBC25uZEziqK77isXC7hRmVHb9wbi8x5crnOeqdrZOwcuyZPDNx69q5PCIB1sW34FltCTN9/0kJsDxaJ/2wf1myA9TiKy19GfvlRpNsehCl67v6Q80rw3+HNIokBtXc+BOmdQ/HS78GondIt1uxGf0MS6qpvrq/e//wLg/v3T5/86dfvXPyqbPz+x9B531EiWh42ZNcFoMhhJiILwMiVT7/7+KP/6l/+yfOX3vTF59fx5KVE1s2k2T/b5/fuE85txswGRC3nUjqvQ2f3B2DLwoMv3ASCL2evfyaGyAD5+c9BgV0gz+MgO3A3nVsgToGSvLXpwErhIz4GcxuGtJc9GMRthB4gJgZR22t17hPEqTt25S41yJpgu/x71RAoVJV9c4UtDIJ1t5qCW2YfMsRQoqHUcAxiBsgOYZrddTSASk29UWqIC6x7leCJj4k+Zd2iIwEJ3M/i3+uJV/iu/tlPI5l5oyM81QKgKOSAn19ATInW7vegWP4y2A4IelYZW4LTGexordj/8GTL/mrP6PvmXnzjW/de+uX7tx//GVn5/Y9g8n3/mYgGIgcV0TFzzWIEkaOK6Ii9IjJbPPuLv/rY1z7xyQ//7xff9NFHy/LEyoQdG2vTto7on7iry+NaYHkKDA3WU4AotHa8G5zNOObmLd7WJUkC4hTFygnY7hmQzhwr5KyeANZOPwuTwgnIrxcCgyh1bkMIBOW1ufo2EGsf11HtYonq4xHXr1MMwmANxWt9qImQd0/u3dw8XnBd4ftQ/xziR/cWCsjxc8Pg+Bjg2hoF1w+FCuFofgf8p8NrQs7yUdS+IjBunkiquJlUCrN+CsWVx8EqrQyE94CbLLRICcqmkW1/O0x+xS0NAgrRuKUN/sl7jNbZNL6xMmN/4TFlfvqPL+z9pcUv/8KFE7/wOVn90tuJjhk5DK7TqEMAfPjhhzXRIXP58gv34cl//ehg+fM//u+/0rPPb4zZHROZnm4zG9F407zgB3YadE0LWo9BSIOoDW7tQjb3FqeL0Y1krCzKS4/66WMHKk6cZfQxmAOIBwRp97fqBjFI/E0nD4gAEOLGDXO0jCtbR1SvdAo3idxKd99BtVMk9u+XajEFMNWEerPlqFMKXL1O1e/spRIHMLCKwMoAtF9k5GMyVQnfFK6dhhZGZcHce2O2TxKfI1UWU4lFcfFzzoJfh48SMWAM0rm3AOkUxHTdnNgeukbjjVNXsH8yR0sx755sqz7G5b98w5b/9dGTD5QvffyRKy98/MN0RFkikhiEHCzfQw89VF65+NV30tlfWeysff72PzpF5bfWZ3muw0xEaCdtdBTj3XsNElIu7uIUTAoQQE3eBW7tcvEJ4brWr+y+gHLlCbBuN1dfsBaRPYvsWjOWoiGPSYhAFQFui/cEYIKGvwVDlgabyBMq+FD0ncMuLHjN+Hfv5ilYS9SuP7KQFSGqrL+uwGahnFKA2kKCdPS9XMXbDogqWgzKLzB/rXoM5epTMN3T7juiMGmrOFVsCc62Q0/dA5iuj5lzGBG0MMBf2rWKwhgICCkL7ZlM9R+dmTGfO3XGTnU/8y9WX/hvvyUi41ggCiBkEWGiQ3YweH6/Pfs7v4nlx2bXS22+dGlaK6WRaY1UKbDOcNtkgTfMGvSNgiLtQ0g3AensA/7Cr1P+JgAxY/DiJyDFZWfZqgQUItsjkYvDFrGRNN1fgIzEt38LN7nVuRG2eG2r32tAydB7qjUdvm+TW4/OSSILG0AiAcTs2ajTqhxgtI/1/JxQUh2XvIsOMSGRjqJJ8uBErZ9COYsIciJ9sYrBhc9UrPf6TIuQTN0PqeJjgMmiayzeONPF7lYffUOw4XpYq89cmOe1y+eLiY0//Rsrz/zKf8eCCI4dYhEhxrFDJCK8evI3fiPrPTFXSFKuly11pttCO1HQrKGVAqDxhtkCU1pgvJVy6acc3NmDZOpeiCk2s91h66cSlBvPIb/0ObBqORbXABV88CxDGnEI/mULAHohq4rRpMFchewWTFZqCycSxUyCIY+6pWq1+Whb/ZWH4kgv7xAaLrM6DZfBqKM8omoRSRVLBrIkkZ7J9XLw4YdQsNAKIuKJh6oIT4gdSbWQLz0M030BUPrajN/rsnr6PnB7N2Bzb0AYVgjTSYn7prsYWHe2RoBUCU6uZbhYjicrFy8U4/3HfmTl2f/xMTr022ZxcUExHTpmLjz5S/90yj7xhrWelC1mvdRPsFKkSBW55Dw59vX6yZBc58q9iJTQM/d5V3q96nP32XzpC0C56o2C+FjHwFaamxeA42A4FnyDkl3FQhYUpaDF647VbRMCiXUxYwXSyIrRkIVqAEquoZ7S0J9UDOsoTosAF8erleCtGqTD/RN/LI6sXUxuwiGCXidNJi/i2a2PHRshv63CABCD8ivIL3zeKRdyHcnJluB0CnrbA7C2qAV8rzjsn8qhgyQkAgXBSp5gqa+hkzS5cvlCOV58/SdWXvrsDz/00JGS19a+tV/3T3x4bW3ZglgpJnx9uYMNo6C5Bk2qDPaOGRgxYCgnLFsDJJPQU3f7qhDaSlOMbpyG5Ksol58A+0xG/bqtshpCACFodoEjGg8gdgDzaSCn1YXsw3DMJohD7802i4b0u8iFxnk7iuMiGo4sq9cEscWKSAA1ZRmOiQPFVnvIbUMqtk6wfq6UB7GNCJq3akI1cQsnzgwKc8zKn4utyA5gQSpDeeUJSL7uXfb1rKAgmbkf0OOR12AYy9gzlqPNBtYxODABfUs4sZZCs0A4o3z1eSmW/vTfiMgY98/8r3/QkQsdY5UoIhpYhSeW21BEUERgBowozKU97GoXKE3QoCzEDKDGbodq7fBqP13T+jElKFdPQPIlgDVstc0e1xkTf3NESr9yvfIlJor5XcqMIktlw6qugO9+t5UQHJMGqcXhqBCx1uKkKd0N3ZJhYXmzeieRxWnGkeKvp7ZY3BQlvARTx7Ic3eSYEcfxol+A5NMW1VxS7XLFW0txi0vIf7crboDkl1CsHPdu+DrJM1tAt/eAx/f5NKMLDQoh7GkJdrQLGB/nhvP62qUOcstgEtXtGzulzt27cvrYP2a78dwHuxtdIdJKEbBaKpwbuGqQnmEsDwjGWLx1bh0ZC0zIvcLCwkBP3OXkk+uZbk//iytfRxWxiHGuM6xKMZXbrEuCaCiHS1GOlmrrCRPx5vgG1JkXDDFqumpGYuvoYZie0JBwC4rIyBBfrmO04PokIhGIpBovLwlVAKWGxQ5LpI4BKSJt7vOBsAR5J+S3tbec4qwqMSxMNRvF8td8JoS21ANrS28BVtCT91XegkjBWMGELvA9Uz10S2+jCcgUcLqncClX0CQQTnhj9ZKY5W/+pOb+mY71zEmxxZUeY6nHmE0HuGPKYE+7wD0zgjdMd9E1Gkwuh+mKLw1U5/YbaPsSx87yZZRrJ0Cs3cITEwFFXAwZLJI1gAqlRaHYk2qw+uJN8TbSTXoU3w25ZEdEIksn1sdsaABXNmUwaAhCqLMnNGwsabPOT1SnyYJ7lZpIudjJeJcv/pzEny/VRRGRHheyIVWKU8Ii1P536/HoY0CxXlfkiLC5n0n8HKoWzNq3IPllcLJtU4V1yBfHSoAavx0FZ76sTYHJoG81/vKuNZxcFZxc76BXEgaWkJcpLg4U5lMBQai0APVO79KQQsixABhhjGvBP7r3Mu6YzDGbClLqw4pGr8gh3PZVxS0Ya5BM3YFk4s7I/W5hPXwJFasMvdWvQXovgrN5/34DKxYC5eOUMrIvpXcVnnOENosA6Eg8dfNvKwdKUrtc8bS6kjCkFsIFDJKmrCiItUSqFwDREJ2QLXgJ+Rs69Io4VlpzEuvFYd5UFkaVlCWV6C5x2VhgwFKL2kEhUF68tj50cQtAosWoIPChTSX1GF98oGEH51CufQvZ3DzEXL0FhkCAtVDtWwDuwPafBacJyPRRssZc0sc/v6/AUm8Vp7sJnlrV+LNLCfolNcR8KTdEl5YpVY59GRHM6A28ZWYVuVXIzSQGeh7c3gM1NYmkvRui21Ct3YBqQbX3gLjtSqZ8liLQfwo1fOwCUbE5+mc/CUbprQbVTJXipLv7rARXESyClF6rIk+CDfxdRL1DbpQREHvNEqAavJuzt025pWnbhkWgOnbcCnzujZaiGkN4GYbizEcUN1YWDZULdqX6sRUzVeAPMEhKb+XruI6qukm/oVfIIlXz4oikW9iJf2+OwdIisvm31AQlKA4Sx84ESA5OZtG6/RDyC4sgIZjeacDmGBQrINvDrqSHW2cYb5tlrO/NYISQG67uuUCRXt2w2D7NyAfrgBoDOq9HPn4n0ok7wWOvg87mQHrSFeiSN9x+gsTAVwgzYAuILdwpll2fBLcoiytQYAwuPwa7dhJKT1Rs17keM5TDDCTEOhBG4GzaqbKGgEj1XqpskWmk38JJSyOjEitiW+Q7KHJRIcUWOnuinK5UeePaGtWpwWEKU4vE4Vys2Eb2RoLFrkSdICkRhBhWAiBdvlts6a2+/04pfa42SCTWpSOJQZ40uPgQ1SKHWDBrlFceR770FaRzb3SlZ5SCmKpQIyb0IkA2+71IZ7/X4dr0YMsN2PwyZHARZfc0+t0XYXpnwINzUHYdxsLrv86y63yQw2IMya4fQWvnO5GM76utfFnC5isw/Wdgi2WX/8uXIbaEzS8C1sCUqyDThwhg8wtg1YHJVwDpgXkSZX4eTADraZDKYKV0kRcxRAoIDBjO+sK6ngYnw1g/8VxVoQSx2N0gGxUIBN3P1apQdANrSNkhwyQNYydXoU1yNZoiBOFmL5/44gjBcCqShlLvkVUNcRkFyZorPZWCkAyviRJVYHGOhl0xa6iGCRKMmFoTFOssJGkfzZZekVCecAigvDUUAyaN/unfRv/sxwEeg852QKQL0rPgZMrdl3QWYA3WHZAed2nZZBzMbXA6A9WeA9GdyCrp0KDsnYFZOY7iyldhVp6Aki56gwy6Pb4Nnbv/GfT0PTAb59G/8AjM+inY3ksOdMWaW1FmDYwOrF0F85jvr0h9R1sP0NNAuQzoCZC1IOmB1BhYaTDEVboY8hbC+FROEaXcAEIBSFox5NrqORlGBZcrwSKq6IbahpwCGJ9eDZAxXpilawrMJBxpbEEOHE75bZU/dsB3PjeEm1Q52LjYIEhITcduayFaiiiVyN5VSiVE14I/eysd5Ky6Ow9eskEFXq7kK0cDlPcSUvWjCKwr45cSdv15CI3B9M5CBi9Cku0gKQCzCqS3QPKzoGTGx5U5ONkGwQCczAGswNkcKJkBt7aDsx1Q7V1I97wHrVveg3L9NAbP/TrkpS9B3/LAP4RVY1j5xhHYtROAWXfmnNiXROmoV0GD7aQDnmT+Jmew1oBJQThzgb2vJia/EkUKkBRgsF+BBkwEKzW7Da6IydTSQRU816QkWBgRC/aBvQtRSm8pfaAtBhCuWDKGFTtp+pNaYJBrlI42SmCiPKFPoQk3agW3piqxVeZaxhCuRWkJ8SDV8ayvR5TAckMdJMhnkKhuFa0YslvIIUccrGOoKhIZeAOg/CQGFm6d69XjACdAMgZKJkCm64RtnUFsClYdiFlzFrhcdl19+WVI2YUlcuSUXeEK9CS4tRNq4k6kc2/F+D0fhkn/E3SRbxS9U/8uoeIiWHcA7f1zpNBaACyuGgKeUIAUYAtApZWc4lZT4b7QSgXABph8is0F7S6WC+3eqDRB9rqei11qNh1MC3n9UKqGoyA11CKwNDIMIsOsTqrzCAI0iVy3SSZmytKsQGzMWVWWtQWgayXPAdgGyaOSkEy0OHzBawXQKC1JHBEub/EEft5CkUPuXbxyoQpKFxsTV5XVRHEluPYSlyc9UkAk3P++e92WECte5M8BboOsBVPLva592lBCsawFmcuwaxdgV76GwYu/h3TnezG59wPQxflFy2YFSCa91bCRy/BAhHUXIMY3XbskdGCqTvpwDUZkrYuNvD0hirIcMStDTTbcRXNdfQwFQRHFNiGdZCupw8UsaIjRTWFYGuy24sdCdUHDEG2NIz4aKgDbqjqBEOvvW0lQcUoj1C0i6imhOq9dZUUi4TjIKhSz3iBJ1RXbEhY6Df/um7oEYLhyKxELhvYzE3uNosqkkJSedCm3c4QPXQQFiFqeeLrzE+vIi5X1JpBtKB7xHo0SkEoAZiiUYs99gtZRXmYrNidWQ7KFRBMTRFsg3hyqUfpEzu1RHBBX7C1YnRCDeSWdqGJoVaK9AiqiDrXIOUqcwTCb9p2QqBRApFkBIxKl2GIad5Vsx9Wcr1wjRULDVTag6Ct9UWyI5yKNkBq21Fs479alIhURS0b0uzSLCyTq8iMPVseAm/EgVfc1aJGOHXMAUahZlCIiQhbgxO34QBqwtvIfqM6pjO6xrbM0CB2IpdPmdIpy9YRmED3SarWGy01Q10XZLRQw70IqWcKThpAUD726toxiIRtJIqZynRRV0EhQ8OOqjSGLJjE7CP241fGl4SAxZBGp0ZEnm20bNSsOQxVJnHPeBJaKrW7FmYfojlCUlw0NT/BxWiAx0QINQrWVqoDW734ZaYKoF3HcwwJVAR7emjnLaOoUnfdawYBIyDOLiX4uASSREdK+DCtxn/GSV2j2qkXzIe/SKPm3kjABSl9gPbb3C6zHtiilasZD5C1KOFDVNC5FlT6qgWHrFefZIALzq2r9uLrYYEUDEwuBuHPPUiXfKbjxaqVLlDu1dX41stZxkas0HGkMJlw3/zvcsNMsXkCDzTaqsNBkvLH1o6h20QGCq063ytYHguXbBapOOK/r1Yw/qvWrXHqIwXzLQ8W0k0qNcPIMKlXBGZUChKS2WpQAyKOFVriwSfI69VcthNhQyKY8sl/oVqcanM1/ndO5BxZ7pm1JhDdzvziOsn5KpHKpbsWZKt9Ys0IbFRHUWY9YVgisrpaG42pmGrKAVJGczc6Qr5IFlKEeZBtZ5xvwua+oq5+a8V9NTaqek03FstWTX0OjlPUxWOyFTKNMSxCzXqkIiQs5bbSgw33iKn8fYkXy3kZIe2Lo43uIK1AImzH5IgaRAsLsMyM+nJIcgPYFDeF+2Vo4p6vMmhQAjYM7r/sUtyfvfqxUMydaLb0pf1Wxw+rWSRSP2Hr7i3jbjEAmiIdKwW2UgjI+QOWhGyC1y/DWtLJhInVd2ybn5uvjhBrZkSa52Ow6ZUstjq4Bz63yv9LsCm70Gcfn4Sudq+1FfDNWI1blZm0j1TstOJlH1fMV1IKqcDfIX2VV+RLIAHxTlvgMCUUidJ0TDpbOV4eTrrNNpHzDvgasqUKZsLsDbNGwhLUmisotS52JEiaoDdPptV73zs8yEeVpZ+8fttoTkKskUCUWSsNNCmp9+J/I98dyTT4EnvpzoyZPYmFWJLKYUrmXKmkfAEwxedlMCVz1iB0q07cN2ZhgmzGiNEnJtSO4q9X80FBF4JbRX5Rxls0Fu7I5sxx/qoqfiKKgnqIenJBO4wZ4qzCjYrG2asCXYBCquDHIOL6sjZIqzeoWTul2kxAv41RuO/o/yEnR9Wxu8Sxtp50C6bYvdNT8s+7BttN3/0G/nIQtt3LDUbcCSQ0KiEuJRS6XQnosxARElT4X9Km6nyEuIJXGaq+KOSUmHaiITL2W7FD5la21sbjHpNmm1iBZTRkldttbZEtkcxnCphwv2auCcCv1sHp/IB2+1KzW+MTvokW+2EAiSSawz3peQyFuYK5ujTXjPFTldL4DT0q/6HXkpgMB0XWpHJIo7iujWNPH2yKNgshh8AkEYi1UOgk9duvviC0dr5+Yf+ujPWy7MNYiFpHiamU4UlVE+Emr9kUxdXVtg3V6/S4UYErd9B1OvmEjCJuajRAl2YMLpqtZHWmebIMgiB1iqYJXZadfGeqWi+SWWg0Yfn9dQSRRKEDRzQ0uvLaYUSmXUNUfQ3H2qFIKojI2hLL8oM+5olT3bezBqLzGV4JYeyCGW5d7a1vUbhg2Ci1wFcsHCFhIDFbzdpnt/iufAgA+evQoE1EvmX/T36eJu3oTnTSxZmDF1VgNHWVYkrFN094AoKlekyqma7rIOoiWxoqvgWXqdkNETLcCsW3IxjLsMht9HbVsIxFjo2vSX7pKTChDf6BmPjf+bHxjGgQt6HamDk1IGjFjvWXGMDGLK19qlyuxN6lkoWANfR64AqP1FdIU9hz0nynd38U3epHX/cK9FC9YV3aqbBRUEm1NPgQwKPrltu1zyqS3PNzu7Hnm6NGDig8dOmREDvP0Le/7rcGuH/9+M/O2T3Zm9vLkeEtBChIn5g2BsdpI1lsmWxd8ok5vxVKAVHVtiMqtxOck65JyafQE18JuVaIkkfAc7//nXRW2bCanoZJ6uRHd5Zp89+rvH/5bsxK7utaIPEmj3clE1rJ+MoSEbrlG85KKytA4itf97ggSjq2ruQnkREQcA/YSG0VsOIAuANhK3+egy+h6yqFFV9+bWqojEYGxNpexjNTk9tuT9eT7Pt7Z/7f/1uGfNfzEE/eIdqb1iD169KCanf2uxwH1nmLti+8cnP8/f0fhufdP6uVWv7+OXj+HEJdwCaSh7gfrL9IzHu8uxW+fwSELQOJTYVxXJFcl5ojiCVspdSEolgbjC8cwTdfdsJ715EhDGwS22vWgkUPesntuOD6kG8SpRLV/0izPpzhgD5kS43/lupjAi8w1i3bbeVRzRTpKc3rSEfpCWPu1bKompgBMJ7t4ERy6KmkTUiCbQ0j5rTMKH/+V/pStXzhcpzSjWnWBWNgSWkF1Oh3Vl3mYsdsepvkf/OjEzA/+DvBTEBEiIqlaoA4dOmZEDjNwRIje/FkAnxVZuXPjxU8cKq889cPA5Qdn2j096K6jN8ghwgashCAsAJGIzzuZWvEf3t1Aol1EPbuqYyCukunVnimxROEnmKpGdt4kxUiQhKhOzTVjxpiFS6Pk6sat4XBJvjSD5AbRjSNcjhYBNRt8GpsMhfhPN3aJJdbegppGq6aDkvZ4dnPDpKICDVW5cvL7R0tIArD25CWBsNuhwhUtuJidQ9qv6t0uq7ZOqcMQkdCkIiVpJtXuZIrSbdgw4xf6Y7c/rGfu/8XO7Ns/BxQ4fBi8sCDVIyN0s+vpiHsk5NGj6hgOgWjqJICfA5KfG6x/5f7Bxa/+9VxeeDfrlfvH9Jpi20Wel+jnBaw1BqwcFkmRiPWXQVEhAqKMBFWFmNRQ0mSrrkjEV9sQPYW2iMHqGFGqfOSQeO0loqpBpzJqFGVzbVPTixqDmj6dG7IDVTsiSINAIPQwg10Hh5AXfakmCmGP5yC5iPEqQqguKX0tpQe8Dd1v0bz64o7KmsEveii3axjYx4LK7xbnN0Kypl4I4pucbBHlAgwskQBWGLBicyKCaicJpVnGhsfQtZPLg9b2RT2x7w+mdv61PySipWB74HfaPXKErhvc+Os7zFgE46EjpoqiVBtSnr67e/5P3243zjxYrD5/n5jevRMtm5HtwZYD5LmgMAalhQUp67eY8PSByFWm1vEh+1JzktJPowb5rjtQ4m9E4fcVTHxtoIk6/8t6wghV7aD73Tb6IOpsQaiDi4J6Cmw5aiaXWNrhOlEfqkgkr7Q1co+b8MsuASiBldw11VPiLI2UvhA3BXPqavmk7zdTT92cmC7AKZgyZ8ltz73OqX9UxADMGYhasKYPkAVzBlAGW665nzlzbRIowdz2YnDud/AXiM397qwWsIXfuL0IOyqI2B6ESEisCPrOJJhCJRqUJAmyLIVwB6uDrGQ1flyN7foyT+z9VGf7X/08EZ0NGDp69KA6ePCo+D0nbzi63gKMwlhcYHroSLNfjzL07AvfJecfe7DsvvSA6S/daQerd6Fc3dFOaSxRJWBzlGWJsiiRlwVKI0KkrReOQvcXQQy52EARwfhUkI99qIAVqXQr+P4RCbGgB6BjkkGtHwYgDxEDHooTh+SdaKNzCR1rEml0QY6oenq1A1i1maW/qWT9pkHab4Xm05jVLq2lj9USD7jcb1WX+k0lc4DTaF/swhUIU+oAyASmFEACa3tuM05y1ktIoCh1VEZKfwxxew0TC7mQzQm6rkCVCFYpzqG1glIEpTRIZ9joMwrqXObWzDM63fbltLP9i+mO73uM9b4nw66s3jDz4uJhPnBgwVxvn+hX+pgGXlxc4AMHjstWu16KSAqcnt849/j9Mli6rRws313k69+tyo3brMl3p9q0UzbQXEDMACIWZVGiKAuItSiMd1ZirLD2ypr1jjyBwJDPM/sd9S0EllxFcsig2KsA7uoA3FTtd10AxhZxCwCS30Xfb+3hAGi9sOy2xpDQdM+6IgISLGYQhj0zJU58C6z17RCJb41QAGkBNKwdCHECJu0EDBKptmizBQGKCSClCalOwGShEg1itw9QYRmrXSOs+CKr1nlks6eN0GPtmdtOIdn5bHvmzd8kbl12YI3v+UHlnsH38p4hclOelCRymBcX3d09sHjE0pGtH8cjIhro7ixWT+ztr5/ZLvnFfWawdoeY3jZrBq/jsrdbbD7GZGbYDtDOCCIDaDKwtnT/jEFZWhABhSncFjVOkrFwVcNSJWVDPtqBiMjLFtSgJ3INulFv7CNEECESa1kqAkVDGR0GkzEBoDUAQ841EnWrff6M739WYHKhh/W5XNe24GwX+ZhNwueZAVEstoRiJlaaACDRjqAolYAV+Z81rGgIKfQHBiVSWOgr1poznE52odLTpFpLOm2ftGr6FE3eempi4t5zrNvLsWWLx8MPH9YHAODAgr2ae33NALgF0GhhYYEWosd1HVh85KrADHVmIkUHQDtfP7Gnt/ZMBtvdV6y8lDDTnUTFHjL5nCn7cwIzJ/2LQszzgLStyVtjrYTE9pFot8OD2KLWJ8WgLMpo9wEaSqbRJvFUhuqh6ySajVoaUXWruR/DLqb1Vmr13tjse1Tq8ihp7MgViEUZPfjGVb6oJPMP9nH7vpBKIVAY5BbECnnJMBY9UGJgi7PIpgVGnedWaxmUrUK1XrCC51R7ao2gX1Cd3Rt25v6XJlW6BGtwrcd3VU9IAnCzn5L0qgHwWsDEwgJhf/1EzEUAB5aOCw4du+EHFooU4bxnu+i21KWnJnM228v1ZwRibtPWjg82zlOaTny3sXlqy1WlVWufMYMEZRcifZhyANgcbHugsuvIQ/T1tQMnGC8RDgbS+ca3rrzxalOpFZvvvXv2K8p3irMirzgxYCnKurldq1xDiHHu1BMH0RrE41Cq7XotdBtiB8+DW+tIxkmK3nOcja+yHivKYuOkbu2CSjrr6Myc63TuLAEsOYPNciPTKQDh6EEODy9E9YRNV0/1aj+Z9DvqSd7R3sF07Ngxmp93T9U8APdkzQNLjwhu+MmaW13qcBHByz3Mg7PAoy8A5diQGu3wSumzkHLf9R4I+PLP2b6CuQTh2EF2Cz16MqazYuJASt9+UeS3Ob6jHlgdmXa57uR6sdm5egDYTzgGLM4/QQeG3h9CgIXosAubjnr4+ie4sLA2PjZ2ttczr4+aIarzHR/PnltZHdDCgQNq4cCBV4DCI82v8zriwsJBCiBqjKX94p69fVAWFhawsLAg0fNJBDhmMBr/zwxmZoyPj38G9d4gQWkuAMj09PTHvFXRo+m6wUkdTcGNz5W1Flrrp7ey0kSEJElOishopkYAfBVjFq1PbLEVMRERWq3WydEMjQD4qo5Op/Mtds/Aa2z8rJTC9PT0s0NK92iMAHjThnVEY/wZT5binZGIiJbvuuuuF18hvR6N0bghTQQ/9mM/Np2m6SXU5TcGgHQ6nW8OPwdtNEbjpoNQKYV2u/111M0wJQAZHx//fe+a1WiaRi74VZsvEYHW+tnI1QoApGn6Lffwaoys4AiAr54FtNYiSZKTcaxHRNBajxjwCICvzdBan4ykGFZKYWpq6ukRARkB8NUeAgATExNPR1IME1E5Pj7+3AiAIwC+JgAcGxt7jpnzQDiYeen973//SyMAjsarHgMCwEc+8pF2lmVnAgkZGxv7klJqREBG47UBoVIKnU7nCwGAExMTvzEqQhi54NdqKM+EA+lAmqajIoQRAF/DQFAESqkTPv5DmqYjCWYEwNd2TExMPE3+YdRTU1PPjgjICICv1QhFCaeYGczcveWWW54fAXA0XtNF+653vWu71jrPsux5126KEQsejdeGBfs4kLIsO9fpdL7oJZiRNxm54NeGgwBgrbVorV9KkuR5X4QwmssRAF+7eTPGQGt9Smv9zEiCeeVjJJx+GyPLsseZ+YURARlZwD8PN4zt27c/vm3btlMjAL7y8X8BPUbCkZYQd8oAAAAASUVORK5CYII=" },
{ id: "v10", label: "Pi3", type: "image", dataUrl: "data:image/png;base64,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" },
{ id: "v11", label: "BiGolden", type: "image", dataUrl: "data:image/png;base64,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" },
{ id: "v12", label: "Mentor", type: "image", dataUrl: "data:image/png;base64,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" },
{ id: "v13", label: "Mistral", type: "image", dataUrl: "data:image/png;base64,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" },
{ id: "v16", label: "Xi", type: "image", dataUrl: "data:image/png;base64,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" },
{ id: "v18", label: "Pi", type: "image", dataUrl: "data:image/png;base64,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" },

];

// MapTiler's own "The WebGL context was lost." warning banner isn't
// scoped inside the specific map's container (clearing that container
// wasn't enough to remove it) — it stays visible until this sweeps the
// whole document for it. Called right after a successful map rebuild.
function removeStrayMapTilerWarnings() {
  try {
    document.querySelectorAll("body *").forEach(el => {
      if (el.children.length === 0 && /WebGL context was lost/i.test(el.textContent || "")) {
        el.remove();
      }
    });
  } catch (e) { /* best-effort cleanup, never worth breaking anything over */ }
}

// 3D-Satellit-Ansicht: der Track selbst ist eine ganz normale 2D-"line"-
// Ebene (siehe buildMap) — die hat in MapLibre/MapTiler SDK v3 keine eigene
// Höhe und wird bei aktivem Terrain deshalb flach auf das Gelände projiziert
// ("am Boden fixiert"), unabhängig von der echten Flughöhe. Eine "line"-
// Ebene mit echter Höhe über Gelände gibt es in dieser SDK-Version nicht
// (geprüft: weder line-elevation-reference noch symbol-height-offset sind
// im hier geladenen Style-Spec vorhanden). Mehrere Anläufe mit
// fill-extrusion ("Vorhang"/Säulen von Boden bis Flughöhe, siehe
// VERSION_LOG v6.18.1–v6.19.3) scheiterten strukturell: eine fill-extrusion
// ist immer ein massives 3D-Objekt und wirkt aus der schrägen 3D-Kamera
// dadurch zwangsläufig wie ein Balken bzw. eine Wand, nie wie eine dünne
// Linie — unabhängig davon, wie die Höhe berechnet wird.
//
// Stattdessen: ein "Custom Layer", der die Trackpunkte als echte 3D-Linie
// direkt per WebGL zeichnet, jeder Punkt an seiner tatsächlichen GPS-Höhe
// im 3D-Weltraum der Karte platziert — komplett unabhängig vom Terrain/
// Gelände (keine Geländehöhen-Abfrage nötig, darum auch keines der
// früheren Terrain-Ladezeit-Probleme).
// Bewusst klassische GLSL-ES-1.00-Syntax (attribute/varying/gl_FragColor,
// kein "#version"-Pragma) statt der neueren WebGL2-Syntax aus den
// MapLibre-Beispielen — kompiliert so unverändert sowohl unter WebGL1 als
// auch WebGL2 (die SDK kann je nach Gerät beides liefern), ohne dass hier
// zwischen beidem unterschieden werden müsste. Die zweite render()-
// Parameter-Form hat sich zwischen MapLibre-Versionen geändert (rohes
// 4x4-Array vs. ein Options-Objekt mit .modelViewProjectionMatrix) — da die
// genaue, im CDN-Bundle enthaltene Version nicht zuverlässig bekannt ist,
// fängt render() unten beide Formen ab.
//
// Mercator-Projektion (lon/lat → normierte [0,1]-Weltkoordinaten) selbst
// nachgebaut statt sdk.MercatorCoordinate zu verwenden — ob die SDK diese
// Klasse auf ihrem UMD-Global (window.maptilersdk) überhaupt bereitstellt,
// liess sich mangels CDN-Zugriff aus dieser Sandbox nicht verifizieren.
// Formel exakt die von MapLibre GL JS selbst verwendete (Quelltext aus
// maplibre/maplibre-gl-js geklont und geprüft: mercatorXfromLng/
// mercatorYfromLat in src/geo/mercator_coordinate.ts).
//
// WICHTIG, per Quelltext-Vergleich gefunden (src/geo/projection/
// mercator_transform.ts, _calcMatrices): die an Custom Layer übergebene
// modelViewProjectionMatrix erwartet X/Y NICHT in diesen normierten
// [0,1]-Werten (das wäre die separate, intern genutzte "mercatorMatrix"),
// sondern in "Weltkoordinaten" = normierte Werte × worldSize (512×2^Zoom).
// Z dagegen bleibt roh in Metern — die Matrix skaliert Z selbst intern mit
// pixelPerMeter (siehe _pixelPerMeter-Berechnung dort), beide Skalierungen
// zusammen ergeben dieselbe Einheit wie X/Y. Das war der tatsächliche
// Fehler in v6.19.4/.5: X/Y blieben unskaliert (~0.3-0.5 statt z.B.
// hunderttausenden bei typischem Zoom), wodurch die ganze Linie praktisch
// auf einen Punkt kollabierte — sichtbar blieb nur die separate,
// bodengebundene 2D-Linie, exakt das gemeldete "am Boden fixiert".
// worldSize ändert sich mit dem Zoom, darum erst in render() (nicht schon
// beim einmaligen Buffer-Aufbau in onAdd) über eine Uniform angewendet.
function mercatorFromLngLat(lon, lat) {
  const x = (180 + lon) / 360;
  const y = (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI/4 + lat*Math.PI/360))) / 360;
  return { x, y };
}
// Sichtbare Breite der gelben Höhenlinie, in CSS-Pixeln. gl.lineWidth()
// (frühere Version) wird auf praktisch allen modernen GPU-Backends
// (ANGLE/Metal, also auch iOS/Android) stillschweigend auf 1px geclamped —
// WebGL garantiert >1 dort gar nicht erst. Deshalb hier stattdessen ein
// echtes Rechteck (zwei Dreiecke) pro Liniensegment, im Vertex-Shader in
// Bildschirmraum um die gewünschte Pixel-Breite senkrecht zur Blickrichtung
// extrudiert — funktioniert unabhängig vom GPU-Backend.
const ALTITUDE_LINE_WIDTH_PX = 3.5;
// Anzahl Kreissegmente für die runden Verbindungsstücke an jedem Track-
// Punkt (siehe JOINT_VERTEX_SRC unten) — füllt die Lücke/den Knick, die an
// jedem Punkt zwischen zwei geraden Liniensegmenten sonst sichtbar bliebe
// (besonders in engen Thermikkreisen), ohne die eigentliche GPS-Position
// zu verändern. 10 reicht bei dieser Linienbreite für ein rundes Aussehen.
const ALTITUDE_LINE_JOINT_SEGMENTS = 10;

function createAltitudeLineLayer(id, points) {
  // Leichte Glättung nur der Höhe (nicht der Position) — reduziert GPS-/
  // Barometer-Rauschen in der Vertikalen, ohne den tatsächlich geflogenen
  // Weg selbst zu verändern.
  const smoothed = [];
  for (let i = 0; i < points.length; i++) {
    const win = points.slice(Math.max(0, i-2), Math.min(points.length, i+3));
    const alts = win.map(q => q.gpsAlt).filter(Number.isFinite);
    if (!alts.length) continue;
    const alt = alts.reduce((s,v)=>s+v, 0) / alts.length;
    smoothed.push({ lon: points[i].lon, lat: points[i].lat, alt });
  }

  return {
    id, type: "custom", renderingMode: "3d",
    onAdd(map, gl) {
      try {
        this.map = map;
        const compile = (type, src) => {
          const sh = gl.createShader(type);
          gl.shaderSource(sh, src);
          gl.compileShader(sh);
          if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
            console.error("track-altitude-line Shader-Fehler:", gl.getShaderInfoLog(sh));
          }
          return sh;
        };
        const link = (vertexSrc, fragmentSrc) => {
          const vs = compile(gl.VERTEX_SHADER, vertexSrc);
          const fs = compile(gl.FRAGMENT_SHADER, fragmentSrc);
          const program = gl.createProgram();
          gl.attachShader(program, vs);
          gl.attachShader(program, fs);
          gl.linkProgram(program);
          if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            console.error("track-altitude-line Programm-Fehler:", gl.getProgramInfoLog(program));
          }
          return program;
        };
        const fragmentSrc = `
          precision mediump float;
          uniform vec4 u_color;
          void main() {
            gl_FragColor = u_color;
          }
        `;

        // Jedes Segment (P0→P1) wird zu einem Rechteck aus 6 Vertices
        // (2 Dreiecke: A,B,C / B,D,C mit A=(P0,-1) B=(P0,+1) C=(P1,-1)
        // D=(P1,+1)). a_start/a_end sind für alle 6 Vertices eines
        // Segments identisch (feste Richtung), a_isEnd wählt im Shader per
        // mix() aus, welcher der beiden Endpunkte tatsächlich positioniert
        // wird — a_side bestimmt, auf welche Seite der Bildschirmraum-
        // Normalen hin extrudiert wird. So bleibt die Normale für beide
        // Endpunkte eines Segments konsistent (kein Vorzeichenwechsel wie
        // bei einer Richtung "von diesem Punkt aus").
        const segVertexSrc = `
          attribute vec3 a_start;
          attribute vec3 a_end;
          attribute float a_side;
          attribute float a_isEnd;
          uniform mat4 u_matrix;
          uniform float u_worldSize;
          uniform vec2 u_resolution;
          uniform float u_lineWidthPx;
          vec4 project(vec3 p) {
            return u_matrix * vec4(p.x * u_worldSize, p.y * u_worldSize, p.z, 1.0);
          }
          void main() {
            vec4 clipStart = project(a_start);
            vec4 clipEnd = project(a_end);
            vec2 ndcStart = clipStart.xy / clipStart.w;
            vec2 ndcEnd = clipEnd.xy / clipEnd.w;
            vec2 dirPx = (ndcEnd - ndcStart) * u_resolution * 0.5;
            float len = length(dirPx);
            vec2 dirNorm = len > 0.0001 ? dirPx / len : vec2(1.0, 0.0);
            vec2 normalPx = vec2(-dirNorm.y, dirNorm.x) * (u_lineWidthPx * 0.5) * a_side;
            vec2 offsetNdc = normalPx / (u_resolution * 0.5);
            vec4 clipThis = mix(clipStart, clipEnd, a_isEnd);
            gl_Position = vec4(clipThis.xy + offsetNdc * clipThis.w, clipThis.z, clipThis.w);
          }
        `;
        this.segProgram = link(segVertexSrc, fragmentSrc);
        this.aStart = gl.getAttribLocation(this.segProgram, "a_start");
        this.aEnd = gl.getAttribLocation(this.segProgram, "a_end");
        this.aSide = gl.getAttribLocation(this.segProgram, "a_side");
        this.aIsEnd = gl.getAttribLocation(this.segProgram, "a_isEnd");
        this.segUMatrix = gl.getUniformLocation(this.segProgram, "u_matrix");
        this.segUColor = gl.getUniformLocation(this.segProgram, "u_color");
        this.segUWorldSize = gl.getUniformLocation(this.segProgram, "u_worldSize");
        this.segUResolution = gl.getUniformLocation(this.segProgram, "u_resolution");
        this.segULineWidthPx = gl.getUniformLocation(this.segProgram, "u_lineWidthPx");

        // Runde Verbindungsstücke: ein Dreiecksfächer (als einzelne
        // Dreiecke, kein TRIANGLE_FAN-Primitive) pro Track-Punkt, Radius
        // = halbe Linienbreite. a_offsetUnit ist ein Einheitsvektor
        // (Mittelpunkt: (0,0)) statt bereits in Pixeln umgerechnet — die
        // tatsächliche Pixel-Grösse (inkl. DPI-Skalierung) kommt erst in
        // render() über dieselbe u_lineWidthPx-Uniform wie bei den
        // Segmenten dazu, sonst wäre der Kreis unabhängig vom
        // Device-Pixel-Ratio falsch skaliert.
        const jointVertexSrc = `
          attribute vec3 a_center;
          attribute vec2 a_offsetUnit;
          uniform mat4 u_matrix;
          uniform float u_worldSize;
          uniform vec2 u_resolution;
          uniform float u_lineWidthPx;
          void main() {
            vec4 clipCenter = u_matrix * vec4(a_center.x * u_worldSize, a_center.y * u_worldSize, a_center.z, 1.0);
            vec2 offsetNdc = (a_offsetUnit * u_lineWidthPx * 0.5) / (u_resolution * 0.5);
            gl_Position = vec4(clipCenter.xy + offsetNdc * clipCenter.w, clipCenter.z, clipCenter.w);
          }
        `;
        this.jointProgram = link(jointVertexSrc, fragmentSrc);
        this.aCenter = gl.getAttribLocation(this.jointProgram, "a_center");
        this.aOffsetUnit = gl.getAttribLocation(this.jointProgram, "a_offsetUnit");
        this.jointUMatrix = gl.getUniformLocation(this.jointProgram, "u_matrix");
        this.jointUColor = gl.getUniformLocation(this.jointProgram, "u_color");
        this.jointUWorldSize = gl.getUniformLocation(this.jointProgram, "u_worldSize");
        this.jointUResolution = gl.getUniformLocation(this.jointProgram, "u_resolution");
        this.jointULineWidthPx = gl.getUniformLocation(this.jointProgram, "u_lineWidthPx");

        // x/y bleiben normiert [0,1] (zoomunabhängig, einmalig gebaut),
        // z roh in Metern — siehe Kommentar oben zu mercatorFromLngLat,
        // warum die worldSize-Skalierung erst im Shader passiert.
        const proj = smoothed.map(p => {
          const mc = mercatorFromLngLat(p.lon, p.lat);
          return [mc.x, mc.y, p.alt];
        });

        const segVerts = [];
        const pushSeg = (s, e, side, isEnd) => { segVerts.push(s[0], s[1], s[2], e[0], e[1], e[2], side, isEnd); };
        for (let i = 0; i < proj.length - 1; i++) {
          const s = proj[i], e = proj[i+1];
          pushSeg(s, e, -1, 0); // A = (start,-1)
          pushSeg(s, e, +1, 0); // B = (start,+1)
          pushSeg(s, e, -1, 1); // C = (end,-1)
          pushSeg(s, e, +1, 0); // B
          pushSeg(s, e, +1, 1); // D = (end,+1)
          pushSeg(s, e, -1, 1); // C
        }
        this.segVertexCount = segVerts.length / 8;
        this.segBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.segBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(segVerts), gl.STATIC_DRAW);

        const jointVerts = [];
        const pushJoint = (c, ox, oy) => { jointVerts.push(c[0], c[1], c[2], ox, oy); };
        const M = ALTITUDE_LINE_JOINT_SEGMENTS;
        proj.forEach(c => {
          for (let k = 0; k < M; k++) {
            const a0 = (k / M) * Math.PI * 2, a1 = ((k+1) / M) * Math.PI * 2;
            pushJoint(c, 0, 0);
            pushJoint(c, Math.cos(a0), Math.sin(a0));
            pushJoint(c, Math.cos(a1), Math.sin(a1));
          }
        });
        this.jointVertexCount = jointVerts.length / 5;
        this.jointBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.jointBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(jointVerts), gl.STATIC_DRAW);
      } catch (e) { console.error("track-altitude-line onAdd error:", e); }
    },
    render(gl, matrixOrOptions) {
      try {
        if (!this.segProgram || !this.segVertexCount) return;
        const matrix = (matrixOrOptions && matrixOrOptions.modelViewProjectionMatrix) || matrixOrOptions;
        if (!matrix) return;
        // worldSize = Kachelgrösse(512) × 2^Zoom — ändert sich laufend mit
        // dem Zoom, darum hier pro Frame neu berechnet statt einmalig in
        // onAdd (dort war der Fehler: X/Y blieben unskaliert).
        const zoom = (this.map && typeof this.map.getZoom === "function") ? this.map.getZoom() : 0;
        const worldSize = 512 * Math.pow(2, zoom);
        const clientWidth = this.map.getCanvas().clientWidth || gl.drawingBufferWidth;
        const lineWidthDevicePx = ALTITUDE_LINE_WIDTH_PX * (gl.drawingBufferWidth / clientWidth);
        const color = [253/255, 224/255, 71/255, 1.0]; // #fde047

        gl.useProgram(this.segProgram);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.segBuffer);
        gl.enableVertexAttribArray(this.aStart);
        gl.enableVertexAttribArray(this.aEnd);
        gl.enableVertexAttribArray(this.aSide);
        gl.enableVertexAttribArray(this.aIsEnd);
        const segStride = 8 * 4; // 8 Floats × 4 Byte
        gl.vertexAttribPointer(this.aStart, 3, gl.FLOAT, false, segStride, 0);
        gl.vertexAttribPointer(this.aEnd, 3, gl.FLOAT, false, segStride, 12);
        gl.vertexAttribPointer(this.aSide, 1, gl.FLOAT, false, segStride, 24);
        gl.vertexAttribPointer(this.aIsEnd, 1, gl.FLOAT, false, segStride, 28);
        gl.uniformMatrix4fv(this.segUMatrix, false, matrix);
        gl.uniform1f(this.segUWorldSize, worldSize);
        gl.uniform2f(this.segUResolution, gl.drawingBufferWidth, gl.drawingBufferHeight);
        gl.uniform1f(this.segULineWidthPx, lineWidthDevicePx);
        gl.uniform4f(this.segUColor, color[0], color[1], color[2], color[3]);
        gl.drawArrays(gl.TRIANGLES, 0, this.segVertexCount);

        if (this.jointProgram && this.jointVertexCount) {
          gl.useProgram(this.jointProgram);
          gl.bindBuffer(gl.ARRAY_BUFFER, this.jointBuffer);
          gl.enableVertexAttribArray(this.aCenter);
          gl.enableVertexAttribArray(this.aOffsetUnit);
          const jointStride = 5 * 4; // 5 Floats × 4 Byte
          gl.vertexAttribPointer(this.aCenter, 3, gl.FLOAT, false, jointStride, 0);
          gl.vertexAttribPointer(this.aOffsetUnit, 2, gl.FLOAT, false, jointStride, 12);
          gl.uniformMatrix4fv(this.jointUMatrix, false, matrix);
          gl.uniform1f(this.jointUWorldSize, worldSize);
          gl.uniform2f(this.jointUResolution, gl.drawingBufferWidth, gl.drawingBufferHeight);
          gl.uniform1f(this.jointULineWidthPx, lineWidthDevicePx);
          gl.uniform4f(this.jointUColor, color[0], color[1], color[2], color[3]);
          gl.drawArrays(gl.TRIANGLES, 0, this.jointVertexCount);
        }
        // Für place3DOn (Schirm-Marker beim Abspielen) — dieselbe Matrix,
        // als flaches Array kopiert statt der von MapLibre übergebenen
        // Referenz direkt zu behalten, da die intern zwischen Frames
        // wiederverwendet werden könnte.
        this.lastMatrixData = { matrix: Array.from(matrix), worldSize };
      } catch (e) { console.error("track-altitude-line render error:", e); }
    },
    // Projiziert einen lon/lat/Höhe-Punkt exakt über dieselbe Matrix wie die
    // gelbe Linie selbst auf Bildschirm-Pixelkoordinaten (CSS-Pixel, relativ
    // zum Karten-Canvas) — genutzt von place3DOn, damit der Schirm-Marker
    // beim Abspielen der Linie folgt statt der bodengebundenen 2D-Linie.
    // Liefert null, wenn noch kein Frame gerendert wurde oder der Punkt
    // hinter der Kamera liegt.
    projectPoint(lon, lat, altMeters) {
      const d = this.lastMatrixData;
      if (!d) return null;
      const mc = mercatorFromLngLat(lon, lat);
      const x = mc.x * d.worldSize, y = mc.y * d.worldSize, z = altMeters || 0;
      const m = d.matrix;
      const clipX = m[0]*x + m[4]*y + m[8]*z + m[12];
      const clipY = m[1]*x + m[5]*y + m[9]*z + m[13];
      const clipW = m[3]*x + m[7]*y + m[11]*z + m[15];
      if (!(clipW > 0)) return null;
      const canvas = this.map && this.map.getCanvas && this.map.getCanvas();
      const cw = canvas ? canvas.clientWidth : 0, ch = canvas ? canvas.clientHeight : 0;
      if (!cw || !ch) return null;
      const ndcX = clipX / clipW, ndcY = clipY / clipW;
      return { x: (ndcX*0.5+0.5)*cw, y: (1-(ndcY*0.5+0.5))*ch };
    },
    onRemove(map, gl) {
      try {
        if (this.segBuffer) gl.deleteBuffer(this.segBuffer);
        if (this.jointBuffer) gl.deleteBuffer(this.jointBuffer);
        if (this.segProgram) gl.deleteProgram(this.segProgram);
        if (this.jointProgram) gl.deleteProgram(this.jointProgram);
      } catch (e) {}
    },
  };
}


// Für die Weltkarte (viele Tracks gleichzeitig, WebGL-Speicher begrenzt —
// vor allem auf iOS, siehe Kommentar bei den
// window.addEventListener("error", …)-Handlern in den *.html-Dateien):
// Douglas-Peucker-Liniensimplifizierung statt stumpfem "jeden n-ten Punkt
// behalten" — entfernt gezielt Punkte, die kaum vom direkten Weg zwischen
// ihren Nachbarn abweichen (genau das sind die vielen Punkte in engen
// Thermikkreisen), behält aber jeden Punkt, an dem die Spur tatsächlich
// die Richtung ändert. Gleitstrecken (spannen oft mehrere km) bleiben
// dadurch praktisch unverändert, während ein Thermikkreis (meist
// 30–150 m Radius) auf wenige Eckpunkte zusammenschrumpft.
// toleranceM: erlaubte Abweichung in Metern — ein Punkt bleibt nur dann
// erhalten, wenn er weiter als das vom geraden Verbindungsstück abweicht.
function simplifyTrackForMap(track, toleranceM = 10) {
  const pts = track.filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lon));
  if (pts.length < 3) return pts.map(p => [p.lon, p.lat]);
  // Grobe, lokal ebene Projektion (Meter) reicht für diesen Zweck völlig —
  // Längengrad mit cos(Breite) skaliert, damit das Seitenverhältnis stimmt.
  const mPerDegLat = 111320, mPerDegLon = 111320 * Math.cos(pts[0].lat * Math.PI/180);
  const xy = pts.map(p => [p.lon*mPerDegLon, p.lat*mPerDegLat]);
  const keep = new Uint8Array(pts.length);
  keep[0] = 1; keep[pts.length-1] = 1;
  const tol2 = toleranceM*toleranceM;
  const stack = [[0, pts.length-1]];
  while (stack.length) {
    const [start, end] = stack.pop();
    if (end <= start+1) continue;
    const [x1,y1] = xy[start], [x2,y2] = xy[end];
    const dx = x2-x1, dy = y2-y1;
    const segLen2 = dx*dx+dy*dy;
    let maxDist2 = -1, maxIdx = -1;
    for (let i=start+1; i<end; i++) {
      const [x,y] = xy[i];
      let d2;
      if (segLen2 === 0) {
        d2 = (x-x1)**2+(y-y1)**2;
      } else {
        const t = Math.max(0, Math.min(1, ((x-x1)*dx+(y-y1)*dy)/segLen2));
        const px = x1+t*dx, py = y1+t*dy;
        d2 = (x-px)**2+(y-py)**2;
      }
      if (d2 > maxDist2) { maxDist2 = d2; maxIdx = i; }
    }
    if (maxDist2 > tol2) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx]);
      stack.push([maxIdx, end]);
    }
  }
  const out = [];
  for (let i=0; i<pts.length; i++) if (keep[i]) out.push([pts[i].lon, pts[i].lat]);
  return out;
}

function WorldMapView({ flights, selectedIds, onBack, onOpenFlight }) {
  const mapDivRef = useRef(null);
  const mapRef = useRef(null);
  const [showSP, setShowSP] = useState(true);
  const [showLP, setShowLP] = useState(true);
  const [showIGC, setShowIGC] = useState(false);
  const [search, setSearch] = useState("");
  // Angetippter Track (siehe Klick-Handler im Karten-Effekt weiter unten) —
  // lebt zusätzlich in echtem React-State, damit die "Nur dieser"-Kachel
  // (Overlay oben links) darauf reagieren kann, ohne dass die Karte bei
  // jedem Antippen komplett neu aufgebaut werden muss.
  const [highlightedFlightId, setHighlightedFlightId] = useState(null);
  const [isolateOthers, setIsolateOthers] = useState(false);

  const relevantFlights = (selectedIds && selectedIds.size > 0)
    ? flights.filter(f => selectedIds.has(f.id))
    : flights;

  const points = useMemo(() => {
    // Same advanced syntax as the main Flugliste search (feld:wert,
    // feld=wert, feld>wert, +wort/-wort, UND/ODER) — matchFlights is the
    // exact function that search uses, reused here instead of a separate,
    // more limited implementation.
    const searched = search.trim() ? matchFlights(relevantFlights, search) : relevantFlights;
    const seen = new Map();
    // Nur id/name/date je Flug merken (nicht das ganze Flugobjekt, das u.a.
    // den kompletten Track enthält) — points fliesst über pointsKey/
    // JSON.stringify in einen Effekt-Dependency-Array, das würde sonst
    // unnötig riesig und bei jedem Tippen im Suchfeld neu serialisiert.
    for (const f of searched) {
      if (showSP && f.startPt && f.startPt.lat != null) {
        const name = f.site || "";
        const key = `SP:${f.startPt.lat.toFixed(3)},${f.startPt.lon.toFixed(3)}`;
        if (!seen.has(key)) seen.set(key, { lat: f.startPt.lat, lon: f.startPt.lon, type: "SP", name, flights: [] });
        seen.get(key).flights.push({ id: f.id, name: f.name, date: f.date });
      }
      if (showLP && f.endPt && f.endPt.lat != null) {
        const name = f.customFields?.landung || "";
        const key = `LP:${f.endPt.lat.toFixed(3)},${f.endPt.lon.toFixed(3)}`;
        if (!seen.has(key)) seen.set(key, { lat: f.endPt.lat, lon: f.endPt.lon, type: "LP", name, flights: [] });
        seen.get(key).flights.push({ id: f.id, name: f.name, date: f.date });
      }
    }
    return [...seen.values()];
  }, [relevantFlights, showSP, showLP, search]);

  // IGC-Tracks der ausgewählten (bzw. gesuchten) Flüge — eigene, von
  // Start-/Landeplätzen unabhängige Ebene, da hier ganze Linien statt
  // einzelner Punkte gezeichnet werden. Gleicher Such-/Auswahlfilter wie
  // bei "points" oben, deshalb standardmässig aus (viele Tracks auf
  // einmal sind spürbar teurer zu rendern als ein paar Marker).
  const tracks = useMemo(() => {
    if (!showIGC) return [];
    const searched = search.trim() ? matchFlights(relevantFlights, search) : relevantFlights;
    return searched
      .filter(f => f.track?.length > 1)
      .map(f => ({ id: f.id, name: f.name, coords: simplifyTrackForMap(f.track) }))
      .filter(t => t.coords.length > 1);
  }, [relevantFlights, showIGC, search]);

  // MapTiler SDK map, same approach as meintauchbuch's MiniMap: OUTDOOR
  // style (terrain/relief/hillshading — unlike Leaflet+OpenTopoMap, this
  // is a more reliable CDN with German-language labels built in) with a
  // German locale. Rebuilt whenever der gefilterte Punkt- ODER Track-Satz
  // sich ändert (Track-Koordinaten selbst sind über die Flug-IDs erfasst,
  // aufwändiges JSON.stringify der ggf. langen Koordinatenlisten unnötig).
  const pointsKey = JSON.stringify(points);
  const tracksKey = tracks.map(t => t.id).join(",");
  useEffect(() => {
    // Die Karte wird gleich komplett neu aufgebaut — eine evtl. noch aktive
    // Hervorhebung/Isolierung vom vorherigen Kartenstand bezieht sich auf
    // Marker/Layer, die es gleich nicht mehr gibt.
    setHighlightedFlightId(null);
    setIsolateOthers(false);
    if (!mapDivRef.current || !window.maptilersdk || (!points.length && !tracks.length)) return;
    const sdk = window.maptilersdk;

    const initMap = () => {
      if (mapRef.current) { mapRef.current.remove(); mapRef.current = null; }
      // Clears any leftover DOM MapTiler injected but didn't clean up on
      // its own (e.g. its "WebGL context was lost" warning banner).
      if (mapDivRef.current) mapDivRef.current.innerHTML = "";
      const firstCoord = points[0] ? [points[0].lon, points[0].lat] : tracks[0].coords[0];
      const map = new sdk.Map({
        container: mapDivRef.current,
        apiKey: MAPTILER_API_KEY,
        style: sdk.MapStyle.OUTDOOR,
        language: "de",
        center: firstCoord,
        zoom: 8,
      });
      mapRef.current = map;

      // Recovers automatically from "WebGL context was lost" (a platform-
      // level thing, especially on iOS Safari under memory pressure or
      // after long backgrounding) by rebuilding this same map right away.
      const canvas = map.getCanvas && map.getCanvas();
      if (canvas) {
        canvas.addEventListener("webglcontextlost", (e) => {
          e.preventDefault();
          removeStrayMapTilerWarnings();
          if (mapRef.current === map) initMap();
        }, { once: true });
      }

      points.forEach(p => {
        const el = document.createElement("div");
        el.style.cssText = `width:16px;height:16px;border-radius:50%;background:${p.type==="SP"?"#4ade80":"#f87171"};border:2px solid rgba(255,255,255,0.85);box-shadow:0 1px 4px rgba(0,0,0,0.5);`;
        const marker = new sdk.Marker({ element: el }).setLngLat([p.lon, p.lat]);

        // Popup listet alle Flüge an diesem Ort auf (ein Ort wird oft
        // mehrfach beflogen), antippen eines Flugs öffnet ihn direkt im
        // Detail — analog zum Antippen eines IGC-Tracks weiter oben.
        const popupEl = document.createElement("div");
        popupEl.style.cssText = "display:flex;flex-direction:column;gap:2px;max-height:180px;overflow-y:auto;min-width:120px;";
        const title = document.createElement("div");
        title.textContent = p.name || (p.type === "SP" ? "Startplatz" : "Landeplatz");
        title.style.cssText = "font-weight:800;margin-bottom:3px;";
        popupEl.appendChild(title);
        const byDateDesc = [...p.flights].sort((a, b) => parseDateToTs(b.date) - parseDateToTs(a.date));
        byDateDesc.forEach(pf => {
          const row = document.createElement("div");
          row.textContent = `${pf.name || "Flug"}${pf.date ? " · " + pf.date : ""}`;
          row.style.cssText = "cursor:pointer;color:#0284c7;padding:2px 0;white-space:nowrap;";
          row.onclick = (ev) => {
            ev.stopPropagation();
            const fl = flights.find(f => f.id === pf.id);
            if (fl && onOpenFlight) onOpenFlight(fl);
          };
          popupEl.appendChild(row);
        });

        marker.setPopup(new sdk.Popup({ offset: 14 }).setDOMContent(popupEl));
        marker.addTo(map);
      });

      const allLons = [...points.map(p => p.lon), ...tracks.flatMap(t => t.coords.map(c => c[0]))];
      const allLats = [...points.map(p => p.lat), ...tracks.flatMap(t => t.coords.map(c => c[1]))];
      if (allLons.length > 1) {
        map.fitBounds([[Math.min(...allLons), Math.min(...allLats)], [Math.max(...allLons), Math.max(...allLats)]], { padding: 40 });
      }
      map.on("load", () => {
        removeStrayMapTilerWarnings();
        // Königsblau, wie vom Nutzer gewünscht — bewusst eine einzige
        // Farbe für alle Tracks (kein Track-pro-Flug-Farbcode): auf der
        // Weltkarte geht es um die Streckenmuster insgesamt, nicht darum,
        // einzelne Flüge auseinanderzuhalten. Antippen eines Tracks färbt
        // ihn gelb ein und zeigt die Flugnummer; nochmaliges Antippen
        // (Track oder Nummer) öffnet das Flugdetail — Zustand lebt rein
        // lokal in diesem Closure statt in React-State, da er ohnehin bei
        // jedem Neuaufbau der Karte (pointsKey/tracksKey ändert sich)
        // zurückgesetzt werden soll.
        if (tracks.length) {
          const buildTrackData = (highlightId) => ({
            type: "FeatureCollection",
            features: tracks.map(t => ({
              type: "Feature",
              properties: { flightId: t.id, highlighted: t.id === highlightId },
              geometry: { type: "LineString", coordinates: t.coords },
            })),
          });
          map.addSource("igc-tracks", { type: "geojson", data: buildTrackData(null) });
          map.addLayer({ id: "igc-tracks-casing", type: "line", source: "igc-tracks",
            layout: { "line-join": "round", "line-cap": "round" },
            paint: { "line-color": "rgba(255,255,255,0.5)", "line-width": 4.5 } });
          map.addLayer({ id: "igc-tracks-line", type: "line", source: "igc-tracks",
            layout: { "line-join": "round", "line-cap": "round" },
            paint: {
              "line-color": ["case", ["boolean", ["get", "highlighted"], false], "#facc15", "#4169e1"],
              "line-width": ["case", ["boolean", ["get", "highlighted"], false], 4, 3],
              "line-opacity": 0.9,
            } });
          // Unsichtbare, breitere Linie nur für den Tippbereich — 3px sind
          // auf dem Finger schwer zu treffen, vgl. die transparenten
          // r=10-Kreise beim Graph-Feature in statistik.jsx.
          map.addLayer({ id: "igc-tracks-hit", type: "line", source: "igc-tracks",
            layout: { "line-join": "round", "line-cap": "round" },
            paint: { "line-color": "#000", "line-width": 18, "line-opacity": 0.001 } });

          // Eigener Name (nicht highlightedFlightId) bewusst gewählt, damit
          // er den gleichnamigen React-State oben (Zeile 650) nicht
          // überschattet — dieser lokale Wert dient nur der "gleicher Track
          // nochmal angetippt?"-Prüfung hier im Klick-Handler, während der
          // React-State separat die Overlay-Kachel oben links (siehe JSX
          // unten) speist, die die Sichtbarkeits-Filter in einem eigenen,
          // leichten Effekt anwendet (kein kompletter Kartenneuaufbau
          // nötig). Beide werden bei jedem Klick synchron gehalten.
          let activeFlightId = null;
          let labelMarker = null;
          const clearHighlight = () => {
            activeFlightId = null;
            map.getSource("igc-tracks")?.setData(buildTrackData(null));
            if (labelMarker) { labelMarker.remove(); labelMarker = null; }
            setHighlightedFlightId(null);
            setIsolateOthers(false);
          };
          map.on("click", (e) => {
            const feats = map.queryRenderedFeatures(e.point, { layers: ["igc-tracks-hit"] });
            const feat = feats && feats[0];
            if (!feat) { clearHighlight(); return; }
            const flightId = feat.properties.flightId;
            const fl = flights.find(f => f.id === flightId);
            if (activeFlightId === flightId) {
              if (fl && onOpenFlight) onOpenFlight(fl);
              return;
            }
            activeFlightId = flightId;
            map.getSource("igc-tracks")?.setData(buildTrackData(flightId));
            if (labelMarker) { labelMarker.remove(); labelMarker = null; }
            const el = document.createElement("div");
            el.textContent = fl?.name || "";
            el.style.cssText = "background:rgba(4,14,32,0.9);color:#facc15;font-weight:800;font-size:13px;padding:3px 9px;border-radius:8px;border:1px solid rgba(250,204,21,0.5);white-space:nowrap;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,0.5);";
            el.onclick = (ev) => { ev.stopPropagation(); if (fl && onOpenFlight) onOpenFlight(fl); };
            labelMarker = new sdk.Marker({ element: el, anchor: "bottom" }).setLngLat(e.lngLat).addTo(map);
            setHighlightedFlightId(flightId);
          });
        }
      });
    };
    initMap();
    return () => { if (mapRef.current) { mapRef.current.remove(); mapRef.current = null; } };
  }, [pointsKey, tracksKey]);

  // "Nur dieser"-Kachel: blendet alle Tracks ausser dem angetippten aus —
  // eigener, leichter Effekt statt Teil des grossen Karten-Aufbaus oben,
  // damit das Umschalten keinen kompletten Kartenneuaufbau auslöst.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !map.getLayer("igc-tracks-line")) return;
    const filter = (isolateOthers && highlightedFlightId != null)
      ? ["==", ["get", "flightId"], highlightedFlightId] : null;
    ["igc-tracks-casing", "igc-tracks-line", "igc-tracks-hit"].forEach(id => map.setFilter(id, filter));
    // Isoliert (nur dieser Track sichtbar): Königsblau statt Gelb — die
    // Unterscheidungsfarbe ist unnötig, wenn ohnehin nur dieser eine Track
    // zu sehen ist, und Blau ist auf dem Kartenhintergrund besser sichtbar.
    // Wieder alle sichtbar: wie bisher gelb (markiert) / blau (übrige).
    map.setPaintProperty("igc-tracks-line", "line-color", isolateOthers
      ? "#4169e1"
      : ["case", ["boolean", ["get", "highlighted"], false], "#facc15", "#4169e1"]);
  }, [isolateOthers, highlightedFlightId, tracksKey]);

  return (
    <div style={{minHeight:"100vh",background:"#040e20",color:"#e8f4fd",fontFamily:"-apple-system,BlinkMacSystemFont,sans-serif",paddingBottom:24}}>
      <div style={{display:"flex",alignItems:"center",gap:10,padding:"calc(20px + env(safe-area-inset-top, 0px)) 16px 14px",borderBottom:"1px solid rgba(100,180,255,0.1)",marginBottom:12}}>
        <button onClick={goHome} title="Zur Startseite"
          style={{background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,width:32,height:32,display:"flex",alignItems:"center",justifyContent:"center",fontSize:15,color:"rgba(232,244,253,0.8)",cursor:"pointer",flexShrink:0}}>
          🏠
        </button>
        <button onClick={onBack} style={{background:"none",border:"none",color:"#7dd3fc",fontSize:22,cursor:"pointer",padding:0}}>‹</button>
        <div>
          <div style={{fontSize:11,fontWeight:600,color:"#7dd3fc",letterSpacing:1.5,textTransform:"uppercase"}}>Weltkarte</div>
          <div style={{fontSize:10,color:"rgba(232,244,253,0.35)",marginTop:1}}>
            {selectedIds && selectedIds.size>0 ? `${selectedIds.size} ausgewählte Flüge` : `Alle ${flights.length} Flüge`} · {points.length} Orte
          </div>
        </div>
      </div>

      <div style={{padding:"0 16px 10px",display:"flex",gap:8,alignItems:"center",flexWrap:"nowrap",overflowX:"auto"}}>
        <button onClick={()=>setShowSP(s=>!s)}
          style={{background:showSP?"rgba(74,222,128,0.18)":"rgba(255,255,255,0.05)",border:`1px solid ${showSP?"rgba(74,222,128,0.4)":"rgba(255,255,255,0.1)"}`,borderRadius:20,padding:"7px 14px",color:showSP?"#4ade80":"rgba(232,244,253,0.5)",fontSize:13,fontWeight:700,cursor:"pointer"}}>
          🛫 Startplätze
        </button>
        <button onClick={()=>setShowLP(s=>!s)}
          style={{background:showLP?"rgba(248,113,113,0.18)":"rgba(255,255,255,0.05)",border:`1px solid ${showLP?"rgba(248,113,113,0.4)":"rgba(255,255,255,0.1)"}`,borderRadius:20,padding:"7px 14px",color:showLP?"#f87171":"rgba(232,244,253,0.5)",fontSize:13,fontWeight:700,cursor:"pointer"}}>
          🛬 Landeplätze
        </button>
        <button onClick={()=>setShowIGC(s=>!s)}
          style={{background:showIGC?"rgba(65,105,225,0.22)":"rgba(255,255,255,0.05)",border:`1px solid ${showIGC?"rgba(65,105,225,0.5)":"rgba(255,255,255,0.1)"}`,borderRadius:20,padding:"7px 14px",color:showIGC?"#7290ff":"rgba(232,244,253,0.5)",fontSize:13,fontWeight:700,cursor:"pointer"}}>
          〰️ IGC
        </button>
      </div>
      <div style={{padding:"0 16px 12px"}}>
        <SearchBar filterText={search} setFilterText={setSearch} knownGliders={[...new Set(flights.map(f=>f.glider).filter(Boolean))].sort()} />
      </div>

      <div style={{margin:"0 16px",position:"relative",borderRadius:14,overflow:"hidden",border:"1px solid rgba(100,180,255,0.12)"}}>
        <div ref={mapDivRef} style={{width:"100%",height:"60vh",background:"#040e20"}} />
        {highlightedFlightId != null && (
          <button onClick={()=>setIsolateOthers(v=>!v)}
            title={isolateOthers ? "Alle Tracks wieder anzeigen" : "Nur den markierten Flug zeigen"}
            style={{position:"absolute",top:10,left:10,zIndex:5,background:isolateOthers?"rgba(250,204,21,0.85)":"rgba(4,14,32,0.85)",border:`1px solid ${isolateOthers?"rgba(250,204,21,0.9)":"rgba(255,255,255,0.2)"}`,borderRadius:8,padding:"6px 10px",color:isolateOthers?"#0a1628":"#e8f4fd",fontSize:12,fontWeight:700,cursor:"pointer",boxShadow:"0 1px 4px rgba(0,0,0,0.4)"}}>
            {isolateOthers ? "Alle zeigen" : "Nur dieser"}
          </button>
        )}
        {points.length === 0 && (
          <div style={{position:"absolute",inset:0,display:"flex",alignItems:"center",justifyContent:"center",background:"rgba(4,14,32,0.85)",color:"rgba(232,244,253,0.5)",fontSize:14,pointerEvents:"none"}}>
            Keine Orte gefunden.
          </div>
        )}
      </div>
    </div>
  );
}


function FlightMap({ flight, highlightRange, onPlaybackPositionChange, onPlaybackActiveChange, onPlaybackPhaseChange, controlsSlot, isWide, onRoutePointChange, onRoutePointAdd, onRoutePointDelete, gpsvColorBy, onGpsvColorByChange }) {
  const previewDivRef = useRef(null);
  const previewMapRef = useRef(null);
  const previewRefMarkerRef = useRef(null);
  const previewHikeRefMarkerRef = useRef(null);
  const previewReadyRef = useRef(false);
  const fullDivRef = useRef(null);
  const fullMapRef = useRef(null);
  const fullRefMarkerRef = useRef(null);
  const fullHikeRefMarkerRef = useRef(null);
  const fullReadyRef = useRef(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  // "Punkt hinzufügen" mode: while active, tapping the full-screen map
  // appends a new turnpoint there instead of panning being the only thing
  // a tap does. Read through a ref inside the map's click handler (bound
  // once when the map is built) so toggling the button doesn't need to
  // rebuild the whole map (a fresh WebGL context) just to pick it up.
  const [addPointMode, setAddPointMode] = useState(false);
  const addPointModeRef = useRef(false);
  useEffect(() => { addPointModeRef.current = addPointMode; }, [addPointMode]);
  // Route-Wendepunkte (nummerierte Marker) sind standardmässig ausgeblendet
  // — nur die gestrichelte Linie ist auf Anhieb sichtbar, weniger Unruhe
  // auf der Karte. Über den "Punkte"-Knopf im Vollbild einblendbar, sobald
  // man tatsächlich editieren will (verschieben/löschen). Die Vorschau-
  // Karte zeigt Punkte nie, dort gibt es ohnehin keine Bearbeitung.
  const [showRoutePoints, setShowRoutePoints] = useState(false);
  // 3D-Satellit als Kartenvariante für die Vollbild-Karte (zusätzlich zur
  // bisherigen 2D-Outdoor-Ansicht) — nur fürs Vollbild, die kleine
  // Vorschau-Karte bleibt immer 2D. "service:"-Präfix, damit die Wahl vom
  // Backup-Export/Import erfasst wird und über einen Neustart hinweg
  // erhalten bleibt.
  const [satelliteMode, setSatelliteMode] = useState(true);
  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("service:flugdetailSatellite3d");
        // Beide Zustände explizit behandeln (nicht nur "auf true setzen,
        // wenn '1'") -- der Default oben ist jetzt true, ein gespeichertes
        // "0" muss ihn also aktiv wieder auf false zurücksetzen können.
        if (r) setSatelliteMode(r.value === "1");
      } catch (e) { console.error("Load error (flugdetailSatellite3d):", e); }
    })();
  }, []);
  const toggleSatelliteMode = () => {
    setSatelliteMode(v => {
      const next = !v;
      try { window.storage.set("service:flugdetailSatellite3d", next ? "1" : "0"); } catch (e) {}
      return next;
    });
  };
  // Kippen (Pitch) der 3D-Satellit-Ansicht per Button statt nur per Geste —
  // die native Zwei-Finger-Hoch/Runter-Geste von MapLibre ist auf iOS
  // unzuverlässig (wird dort oft stattdessen als Verschieben interpretiert).
  // maxPitch im Map-Konstruktor unten auf 75 angehoben, sonst wäre bei der
  // Start-Neigung von 55° kaum noch Spielraum nach oben.
  const adjustPitch = (delta) => {
    const map = fullMapRef.current;
    if (!map || typeof map.getPitch !== "function") return;
    const next = Math.max(0, Math.min(75, map.getPitch() + delta));
    map.easeTo({ pitch: next, duration: 250 });
  };
  // Route markers are redrawn onto the live map instance whenever the route
  // data itself changes, without rebuilding the map — see drawRoutePoints
  // below. Tracked per map instance so a redraw can remove exactly its own
  // old markers first.
  const previewRouteMarkersRef = useRef([]);
  const fullRouteMarkersRef = useRef([]);
  // Which glider marker to use — automatisch anhand des Schirm-Namens
  // dieses Flugs bestimmt: das erste Icon aus GLIDER_VARIANTS, dessen Label
  // im Schirm-Namen vorkommt (z.B. "Mentor" passt auf "Ozone Mentor 7").
  // Ohne Treffer wird auf "Eigenes Symbol" zurückgefallen. Re-read on focus
  // so a change to the custom-symbol setting (a different page) takes
  // effect without needing a full reload of this one. gliderIcon carries
  // either { type:"image", value:url } or { type:"text", value:char } so
  // the marker-creation code below can render the right kind without
  // needing to know the full variant list.
  const [gliderIcon, setGliderIcon] = useState({ type: "text", value: "★" });
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const name = (flight?.glider || "").toLowerCase();
        // Namens-Überschreibungen aus Einstellungen ▸ Schirme (z.B. "Mentor"
        // → "Ozone Mentor 7") dienen hier als Suchbegriff statt des fest
        // einprogrammierten Labels — sonst würde eine Umbenennung dort das
        // automatische Icon-Matching hier nicht mitverändern.
        let names = {};
        try {
          const n = await window.storage.get("service:gliderVariantNames");
          if (n) names = JSON.parse(n.value) || {};
        } catch (e) {}
        const match = name
          ? GLIDER_VARIANTS.find(v => v.type === "image" && name.includes((names[v.id] || v.label).toLowerCase()))
          : null;
        if (match) {
          if (!cancelled) setGliderIcon({ type: "image", value: match.dataUrl });
          return;
        }
        let value = "★";
        try {
          const c = await window.storage.get("gliderCustomChar");
          value = (c && c.value) ? c.value : "★"; // never render literally empty
        } catch (e) {}
        if (!cancelled) setGliderIcon({ type: "text", value });
      } catch (e) { console.error("Load error (gliderVariant):", e); }
    };
    load();
    window.addEventListener("focus", load);
    return () => { cancelled = true; window.removeEventListener("focus", load); };
  }, [flight?.glider]);
  const [isPlaying, setIsPlaying] = useState(false);
  useEffect(() => { if (onPlaybackActiveChange) onPlaybackActiveChange(isPlaying); }, [isPlaying]);
  const [playSpeed, setPlaySpeed] = useState(10);
  const [playPickerOpen, setPlayPickerOpen] = useState(false);
  const [playElapsedSec, setPlayElapsedSec] = useState(0); // seconds into the flight (IGC time)
  const playMarkerRef = useRef(null);
  const previewPlayMarkerRef = useRef(null);
  // Schirm-Marker im 3D-Satellit (siehe place3DOn weiter unten) — eine
  // manuell positionierte DOM-Markierung statt sdk.Marker, weil sdk.Marker
  // nur lon/lat (plus Boden-Terrainhöhe) kennt, keine frei wählbare
  // Flughöhe. Hält { el, imgEl, altEl, kind, state, offRender }.
  const play3DMarkerRef = useRef(null);
  // Layer-Instanz der gelben Höhenlinie der Vollbild-Karte (siehe
  // createAltitudeLineLayer/buildMap) — place3DOn nutzt deren
  // projectPoint(), um den Marker exakt auf derselben Projektion wie die
  // Linie selbst zu platzieren.
  const altitudeLineLayerRef = useRef(null);
  const playRafRef = useRef(null);
  const playLastTsRef = useRef(null);
  // gpsvColorBy jetzt vom übergeordneten DetailContent übergeben (statt
  // hier lokal gehalten) — FlightProfile braucht denselben Modus für die
  // lokale Höhen-/Steigrate-Anzeige an der Y-Achse.
  const setGpsvColorBy = onGpsvColorByChange;

  // Combined Hike+Flug playback: if a Hike-GPX exists, cine playback runs
  // the hike first, auto-pauses at the transition to the flight (so the
  // person can resume deliberately rather than the flight starting mid-
  // gesture), then the flight plays exactly as it always did. Without a
  // hikeTrack, playPhase just stays "flight" and nothing here changes
  // behaviour at all.
  const hasHike = (flight?.hikeTrack?.length || 0) > 1;
  // Starts in the hike phase whenever a Hike-GPX exists — matters especially
  // when there is no IGC flight track at all (Hike & Fly logged without a
  // recorded flight), since playPhase would otherwise default to "flight",
  // a phase with no points to animate.
  const [playPhase, setPlayPhase] = useState(() => hasHike ? "hike" : "flight");
  useEffect(() => { if (onPlaybackPhaseChange) onPlaybackPhaseChange(playPhase); }, [playPhase]);
  // Hike points assigned a synthetic, evenly-paced timeline (average
  // walking speed ~4.5 km/h) when the GPX carries no real timestamps —
  // common for route exports — so the hike phase still has a sensible,
  // proportional duration instead of collapsing to zero or being skipped.
  const hikeTimed = useMemo(() => {
    const pts = flight?.hikeTrack || [];
    if (pts.length < 2) return [];
    const hasRealTimes = pts.every(p => p.timeSec != null);
    let cumDistKm = 0;
    if (hasRealTimes) {
      const base = pts[0].timeSec;
      return pts.map((p, i) => {
        if (i > 0) cumDistKm += haversineDistKm(pts[i-1], p);
        return { ...p, _t: p.timeSec - base, _distKm: cumDistKm };
      });
    }
    const WALK_MPS = 1.25; // ~4.5 km/h
    let cum = 0;
    return pts.map((p, i) => {
      if (i > 0) { const dKm = haversineDistKm(pts[i-1], p); cum += dKm*1000; cumDistKm += dKm; }
      return { ...p, _t: cum / WALK_MPS, _distKm: cumDistKm };
    });
  }, [flight?.hikeTrack]);

  // The only place playPhase/playElapsedSec actually transition from hike
  // to flight — deliberately on the next ▶ press, not automatically at
  // the pause moment (see the playback-loop effect below), so the marker
  // stays visibly frozen at the hike's real end point while paused
  // instead of jumping to the flight's start in the same frame.
  const togglePlay = () => {
    setIsPlaying(p => {
      if (!p && playPhase === "hike" && hikeTimed.length > 1 && playElapsedSec >= hikeTimed[hikeTimed.length-1]._t - 0.01) {
        if ((flight?.track?.length || 0) > 1) {
          setPlayPhase("flight");
        }
        // No IGC track to move on to — replay the hike from the start
        // instead of switching to an empty "flight" phase with nothing to animate.
        setPlayElapsedSec(0);
      }
      return !p;
    });
  };

  const track = flight?.track || [];
  const sP = flight?.startPt, eP = flight?.endPt;
  const hasMap = track.length > 0 || (sP && eP) || hasHike;

  // Same GPS-glitch rejection as before: a single wild fix shouldn't blow
  // out the bounding box used for fitBounds.
  const cleanTrack = useMemo(() => {
    if (track.length < 3) return track;
    const median = arr => { const s=[...arr].sort((a,b)=>a-b); const m=Math.floor(s.length/2); return s.length%2?s[m]:(s[m-1]+s[m])/2; };
    const medLat = median(track.map(p=>p.lat)), medLon = median(track.map(p=>p.lon));
    const filtered = track.filter(p => Math.abs(p.lat-medLat)<=0.5 && Math.abs(p.lon-medLon)<=0.5);
    return filtered.length ? filtered : track;
  }, [track]);

  // Cumulative flown distance up to each track point (same basis
  // FlightProfile's own "distances" array uses) — lets playback report its
  // current position in a form the profile's cine-sync marker can use
  // directly, without either component needing to know how the other one
  // is internally structured.
  const cumDist = useMemo(() => {
    const arr = new Array(track.length).fill(0);
    for (let i=1;i<track.length;i++) arr[i] = arr[i-1] + (haversineDistKm(track[i-1], track[i]) || 0);
    return arr;
  }, [track]);

  // The segment highlightRange refers to (by cumulative flown distance
  // along the *raw* track, same basis FlightProfile itself uses), plus the
  // single nearest point to use for the red reference marker. Guarded
  // against a highlightRange that's purely a hike-window (no start/end at
  // all) — see the hike-specific computation right after this one.
  const { segment, refPoint, heading } = useMemo(() => {
    if (!highlightRange || highlightRange.start == null || track.length < 2) return { segment: null, refPoint: null, heading: 0 };
    let acc = 0;
    const seg = [];
    if (acc >= highlightRange.start-0.05 && acc <= highlightRange.end+0.05) seg.push(track[0]);
    let bestIdx = 0, bestDiff = Math.abs(0 - highlightRange.center);
    for (let i=1;i<track.length;i++) {
      acc += haversineDistKm(track[i-1], track[i]) || 0;
      if (acc >= highlightRange.start-0.05 && acc <= highlightRange.end+0.05) seg.push(track[i]);
      const diff = Math.abs(acc - highlightRange.center);
      if (diff < bestDiff) { bestDiff = diff; bestIdx = i; }
    }
    // Heading at this point: averaged over a short span around it (rather
    // than just the single adjacent step) so brief GPS jitter doesn't make
    // the marker's rotation flicker/jump as the person drags the profile.
    const spanBack = track[Math.max(0, bestIdx-3)];
    const spanFwd = track[Math.min(track.length-1, bestIdx+3)];
    const heading = bearingDeg(spanBack, spanFwd);
    return { segment: seg.length > 1 ? seg : null, refPoint: track[bestIdx], heading };
  }, [track, highlightRange]);

  // Same idea as above, but for the hike-relative portion of the zoomed
  // window (if any) — used to show a static boot-icon reference marker
  // when the profile is scrolled/zoomed into the hike segment, the same
  // way refPoint does for the flight.
  const hikeRefPoint = useMemo(() => {
    const pts = flight?.hikeTrack || [];
    if (!highlightRange || highlightRange.hikeCenter == null || pts.length < 2) return null;
    let acc = 0, bestIdx = 0, bestDiff = Math.abs(0 - highlightRange.hikeCenter);
    for (let i=1;i<pts.length;i++) {
      acc += haversineDistKm(pts[i-1], pts[i]) || 0;
      const diff = Math.abs(acc - highlightRange.hikeCenter);
      if (diff < bestDiff) { bestDiff = diff; bestIdx = i; }
    }
    return pts[bestIdx];
  }, [flight?.hikeTrack, highlightRange]);

  // Draws (or redraws) the auto-detected free-distance chain / triangle —
  // a dashed black overlay on top of the raw track, plus a lighter dashed
  // "closing" line back to the first point for a triangle (visual only,
  // never counted towards the scored distance). Called once when a map
  // instance is first built, and again whenever flight.routePts changes
  // (added/removed/dragged point) — recreating just these markers/sources
  // on the existing map instance rather than the whole map, since rebuilding
  // the map itself recreates its WebGL context (see buildMap below).
  // Turnpoints are only made draggable/deletable on the full-screen map
  // (onRoutePointChange is only passed there) — editing in the small
  // preview would be impractical, and both maps sharing handlers would
  // just fight over the same saved flight.routePts.
  // Split from the marker drawing below on purpose: this only touches the
  // line source/layer and only needs to rerun when the route DATA changes
  // (points added/removed/dragged, or the shape reclassified). Toggling
  // point visibility must never call this — removing and re-adding the
  // line layer forces a repaint (see comment below), and that repaint
  // landing at the exact moment the "+ Punkt" button first mounts is what
  // was letting the map visually win the paint race over it.
  const drawRouteLine = (map, mapRefObj) => {
    if (!map || !map.getSource) return;
    ["route-line", "route-closing-line"].forEach(id => { if (map.getLayer(id)) map.removeLayer(id); });
    ["route", "route-closing"].forEach(id => { if (map.getSource(id)) map.removeSource(id); });
    const routePts = flight?.routePts;
    if (!routePts || routePts.length < 2) return;
    // The dashed closing hint only makes sense for an actual 3-point shape
    // (the real turnpoints — see estimateTriangleDistance) — an
    // in-progress edit (still 1-2 points) or a stray extra point (4+)
    // isn't a real triangle regardless of what the Routenart label says,
    // and drawing a closing line for it would show a shape the distance
    // figure doesn't match.
    const isTriangleRoute = (flight.customFields?.routenTyp || "").includes("Dreieck") && routePts.length === 3;
    const legCoords = routePts.map(p => [p.lon, p.lat]);
    // tolerance:0 / maxzoom:24 — the route is only 2-5 exact turnpoints,
    // not a dense track. Without this, MapLibre's internal geojson-vt
    // tiler simplifies/quantizes the line per zoom tile (default
    // tolerance 0.375, capped at maxzoom 18), which visibly shifts line
    // vertices away from the (untiled, exact) Marker position — worse at
    // low zoom, shrinking but never fully closing above z18.
    map.addSource("route", {
      type: "geojson",
      data: { type: "Feature", geometry: { type: "LineString", coordinates: legCoords } },
      tolerance: 0,
      maxzoom: 24,
    });
    map.addLayer({ id: "route-line", type: "line", source: "route",
      layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": "#000000", "line-width": 1.5, "line-dasharray": [2.5, 1.5] } });
    if (isTriangleRoute) {
      map.addSource("route-closing", {
        type: "geojson",
        data: { type: "Feature", geometry: { type: "LineString",
          coordinates: [legCoords[legCoords.length-1], legCoords[0]] } },
        tolerance: 0,
        maxzoom: 24,
      });
      // Diese Seite (Turnpoint 3 zurück zu Turnpoint 1) ist bei einem
      // echten Dreieck ein ganz regulärer, mitgezählter Teil des Umfangs —
      // seit dem 3-Punkte-Fix kein reiner "Schliessungs-Hinweis" mehr wie
      // früher. Daher im selben Stil wie die anderen beiden Seiten statt
      // dünner/heller/feiner gestrichelt, sonst wirkt sie fälschlich
      // "weniger echt". (Dieser ganze Block läuft nur, wenn isTriangleRoute
      // zutrifft — die alte dezente Variante war ohnehin nie für eine
      // Freie Strecke gedacht, die bekommt gar keine Schliessungslinie.)
      map.addLayer({ id: "route-closing-line", type: "line", source: "route-closing",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: { "line-color": "#000000", "line-width": 1.5, "line-dasharray": [2.5, 1.5] } });
    }
    // A source/layer added right after "load" can occasionally miss the
    // very first paint (a known MapLibre/Mapbox GL timing quirk) and only
    // catch up once some other camera change forces a repaint — which is
    // exactly why zooming appeared to "snap" the line onto the markers.
    // Forcing one immediately here means the correct line is what actually
    // shows up first, not whatever the map happened to already have queued.
    // A second, next-frame repaint is cheap insurance in case the GPU
    // hadn't actually finished uploading the new layer's buffers in time
    // for the immediate one to have anything new to show yet.
    map.triggerRepaint && map.triggerRepaint();
    requestAnimationFrame(() => map.triggerRepaint && map.triggerRepaint());
  };
  // Adds/removes just the numbered turnpoint markers — no source/layer
  // work, no forced repaint, safe to call on every visibility toggle.
  const drawRoutePoints = (map, mapRefObj, markersRef, showPoints) => {
    if (!map || !map.getSource) return;
    markersRef.current.forEach(m => m.remove());
    markersRef.current = [];
    const routePts = flight?.routePts;
    const sdk = window.maptilersdk;
    if (!routePts || routePts.length < 2 || !sdk || !showPoints) return;
    const isTriangleRoute = (flight.customFields?.routenTyp || "").includes("Dreieck") && routePts.length === 3;
    const editableHere = mapRefObj === fullMapRef && !!onRoutePointChange;
    const routeMarkers = routePts.map((p, idx) => {
      const el = document.createElement("div");
      // position:absolute (nicht relative!) ist Pflicht: MapLibres eigene
      // .maplibregl-marker-Regel setzt position:absolute;top:0;left:0 und
      // positioniert exakt per transform:translate(...) relativ zur
      // Karten-Ecke. Ein inline position:relative hier würde das
      // überschreiben (inline schlägt Stylesheet) — das Element bliebe im
      // normalen Dokumentfluss, transform würde nur noch relativ zu dessen
      // Fluss-Position wirken statt zur wahren Kartenkoordinate. Genau das
      // erklärt den (mit jedem weiteren Punkt wachsenden) Versatz zwischen
      // Marker und Linie.
      el.style.cssText = "position:absolute;width:18px;height:18px;border-radius:50%;background:#facc15;border:2px solid #78350f;box-shadow:0 1px 5px rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;color:#78350f;font:800 10px system-ui;"
        + (editableHere ? "cursor:grab;" : "");
      el.textContent = String(idx + 1);
      // Deleting requires at least 2 points left (a "route" of 1 point is
      // meaningless), so the badge simply isn't offered at that point.
      if (editableHere && onRoutePointDelete && routePts.length > 2) {
        const delBtn = document.createElement("div");
        delBtn.textContent = "×";
        delBtn.style.cssText = "position:absolute;top:-8px;right:-8px;width:15px;height:15px;border-radius:50%;background:#dc2626;color:#fff;font:800 11px system-ui;display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,0.7);";
        delBtn.addEventListener("mousedown", e => e.stopPropagation());
        delBtn.addEventListener("touchstart", e => e.stopPropagation());
        delBtn.addEventListener("click", e => { e.stopPropagation(); onRoutePointDelete(idx); });
        el.appendChild(delBtn);
      }
      return new sdk.Marker({ element: el, draggable: editableHere }).setLngLat([p.lon, p.lat]).addTo(map);
    });
    markersRef.current = routeMarkers;
    if (editableHere) {
      // Redraws both line sources from the markers' live drag position so
      // the connecting line visibly follows the point being dragged,
      // rather than only jumping to the new shape once the drag ends.
      const redrawRouteLines = () => {
        const coords = routeMarkers.map(m => { const ll = m.getLngLat(); return [ll.lng, ll.lat]; });
        map.getSource("route")?.setData({ type: "Feature", geometry: { type: "LineString", coordinates: coords } });
        if (isTriangleRoute && coords.length > 2) {
          map.getSource("route-closing")?.setData({ type: "Feature", geometry: { type: "LineString",
            coordinates: [coords[coords.length-1], coords[0]] } });
        }
      };
      routeMarkers.forEach((marker, idx) => {
        marker.on("drag", redrawRouteLines);
        marker.on("dragend", () => {
          const { lng, lat } = marker.getLngLat();
          onRoutePointChange(idx, { lat, lon: lng });
        });
      });
    }
  };

  // Creates ONE MapTiler map instance (and its one WebGL context) per
  // flight: track line (white casing + blue line) and S/L markers, added
  // once the style finishes loading. Deliberately does NOT depend on
  // highlightRange — recreating the whole map (and its GL context) on
  // every profile pan/zoom tick was exactly what caused the "WebGL context
  // was lost" errors, since browsers cap how many live contexts can exist
  // at once. Camera position and the reference marker are instead updated
  // in place by the separate effect below.
  const buildMap = (container, mapRefObj, readyRef) => {
    if (!container || !window.maptilersdk || !hasMap) return;
    const sdk = window.maptilersdk;
    if (mapRefObj.current) { mapRefObj.current.remove(); mapRefObj.current = null; }
    // MapTiler's own .remove() doesn't reliably clear everything it
    // injects into the container (its "WebGL context was lost" warning
    // banner in particular stays put even through a full rebuild) —
    // clearing the container directly guarantees a clean slate.
    container.innerHTML = "";
    readyRef.current = false;
    // sP/eP kommen nur aus dem IGC-Import — bei einem neuen Flug, dem bisher
    // nur eine Hike-GPX angehängt wurde (kein IGC-Track), sind sie noch
    // undefined; hasMap ist dank hasHike trotzdem true, also hier zusätzlich
    // auf den ersten Hike-Punkt zurückfallen statt auf sP.lon zuzugreifen.
    const initialCenter = track.length ? [track[0].lon, track[0].lat]
      : (sP && eP) ? [sP.lon, sP.lat]
      : [flight.hikeTrack[0].lon, flight.hikeTrack[0].lat];
    // Vollbild-Karte ist randlos (siehe fullDivRef unten) — MapTilers
    // eigene Standard-Steuerung (Zoom +/-, Kompass, Standort) landet dabei
    // standardmässig exakt oben rechts, wo bereits unser ✕-Knopf sitzt, und
    // jede andere Ecke ist ebenfalls schon mit eigenen Buttons belegt.
    // Statt fragiler Pixel-Abstimmung: für die Vollbild-Karte ganz
    // abgeschaltet — Pinch-Zoom und Ziehen funktionieren ohnehin ohne sie.
    const isFullscreenMap = mapRefObj === fullMapRef;
    // Alte Layer-Referenz verwerfen, bevor die Karte (ggf. neu, ggf. ohne
    // 3D-Satellit) aufgebaut wird — sonst würde place3DOn später gegen eine
    // Layer-Instanz einer bereits entfernten Karte rendern.
    if (isFullscreenMap) altitudeLineLayerRef.current = null;
    // 3D-Satellit gilt bewusst nur fürs Vollbild — die kleine Vorschau-
    // Karte bleibt immer 2D-Outdoor (in der Grösse bringt eine Schräg-
    // ansicht keinen Mehrwert, nur verzerrte Lesbarkeit).
    const use3DSat = isFullscreenMap && satelliteMode;
    const map = new sdk.Map({
      container, apiKey: MAPTILER_API_KEY, style: use3DSat ? sdk.MapStyle.HYBRID : sdk.MapStyle.OUTDOOR,
      language: "de", center: initialCenter, zoom: 11, pitch: use3DSat ? 55 : 0,
      // Default-maxPitch (60) liesse bei der Start-Neigung von 55° kaum
      // Spielraum nach "steiler" (siehe adjustPitch-Kippbuttons).
      ...(use3DSat ? { maxPitch: 75 } : {}),
      ...(isFullscreenMap ? { navigationControl: false, geolocateControl: false } : {}),
    });
    mapRefObj.current = map;

    // "The WebGL context was lost" is a platform-level thing (iOS Safari in
    // particular reclaims GPU contexts aggressively under memory pressure or
    // after the tab's been backgrounded a while) — not something that can be
    // fully prevented, only recovered from. The underlying canvas fires a
    // real browser event for it, so rebuilding this same map right away
    // (rather than leaving it visibly broken) is straightforward.
    const canvas = map.getCanvas && map.getCanvas();
    if (canvas) {
      canvas.addEventListener("webglcontextlost", (e) => {
        e.preventDefault();
        removeStrayMapTilerWarnings();
        if (mapRefObj.current === map) buildMap(container, mapRefObj, readyRef);
      }, { once: true });
    }

    const addMarker = (pt, color, label) => {
      const el = document.createElement("div");
      el.style.cssText = `width:22px;height:22px;border-radius:50%;background:${color};border:2px solid #fff;box-shadow:0 1px 5px rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;color:#fff;font:800 10px system-ui;`;
      el.textContent = label;
      new sdk.Marker({ element: el }).setLngLat([pt.lon, pt.lat]).addTo(map);
    };

    map.on("load", () => {
      // MapTiler SDKs enableTerrain() legt bei Bedarf selbst die nötige
      // terrain-rgb-Quelle an — genau der Mehrwert gegenüber rohem
      // MapLibre, der das hier so einfach macht. Bewusst 1.0 (unverzerrte,
      // echte Geländehöhe) statt einer Überhöhung: die Höhen-Linie
      // (createAltitudeLineLayer) nutzt die echte, nicht überhöhte GPS-
      // Höhe — bei Überhöhung wächst das Gelände nach dem Nachladen der
      // Kacheln sichtbar über seine echte Höhe hinaus und kann die exakt
      // auf echter Höhe liegende Linie an Stellen, wo nahe am Hang/Grat
      // geflogen wurde, verschlucken ("versinkt ins Gelände", obwohl die
      // Linie selbst richtig positioniert ist).
      if (use3DSat && typeof map.enableTerrain === "function") map.enableTerrain(1.0);
      const fullTrace = cleanTrack.length ? cleanTrack : track;
      if (fullTrace.length > 1) {
        map.addSource("track", {
          type: "geojson",
          data: { type: "Feature", geometry: { type: "LineString", coordinates: fullTrace.map(p=>[p.lon,p.lat]) } },
        });
        // Im 3D-Satellit ist diese Linie nur noch der (zwangsläufig am
        // Boden klebende, siehe createAltitudeLineLayer) Bodenschatten
        // unter dem echten, höhenkorrekt dargestellten Track — deutlich
        // schmaler/unauffälliger als in der normalen 2D-Ansicht, damit die
        // farbige 3D-Linie oben eindeutig die Hauptlinie bleibt statt mit
        // ihr zu konkurrieren.
        if (!use3DSat) {
          map.addLayer({ id: "track-casing", type: "line", source: "track",
            layout: { "line-join": "round", "line-cap": "round" },
            paint: { "line-color": "rgba(255,255,255,0.55)", "line-width": 6.5 } });
        }
        map.addLayer({ id: "track-line", type: "line", source: "track",
          layout: { "line-join": "round", "line-cap": "round" },
          paint: use3DSat
            ? { "line-color": "rgba(30,64,175,0.5)", "line-width": 1.5 }
            : { "line-color": "#1e40af", "line-width": 3.5 } });
      }
      // Hike-GPX (the walk up to launch, if imported) shown as a green
      // line — visually distinct from the flight's own blue track, same
      // white casing treatment for consistency.
      if (flight?.hikeTrack?.length > 1) {
        map.addSource("hiketrack", {
          type: "geojson",
          data: { type: "Feature", geometry: { type: "LineString", coordinates: flight.hikeTrack.map(p=>[p.lon,p.lat]) } },
        });
        map.addLayer({ id: "hiketrack-casing", type: "line", source: "hiketrack",
          layout: { "line-join": "round", "line-cap": "round" },
          paint: { "line-color": "rgba(255,255,255,0.55)", "line-width": 5.5 } });
        map.addLayer({ id: "hiketrack-line", type: "line", source: "hiketrack",
          layout: { "line-join": "round", "line-cap": "round" },
          paint: { "line-color": "#16a34a", "line-width": 3, "line-dasharray": [2, 1.4] } });
      }
      if (track.length) {
        addMarker(track[0], "#22c55e", "S");
        addMarker(track[track.length-1], "#ef4444", "L");
      } else if (sP && eP) {
        addMarker(sP, "#22c55e", "S");
        addMarker(eP, "#ef4444", "L");
      }
      // The auto-detected free-distance chain / triangle (see
      // estimateFreeDistance/estimateTriangleDistance in analyzeIGC), drawn
      // and made editable by drawRouteLine/drawRoutePoints below.
      drawRouteLine(map, mapRefObj);
      drawRoutePoints(map, mapRefObj, mapRefObj === previewMapRef ? previewRouteMarkersRef : fullRouteMarkersRef, mapRefObj === previewMapRef ? false : showRoutePoints);
      // Tapping the full-screen map while "+ Punkt" mode is active appends
      // a new turnpoint at the tapped location — the only way to turn an
      // open 2-point free-distance chain into an actual closed shape, or to
      // add a missing 4th corner. Bound once here rather than inside
      // drawRoutePoints so toggling the mode doesn't need a redraw to take effect.
      if (mapRefObj === fullMapRef) {
        map.on("click", (e) => {
          if (!addPointModeRef.current || !onRoutePointAdd) return;
          onRoutePointAdd({ lat: e.lngLat.lat, lon: e.lngLat.lng });
        });
      }
      readyRef.current = true;
      applyHighlight(map, mapRefObj===previewMapRef ? previewRefMarkerRef : fullRefMarkerRef, mapRefObj===previewMapRef ? previewHikeRefMarkerRef : fullHikeRefMarkerRef);
      removeStrayMapTilerWarnings();
      // Höhenkorrekte 3D-Linie nur im Satellit-Vollbild — kann sofort
      // hinzugefügt werden (kein Warten auf Terrain-/Kamera-Zustand nötig,
      // siehe createAltitudeLineLayer: positioniert rein über Mercator-
      // Koordinaten + echter GPS-Höhe, unabhängig vom Gelände).
      if (use3DSat && fullTrace.length > 1) {
        try {
          const altLineLayer = createAltitudeLineLayer("track-altitude-line", fullTrace);
          map.addLayer(altLineLayer);
          // Für den Schirm-Marker beim Abspielen (siehe place3DOn weiter
          // unten) — der braucht dieselbe Projektion wie die gelbe Linie,
          // um ihr statt der bodengebundenen 2D-Linie zu folgen.
          if (isFullscreenMap) altitudeLineLayerRef.current = altLineLayer;
        } catch (e) { console.error("addLayer track-altitude-line error:", e); }
      }
    });
  };

  // Lightweight in-place update for a profile pan/zoom change: moves the
  // camera (fitBounds, no new context) and the single reference marker,
  // and swaps the track source's data between the full track and just the
  // zoomed-in segment. Safe to call repeatedly — does nothing until the
  // map's initial "load" has actually finished.
  const applyHighlight = (map, refMarkerRefObj, hikeRefMarkerRefObj) => {
    if (!map) return;
    const sdk = window.maptilersdk;
    // Line always shows the whole track — only the camera zooms into the
    // profile's segment (via fitBounds below), so nothing here needs to
    // touch the "track" source at all once it's been set on load.
    if (refMarkerRefObj.current) { refMarkerRefObj.current.remove(); refMarkerRefObj.current = null; }
    if (hikeRefMarkerRefObj.current) { hikeRefMarkerRefObj.current.remove(); hikeRefMarkerRefObj.current = null; }
    // Skip the static reference markers entirely while cine playback is
    // running — the moving playback marker already shows the current
    // position, and showing both at once looked like two overlapping
    // icons. Both a flight (glider) and hike (boot) marker can be shown
    // together when the zoomed window spans the hike→flight transition.
    if (refPoint && !isPlaying) {
      const el = document.createElement("div");
      el.style.cssText = `width:34px;height:34px;display:flex;align-items:center;justify-content:center;filter:drop-shadow(0 1px 4px rgba(0,0,0,0.7));`;
      if (gliderIcon.type === "image") {
        const img = document.createElement("img");
        img.src = gliderIcon.value;
        img.style.cssText = `width:100%;height:100%;object-fit:contain;transform:rotate(${heading}deg);transition:transform 0.15s ease-out;`;
        el.appendChild(img);
      } else {
        el.style.fontSize = "26px";
        el.style.transform = `rotate(${heading}deg)`;
        el.style.transition = "transform 0.15s ease-out";
        el.textContent = gliderIcon.value;
      }
      // MapTiler markers rotate/pitch with the map by default, which would
      // fight with our own heading rotation on the inner icon — pin this
      // one to the screen instead so only the flight-direction rotation
      // ever applies to it.
      refMarkerRefObj.current = new sdk.Marker({ element: el, rotationAlignment: "viewport", pitchAlignment: "viewport" })
        .setLngLat([refPoint.lon, refPoint.lat]).addTo(map);
    }
    if (hikeRefPoint && !isPlaying) {
      const el = document.createElement("div");
      el.style.cssText = `width:34px;height:34px;display:flex;align-items:center;justify-content:center;font-size:26px;filter:drop-shadow(0 1px 4px rgba(0,0,0,0.7));`;
      el.textContent = "🥾";
      hikeRefMarkerRefObj.current = new sdk.Marker({ element: el, rotationAlignment: "map", pitchAlignment: "map" })
        .setLngLat([hikeRefPoint.lon, hikeRefPoint.lat]).addTo(map);
    }
    const fitToPoints = (pts) => {
      if (!pts.length) return;
      const lons = pts.map(p=>p.lon), lats = pts.map(p=>p.lat);
      if (pts.length === 1) { map.jumpTo({ center: [lons[0], lats[0]], zoom: 12 }); return; }
      map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 36, animate: false });
    };
    if (segment && segment.length > 1) fitToPoints(segment);
    else if (hikeRefPoint && highlightRange?.hikeStart != null) {
      // Zoomed purely into the hike portion — fit the camera to that
      // segment of the hike track, same idea as the flight's own segment.
      const pts = flight?.hikeTrack || [];
      let acc = 0; const seg = [];
      for (let i=0;i<pts.length;i++) {
        if (i>0) acc += haversineDistKm(pts[i-1], pts[i]) || 0;
        if (acc >= highlightRange.hikeStart-0.02 && acc <= highlightRange.hikeEnd+0.02) seg.push(pts[i]);
      }
      if (seg.length > 1) fitToPoints(seg); else if (track.length) fitToPoints(cleanTrack.length ? cleanTrack : track);
    }
    else if (track.length) fitToPoints(cleanTrack.length ? cleanTrack : track);
    else if (sP && eP) fitToPoints([sP, eP]);
    else if (flight?.hikeTrack?.length) fitToPoints(flight.hikeTrack);
  };

  useEffect(() => {
    if (isFullscreen) {
      // Preview is hidden behind the fullscreen overlay anyway — tearing
      // down its map here means only one WebGL context is ever alive at a
      // time instead of two, which was adding to the GPU memory pressure
      // that triggers "WebGL context was lost" in the first place.
      if (previewMapRef.current) { previewMapRef.current.remove(); previewMapRef.current = null; }
      previewReadyRef.current = false;
      return;
    }
    buildMap(previewDivRef.current, previewMapRef, previewReadyRef);
    return () => { if (previewMapRef.current) { previewMapRef.current.remove(); previewMapRef.current = null; } };
  }, [flight?.id, gliderIcon, isFullscreen]);

  useEffect(() => {
    if (!isFullscreen) return;
    // A frame's delay so the fullscreen overlay's container has its real
    // layout size before MapTiler reads it.
    const raf = requestAnimationFrame(() => buildMap(fullDivRef.current, fullMapRef, fullReadyRef));
    return () => {
      cancelAnimationFrame(raf);
      if (fullMapRef.current) { fullMapRef.current.remove(); fullMapRef.current = null; }
    };
  }, [isFullscreen, flight?.id, gliderIcon, satelliteMode]);

  // Profile pan/zoom changes land here — updates the already-live map(s) in
  // place (camera + reference marker + track segment) instead of rebuilding
  // them, which is what previously exhausted the browser's WebGL context
  // budget during a drag gesture.
  useEffect(() => {
    if (previewReadyRef.current) applyHighlight(previewMapRef.current, previewRefMarkerRef, previewHikeRefMarkerRef);
    if (isFullscreen && fullReadyRef.current) applyHighlight(fullMapRef.current, fullRefMarkerRef, fullHikeRefMarkerRef);
  }, [highlightRange?.start, highlightRange?.end, highlightRange?.hikeStart, highlightRange?.hikeEnd, isFullscreen, isPlaying]);

  // Redraws just the route LINE (see drawRouteLine above) whenever a
  // turnpoint is added, deleted, or dragged — the saved flight.routePts
  // array itself is what changed, not the flight's track, so only this
  // needs to happen, not a full map rebuild. No-ops (via the readyRef
  // guards) until the initial buildMap effect has actually finished.
  // Deliberately does NOT depend on showRoutePoints — see drawRouteLine's
  // own comment for why that must stay a separate, lighter-weight effect.
  useEffect(() => {
    if (previewReadyRef.current) drawRouteLine(previewMapRef.current, previewMapRef);
    if (isFullscreen && fullReadyRef.current) drawRouteLine(fullMapRef.current, fullMapRef);
  }, [flight?.routePts, flight?.customFields?.routenTyp, isFullscreen]);
  // Redraws just the turnpoint MARKERS — on a real data change (so a newly
  // added/dragged point actually shows up) and whenever the "Punkte"
  // visibility toggle flips. Split out from the line redraw above so that
  // toggling visibility never touches the line source/layer.
  useEffect(() => {
    if (previewReadyRef.current) drawRoutePoints(previewMapRef.current, previewMapRef, previewRouteMarkersRef, false);
    if (isFullscreen && fullReadyRef.current) drawRoutePoints(fullMapRef.current, fullMapRef, fullRouteMarkersRef, showRoutePoints);
  }, [flight?.routePts, flight?.customFields?.routenTyp, isFullscreen, showRoutePoints]);

  // Cine playback: moves a dedicated glider marker along the track over
  // time, at playSpeed× real flight time. Works on the preview map too now
  // (not just fullscreen) — showing the map and the height profile at the
  // same time was the whole point, and fullscreen hides the profile.
  // Driven by requestAnimationFrame rather than setInterval so the speed
  // stays smooth and accurate regardless of frame rate hiccups.
  useEffect(() => {
    if (!isPlaying) return;
    if (playPhase === "hike" ? hikeTimed.length < 2 : track.length < 2) return;
    playLastTsRef.current = null;
    const totalSec = playPhase === "hike" ? hikeTimed[hikeTimed.length-1]._t : (track[track.length-1].timeSec - track[0].timeSec);
    const step = (ts) => {
      if (playLastTsRef.current == null) playLastTsRef.current = ts;
      const dtReal = (ts - playLastTsRef.current) / 1000;
      playLastTsRef.current = ts;
      setPlayElapsedSec(prev => {
        const next = prev + dtReal * playSpeed;
        if (next >= totalSec) {
          setIsPlaying(false);
          return totalSec;
        }
        return next;
      });
      playRafRef.current = requestAnimationFrame(step);
    };
    playRafRef.current = requestAnimationFrame(step);
    return () => { if (playRafRef.current) cancelAnimationFrame(playRafRef.current); };
  }, [isPlaying, playSpeed, playPhase, track.length, hikeTimed.length]);

  // Moves the playback marker to match playElapsedSec whenever it changes
  // (during playback, or when scrubbing manually) — interpolates between
  // the two surrounding track points for smooth sub-sample positioning.
  // Updates the preview map and, if open, the fullscreen map — the person
  // specifically wants to watch the map and the height profile together,
  // which only the (non-fullscreen) preview allows.
  useEffect(() => {
    if (!window.maptilersdk) return;
    if (playPhase === "hike" ? hikeTimed.length < 2 : track.length < 2) return;
    const sdk = window.maptilersdk;

    let lat, lon, hdg = null, alt = null, showBoot = false;
    if (playPhase === "hike") {
      const targetT = playElapsedSec;
      let i = 0;
      while (i < hikeTimed.length-2 && hikeTimed[i+1]._t < targetT) i++;
      const a = hikeTimed[i], b = hikeTimed[i+1] || a;
      const span = (b._t - a._t) || 1;
      const frac = Math.max(0, Math.min(1, (targetT - a._t) / span));
      lat = a.lat + (b.lat-a.lat)*frac; lon = a.lon + (b.lon-a.lon)*frac;
      alt = (a.ele!=null && b.ele!=null) ? a.ele + (b.ele-a.ele)*frac : (a.ele ?? b.ele ?? null);
      showBoot = true;
      if (onPlaybackPositionChange) {
        const distKm = (a._distKm||0) + ((b._distKm||a._distKm||0) - (a._distKm||0)) * frac;
        onPlaybackPositionChange(distKm);
      }
    } else {
      const targetTime = track[0].timeSec + playElapsedSec;
      let i = 0;
      while (i < track.length-2 && track[i+1].timeSec < targetTime) i++;
      const a = track[i], b = track[i+1] || a;
      const span = (b.timeSec - a.timeSec) || 1;
      const frac = Math.max(0, Math.min(1, (targetTime - a.timeSec) / span));
      lat = a.lat + (b.lat-a.lat)*frac; lon = a.lon + (b.lon-a.lon)*frac;
      alt = a.gpsAlt + ((b.gpsAlt||a.gpsAlt) - a.gpsAlt)*frac;
      const spanBack = track[Math.max(0,i-3)], spanFwd = track[Math.min(track.length-1,i+3)];
      hdg = bearingDeg(spanBack, spanFwd);

      if (onPlaybackPositionChange && cumDist.length) {
        const distKm = (cumDist[i]||0) + ((cumDist[i+1]||cumDist[i]||0) - (cumDist[i]||0)) * frac;
        onPlaybackPositionChange(distKm);
      }
    }

    const placeOn = (map, ref, showAlt) => {
      if (!map) return;
      // Rebuild (not just move) the marker element whenever its icon kind
      // needs to change — a hiking-boot emoji vs. the glider photo aren't
      // interchangeable via a simple src swap the way two glider colour
      // variants are.
      if (ref.current && ref.current._kind !== (showBoot ? "boot" : "glider")) {
        ref.current.remove();
        ref.current = null;
      }
      if (!ref.current) {
        const el = document.createElement("div");
        // position:absolute, nicht relative — siehe Kommentar bei den
        // Routen-Punkt-Markern weiter oben, gleicher Mechanismus.
        el.style.cssText = `position:absolute;width:34px;height:34px;filter:drop-shadow(0 1px 4px rgba(0,0,0,0.7));display:flex;align-items:center;justify-content:center;`;
        let img = null;
        if (showBoot) {
          el.style.fontSize = "26px";
          el.textContent = "🥾";
        } else if (gliderIcon.type === "image") {
          img = document.createElement("img");
          img.src = gliderIcon.value;
          img.style.cssText = `width:100%;height:100%;object-fit:contain;`;
          el.appendChild(img);
        } else {
          el.style.fontSize = "26px";
          el.textContent = gliderIcon.value;
        }
        if (showAlt) {
          const altEl = document.createElement("span");
          altEl.style.cssText = `position:absolute;left:calc(100% + 4px);top:50%;transform:translateY(-50%);color:#dc2626;font:800 13px -apple-system,sans-serif;white-space:nowrap;`;
          el.appendChild(altEl);
          ref._altEl = altEl;
        } else {
          ref._altEl = null;
        }
        const marker = new sdk.Marker({ element: el, rotationAlignment: showBoot?"map":"viewport", pitchAlignment: showBoot?"map":"viewport" }).setLngLat([lon, lat]).addTo(map);
        ref.current = marker;
        ref.current._imgEl = img;
        ref.current._altEl = ref._altEl;
        ref.current._kind = showBoot ? "boot" : "glider";
      } else {
        ref.current.setLngLat([lon, lat]);
      }
      // Fixed (non-rotating) during the hike phase, as requested — only
      // the flight's own glider marker turns to face the actual heading.
      if (!showBoot && ref.current._imgEl) ref.current._imgEl.style.transform = `rotate(${hdg}deg)`;
      if (ref.current._altEl) ref.current._altEl.textContent = (alt!=null ? Math.round(alt) : "")+"m";
      // Follow while zoomed to a segment: once the marker leaves the
      // currently visible area, jump (same zoom level, so same-size view —
      // not a smooth pan) to a fresh view recentred on it.
      if (highlightRange && isPlaying && map.getBounds && !map.getBounds().contains([lon, lat])) {
        map.jumpTo({ center: [lon, lat], zoom: map.getZoom() });
      }
    };
    // Im 3D-Satellit folgt der Schirm-Marker der höhenkorrekten gelben
    // Linie (createAltitudeLineLayer) statt der bodengebundenen 2D-Linie —
    // sdk.Marker (placeOn oben) kennt nur lon/lat (plus ggf. Terrainhöhe am
    // Boden), keine frei wählbare Flughöhe. Deshalb hier eine eigene,
    // manuell positionierte DOM-Markierung: die Bildschirm-Position wird
    // pro gerendertem Kartenframe direkt aus derselben Projektionsmatrix
    // wie die gelbe Linie berechnet (layer.projectPoint), inkl. echter
    // GPS-Höhe — bleibt damit auch bei Kamerabewegung während des
    // Abspielens exakt auf der Linie.
    const place3DOn = (map, ref, layer) => {
      if (!map || !layer) return;
      if (ref.current && ref.current.kind !== (showBoot ? "boot" : "glider")) {
        ref.current.el.remove();
        ref.current.offRender();
        ref.current = null;
      }
      if (!ref.current) {
        const el = document.createElement("div");
        el.style.cssText = `position:absolute;left:0;top:0;width:34px;height:34px;margin-left:-17px;margin-top:-17px;pointer-events:none;`;
        // iconWrap trägt die Neigung/Drehung getrennt vom äusseren el (das
        // nur die Bildschirmposition setzt) — sonst würde die daneben
        // positionierte Höhenangabe (altEl) mitgekippt und schräg/
        // schwer lesbar.
        const iconWrap = document.createElement("div");
        iconWrap.style.cssText = `width:100%;height:100%;display:flex;align-items:center;justify-content:center;filter:drop-shadow(0 1px 4px rgba(0,0,0,0.7));`;
        el.appendChild(iconWrap);
        if (showBoot) {
          iconWrap.style.fontSize = "26px";
          iconWrap.textContent = "🥾";
        } else if (gliderIcon.type === "image") {
          const img = document.createElement("img");
          img.src = gliderIcon.value;
          img.style.cssText = `width:100%;height:100%;object-fit:contain;`;
          iconWrap.appendChild(img);
        } else {
          iconWrap.style.fontSize = "26px";
          iconWrap.textContent = gliderIcon.value;
        }
        const altEl = document.createElement("span");
        altEl.style.cssText = `position:absolute;left:calc(100% + 4px);top:50%;transform:translateY(-50%);color:#dc2626;font:800 13px -apple-system,sans-serif;white-space:nowrap;`;
        el.appendChild(altEl);
        map.getCanvasContainer().appendChild(el);
        // state hält die jeweils aktuelle Position (+ Flugrichtung). Der
        // render-Listener unten deckt nur die Kamerabewegung ab (Pan/Zoom/
        // Kippen während pausiertem Abspielen) — MapLibre zeichnet aber nur
        // neu, wenn sich am Kartenbild selbst etwas ändert, nicht
        // automatisch bei jeder Änderung von playElapsedSec. Direkt nach
        // dem Terrain-Aufbau (kein Kamerawechsel mehr, Karte "idle") blieb
        // der Marker deshalb an der zuletzt gerenderten Stelle hängen,
        // obwohl state sich längst weiterbewegt hatte — update() wird
        // deshalb unten bei jedem Effekt-Durchlauf zusätzlich direkt
        // aufgerufen, nicht nur hier einmalig über map.on("render", …)
        // gebunden.
        const state = { lon: 0, lat: 0, alt: 0, hdg: 0 };
        const update = () => {
          const p = layer.projectPoint(state.lon, state.lat, state.alt);
          if (!p) { el.style.display = "none"; return; }
          el.style.display = "block";
          el.style.transform = `translate(${p.x}px, ${p.y}px)`;
          // Dieselbe Neigung wie die Landschaft (rotateX um den aktuellen
          // Kamera-Pitch) — ohne das "schwebt" das Symbol sichtbar über
          // dem gekippten Gelände statt flach darauf zu liegen. perspective
          // sorgt für die optische Verkürzung dabei, wie bei MapLibres
          // eigenen pitchAlignment:"map"-Markern (die der Schirm/Wander-
          // schuh hier nicht nutzen kann, da sie manuell positioniert
          // werden statt über sdk.Marker).
          const pitch = (typeof map.getPitch === "function") ? map.getPitch() : 0;
          const hdgPart = (!showBoot && state.hdg != null) ? ` rotateZ(${state.hdg}deg)` : "";
          iconWrap.style.transform = `perspective(500px) rotateX(${pitch}deg)${hdgPart}`;
        };
        map.on("render", update);
        ref.current = { el, altEl, kind: showBoot ? "boot" : "glider", state, update, offRender: () => map.off("render", update) };
      }
      const m = ref.current;
      m.state.lon = lon; m.state.lat = lat; m.state.alt = alt; m.state.hdg = hdg;
      m.altEl.textContent = (alt!=null ? Math.round(alt) : "")+"m";
      m.update();
    };

    if (previewReadyRef.current) placeOn(previewMapRef.current, previewPlayMarkerRef, false);
    if (isFullscreen && fullReadyRef.current) {
      if (satelliteMode && altitudeLineLayerRef.current) {
        if (playMarkerRef.current) { playMarkerRef.current.remove(); playMarkerRef.current = null; }
        place3DOn(fullMapRef.current, play3DMarkerRef, altitudeLineLayerRef.current);
      } else {
        if (play3DMarkerRef.current) { play3DMarkerRef.current.el.remove(); play3DMarkerRef.current.offRender(); play3DMarkerRef.current = null; }
        placeOn(fullMapRef.current, playMarkerRef, true);
      }
    }
  }, [playElapsedSec, isFullscreen, playPhase, satelliteMode]);

  // Cleans up the fullscreen-specific playback marker whenever fullscreen
  // closes (playback itself keeps going — it's shared with the preview
  // now, not fullscreen-only), and resets everything when the flight
  // changes so a stale marker never lingers into the next map instance.
  useEffect(() => {
    if (!isFullscreen && playMarkerRef.current) { playMarkerRef.current.remove(); playMarkerRef.current = null; }
    if (!isFullscreen && play3DMarkerRef.current) { play3DMarkerRef.current.el.remove(); play3DMarkerRef.current.offRender(); play3DMarkerRef.current = null; }
  }, [isFullscreen]);
  useEffect(() => {
    setIsPlaying(false);
    setPlayElapsedSec(0);
    setPlayPhase((flight?.hikeTrack?.length || 0) > 1 ? "hike" : "flight");
    if (playMarkerRef.current) { playMarkerRef.current.remove(); playMarkerRef.current = null; }
    if (play3DMarkerRef.current) { play3DMarkerRef.current.el.remove(); play3DMarkerRef.current.offRender(); play3DMarkerRef.current = null; }
    if (previewPlayMarkerRef.current) { previewPlayMarkerRef.current.remove(); previewPlayMarkerRef.current = null; }
    if (onPlaybackPositionChange) onPlaybackPositionChange(null);
  }, [flight?.id]);

  // Opens the track in GPS Visualizer as an alternative map view — POSTs the
  // data directly (no file hosting needed, per gpsvisualizer.com/misc/
  // post_example.html), so it works straight from whatever's already in
  // IndexedDB. CSV rather than GPX since GPS Visualizer's own docs recommend
  // it for on-the-fly data ("easiest to deal with"), and the track is
  // thinned to a sane point count first — thousands of raw 1-second fixes
  // don't add visible detail a few hundred evenly-spaced points wouldn't,
  // and GPS Visualizer's own docs warn that very long tracklogs (especially
  // with colorization on) can make the browser struggle.
  const openInGpsVisualizer = (e) => {
    e.stopPropagation();
    if (!track.length) return;
    const maxPoints = 1500;
    const step = Math.max(1, Math.ceil(track.length / maxPoints));
    const rows = ["type,latitude,longitude,altitude,time"];
    for (let i = 0; i < track.length; i += step) {
      const p = track[i];
      const iso = new Date(p.timeSec*1000).toISOString();
      rows.push(`T,${p.lat},${p.lon},${p.gpsAlt},${iso}`);
    }
    // Der letzte Punkt (Landung) fehlt sonst, sobald track.length kein
    // Vielfaches von step ist (der Normalfall) — die Schleife oben trifft
    // ihn dann nie genau.
    const lastIdx = track.length - 1;
    if (lastIdx >= 0 && lastIdx % step !== 0) {
      const p = track[lastIdx];
      const iso = new Date(p.timeSec*1000).toISOString();
      rows.push(`T,${p.lat},${p.lon},${p.gpsAlt},${iso}`);
    }
    const csv = rows.join("\n");
    const form = document.createElement("form");
    form.action = "https://www.gpsvisualizer.com/map";
    form.method = "POST";
    form.target = "_blank";
    const fields = {
      format: "leaflet",
      trk_colorize: gpsvColorBy,
      units: "metric",
      filename: `${flight?.name || "flug"}.csv`,
      data: csv,
    };
    for (const [name, value] of Object.entries(fields)) {
      const input = document.createElement("input");
      input.type = "hidden";
      input.name = name;
      input.value = value;
      form.appendChild(input);
    }
    document.body.appendChild(form);
    form.submit();
    document.body.removeChild(form);
  };

  return (
    <>
      <div style={{position:"relative"}} onClick={()=>{ if (hasMap) setIsFullscreen(true); }}>
        <div ref={previewDivRef} style={{width:"100%",aspectRatio:"3/2",background:"#040e20",borderRadius:10,overflow:"hidden",cursor:hasMap?"pointer":"default"}} />
      </div>
      {controlsSlot && hasMap && ReactDOM.createPortal(
        <>
          {(flight?.track?.length > 1 || hasHike) && (
            <>
              <button onClick={togglePlay}
                title={isPlaying?"Pause":(hasHike ? (playPhase==="hike"?"Hike abspielen":"Flug abspielen") : "Abspielen")}
                style={{flex:"1 1 0",minWidth:0,height:34,boxSizing:"border-box",background:isPlaying?"#dc2626":"#16a34a",border:"none",borderRadius:8,color:"#fff",fontSize:14,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:3}}>
                {isPlaying ? "⏸" : "▶"}{hasHike && <span style={{fontSize:11}}>{playPhase==="hike"?"🥾":"🪂"}</span>}
              </button>
              <div style={{position:"relative",flex:"1 1 0",minWidth:0}} onClick={e=>e.stopPropagation()}>
                <button onClick={()=>setPlayPickerOpen(o=>!o)}
                  style={{width:"100%",height:34,boxSizing:"border-box",background:"#1e40af",border:"none",borderRadius:8,color:"#fff",fontSize:12,fontWeight:800,cursor:"pointer"}}>
                  {playSpeed}×▾
                </button>
                {playPickerOpen && (
                  <div onClick={e=>{e.stopPropagation();setPlayPickerOpen(false);}}
                    style={{position:"absolute",bottom:"calc(100% + 4px)",left:0,background:"#14253a",border:"1px solid rgba(255,255,255,0.15)",borderRadius:10,padding:4,boxShadow:"0 8px 24px rgba(0,0,0,0.5)",display:"flex",flexDirection:"column",gap:2,minWidth:56,zIndex:10}}>
                    {[1,2,5,10,20,50,100].map(sp=>(
                      <button key={sp} onClick={()=>{setPlaySpeed(sp);setPlayPickerOpen(false);}}
                        style={{background:sp===playSpeed?"rgba(125,211,252,0.2)":"transparent",border:"none",borderRadius:6,padding:"5px 8px",color:sp===playSpeed?"#7dd3fc":"#e8f4fd",fontSize:12,fontWeight:sp===playSpeed?700:400,cursor:"pointer",textAlign:"left"}}>
                        {sp}×
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {/* Right next to Speed now (not at the row's end).
                  Colour-coded to match its own button (same green as
                  Play) instead of text labels — same idea as Zoom↺
                  matching the Zoom tile's colour below. */}
              {playElapsedSec > 0 && (
                <button onClick={()=>{setIsPlaying(false);setPlayElapsedSec(0);}}
                  title="Zurück zum Start"
                  style={{flex:"1 1 0",minWidth:0,height:34,boxSizing:"border-box",background:"rgba(22,163,74,0.18)",border:"1px solid rgba(22,163,74,0.4)",borderRadius:8,color:"#4ade80",fontSize:16,cursor:"pointer"}}>
                  ↺
                </button>
              )}
            </>
          )}
          {flight?.track?.length > 0 && (
            // Zu einer gemeinsamen Kachel zusammengefasst (gehören inhaltlich
            // zusammen: GPS-Visualizer-Link + dessen Einfärbungs-Modus) und
            // per order ans Ende der Reihe verschoben — die Zoom-Kachel(n)
            // (order:0, Standard) rücken dadurch automatisch nach links vor.
            <div style={{flex:"3 1 0",minWidth:0,height:34,boxSizing:"border-box",background:"rgba(255,255,255,0.05)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,display:"flex",overflow:"hidden",order:1}}>
              <button onClick={openInGpsVisualizer} title="In GPS Visualizer öffnen"
                style={{flex:"1 1 0",minWidth:0,height:"100%",boxSizing:"border-box",background:"transparent",border:"none",borderRight:"1px solid rgba(255,255,255,0.1)",color:"rgba(232,244,253,0.7)",fontSize:15,cursor:"pointer"}}>
                🗺️
              </button>
              <button onClick={()=>setGpsvColorBy("altitude")} title="Höhe"
                style={{flex:"1 1 0",minWidth:0,height:"100%",boxSizing:"border-box",background:gpsvColorBy==="altitude"?"rgba(125,211,252,0.25)":"transparent",border:"none",borderRight:"1px solid rgba(255,255,255,0.1)",color:gpsvColorBy==="altitude"?"#7dd3fc":"rgba(232,244,253,0.6)",fontSize:12,fontWeight:700,cursor:"pointer"}}>
                ASL
              </button>
              <button onClick={()=>setGpsvColorBy("climb")} title="Steigen/Sinken"
                style={{flex:"1 1 0",minWidth:0,height:"100%",boxSizing:"border-box",background:gpsvColorBy==="climb"?"rgba(125,211,252,0.25)":"transparent",border:"none",color:gpsvColorBy==="climb"?"#7dd3fc":"rgba(232,244,253,0.6)",fontSize:12,fontWeight:700,cursor:"pointer"}}>
                m/s
              </button>
            </div>
          )}
        </>,
        controlsSlot
      )}
      {isFullscreen && (
        <div
          style={{position:"fixed",inset:0,background:"#000",zIndex:200,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",overflow:"hidden"}}
        >
          {/* height:100% statt einem vh-Anteil — vh berechnet sich auf iOS
              Safari gegen die grösstmögliche (Chrome eingeklappte)
              Viewport-Höhe, nicht gegen die gerade tatsächlich sichtbare.
              Der äussere Wrapper (position:fixed, inset:0) folgt dem echten
              aktuellen Viewport zuverlässig; height:100% übernimmt das 1:1,
              ohne das Rätselraten um vh. War vermutlich die eigentliche
              Ursache dafür, dass die Karte je nach Safari-Chrome-Zustand
              unterschiedlich hoch wurde und in den Button-Bereich oben
              hineinwuchs. */}
          <div ref={fullDivRef} style={{width:"100%",height:"100%"}} />
          {(flight?.track?.length > 1 || hasHike) && (
            // transform:translateZ(0) zwingt den Browser, dieses Overlay in
            // eine eigene Compositing-Ebene zu heben — auf iOS Safari kann
            // sonst die WebGL-Canvas der Karte während einer aktiven
            // Zoom-/Pan-Geste kurzzeitig über normal positionierte
            // Geschwister-Elemente geraten, unabhängig von z-index.
            <div style={{position:"absolute",bottom:"calc(env(safe-area-inset-bottom, 0px) + 10px)",right:14,display:"flex",gap:6,alignItems:"center",transform:"translateZ(0)",zIndex:5}}>
              <button onClick={togglePlay}
                title={isPlaying?"Pause":(hasHike ? (playPhase==="hike"?"Hike abspielen":"Flug abspielen") : "Abspielen")}
                style={{background:isPlaying?"#dc2626":"#16a34a",border:"none",borderRadius:20,width:40,height:40,color:"#fff",fontSize:17,cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:0,boxShadow:"0 2px 10px rgba(0,0,0,0.5)"}}>
                {isPlaying ? "⏸" : "▶"}{hasHike && <span style={{fontSize:9,lineHeight:1}}>{playPhase==="hike"?"🥾":"🪂"}</span>}
              </button>
              <div style={{position:"relative"}}>
                <button onClick={()=>setPlayPickerOpen(o=>!o)}
                  style={{background:"#1e40af",border:"none",borderRadius:20,padding:"9px 14px",color:"#fff",fontSize:13,fontWeight:800,cursor:"pointer",boxShadow:"0 2px 10px rgba(0,0,0,0.5)"}}>
                  {playSpeed}× ▾
                </button>
                {playPickerOpen && (
                  <div onClick={()=>setPlayPickerOpen(false)}
                    style={{position:"absolute",bottom:"calc(100% + 4px)",right:0,background:"#14253a",border:"1px solid rgba(255,255,255,0.15)",borderRadius:10,padding:4,boxShadow:"0 8px 24px rgba(0,0,0,0.5)",display:"flex",flexDirection:"column",gap:2,minWidth:64}}>
                    {[1,2,5,10,20,50,100].map(sp=>(
                      <button key={sp} onClick={()=>{setPlaySpeed(sp);setPlayPickerOpen(false);}}
                        style={{background:sp===playSpeed?"rgba(125,211,252,0.2)":"transparent",border:"none",borderRadius:6,padding:"6px 10px",color:sp===playSpeed?"#7dd3fc":"#e8f4fd",fontSize:13,fontWeight:sp===playSpeed?700:400,cursor:"pointer",textAlign:"left"}}>
                        {sp}×
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {playElapsedSec > 0 && (
                <button onClick={()=>{setIsPlaying(false);setPlayElapsedSec(0);}}
                  title="Zurück zum Start"
                  style={{background:"rgba(10,15,25,0.7)",border:"1px solid rgba(255,255,255,0.3)",borderRadius:20,width:40,height:40,color:"#fff",fontSize:15,cursor:"pointer",boxShadow:"0 2px 10px rgba(0,0,0,0.5)"}}>
                  ↺
                </button>
              )}
            </div>
          )}
          {flight?.track?.length > 0 && (
            <button onClick={openInGpsVisualizer}
              style={{position:"absolute",bottom:"calc(env(safe-area-inset-bottom, 0px) + 10px)",left:14,background:"rgba(10,15,25,0.7)",border:"1px solid rgba(255,255,255,0.25)",borderRadius:20,padding:"6px 14px",color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer",boxShadow:"0 2px 10px rgba(0,0,0,0.5)",transform:"translateZ(0)",zIndex:5}}>
              🗺️ GPS Visualizer
            </button>
          )}
          {flight?.routePts?.length > 1 && (
            // Ein gemeinsamer Flex-Container statt zweier unabhängig mit
            // festen px-Offsets positionierter Knöpfe — sonst können sich
            // die beiden bei knappem Abstand überlappen/gegenseitig
            // verdecken (auf iOS zusätzlich verschärft durch
            // env(safe-area-inset-top), das sich beim Scrollen/Verschieben
            // der Karte kurzzeitig ändert).
            <div style={{position:"absolute",top:"calc(env(safe-area-inset-top, 0px) + 10px)",left:14,display:"flex",flexDirection:"column",gap:8,zIndex:5,transform:"translateZ(0)"}}>
              <button onClick={()=>setShowRoutePoints(v=>!v)}
                title="Wendepunkte ein-/ausblenden"
                style={{background:showRoutePoints?"#facc15":"rgba(10,15,25,0.7)",border:`1px solid ${showRoutePoints?"#78350f":"rgba(255,255,255,0.25)"}`,borderRadius:20,padding:"6px 14px",color:showRoutePoints?"#78350f":"#fff",fontSize:12,fontWeight:700,cursor:"pointer",boxShadow:"0 2px 10px rgba(0,0,0,0.5)"}}>
                📍 Punkte
              </button>
              {onRoutePointAdd && showRoutePoints && (
                <button onClick={()=>setAddPointMode(m=>!m)}
                  title="Punkt hinzufügen: Karte antippen, um an dieser Stelle einen neuen Wendepunkt einzufügen"
                  style={{background:addPointMode?"#facc15":"rgba(10,15,25,0.7)",border:`1px solid ${addPointMode?"#78350f":"rgba(255,255,255,0.25)"}`,borderRadius:20,padding:"6px 14px",color:addPointMode?"#78350f":"#fff",fontSize:12,fontWeight:700,cursor:"pointer",boxShadow:"0 2px 10px rgba(0,0,0,0.5)"}}>
                  + Punkt{addPointMode ? " (antippen zum Setzen)" : ""}
                </button>
              )}
            </div>
          )}
          <button onClick={toggleSatelliteMode}
            title={satelliteMode ? "Zur 2D-Ansicht wechseln" : "Zur 3D-Satellit-Ansicht wechseln"}
            style={{position:"absolute",top:"calc(env(safe-area-inset-top, 0px) + 10px)",right:54,background:satelliteMode?"#1e40af":"rgba(10,15,25,0.7)",border:`1px solid ${satelliteMode?"#60a5fa":"rgba(255,255,255,0.25)"}`,borderRadius:20,width:32,height:32,color:"#fff",fontSize:15,cursor:"pointer",boxShadow:"0 2px 10px rgba(0,0,0,0.5)",transform:"translateZ(0)",zIndex:5}}>
            {satelliteMode ? "🗺️" : "🛰️"}
          </button>
          <button onClick={()=>setIsFullscreen(false)}
            style={{position:"absolute",top:"calc(env(safe-area-inset-top, 0px) + 10px)",right:14,background:"rgba(10,15,25,0.7)",border:"1px solid rgba(255,255,255,0.25)",borderRadius:20,width:32,height:32,color:"#fff",fontSize:16,cursor:"pointer",boxShadow:"0 2px 10px rgba(0,0,0,0.5)",transform:"translateZ(0)",zIndex:5}}>
            ✕
          </button>
          {satelliteMode && (
            // Kippen per Button statt nur per (auf iOS unzuverlässiger)
            // Zwei-Finger-Geste — siehe adjustPitch. Rechter Rand, vertikal
            // mittig: alle vier Ecken sind bereits belegt.
            <div style={{position:"absolute",top:"50%",right:14,transform:"translateY(-50%) translateZ(0)",display:"flex",flexDirection:"column",gap:6,zIndex:5}}>
              <button onClick={()=>adjustPitch(15)} title="Steiler kippen"
                style={{background:"rgba(10,15,25,0.7)",border:"1px solid rgba(255,255,255,0.25)",borderRadius:20,width:32,height:32,color:"#fff",fontSize:17,fontWeight:700,cursor:"pointer",boxShadow:"0 2px 10px rgba(0,0,0,0.5)"}}>
                +
              </button>
              <button onClick={()=>adjustPitch(-15)} title="Flacher kippen"
                style={{background:"rgba(10,15,25,0.7)",border:"1px solid rgba(255,255,255,0.25)",borderRadius:20,width:32,height:32,color:"#fff",fontSize:17,fontWeight:700,cursor:"pointer",boxShadow:"0 2px 10px rgba(0,0,0,0.5)"}}>
                −
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

// ── FlightProfile ────────────────────────────────────────────────────────
// Altitude-over-distance chart: the flight trace itself (colour-coded by
// altitude, same red→blue scale as the map) plus a brown ground/terrain
// profile drawn underneath it, sourced from Open-Meteo's free Elevation API
// (open-meteo.com/en/docs/elevation-api — no key needed, CORS-enabled,
// worldwide 90m-resolution DEM, explicitly suited to exactly this: getting
// height-above-ground for a track). Only ~80 evenly distance-spaced points
// are sent (one batched request) rather than the whole track, since terrain
// doesn't need 1-second resolution to look right and Open-Meteo caps
// batches at 100 coordinates anyway.
// Compact standalone elevation profile for the Hike-GPX portion (if any) —
// deliberately simple (no zoom/pan, unlike the main flight profile below)
// since it's a secondary/supplementary chart. Green line matching the
// map's own Hike-route colour; syncs its own marker to the cine playback's
// hike phase.
function HikeProfile({ flight, playbackDistanceKm, isPlaybackActive, playbackPhase }) {
  const canvasRef = useRef(null);
  const pts = flight?.hikeTrack || [];
  const showPlayback = isPlaybackActive && playbackPhase === "hike" && playbackDistanceKm != null;

  const { distances, elevations, totalDist } = useMemo(() => {
    if (pts.length < 2) return { distances: [], elevations: [], totalDist: 0 };
    const d = [0], e = [pts[0].ele ?? 0];
    for (let i = 1; i < pts.length; i++) {
      d.push(d[i-1] + (haversineDistKm(pts[i-1], pts[i]) || 0));
      e.push(pts[i].ele ?? e[i-1]);
    }
    return { distances: d, elevations: e, totalDist: d[d.length-1] || 0 };
  }, [pts]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || distances.length < 2) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const W = rect.width, H = 70;
    canvas.width = W*dpr; canvas.height = H*dpr;
    canvas.style.height = H+"px";
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0,0,canvas.width,canvas.height);
    const padL = 34*dpr, padR = 8*dpr, padT = 8*dpr, padB = 16*dpr;
    const plotW = canvas.width-padL-padR, plotH = canvas.height-padT-padB;
    const minE = Math.min(...elevations), maxE = Math.max(...elevations, minE+1);
    const eRange = maxE-minE || 1;
    const xPos = d => padL + (d/totalDist)*plotW;
    const yPos = e => padT + plotH - ((e-minE)/eRange)*plotH;

    ctx.strokeStyle = "rgba(255,255,255,0.15)"; ctx.lineWidth = 1*dpr;
    ctx.beginPath(); ctx.moveTo(padL,padT); ctx.lineTo(padL,padT+plotH); ctx.lineTo(padL+plotW,padT+plotH); ctx.stroke();

    ctx.strokeStyle = "#16a34a"; ctx.lineWidth = 2*dpr;
    ctx.beginPath();
    distances.forEach((d,i) => { const x=xPos(d), y=yPos(elevations[i]); i===0?ctx.moveTo(x,y):ctx.lineTo(x,y); });
    ctx.stroke();

    ctx.fillStyle = "rgba(232,244,253,0.5)"; ctx.font = `${9*dpr}px -apple-system,sans-serif`;
    ctx.textAlign = "right";
    ctx.fillText(Math.round(maxE)+"m", padL-4*dpr, padT+8*dpr);
    ctx.fillText(Math.round(minE)+"m", padL-4*dpr, padT+plotH);
    ctx.textAlign = "left"; ctx.fillText("0.0 km", padL, padT+plotH+13*dpr);
    ctx.textAlign = "right"; ctx.fillText(totalDist.toFixed(1)+" km", padL+plotW, padT+plotH+13*dpr);

    if (showPlayback) {
      let i = 0;
      while (i < distances.length-2 && distances[i+1] < playbackDistanceKm) i++;
      const a = distances[i], b = distances[i+1] ?? a;
      const frac = Math.max(0, Math.min(1, (playbackDistanceKm-a)/((b-a)||1)));
      const ex = elevations[i] + ((elevations[i+1]??elevations[i]) - elevations[i])*frac;
      const px = xPos(playbackDistanceKm), py = yPos(ex);
      ctx.save();
      ctx.setLineDash([3*dpr,3*dpr]);
      ctx.strokeStyle = "rgba(74,222,128,0.7)"; ctx.lineWidth = 1*dpr;
      ctx.beginPath(); ctx.moveTo(px,padT); ctx.lineTo(px,padT+plotH); ctx.stroke();
      ctx.restore();
      ctx.fillStyle = "#4ade80";
      ctx.beginPath(); ctx.arc(px,py,4*dpr,0,Math.PI*2); ctx.fill();
    }
  }, [distances, elevations, totalDist, playbackDistanceKm, showPlayback]);

  if (pts.length < 2) return null;
  return (
    <div style={{marginBottom:10}}>
      <div style={{fontSize:10,fontWeight:700,color:"#4ade80",letterSpacing:1.5,textTransform:"uppercase",marginBottom:6}}>🥾 Hike-Höhenprofil</div>
      <div style={{borderRadius:14,overflow:"hidden",border:"1px solid rgba(74,222,128,0.15)",background:"#040e20"}}>
        <canvas ref={canvasRef} style={{width:"100%",display:"block"}} />
      </div>
    </div>
  );
}

function FlightProfile({ flight, onPositionChange, playbackDistanceKm: rawPlaybackDistanceKm, isPlaybackActive, playbackPhase, controlsSlot, isWide, gpsvColorBy }) {
  const canvasRef = useRef(null);
  const [groundProfile, setGroundProfile] = useState(null);
  const [groundError, setGroundError] = useState(false);
  // Stepped zoom (1-8) replaces the earlier pinch-gesture zoom, which kept
  // conflicting with the page's own swipe-between-flights gesture no matter
  // how it was tuned. panPos (0-1) is a separate slider for where the
  // zoomed window sits along the flight — 0.5 (default) centres it, 0 pins
  // it to the start, 1 to the end.
  const [zoomLevel, setZoomLevel] = useState(1);
  const [panPos, setPanPos] = useState(0.5);
  const [zoomPickerOpen, setZoomPickerOpen] = useState(false);
  const viewScale = zoomLevel;
  // panPos (0-1) is the window's CENTRE position across the whole flight —
  // 0 puts the centre exactly at the start, 1 exactly at landing. This is
  // deliberately NOT clamped to keep the whole window inside [0,1]: doing
  // that meant the centre (and the map's reference marker, which tracks
  // this same point) could never get closer than half a window-width from
  // either end. Left unclamped, the window can extend past the actual
  // flown distance at one edge when centred near start/landing — nothing
  // draws there since the track has no points beyond [0, totalDist]
  // anyway, so it just reads as empty space rather than an error.
  const viewStart = panPos - (1/viewScale)/2;
  const track = flight?.track || [];

  // Hike-GPX portion (if any) — prepended onto the same distance axis as
  // the flight, in its own (unscaled) real km. Zoom/pan below applies to
  // the combined range, not just the flight.
  const hikePts = flight?.hikeTrack || [];
  const { hikeDist, hikeElev, hikeOffsetKm } = useMemo(() => {
    if (hikePts.length < 2) return { hikeDist: [], hikeElev: [], hikeOffsetKm: 0 };
    const d = [0], e = [hikePts[0].ele ?? 0];
    for (let i = 1; i < hikePts.length; i++) {
      d.push(d[i-1] + (haversineDistKm(hikePts[i-1], hikePts[i]) || 0));
      e.push(hikePts[i].ele ?? e[i-1]);
    }
    return { hikeDist: d, hikeElev: e, hikeOffsetKm: d[d.length-1] || 0 };
  }, [hikePts]);

  const rawDistances = useMemo(() => {
    if (!track.length) return [];
    const d = [0];
    for (let i = 1; i < track.length; i++) {
      d.push(d[i-1] + (haversineDistKm(track[i-1], track[i]) || 0));
    }
    return d;
  }, [track]);
  const rawTotalDist = rawDistances[rawDistances.length-1] || 0;
  // The manually-entered Distanz field is the number the person actually
  // trusts (their real XContest score, typed in by hand) — rather than
  // trying to approximate that algorithm in-browser, the whole distance
  // axis is proportionally rescaled so it lands exactly on that value,
  // while keeping the flown path's shape (relative proportions between
  // points) intact. Falls back to the raw flown distance, unscaled, if no
  // manual value has been entered for this flight.
  const manualDist = parseFloat(getDisplayDistance(flight)) || 0;
  const scale = (manualDist > 0 && rawTotalDist > 0) ? manualDist/rawTotalDist : 1;
  // Flight distances offset by the hike's own length, so both sit on one
  // continuous axis: [0, hikeOffsetKm] is the hike, [hikeOffsetKm,
  // totalDist] is the flight.
  const distances = useMemo(() => rawDistances.map(d => d*scale + hikeOffsetKm), [rawDistances, scale, hikeOffsetKm]);
  const totalDist = distances[distances.length-1] || hikeOffsetKm || 0;

  // Geglättete Steig-/Sinkrate pro Trackpunkt (m/s) — gleicher 30-Sample-
  // Moving-Average-Ansatz wie Max.Steigen/Max.Sinken in analyzeIGC, hier
  // aber für jeden Punkt statt nur den Extremwert, damit die lokale Anzeige
  // an der Y-Achse (im m/s-Modus) einen Wert zum jeweiligen Track-Index hat.
  const flightClimbRates = useMemo(() => {
    if (track.length < 2) return [];
    const hasBaro = track.some(p => p.pAlt != null);
    const altKey = hasBaro ? "pAlt" : "gpsAlt";
    const SMA_SAMPLES = 30;
    const rates = new Array(track.length).fill(0);
    let sum = 0;
    const buf = [];
    for (let i = 1; i < track.length; i++) {
      const a = track[i-1][altKey], b = track[i][altKey];
      const dt = track[i].timeSec - track[i-1].timeSec;
      if (a == null || b == null || dt <= 0) { rates[i] = rates[i-1]; continue; }
      const rate = (b - a) / dt;
      buf.push(rate); sum += rate;
      if (buf.length > SMA_SAMPLES) sum -= buf.shift();
      rates[i] = sum / buf.length;
    }
    rates[0] = rates[1] || 0;
    return rates;
  }, [track]);

  // Converts a playback position (reported as hike-relative km during the
  // hike phase, or flight-relative km during the flight phase — see
  // FlightMap) into this chart's combined-axis km.
  const playbackDistanceKm = rawPlaybackDistanceKm == null ? null
    : (playbackPhase === "hike" ? rawPlaybackDistanceKm : rawPlaybackDistanceKm*scale + hikeOffsetKm);

  // Cine-playback follow: while zoomed in, once the glider's position
  // (reported by FlightMap, same "raw km" basis distances[] uses) leaves
  // the currently visible window, jump (not smooth-scroll) to a same-size
  // window that starts right at the glider — "gleichgrosser Kartenausschnitt
  // weiterspringend", matching the map's own jump-to-follow behaviour.
  useEffect(() => {
    if (!isPlaybackActive || playbackDistanceKm == null || zoomLevel <= 1 || !totalDist) return;
    const windowFrac = 1/zoomLevel;
    const curStart = viewStart;
    const curEnd = viewStart + windowFrac;
    const posFrac = playbackDistanceKm / totalDist;
    if (posFrac < curStart || posFrac > curEnd) {
      setPanPos(Math.max(0, Math.min(1, posFrac + windowFrac/2)));
    }
  }, [playbackDistanceKm, isPlaybackActive, zoomLevel, totalDist]);

  useEffect(() => { setZoomLevel(1); setPanPos(0.5); }, [flight?.id]);
  useEffect(() => {
    profileZoomActive = zoomLevel > 1;
    return () => { profileZoomActive = false; };
  }, [zoomLevel]);

  // Tells the map above what part of the flight (in the flight's own,
  // unscaled distance units — the manual-Distanz proportional rescale only
  // affects the axis display here, not the underlying track) the current
  // zoomed excerpt covers, so it can zoom to match and drop a marker at its
  // centre. Only while actually zoomed in; at 1× there's no excerpt to
  // match, so the map goes back to showing the whole flight.
  useEffect(() => {
    if (!onPositionChange) return;
    if (zoomLevel <= 1 || !totalDist) { onPositionChange(null); return; }
    const visStart = viewStart * totalDist;
    const visEnd = visStart + totalDist/viewScale;
    const overallCenter = (visStart+visEnd)/2;
    const result = {};
    // Only ONE reference marker/segment is reported — matching whichever
    // segment the *overall* window centre falls into, the exact same
    // point the red altitude/time label above reads from. Previously both
    // a hike and a flight marker could show at once when the window
    // spanned the boundary, while the label only ever showed one of them
    // — map and profile disagreeing about "the" reference point even
    // outside of cine playback (pure manual pan/zoom).
    if (overallCenter <= hikeOffsetKm && hikeOffsetKm > 0) {
      const hs = Math.max(0, visStart), he = Math.min(hikeOffsetKm, visEnd);
      result.hikeStart = hs; result.hikeEnd = he; result.hikeCenter = overallCenter;
    } else {
      const toRaw = d => scale > 0 ? Math.max(0, d-hikeOffsetKm) / scale : Math.max(0, d-hikeOffsetKm);
      const fs = Math.max(hikeOffsetKm, visStart), fe = Math.min(totalDist, visEnd);
      result.start = toRaw(fs); result.end = toRaw(fe); result.center = toRaw(overallCenter);
    }
    onPositionChange(result);
  }, [zoomLevel, viewStart, viewScale, totalDist, scale, hikeOffsetKm]);

  // Swipe-to-pan directly on the chart, active only while zoomed (>1×) —
  // the page-level swipe-between-flights gesture is already fully disabled
  // during this time via profileZoomActive, so this can freely claim any
  // horizontal drag without the two competing. zoomLevelRef/panPosRef avoid
  // reading stale values from the closure captured when the effect last
  // bound its listeners.
  const zoomLevelRef = useRef(zoomLevel);
  const panPosRef = useRef(panPos);
  useEffect(() => { zoomLevelRef.current = zoomLevel; }, [zoomLevel]);
  useEffect(() => { panPosRef.current = panPos; }, [panPos]);
  const panGestureRef = useRef(null);
  // 2-Finger-Spreizgeste zum Zoomen (stufenlos 1-8×, wie die Auswahlliste
  // oben es auch begrenzt) — zoomt um den Punkt zwischen den beiden
  // Fingern herum (per anchorFrac/midFrac), nicht einfach um die Mitte.
  // midFrac wird nur beim Start der Geste erfasst, nicht laufend
  // nachgeführt — ein leichtes Verschieben des Mittelpunkts während des
  // Spreizens verschiebt den Ausschnitt entsprechend mit, was sich beim
  // Testen natürlich anfühlte, ohne die Berechnung pro Bewegung neu
  // aufsetzen zu müssen.
  const pinchGestureRef = useRef(null);
  const touchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onTouchStart = (e) => {
      if (e.touches.length === 2) {
        e.preventDefault(); e.stopPropagation();
        panGestureRef.current = null;
        const [t1, t2] = e.touches;
        const rect = canvas.getBoundingClientRect();
        const midFrac = ((t1.clientX + t2.clientX) / 2 - rect.left) / rect.width;
        const startZoom = zoomLevelRef.current;
        const anchorFrac = (panPosRef.current - (1/startZoom)/2) + midFrac/startZoom;
        pinchGestureRef.current = { startDist: touchDist(t1, t2), startZoom, midFrac, anchorFrac };
        return;
      }
      if (zoomLevelRef.current <= 1 || e.touches.length !== 1) return;
      e.preventDefault(); e.stopPropagation();
      panGestureRef.current = { startX: e.touches[0].clientX, startPan: panPosRef.current };
    };
    const onTouchMove = (e) => {
      const p = pinchGestureRef.current;
      if (p && e.touches.length === 2) {
        e.preventDefault(); e.stopPropagation();
        const dist = touchDist(e.touches[0], e.touches[1]);
        const newZoom = Math.min(8, Math.max(1, p.startZoom * (dist / p.startDist)));
        setZoomLevel(newZoom);
        setPanPos(p.anchorFrac - p.midFrac/newZoom + (1/newZoom)/2);
        return;
      }
      const g = panGestureRef.current;
      if (!g || zoomLevelRef.current <= 1) return;
      e.preventDefault(); e.stopPropagation();
      const dx = e.touches[0].clientX - g.startX;
      // How far a full-width drag should shift panPos (0-1) depends on how
      // zoomed in we are — at higher zoom the same pixel drag should cover
      // proportionally less of the flight, matching what's on screen.
      const fracDelta = -dx / canvas.clientWidth / zoomLevelRef.current * 2;
      setPanPos(Math.min(1, Math.max(0, g.startPan + fracDelta)));
    };
    const onTouchEnd = (e) => {
      if (e.touches.length < 2) pinchGestureRef.current = null;
      if (e.touches.length === 0) panGestureRef.current = null;
    };
    canvas.addEventListener("touchstart", onTouchStart, { passive: false });
    canvas.addEventListener("touchmove", onTouchMove, { passive: false });
    canvas.addEventListener("touchend", onTouchEnd);

    // Mouse equivalent (Mac/desktop: no touch events at all). mousemove/up
    // are attached to window rather than the canvas so a fast drag that
    // briefly leaves the canvas bounds doesn't get stuck.
    const onMouseDown = (e) => {
      if (zoomLevelRef.current <= 1) return;
      e.preventDefault();
      panGestureRef.current = { startX: e.clientX, startPan: panPosRef.current };
    };
    const onMouseMove = (e) => {
      const g = panGestureRef.current;
      if (!g || zoomLevelRef.current <= 1) return;
      e.preventDefault();
      const dx = e.clientX - g.startX;
      const fracDelta = -dx / canvas.clientWidth / zoomLevelRef.current * 2;
      setPanPos(Math.min(1, Math.max(0, g.startPan + fracDelta)));
    };
    const onMouseUp = () => { panGestureRef.current = null; };
    canvas.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    canvas.style.cursor = "grab";

    return () => {
      canvas.removeEventListener("touchstart", onTouchStart);
      canvas.removeEventListener("touchmove", onTouchMove);
      canvas.removeEventListener("touchend", onTouchEnd);
      canvas.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, []);


  useEffect(() => {
    setGroundProfile(null);
    setGroundError(false);
    if ((!track.length && hikePts.length < 2) || totalDist <= 0) return;
    let cancelled = false;
    (async () => {
      try {
        // Hike portion: no API call needed at all — a hiker's own GPS
        // elevation (already in hikePts[].ele from the GPX) effectively
        // IS the ground elevation at that point, so it's used directly.
        // This also guarantees the green hike line and its brown ground
        // fill align exactly, with no interpolation/sampling mismatch
        // possible between the two.
        const hikeGroundPts = hikePts.map((p, i) => ({ distKm: hikeDist[i], elev: p.ele ?? null }));

        // Flight portion: 80 sample points across the flown distance,
        // fetched from the external terrain API — a paraglider's own
        // altitude genuinely isn't ground level, so this can't be
        // derived from the track's own data the way the hike portion can.
        const N = 80;
        const samplePts = [];
        let idx = 0;
        for (let i = 0; i <= N && track.length > 1; i++) {
          const targetDist = (rawTotalDist / N) * i;
          while (idx < rawDistances.length-1 && rawDistances[idx] < targetDist) idx++;
          samplePts.push({ lat: track[idx].lat, lon: track[idx].lon, distKm: distances[idx], ownElev: track[idx].gpsAlt });
        }

        if (!samplePts.length) {
          if (hikeGroundPts.length) setGroundProfile(hikeGroundPts);
          return;
        }
        const lats = samplePts.map(s=>s.lat.toFixed(5)).join(",");
        const lons = samplePts.map(s=>s.lon.toFixed(5)).join(",");
        const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lons}`;
        // The free open-meteo tier explicitly carries no uptime guarantee
        // — a single transient failure/timeout shouldn't immediately show
        // "nicht erreichbar" to the person, so one retry is attempted
        // after a short pause before actually giving up.
        const fetchElevations = async () => {
          const res = await fetch(url);
          const data = await res.json();
          if (!Array.isArray(data.elevation)) throw new Error("unexpected response shape");
          return data.elevation;
        };
        let elevation;
        try {
          elevation = await fetchElevations();
        } catch (firstErr) {
          await new Promise(r => setTimeout(r, 1200));
          if (cancelled) return;
          elevation = await fetchElevations();
        }
        if (cancelled) return;
        // Never let the ground appear above the flight trace: a 90m-
        // resolution terrain model can occasionally overshoot near a
        // ridge or narrow valley the aircraft actually cleared, which
        // would otherwise draw as physically flying through the ground.
        const flightGroundPts = samplePts.map((s,i) => ({
          distKm: s.distKm,
          elev: elevation[i] != null ? Math.min(elevation[i], s.ownElev - 5) : null,
        }));
        setGroundProfile([...hikeGroundPts, ...flightGroundPts]);
      } catch {
        if (cancelled) return;
        // Even if the flight-side API call fails entirely, the hike
        // portion (needing no API at all) can still show correctly.
        const hikeGroundPts = hikePts.map((p, i) => ({ distKm: hikeDist[i], elev: p.ele ?? null }));
        if (hikeGroundPts.length) { setGroundProfile(hikeGroundPts); setGroundError(track.length > 1); }
        else setGroundError(true);
      }
    })();
    return () => { cancelled = true; };
  }, [flight?.id, totalDist, hikeOffsetKm]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || (!track.length && hikePts.length < 2)) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = canvas.clientWidth * dpr;
    canvas.height = canvas.clientHeight * dpr;
    const ctx = canvas.getContext("2d");
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0,0,W,H);

    const padL = 42*dpr, padR = 8*dpr, padT = 10*dpr, padB = 34*dpr;
    const plotW = Math.max(1, W-padL-padR), plotH = Math.max(1, H-padT-padB);

    const visStart = viewStart * totalDist;
    const visEnd = visStart + totalDist/viewScale;
    // Clamped versions purely for the axis label text — the underlying
    // visStart/visEnd stay unclamped so the window's centre (and scale)
    // stay accurate even when it extends past the real start/landing.
    const visStartLabel = Math.max(0, visStart);
    const visEndLabel = Math.min(totalDist, visEnd);

    // Altitude range comes from every point (hike + flight) actually
    // inside the visible window — zooming into a segment re-scales the
    // legend to that segment's own min/max instead of staying pinned to
    // the whole combined range.
    const visibleAlts = [];
    for (let i=0;i<track.length;i++) if (distances[i]>=visStart && distances[i]<=visEnd) visibleAlts.push(track[i].gpsAlt);
    for (let i=0;i<hikeElev.length;i++) if (hikeDist[i]>=visStart && hikeDist[i]<=visEnd) visibleAlts.push(hikeElev[i]);
    if (!visibleAlts.length) {
      if (track.length) visibleAlts.push(track[0].gpsAlt, track[track.length-1].gpsAlt);
      else visibleAlts.push(hikeElev[0], hikeElev[hikeElev.length-1]);
    }
    let minA = Math.min(...visibleAlts), maxA = Math.max(...visibleAlts);
    if (groundProfile) {
      const gv = groundProfile.filter(g=>g.distKm>=visStart && g.distKm<=visEnd).map(g=>g.elev).filter(v=>v!=null);
      if (gv.length) minA = Math.min(minA, ...gv);
    }
    maxA = Math.max(maxA, minA+1);
    const altRange = maxA-minA || 1;
    const span = (visEnd-visStart) || 1;
    const xPos = d => padL + ((d-visStart)/span)*plotW;
    const yPos = alt => padT + plotH - ((alt-minA)/altRange)*plotH;

    ctx.strokeStyle = "rgba(255,255,255,0.15)"; ctx.lineWidth = 1*dpr;
    ctx.beginPath(); ctx.moveTo(padL,padT); ctx.lineTo(padL,padT+plotH); ctx.lineTo(padL+plotW,padT+plotH); ctx.stroke();

    // Marks where the hike ends and the flight begins, if both are shown
    // in the current window — a thin, permanent divider (distinct from
    // the dashed red zoom-centre line below).
    if (hikeOffsetKm > 0 && hikeOffsetKm > visStart && hikeOffsetKm < visEnd) {
      ctx.save();
      ctx.strokeStyle = "rgba(74,222,128,0.4)"; ctx.lineWidth = 1*dpr;
      ctx.setLineDash([2*dpr, 2*dpr]);
      ctx.beginPath(); ctx.moveTo(xPos(hikeOffsetKm), padT); ctx.lineTo(xPos(hikeOffsetKm), padT+plotH); ctx.stroke();
      ctx.restore();
    }

    // Altitude (und im m/s-Modus: Steigrate) where the track crosses the
    // centre of the visible window — same point the map's red reference
    // marker sits at — shown on the Y-axis alongside the min/max labels,
    // positioned at its own height. While cine playback is actively
    // running, this follows the moving marker instead (same combined-axis
    // basis as everything else here), so the red label always matches
    // whichever marker is actually visible on the map right now. Shown at
    // every zoom level, including the overview (1×) — not just once
    // actually zoomed in. Reads from whichever segment (hike or flight)
    // the centre point actually falls into. Computed before the grey
    // max/min labels below so their overlap with this can be checked.
    const centerDist = (isPlaybackActive && playbackDistanceKm != null) ? playbackDistanceKm : (visStart+visEnd)/2;
    const inHike = centerDist <= hikeOffsetKm && hikeDist.length > 0;
    let centerAlt = null, centerLabel = "", centerClimb = null;
    if (inHike) {
      let ci = 0, cd = Infinity;
      for (let i=0;i<hikeDist.length;i++) { const diff = Math.abs(hikeDist[i]-centerDist); if (diff<cd) { cd=diff; ci=i; } }
      centerAlt = hikeElev[ci];
      centerLabel = `🥾 ${centerDist.toFixed(1)}km`;
    } else if (distances.length) {
      let ci = 0, cd = Infinity;
      for (let i=0;i<distances.length;i++) { const diff = Math.abs(distances[i]-centerDist); if (diff<cd) { cd=diff; ci=i; } }
      centerAlt = track[ci]?.gpsAlt;
      centerClimb = flightClimbRates[ci] ?? null;
      const utcStartSec = track[0]?.timeSec, rawTime = track[ci]?.timeSec;
      if (rawTime != null && utcStartSec != null) {
        const elapsedSec = Math.max(0, rawTime - utcStartSec);
        const hh = String(Math.floor(elapsedSec/3600)).padStart(2,"0");
        const mm = String(Math.floor((elapsedSec%3600)/60)).padStart(2,"0");
        const flightKm = (centerDist-hikeOffsetKm)/(scale||1);
        centerLabel = `${hh}:${mm}/${flightKm.toFixed(1)}km`;
      }
    }
    const cy = centerAlt != null ? Math.max(padT+9*dpr, Math.min(padT+plotH, yPos(centerAlt))) : null;
    // Die graue Max./Min.-Höhenanzeige bleibt immer (unabhängig vom
    // ASL/m/s-Modus) — ausser die lokale rote Anzeige würde sie an
    // derselben Stelle überlagern, dann wird die betroffene ausgeblendet.
    const OVERLAP_PX = 11*dpr;
    const hideMaxLabel = cy != null && Math.abs(cy-(padT+9*dpr)) < OVERLAP_PX;
    const hideMinLabel = cy != null && Math.abs(cy-(padT+plotH)) < OVERLAP_PX;

    ctx.fillStyle = "rgba(232,244,253,0.5)"; ctx.font = `${10*dpr}px -apple-system,sans-serif`;
    ctx.textAlign = "right";
    if (!hideMaxLabel) ctx.fillText(Math.round(maxA)+"m", padL-4*dpr, padT+9*dpr);
    if (!hideMinLabel) ctx.fillText(Math.round(minA)+"m", padL-4*dpr, padT+plotH);
    ctx.textAlign = "left"; ctx.fillText(visStartLabel.toFixed(1)+" km", padL, padT+plotH+15*dpr);
    ctx.textAlign = "right"; ctx.fillText(visEndLabel.toFixed(1)+" km", padL+plotW, padT+plotH+15*dpr);
    if (viewScale > 1.02) {
      ctx.textAlign = "center"; ctx.fillText(`${viewScale.toFixed(1)}×`, padL+plotW/2, padT+9*dpr);
      ctx.save();
      ctx.setLineDash([4*dpr, 4*dpr]);
      ctx.strokeStyle = "rgba(220,38,38,0.7)"; ctx.lineWidth = 1*dpr;
      ctx.beginPath();
      ctx.moveTo(padL+plotW/2, padT);
      ctx.lineTo(padL+plotW/2, padT+plotH);
      ctx.stroke();
      ctx.restore();
    }

    if (centerAlt != null) {
      const showClimb = gpsvColorBy === "climb" && !inHike && centerClimb != null;
      const label = showClimb ? `${centerClimb>=0?"+":""}${centerClimb.toFixed(1)}m/s` : Math.round(centerAlt)+"m";
      ctx.fillStyle = "#dc2626"; ctx.font = `bold ${10*dpr}px -apple-system,sans-serif`;
      ctx.textAlign = "right";
      ctx.fillText(label, padL-4*dpr, cy);
    }
    if (centerLabel) {
      ctx.fillStyle = "#dc2626"; ctx.font = `bold ${10*dpr}px -apple-system,sans-serif`;
      ctx.textAlign = "center";
      ctx.fillText(centerLabel, padL+plotW/2, padT+plotH+29*dpr);
    }

    if (playbackDistanceKm != null) {
      if (playbackDistanceKm >= visStart && playbackDistanceKm <= visEnd) {
        const px = xPos(playbackDistanceKm);
        ctx.save();
        ctx.strokeStyle = "#4ade80"; ctx.lineWidth = 2*dpr;
        ctx.beginPath();
        ctx.moveTo(px, padT);
        ctx.lineTo(px, padT+plotH);
        ctx.stroke();
        ctx.fillStyle = "#4ade80";
        ctx.beginPath();
        ctx.arc(px, padT+plotH, 4*dpr, 0, Math.PI*2);
        ctx.fill();
        ctx.restore();
      }
    }

    if (groundProfile && groundProfile.length) {
      // Only the points inside (plus one just outside on each side, so the
      // fill/line doesn't visibly stop short at the window edge) the
      // current zoom window — including every sample across the whole
      // combined range here, even ones far outside what's visible, was
      // mapping those to wildly off-canvas x-coordinates and back, which
      // is what produced the zigzag distortion when zoomed in.
      const visibleGround = [];
      for (let i=0;i<groundProfile.length;i++) {
        const g = groundProfile[i];
        const inRange = g.distKm >= visStart && g.distKm <= visEnd;
        const prevOut = i>0 && groundProfile[i-1].distKm < visStart;
        const nextOut = i<groundProfile.length-1 && groundProfile[i+1].distKm > visEnd;
        if (inRange || (prevOut && g.distKm < visStart) || (nextOut && g.distKm > visEnd)) visibleGround.push(g);
      }
      // Margin points (the one just outside the window on each side) exist
      // purely so the line's slope into the edge is right — their actual
      // x position can fall outside the plot area, which used to let the
      // ground line/fill visibly overshoot past the axis on that side
      // (the track never had this problem since it has no such margin
      // points). Clamping to the plot bounds here keeps the edge slope
      // correct while never drawing past the axis.
      const clampX = x => Math.max(padL, Math.min(padL+plotW, x));
      const firstElev = visibleGround.find(g=>g.elev!=null)?.elev;
      const lastElev = [...visibleGround].reverse().find(g=>g.elev!=null)?.elev;
      ctx.beginPath();
      ctx.moveTo(xPos(visStart), firstElev!=null ? yPos(firstElev) : padT+plotH);
      visibleGround.forEach(g => { if (g.elev!=null) ctx.lineTo(clampX(xPos(g.distKm)), yPos(g.elev)); });
      if (lastElev!=null) ctx.lineTo(xPos(visEnd), yPos(lastElev));
      ctx.lineTo(xPos(visEnd), padT+plotH);
      ctx.lineTo(xPos(visStart), padT+plotH);
      ctx.closePath();
      ctx.fillStyle = "rgba(120,72,32,0.55)"; ctx.fill();
      ctx.strokeStyle = "rgba(150,95,45,0.9)"; ctx.lineWidth = 1.5*dpr;
      ctx.beginPath();
      let started = false;
      visibleGround.forEach((g) => { if (g.elev!=null) { const px=clampX(xPos(g.distKm)), py=yPos(g.elev); if(!started){ctx.moveTo(px,py);started=true;} else ctx.lineTo(px,py); } });
      ctx.stroke();
    }

    // Hike segment — solid green, matching the map's own Hike-route
    // colour, no height-gradient (that's reserved for the flight below).
    for (let i=1;i<hikeDist.length;i++) {
      if (hikeDist[i] < visStart && hikeDist[i-1] < visStart) continue;
      if (hikeDist[i-1] > visEnd && hikeDist[i] > visEnd) continue;
      ctx.strokeStyle = "#16a34a"; ctx.lineWidth = 2.5*dpr;
      ctx.beginPath();
      ctx.moveTo(xPos(hikeDist[i-1]), yPos(hikeElev[i-1]));
      ctx.lineTo(xPos(hikeDist[i]), yPos(hikeElev[i]));
      ctx.stroke();
    }

    // Flight segment — existing height-colour-coded line (red=low,
    // blue=high), offset onto the combined axis via `distances`.
    for (let i=1;i<track.length;i++) {
      if (distances[i] < visStart && distances[i-1] < visStart) continue;
      if (distances[i-1] > visEnd && distances[i] > visEnd) continue;
      const t = (track[i].gpsAlt-minA)/altRange;
      ctx.strokeStyle = `hsl(${t*240},100%,50%)`; ctx.lineWidth = 2.5*dpr;
      ctx.beginPath();
      ctx.moveTo(xPos(distances[i-1]), yPos(track[i-1].gpsAlt));
      ctx.lineTo(xPos(distances[i]), yPos(track[i].gpsAlt));
      ctx.stroke();
    }
  }, [track, distances, hikeDist, hikeElev, hikeOffsetKm, totalDist, groundProfile, viewStart, viewScale, playbackDistanceKm, isPlaybackActive, gpsvColorBy, flightClimbRates]);

  if (!track.length && hikePts.length < 2) return null;

  return (
    <div style={{marginBottom:14}}>
      <div style={{marginBottom:6}}>
        <div style={{fontSize:10,fontWeight:700,color:"#7dd3fc",letterSpacing:1.5,textTransform:"uppercase"}}>Höhenprofil</div>
      </div>
      <div style={{borderRadius:14,overflow:"hidden",border:"1px solid rgba(100,180,255,0.12)",background:"#040e20"}}>
        {/* touchAction immer "none": auch bei zoomLevel===1 muss der Browser
            eine 2-Finger-Spreizgeste hier durchlassen statt sie selbst als
            Seiten-Zoom abzufangen — die eigene Pinch-Erkennung greift ab
            dem allerersten Finger. */}
        <canvas ref={canvasRef} style={{width:"100%",height:160,display:"block",touchAction:"none"}} />
      </div>
      {controlsSlot && ReactDOM.createPortal(
        <>
          <div style={{position:"relative",flex:"1 1 0",minWidth:0}}>
            <button onClick={()=>setZoomPickerOpen(o=>!o)}
              style={{width:"100%",height:34,boxSizing:"border-box",background:"rgba(220,38,38,0.18)",border:"1px solid rgba(220,38,38,0.4)",borderRadius:8,color:"#f87171",fontSize:12,fontWeight:700,cursor:"pointer"}}>
              🔍{zoomLevel % 1 === 0 ? zoomLevel : zoomLevel.toFixed(1)}×▾
            </button>
            {zoomPickerOpen && (
              <>
                <div onClick={()=>setZoomPickerOpen(false)} style={{position:"fixed",inset:0,zIndex:249}} />
                <div onClick={e=>e.stopPropagation()}
                  style={{position:"absolute",bottom:"calc(100% + 4px)",left:0,background:"#14253a",border:"1px solid rgba(255,255,255,0.15)",borderRadius:10,padding:4,boxShadow:"0 8px 24px rgba(0,0,0,0.5)",display:"flex",flexDirection:"column",gap:2,minWidth:70,zIndex:250}}>
                  {[1,2,3,4,5,6,7,8].map(z=>(
                    <button key={z} onClick={()=>{setZoomLevel(z);setPanPos(0);setZoomPickerOpen(false);}}
                      style={{background:z===zoomLevel?"rgba(125,211,252,0.2)":"transparent",border:"none",borderRadius:6,padding:"6px 10px",color:z===zoomLevel?"#7dd3fc":"#e8f4fd",fontSize:13,fontWeight:z===zoomLevel?700:400,cursor:"pointer",textAlign:"left"}}>
                      {z}×
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          {/* Only added (widening every other tile slightly) once actually
              zoomed in — colour-coded to match the Zoom tile (both red)
              instead of a text label, same idea as Play↺'s green match. */}
          {zoomLevel > 1 && (
            <button onClick={()=>setZoomLevel(1)} title="Zoom zurücksetzen"
              style={{flex:"1 1 0",minWidth:0,height:34,boxSizing:"border-box",background:"rgba(220,38,38,0.18)",border:"1px solid rgba(220,38,38,0.4)",borderRadius:8,color:"#f87171",fontSize:16,cursor:"pointer"}}>
              ↺
            </button>
          )}
        </>,
        controlsSlot
      )}
      {groundError && <div style={{fontSize:10,color:"rgba(232,244,253,0.35)",marginTop:4}}>Bodenprofil für den Flug-Teil momentan nicht verfügbar (Höhendaten-Dienst nicht erreichbar) — Trace wird trotzdem angezeigt.</div>}
      {manualDist>0 && <div style={{fontSize:9,color:"rgba(232,244,253,0.3)",marginTop:4}}>Streckenachse proportional auf die eingetragene Distanz ({manualDist} km) skaliert.</div>}
      {zoomLevel>1 && <div style={{fontSize:9,color:"rgba(232,244,253,0.3)",marginTop:2}}>Im Profil wischen, um den sichtbaren Ausschnitt zu verschieben.</div>}
    </div>
  );
}

// ── Custom field formulas ──────────────────────────────────────────────────
const FORMULA_DEFS = [
  { id:"rank_dur",  label:"Rang Flugzeit",   icon:"⏱", desc:"#1 = längster Flug" },
  { id:"rank_dist", label:"Rang Distanz",    icon:"📏", desc:"#1 = weitester Flug" },
  { id:"rank_alt",  label:"Rang Höhe",       icon:"⬆", desc:"#1 = höchster Flug" },
  { id:"pr_dur",    label:"Persönl. Rekord Dauer",  icon:"🏆", desc:"Ja / Nein" },
  { id:"pr_dist",   label:"Persönl. Rekord Distanz",icon:"🏆", desc:"Ja / Nein" },
  { id:"pr_alt",    label:"Persönl. Rekord Höhe",   icon:"🏆", desc:"Ja / Nein" },
  { id:"season_flights", label:"Saison-Flüge",  icon:"📅", desc:"Anzahl Flüge im Jahr" },
  { id:"season_hours",   label:"Saison-Stunden",icon:"⏱", desc:"Total Stunden im Jahr" },
];

function evalFormula(id, flight, allFlights) {
  const yf = allFlights.filter(f=>f.year===flight.year);
  switch(id) {
    case "rank_dur":  return "#"+([...allFlights].sort((a,b)=>b.durationSec-a.durationSec).findIndex(f=>f.id===flight.id)+1);
    case "rank_dist": return "#"+([...allFlights].sort((a,b)=>b.totalDist-a.totalDist).findIndex(f=>f.id===flight.id)+1);
    case "rank_alt":  return "#"+([...allFlights].sort((a,b)=>b.maxAlt-a.maxAlt).findIndex(f=>f.id===flight.id)+1);
    case "pr_dur":    return flight.durationSec>=Math.max(...allFlights.map(f=>f.durationSec))?"🏆 Ja":"Nein";
    case "pr_dist":   return flight.totalDist>=Math.max(...allFlights.map(f=>f.totalDist))?"🏆 Ja":"Nein";
    case "pr_alt":    return flight.maxAlt>=Math.max(...allFlights.map(f=>f.maxAlt))?"🏆 Ja":"Nein";
    case "season_flights": return yf.length;
    case "season_hours": { const s=yf.reduce((a,f)=>a+f.durationSec,0); return `${Math.floor(s/3600)}h${String(Math.floor((s%3600)/60)).padStart(2,"0")}m`; }
    default: return "—";
  }
}

// ── FieldEditor ────────────────────────────────────────────────────────────
function FieldEditor({ customFieldDefs, onSave, onClose }) {
  const [defs, setDefs] = useState(customFieldDefs);
  const add = (type) => setDefs(d=>[...d,{id:`cf_${Date.now()}`,name:"",type,formula:""}]);
  const update = (id,key,val) => setDefs(d=>d.map(f=>f.id===id?{...f,[key]:val}:f));
  const remove = (id) => setDefs(d=>d.filter(f=>f.id!==id));
  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.7)",zIndex:100,display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
      <div style={{background:"#0f2033",borderRadius:20,padding:20,width:"100%",maxWidth:420,maxHeight:"80vh",overflowY:"auto",border:"1px solid rgba(100,180,255,0.15)"}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16}}>
          <span style={{fontWeight:800,fontSize:16}}>Eigene Felder</span>
          <button onClick={onClose} style={{background:"none",border:"none",color:"#7dd3fc",fontSize:20,cursor:"pointer"}}>✕</button>
        </div>
        {defs.map(f=>(
          <div key={f.id} style={{background:"rgba(255,255,255,0.05)",borderRadius:12,padding:12,marginBottom:8}}>
            {f.formula ? (
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                <span style={{fontSize:13}}>{FORMULA_DEFS.find(d=>d.id===f.formula)?.icon} {f.name}</span>
                <button onClick={()=>remove(f.id)} style={{background:"none",border:"none",color:"#f87171",cursor:"pointer"}}>✕</button>
              </div>
            ) : (
              <div style={{display:"flex",gap:8,alignItems:"center"}}>
                <input value={f.name} onChange={e=>update(f.id,"name",e.target.value)} placeholder="Feldname"
                  style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,padding:"6px 10px",color:"#e8f4fd",fontSize:13}} />
                <select value={f.type} onChange={e=>update(f.id,"type",e.target.value)}
                  style={{background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,padding:"6px 8px",color:"#e8f4fd",fontSize:12}}>
                  <option value="text">Text</option><option value="number">Zahl</option><option value="date">Datum</option>
                </select>
                <button onClick={()=>remove(f.id)} style={{background:"none",border:"none",color:"#f87171",cursor:"pointer"}}>✕</button>
              </div>
            )}
          </div>
        ))}
        <div style={{marginTop:12,marginBottom:12}}>
          <div style={{fontSize:11,color:"rgba(232,244,253,0.4)",marginBottom:8,textTransform:"uppercase",letterSpacing:1}}>Manuell hinzufügen</div>
          <div style={{display:"flex",gap:8}}>
            {["text","number","date"].map(t=>(
              <button key={t} onClick={()=>add(t)} style={{flex:1,background:"rgba(100,180,255,0.1)",border:"1px solid rgba(100,180,255,0.2)",borderRadius:10,padding:"8px 4px",color:"#7dd3fc",fontSize:12,cursor:"pointer"}}>
                + {t==="text"?"Text":t==="number"?"Zahl":"Datum"}
              </button>
            ))}
          </div>
        </div>
        <div style={{fontSize:11,color:"rgba(232,244,253,0.4)",marginBottom:8,textTransform:"uppercase",letterSpacing:1}}>Auto-Formeln</div>
        <div style={{display:"flex",flexWrap:"wrap",gap:6,marginBottom:16}}>
          {FORMULA_DEFS.filter(fd=>!defs.find(d=>d.formula===fd.id)).map(fd=>(
            <button key={fd.id} onClick={()=>setDefs(d=>[...d,{id:`auto_${fd.id}`,name:fd.label,type:"auto",formula:fd.id}])}
              style={{background:"rgba(139,92,246,0.12)",border:"1px solid rgba(139,92,246,0.25)",borderRadius:20,padding:"5px 10px",color:"#c4b5fd",fontSize:11,cursor:"pointer"}}>
              {fd.icon} {fd.label}
            </button>
          ))}
        </div>
        <button onClick={()=>onSave(defs)} style={{width:"100%",background:"linear-gradient(135deg,#0ea5e9,#0284c7)",border:"none",borderRadius:12,padding:12,color:"#fff",fontWeight:700,cursor:"pointer",fontSize:14}}>
          Speichern
        </button>
      </div>
    </div>
  );
}

// ── Season Dashboard ────────────────────────────────────────────────────────
// ── Main App ───────────────────────────────────────────────────────────────
function lv03ToWgs84(e, n) {
  const y = (e - 600000) / 1000000, x = (n - 200000) / 1000000;
  let lon = 2.6779094 + 4.728982*y + 0.791484*y*x + 0.1306*y*x*x - 0.0436*y*y*y;
  let lat = 16.9023892 + 3.238272*x - 0.270978*y*y - 0.002528*x*x - 0.0447*y*y*x - 0.0140*x*x*x;
  return { lat: lat*100/36, lon: lon*100/36 };
}
function wgs84ToLv03(lat, lon) {
  const latP = (lat*3600 - 169028.66)/10000, lonP = (lon*3600 - 26782.5)/10000;
  const e = 600072.37 + 211455.93*lonP - 10938.51*lonP*latP - 0.36*lonP*latP*latP - 44.54*lonP*lonP*lonP;
  const n = 200147.07 + 308807.95*latP + 3745.25*lonP*lonP + 76.63*latP*latP - 194.56*lonP*lonP*latP + 119.79*latP*latP*latP;
  return { e: Math.round(e), n: Math.round(n) };
}
// Builds one 53-column CSV/TSV row (same layout as the original bulk-import
// CSV) from a flight object — the inverse of parseSingleRow/createFlightFromPDF.
// Used for the "copy flights" feature so pasted output matches Numbers' columns.
// Builds a row matching ONLY the 25 columns that are actually VISIBLE in the
// person's Numbers sheet (hidden columns 2,4,5,8,9,11-20,22,24-33,51,52 are
// skipped entirely — Numbers pastes into visible cells only, so including
// hidden columns here would shift every value one column too far).
// Of those 25 visible columns, 8 still contain formulas the person wants to
// keep (34,35,36,37,39,40,44,50 — S-L Entf., Dauer, Rang, %, km/h, H.Diff.,
// SÜ, Datum-Zeitwert): those get the FORMULA_PLACEHOLDER text instead of
// being left blank, since a blank paste would overwrite the formula with
// nothing and there is no way to make a plain-text/HTML clipboard paste
// skip a cell — the person replaces the placeholder with the formula again
// by hand after pasting. Nr/Flugreise (1,3) are
// deliberately left blank per the person's instructions.
const FORMULA_PLACEHOLDER = "#F#";
// All 25 columns from the original fixed layout, now available as
// individually selectable/reorderable entries for the configurable copy
// feature. "getter" is a key into flightToCsvValues()'s output; columns
// without real source data (Numbers-formula placeholders in the original
// sheet) use getter:null and always emit FORMULA_PLACEHOLDER.
const CSV_COLUMN_DEFS = [
  { key: "nr", label: "Nr.", getter: "nr" },
  { key: "flugreise", label: "Flugreise", getter: "flugreise" },
  { key: "datum", label: "Datum", getter: "datum" },
  { key: "startzeit", label: "Startzeit", getter: "startzeit" },
  { key: "start", label: "Start", getter: "start" },
  { key: "landezeit", label: "Landezeit", getter: "landezeit" },
  { key: "landung", label: "Landung", getter: "landung" },
  { key: "sl_entf", label: "S-L Entf.", getter: null },
  { key: "dauer", label: "Dauer", getter: null },
  { key: "rang", label: "Rang", getter: null },
  { key: "prozent", label: "%", getter: null },
  { key: "distanz", label: "Distanz", getter: "distanz" },
  { key: "kmh", label: "km/h", getter: null },
  { key: "hdiff", label: "H.Diff.", getter: null },
  { key: "muemS", label: "müM S", getter: "muemS" },
  { key: "muemL", label: "müM L", getter: "muemL" },
  { key: "hmax", label: "H.Max", getter: "hmax" },
  { key: "sue", label: "SÜ", getter: null },
  { key: "hgew", label: "H.Gew.", getter: "hgew" },
  { key: "sinken", label: "Sinken", getter: "sinken" },
  { key: "steigen", label: "Steigen", getter: "steigen" },
  { key: "geraet", label: "Gerät", getter: "geraet" },
  { key: "passagier", label: "Passagier", getter: "passagier" },
  { key: "datum2", label: "Datum2", getter: null },
  { key: "bemerkung", label: "Bemerkung", getter: "bemerkung" },
];
const CSV_COLUMN_DEFAULT_ORDER = CSV_COLUMN_DEFS.map(c => c.key);

function flightToCsvValues(f) {
  const cf = f.customFields || {};
  // Combines a place name with its altitude and lat/lon (5 decimals) into
  // one comma+space-separated string for the Start/Landung columns, e.g.
  // "Tannay, 1450, 46.20123, 6.85432" — pieces that aren't available are
  // simply omitted rather than leaving stray empty commas.
  const combineLocation = (name, altStr, pt) => {
    const parts = [];
    if (name) parts.push(name);
    if (altStr) parts.push(String(altStr));
    if (pt && pt.lat != null && pt.lon != null) {
      parts.push(pt.lat.toFixed(5));
      parts.push(pt.lon.toFixed(5));
    }
    return parts.join(", ");
  };
  return {
    nr:       f.name || "",
    flugreise: "",
    datum:    f.rawDate || f.date || "",
    startzeit: f.startTime || "",
    start:    combineLocation(f.site || "", f.startAlt ? String(f.startAlt) : (cf.msa || ""), f.startPt),
    landezeit: f.endTime || "",
    landung:  combineLocation(cf.landung || "", f.endAlt ? String(f.endAlt) : (cf.ml || ""), f.endPt),
    distanz:  f.totalDist ? String(f.totalDist) : (cf.distKm || ""),
    muemS:    f.startAlt ? String(f.startAlt) : (cf.msa || ""),
    muemL:    f.endAlt ? String(f.endAlt) : (cf.ml || ""),
    hmax:     f.maxAlt ? String(f.maxAlt) : (cf.hMax || ""),
    hgew:     cf.hGew || "",
    sinken:   cf.maxSinken || "",
    steigen:  cf.maxSteigen || "",
    geraet:   f.glider || "",
    passagier: cf.passagier || "",
    bemerkung: f.notes || "",
  };
}

// Builds one tab-separated row using an arbitrary, user-chosen subset/order
// of CSV_COLUMN_DEFS (by key) — this is what makes the copy feature
// adaptable to whatever column layout an external spreadsheet expects.
function buildCsvRow(f, columnKeys) {
  const values = flightToCsvValues(f);
  return columnKeys.map(key => {
    const def = CSV_COLUMN_DEFS.find(c => c.key === key);
    if (!def) return "";
    return def.getter ? (values[def.getter] || "") : FORMULA_PLACEHOLDER;
  }).join("\t");
}

function flightToCsvRow(f) {
  return buildCsvRow(f, CSV_COLUMN_DEFAULT_ORDER);
}

// Header row matching flightToCsvRow's 25 columns exactly, so a re-exported
// file opens in Numbers with the same column layout the person is used to
// from the original import sheet.
const CSV_HEADER = [
  "Nr", "Flugreise", "Datum", "Startzeit", "Start", "Landezeit", "Landung",
  "S-L Entf.", "Dauer", "Rang", "%", "Distanz", "km/h", "H.Diff.",
  "müM S", "müM L", "H.Max", "SÜ", "H.Gew.", "Sinken", "Steigen",
  "Gerät", "Passagier", "Datum2", "Bemerkung",
].join("\t");

// Builds a downloadable CSV/TSV file from one or more flights, using the
// exact same column structure as flightToCsvRow (and therefore as the
// original import format), so it can be re-opened in Numbers/Excel with
// matching columns. Tab-separated rather than comma-separated since the
// data itself may contain commas (e.g. place names) and this already
// matches what the app uses elsewhere for spreadsheet compatibility.
function exportFlightsAsCsv(flightList, filenameBase) {
  const rows = [CSV_HEADER, ...flightList.map(flightToCsvRow)].join("\r\n");
  const blob = new Blob([rows], { type: "text/tab-separated-values;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${filenameBase}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function coordsToWgs84(a, b) {
  const af = parseFloat(String(a).replace(",", ".")), bf = parseFloat(String(b).replace(",", "."));
  if (isNaN(af) || isNaN(bf)) return { lat: null, lon: null };
  if (Math.abs(af) <= 90 && Math.abs(bf) <= 180) return { lat: af, lon: bf };
  const r = lv03ToWgs84(af, bf);
  return { lat: Math.round(r.lat*1e6)/1e6, lon: Math.round(r.lon*1e6)/1e6 };
}
// Parses one CSV/TSV row (same 53-column layout as the bulk import) into the
// "p" object shape expected by createFlightFromPDF.
function splitCsvLine(line) {
  const cols = []; let cur = "", inQ = false;
  for (const ch of line) {
    if (ch === '"') inQ = !inQ;
    else if (ch === "," && !inQ) { cols.push(cur); cur = ""; }
    else cur += ch;
  }
  cols.push(cur);
  return cols;
}
// Compact Numbers-copy format (25 tab-separated columns):
// 0=Nr, 1=(leer), 2=Datum, 3=Startzeit, 4="Start-Name, müM, CH1903-E, CH1903-N",
// 5=Landezeit, 6="Land-Name, müM, CH1903-E, CH1903-N", 7=S-L-Entf, 8=Dauer, 9=Rang,
// 10=%, 11=Distanz, 12=km/h, 13=H.Diff, 14=müM-S(dup), 15=müM-L(dup), 16=H.Max,
// 17=SÜ, 18=H.Gew, 19=Sinken, 20=Steigen, 21=Gerät, 22=Passagier, 23=Datum(dup), 24=Bemerkung
function parseCompactField(field) {
  // "Name, alt, chE, chN" -> {name, alt, chE, chN}
  const parts = (field||"").split(",").map(s=>s.trim());
  return { name: parts[0]||"", alt: parts[1]||"", chE: parts[2]||"", chN: parts[3]||"" };
}
function parseCompactNumbersRow(cols) {
  const get = i => (cols[i]||"").trim();
  const start = parseCompactField(get(4));
  const land = parseCompactField(get(6));
  const s = coordsToWgs84(start.chE, start.chN);
  const l = coordsToWgs84(land.chE, land.chN);
  return {
    d: get(2), sz: get(3), lz: get(5), st: start.name, la: land.name,
    sLat: s.lat, sLon: s.lon, lLat: l.lat, lLon: l.lon,
    dur: get(8), dk: get(11), kmh: get(12), hd: get(13),
    msa: get(14) || start.alt, ml: get(15) || land.alt, hm: get(16), hg: get(18),
    ms: get(19), mst: get(20), ge: get(21), pa: get(22), be: get(24),
    _nr: get(0),
    _colCount: 53, // treat as valid — this is the compact 25-col format
  };
}
// Splits a multi-line paste (multiple flights, one per line, e.g. several rows
// copied together from Numbers) into individual rows, then parses each with
// parseSingleRow. Skips blank lines. Returns [{raw, p, error}] for each row,
// where p is the parsed field object (or null on error).
function parseMultipleRows(text) {
  const lines = text.replace(/\r/g, "").split("\n").map(l=>l.trim()).filter(Boolean);
  return lines.map(line => {
    try {
      const p = parseSingleRow(line);
      return { raw: line, p, error: null };
    } catch (e) {
      return { raw: line, p: null, error: e.message };
    }
  });
}

function parseSingleRow(rowText) {
  const raw = rowText.replace(/\r/g, "");
  let cols;
  let isTabSeparated = false;
  if (raw.includes("\t")) {
    // Tab-separated (typical Numbers/Excel single-row copy)
    cols = raw.split("\t");
    isTabSeparated = true;
  } else if (raw.includes("\n") && !raw.includes(",")) {
    // One value per line, no commas at all -> newline-separated single row
    cols = raw.split("\n");
  } else if (raw.includes("\n")) {
    // Multiple lines with commas present: most likely several CSV lines got pasted
    // (e.g. header + data row). Use the LAST non-empty line as the actual data row,
    // since that is what a person copying "one row" from a spreadsheet/CSV usually means.
    const lines = raw.split("\n").map(l=>l.trim()).filter(Boolean);
    const dataLine = lines[lines.length-1] || raw;
    cols = splitCsvLine(dataLine);
    if (cols.length < 20) cols = splitCsvLine(raw);
  } else {
    // Single line, comma-separated
    cols = splitCsvLine(raw);
  }
  cols = cols.map(c => (c||"").trim().replace(/^"+|"+$/g, ""));

  // Detect the compact Numbers-copy format: ~25 tab-separated columns where
  // column 4 looks like "Name, alt, chE, chN" (contains commas + numbers).
  if (isTabSeparated && cols.length >= 20 && cols.length <= 30) {
    const field4 = cols[4] || "";
    if (field4.split(",").length >= 3) {
      return parseCompactNumbersRow(cols);
    }
  }

  const get = i => cols[i] || "";
  const s = coordsToWgs84(get(12), get(13));
  const l = coordsToWgs84(get(25), get(26));
  return {
    d: get(5), sz: get(6), lz: get(20), st: get(10), la: get(23),
    sLat: s.lat, sLon: s.lon, lLat: l.lat, lLon: l.lon,
    dur: get(34), dk: get(37), kmh: get(38), hd: get(39),
    msa: get(40), ml: get(41), hm: get(42), hg: get(44),
    ms: get(45), mst: get(46), ge: get(47), pa: get(48), be: get(52),
    _nr: get(0),
    _colCount: cols.length,
  };
}

function createFlightFromPDF(nr, p) {
  let dateStr="", yr="", mo="";
  if (p.d) {
    const parts = p.d.split(".");
    if (parts.length===3) {
      const dd=parts[0].padStart(2,"0"), mm=parts[1].padStart(2,"0");
      const y2=+parts[2]; yr = parts[2].length===2 ? (y2>=30?"19":"20")+parts[2] : parts[2]; mo=mm;
      dateStr = `${dd}.${mm}.${yr}`;
    }
  }
  let durationSec=0;
  const durStr = p.dur||"";
  if (durStr) {
    const dm = durStr.match(/(\d+):(\d{2}):(\d{2})/);
    if (dm) durationSec=+dm[1]*3600 + +dm[2]*60 + +dm[3];
    else {
      const dm2=durStr.match(/(\d+):(\d{2})/);
      const dm3=durStr.match(/(\d+)\s*h\s*(\d+)\s*m/i);
      if(dm2) durationSec=+dm2[1]*3600 + +dm2[2]*60;
      else if(dm3) durationSec=+dm3[1]*3600 + +dm3[2]*60;
    }
  }
  const startPt = p.sLat&&p.sLon ? {lat:+p.sLat,lon:+p.sLon,gpsAlt:+(p.msa||0)} : null;
  const endPt   = p.lLat&&p.lLon ? {lat:+p.lLat,lon:+p.lLon,gpsAlt:+(p.ml||0)}  : null;
  const track = []; // no artificial track
  return {
    id: `pdf_${nr}_${Date.now()}`,
    pdfOnly: true, name: nr,
    date: dateStr, rawDate: p.d||"", year: yr, month: mo,
    pilot:"", site: p.st||"", glider: p.ge||"",
    startTime: p.sz || "",
    endTime:   p.lz || "",
    durationSec, durationStr: durStr,
    maxAlt: +(p.hm||0), minAlt: +(p.ml||0),
    startAlt: +(p.msa||0), endAlt: +(p.ml||0),
    totalDist: parseFloat(p.dk||0)||0,
    thermalCount: 0, maxClimb: +(p.mst||0),
    track, startPt, endPt,
    comment:"", rating:0,
    notes: p.be||"",
    customFields: {
      passagier: p.pa||"", landung: p.la||"",
      distKm: p.dk||"", kmh: p.kmh||"",
      hDiff: p.hd||"", hMax: p.hm||"", hGew: p.hg||"",
      maxSinken: p.ms||"", maxSteigen: p.mst||"",
      typ: p.ty||"",
    },
  };
}

// ── FILTER ENGINE ────────────────────────────────────────────────────────
// Supports: free text, UND/AND/&& , ODER/OR/|| , field:value, field>val, field<val,
// field>=val, field<=val, +word (muss), -word (darf nicht). Duration values like
// 1h, 1:30, 90m are parsed to seconds for dauer comparisons.
// Straight-line distance between two points (km) — used for "Entfernung
// Start-Landung", which is deliberately the direct line between takeoff and
// landing coordinates, not the flown path length (that's the existing,
// manually-entered "Distanz" field).
// The one place that decides what "the flight's distance" is, given the
// several places it can come from (current entry field vs. older imported
// data) — used both by the Distanz field itself and by FlightProfile's
// axis scaling, so the two can never read a different value from each
// other by construction.
function getDisplayDistance(fl) {
  if (fl?.totalDist) return String(fl.totalDist);
  return fl?.customFields?.distKm || fl?.customFields?.dk || "";
}
// Punkt-Objekt-Variante von haversineKm oben — gleiche Formel, nur mit
// {lat,lon}-Objekten statt einzelnen Zahlen und eingebauter Null-Prüfung
// für fehlende Koordinaten (vorher eine zweite, unabhängige Implementierung
// derselben Formel).
function haversineDistKm(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return null;
  return haversineKm(a.lat, a.lon, b.lat, b.lon);
}
// For a freshly IGC-imported Start-/Landepunkt: looks at every existing
// flight's named place of the same kind (Startplatz from startPt, Landung
// from customFields.landung/endPt) and suggests whichever name's point is
// nearest, but only within 5km — close enough to be confidently the same
// real-world site despite GPS drift between visits, far enough below
// "could plausibly be a different site with a similar name" to stay a safe
// suggestion. Beyond 5km (or no named place at all yet) intentionally
// returns "" rather than guessing, since a genuinely new site should start
// blank, not silently inherit an unrelated one.
function nearbyKnownPlaceName(pt, flights, getName, getPt, maxKm = 5) {
  if (!pt) return "";
  let best = "", bestDist = Infinity;
  for (const f of flights) {
    const name = getName(f);
    if (!name) continue;
    const d = haversineDistKm(pt, getPt(f));
    if (d != null && d < bestDist) { bestDist = d; best = name; }
  }
  return bestDist <= maxKm ? best : "";
}
// Compass bearing (0°=North, 90°=East, ...) from point a to point b —
// used to rotate the glider reference marker to face the actual flight
// direction at that point in the track.
function bearingDeg(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return 0;
  const lat1 = a.lat*Math.PI/180, lat2 = b.lat*Math.PI/180;
  const dLon = (b.lon-a.lon)*Math.PI/180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1)*Math.sin(lat2) - Math.sin(lat1)*Math.cos(lat2)*Math.cos(dLon);
  return (Math.atan2(y, x) * 180/Math.PI + 360) % 360;
}
// Attaches four derived fields to every flight, computed once across the
// whole list: rangDauer/pctDauer (this flight's duration rank and % of the
// longest flight) and rangStrecke/pctStrecke (same for Distanz), plus
// entfernungSL (straight-line Start-Landung distance). Precomputing these
// once here — rather than inside the generic per-flight sort/search
// functions — keeps those functions simple (they just read a normal field)
// instead of needing the whole flight list threaded through every call.
function attachComputedRanks(flights) {
  const byDur = [...flights].filter(f => (f.durationSec||0) > 0).sort((a,b) => b.durationSec - a.durationSec);
  const maxDur = byDur[0]?.durationSec || 0;
  const durRank = new Map(byDur.map((f,i) => [f.id, i+1]));

  const distOf = f => f.totalDist || parseFloat(f.customFields?.distKm || f.customFields?.dk || 0) || 0;
  const byDist = [...flights].filter(f => distOf(f) > 0).sort((a,b) => distOf(b) - distOf(a));
  const maxDist = byDist.length ? distOf(byDist[0]) : 0;
  const distRank = new Map(byDist.map((f,i) => [f.id, i+1]));

  return flights.map(f => {
    const dur = f.durationSec || 0;
    const dist = distOf(f);
    const sl = haversineDistKm(f.startPt, f.endPt);
    return {
      ...f,
      rangDauer: durRank.get(f.id) || null,
      pctDauer: maxDur ? Math.round((dur/maxDur)*100) : null,
      rangStrecke: distRank.get(f.id) || null,
      pctStrecke: maxDist ? Math.round((dist/maxDist)*100) : null,
      entfernungSL: sl != null ? +sl.toFixed(1) : null,
    };
  });
}
function parseDurToSec(s){
  if(s==null) return 0;
  s=String(s).trim();
  let m=s.match(/^(\d+):(\d{2}):(\d{2})$/); if(m) return +m[1]*3600+ +m[2]*60+ +m[3];
  m=s.match(/^(\d+):(\d{2})$/); if(m) return +m[1]*3600+ +m[2]*60;
  m=s.match(/^(\d+(?:[.,]\d+)?)\s*h(?:\s*(\d+)\s*m)?$/i); if(m) return Math.round((+m[1].replace(",","."))*3600)+(m[2]?+m[2]*60:0);
  m=s.match(/^(\d+)\s*m(?:in)?$/i); if(m) return +m[1]*60;
  m=s.match(/^(\d+(?:[.,]\d+)?)$/); if(m) return Math.round(+m[1].replace(",",".")*3600); // bare number => hours
  return 0;
}
function flightFieldValue(f, field){
  const cf=f.customFields||{};
  switch(field){
    case "name": case "titel": return f.name||"";
    case "site": case "start": case "startplatz": return f.site||"";
    case "landung": case "landeplatz": return cf.landung||"";
    case "schirm": case "glider": case "gerät": case "geraet": return f.glider||"";
    case "typ": case "type": return cf.typ||"";
    case "pilot": return f.pilot||"";
    case "passagier": case "pax": return cf.passagier||"";
    case "reise": return cf.reise||"";
    case "jahr": case "year": return f.year||"";
    case "monat": return f.month ? +f.month : 0;
    case "tag": { const d = parseInt((f.date||"").split(".")[0], 10); return Number.isFinite(d) ? String(d) : ""; }
    case "std": { const h = parseInt((f.startTime||"").slice(0,2), 10); return Number.isFinite(h) ? String(h) : ""; }
    case "datum": case "date": return f.date||"";
    case "startzeit": case "starttime": return f.startTime||"";
    case "landezeit": case "endtime": return f.endTime||"";
    case "kommentar": case "comment": return f.comment||"";
    case "bemerkung": case "notes": case "notiz": return f.notes||"";
    case "dauer": case "duration": return (f.durationSec||parseDurToSec(f.durationStr))/3600; // hours (number)
    case "distanz": case "dist": case "km": return f.totalDist||parseFloat(cf.distKm||cf.dk||0)||0;
    case "routenart": case "routentyp": return cf.routenTyp||"";
    case "höhe": case "hoehe": case "maxhöhe": case "maxhoehe": case "alt": return f.maxAlt||+(cf.hMax||cf.hm||0)||0;
    case "startalt": return f.startAlt||+(cf.msa||0)||0;
    case "endalt": return f.endAlt||+(cf.ml||0)||0;
    case "hdiff": return +(cf.hDiff||0)||0;
    case "maxsteigen": return +(cf.maxSteigen||0)||0;
    case "maxsinken": return +(cf.maxSinken||0)||0;
    case "hgew": return +(cf.hGew||0)||0;
    case "entfernungsl": return f.entfernungSL||0;
    case "rangdauer": return f.rangDauer||0;
    case "pctdauer": return f.pctDauer||0;
    case "rangstrecke": return f.rangStrecke||0;
    case "pctstrecke": return f.pctStrecke||0;
    case "startlat": return f.startPt?.lat||0;
    case "startlon": return f.startPt?.lon||0;
    case "endlat": return f.endPt?.lat||0;
    case "endlon": return f.endPt?.lon||0;
    case "speed": case "kmh": return parseFloat(cf.kmh||0)||0;
    case "rating": case "bewertung": return f.rating||0;
    case "hikeort": return cf.hikeOrt||"";
    case "hikestartpunkt": return cf.hikeStartpunkt||"";
    case "hikestarthoehe": return +(cf.hikeStarthoehe||0)||0;
    case "hikedauer": return cf.hikeDauer||"";
    case "hikehoehenmeter": {
      const startAlt = f.startAlt>0 ? f.startAlt : parseFloat(cf.msa);
      const hikeStart = parseFloat(cf.hikeStarthoehe);
      return (Number.isFinite(startAlt) && Number.isFinite(hikeStart)) ? Math.round(startAlt-hikeStart) : 0;
    }
    case "hikehmprostd": {
      const startAlt = f.startAlt>0 ? f.startAlt : parseFloat(cf.msa);
      const hikeStart = parseFloat(cf.hikeStarthoehe);
      const hoehenmeter = (Number.isFinite(startAlt) && Number.isFinite(hikeStart)) ? Math.round(startAlt-hikeStart) : null;
      const hours = parseHikeDauerToHours(cf.hikeDauer);
      return (hoehenmeter != null && hours > 0) ? Math.round(hoehenmeter/hours) : 0;
    }
    default: return "";
  }
}
function evalToken(f, tok){
  // comparison field op value — now also accepts != (not equal)
  let m=tok.match(/^([\wäöü]+)\s*(>=|<=|!=|≠|>|<|=|:)\s*(.+)$/i);
  if(m){
    const field=m[1].toLowerCase(), op=(m[2]==="≠"?"!=":m[2]), raw=m[3].trim().replace(/^"(.*)"$/, "$1");
    // "passagier:*" (or pax:*) means "any passenger at all" — for finding
    // biplace flights regardless of who the passenger was, rather than
    // matching a specific name. "reise:*" analog: irgendeiner Reise
    // zugeordnet, unabhängig welcher.
    if((field==="passagier"||field==="pax"||field==="reise") && raw==="*"){
      const cfField = field==="reise" ? "reise" : "passagier";
      const has = !!(f.customFields?.[cfField]||"").trim();
      return op==="!=" ? !has : has;
    }
    // igc:ja / igc:nein and gpx:ja / gpx:nein — presence of an imported
    // IGC flight track resp. a Hike-GPX route, not a value comparison.
    if(field==="igc" || field==="gpx"){
      const has = field==="igc" ? (f.track?.length>1) : (f.hikeTrack?.length>1);
      const want = ["ja","vorhanden","true","1"].includes(raw.toLowerCase());
      return op==="!=" ? has!==want : has===want;
    }
    let fv=flightFieldValue(f, field);

    const numericFields=["name","titel","dauer","duration","distanz","dist","km","höhe","hoehe","maxhöhe","maxhoehe","alt",
      "startalt","endalt","hdiff","maxsteigen","maxsinken","hgew","entfernungsl","rangdauer","pctdauer","rangstrecke","pctstrecke",
      "speed","kmh","rating","bewertung","jahr","year","monat","startlat","startlon","endlat","endlon","hikestarthoehe","hikehoehenmeter","hikehmprostd"];
    const dateFields=["datum","date"];
    const timeFields=["startzeit","starttime","landezeit","endtime"];

    if(numericFields.includes(field)){
      // "monat" akzeptiert sowohl eine Zahl (1-12) als auch einen
      // (Teil-)Monatsnamen wie beim IGC-Import/der Anzeige — "august" oder
      // "aug" werden genauso wie "8" verstanden, damit sowohl freier Text
      // (monat:august) als auch Bereichs-Abfragen über den Baukasten
      // (Monat zwischen X und Y) funktionieren.
      let cmp;
      if (field==="dauer"||field==="duration") cmp = parseDurToSec(raw)/3600;
      else if (field==="monat") {
        const byName = MONTH_NAMES_DE.findIndex(n => n.toLowerCase().startsWith(raw.toLowerCase()));
        cmp = byName>=0 ? byName+1 : parseFloat(raw.replace(",","."));
      }
      else cmp = parseFloat(raw.replace(",","."));
      fv = parseFloat(fv)||0;
      if(isNaN(cmp)) return true;
      if(op===">") return fv>cmp;
      if(op==="<") return fv<cmp;
      if(op===">=") return fv>=cmp;
      if(op==="<=") return fv<=cmp;
      if(op==="!=") return Math.abs(fv-cmp)>=0.0001;
      return Math.abs(fv-cmp)<0.0001;
    }
    if(dateFields.includes(field)){
      // Chronological comparison (not string comparison — "05.01.2026" must
      // sort after "12.01.2025" despite being alphabetically earlier).
      const cmp = parseDateToTs(raw);
      const fvTs = parseDateToTs(fv);
      if(!cmp) return true;
      if(op===">") return fvTs>cmp;
      if(op==="<") return fvTs<cmp;
      if(op===">=") return fvTs>=cmp;
      if(op==="<=") return fvTs<=cmp;
      if(op==="!=") return fvTs!==cmp;
      return fvTs===cmp;
    }
    if(timeFields.includes(field)){
      const toSec = t => { const m2=String(t).match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/); return m2?(+m2[1]*3600+ +m2[2]*60+ +(m2[3]||0)):null; };
      const cmp = toSec(raw), fvSec = toSec(fv);
      if(cmp==null) return true;
      if(fvSec==null) return false;
      if(op===">") return fvSec>cmp;
      if(op==="<") return fvSec<cmp;
      if(op===">=") return fvSec>=cmp;
      if(op==="<=") return fvSec<=cmp;
      if(op==="!=") return fvSec!==cmp;
      return fvSec===cmp;
    }
    // text fields: ":" (default) means contains; "=" means exact match;
    // "!=" means does NOT contain; >/</>=/<= compare alphabetically
    // (locale-aware, so names/places sort the way a person would expect).
    const fvStr = String(fv), rawStr = raw;
    if(op===":") return fvStr.toLowerCase().includes(rawStr.toLowerCase());
    if(op==="=") return fvStr.toLowerCase() === rawStr.toLowerCase();
    if(op==="!=") return !fvStr.toLowerCase().includes(rawStr.toLowerCase());
    const cmpAlpha = fvStr.localeCompare(rawStr, "de", {sensitivity:"base"});
    if(op===">") return cmpAlpha>0;
    if(op==="<") return cmpAlpha<0;
    if(op===">=") return cmpAlpha>=0;
    if(op==="<=") return cmpAlpha<=0;
    return fvStr.toLowerCase().includes(rawStr.toLowerCase());
  }
  // plain word => search across all text
  const hay=[f.name,f.site,f.glider,f.pilot,f.customFields?.passagier,f.customFields?.landung,f.customFields?.reise,f.customFields?.routenTyp,f.comment,f.notes,f.date,f.year].join(" ").toLowerCase();
  return hay.includes(tok.toLowerCase());
}
// Default row order of the "Flugdaten" block in the flight detail view —
// matches what the fixed layout used to be before rows became drag-
// reorderable. The saved order (service:flugdatenOrder, one global
// preference for all flights) is merged against this on load: known ids
// keep the saved order, anything new (a future added field) falls back to
// its position here, and stale/removed ids are silently dropped.
const FLUGDATEN_DEFAULT_ORDER = [
  "reise","date","glider","typ","passagier","startTime","site","startAlt","endTime","landung","endAlt","dauer","distanz",
  "routenTyp","maxFreieStrecke","maxFlachesDreieck","maxFaiDreieck","speed","maxAlt","hDiff","maxSteigen","maxSinken","hGew",
  "entfernungSL","rangDauer","pctDauer","rangStrecke","pctStrecke",
];
// ── SORT ENGINE ──────────────────────────────────────────────────────────
// Categorical fields offered for the optional second grouping level
// (nested inside each year) — deliberately narrower than the full
// SORT_OPTIONS list, since grouping by a continuous numeric field (e.g.
// Distanz, Dauer) would just create one tiny group per flight.
// Used for both Gr. 1° and Gr. 2° (same field list in both, "Keine" added
// separately in the dropdown UI itself).
const MONTH_NAMES_DE = ["Januar","Februar","März","April","Mai","Juni","Juli","August","September","Oktober","November","Dezember"];
// Gemeinsame Breiten-Formel fürs Suchen/Sortieren/Gruppieren-Panel: das
// Suchfeld (Zeile 1) und die Gr. 1°/2°-Hauptschalter (Zeile 2/3, bei
// aktiver Gruppe) sollen exakt gleich breit sein und dabei ~15% schmaler
// als die Gr.-Schalter vorher (im Standardzustand: aktive Gruppe, noch
// keine eigene Gruppen-Sortierung gewählt, Sortierfeld-Button zeigt
// "Name"). Koeffizienten empirisch aus dieser Referenzbreite abgeleitet
// (85%-93px ≈ 0.85 × vorherige Breite) und so gewählt, dass die Zeile
// weiterhin exakt bis zum rechten Rand reicht (kein Leerraum) — bei
// deaktivierter Gruppe bleibt der Gr.-Schalter unverändert bei flex:1, da
// er dann allein in seiner Zeile steht.
const SEARCH_SORT_PRIMARY_BASIS = "calc(85% - 93px)";
// Ergänzt SEARCH_SORT_PRIMARY_BASIS oben: nimmt in der Gr.-Zeile exakt die
// Breite ein, die der schmalere Gr.-Hauptschalter freigibt (rechnerisches
// Komplement, damit die Zeile ohne Leerraum bis zum rechten Rand reicht).
// Vorher inhaltsabhängig (bis 110px) statt fest — dadurch wackelte auch
// die Breite des Gr.-Hauptschalters je nach gewähltem Sortierfeld. Jetzt
// fest, damit Gr. 1° und Gr. 2° immer exakt gleich breit sind, unabhängig
// vom Inhalt.
const GROUP_SORT_FIELD_BASIS = "0 0 calc(15% + 49px)";
// Matching flex-basis percentages allein reichte auf manchen Geräten nicht
// für pixelgleiche Kacheln in diesem Panel — <input> und <button> haben in
// Safari leicht unterschiedliche Standard-Metriken, und eine Höhe nur über
// Padding+Zeilenhöhe zu erzeugen ist entsprechend fragil. Jede Kachel in
// den drei Zeilen (Suchen/Sortieren/Reihenfolge, Gr. 1°, Gr. 2°) bekommt
// deshalb explizit dieselbe feste Höhe statt einer aus Inhalt/Padding
// abgeleiteten.
const PANEL_TILE_HEIGHT = 34;
const GROUP_FIELDS = [
  { id: "jahr",    label: "Jahr" },
  { id: "monat",   label: "Monat" },
  { id: "std",     label: "Std." },
  { id: "glider",  label: "Schirm" },
  { id: "typ",     label: "Typ" },
  { id: "pax",     label: "Passagier" },
  { id: "site",    label: "Startplatz" },
  { id: "landung", label: "Landeplatz" },
  { id: "reise",   label: "Reise" },
  { id: "hikeOrt", label: "Hike-Ort" },
  { id: "rating",  label: "Bewertung" },
  { id: "routenTyp", label: "Routenart" },
];

const SORT_OPTIONS = [
  { id: "number",   label: "Nummer" },
  { id: "date",     label: "Datum" },
  { id: "jahr",     label: "Jahr" },
  { id: "monat",    label: "Monat" },
  { id: "tag",      label: "Monatstag" },
  { id: "startTime", label: "Startzeit" },
  { id: "endTime",  label: "Landezeit" },
  { id: "site",     label: "Startplatz" },
  { id: "landung",  label: "Landeplatz" },
  { id: "glider",   label: "Schirm" },
  { id: "typ",      label: "Typ" },
  { id: "pax",      label: "Passagier" },
  { id: "reise",    label: "Reise" },
  { id: "duration", label: "Dauer" },
  { id: "dist",     label: "Distanz" },
  { id: "routenTyp", label: "Routenart" },
  { id: "alt",      label: "Max. Höhe" },
  { id: "startAlt", label: "Start müM" },
  { id: "endAlt",   label: "Landung müM" },
  { id: "hDiff",    label: "H.Diff." },
  { id: "speed",    label: "Ø Speed" },
  { id: "maxSteigen", label: "Max.Steigen" },
  { id: "maxSinken", label: "Max.Sinken" },
  { id: "hGew",     label: "H.Gew." },
  { id: "entfernungSL", label: "Entf. S-L" },
  { id: "rangDauer", label: "Rang Dauer" },
  { id: "pctDauer", label: "% Dauer" },
  { id: "rangStrecke", label: "Rang Strecke" },
  { id: "pctStrecke", label: "% Strecke" },
  { id: "rating",   label: "Bewertung" },
  { id: "hikeOrt",         label: "Hike-Ort" },
  { id: "hikeStarthoehe",  label: "Hike-Starthöhe" },
  { id: "hikeHoehenmeter", label: "Hike-Höhenmeter" },
  { id: "hikeDauer",       label: "Hike-Dauer" },
  { id: "hikeHmProStd",    label: "Höhenmeter/Std." },
];
function parseDateToTs(d, timeStr) {
  if (!d) return 0;
  const m = String(d).match(/(\d{1,2})\.(\d{1,2})\.(\d{2,4})/);
  if (!m) return 0;
  let [_, dd, mm, yy] = m;
  yy = yy.length === 2 ? (+yy >= 30 ? "19" + yy : "20" + yy) : yy;
  let hh = 0, min = 0, sec = 0;
  if (timeStr) {
    const tm = String(timeStr).match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (tm) { hh = +tm[1]; min = +tm[2]; sec = +(tm[3] || 0); }
  }
  return new Date(+yy, +mm - 1, +dd, hh, min, sec).getTime();
}

// Feste Reihenfolge/Beschriftung der Kennzahlen aus computeSearchStats, als
// eigene Liste (statt nur inline im Rückgabe-Array), damit die Auswahl-
// /Reihenfolge-Kachel (⚙️ neben der Flug-Anzahl) dieselben Keys/Labels wie
// die tatsächliche Berechnung verwendet und beide nie auseinanderlaufen
// können. Die ursprünglichen 10 sind standardmässig aktiv; die zusätzlichen
// Kennzahlen darunter (defaultEnabled:false) lassen sich über ⚙️ dazuwählen,
// ohne die bisherige Kachel bei bestehenden Nutzern zu verändern.
const SEARCH_STATS_DEFS = [
  { key: "zeitraum",     label: "Zeitraum" },
  { key: "gesamtzeit",   label: "Gesamtzeit" },
  { key: "gesDistanz",   label: "Ges.Distanz" },
  { key: "avgDauer",     label: "Ø Dauer" },
  { key: "avgDistanz",   label: "Ø Distanz" },
  { key: "maxDauer",     label: "max. Dauer" },
  { key: "maxKm",        label: "max. km" },
  { key: "maxHoehe",     label: "max. Höhe" },
  { key: "startplaetze", label: "Startplätze" },
  { key: "schirme",      label: "Schirme" },
  { key: "landeplaetze",    label: "Landeplätze",      defaultEnabled: false },
  { key: "flugtage",        label: "Flugtage",         defaultEnabled: false },
  { key: "biplace",         label: "Biplace-Flüge",    defaultEnabled: false },
  { key: "avgHoehengewinn", label: "Ø Höhengewinn",    defaultEnabled: false },
  { key: "maxSteigen",      label: "Max. Steigen",     defaultEnabled: false },
  { key: "maxSinken",       label: "Max. Sinken",      defaultEnabled: false },
];
// Kompakte Statistik über eine (Such-)Ergebnismenge — bewusst breit
// gestreut über Dauer/Distanz/Höhe/Bewertung/Vielfalt, nicht nur die
// naheliegenden Summen, damit die Auswahl auch für "wie war diese
// Teilmenge insgesamt" auf einen Blick nützlich ist.
function computeSearchStats(flights) {
  if (!flights.length) return [];
  const fmtDur = (sec) => { const h=Math.floor(sec/3600), m=Math.floor((sec%3600)/60); return `${h}h ${String(m).padStart(2,"0")}m`; };
  const totalSec = flights.reduce((s,f)=>s+(f.durationSec||0),0);
  const totalDist = flights.reduce((s,f)=>s+(f.totalDist||0),0);
  const withDur = flights.filter(f=>f.durationSec>0);
  const withDist = flights.filter(f=>f.totalDist>0);
  const longest = withDur.length ? withDur.reduce((a,b)=> b.durationSec>a.durationSec?b:a) : null;
  const farthest = withDist.length ? withDist.reduce((a,b)=> b.totalDist>a.totalDist?b:a) : null;
  const withMaxAlt = flights.filter(f=>f.maxAlt>0);
  const highest = withMaxAlt.length ? withMaxAlt.reduce((a,b)=> b.maxAlt>a.maxAlt?b:a) : null;
  const sites = new Set(flights.map(f=>f.site).filter(Boolean));
  const gliders = new Set(flights.map(f=>f.glider).filter(Boolean));
  const dated = flights.filter(f=>f.date).map(f=>({f, ts: parseDateToTs(f.date, f.startTime)})).sort((a,b)=>a.ts-b.ts);
  const landeplaetze = new Set(flights.map(f=>f.customFields?.landung).filter(Boolean));
  const flugtage = new Set(flights.map(f=>f.date).filter(Boolean));
  const biplace = flights.filter(f=>(f.customFields?.passagier||"").trim()).length;
  const withHGew = flights.filter(f=>parseFloat(f.customFields?.hGew)>0);
  // Max. Steigen/Sinken picken je den extremsten Einzelwert (samt Flugname),
  // gleiches Muster wie max. Dauer/km/Höhe oben. maxSteigen ist positiv,
  // maxSinken negativ gespeichert (siehe analyzeIGC) — Max. Sinken ist
  // deshalb der kleinste (am stärksten negative) Wert, nicht der grösste.
  const steigenVals = flights.map(f=>({f, v:parseFloat(f.customFields?.maxSteigen)})).filter(x=>Number.isFinite(x.v));
  const bestSteigen = steigenVals.length ? steigenVals.reduce((a,b)=> b.v>a.v?b:a) : null;
  const sinkenVals = flights.map(f=>({f, v:parseFloat(f.customFields?.maxSinken)})).filter(x=>Number.isFinite(x.v));
  const worstSinken = sinkenVals.length ? sinkenVals.reduce((a,b)=> b.v<a.v?b:a) : null;
  const values = {
    zeitraum: dated.length ? `${shortDate(dated[0].f.date)}–${shortDate(dated[dated.length-1].f.date)}` : "—",
    gesamtzeit: totalSec>0 ? fmtDur(totalSec) : "—",
    gesDistanz: totalDist>0 ? totalDist.toFixed(1)+" km" : "—",
    avgDauer: withDur.length ? fmtDur(Math.round(totalSec/withDur.length)) : "—",
    avgDistanz: withDist.length ? (totalDist/withDist.length).toFixed(1)+" km" : "—",
    maxDauer: longest ? `${longest.durationStr||fmtDur(longest.durationSec)} (${longest.name})` : "—",
    maxKm: farthest ? `${farthest.totalDist.toFixed(1)} km (${farthest.name})` : "—",
    maxHoehe: highest ? `${highest.maxAlt} m (${highest.name})` : "—",
    startplaetze: String(sites.size),
    schirme: String(gliders.size),
    landeplaetze: String(landeplaetze.size),
    flugtage: String(flugtage.size),
    biplace: String(biplace),
    avgHoehengewinn: withHGew.length ? Math.round(withHGew.reduce((s,f)=>s+parseFloat(f.customFields?.hGew),0)/withHGew.length)+" m" : "—",
    maxSteigen: bestSteigen ? `${bestSteigen.v} m/s (${bestSteigen.f.name})` : "—",
    maxSinken: worstSinken ? `${worstSinken.v} m/s (${worstSinken.f.name})` : "—",
  };
  return SEARCH_STATS_DEFS.map(d => ({ key: d.key, label: d.label, value: values[d.key] }));
}

// Computes "Reise-Nr./Reise-Flug-Nr." (e.g. "21/4") for every flight tagged
// with a Reise. Trip numbering matches the Reisen page: trips are numbered
// by the manually-saved order (reisen:names, which doubles as the display
// order) — highest number = first in
// that order, same as trips.length - index there — and within a trip,
// flights are numbered by date ascending (oldest flight = position 1).
function computeReiseLabels(flights, reiseOrder) {
  const byTrip = new Map();
  flights.forEach(f => {
    const name = f.customFields?.reise;
    if (!name) return;
    if (!byTrip.has(name)) byTrip.set(name, []);
    byTrip.get(name).push(f);
  });
  // Trip display order: saved manual order first, then any trips missing
  // from it (e.g. brand new ones) appended — mirrors applyOrder on the
  // Reisen page so numbers always agree between the two views.
  const tripNames = [...byTrip.keys()];
  const ordered = [];
  (reiseOrder||[]).forEach(n => { if (byTrip.has(n)) { ordered.push(n); } });
  tripNames.forEach(n => { if (!ordered.includes(n)) ordered.push(n); });

  const labels = new Map(); // flight id -> "tripNr/positionNr"
  ordered.forEach((name, idx) => {
    const tripNr = ordered.length - idx;
    const sorted = [...byTrip.get(name)].sort((a,b) =>
      (parseInt((a.name||"").match(/\d+/)?.[0]||"0",10)) - (parseInt((b.name||"").match(/\d+/)?.[0]||"0",10)));
    sorted.forEach((f, posIdx) => labels.set(f.id, `${tripNr}/${posIdx+1}`));
  });
  return labels;
}

function sortFieldValue(f, sortId) {
  const cf = f.customFields || {};
  switch (sortId) {
    case "year":     return f.year || 0;
    case "date":     return parseDateToTs(f.date || f.rawDate, f.startTime);
    case "number":
    case "name":     return parseInt((f.name || "").match(/\d+/)?.[0] || "0", 10);
    case "startTime": return parseDurToSec(f.startTime);
    case "endTime":  return parseDurToSec(f.endTime);
    case "duration": return f.durationSec || parseDurToSec(f.durationStr);
    case "dist":     return f.totalDist || parseFloat(cf.distKm || cf.dk || 0) || 0;
    case "routenTyp": return (cf.routenTyp || "").toLowerCase();
    case "alt":      return f.maxAlt || +(cf.hMax || cf.hm || 0) || 0;
    case "startAlt": return f.startAlt || +(cf.msa || 0) || 0;
    case "endAlt":   return f.endAlt || +(cf.ml || 0) || 0;
    case "hDiff":    return +(cf.hDiff||0) || 0;
    case "maxSteigen": return +(cf.maxSteigen||0) || 0;
    case "maxSinken": return +(cf.maxSinken||0) || 0;
    case "hGew":     return +(cf.hGew||0) || 0;
    case "entfernungSL": return f.entfernungSL || 0;
    case "rangDauer": return f.rangDauer || 999999;
    case "pctDauer": return f.pctDauer || 0;
    case "rangStrecke": return f.rangStrecke || 999999;
    case "pctStrecke": return f.pctStrecke || 0;
    case "site":     return (f.site || "").toLowerCase();
    case "landung":  return (cf.landung || "").toLowerCase();
    case "glider":   return (f.glider || "").toLowerCase();
    case "typ":      return (cf.typ || "").toLowerCase();
    case "pilot":    return (f.pilot || "").toLowerCase();
    case "pax":      return (cf.passagier || "").toLowerCase();
    case "reise":    return (cf.reise || "").toLowerCase();
    case "speed":    return parseFloat(cf.kmh || 0) || 0;
    case "rating":   return +f.rating || 0;
    case "hikeOrt":  return (cf.hikeOrt || "").toLowerCase();
    case "hikeStarthoehe": return +(cf.hikeStarthoehe||0) || 0;
    case "hikeHoehenmeter": {
      const startAlt = f.startAlt>0 ? f.startAlt : parseFloat(cf.msa);
      const hikeStart = parseFloat(cf.hikeStarthoehe);
      return (Number.isFinite(startAlt) && Number.isFinite(hikeStart)) ? Math.round(startAlt-hikeStart) : 0;
    }
    case "hikeHmProStd": {
      const startAlt = f.startAlt>0 ? f.startAlt : parseFloat(cf.msa);
      const hikeStart = parseFloat(cf.hikeStarthoehe);
      const hoehenmeter = (Number.isFinite(startAlt) && Number.isFinite(hikeStart)) ? Math.round(startAlt-hikeStart) : null;
      const hours = parseHikeDauerToHours(cf.hikeDauer);
      return (hoehenmeter != null && hours > 0) ? Math.round(hoehenmeter/hours) : 0;
    }
    case "hikeDauer": return (cf.hikeDauer || "").toLowerCase();
    case "jahr":     return f.year || 0;
    case "monat":    return f.month ? +f.month : 0; // numeric 1-12, so groups sort chronologically not alphabetically
    case "tag":      { const d = parseInt((f.date||"").split(".")[0], 10); return Number.isFinite(d) ? d : 0; }
    case "std":      { const h = parseInt((f.startTime||"").slice(0,2), 10); return Number.isFinite(h) ? h : -1; }
    default:         return 0;
  }
}
// Orders the distinct sub-group keys themselves (e.g. the list of Schirm-
// or Hike-Ort-names a "Gruppieren" level produces) — separate from
// sortFlights, which orders the flights inside each group. Locale-aware,
// numeric-aware compare so it reads naturally for both text groups (Schirm)
// and numeric-ish ones (Hike-Starthöhe).
function sortSubKeys(keys, dir) {
  const sorted = [...keys].sort((a,b) => String(a).localeCompare(String(b), "de", {numeric:true, sensitivity:"base"}));
  return dir === "desc" ? sorted.reverse() : sorted;
}
// Determines how a group of flights (e.g. all flights with the same
// Schirm, or the same Jahr) is ordered relative to other groups, when the
// person picks a data field to sort the groups BY (not just alphabetically
// by the group's own name).
//
// Only genuinely additive numeric fields — quantities that accumulate per
// flight, where a group total is a meaningful number (Dauer, Distanz,
// H.Diff., H.Gew., Entf. S-L, Hike-Höhenmeter, Bewertung) — are SUMMED
// across the group's flights, e.g. "sort Schirm-groups by total flight
// time". Field ids here must match SORT_OPTIONS/sortFieldValue exactly
// (camelCase, e.g. "startAlt" not "startalt") — a first version of this
// set used the wrong (lowercase, search-syntax) spelling for most of
// these, so they silently fell through to the non-additive branch below.
//
// Everything else numeric is a point-in-time, peak/location, or
// rank/percentage value, where SUMMING across a group is meaningless —
// e.g. summing epoch timestamps (Datum) or launch-site elevations
// (Start müM) across several flights produces a number with no sensible
// interpretation, and was producing visibly wrong group orderings (a
// Reise with more flights could sum to a "later" value than an earlier
// Reise with fewer flights, even though every individual flight in it
// came first chronologically). This includes: Datum, Jahr, Start-/
// Landezeit, Max. Höhe (a peak reached, not a distance covered), Start/
// Landung müM (site elevations), Max.Steigen/Max.Sinken (peak rates), Ø
// Speed, Hike-Starthöhe (trailhead elevation), Rang/%-Werte, Nummer.
// These use the MINIMUM value present in the group instead — "the
// earliest/lowest value in this group" is the sensible representative.
//
// Text fields (Schirm, Startplatz, …) use the alphabetically-first value
// present in the group, since there's no numeric aggregate for those.
const ADDITIVE_GROUP_ORDER_FIELDS = new Set([
  "duration", "dist", "hDiff", "hGew", "entfernungSL", "rating", "hikeHoehenmeter",
]);
function groupOrderValue(groupFlights, fieldId) {
  if (!groupFlights.length) return 0;
  if (fieldId === "anzahl") return groupFlights.length;
  const vals = groupFlights.map(f => sortFieldValue(f, fieldId));
  if (vals.every(v => typeof v === "number")) {
    return ADDITIVE_GROUP_ORDER_FIELDS.has(fieldId) ? vals.reduce((a,b)=>a+b, 0) : Math.min(...vals);
  }
  return [...vals].map(String).sort((a,b)=>a.localeCompare(b,"de",{numeric:true,sensitivity:"base"}))[0];
}
function sortFlights(flights, sortId, dir) {
  if (!sortId) return flights;
  const sorted = [...flights].sort((a, b) => {
    const av = sortFieldValue(a, sortId), bv = sortFieldValue(b, sortId);
    if (typeof av === "string" || typeof bv === "string") {
      return String(av).localeCompare(String(bv));
    }
    return av - bv;
  });
  return dir === "desc" ? sorted.reverse() : sorted;
}

function formatSortValue(f, sortId) {
  const cf = f.customFields || {};
  switch (sortId) {
    case "year":     return f.year ? String(f.year) : "—";
    case "date":     return f.date || f.rawDate || "—";
    case "name":     return f.name || "—";
    case "startTime": return f.startTime || "—";
    case "endTime":  return f.endTime || "—";
    case "duration": return f.durationStr || "—";
    case "dist":     return (f.totalDist || cf.distKm || cf.dk) ? (f.totalDist || cf.distKm || cf.dk) + " km" : "—";
    case "routenTyp": return cf.routenTyp || "—";
    case "alt":      return (f.maxAlt || cf.hMax || cf.hm) ? (f.maxAlt || cf.hMax || cf.hm) + " m" : "—";
    case "startAlt": return (f.startAlt || cf.msa) ? (f.startAlt || cf.msa) + " m" : "—";
    case "endAlt":   return (f.endAlt || cf.ml) ? (f.endAlt || cf.ml) + " m" : "—";
    case "hDiff":    return cf.hDiff ? cf.hDiff + " m" : "—";
    case "maxSteigen": return cf.maxSteigen ? cf.maxSteigen + " m/s" : "—";
    case "maxSinken": return cf.maxSinken ? cf.maxSinken + " m/s" : "—";
    case "hGew":     return cf.hGew ? cf.hGew + " m" : "—";
    case "entfernungSL": return f.entfernungSL!=null ? f.entfernungSL + " km" : "—";
    case "rangDauer": return f.rangDauer!=null ? "#"+f.rangDauer : "—";
    case "pctDauer": return f.pctDauer!=null ? f.pctDauer+"%" : "—";
    case "rangStrecke": return f.rangStrecke!=null ? "#"+f.rangStrecke : "—";
    case "pctStrecke": return f.pctStrecke!=null ? f.pctStrecke+"%" : "—";
    case "site":     return f.site || "—";
    case "landung":  return cf.landung || "—";
    case "glider":   return f.glider || "—";
    case "typ":      return cf.typ || "—";
    case "pilot":    return f.pilot || "—";
    case "pax":      return cf.passagier || "—";
    case "reise":    return cf.reise || "—";
    case "speed":    return cf.kmh ? cf.kmh + " km/h" : "—";
    case "rating":   return f.rating ? "★".repeat(f.rating) : "—";
    case "hikeOrt":  return cf.hikeOrt || "—";
    case "hikeStarthoehe": return cf.hikeStarthoehe ? cf.hikeStarthoehe + " m" : "—";
    case "hikeHoehenmeter": {
      const startAlt = f.startAlt>0 ? f.startAlt : parseFloat(cf.msa);
      const hikeStart = parseFloat(cf.hikeStarthoehe);
      return (Number.isFinite(startAlt) && Number.isFinite(hikeStart)) ? Math.round(startAlt-hikeStart) + " m" : "—";
    }
    case "hikeHmProStd": {
      const startAlt = f.startAlt>0 ? f.startAlt : parseFloat(cf.msa);
      const hikeStart = parseFloat(cf.hikeStarthoehe);
      const hoehenmeter = (Number.isFinite(startAlt) && Number.isFinite(hikeStart)) ? Math.round(startAlt-hikeStart) : null;
      const hours = parseHikeDauerToHours(cf.hikeDauer);
      return (hoehenmeter != null && hours > 0) ? Math.round(hoehenmeter/hours) + " m/h" : "—";
    }
    case "hikeDauer": return cf.hikeDauer || "—";
    case "jahr":     return f.year ? String(f.year) : "—";
    case "monat":    return f.month ? MONTH_NAMES_DE[+f.month-1] || "—" : "—";
    case "tag":      { const d = parseInt((f.date||"").split(".")[0], 10); return Number.isFinite(d) ? String(d)+"." : "—"; }
    case "std":      { const h = parseInt((f.startTime||"").slice(0,2), 10); return Number.isFinite(h) ? String(h).padStart(2,"0")+"–"+String((h+1)%24).padStart(2,"0")+" Uhr" : "—"; }
    default:         return f.durationStr || "—";
  }
}

// For each sort option, which value shows as the secondary (grey, under
// the primary blue value) in the flight list — see Leer_3.csv. Falls back
// to "duration" for anything not explicitly listed.
const SECONDARY_VALUE_FOR_SORT = {
  number: "dist", date: "dist",
  startTime: "duration", endTime: "duration",
  site: "startTime", landung: "endTime",
  glider: "duration", pax: "duration", reise: "duration",
  duration: "dist", dist: "duration",
  alt: "duration",
  startAlt: "startTime", endAlt: "endTime",
  hDiff: "duration", speed: "duration",
  maxSteigen: "duration", maxSinken: "duration", hGew: "duration",
  entfernungSL: "duration", rangDauer: "duration", pctDauer: "duration",
  rangStrecke: "dist", pctStrecke: "dist",
  rating: "duration",
};

// Kleines Symbol unmittelbar vor der Distanz in der Flugliste, wenn die
// Routenart einer der drei automatisch bestimmbaren Kategorien entspricht:
// ▲ für ein Dreieck (grün bei FAI, sonst ohne eigene Farbe — übernimmt
// dadurch exakt die Farbe der umgebenden Distanz-Anzeige, ob grau als
// Sekundärwert oder blau als Primärwert), ↗ für eine Freie Strecke. Bewusst
// reine Unicode-Symbole statt Emoji (🔺 hat eine feste Eigenfarbe und liesse
// sich nicht wie gewünscht einfärben).
function routeTypeGlyph(f) {
  const typ = (f.customFields?.routenTyp || "").trim();
  if (typ === "FAI-Dreieck") return <span style={{color:"#16a34a"}}>▲ </span>;
  if (typ === "Flaches Dreieck") return <span>▲ </span>;
  if (typ === "Freie Strecke") return <span>↗ </span>;
  return null;
}

// "24.06.2026" -> "24.6.26": Jahr auf 2-stellig kürzen, Monat ohne führende
// Null wo möglich (Tag bleibt unverändert). Unbekanntes Format (z.B. leer)
// unverändert zurückgegeben.
function shortDate(d) {
  const s = String(d||"");
  const m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/);
  if (!m) return s;
  return `${m[1]}.${parseInt(m[2],10)}.${m[3].slice(-2)}`;
}

function FlightRow({ f, isLongest, onClick, sortId, selectMode, isSelected, onToggleSelect, reiseLabel, isWide }) {
  const pax = f.customFields?.passagier;
  const showSortValue = sortId && sortId !== "date" && sortId !== "number";
  const secondaryId = SECONDARY_VALUE_FOR_SORT[sortId] || "duration";
  const secondaryText = formatSortValue(f, secondaryId);

  // Wide (iPad/desktop): compact single line — Nr, Datum, Start, Schirm,
  // gap, IGC-badge, then far right Distanz/Dauer. iPhone below is
  // untouched from the original 2-line design.
  if (isWide) {
    return (
      <div onClick={selectMode ? ()=>onToggleSelect(f.id) : onClick}
        style={{padding:"9px 16px",borderBottom:"1px solid rgba(255,255,255,0.04)",cursor:"pointer",display:"flex",alignItems:"center",gap:8,background:isSelected?"rgba(14,165,233,0.1)":"transparent",transition:"background 0.15s",whiteSpace:"nowrap",overflow:"hidden"}}
        onMouseEnter={e=>{ if(!isSelected) e.currentTarget.style.background="rgba(255,255,255,0.03)"; }}
        onMouseLeave={e=>{ if(!isSelected) e.currentTarget.style.background="transparent"; }}>
        {selectMode && (
          <div style={{flexShrink:0,width:20,height:20,borderRadius:6,border:`2px solid ${isSelected?"#7dd3fc":"rgba(232,244,253,0.3)"}`,background:isSelected?"#7dd3fc":"transparent",display:"flex",alignItems:"center",justifyContent:"center"}}>
            {isSelected && <span style={{color:"#0a1628",fontSize:13,fontWeight:900}}>✓</span>}
          </div>
        )}
        {isLongest&&<span style={{fontSize:10,flexShrink:0}}>🏆</span>}
        <span style={{fontWeight:700,fontSize:15,flexShrink:0}}>{f.name}</span>
        {reiseLabel && <span style={{fontSize:10,fontWeight:700,color:"#fcd34d",flexShrink:0}}>{reiseLabel}</span>}
        <span style={{fontSize:11,color:"rgba(232,244,253,0.4)",flexShrink:0}}>{f.date}</span>
        <span style={{fontSize:11,color:"#f87171",overflow:"hidden",textOverflow:"ellipsis",minWidth:0}}>{f.site||"—"}</span>
        {f.glider && <span style={{fontSize:11,color:"rgba(232,244,253,0.4)",overflow:"hidden",textOverflow:"ellipsis",minWidth:0,flexShrink:2}}>· {f.glider}</span>}
        <span style={{flexShrink:0,marginLeft:6,display:"flex",alignItems:"center",gap:4}}>
          {f.pdfOnly&&<span style={{background:"rgba(139,92,246,0.18)",color:"#c4b5fd",borderRadius:20,padding:"1px 7px",fontSize:9,fontWeight:700}}>CSV</span>}
          {f.track?.length>1&&<span style={{background:"rgba(232,244,253,0.18)",color:"rgba(232,244,253,0.75)",borderRadius:20,padding:"1px 7px",fontSize:9,fontWeight:700}}>IGC</span>}
          {f.hikeTrack?.length>1&&<span style={{background:"rgba(34,197,94,0.22)",color:"#4ade80",borderRadius:20,padding:"1px 7px",fontSize:9,fontWeight:700,boxShadow:"0 0 6px rgba(74,222,128,0.5)"}}>GPX</span>}
          {pax&&<span style={{border:"1px solid rgba(232,244,253,0.15)",borderRadius:20,padding:"1px 7px",fontSize:9,color:"rgba(232,244,253,0.5)"}}>👤 {pax}</span>}
        </span>
        <span style={{flex:1}} />
        <div style={{textAlign:"right",flexShrink:0,display:"flex",alignItems:"center",gap:10}}>
          {!showSortValue && f.totalDist ? <span style={{fontSize:11,color:"rgba(232,244,253,0.3)"}}>{routeTypeGlyph(f)}{f.totalDist} km</span> : null}
          {f.hikeTrack?.length>1 && f.customFields?.hikeDauer && (
            <span style={{color:"#4ade80",fontSize:11,fontWeight:600,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis",maxWidth:64,display:"inline-block"}}>🥾{f.customFields.hikeDauer}</span>
          )}
          {f.rating>0 && <span style={{fontSize:11,fontWeight:600,whiteSpace:"nowrap",flexShrink:0}}><span style={{color:"#fde047",fontSize:10}}>{f.rating}</span><span style={{color:"#fde047",fontSize:"0.75em"}}>★</span></span>}
          <span style={{fontSize:13,fontWeight:600,color:"#7dd3fc"}}>{showSortValue && sortId==="dist" && routeTypeGlyph(f)}{showSortValue ? formatSortValue(f, sortId) : (f.durationStr||"—")}</span>
        </div>
      </div>
    );
  }

  // iPhone (original, unchanged 2-line design)
  return (
    <div onClick={selectMode ? ()=>onToggleSelect(f.id) : onClick}
      style={{padding:"11px 16px",borderBottom:"1px solid rgba(255,255,255,0.04)",cursor:"pointer",display:"flex",justifyContent:"space-between",alignItems:"center",background:isSelected?"rgba(14,165,233,0.1)":"transparent",transition:"background 0.15s"}}
      onMouseEnter={e=>{ if(!isSelected) e.currentTarget.style.background="rgba(255,255,255,0.03)"; }}
      onMouseLeave={e=>{ if(!isSelected) e.currentTarget.style.background="transparent"; }}>
      {selectMode && (
        <div style={{marginRight:10,flexShrink:0,width:20,height:20,borderRadius:6,border:`2px solid ${isSelected?"#7dd3fc":"rgba(232,244,253,0.3)"}`,background:isSelected?"#7dd3fc":"transparent",display:"flex",alignItems:"center",justifyContent:"center"}}>
          {isSelected && <span style={{color:"#0a1628",fontSize:13,fontWeight:900}}>✓</span>}
        </div>
      )}
      <div style={{flex:1,minWidth:0}}>
        <div style={{display:"flex",alignItems:"center",gap:6,marginBottom:2}}>
          {isLongest&&<span style={{fontSize:10}}>🏆</span>}
          <span style={{fontWeight:700,fontSize:15}}>{f.name}</span>
          <span style={{fontSize:10,fontWeight:700,color:"#fcd34d",minWidth:26,flexShrink:0}}>{reiseLabel||""}</span>
          <span style={{display:"flex",alignItems:"center",gap:6,flexShrink:0}}>
            {f.pdfOnly&&<span style={{background:"rgba(139,92,246,0.18)",color:"#c4b5fd",borderRadius:20,padding:"1px 7px",fontSize:9,fontWeight:700}}>CSV</span>}
            {f.track?.length>1&&<span style={{background:"rgba(232,244,253,0.18)",color:"rgba(232,244,253,0.75)",borderRadius:20,padding:"1px 7px",fontSize:9,fontWeight:700}}>IGC</span>}
            {f.hikeTrack?.length>1&&<span style={{background:"rgba(34,197,94,0.22)",color:"#4ade80",borderRadius:20,padding:"1px 7px",fontSize:9,fontWeight:700,boxShadow:"0 0 6px rgba(74,222,128,0.5)"}}>GPX</span>}
            {pax&&<span style={{border:"1px solid rgba(232,244,253,0.15)",borderRadius:20,padding:"1px 7px",fontSize:9,color:"rgba(232,244,253,0.5)"}}>👤 {pax}</span>}
          </span>
        </div>
        <div style={{fontSize:11,color:"rgba(232,244,253,0.4)",display:"flex",alignItems:"baseline",whiteSpace:"nowrap",overflow:"hidden"}}>
          <span style={{flexShrink:0}}>{f.date} · <span style={{color:"#f87171"}}>{f.site||"—"}</span></span>
          {f.glider && <span style={{overflow:"hidden",textOverflow:"ellipsis",minWidth:0}}>&nbsp;· {f.glider}</span>}
        </div>
      </div>
      <div style={{textAlign:"right",flexShrink:0,marginLeft:8}}>
        <div style={{fontSize:13,fontWeight:600,color:"#7dd3fc",display:"flex",alignItems:"center",justifyContent:"flex-end",gap:4}}>
          {f.rating>0 && <span><span style={{color:"#fde047",fontSize:12}}>{f.rating}</span><span style={{color:"#fde047",fontSize:"0.75em"}}>★</span></span>}
          {f.hikeTrack?.length>1 && f.customFields?.hikeDauer && (
            <span style={{color:"#4ade80",fontSize:10,fontWeight:600,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis",maxWidth:54,display:"inline-block",verticalAlign:"bottom"}}>🥾{f.customFields.hikeDauer}</span>
          )}
          <span>{showSortValue && sortId==="dist" && routeTypeGlyph(f)}{showSortValue ? formatSortValue(f, sortId) : (f.durationStr||"—")}</span>
        </div>
        {secondaryText !== "—" && (
          <div style={{fontSize:11,color:"rgba(232,244,253,0.3)"}}>{secondaryId==="dist" && routeTypeGlyph(f)}{secondaryText}</div>
        )}
      </div>
    </div>
  );
}

// "Minimal"-Zeile (💡-Menü): einzeilig, nur Nr./Datum/Startplatz/Passagier-
// Symbol/Hike-Symbol/Bewertung/Distanz/Dauer — Schrift/Farbe je Wert
// identisch zu FlightRow (isWide-Variante) übernommen, nur ohne die übrigen
// Elemente (Pokal, Reise-Label, Schirm, CSV/IGC-Badges, Hike-Dauer). Distanz
// wie in formatSortValue/sortFieldValue auch aus customFields.distKm/dk
// übernehmen, nicht nur aus f.totalDist — sonst fehlt sie bei Flügen, deren
// Distanz nur dort (z.B. aus einem alten CSV-Import) steht.
function FlightRowMinimal({ f, onClick, selectMode, isSelected, onToggleSelect }) {
  const pax = f.customFields?.passagier;
  const cf = f.customFields || {};
  const dist = f.totalDist || cf.distKm || cf.dk;
  return (
    <div onClick={selectMode ? ()=>onToggleSelect(f.id) : onClick}
      style={{padding:"9px 16px",borderBottom:"1px solid rgba(255,255,255,0.04)",cursor:"pointer",display:"flex",alignItems:"center",gap:8,background:isSelected?"rgba(14,165,233,0.1)":"transparent",transition:"background 0.15s",whiteSpace:"nowrap",overflow:"hidden"}}
      onMouseEnter={e=>{ if(!isSelected) e.currentTarget.style.background="rgba(255,255,255,0.03)"; }}
      onMouseLeave={e=>{ if(!isSelected) e.currentTarget.style.background="transparent"; }}>
      {selectMode && (
        <div style={{flexShrink:0,width:20,height:20,borderRadius:6,border:`2px solid ${isSelected?"#7dd3fc":"rgba(232,244,253,0.3)"}`,background:isSelected?"#7dd3fc":"transparent",display:"flex",alignItems:"center",justifyContent:"center"}}>
          {isSelected && <span style={{color:"#0a1628",fontSize:13,fontWeight:900}}>✓</span>}
        </div>
      )}
      <span style={{fontWeight:700,fontSize:15,flexShrink:0}}>{f.name}</span>
      <span style={{fontSize:11,color:"rgba(232,244,253,0.4)",flexShrink:0}}>{shortDate(f.date)}</span>
      <span style={{fontSize:11,color:"#f87171",overflow:"hidden",textOverflow:"ellipsis",minWidth:0}}>{f.site||"—"}</span>
      {pax && <span style={{flexShrink:0,border:"1px solid rgba(232,244,253,0.15)",borderRadius:20,padding:"1px 7px",fontSize:9,color:"rgba(232,244,253,0.5)"}}>👤</span>}
      {f.hikeTrack?.length>1 && <span style={{flexShrink:0,background:"rgba(34,197,94,0.22)",color:"#4ade80",borderRadius:20,padding:"1px 7px",fontSize:9,fontWeight:700,boxShadow:"0 0 6px rgba(74,222,128,0.5)"}}>🥾</span>}
      <span style={{flex:1}} />
      <div style={{textAlign:"right",flexShrink:0,display:"flex",alignItems:"center",gap:10}}>
        {f.rating>0 && <span style={{fontSize:11,fontWeight:600,whiteSpace:"nowrap",flexShrink:0}}><span style={{color:"#fde047",fontSize:10}}>{f.rating}</span><span style={{color:"#fde047",fontSize:"0.75em"}}>★</span></span>}
        {dist ? <span style={{fontSize:11,color:"rgba(232,244,253,0.3)"}}>{routeTypeGlyph(f)}{dist} km</span> : null}
        <span style={{fontSize:13,fontWeight:600,color:"#7dd3fc"}}>{f.durationStr||"—"}</span>
      </div>
    </div>
  );
}

// Splits a query string into tokens: parentheses, && / ||  (after
// normalising UND/ODER/AND/OR to those), and atomic terms (field:value,
// field>value, +word, -word, quoted phrases, bare words) — same atomic-term
// pattern the old flat matcher used, just now feeding a real parser below
// instead of a single flat OR-of-AND split.
function tokenizeQuery(q) {
  const s = q.trim()
    .replace(/\s+(UND|AND)\s+/gi, " && ")
    .replace(/\s+(ODER|OR)\s+/gi, " || ")
    .replace(/&&/g, " && ").replace(/\|\|/g, " || ");
  // Unquotierte Terme dürfen nicht bis an ein "(" / ")" heranreichen, sonst
  // verschluckt z.B. "(a b)" die schliessende Klammer als Teil von "b)" statt
  // sie als eigenes Token zu erkennen.
  const re = /\(|\)|&&|\|\||[\wäöü]+(?:>=|<=|!=|≠|>|<|=|:)"[^"]*"|[\wäöü]+(?:>=|<=|!=|≠|>|<|=|:)[^\s()]+|\+[^\s()]+|\-[^\s()]+|"[^"]*"|[^\s()]+/gi;
  const tokens = [];
  let m;
  while ((m = re.exec(s))) {
    let t = m[0];
    if (t !== "(" && t !== ")" && t !== "&&" && t !== "||") t = t.replace(/^"(.*)"$/, "$1");
    tokens.push(t);
  }
  return tokens;
}

// Real recursive-descent parser (the standard technique for any search
// syntax with parentheses — same shape as a SQL WHERE-clause or GitHub/
// Lucene query parser): builds a small AND/OR tree instead of the old flat
// "split on || then on &&" pass, so explicit "(...)" grouping is possible.
// Grammar:  Expr := AndTerm (|| AndTerm)*
//           AndTerm := Atom (&& Atom)*
//           Atom := '(' Expr ')'  |  Leaf
// UND still binds tighter than ODER outside of parentheses, exactly as
// before — parentheses are additive, not a behaviour change for anyone who
// never uses them.
function parseQueryTokens(tokens) {
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  function parseExpr() {
    let node = parseAndTerm();
    while (peek() === "||") { next(); node = { type: "or", left: node, right: parseAndTerm() }; }
    return node;
  }
  function parseAndTerm() {
    let node = parseAtom();
    // Zwei Terme direkt hintereinander (ohne explizites "UND"/"&&") galten
    // bisher nur als UND, wenn ein "&&"-Token dazwischenstand — bei reinem
    // Leerzeichen wurde der zweite Term stillschweigend verschluckt (z.B.
    // "monat>=1 monat<=6" wurde zu nur "monat>=1"). Jetzt zählt auch die
    // reine Aneinanderreihung als UND, solange kein "||" oder ")" folgt.
    while (peek() !== undefined && peek() !== "||" && peek() !== ")") {
      if (peek() === "&&") next();
      node = { type: "and", left: node, right: parseAtom() };
    }
    return node;
  }
  function parseAtom() {
    if (peek() === "(") {
      next();
      const node = parseExpr();
      if (peek() === ")") next(); // tolerate a missing closing paren rather than erroring out
      return node;
    }
    const tok = next();
    if (tok === undefined) return { type: "true" };
    if (tok.startsWith("+")) return { type: "leaf", term: tok.slice(1), negate: false };
    if (tok.startsWith("-")) return { type: "leaf", term: tok.slice(1), negate: true };
    return { type: "leaf", term: tok, negate: false };
  }
  return parseExpr();
}
function evalAst(f, node) {
  switch (node.type) {
    case "or":  return evalAst(f, node.left) || evalAst(f, node.right);
    case "and": return evalAst(f, node.left) && evalAst(f, node.right);
    case "leaf": { const r = evalToken(f, node.term); return node.negate ? !r : r; }
    default: return true;
  }
}
function matchFlights(flights, q){
  if(!q||!q.trim()) return flights;
  const tokens = tokenizeQuery(q);
  if (!tokens.length) return flights;
  const ast = parseQueryTokens(tokens);
  return flights.filter(f => evalAst(f, ast));
}

// ── ADVANCED SEARCH (macOS-Finder-style, multiple combinable criteria) ────
// Builds on top of the existing matchFlights/evalToken text-query engine
// instead of replacing it: each visual row just gets rendered into the same
// "field:value" / "field>value" token syntax already understood above, so
// both the simple one-line search and the row-based builder share one
// matching engine and never disagree with each other.
const SEARCH_FIELDS = [
  { id: "name",      label: "Name/Titel",     type: "text" },
  { id: "site",      label: "Startplatz",     type: "text" },
  { id: "landung",   label: "Landeplatz",     type: "text" },
  { id: "glider",    label: "Schirm",         type: "text" },
  { id: "typ",       label: "Typ",            type: "text" },
  { id: "pilot",     label: "Pilot",          type: "text" },
  { id: "passagier", label: "Passagier",      type: "text", anyOption: true },
  { id: "reise",     label: "Reise",          type: "text", anyOption: true },
  { id: "datum",     label: "Datum",          type: "date" },
  { id: "startzeit", label: "Startzeit",      type: "time" },
  { id: "landezeit", label: "Landezeit",      type: "time" },
  { id: "jahr",      label: "Jahr",           type: "number" },
  { id: "monat",     label: "Monat",          type: "number" },
  { id: "bemerkung", label: "Bemerkung",      type: "text" },
  { id: "dauer",     label: "Dauer (h)",      type: "number" },
  { id: "distanz",   label: "Distanz (km)",   type: "number" },
  { id: "routenart", label: "Routenart",      type: "text" },
  { id: "hoehe",     label: "Max. Höhe (m)",  type: "number" },
  { id: "startalt",  label: "Start müM",      type: "number" },
  { id: "endalt",    label: "Landung müM",    type: "number" },
  { id: "hdiff",     label: "H.Diff. (m)",    type: "number" },
  { id: "speed",     label: "Ø Speed (km/h)", type: "number" },
  { id: "maxsteigen", label: "Max.Steigen (m/s)", type: "number" },
  { id: "maxsinken", label: "Max.Sinken (m/s)", type: "number" },
  { id: "hgew",      label: "H.Gew. (m)",     type: "number" },
  { id: "entfernungsl", label: "Entf. S-L (km)", type: "number" },
  { id: "startlat",  label: "Start Lat",      type: "number" },
  { id: "startlon",  label: "Start Lon",      type: "number" },
  { id: "endlat",    label: "Landung Lat",    type: "number" },
  { id: "endlon",    label: "Landung Lon",    type: "number" },
  { id: "rangdauer", label: "Rang Dauer",     type: "number" },
  { id: "pctdauer",  label: "% Dauer",        type: "number" },
  { id: "rangstrecke", label: "Rang Strecke", type: "number" },
  { id: "pctstrecke", label: "% Strecke",     type: "number" },
  { id: "rating",    label: "Bewertung",      type: "number" },
  { id: "igc",       label: "IGC-Track",      type: "bool" },
  { id: "gpx",       label: "Hike-GPX",       type: "bool" },
  { id: "hikeort",        label: "Hike-Ort",         type: "text" },
  { id: "hikestartpunkt", label: "Hike-Startpunkt",  type: "text" },
  { id: "hikestarthoehe", label: "Hike-Starthöhe (m)", type: "number" },
  { id: "hikehoehenmeter", label: "Hike-Höhenmeter (m)", type: "number" },
  { id: "hikedauer",      label: "Hike-Dauer",       type: "text" },
  { id: "hikehmprostd",   label: "Höhenmeter/Std.",  type: "number" },
];
const BOOL_OPTIONS = [
  { value: "ja",   label: "Vorhanden" },
  { value: "nein", label: "Nicht vorhanden" },
];
const ADV_OPS_NUM = [">=", "<=", "!=", ">", "<", "=", "between"];
const ADV_OPS_TEXT = [":", "=", "!=", ">", "<", ">=", "<="];

// All fields a data tile in the flight detail view can be set to show,
// plus the default 9-tile layout (matches what used to be hardcoded).
const TILE_FIELD_OPTIONS = [
  { key: "duration",  label: "Dauer",         icon: "⏱",  get: fl => fl.durationStr || "—" },
  { key: "maxAlt",    label: "Max. Höhe",     icon: "⬆",  get: fl => fl.maxAlt ? fl.maxAlt+" m" : "—" },
  { key: "distanz",   label: "Distanz",       icon: "📏", get: fl => fl.totalDist ? fl.totalDist+" km" : (fl.customFields?.distKm||fl.customFields?.dk ? (fl.customFields.distKm||fl.customFields.dk)+" km" : "—") },
  { key: "startAlt",  label: "Start müM",     icon: "↑",  get: fl => fl.startAlt>0 ? fl.startAlt+" m" : (fl.customFields?.msa ? fl.customFields.msa+" m" : "—") },
  { key: "endAlt",    label: "Land. müM",     icon: "↓",  get: fl => fl.endAlt>0 ? fl.endAlt+" m" : (fl.customFields?.ml ? fl.customFields.ml+" m" : "—") },
  { key: "hDiff",     label: "H.Diff.",       icon: "↕",  get: fl => fl.customFields?.hDiff ? fl.customFields.hDiff+" m" : "—" },
  { key: "maxSinken", label: "Max.Sinken",    icon: "⬇",  get: fl => fl.customFields?.maxSinken ? fl.customFields.maxSinken+" m/s" : "—" },
  { key: "maxSteigen", label: "Max.Steigen",  icon: "⬆",  get: fl => (fl.customFields?.maxSteigen||fl.maxClimb) ? (fl.customFields?.maxSteigen||fl.maxClimb)+" m/s" : "—" },
  { key: "speed",     label: "Ø Speed",       icon: "💨", get: fl => fl.customFields?.kmh ? fl.customFields.kmh+" km/h" : "—" },
  { key: "hGew",      label: "Höhengewinn",   icon: "📈", get: fl => fl.customFields?.hGew ? fl.customFields.hGew+" m" : "—" },
  { key: "entfernungSL", label: "Entf. S-L",  icon: "📐", get: fl => fl.entfernungSL!=null ? fl.entfernungSL+" km" : "—" },
  { key: "rangDauer", label: "Rang Dauer",    icon: "🏅", get: fl => fl.rangDauer!=null ? "#"+fl.rangDauer : "—" },
  { key: "pctDauer",  label: "% Dauer",       icon: "📊", get: fl => fl.pctDauer!=null ? fl.pctDauer+"%" : "—" },
  { key: "rangStrecke", label: "Rang Strecke", icon: "🏅", get: fl => fl.rangStrecke!=null ? "#"+fl.rangStrecke : "—" },
  { key: "pctStrecke", label: "% Strecke",    icon: "📊", get: fl => fl.pctStrecke!=null ? fl.pctStrecke+"%" : "—" },
  { key: "rating",    label: "Bewertung",     icon: "⭐️", get: fl => fl.rating ? "★".repeat(fl.rating) : "—" },
  { key: "hikeStartpunkt", label: "Hike-Startpunkt", icon: "🥾", hikeOnly: true, get: fl => fl.customFields?.hikeStartpunkt || "—" },
  { key: "hikeOrt",        label: "Hike-Ort",        icon: "🥾", hikeOnly: true, get: fl => fl.customFields?.hikeOrt || "—" },
  { key: "hikeStarthoehe", label: "Hike-Starthöhe",  icon: "🥾", hikeOnly: true, get: fl => fl.customFields?.hikeStarthoehe ? fl.customFields.hikeStarthoehe+" m" : "—" },
  { key: "hikeHoehenmeter", label: "Hike-Höhenmeter", icon: "🥾", hikeOnly: true, get: fl => {
      const startAlt = fl.startAlt>0 ? fl.startAlt : parseFloat(fl.customFields?.msa);
      const hikeStart = parseFloat(fl.customFields?.hikeStarthoehe);
      return (Number.isFinite(startAlt) && Number.isFinite(hikeStart)) ? Math.round(startAlt-hikeStart)+" m" : "—";
    } },
  { key: "hikeDauer",      label: "Hike-Dauer",      icon: "🥾", hikeOnly: true, get: fl => fl.customFields?.hikeDauer || "—" },
];
const DEFAULT_TILE_KEYS = ["duration","hikeDauer","distanz","startAlt","endAlt","maxAlt","maxSinken","maxSteigen","hGew"];

// Findet zusammenhängende Läufe von >=2 benachbarten "grouped"-Zeilen —
// die werden mit runder Klammer umschlossen (im Text UND als sichtbare
// Klammer-Linie im Baukasten). Ein einzeln markiertes Kästchen ohne
// Nachbarn hat noch keine Wirkung — erst ab zwei benachbarten Häkchen
// entsteht eine Gruppe, das hält die Bedienung auf ein einziges Kästchen
// pro Zeile reduziert statt zwei separate Start/Ende-Knöpfe.
function computeGroupRuns(rows) {
  const startSet = new Set(), endSet = new Set(), inSet = new Set();
  let runStart = null;
  const closeRun = (end) => {
    if (runStart !== null && end - runStart >= 1) {
      startSet.add(runStart); endSet.add(end);
      for (let k = runStart; k <= end; k++) inSet.add(k);
    }
    runStart = null;
  };
  rows.forEach((r, i) => {
    if (r.grouped) { if (runStart === null) runStart = i; }
    else { closeRun(i-1); }
  });
  closeRun(rows.length - 1);
  return { startSet, endSet, inSet };
}

function buildAdvancedQuery(rows) {
  // Values containing whitespace must be quoted — the query tokenizer
  // (matchFlights/evalToken) splits on spaces outside quotes, so an
  // unquoted "field:Advance Pi 23" silently became three unrelated terms
  // ("field:Advance", "Pi", "23") that essentially never all matched.
  const quoteIfNeeded = v => /\s/.test(v) ? `"${v}"` : v;
  const rowToStr = (r) => {
    const fieldDef = SEARCH_FIELDS.find(f => f.id === r.field);
    const isNumeric = fieldDef?.type === "number" || fieldDef?.type === "date" || fieldDef?.type === "time";
    const op = r.op || (isNumeric ? "=" : ":");
    if (op === "between") {
      if (r.value2 === "" || r.value2 == null) return `${r.field}>=${String(r.value).trim()}`;
      return `${r.field}>=${String(r.value).trim()} && ${r.field}<=${String(r.value2).trim()}`;
    }
    return `${r.field}${op}${quoteIfNeeded(String(r.value).trim())}`;
  };
  const validRows = rows.filter(r => r.value !== "" && r.value != null);
  if (!validRows.length) return "";
  // Each row (after the first) carries its OWN combinator relative to the
  // previous row, and rows checked "gruppiert" (2+ in a row) get wrapped
  // in real parentheses — the query engine now has a proper parser
  // (tokenizeQuery/parseQueryTokens) that understands "(", ")", so
  // "A UND (B ODER C)" can be built and evaluated exactly as written,
  // rather than relying only on UND-binds-tighter-als-ODER precedence.
  const { startSet, endSet } = computeGroupRuns(validRows);
  let out = "";
  validRows.forEach((r, i) => {
    if (i > 0) out += r.combinator === "OR" ? " || " : " && ";
    if (startSet.has(i)) out += "( ";
    out += rowToStr(r);
    if (endSet.has(i)) out += " )";
  });
  return out;
}

function newSearchRow() { return { field: "site", op: ":", value: "", combinator: "AND", grouped: false }; }

function parseTermToken(tok) {
  const m = tok.match(/^([\wäöü]+)\s*(>=|<=|!=|≠|>|<|=|:)\s*(.+)$/i);
  if (!m) return null;
  const field = m[1].toLowerCase();
  if (!SEARCH_FIELDS.find(f => f.id === field)) return null;
  const op = m[2] === "≠" ? "!=" : m[2];
  const value = m[3].trim().replace(/^"(.*)"$/, "$1");
  return { field, op, value };
}

// Reconstructs the row-builder's rows from a query string — used when the
// search panel is reopened after being hidden, so a previously built
// multi-row search reappears as those same rows (incl. UND/ODER per row
// and any "(...)" grouping) instead of just the raw filterText string the
// person would otherwise have to decode by eye to edit further. Only
// single-level nesting round-trips exactly, matching what the row builder
// itself can produce — deeper hand-typed nesting collapses onto one level.
function parseQueryToRows(query) {
  if (!query || !query.trim()) return [newSearchRow()];
  const tokens = tokenizeQuery(query);
  if (!tokens.length) return [newSearchRow()];
  const rows = [];
  let pendingCombinator = "AND";
  let depth = 0;
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === "&&") { pendingCombinator = "AND"; i++; continue; }
    if (tok === "||") { pendingCombinator = "OR"; i++; continue; }
    if (tok === "(") { depth++; i++; continue; }
    if (tok === ")") { depth = Math.max(0, depth-1); i++; continue; }
    const parsed = parseTermToken(tok);
    if (!parsed) return [newSearchRow()];
    const combinator = rows.length ? pendingCombinator : "AND";
    const grouped = depth > 0;
    // Merge a "between" pair back into one row — buildAdvancedQuery always
    // emits these as two consecutive same-field >=/<= entries joined by &&.
    if (parsed.op === ">=" && tokens[i+1] === "&&") {
      const next2 = parseTermToken(tokens[i+2]);
      if (next2 && next2.field === parsed.field && next2.op === "<=") {
        rows.push({ field: parsed.field, op: "between", value: parsed.value, value2: next2.value, combinator, grouped });
        i += 3;
        continue;
      }
    }
    rows.push({ ...parsed, combinator, grouped });
    i++;
  }
  return rows.length ? rows : [newSearchRow()];
}

// Menschenlesbare Kurzfassung des rohen Such-Codes (z.B. "site:Fiesch &&
// jahr>=2023" -> "Startplatz enthält "Fiesch" und Jahr ab 2023") — für die
// Anzeige in der Treffer-Zeile, statt dort den rohen Abfrage-Code zu
// zeigen. Baut auf demselben Parser wie die Auswertung selbst
// (tokenizeQuery/parseQueryTokens), damit die Anzeige nie von dem
// abweicht, was tatsächlich gefiltert wird.
const SEARCH_FIELD_ALIASES = {
  duration: "dauer", dist: "distanz", km: "distanz",
  hoehe: "hoehe", "höhe": "hoehe", maxhoehe: "hoehe", "maxhöhe": "hoehe", alt: "hoehe",
  year: "jahr", date: "datum", starttime: "startzeit", endtime: "landezeit",
  kmh: "speed", bewertung: "rating", titel: "name", pax: "passagier",
};
// Symbole statt Verben ("enthält"/"ist") — kürzer und auf einen Blick
// erfassbar, ohne dass ein Satz gelesen werden muss.
const FILTER_OP_SYMBOLS = { ":": ":", "=": "=", "!=": "≠", ">": ">", "<": "<", ">=": "≥", "<=": "≤" };
// Durchgestrichener Text rein per Unicode (COMBINING LONG STROKE OVERLAY
// nach jedem Zeichen) — bleibt reiner String, keine JSX-Elemente nötig für
// die Filter-Anzeige neben der Trefferzahl (die baut bisher überall auf
// verketteten Strings statt React-Knoten auf).
function strikethroughText(s) {
  return s.split("").map(ch => ch + "̶").join("");
}
function formatFilterTerm(tok) {
  const m = tok.match(/^([\wäöü]+)\s*(>=|<=|!=|≠|>|<|=|:)\s*(.+)$/i);
  if (!m) return /\s/.test(tok) ? `"${tok}"` : tok; // plain word (freie Textsuche)
  const rawField = m[1].toLowerCase();
  const op = m[2] === "≠" ? "!=" : m[2];
  const value = m[3].trim().replace(/^"(.*)"$/, "$1");
  const fieldDef = SEARCH_FIELDS.find(f => f.id === (SEARCH_FIELD_ALIASES[rawField] || rawField));
  const label = fieldDef?.label || rawField;
  if ((rawField === "passagier" || rawField === "pax" || rawField === "reise") && value === "*") {
    return op === "!=" ? strikethroughText(label) : label;
  }
  if (fieldDef?.type === "bool") {
    const want = ["ja","vorhanden","true","1"].includes(value.toLowerCase());
    const positive = op === "!=" ? !want : want;
    return positive ? label : strikethroughText(label);
  }
  let valStr = value;
  if (fieldDef?.id === "monat" && /^\d+$/.test(value)) {
    const idx = parseInt(value, 10) - 1;
    if (idx >= 0 && idx < 12) valStr = MONTH_NAMES_DE[idx];
  } else if (/\s/.test(value)) {
    valStr = `"${value}"`;
  }
  // Einheit aus dem Label anfügen (z.B. "Distanz (km)" -> "45 km"), wenn
  // Zahlenfeld mit Einheit und tatsächlich numerischer Wert — kompensiert,
  // dass das Label (das die Einheit bisher trug) komplett wegfällt.
  const unitMatch = fieldDef?.type === "number" && label.match(/\(([^)]+)\)\s*$/);
  if (unitMatch && /^-?\d+([.,]\d+)?$/.test(value)) valStr = `${valStr} ${unitMatch[1]}`;
  // Label komplett weggelassen (auch bei Vergleichsoperatoren) — der Wert
  // (plus ggf. angehängte Einheit) reicht meist zum Verständnis und macht
  // die Anzeige neben der Trefferzahl deutlich kürzer.
  if (op === ":") return valStr;
  return `${FILTER_OP_SYMBOLS[op] || op} ${valStr}`;
}
function formatFilterHuman(query) {
  if (!query || !query.trim()) return "";
  const tokens = tokenizeQuery(query);
  if (!tokens.length) return query;
  const ast = parseQueryTokens(tokens);
  const render = (node, parentType) => {
    if (node.type === "and") return `${render(node.left, "and")} und ${render(node.right, "and")}`;
    if (node.type === "or") {
      const text = `${render(node.left, "or")} oder ${render(node.right, "or")}`;
      return parentType === "and" ? `(${text})` : text;
    }
    if (node.type === "leaf") {
      const text = formatFilterTerm(node.term);
      return node.negate ? `NICHT ${text}` : text;
    }
    return "";
  };
  return render(ast, null);
}

// Collapsed: a single search line (existing behaviour). Expanding it reveals
// a macOS-Finder-like row builder — add any number of Feld/Operator/Wert
// rows, combined either all-UND or all-ODER — which is translated live into
// the same query string the plain text box uses, so results stay identical
// either way.
function SearchBar({ filterText, setFilterText, knownGliders }) {
  // Opens on focus/tap into the search field itself (no separate button
  // needed) and stays independent state from then on — it does NOT close
  // again just because the field's text changes, since that caused the
  // panel to flicker open/closed on every keystroke. Closing only happens
  // via the explicit ✓ button below.
  const [advOpen, setAdvOpen] = useState(false);
  const [rows, setRows] = useState(() => parseQueryToRows(filterText));
  // Tracks the filterText that "rows" currently reflects, so external changes
  // (gespeicherte Darstellung anwenden, freier Text-Input, ✕ löschen) can be
  // detected and re-parsed into rows — ohne das lazy useState-Init wäre rows
  // sonst dauerhaft auf dem allerersten Mount-Wert eingefroren.
  const rowsFilterTextRef = useRef(filterText);
  useEffect(() => {
    if (filterText !== rowsFilterTextRef.current) {
      setRows(parseQueryToRows(filterText));
      rowsFilterTextRef.current = filterText;
    }
  }, [filterText]);

  const applyRows = (nextRows) => {
    setRows(nextRows);
    const next = buildAdvancedQuery(nextRows);
    rowsFilterTextRef.current = next;
    setFilterText(next);
  };
  const updateRow = (idx, patch) => applyRows(rows.map((r,i)=> i===idx ? {...r, ...patch} : r));
  const addRow = () => applyRows([...rows, newSearchRow()]);
  const removeRow = (idx) => {
    const next = rows.filter((_,i)=>i!==idx);
    applyRows(next.length ? next : [newSearchRow()]);
  };

  return (
    <div style={{position:"relative"}}>
      <div style={{position:"relative",height:PANEL_TILE_HEIGHT,boxSizing:"border-box",display:"flex",alignItems:"center",background:"rgba(255,255,255,0.07)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,padding:"0 34px 0 12px"}}>
        <input value={filterText} onChange={e=>setFilterText(e.target.value)} onFocus={()=>setAdvOpen(true)} placeholder="🔍 Suchen…"
          style={{flex:1,minWidth:0,width:"100%",height:"100%",background:"transparent",border:"none",outline:"none",padding:0,margin:0,color:"#e8f4fd",fontSize:12,boxSizing:"border-box",fontFamily:"inherit"}} />
        {filterText && (
          <button onClick={()=>setFilterText("")}
            style={{position:"absolute",right:8,top:"50%",transform:"translateY(-50%)",background:"none",border:"none",color:"rgba(232,244,253,0.4)",cursor:"pointer",fontSize:14}}>✕</button>
        )}
      </div>

      {advOpen && (
        <div style={{position:"absolute",top:"calc(100% + 8px)",left:0,width:"min(92vw, 420px)",zIndex:2000,background:"#0f1f36",boxShadow:"0 12px 32px rgba(0,0,0,0.5)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:12,padding:10}}>
          <div style={{display:"flex",flexDirection:"column",gap:6}}>
            {(() => {
              const { startSet, endSet, inSet } = computeGroupRuns(rows);
              return rows.map((row, idx) => {
              const fieldDef = SEARCH_FIELDS.find(f=>f.id===row.field);
              const grouped = inSet.has(idx);
              return (
                <div key={idx} style={{
                  display:"flex",gap:6,alignItems:"center",
                  borderLeft: grouped ? "2px solid rgba(167,139,250,0.6)" : "2px solid transparent",
                  borderTopLeftRadius: startSet.has(idx) ? 6 : 0,
                  borderBottomLeftRadius: endSet.has(idx) ? 6 : 0,
                  paddingLeft: 4, marginLeft: -2,
                }}>
                  {idx===0 ? (
                    <span style={{minWidth:34,flexShrink:0}} />
                  ) : (
                    <button onClick={()=>updateRow(idx,{combinator: row.combinator==="OR"?"AND":"OR"})}
                      title="Verknüpfung zur vorherigen Zeile umschalten"
                      style={{fontSize:10,fontWeight:700,minWidth:34,textAlign:"center",flexShrink:0,background:row.combinator==="OR"?"rgba(251,191,36,0.18)":"rgba(125,211,252,0.15)",border:`1px solid ${row.combinator==="OR"?"rgba(251,191,36,0.4)":"rgba(125,211,252,0.35)"}`,borderRadius:6,padding:"3px 2px",color:row.combinator==="OR"?"#fbbf24":"#7dd3fc",cursor:"pointer"}}>
                      {row.combinator==="OR"?"ODER":"UND"}
                    </button>
                  )}
                  <button onClick={()=>updateRow(idx,{grouped: !row.grouped})}
                    title="Mit Nachbar-Zeile(n) klammern — ab 2 benachbart markierten Zeilen entsteht eine Klammer-Gruppe"
                    style={{fontSize:12,fontWeight:900,width:20,flexShrink:0,background:row.grouped?"rgba(167,139,250,0.22)":"rgba(255,255,255,0.05)",border:`1px solid ${row.grouped?"rgba(167,139,250,0.5)":"rgba(255,255,255,0.12)"}`,borderRadius:6,padding:"3px 0",color:row.grouped?"#a78bfa":"rgba(232,244,253,0.35)",cursor:"pointer"}}>
                    ( )
                  </button>
                  <select value={row.field}
                    onChange={e=>{
                      const nf = SEARCH_FIELDS.find(f=>f.id===e.target.value);
                      const isNum = nf?.type==="number"||nf?.type==="date"||nf?.type==="time";
                      const isBool = nf?.type==="bool";
                      updateRow(idx, { field: e.target.value, op: isNum ? "=" : ":", value2: undefined, value: isBool ? "ja" : "" });
                    }}
                    style={{background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:8,padding:"5px 2px",color:"#e8f4fd",fontSize:12,width:84,flexShrink:0}}>
                    {SEARCH_FIELDS.map(f=><option key={f.id} value={f.id} style={{background:"#0a1628"}}>{f.label}</option>)}
                  </select>
                  {(() => {
                    if (fieldDef?.type === "bool") return null;
                    const isNumeric = fieldDef?.type === "number" || fieldDef?.type === "date" || fieldDef?.type === "time";
                    const ops = isNumeric ? ADV_OPS_NUM : ADV_OPS_TEXT;
                    return (
                      <select value={row.op || (isNumeric ? "=" : ":")} onChange={e=>updateRow(idx,{op:e.target.value})}
                        style={{background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:8,padding:"5px 2px",color:"#e8f4fd",fontSize:12,width:isNumeric?68:44,flexShrink:0}}>
                        {ops.map(o=><option key={o} value={o} style={{background:"#0a1628"}}>{o==="between"?"zw.":o}</option>)}
                      </select>
                    );
                  })()}
                  {fieldDef?.type === "bool" ? (
                    <select value={row.value||"ja"} onChange={e=>updateRow(idx,{value:e.target.value})}
                      style={{flex:1,minWidth:0,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:8,padding:"5px 8px",color:"#e8f4fd",fontSize:12}}>
                      {BOOL_OPTIONS.map(o=><option key={o.value} value={o.value} style={{background:"#0a1628"}}>{o.label}</option>)}
                    </select>
                  ) : (
                  <input value={row.value==="*"?"":row.value} onChange={e=>updateRow(idx,{value:e.target.value})}
                    placeholder={fieldDef?.anyOption ? "Name, oder \"beliebig\" →" : (row.op==="between" ? "von…" : "Wert…")}
                    disabled={row.value==="*"}
                    list={row.field==="glider" && knownGliders?.length ? "glider-datalist" : undefined}
                    style={{flex:1,minWidth:0,background:row.value==="*"?"rgba(255,255,255,0.03)":"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:8,padding:"5px 8px",color:"#e8f4fd",fontSize:12}} />
                  )}
                  {row.op==="between" && (
                    <input value={row.value2||""} onChange={e=>updateRow(idx,{value2:e.target.value})} placeholder="bis…"
                      style={{flex:1,minWidth:0,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:8,padding:"5px 8px",color:"#e8f4fd",fontSize:12}} />
                  )}
                  {fieldDef?.anyOption && (
                    <button onClick={()=>updateRow(idx,{value: row.value==="*" ? "" : "*"})}
                      title={`Beliebige${fieldDef?.id==="reise"?"":"r"} ${fieldDef?.label}`}
                      style={{background:row.value==="*"?"rgba(125,211,252,0.25)":"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:8,padding:"5px 5px",color:row.value==="*"?"#7dd3fc":"rgba(232,244,253,0.6)",fontSize:10,fontWeight:700,cursor:"pointer",flexShrink:0,whiteSpace:"nowrap"}}>
                      beliebig
                    </button>
                  )}
                  <button onClick={()=>removeRow(idx)} style={{background:"none",border:"none",color:"rgba(232,244,253,0.35)",cursor:"pointer",fontSize:14,padding:"0 2px",flexShrink:0}}>✕</button>
                </div>
              );
              });
            })()}
          </div>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginTop:8}}>
            <button onClick={addRow} style={{background:"rgba(125,211,252,0.12)",border:"1px solid rgba(125,211,252,0.3)",borderRadius:8,padding:"5px 10px",color:"#7dd3fc",fontSize:11,fontWeight:700,cursor:"pointer"}}>+ Zeile</button>
            <button onClick={()=>setAdvOpen(false)} title="Schliessen"
              style={{background:"rgba(34,197,94,0.18)",border:"1px solid rgba(34,197,94,0.4)",borderRadius:8,width:30,height:30,color:"#4ade80",fontSize:14,fontWeight:900,cursor:"pointer",flexShrink:0}}>✓</button>
          </div>
        </div>
      )}
      {knownGliders?.length > 0 && (
        <datalist id="glider-datalist">
          {knownGliders.map(g => <option key={g} value={g} />)}
        </datalist>
      )}
    </div>
  );
}

// ── FLIGHT RENUMBERING (chronological, gapless) ────────────────────────────
// Preserves whatever prefix/suffix text surrounds the embedded number in a
// flight's name (e.g. "Flug 42" -> "Flug 57"), so only the number itself
// changes when a date edit shifts a flight's position in the timeline.
function renumberFlightName(name, newNumber) {
  if (!name) return String(newNumber);
  const m = name.match(/\d+/);
  if (!m) return `${name} ${newNumber}`;
  return name.slice(0, m.index) + String(newNumber) + name.slice(m.index + m[0].length);
}
// Leitet year/month (als Strings, im selben Format wie beim Import/
// Neuanlegen gesetzt) aus einem "dd.mm.yyyy"-Datumsstring ab. Nötig, weil
// year/month eigene, gecachte Felder sind (fürs Gruppieren/Sortieren nach
// Jahr/Monat) statt live aus date abgeleitet zu werden — jede Stelle, die
// date nachträglich ändert, muss sie explizit mit nachziehen, sonst bleibt
// ein Flug dauerhaft unter dem alten Jahr gruppiert, obwohl das Datum
// selbst korrekt angezeigt wird.
function yearMonthFromDateStr(dateStr) {
  const m = String(dateStr||"").match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/);
  if (!m) return { year: "", month: "" };
  const [, , mm, yy] = m;
  const year = yy.length === 2 ? (+yy >= 30 ? "19"+yy : "20"+yy) : yy;
  return { year, month: mm.padStart(2,"0") };
}
// Re-sorts ALL flights chronologically (date + start time) and reassigns a
// gapless 1..N numbering to every one of them, keeping each flight's own
// name style intact. Used whenever any flight's date changes, since that
// can shift its position relative to every other flight, not just itself.
function renumberAllFlights(flights) {
  const sorted = [...flights].sort((a,b) =>
    parseDateToTs(a.date||a.rawDate, a.startTime) - parseDateToTs(b.date||b.rawDate, b.startTime));
  const numberById = new Map(sorted.map((f,i)=>[f.id, i+1]));
  return flights.map(f => ({ ...f, name: renumberFlightName(f.name, numberById.get(f.id)) }));
}

// Höhe für eine Koordinate abfragen. Innerhalb einer groben Schweiz-
// Bounding-Box zuerst swisstopo (swissALTI3D, ~2m Auflösung) versucht —
// Open-Meteos weltweites Höhenraster (~90m) lag speziell bei Grat-/
// Kuppen-Startplätzen systematisch zu tief, gegen swisstopo und
// OpenStreetMap-Kartenmaterial verglichen. Open-Meteo bleibt der
// Fallback (Ausland, oder falls swisstopo nicht erreichbar ist) — wirft
// nie, gibt bei jedem Fehler einfach null zurück statt einen Aufrufer
// abstürzen zu lassen.
async function fetchElevation(lat, lon) {
  const inSwitzerland = lat >= 45.7 && lat <= 47.9 && lon >= 5.8 && lon <= 10.6;
  if (inSwitzerland) {
    try {
      const res = await fetch(`https://api3.geo.admin.ch/rest/services/height?easting=${lon}&northing=${lat}&sr=4326`);
      const data = await res.json();
      const h = parseFloat(data.height);
      if (Number.isFinite(h)) return Math.round(h);
    } catch {} // fällt durch auf Open-Meteo
  }
  try {
    const res = await fetch(`https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lon}`);
    const data = await res.json();
    if (Array.isArray(data.elevation) && data.elevation[0] != null) return Math.round(data.elevation[0]);
  } catch {}
  return null;
}

// Parses either "47.219903, 8.453543" or "41.86336° 21.52994°" (and
// anything in between, e.g. no comma, no degree signs, extra spaces) —
// strip degree symbols, then split on any run of commas/whitespace and
// take the first two numbers as lat/lon. Shared by CoordEdit (single-
// flight edit) and the Massen-Bearbeitung's Start-/Landung-Koordinaten
// fields, so both accept exactly the same input formats.
function parseLatLon(str) {
  if (!str) return null;
  const tokens = str.replace(/°/g, " ").split(/[,\s]+/).map(t=>t.trim()).filter(Boolean);
  if (tokens.length < 2) return null;
  const plat = parseFloat(tokens[0]);
  const plon = parseFloat(tokens[1]);
  if (isNaN(plat) || isNaN(plon)) return null;
  return { lat: plat, lon: plon };
}

function CoordEdit({lat, lon, alt, color, onSave}) {
  const [editing, setEditing] = useState(false);
  const [combined, setCombined] = useState(lat!=null&&lon!=null ? `${lat}, ${lon}` : "");
  const [al, setAl] = useState(alt!=null&&alt>0?String(alt):"");
  const start = () => {
    setCombined(lat!=null&&lon!=null ? `${lat}, ${lon}` : "");
    setAl(alt!=null&&alt>0?String(alt):"");
    setEditing(true);
  };
  const commit = () => {
    setEditing(false);
    const parsed = parseLatLon(combined);
    const nalt = al.trim()===""?0:parseInt(al,10);
    onSave(parsed ? parsed.lat : null, parsed ? parsed.lon : null, isNaN(nalt)?0:nalt);
  };
  const iStyle = {width:"100%",background:"rgba(255,255,255,0.08)",border:"1px solid rgba(125,211,252,0.4)",borderRadius:6,padding:"3px 6px",color:"#e8f4fd",fontSize:11,fontFamily:"monospace",boxSizing:"border-box",marginBottom:3};
  if (editing) {
    return (
      <div>
        <input value={combined} onChange={e=>setCombined(e.target.value)} placeholder="Lat, Lon (z.B. 47.21990, 8.45354) — leer = löschen" autoFocus style={iStyle}
          onKeyDown={e=>{ if(e.key==="Enter"){e.preventDefault();commit();} }} />
        <input value={al} onChange={e=>setAl(e.target.value)} placeholder="müM" style={iStyle}
          onKeyDown={e=>{ if(e.key==="Enter"){e.preventDefault();commit();} }} />
        <button onClick={commit} style={{width:"100%",background:"rgba(125,211,252,0.15)",border:"1px solid rgba(125,211,252,0.3)",borderRadius:6,padding:"3px",color:"#7dd3fc",fontSize:10,cursor:"pointer"}}>✓ Speichern</button>
      </div>
    );
  }
  return (
    <div onClick={start} style={{cursor:"pointer"}}>
      {(lat!=null&&lon!=null) ? (
        <div style={{fontSize:11,color:"rgba(232,244,253,0.7)",fontFamily:"monospace"}}>
          {lat.toFixed(5)}° N<br/>{lon.toFixed(5)}° E
        </div>
      ) : (
        <div style={{fontSize:11,color:"rgba(232,244,253,0.3)",fontFamily:"monospace"}}>— tippen zum Erfassen —</div>
      )}
      {alt>0 && <div style={{fontSize:10,color:color,opacity:0.6,marginTop:3}}>{alt} m ü.M.</div>}
    </div>
  );
}

// Kleiner Kopier-Button für die Start-/Landung-Koordinaten-Kacheln —
// kopiert "lat, lon" in die Zwischenablage, mit kurzem ✓-Feedback.
function CopyCoordButton({lat, lon, color}) {
  const [copied, setCopied] = useState(false);
  if (lat==null || lon==null) return null;
  const doCopy = async (e) => {
    e.stopPropagation();
    const text = `${lat}, ${lon}`;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text; document.body.appendChild(ta); ta.select();
        document.execCommand("copy"); document.body.removeChild(ta);
      }
      setCopied(true);
      setTimeout(()=>setCopied(false), 1200);
    } catch {}
  };
  return (
    <button onClick={doCopy} title="Koordinaten kopieren"
      style={{background:"none",border:"none",color,opacity:copied?1:0.55,fontSize:12,cursor:"pointer",padding:0,lineHeight:1}}>
      {copied ? "✓" : "📋"}
    </button>
  );
}

function EditableTitle({ value, onSave }) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(value||"");
  const commit = () => { setEditing(false); if(val.trim()!==(value||"") && val.trim()!=="") onSave(val.trim()); };
  if (editing) {
    return (
      <input value={val} onChange={e=>setVal(e.target.value)} onBlur={commit} autoFocus
        onKeyDown={e=>{ if(e.key==="Enter"){e.preventDefault();commit();} }}
        style={{fontSize:22,fontWeight:800,marginBottom:4,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(125,211,252,0.4)",borderRadius:8,padding:"2px 8px",color:"#e8f4fd",width:"100%",boxSizing:"border-box"}} />
    );
  }
  return (
    <div onClick={()=>{setVal(value||"");setEditing(true);}} style={{fontSize:22,fontWeight:800,marginBottom:4,cursor:"pointer"}}>
      {value||"—"}
    </div>
  );
}

// Wandelt die frei eingetippte Hike-Dauer (z.B. "2h 30m", "2:30", "150min",
// "2.5") in eine Dezimal-Stundenzahl um — für die Höhenmeter/Std.-Berechnung
// direkt unter der Dauer. Gibt null zurück, wenn nichts Sinnvolles erkannt
// werden kann, statt zu raten.
function parseHikeDauerToHours(s) {
  if (!s) return null;
  const str = String(s).trim();
  const hm = str.match(/^(\d{1,2}):(\d{1,2})$/);
  if (hm) return (+hm[1]) + (+hm[2])/60;
  let h = 0, mn = 0, found = false;
  const hMatch = str.match(/(\d+(?:[.,]\d+)?)\s*(?:h|std)/i);
  if (hMatch) { h = parseFloat(hMatch[1].replace(",", ".")); found = true; }
  const mMatch = str.match(/(\d+)\s*m(?:in)?\b/i);
  if (mMatch) { mn = parseFloat(mMatch[1]); found = true; }
  if (found) return h + mn/60;
  const num = parseFloat(str.replace(",", "."));
  return Number.isFinite(num) ? num : null;
}
function StaticField({label, value, unit, valueColor}) {
  return (
    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"6px 0",borderBottom:"1px solid rgba(255,255,255,0.04)"}}>
      <span style={{fontSize:13,color:"rgba(232,244,253,0.45)",minWidth:90,userSelect:"none",WebkitUserSelect:"none"}}>{label}</span>
      <span style={{fontSize:13,fontWeight:500,color:value?(valueColor||"#e8f4fd"):"rgba(232,244,253,0.25)",textAlign:"right"}}>
        {value ? value+(unit?" "+unit:"") : "—"}
      </span>
    </div>
  );
}

// Same tap-to-edit value behaviour as InlineField, but the label itself is
// also independently editable (tap it to rename what the field means) —
// used for the Hike-Daten card's "Zusatz" row, which starts out generic
// but the person may want to relabel (e.g. "Gipfelzeit", "Pausen").
// Startpunkt accepts either a free-text place name or "lat, lon"
// coordinates — when coordinates are recognized, Starthöhe is fetched
// automatically from the same elevation API the ground profile uses
// (rather than typed by hand) and persisted so it doesn't need refetching
// on every visit; any other Startpunkt text leaves Starthöhe empty.
function HikeStartFields({ startpunkt, starthoehe, ort, hikeTrack, onSavePunkt, onSaveHoehe, onSaveOrt }) {
  // Retroactively fills Startpunkt for a hike track that was already
  // imported before this auto-fill existed (or through some other path
  // that didn't set it) — not just brand-new imports going forward.
  useEffect(() => {
    if (!startpunkt && hikeTrack?.length) {
      const p = hikeTrack[0];
      onSavePunkt(`${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`);
    }
  }, [startpunkt, hikeTrack]);
  // Automatic reverse-geocoding for Ort was removed — the MapTiler
  // village/municipality matching proved unreliably wrong in practice
  // (and untestable directly, since api.maptiler.com blocks automated
  // fetches). Ort is manually editable instead, pre-filled on import from
  // the GPX file's own route name where available (see importGpxFiles /
  // attachGpxToFlight), which the person can then correct freely.
  //
  // Bugfix (Flug 932): this effect used to re-fetch on every mount (i.e.
  // every time the Flugdetail was opened) and, on any fetch failure —
  // offline, rate-limited, blocked in an in-app preview — it cleared an
  // already-correct Starthöhe via onSaveHoehe(""), silently wiping data
  // that had been fetched successfully before. fetchedForRef now tracks
  // which Startpunkt the current Starthöhe belongs to, so a remount with
  // an unchanged Startpunkt and an existing Starthöhe skips the fetch
  // entirely, and a failed fetch leaves a previously stored value intact
  // instead of clearing it.
  // Wichtig: der Aufrufer setzt key={fl.id} auf diese Komponente, damit sie
  // bei jedem Flugwechsel (Wischen im Flugdetail) komplett neu gemountet
  // wird und fetchedForRef hier wirklich frisch startet — sonst würde der
  // Ref beim Wischen den Startpunkt des VORHERIGEN Flugs behalten und die
  // Starthöhe des neuen Flugs fälschlich als "Fetch fehlgeschlagen" leeren
  // (Bug: passierte bei jedem Wisch-Wechsel zu einem Hike-Flug mit
  // Klartext-Startpunkt statt Koordinaten).
  const fetchedForRef = useRef(startpunkt);
  useEffect(() => {
    if (startpunkt === fetchedForRef.current && starthoehe) return;
    const cleaned = (startpunkt||"").trim().replace(/°/g, "").replace(/\s*[NSEW]\b/gi, "");
    const m = cleaned.trim().match(/^(-?\d+\.?\d*)[,\s]+(-?\d+\.?\d*)$/);
    if (!m) { fetchedForRef.current = startpunkt; if (starthoehe) onSaveHoehe(""); return; }
    const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) { fetchedForRef.current = startpunkt; if (starthoehe) onSaveHoehe(""); return; }
    let cancelled = false;
    (async () => {
      try {
        const elev = await fetchElevation(lat, lon);
        if (cancelled) return;
        if (elev != null) {
          onSaveHoehe(String(elev));
          fetchedForRef.current = startpunkt;
        }
        // else: unexpected response shape — leave any existing Starthöhe as is
      } catch (e) {
        // network/fetch failure — leave any existing Starthöhe as is rather
        // than clearing it; will retry on the next Startpunkt change or
        // next mount since fetchedForRef wasn't updated
      }
    })();
    return () => { cancelled = true; };
  }, [startpunkt]);
  return (
    <>
      <InlineField label="Startpunkt" value={startpunkt} onSave={onSavePunkt} />
      <InlineField label="Ort" value={ort} onSave={onSaveOrt} />
      <StaticField label="Starthöhe" value={starthoehe||""} unit="m" />
    </>
  );
}

function EditableLabelField({label, onLabelSave, value, onSave, unit}) {
  const [labelEditing, setLabelEditing] = useState(false);
  const [labelVal, setLabelVal] = useState(label||"");
  const commitLabel = () => {
    setLabelEditing(false);
    if (labelVal.trim() && labelVal!==label) onLabelSave(labelVal.trim());
  };
  return (
    <div data-inline-row style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"6px 0",borderBottom:"1px solid rgba(255,255,255,0.04)"}}>
      {labelEditing ? (
        <input value={labelVal} onChange={e=>setLabelVal(e.target.value)} onBlur={commitLabel} autoFocus
          onKeyDown={e=>{ if(e.key==="Enter"){ e.preventDefault(); e.target.blur(); } }}
          style={{flex:"0 1 90px",background:"rgba(255,255,255,0.08)",border:"1px solid rgba(125,211,252,0.4)",borderRadius:8,padding:"4px 6px",color:"#7dd3fc",fontSize:13}} />
      ) : (
        <span onClick={()=>{setLabelVal(label||"");setLabelEditing(true);}}
          style={{fontSize:13,color:"rgba(125,211,252,0.7)",minWidth:90,cursor:"pointer",textDecoration:"underline",textDecorationStyle:"dotted",textDecorationColor:"rgba(125,211,252,0.35)",userSelect:"none",WebkitUserSelect:"none"}}>
          {label}
        </span>
      )}
      <InlineFieldValueOnly value={value} onSave={onSave} unit={unit} />
    </div>
  );
}
// Just the tap-to-edit value half of InlineField, reused by
// EditableLabelField (which supplies its own label/row wrapper).
function InlineFieldValueOnly({value, onSave, unit}) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(value||"");
  const commit = () => { setEditing(false); if(val!==(value||"")) onSave(val); };
  return editing ? (
    <input value={val} onChange={e=>setVal(e.target.value)} onBlur={commit} autoFocus
      onKeyDown={e=>{ if(e.key==="Enter"){ e.preventDefault(); e.target.blur(); } }}
      style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(125,211,252,0.4)",borderRadius:8,padding:"4px 8px",color:"#e8f4fd",fontSize:13,textAlign:"right"}} />
  ) : (
    <span onClick={()=>{setVal(value||"");setEditing(true);}}
      style={{fontSize:13,fontWeight:500,color:value?"#e8f4fd":"rgba(232,244,253,0.25)",cursor:"pointer",minWidth:60,textAlign:"right"}}>
      {value||(unit?"— "+unit:"—")}
    </span>
  );
}

function InlineField({label, value, onSave, multiline, unit, valueColor, placeholder}) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(value||"");
  const committedByEnter = useRef(false);
  const commit = () => {
    if (committedByEnter.current) { committedByEnter.current = false; return; }
    setEditing(false);
    if(val!==(value||"")) onSave(val);
  };
  const commitAndAdvance = (e) => {
    committedByEnter.current = true; // tell the upcoming blur event to no-op
    setEditing(false);
    if(val!==(value||"")) onSave(val);
    const row = e.target.closest("[data-inline-row]");
    const allRows = [...document.querySelectorAll("[data-inline-row]")];
    const idx = allRows.indexOf(row);
    // Wait for React to finish re-rendering this row back into its
    // "trigger" (span) state before looking for the next row's input,
    // otherwise we're searching a stale DOM snapshot. requestAnimationFrame
    // runs after the browser's next paint, which is reliably after the
    // state update has been committed to the DOM.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        for (let i = idx + 1; i < allRows.length; i++) {
          const nextRow = allRows[i];
          const trigger = nextRow?.querySelector("[data-inline-field-trigger]");
          const select = nextRow?.querySelector("select");
          if (trigger) { trigger.click(); return; }
          if (select) { select.focus(); return; } // e.g. ReiseSelect has no trigger span
        }
      });
    });
  };
  return (
    <div data-inline-row style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"6px 0",borderBottom:"1px solid rgba(255,255,255,0.04)"}}>
      <span style={{fontSize:13,color:"rgba(232,244,253,0.45)",minWidth:90,userSelect:"none",WebkitUserSelect:"none"}}>{label}</span>
      {editing ? (
        multiline
          ? <textarea value={val} onChange={e=>setVal(e.target.value)} onBlur={commit} autoFocus
              style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(125,211,252,0.4)",borderRadius:8,padding:"4px 8px",color:"#e8f4fd",fontSize:13,resize:"vertical",minHeight:48}} />
          : <input value={val} onChange={e=>setVal(e.target.value)} onBlur={commit} autoFocus
              data-inline-field
              onKeyDown={e=>{
                if(e.key==="Enter"){
                  e.preventDefault();
                  commitAndAdvance(e);
                }
              }}
              style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(125,211,252,0.4)",borderRadius:8,padding:"4px 8px",color:"#e8f4fd",fontSize:13,textAlign:"right"}} />
      ) : (
        <span data-inline-field-trigger onClick={()=>{setVal(value||"");setEditing(true);}}
          style={{fontSize:13,fontWeight:500,color:value?(valueColor||"#e8f4fd"):"rgba(232,244,253,0.25)",cursor:"pointer",minWidth:60,textAlign:"right"}}>
          {value||placeholder||(unit?"— "+unit:"—")}
        </span>
      )}
    </div>
  );
}

// Text field with spreadsheet-style inline autocomplete (like Numbers/Excel
// suggesting a matching earlier entry as you type, with the suggested
// remainder shown selected so continuing to type overwrites it, and
// Enter/Tab accepts it) — used for Startplatz/Landeplatz so a long list of
// previously-used places never has to be scrolled through; only the single
// best-matching suggestion appears, inline, as part of the text itself.
function PlaceInlineField({label, value, onSave, suggestions, flights, kind, valueColor}) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(value||"");
  const inputRef = useRef(null);
  const committedByEnter = useRef(false);
  // Dropdown of names containing the typed text anywhere, not just as a
  // prefix (e.g. typing "heimat" finds "Fiescheralp Heimat") — separate
  // from the inline ghost-completion below, which only ever fires for an
  // actual prefix match and stays limited to that (its selected-tail
  // behaviour doesn't make sense for a mid-string match).
  const partialMatches = val.trim()
    ? suggestions.filter(s => s !== val && s.toLowerCase().includes(val.trim().toLowerCase())).slice(0, 6)
    : [];

  const applySuggestion = (typed) => {
    if (!typed) return typed;
    const match = suggestions.find(s => s.toLowerCase().startsWith(typed.toLowerCase()) && s.length > typed.length);
    return match || typed;
  };

  const prevLen = useRef((value||"").length);
  const onChange = (e) => {
    const typed = e.target.value;
    const isDeleting = typed.length < prevLen.current;
    prevLen.current = typed.length;
    if (isDeleting) {
      // Backspace/Delete: respect exactly what's left, no re-suggesting —
      // otherwise the suggested tail would be immediately re-appended and
      // the field could never be shortened or cleared.
      setVal(typed);
      return;
    }
    const suggested = applySuggestion(typed);
    setVal(suggested);
    prevLen.current = suggested.length;
    // Select the auto-completed remainder so the next keystroke naturally
    // overwrites it (matching how Numbers/Excel/Sheets handle this), rather
    // than the person having to manually delete the suggested tail.
    if (suggested !== typed) {
      requestAnimationFrame(() => {
        inputRef.current?.setSelectionRange(typed.length, suggested.length);
      });
    }
  };

  // When the accepted place name matches one already used elsewhere, pull
  // that place's coordinates and altitude so the person doesn't have to
  // re-enter data that's already known for that place. If different
  // flights recorded DIFFERENT coordinates for the same name (typo'd
  // duplicate entry, GPS drift, etc.), that's ambiguous — don't silently
  // guess, ask which one to use instead.
  const [coordChoice, setCoordChoice] = useState(null); // { name, candidates } | null
  const findPlaceCandidates = (name) => {
    if (!name || !flights) return [];
    const matches = flights
      .filter(f => (kind === "start" ? f.site : f.customFields?.landung) === name)
      .filter(f => kind === "start" ? f.startPt : f.endPt)
      .sort((a,b) => parseDateToTs(b.date||b.rawDate) - parseDateToTs(a.date||a.rawDate));
    const seen = new Map(); // "lat,lon,alt" -> candidate
    for (const f of matches) {
      const pt = kind === "start" ? f.startPt : f.endPt;
      const alt = kind === "start" ? f.startAlt : f.endAlt;
      const key = `${pt.lat.toFixed(5)},${pt.lon.toFixed(5)},${alt||0}`;
      if (!seen.has(key)) seen.set(key, { pt, alt, date: f.date, flightName: f.name });
    }
    return [...seen.values()];
  };
  const commitValue = (name) => {
    const candidates = findPlaceCandidates(name);
    if (candidates.length > 1) {
      onSave(name, null); // save the name now; coordinates follow once chosen
      setCoordChoice({ name, candidates });
    } else {
      onSave(name, candidates[0] || null);
    }
  };
  const commit = () => {
    if (committedByEnter.current) { committedByEnter.current = false; return; }
    setEditing(false);
    if(val!==(value||"")) commitValue(val);
  };
  const commitAndAdvance = (e) => {
    committedByEnter.current = true;
    setEditing(false);
    if(val!==(value||"")) commitValue(val);
    const row = e.target.closest("[data-inline-row]");
    const allRows = [...document.querySelectorAll("[data-inline-row]")];
    const idx = allRows.indexOf(row);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        for (let i = idx + 1; i < allRows.length; i++) {
          const nextRow = allRows[i];
          const trigger = nextRow?.querySelector("[data-inline-field-trigger]");
          const select = nextRow?.querySelector("select");
          if (trigger) { trigger.click(); return; }
          if (select) { select.focus(); return; }
        }
      });
    });
  };

  return (
    <div data-inline-row style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"6px 0",borderBottom:"1px solid rgba(255,255,255,0.04)",position:"relative"}}>
      <span style={{fontSize:13,color:"rgba(232,244,253,0.45)",minWidth:90,userSelect:"none",WebkitUserSelect:"none"}}>{label}</span>
      {editing ? (
        <input ref={inputRef} value={val} onChange={onChange} onBlur={commit} autoFocus
          data-inline-field
          onKeyDown={e=>{
            if(e.key==="Enter"||e.key==="Tab"){
              e.preventDefault();
              commitAndAdvance(e);
            }
          }}
          style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(125,211,252,0.4)",borderRadius:8,padding:"4px 8px",color:"#e8f4fd",fontSize:13,textAlign:"right"}} />
      ) : (
        <span data-inline-field-trigger onClick={()=>{setVal(value||"");setEditing(true);}}
          style={{fontSize:13,fontWeight:500,color:value?(valueColor||"#e8f4fd"):"rgba(232,244,253,0.25)",cursor:"pointer",minWidth:60,textAlign:"right"}}>
          {value||"—"}
        </span>
      )}
      {editing && partialMatches.length > 0 && (
        <div
          style={{position:"absolute",top:"100%",right:0,zIndex:20,background:"#14253a",border:"1px solid rgba(255,255,255,0.15)",borderRadius:10,padding:4,boxShadow:"0 8px 24px rgba(0,0,0,0.5)",display:"flex",flexDirection:"column",gap:2,minWidth:160,maxWidth:260}}>
          {partialMatches.map(s => (
            <button key={s}
              onMouseDown={e=>{
                // mousedown (not click) so this fires before the input's
                // onBlur would otherwise close editing and commit first.
                e.preventDefault();
                setVal(s);
                setEditing(false);
                if (s !== (value||"")) commitValue(s);
              }}
              style={{textAlign:"right",background:"transparent",border:"none",borderRadius:6,padding:"6px 8px",color:"#e8f4fd",fontSize:13,cursor:"pointer"}}>
              {s}
            </button>
          ))}
        </div>
      )}
      {coordChoice && (
        <div onClick={()=>setCoordChoice(null)}
          style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.55)",zIndex:250,display:"flex",alignItems:"center",justifyContent:"center",padding:24}}>
          <div onClick={e=>e.stopPropagation()}
            style={{background:"#14253a",borderRadius:16,padding:"18px 20px",maxWidth:340,width:"100%",maxHeight:"80vh",overflowY:"auto",border:"1px solid rgba(255,255,255,0.1)"}}>
            <div style={{fontSize:14,fontWeight:700,marginBottom:4}}>Mehrere Koordinaten für "{coordChoice.name}"</div>
            <div style={{fontSize:12,color:"rgba(232,244,253,0.5)",marginBottom:14}}>Welche soll für diesen Flug gelten?</div>
            <div style={{display:"flex",flexDirection:"column",gap:8}}>
              {coordChoice.candidates.map((c,i)=>(
                <button key={i} onClick={()=>{ onSave(coordChoice.name, c); setCoordChoice(null); }}
                  style={{textAlign:"left",background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px 12px",color:"#e8f4fd",cursor:"pointer"}}>
                  <div style={{fontSize:13,fontWeight:700,fontFamily:"monospace"}}>{c.pt.lat.toFixed(5)}, {c.pt.lon.toFixed(5)}</div>
                  <div style={{fontSize:11,color:"rgba(232,244,253,0.5)",marginTop:2}}>{c.alt||0} m müM · zuletzt bei {c.flightName} ({c.date})</div>
                </button>
              ))}
              <button onClick={()=>setCoordChoice(null)}
                style={{textAlign:"center",background:"none",border:"none",color:"rgba(232,244,253,0.4)",fontSize:12,cursor:"pointer",marginTop:2}}>
                Keine übernehmen
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Dropdown for assigning a flight to a Reise (travel). The list of available
// travel names is user-managed on the Reisen page (freitext there), stored
// under "reisen:names" — this component only reads and offers that list,
// it never creates new names itself.
function ReiseSelect({ value, onSave }) {
  const [names, setNames] = useState([]);
  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("reisen:names");
        if (r) setNames(JSON.parse(r.value) || []);
      } catch {}
    })();
  }, []);
  return (
    <div data-inline-row style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"6px 0",borderBottom:"1px solid rgba(255,255,255,0.04)"}}>
      <span style={{fontSize:13,color:"rgba(232,244,253,0.45)",minWidth:90,userSelect:"none",WebkitUserSelect:"none"}}>Reise</span>
      <select value={value||""} onChange={e=>onSave(e.target.value)}
        style={{background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:8,padding:"4px 8px",color:value?"#e8f4fd":"rgba(232,244,253,0.4)",fontSize:13,textAlign:"right",maxWidth:180}}>
        <option value="" style={{background:"#0a1628"}}>—</option>
        {names.map(n => <option key={n} value={n} style={{background:"#0a1628"}}>{n}</option>)}
      </select>
    </div>
  );
}

// Einfache Levenshtein-Distanz für die Tippfehler-Warnung unten — erkennt
// nahe Duplikate (einzelne falsche Ziffer, fehlendes/zusätzliches
// Leerzeichen usw.), ohne exakte Gleichheit zu verlangen.
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = new Array(n+1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i-1] === b[j-1] ? prev : 1 + Math.min(prev, dp[j], dp[j-1]);
      prev = tmp;
    }
  }
  return dp[n];
}

// Normalisierter, reihenfolge-unabhängiger Schlüssel für ein Namenspaar —
// dient dazu, sich eine explizite "ist kein Tippfehler"-Bestätigung für
// genau dieses Paar zu merken.
function pairKey(a, b) {
  return [a.trim().toLowerCase(), b.trim().toLowerCase()].sort().join("|||");
}

// Findet einen bereits verwendeten Namen, der dem übergebenen sehr ähnlich,
// aber nicht identisch ist (Gross-/Kleinschreibung ignoriert) — Schwelle
// mit der Länge skaliert, damit z.B. eine falsche Ziffer oder ein
// fehlendes Leerzeichen erkannt wird, ohne bei kurzen Namen schon zwei
// abweichende Buchstaben als "ähnlich" zu werten. Als "kein Tippfehler"
// bestätigte Paare (confirmedPairs) werden übersprungen.
function findSimilarName(value, otherNames, confirmedPairs) {
  const v = (value||"").trim();
  if (!v) return null;
  const vLower = v.toLowerCase();
  let best = null, bestDist = Infinity;
  for (const other of otherNames) {
    const o = (other||"").trim();
    if (!o || o.toLowerCase() === vLower) continue;
    if (confirmedPairs && confirmedPairs.has(pairKey(v, o))) continue;
    const dist = levenshtein(vLower, o.toLowerCase());
    const threshold = Math.max(1, Math.min(3, Math.ceil(Math.max(v.length, o.length) * 0.25)));
    if (dist <= threshold && dist < bestDist) { best = o; bestDist = dist; }
  }
  return best;
}

// Dropdown for selecting the glider used on a flight, sourced from the
// actual names entered on the Service/Schirm page's 4 category tabs — not
// the category labels (Solo, Solo light, etc.) themselves, just whatever
// name the person gave each of their up-to-4 gliders there. Vorschlagsliste
// selbstgebaut (Ghost-Vervollständigung + Dropdown darunter), wie bei
// PlaceInlineField, statt natives <input list>/<datalist> — letzteres ist
// auf iOS Safari unzuverlässig bis gar nicht sichtbar.
function SchirmSelect({ value, onSave, extra, flights }) {
  const [equipmentNames, setEquipmentNames] = useState([]);
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(value||"");
  const inputRef = useRef(null);
  const prevLen = useRef((value||"").length);
  // Als "kein Tippfehler" bestätigte Namenspaare (siehe findSimilarName) —
  // dieselbe Liste, die auch Ausrüstung ▸ Wartung befüllt.
  const [confirmedPairs, setConfirmedPairs] = useState(new Set());
  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("service:schirme");
        if (r) {
          const schirme = JSON.parse(r.value) || {};
          const list = Object.values(schirme)
            .map(s => s?.name)
            .filter(n => n && String(n).trim());
          setEquipmentNames(list);
        }
      } catch {}
      try {
        const c = await window.storage.get("service:confirmedSimilarNames");
        if (c) setConfirmedPairs(new Set(JSON.parse(c.value) || []));
      } catch {}
    })();
  }, []);
  const confirmPair = (a, b) => {
    setConfirmedPairs(prev => {
      const next = new Set(prev);
      next.add(pairKey(a, b));
      try { window.storage.set("service:confirmedSimilarNames", JSON.stringify([...next])); } catch {}
      return next;
    });
  };

  // Vorschlagsliste umfasst nicht nur die aktuell in der Ausrüstung
  // eingetragenen Schirme, sondern auch alle jemals in einem Flug
  // verwendeten Namen (z.B. frühere, nicht mehr aktive Schirme) — sonst
  // fehlt ein alter Schirm in der Autovervollständigung, sobald er aus der
  // Ausrüstungsliste entfernt wurde.
  const flightNames = [...new Set((flights||[]).map(f => f.glider).filter(Boolean))];
  const names = [...new Set([...equipmentNames, ...flightNames])].sort((a,b)=>a.localeCompare(b,"de"));

  // Dropdown von Namen, die den getippten Text irgendwo enthalten (nicht
  // nur als Präfix) — gleiches Muster wie bei PlaceInlineField.
  const partialMatches = val.trim()
    ? names.filter(s => s !== val && s.toLowerCase().includes(val.trim().toLowerCase())).slice(0, 6)
    : [];
  const applySuggestion = (typed) => {
    if (!typed) return typed;
    const match = names.find(s => s.toLowerCase().startsWith(typed.toLowerCase()) && s.length > typed.length);
    return match || typed;
  };
  const onChange = (e) => {
    const typed = e.target.value;
    const isDeleting = typed.length < prevLen.current;
    prevLen.current = typed.length;
    if (isDeleting) { setVal(typed); return; }
    const suggested = applySuggestion(typed);
    setVal(suggested);
    prevLen.current = suggested.length;
    if (suggested !== typed) {
      requestAnimationFrame(() => {
        inputRef.current?.setSelectionRange(typed.length, suggested.length);
      });
    }
  };
  const commit = (v) => { onSave(v); setEditing(false); };

  if (!editing) {
    const similarName = findSimilarName(value, names, confirmedPairs);
    return (
      <>
        <div data-inline-row onClick={()=>{setVal(value||"");prevLen.current=(value||"").length;setEditing(true);}}
          style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"6px 0",borderBottom:similarName?"none":"1px solid rgba(255,255,255,0.04)",cursor:"pointer"}}>
          <span style={{display:"flex",alignItems:"center",gap:8}}>
            <span style={{fontSize:13,color:"rgba(232,244,253,0.45)",minWidth:90,userSelect:"none",WebkitUserSelect:"none"}}>Schirm</span>
            {extra}
          </span>
          <span style={{fontSize:13,color:value?"#e8f4fd":"rgba(232,244,253,0.4)"}}>{value || "—"}</span>
        </div>
        {similarName && (
          <div style={{fontSize:11,color:"#fcd34d",display:"flex",justifyContent:"flex-end",alignItems:"center",gap:8,flexWrap:"wrap",padding:"0 0 6px",borderBottom:"1px solid rgba(255,255,255,0.04)"}}>
            <span>⚠️ Ähnlich zu „{similarName}" — Tippfehler?</span>
            <button onClick={(e)=>{ e.stopPropagation(); confirmPair(value, similarName); }}
              style={{background:"rgba(74,222,128,0.15)",border:"1px solid rgba(74,222,128,0.35)",borderRadius:8,padding:"3px 9px",color:"#4ade80",fontSize:11,fontWeight:700,cursor:"pointer"}}>
              ✓ Ok, kein Tippfehler
            </button>
          </div>
        )}
      </>
    );
  }

  return (
    <div data-inline-row style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"6px 0",borderBottom:"1px solid rgba(255,255,255,0.04)",position:"relative"}}>
      <span style={{fontSize:13,color:"rgba(232,244,253,0.45)",minWidth:90,userSelect:"none",WebkitUserSelect:"none"}}>Schirm</span>
      <input ref={inputRef} value={val} onChange={onChange} autoFocus
        onBlur={()=>commit(val)}
        onKeyDown={e=>{ if(e.key==="Enter") e.target.blur(); }}
        style={{background:"rgba(255,255,255,0.08)",border:"1px solid rgba(125,211,252,0.4)",borderRadius:8,padding:"4px 8px",color:"#e8f4fd",fontSize:13,textAlign:"right",maxWidth:180}} />
      {partialMatches.length > 0 && (
        <div
          style={{position:"absolute",top:"100%",right:0,zIndex:20,background:"#14253a",border:"1px solid rgba(255,255,255,0.15)",borderRadius:10,padding:4,boxShadow:"0 8px 24px rgba(0,0,0,0.5)",display:"flex",flexDirection:"column",gap:2,minWidth:160,maxWidth:260}}>
          {partialMatches.map(s => (
            <button key={s}
              onMouseDown={e=>{
                // mousedown (nicht click), damit das vor dem onBlur des
                // Inputs feuert, das sonst zuerst das Bearbeiten beenden
                // und committen würde.
                e.preventDefault();
                commit(s);
              }}
              style={{textAlign:"right",background:"transparent",border:"none",borderRadius:6,padding:"6px 8px",color:"#e8f4fd",fontSize:13,cursor:"pointer"}}>
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}



function DetailContent({ fl, flights, navFlights, customFieldDefs, setFlights, setSelected, setView, setInlinePassagier, setEditData, saveFlight, showFieldEditor, setShowFieldEditor, handleSaveFields, confirmDelete, setConfirmDelete, hideBackButton, isWide, returnTo, detailReturnView }) {

    const autoFields = customFieldDefs.filter(d=>d.formula).map(d=>({...d, value:evalFormula(d.formula,fl,flights)}));
    const manualFields = customFieldDefs.filter(d=>!d.formula);
    // Bestes flaches Dreieck und bestes FAI-Dreieck laut XContest-Vorgaben
    // (siehe estimateTriangleDistance) — unabhängig voneinander berechnet,
    // da die optimale Form für die beiden Kategorien nicht dieselbe sein
    // muss. Nur bei einem tatsächlichen GPS-Track (fl.track) überhaupt
    // möglich, sonst bleiben beide Felder leer.
    const triangleEstimate = useMemo(() => estimateTriangleDistance(fl.track||[]), [fl.id, fl.track]);
    // Freie Strecke (immer 1.0 Pkt./km, siehe estimateFreeDistance) als
    // dritte Kategorie neben Flach/FAI — zusammen ergeben sie den Vorschlag
    // für "Routenart" unten: welche der drei Punktzahlen am höchsten ist.
    const freeDistEstimate = useMemo(() => estimateFreeDistance(fl.track||[]), [fl.id, fl.track]);
    const routenTypSuggestion = useMemo(() => {
      const freiePkt = freeDistEstimate?.length || 0;
      const flachPkt = triangleEstimate?.flach?.points || 0;
      const faiPkt = triangleEstimate?.fai?.points || 0;
      const best = Math.max(freiePkt, flachPkt, faiPkt);
      if (best <= 0) return "";
      if (faiPkt === best) return "FAI-Dreieck";
      if (flachPkt === best) return "Flaches Dreieck";
      return "Freie Strecke";
    }, [freeDistEstimate, triangleEstimate]);
    // FlightMap's route-editing callbacks (move/add/delete a turnpoint) are
    // bound once when its fullscreen map is built, not on every render — so
    // if they closed over `fl` directly, a second edit in the same
    // fullscreen session would silently work off the `fl` from before the
    // first edit and overwrite it. Reading through a ref that's kept fresh
    // every render sidesteps that regardless of when the callback was bound.
    const flRef = useRef(fl);
    flRef.current = fl;
    const recomputeRoutePts = (pts) => {
      // Sum of the actually-drawn legs between consecutive points. For an
      // exact 3-point triangle (the real turnpoints — see
      // estimateTriangleDistance), the closing leg back from the 3rd to
      // the 1st point is a genuine part of the scored perimeter (not just
      // a visual hint), so it's added on top; for any other point count
      // (still 1-2 points mid-edit, a free-distance chain, or a 4th+ point
      // added by mistake) it's simply the open chain — matching exactly
      // what drawRouteLine puts on the map, so distance and line can never
      // show something inconsistent with each other.
      const current = flRef.current;
      const isTriangleRoute = (current.customFields?.routenTyp || "").includes("Dreieck") && pts.length === 3;
      let newLen = 0;
      for (let i=1; i<pts.length; i++) newLen += haversineDistKm(pts[i-1], pts[i]) || 0;
      if (isTriangleRoute) newLen += haversineDistKm(pts[pts.length-1], pts[0]) || 0;
      newLen = +newLen.toFixed(2);
      saveComputedField(current, { routePts:pts, totalDist:newLen, customFields:{distKm:String(newLen)} });
    };
    // Swipe navigation walks navFlights (the active search's results, when
    // a search is active) rather than the full flights list — so swiping
    // through a filtered result stays within those results instead of
    // jumping out to the whole flugbuch.
    const navList = navFlights || flights;
    const flIdx = navList.findIndex(f=>f.id===fl.id);

    // "Typ" is only shown when it has content; this tracks a manual reveal
    // via the discreet "+ Typ" link for entering it the first time, reset
    // whenever the person moves to a different flight.
    const [typRevealed, setTypRevealed] = useState(false);
    const [confirmTypAuto, setConfirmTypAuto] = useState(null); // computed value pending confirmation, or null
    useEffect(() => { setTypRevealed(false); setConfirmTypAuto(null); }, [fl.id]);

    // "Flugdaten"-Zeilenreihenfolge: eine global gespeicherte Präferenz
    // (service:-Präfix, landet automatisch im Backup-Export), nicht pro
    // Flug — gilt also für alle Flüge gleich. Direktes Drag&Drop statt
    // Pfeilen, damit eine Zeile in einem Zug an eine beliebige Position
    // verschoben werden kann, statt einzeln vorbeigeschoben zu werden.
    const [flugdatenOrder, setFlugdatenOrderRaw] = useState(FLUGDATEN_DEFAULT_ORDER);
    useEffect(() => {
      (async () => {
        try {
          const r = await window.storage.get("service:flugdatenOrder");
          if (!r) return;
          const saved = JSON.parse(r.value);
          if (!Array.isArray(saved) || !saved.length) return;
          const known = new Set(FLUGDATEN_DEFAULT_ORDER);
          // Bekannte IDs in der gespeicherten Reihenfolge, alles Neue (ein
          // seither hinzugekommenes Feld) hinten dran, alles Veraltete
          // (ein entferntes Feld) stillschweigend weggelassen.
          const merged = [...saved.filter(id=>known.has(id)), ...FLUGDATEN_DEFAULT_ORDER.filter(id=>!saved.includes(id))];
          setFlugdatenOrderRaw(merged);
        } catch {}
      })();
    }, []);
    const setFlugdatenOrder = (next) => {
      setFlugdatenOrderRaw(next);
      window.storage.set("service:flugdatenOrder", JSON.stringify(next)).catch(()=>{});
    };
    const flugdatenOrderRef = useRef(flugdatenOrder);
    flugdatenOrderRef.current = flugdatenOrder;
    // Der ☰-Griff ist nur in diesem Modus überhaupt vorhanden — sonst
    // konkurrierte er auf Touch-Geräten ständig mit der Textmarkierung
    // (ein Tap-Hold auf/nahe dem Griff löste teils die native
    // Text-Auswahl statt des Drags aus). Ausserhalb des Edit-Modus ist
    // eine Zeile also gar nicht ziehbar, dafür Werte wie gewohnt frei
    // markierbar.
    const [flugdatenEditMode, setFlugdatenEditMode] = useState(false);
    const [draggingFlugdatenId, setDraggingFlugdatenId] = useState(null);
    const flugdatenRowElsRef = useRef({});
    // Target index is computed as a delta from a FIXED reference captured
    // once at pointerdown (start Y position, start index, row height) —
    // not by re-scanning every other row's live (and, mid-drag, already
    // reordered) bounding rect on every single pointermove. The scanning
    // approach turned out to behave asymmetrically in practice (reported:
    // dragging upward could skip several rows at once, downward was
    // capped at one row per gesture no matter how far the drag went) —
    // likely because a row's rect used for the comparison could itself
    // already reflect an earlier reorder step from the same gesture,
    // which the scan doesn't distinguish from a genuinely-unmoved row.
    // Plain arithmetic against a start snapshot has no such state to get
    // out of sync, and up/down fall out of the same formula symmetrically.
    const flugdatenDragStartRef = useRef({ y: 0, index: 0, rowHeight: 40 });
    const handleFlugdatenDragStart = (id, clientY) => {
      const rowEl = flugdatenRowElsRef.current[id];
      flugdatenDragStartRef.current = {
        y: clientY,
        index: flugdatenOrderRef.current.indexOf(id),
        rowHeight: rowEl ? (rowEl.getBoundingClientRect().height || 40) : 40,
      };
    };
    const handleFlugdatenDragMove = (id, clientY) => {
      const { y: startY, index: startIndex, rowHeight } = flugdatenDragStartRef.current;
      const order = flugdatenOrderRef.current;
      const steps = Math.round((clientY - startY) / rowHeight);
      const targetIdx = Math.max(0, Math.min(order.length - 1, startIndex + steps));
      const currentIdx = order.indexOf(id);
      if (targetIdx === currentIdx || currentIdx === -1) return;
      const next = [...order];
      next.splice(currentIdx, 1);
      next.splice(targetIdx, 0, id);
      setFlugdatenOrder(next);
    };

    // Swipe-to-navigate: replaces the small prev/next arrow buttons. Swipe
    // left moves to the next flight in the list (same direction as the old
    // "◀" button, which incremented flIdx), swipe right moves to the
    // previous one (same as "▶", which decremented flIdx). Requires the
    // horizontal movement to clearly dominate over vertical movement so a
    // normal vertical scroll of the page is never mistaken for a swipe.
    const touchStart = useRef(null);
    const goToFlight = (delta) => {
      const next = navList[flIdx + delta];
      if (!next) return;
      setSelected(next);
      setInlinePassagier(next.customFields?.passagier || "");
    };
    const onTouchStart = (e) => {
      // e.touches.length!==1 schliesst insbesondere eine 2-Finger-Spreizgeste
      // aus (z.B. zum Zoomen im Höhenprofil, siehe FlightProfile) — sonst
      // würde der erste der beiden Finger hier als Wisch-Start erfasst und
      // beim Loslassen fälschlich einen Flugwechsel auslösen (genau der
      // Konflikt, der die frühere Pinch-Zoom-Geste unbrauchbar machte).
      if (profileZoomActive || e.touches.length !== 1 || e.target.closest?.('[data-no-swipe]')) { touchStart.current = null; return; }
      const t = e.touches[0];
      touchStart.current = { x: t.clientX, y: t.clientY };
    };
    const onTouchEnd = (e) => {
      if (!touchStart.current || profileZoomActive) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - touchStart.current.x;
      const dy = t.clientY - touchStart.current.y;
      touchStart.current = null;
      const SWIPE_THRESHOLD = 60; // px
      if (Math.abs(dx) < SWIPE_THRESHOLD || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      if (dx < 0) goToFlight(-1); // swipe left -> previous flight
      else goToFlight(1);         // swipe right -> next flight
    };

    // Inline save helper
    const saveField = async (patch) => {
      const upd = { ...fl, ...patch,
        customFields: { ...(fl.customFields||{}), ...(patch.customFields||{}) } };
      await saveFlight(upd);
      setFlights(p=>p.map(f=>f.id===upd.id?upd:f));
      setSelected(upd);
    };
    // "Typ" auto-derived from Passagier/Hike-GPX (Biplace / Hike / "Hike,
    // Biplace" / Solo) but stays freely editable — customFields.typAuto
    // tracks whether the current value is still the app's own computed one.
    // A manual edit via the InlineField below (which always sets
    // typAuto:false) permanently stops the auto-updates for that flight.
    // New/manually-entered flights (no recognizable CSV origin) and any
    // flight with no typ at all are safe to auto-manage right away — there
    // is nothing meaningful to lose. A CSV-imported flight (pdfOnly) that
    // already carries a real Typ value from that import is different: that
    // value might be a deliberate, more specific category than this app's
    // four buckets, so it's never silently overwritten — the person is
    // asked once via a confirmation dialog, and either choice ("Automatisch"
    // or "Beibehalten") is then remembered via typAuto for that flight.
    useEffect(() => {
      const hasPax = !!(fl.customFields?.passagier||"").trim();
      const hasHike = (fl.hikeTrack?.length||0) > 1;
      const computed = hasHike && hasPax ? "Hike, Biplace" : hasHike ? "Hike" : hasPax ? "Biplace" : "Solo";
      const cf = fl.customFields || {};
      if (cf.typAuto === false) return;
      if (cf.typ === computed) return;
      if (cf.typAuto === true) { saveField({ customFields: { typ: computed, typAuto: true } }); return; }
      const hasExistingCsvTyp = !!fl.pdfOnly && !!cf.typ;
      if (hasExistingCsvTyp) { setConfirmTypAuto(computed); }
      else { saveField({ customFields: { typ: computed, typAuto: true } }); }
    }, [fl.id, fl.customFields?.passagier, fl.hikeTrack?.length]);
    // Same as saveField, but for fields that feed into Dauer/H.Diff./Ø Speed
    // (start/end time, start/end altitude, distance). For manually-entered
    // flights with no IGC track — where these values aren't already derived
    // from precise GPS data — recompute the three derived fields from
    // whatever raw inputs are now available, the same way a spreadsheet
    // would live-update a formula cell. Flights with a real IGC track keep
    // their track-derived values untouched, since those are more accurate
    // than anything time/altitude fields alone could give us.
    const saveComputedField = async (currentFl, patch) => {
      const upd = { ...currentFl, ...patch,
        customFields: { ...(currentFl.customFields||{}), ...(patch.customFields||{}) } };
      // Dauer and H.Diff. are always derived live from Startzeit/Landezeit
      // and Start-/Landeplatz-Höhe respectively — including for flights
      // with a real IGC track, so editing those fields by hand afterwards
      // keeps Dauer/H.Diff. in sync instead of leaving them frozen at
      // whatever the original import happened to compute. Distanz is the
      // one exception and stays purely manual: IGC-derived distance wasn't
      // reliable enough to trust, so it's never auto-filled or recomputed
      // here regardless of what else changes.
      const startTs = parseDateToTs(upd.date || upd.rawDate, upd.startTime);
      const endTs = parseDateToTs(upd.date || upd.rawDate, upd.endTime);
      if (upd.startTime && upd.endTime) {
        let diffSec = Math.round((endTs - startTs) / 1000);
        if (diffSec < 0) diffSec += 24*3600; // landing past midnight
        if (diffSec > 0) {
          upd.durationSec = diffSec;
          const h = Math.floor(diffSec/3600), m = Math.floor((diffSec%3600)/60);
          upd.durationStr = `${h}h ${String(m).padStart(2,"0")}m`;
        }
      }
      const startAltNum = +upd.startAlt || +(upd.customFields?.msa||0) || 0;
      const endAltNum = +upd.endAlt || +(upd.customFields?.ml||0) || 0;
      if (startAltNum && endAltNum) {
        upd.customFields = { ...upd.customFields, hDiff: String(Math.abs(startAltNum - endAltNum)) };
      }
      const distNum = parseFloat(upd.totalDist || upd.customFields?.distKm || upd.customFields?.dk || 0);
      if (distNum > 0 && upd.durationSec > 0) {
        const kmh = distNum / (upd.durationSec / 3600);
        upd.customFields = { ...upd.customFields, kmh: kmh.toFixed(1) };
      }
      await saveFlight(upd);
      setFlights(p=>p.map(f=>f.id===upd.id?upd:f));
      setSelected(upd);
    };
    const [notesEditing, setNotesEditing] = useState(false);
    const [profileRange, setProfileRange] = useState(null);
    const [playbackDistance, setPlaybackDistance] = useState(null);
    // Map and profile each keep owning their own controls' state, but the
    // actual buttons render into this shared slot below the profile
    // (via portals) instead of their original positions between map and
    // profile — the ref-callback + state dance is just to trigger a
    // re-render once the slot DOM node actually exists, since a plain ref
    // is still null on the very first render.
    const [controlsSlotEl, setControlsSlotEl] = useState(null);
    const controlsSlotRef = useCallback(node => { if (node) setControlsSlotEl(node); }, []);
    const [isPlaybackActive, setIsPlaybackActive] = useState(false);
    const [playbackPhase, setPlaybackPhase] = useState("flight");
    // Hier statt in FlightMap gehalten, weil FlightProfile denselben Modus
    // für die lokale Höhen-/Steigrate-Anzeige an der Y-Achse braucht.
    const [gpsvColorBy, setGpsvColorBy] = useState("altitude"); // "altitude" | "climb"
    const [tileConfig, setTileConfig] = useState(DEFAULT_TILE_KEYS);
    const [tilePickerIdx, setTilePickerIdx] = useState(null);
    useEffect(() => {
      (async () => {
        try {
          const r = await window.storage.get("settings:tileConfig");
          if (r) {
            const arr = JSON.parse(r.value);
            if (Array.isArray(arr) && arr.length === 9) setTileConfig(arr);
          }
        } catch {}
      })();
    }, []);
    const saveTileConfig = async (next) => {
      setTileConfig(next);
      try { await window.storage.set("settings:tileConfig", JSON.stringify(next)); } catch {}
    };
    const [notesVal, setNotesVal] = useState(fl.notes||"");
    const commitNotes = () => {
      setNotesEditing(false);
      if (notesVal !== (fl.notes||"")) saveField({notes: notesVal});
    };
    // Editing the date can move this flight to a different point in the
    // overall chronological order, so — unlike the other inline fields —
    // this doesn't just save the one flight: it re-sorts ALL flights by
    // date/time and reassigns gapless sequential numbers to every one of
    // them (keeping each flight's own name style, just swapping the
    // number), then persists only the flights whose number actually
    // changed as a result.
    const saveDateField = async (newDateStr) => {
      const { year, month } = yearMonthFromDateStr(newDateStr);
      const withUpdated = flights.map(f => f.id===fl.id ? { ...f, date: newDateStr, year, month } : f);
      const renumbered = renumberAllFlights(withUpdated);
      await Promise.all(renumbered.map((f, i) => {
        if (f.name !== withUpdated[i].name || f.id === fl.id) {
          return saveFlight(f).catch(()=>{});
        }
        return null;
      }));
      setFlights(renumbered);
      const newSelected = renumbered.find(f => f.id === fl.id);
      if (newSelected) setSelected(newSelected);
    };
    // Both Datum (indirectly, via renumberAllFlights above) and der
    // Flugname/-nummer selbst (EditableTitle) ändern die Nummerierung —
    // genau das, was die letzte Nummerierungs-Verschiebung im Backup
    // verursacht hat. Beide laufen deshalb über eine explizite
    // Bestätigung, statt sofort beim Verlassen des Feldes zu speichern.
    const [confirmDateChange, setConfirmDateChange] = useState(null); // newDateStr | null
    const [confirmNameChange, setConfirmNameChange] = useState(null); // newName | null
    // Consolidated delete: one 🗑 tile opens a small menu choosing what to
    // remove (IGC track / Hike-GPX / whole flight) instead of separate
    // buttons for each.
    const [showDeleteMenu, setShowDeleteMenu] = useState(false);
    const [confirmDeleteKind, setConfirmDeleteKind] = useState(null); // null | "igc" | "gpxhike" | "all"
    const deleteTrack = async () => {
      const upd = { ...fl, track: [] };
      await saveFlight(upd);
      setFlights(p=>p.map(f=>f.id===upd.id?upd:f));
      setSelected(upd);
      setConfirmDeleteKind(null);
    };
    const deleteHikeTrack = async () => {
      const upd = { ...fl, hikeTrack: [] };
      await saveFlight(upd);
      setFlights(p=>p.map(f=>f.id===upd.id?upd:f));
      setSelected(upd);
      setConfirmDeleteKind(null);
    };

    return (
      <div onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}
        style={{maxWidth:isWide?1100:480,margin:"0 auto",padding:"0 0 32px",background:"#040e20",minHeight:"100vh",color:"#e8f4fd",fontFamily:"-apple-system,BlinkMacSystemFont,sans-serif"}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"calc(16px + env(safe-area-inset-top, 0px)) 16px 10px"}}>
          {!hideBackButton && <button onClick={()=>{ if (returnTo) { window.location.href = returnTo; } else { setView(detailReturnView||"list"); } }} style={{background:"none",border:"none",color:"#7dd3fc",fontSize:22,cursor:"pointer"}}>←</button>}
          {hideBackButton && <button onClick={()=>{ if (returnTo) { window.location.href = returnTo; } else { setView(detailReturnView||"list"); } }} style={{background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:20,padding:"6px 14px",color:"rgba(232,244,253,0.6)",fontSize:13,cursor:"pointer"}}>✕ Liste</button>}
          <div style={{display:"flex",gap:5,flexWrap:"wrap",justifyContent:"flex-end",alignItems:"flex-start"}}>
            {fl.track?.length > 1 && (
              <button onClick={()=>{
                const t = fl.track;
                const d = fl.rawDate||fl.date||"";
                const parts = d.split(".");
                const dateStr = parts.length===3 ? parts[0].padStart(2,"0")+parts[1].padStart(2,"0")+parts[2].slice(-2) : "010101";
                const fmtTime = s => { const h=Math.floor(s/3600),m=Math.floor((s%3600)/60),sec=s%60; return String(h).padStart(2,"0")+String(m).padStart(2,"0")+String(sec).padStart(2,"0"); };
                const fmtLat = lat => { const a=Math.abs(lat),d=Math.floor(a),m=(a-d)*60000; return String(d).padStart(2,"0")+String(Math.round(m)).padStart(5,"0")+(lat>=0?"N":"S"); };
                const fmtLon = lon => { const a=Math.abs(lon),d=Math.floor(a),m=(a-d)*60000; return String(d).padStart(3,"0")+String(Math.round(m)).padStart(5,"0")+(lon>=0?"E":"W"); };
                const NL = "\r\n";
                let igc = "AXXX"+NL+"HFDTE"+dateStr+NL;
                igc += "HFPLTPILOTINCHARGE:"+(fl.pilot||"")+NL;
                igc += "HFGTYGLIDERTYPE:"+(fl.glider||"")+NL;
                igc += "HFGIDGLIDERID:"+NL;
                for (const p of t) {
                  const ts = fmtTime(p.timeSec||0);
                  const alt = Math.round(p.gpsAlt||0);
                  igc += "B"+ts+fmtLat(p.lat)+fmtLon(p.lon)+"A"+String(alt).padStart(5,"0")+String(alt).padStart(5,"0")+NL;
                }
                const blob = new Blob([igc], { type: "text/plain" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url; a.download=(fl.name||"flug")+".igc";
                document.body.appendChild(a); a.click(); document.body.removeChild(a);
                setTimeout(() => URL.revokeObjectURL(url), 1000);
              }}
              style={{background:"rgba(232,244,253,0.1)",border:"1px solid rgba(232,244,253,0.25)",borderRadius:16,padding:"4px 8px",color:"rgba(232,244,253,0.75)",fontSize:11,cursor:"pointer",whiteSpace:"nowrap"}}>⬇ IGC</button>
            )}
            {fl.track?.length>1 && (
              <div style={{display:"flex",flexDirection:"column",alignItems:"center",gap:1}}>
                <button onClick={()=>{
                    const gpx = buildGpxFromFlight(fl);
                    if (gpx) {
                      const blob = new Blob([gpx], { type: "application/gpx+xml" });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = `${fl?.name || "flug"}.gpx`;
                      document.body.appendChild(a);
                      a.click();
                      document.body.removeChild(a);
                      setTimeout(() => URL.revokeObjectURL(url), 1000);
                    }
                  }}
                  style={{background:"rgba(232,244,253,0.1)",border:"1px solid rgba(232,244,253,0.25)",borderRadius:16,padding:"4px 8px",color:"rgba(232,244,253,0.75)",fontSize:11,cursor:"pointer",whiteSpace:"nowrap"}}>⬇ GPX</button>
                <span style={{fontSize:9,color:"rgba(232,244,253,0.4)"}}>Flug</span>
              </div>
            )}
            {fl.hikeTrack?.length>1 && (
              <div style={{display:"flex",flexDirection:"column",alignItems:"center",gap:1}}>
                <button onClick={()=>{
                    const gpx = buildHikeGpxFromFlight(fl);
                    if (gpx) {
                      const blob = new Blob([gpx], { type: "application/gpx+xml" });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = `${fl?.name || "flug"}_hike.gpx`;
                      document.body.appendChild(a);
                      a.click();
                      document.body.removeChild(a);
                      setTimeout(() => URL.revokeObjectURL(url), 1000);
                    }
                  }}
                  style={{background:"rgba(34,197,94,0.15)",border:"1px solid rgba(34,197,94,0.3)",borderRadius:16,padding:"4px 8px",color:"#4ade80",fontSize:11,cursor:"pointer",whiteSpace:"nowrap"}}>⬇ GPX</button>
                <span style={{fontSize:9,color:"#4ade80"}}>Hike</span>
              </div>
            )}
            <div style={{position:"relative"}}>
              <button onClick={()=>setShowDeleteMenu(s=>!s)}
                style={{background:"rgba(239,68,68,0.12)",border:"1px solid rgba(239,68,68,0.25)",borderRadius:16,padding:"4px 8px",color:"#f87171",fontSize:11,cursor:"pointer",whiteSpace:"nowrap"}}>🗑 ▾</button>
              {showDeleteMenu && (
                <>
                  <div onClick={()=>setShowDeleteMenu(false)} style={{position:"fixed",inset:0,zIndex:99}} />
                  <div onClick={e=>e.stopPropagation()}
                    style={{position:"absolute",top:"calc(100% + 4px)",right:0,background:"#14253a",border:"1px solid rgba(255,255,255,0.15)",borderRadius:10,padding:4,boxShadow:"0 8px 24px rgba(0,0,0,0.5)",display:"flex",flexDirection:"column",gap:2,minWidth:150,zIndex:100}}>
                    {fl.track?.length>1 && (
                      <button onClick={()=>{setShowDeleteMenu(false);setConfirmDeleteKind("igc");}}
                        style={{background:"transparent",border:"none",borderRadius:6,padding:"8px 10px",color:"#e8f4fd",fontSize:13,cursor:"pointer",textAlign:"left"}}>
                        IGC-Track
                      </button>
                    )}
                    {fl.hikeTrack?.length>1 && (
                      <button onClick={()=>{setShowDeleteMenu(false);setConfirmDeleteKind("gpxhike");}}
                        style={{background:"transparent",border:"none",borderRadius:6,padding:"8px 10px",color:"#e8f4fd",fontSize:13,cursor:"pointer",textAlign:"left"}}>
                        GPX Hike
                      </button>
                    )}
                    <button onClick={()=>{setShowDeleteMenu(false);setConfirmDelete(fl.id);}}
                      style={{background:"transparent",border:"none",borderRadius:6,padding:"8px 10px",color:"#f87171",fontSize:13,fontWeight:700,cursor:"pointer",textAlign:"left"}}>
                      Alles (ganzer Flug)
                    </button>
                  </div>
                </>
              )}
            </div>
            <button onClick={()=>window.location.href="hilfe.html"} title="Hilfe"
              style={{width:28,height:28,borderRadius:"50%",background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",color:"#ef4444",fontSize:13,fontWeight:900,display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",flexShrink:0}}>
              ?
            </button>
          </div>
        </div>

        <div style={{padding:"0 16px"}}>
          {/* Title row */}
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:2}}>
            <span style={{fontSize:11,color:"#7dd3fc"}}>{fl.date}</span>
            <div style={{display:"flex",gap:4}}>
              {fl.pdfOnly&&<span style={{background:"rgba(139,92,246,0.2)",color:"#c4b5fd",borderRadius:20,padding:"2px 10px",fontSize:10,fontWeight:700}}>CSV</span>}
            </div>
          </div>
          <EditableTitle value={fl.name} onSave={v=>setConfirmNameChange(v)} />
          <div style={{fontSize:13,color:"rgba(232,244,253,0.5)",marginBottom:12}}>{fl.startTime}{fl.endTime?" – "+fl.endTime:""}</div>

          {/* Rating inline */}
          <div style={{display:"flex",gap:6,marginBottom:14,alignItems:"center",flexWrap:"wrap"}}>
            <div style={{display:"flex",gap:6,marginRight:4}}>
              {[1,2,3,4,5].map(s=>(
                <span key={s} onClick={()=>saveField({rating: (fl.rating||0)===s ? 0 : s})}
                  style={{fontSize:24,cursor:"pointer",color:s<=(fl.rating||0)?"#f59e0b":"rgba(232,244,253,0.2)"}}>★</span>
              ))}
            </div>
            <div style={{display:"flex",gap:6,alignItems:"center",flexWrap:"wrap",marginLeft:"auto",justifyContent:"flex-end"}}>
              {fl.track?.length>1&&<span style={{background:"rgba(232,244,253,0.18)",color:"rgba(232,244,253,0.75)",borderRadius:20,padding:"2px 10px",fontSize:10,fontWeight:700,flexShrink:0}}>IGC</span>}
              {fl.hikeTrack?.length>1&&<span style={{background:"rgba(22,163,74,0.22)",color:"#4ade80",borderRadius:20,padding:"2px 10px",fontSize:10,fontWeight:700,flexShrink:0}}>GPX</span>}
              <button onClick={()=>{ window.location.href = buildXContestLink(fl).replace(/^https:\/\//,"x-safari-https://"); }}
                title="XContest — dieser Flug"
                style={{background:"rgba(245,158,11,0.18)",border:"1px solid rgba(245,158,11,0.4)",color:"#fcd34d",borderRadius:20,padding:"2px 10px",fontSize:10,fontWeight:700,flexShrink:0,cursor:"pointer",textDecoration:"none",display:"inline-block"}}>
                XContest
              </button>
            </div>
          </div>

          {/* Notizen — kein Feld-Label mehr, Text über die volle Breite und linksbündig (statt des generischen label:value-Rechts-Layouts von InlineField). */}
          <div style={{background:"rgba(255,255,255,0.04)",borderRadius:14,padding:"13px 15px",marginBottom:14,border:"1px solid rgba(255,255,255,0.06)"}}>
            <div style={{fontSize:10,fontWeight:700,color:"rgba(232,244,253,0.4)",letterSpacing:1.5,textTransform:"uppercase",marginBottom:9}}>Notizen</div>
            {notesEditing ? (
              <textarea value={notesVal} onChange={e=>setNotesVal(e.target.value)} onBlur={commitNotes} autoFocus
                style={{width:"100%",background:"rgba(255,255,255,0.08)",border:"1px solid rgba(125,211,252,0.4)",borderRadius:8,padding:"8px 10px",color:"#e8f4fd",fontSize:13,resize:"vertical",minHeight:60,textAlign:"left",boxSizing:"border-box"}} />
            ) : (
              <div onClick={()=>{setNotesVal(fl.notes||"");setNotesEditing(true);}}
                style={{width:"100%",fontSize:13,fontWeight:500,color:fl.notes?"#e8f4fd":"rgba(232,244,253,0.25)",cursor:"pointer",textAlign:"left",whiteSpace:"pre-wrap",minHeight:20,lineHeight:1.5}}>
                {fl.notes || "Notiz hinzufügen…"}
              </div>
            )}
          </div>

          {/* Swipe hint (replaces the old prev/next arrow buttons — navigation is now via touch swipe on this view) */}
          <div style={{textAlign:"center",fontSize:11,color:"rgba(232,244,253,0.3)",marginBottom:10}}>
            ‹ wischen ›
          </div>

          {/* Map */}
          <div data-no-swipe="true">
            <div style={{borderRadius:14,marginBottom:14,border:"1px solid rgba(100,180,255,0.12)"}}><FlightMap flight={fl} highlightRange={profileRange} onPlaybackPositionChange={setPlaybackDistance} onPlaybackActiveChange={setIsPlaybackActive} onPlaybackPhaseChange={setPlaybackPhase} controlsSlot={controlsSlotEl} isWide={isWide} gpsvColorBy={gpsvColorBy} onGpsvColorByChange={setGpsvColorBy}
              onRoutePointChange={(idx, newPt) => {
                const pts = [...(flRef.current.routePts||[])];
                pts[idx] = newPt;
                recomputeRoutePts(pts);
              }}
              onRoutePointAdd={(newPt) => {
                const pts = [...(flRef.current.routePts||[]), newPt];
                recomputeRoutePts(pts);
              }}
              onRoutePointDelete={(idx) => {
                const pts = (flRef.current.routePts||[]).filter((_,i)=>i!==idx);
                if (pts.length < 2) return; // never delete down to a single, meaningless point
                recomputeRoutePts(pts);
              }} /></div>
            <FlightProfile flight={fl} onPositionChange={setProfileRange} playbackDistanceKm={playbackDistance} isPlaybackActive={isPlaybackActive} playbackPhase={playbackPhase} controlsSlot={controlsSlotEl} isWide={isWide} gpsvColorBy={gpsvColorBy} />
          </div>
          {/* Shared row: every control from both the map (play/speed/reset/
              GPS Visualizer/Höhe·Steigen-Sinken) and the profile (Zoom/Zoom
              zurücksetzen) portals in here, compact enough for one line. */}
          <div ref={controlsSlotRef} style={{display:"flex",gap:5,margin:"10px 0 14px"}} />

          {/* Stats grid — each of the 9 tiles shows a user-chosen field
              (persisted globally, not per-flight). Tapping a tile opens a
              picker to reassign that slot to any Flugdaten field. */}
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:8,marginBottom:14}}>
            {tileConfig.map((key, i) => {
              const opt = TILE_FIELD_OPTIONS.find(o=>o.key===key) || TILE_FIELD_OPTIONS[0];
              return (
                <div key={i} onClick={()=>setTilePickerIdx(i)}
                  style={{background:"rgba(255,255,255,0.05)",borderRadius:10,padding:"7px 6px",textAlign:"center",border:"1px solid rgba(255,255,255,0.06)",cursor:"pointer"}}>
                  <div style={{fontSize:12,marginBottom:1}}>{opt.icon}</div>
                  <div style={{fontSize:14,fontWeight:800,color:"#7dd3fc"}}>{opt.get(fl)}</div>
                  <div style={{fontSize:8,color:"rgba(232,244,253,0.4)",marginTop:1,textTransform:"uppercase",letterSpacing:0.4}}>{opt.label}</div>
                </div>
              );
            })}
          </div>

          {tilePickerIdx !== null && (
            <div onClick={()=>setTilePickerIdx(null)}
              style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",zIndex:250,display:"flex",alignItems:"flex-end",justifyContent:"center"}}>
              <div onClick={e=>e.stopPropagation()}
                style={{background:"#14253a",borderTopLeftRadius:18,borderTopRightRadius:18,padding:"16px 18px calc(20px + env(safe-area-inset-bottom, 0px))",maxWidth:480,width:"100%",maxHeight:"75vh",overflowY:"auto",border:"1px solid rgba(255,255,255,0.1)"}}>
                <div style={{fontSize:14,fontWeight:700,marginBottom:10}}>Kachel {tilePickerIdx+1}: Feld wählen</div>
                <div style={{display:"flex",flexDirection:"column",gap:4}}>
                  {TILE_FIELD_OPTIONS.filter(opt => !opt.hikeOnly || fl.hikeTrack?.length>1).map(opt => (
                    <button key={opt.key}
                      onClick={()=>{
                        const next = [...tileConfig]; next[tilePickerIdx] = opt.key;
                        saveTileConfig(next); setTilePickerIdx(null);
                      }}
                      style={{display:"flex",alignItems:"center",gap:10,textAlign:"left",background:tileConfig[tilePickerIdx]===opt.key?"rgba(125,211,252,0.15)":"transparent",border:"1px solid "+(tileConfig[tilePickerIdx]===opt.key?"rgba(125,211,252,0.35)":"rgba(255,255,255,0.06)"),borderRadius:10,padding:"9px 12px",color:"#e8f4fd",fontSize:13,cursor:"pointer"}}>
                      <span style={{fontSize:15}}>{opt.icon}</span>
                      <span style={{flex:1}}>{opt.label}</span>
                      <span style={{color:"rgba(232,244,253,0.4)",fontSize:12}}>{opt.get(fl)}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Koordinaten-Badges */}
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginBottom:14}}>
            <div style={{background:"rgba(34,197,94,0.07)",borderRadius:12,padding:"10px",border:"1px solid rgba(34,197,94,0.18)"}}>
              <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:5}}>
                <div style={{fontSize:9,fontWeight:700,color:"#4ade80",letterSpacing:1.2,textTransform:"uppercase"}}>📍 Start</div>
                <CopyCoordButton lat={fl.startPt?.lat} lon={fl.startPt?.lon} color="#4ade80" />
              </div>
              <CoordEdit
                lat={fl.startPt?.lat} lon={fl.startPt?.lon} alt={fl.startAlt}
                color="#4ade80"
                onSave={(lat,lon,alt)=>{
                  // lat/lon coming back as null means the person explicitly
                  // cleared the field — that must actually remove the point,
                  // not silently fall back to the previous value.
                  const sp = (lat!=null && lon!=null) ? {lat,lon,gpsAlt:alt||0} : null;
                  saveComputedField(fl, {startPt:sp, startAlt:alt||0});
                }} />
            </div>
            <div style={{background:"rgba(239,68,68,0.07)",borderRadius:12,padding:"10px",border:"1px solid rgba(239,68,68,0.18)"}}>
              <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:5}}>
                <div style={{fontSize:9,fontWeight:700,color:"#f87171",letterSpacing:1.2,textTransform:"uppercase"}}>🏁 Landung</div>
                <CopyCoordButton lat={fl.endPt?.lat} lon={fl.endPt?.lon} color="#f87171" />
              </div>
              <CoordEdit
                lat={fl.endPt?.lat} lon={fl.endPt?.lon} alt={fl.endAlt}
                color="#f87171"
                onSave={(lat,lon,alt)=>{
                  const ep = (lat!=null && lon!=null) ? {lat,lon,gpsAlt:alt||0} : null;
                  saveComputedField(fl, {endPt:ep, endAlt:alt||0});
                }} />
            </div>
          </div>

          {/* Hike-Daten — nur wenn eine Hike-GPX-Route importiert wurde.
              Startpunkt akzeptiert auch "lat, lon"-Koordinaten, aus denen
              Starthöhe automatisch berechnet wird (siehe HikeStartFields).
              Höhenmeter ist ebenfalls kein eigenes gespeichertes Feld,
              sondern live berechnet (Startplatzhöhe des Flugs minus
              Starthöhe der Wanderung). */}
          {fl.hikeTrack?.length>1 && (
            <div style={{background:"rgba(22,163,74,0.06)",borderRadius:14,padding:"13px 15px",marginBottom:11,border:"1px solid rgba(22,163,74,0.15)"}}>
              <div style={{fontSize:10,fontWeight:700,color:"#4ade80",letterSpacing:1.5,textTransform:"uppercase",marginBottom:9}}>🥾 Hike-Daten</div>
              <HikeStartFields
                key={fl.id}
                startpunkt={fl.customFields?.hikeStartpunkt}
                starthoehe={fl.customFields?.hikeStarthoehe}
                ort={fl.customFields?.hikeOrt}
                hikeTrack={fl.hikeTrack}
                onSavePunkt={v=>saveField({customFields:{hikeStartpunkt:v}})}
                onSaveHoehe={v=>saveField({customFields:{hikeStarthoehe:v}})}
                onSaveOrt={v=>saveField({customFields:{hikeOrt:v}})} />
              <StaticField label="Höhenmeter" value={(() => {
                  const startAlt = fl.startAlt>0 ? fl.startAlt : parseFloat(fl.customFields?.msa);
                  const hikeStart = parseFloat(fl.customFields?.hikeStarthoehe);
                  return (Number.isFinite(startAlt) && Number.isFinite(hikeStart)) ? String(Math.round(startAlt-hikeStart)) : "";
                })()} unit="m" />
              <InlineField label="Dauer" value={fl.customFields?.hikeDauer} onSave={v=>saveField({customFields:{hikeDauer:v}})} />
              <StaticField label="Höhenmeter/Std." value={(() => {
                  const startAlt = fl.startAlt>0 ? fl.startAlt : parseFloat(fl.customFields?.msa);
                  const hikeStart = parseFloat(fl.customFields?.hikeStarthoehe);
                  const hoehenmeter = (Number.isFinite(startAlt) && Number.isFinite(hikeStart)) ? Math.round(startAlt-hikeStart) : null;
                  const hours = parseHikeDauerToHours(fl.customFields?.hikeDauer);
                  if (hoehenmeter == null || !hours || hours <= 0) return "";
                  return String(Math.round(hoehenmeter/hours));
                })()} unit="m/h" />
              <EditableLabelField label={fl.customFields?.hikeZusatzLabel||"Zusatz"}
                onLabelSave={v=>saveField({customFields:{hikeZusatzLabel:v}})}
                value={fl.customFields?.hikeZusatzValue}
                onSave={v=>saveField({customFields:{hikeZusatzValue:v}})} />
            </div>
          )}

          {/* Editierbare Felder */}
          <div id="flugdaten-section" style={{background:"rgba(255,255,255,0.04)",borderRadius:14,padding:"13px 15px",marginBottom:11,border:"1px solid rgba(255,255,255,0.06)"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:9}}>
              <div style={{fontSize:10,fontWeight:700,color:"#7dd3fc",letterSpacing:1.5,textTransform:"uppercase"}}>Flugdaten</div>
              <span onClick={()=>{ setFlugdatenEditMode(v=>!v); setDraggingFlugdatenId(null); }}
                title={flugdatenEditMode ? "Fertig" : "Reihenfolge der Flugdaten-Kacheln ändern"}
                style={{fontSize:11,fontWeight:700,color:flugdatenEditMode?"#78350f":"rgba(125,211,252,0.7)",background:flugdatenEditMode?"#facc15":"rgba(125,211,252,0.12)",borderRadius:12,padding:"3px 9px",cursor:"pointer",userSelect:"none",WebkitUserSelect:"none"}}>
                {flugdatenEditMode ? "✓ Fertig" : "☰"}
              </span>
            </div>
            {(() => {
              // Row renderers, keyed by the same ids as FLUGDATEN_DEFAULT_ORDER
              // — a plain object literal so every row's onSave/value logic
              // stays exactly as it was, just addressable by id for the
              // reorderable list below instead of being a fixed JSX sequence.
              const rows = {
                date: () => <InlineField label="Datum" value={fl.date} onSave={v=>setConfirmDateChange(v)} />,
                glider: () => <SchirmSelect value={fl.glider} flights={flights} onSave={v=>saveField({glider:v})}
                  extra={(!fl.customFields?.typ && !typRevealed) ? (
                    <span onClick={(e)=>{ e.stopPropagation(); setTypRevealed(true); }}
                      style={{fontSize:11,color:"rgba(232,244,253,0.25)",cursor:"pointer"}}>
                      + Typ
                    </span>
                  ) : null} />,
                typ: () => (fl.customFields?.typ || typRevealed) ? (
                  <div style={{display:"flex",alignItems:"center",gap:6}}>
                    <div style={{flex:1,minWidth:0}}>
                      <InlineField label="Typ" value={fl.customFields?.typ||""} onSave={v=>saveField({customFields:{typ:v, typAuto:false}})} />
                    </div>
                    {!fl.customFields?.typ && (
                      <span onClick={()=>setTypRevealed(false)}
                        style={{fontSize:13,color:"rgba(232,244,253,0.25)",cursor:"pointer",padding:"0 2px"}}>
                        ✕
                      </span>
                    )}
                  </div>
                ) : null,
                // Grün/Rot wie die Start-/Landung-Koordinaten-Kacheln weiter
                // oben (#4ade80 / #f87171) — zur besseren Übersicht auf
                // Anhieb erkennbar, welche Werte zu Start bzw. Landung gehören.
                startTime: () => <InlineField label="Startzeit"   value={fl.startTime}                   onSave={v=>saveComputedField(fl,{startTime:v})} valueColor="#4ade80" />,
                endTime: () => <InlineField label="Landezeit"   value={fl.endTime}                     onSave={v=>saveComputedField(fl,{endTime:v})} valueColor="#f87171" />,
                site: () => <PlaceInlineField label="Startplatz" value={fl.site} flights={flights} kind="start"
                  onSave={(v,extras)=>saveField({
                    site:v,
                    ...(extras ? { startPt: extras.pt, startAlt: extras.alt } : {}),
                  })}
                  suggestions={[...new Set(flights.map(f=>f.site).filter(Boolean))]} valueColor="#4ade80" />,
                landung: () => <PlaceInlineField label="Landeplatz" value={fl.customFields?.landung} flights={flights} kind="end"
                  onSave={(v,extras)=>saveField({
                    customFields:{landung:v},
                    ...(extras ? { endPt: extras.pt, endAlt: extras.alt } : {}),
                  })}
                  suggestions={[...new Set(flights.map(f=>f.customFields?.landung).filter(Boolean))]} valueColor="#f87171" />,
                passagier: () => <InlineField label="Passagier"   value={fl.customFields?.passagier}     onSave={v=>saveField({customFields:{passagier:v}})} />,
                reise: () => <ReiseSelect value={fl.customFields?.reise} onSave={v=>saveField({customFields:{reise:v}})} />,
                startAlt: () => <InlineField label="Start müM"   value={fl.startAlt>0?String(fl.startAlt):(fl.customFields?.msa||"")}  onSave={v=>saveComputedField(fl,{startAlt:+v,customFields:{msa:v}})} unit="m" valueColor="#4ade80" />,
                endAlt: () => <InlineField label="Landung müM" value={fl.endAlt>0?String(fl.endAlt):(fl.customFields?.ml||"")}       onSave={v=>saveComputedField(fl,{endAlt:+v,customFields:{ml:v}})} unit="m" valueColor="#f87171" />,
                maxAlt: () => <InlineField label="Max. Höhe"   value={fl.maxAlt?String(fl.maxAlt):""}                                onSave={v=>saveField({maxAlt:+v,customFields:{hm:v}})} unit="m" />,
                distanz: () => <InlineField label="Distanz"     value={getDisplayDistance(fl)} onSave={v=>saveComputedField(fl,{totalDist:parseFloat(v)||0,customFields:{distKm:v}})} unit="km" valueColor="#709dcc" />,
                maxFreieStrecke: () => <StaticField label="Max. Freie Strecke" value={freeDistEstimate?.length>0 ? `${freeDistEstimate.length.toFixed(2)} km (${freeDistEstimate.length.toFixed(1)} Pkt.)` : ""} valueColor="#709dcc" />,
                maxFlachesDreieck: () => <StaticField label="Max. Flaches Dreieck" value={triangleEstimate?.flach ? `${triangleEstimate.flach.length.toFixed(2)} km (${triangleEstimate.flach.points.toFixed(1)} Pkt.)` : ""} valueColor="#709dcc" />,
                maxFaiDreieck: () => <StaticField label="Max. FAI-Dreieck" value={triangleEstimate?.fai ? `${triangleEstimate.fai.length.toFixed(2)} km (${triangleEstimate.fai.points.toFixed(1)} Pkt.)` : ""} valueColor="#709dcc" />,
                routenTyp: () => <InlineField label="Routenart"   value={fl.customFields?.routenTyp}
                  onSave={v=>{
                    // Bei einer der drei automatisch berechenbaren Kategorien
                    // gleich auch Distanz UND die auf der Karte gezeichnete
                    // Route (routePts) auf die dazu passende, live berechnete
                    // Strecke setzen — genau wie beim IGC-Import bzw. der
                    // Nachkorrektur-Migration. Distanz bleibt danach ganz
                    // normal frei überschreibbar, exakt wie eine manuelle
                    // Eingabe; die Route folgt jeder erneuten Routenart-
                    // Änderung ebenso mit.
                    const typ = (v||"").trim();
                    const matched = typ==="Freie Strecke" ? freeDistEstimate
                      : typ==="Flaches Dreieck" ? triangleEstimate?.flach
                      : typ==="FAI-Dreieck" ? triangleEstimate?.fai
                      : null;
                    if (matched?.length > 0) {
                      saveField({totalDist: matched.length, routePts: matched.path, customFields:{routenTyp:v, distKm:String(matched.length)}});
                    } else {
                      saveField({customFields:{routenTyp:v}});
                    }
                  }}
                  placeholder={routenTypSuggestion} valueColor="#709dcc" />,
                dauer: () => <StaticField label="Dauer"       value={fl.durationStr} />,
                hDiff: () => <StaticField label="H.Diff."     value={fl.customFields?.hDiff} unit="m" />,
                speed: () => <InlineField label="Ø Speed"     value={fl.customFields?.kmh}           onSave={v=>saveField({customFields:{kmh:v}})} unit="km/h" />,
                maxSteigen: () => <InlineField label="Max.Steigen" value={fl.customFields?.maxSteigen}    onSave={v=>saveField({customFields:{maxSteigen:v}})} unit="m/s" />,
                maxSinken: () => <InlineField label="Max.Sinken"  value={fl.customFields?.maxSinken}     onSave={v=>saveField({customFields:{maxSinken:v}})} unit="m/s" />,
                hGew: () => <InlineField label="H.Gew."      value={fl.customFields?.hGew}          onSave={v=>saveField({customFields:{hGew:v}})} unit="m" />,
                entfernungSL: () => <StaticField label="Entf. S-L"   value={fl.entfernungSL!=null?String(fl.entfernungSL):""} unit="km" />,
                rangDauer: () => <StaticField label="Rang Dauer"  value={fl.rangDauer!=null?`${fl.rangDauer} / ${flights.length}`:""} />,
                pctDauer: () => <StaticField label="% Dauer"     value={fl.pctDauer!=null?String(fl.pctDauer):""} unit="%" />,
                rangStrecke: () => <StaticField label="Rang Strecke" value={fl.rangStrecke!=null?`${fl.rangStrecke} / ${flights.length}`:""} />,
                pctStrecke: () => <StaticField label="% Strecke"   value={fl.pctStrecke!=null?String(fl.pctStrecke):""} unit="%" />,
              };
              return flugdatenOrder.map(id => {
                const content = rows[id]?.();
                if (!content) return null;
                if (!flugdatenEditMode) return <div key={id}>{content}</div>;
                const isDragging = draggingFlugdatenId === id;
                return (
                  <div key={id} ref={el => { flugdatenRowElsRef.current[id] = el; }}
                    style={{display:"flex",alignItems:"center",gap:2,background:isDragging?"rgba(125,211,252,0.08)":"transparent",opacity:isDragging?0.6:1,userSelect:"none",WebkitUserSelect:"none"}}>
                    <span
                      onPointerDown={e=>{ e.currentTarget.setPointerCapture(e.pointerId); handleFlugdatenDragStart(id, e.clientY); setDraggingFlugdatenId(id); }}
                      onPointerMove={e=>{ if (draggingFlugdatenId===id) handleFlugdatenDragMove(id, e.clientY); }}
                      onPointerUp={()=>setDraggingFlugdatenId(null)}
                      onPointerCancel={()=>setDraggingFlugdatenId(null)}
                      style={{cursor:"grab",touchAction:"none",padding:"6px 6px 6px 0",color:"rgba(232,244,253,0.3)",fontSize:15,flexShrink:0,userSelect:"none",WebkitUserSelect:"none",lineHeight:1}}>
                      ☰
                    </span>
                    <div style={{flex:1,minWidth:0,pointerEvents:"none"}}>{content}</div>
                  </div>
                );
              });
            })()}
          </div>

          {/* Auto fields */}
          {autoFields.length>0&&(
            <div style={{background:"rgba(255,255,255,0.04)",borderRadius:14,padding:"13px 15px",marginBottom:11,border:"1px solid rgba(255,255,255,0.06)"}}>
              <div style={{fontSize:10,fontWeight:700,color:"#f59e0b",letterSpacing:1.5,textTransform:"uppercase",marginBottom:9}}>⚡ Auto-Felder</div>
              {autoFields.map(f=>(
                <div key={f.id} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"5px 0",borderBottom:"1px solid rgba(255,255,255,0.04)"}}>
                  <span style={{fontSize:13,color:"rgba(232,244,253,0.45)"}}>{f.icon} {f.name}</span>
                  <span style={{fontSize:13,fontWeight:600,color:"#fcd34d"}}>{f.value}</span>
                </div>
              ))}
            </div>
          )}

          {/* Manual custom fields */}
          {manualFields.filter(f=>!["passagier","landung","distKm","kmh","hDiff","msa","ml","hm","hGew","maxSinken","maxSteigen","routenTyp"].includes(f.id)).length>0&&(
            <div style={{background:"rgba(255,255,255,0.04)",borderRadius:14,padding:"13px 15px",marginBottom:11,border:"1px solid rgba(255,255,255,0.06)"}}>
              <div style={{fontSize:10,fontWeight:700,color:"rgba(232,244,253,0.4)",letterSpacing:1.5,textTransform:"uppercase",marginBottom:9}}>Eigene Felder</div>
              {manualFields.filter(f=>!["passagier","landung","distKm","kmh","hDiff","msa","ml","hm","hGew","maxSinken","maxSteigen","routenTyp"].includes(f.id)).map(f=>(
                <InlineField key={f.id} label={f.name} value={fl.customFields?.[f.id]||""} onSave={v=>saveField({customFields:{[f.id]:v}})} />
              ))}
            </div>
          )}

        </div>
        {showFieldEditor&&<FieldEditor customFieldDefs={customFieldDefs} onSave={handleSaveFields} onClose={()=>setShowFieldEditor(false)} />}
        {confirmDelete===fl.id && (
          <div onClick={()=>setConfirmDelete(null)}
            style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:100,padding:24}}>
            <div onClick={e=>e.stopPropagation()}
              style={{background:"#14253a",borderRadius:16,padding:"20px 22px",maxWidth:320,width:"100%",border:"1px solid rgba(255,255,255,0.1)"}}>
              <div style={{fontSize:16,fontWeight:700,marginBottom:6}}>Flug löschen?</div>
              <div style={{fontSize:13,color:"rgba(232,244,253,0.6)",marginBottom:18}}>{fl.name} wird endgültig entfernt.</div>
              <div style={{display:"flex",gap:10}}>
                <button onClick={()=>setConfirmDelete(null)}
                  style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px",color:"#e8f4fd",fontSize:14,cursor:"pointer"}}>Abbrechen</button>
                <button onClick={async()=>{
                    try{await window.storage.delete(`flight:${fl.id}`);}catch{}
                    setFlights(prev=>prev.filter(f=>f.id!==fl.id));
                    setSelected(null);
                    setConfirmDelete(null);
                    setView("list");
                  }}
                  style={{flex:1,background:"rgba(239,68,68,0.2)",border:"1px solid rgba(239,68,68,0.4)",borderRadius:10,padding:"10px",color:"#f87171",fontSize:14,fontWeight:700,cursor:"pointer"}}>Löschen</button>
              </div>
            </div>
          </div>
        )}

        {confirmDeleteKind && (
          <div onClick={()=>setConfirmDeleteKind(null)}
            style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:100,padding:24}}>
            <div onClick={e=>e.stopPropagation()}
              style={{background:"#14253a",borderRadius:16,padding:"20px 22px",maxWidth:320,width:"100%",border:"1px solid rgba(255,255,255,0.1)"}}>
              <div style={{fontSize:16,fontWeight:700,marginBottom:6}}>{confirmDeleteKind==="igc" ? "IGC-Track löschen?" : "GPX Hike löschen?"}</div>
              <div style={{fontSize:13,color:"rgba(232,244,253,0.6)",marginBottom:18}}>
                {confirmDeleteKind==="igc"
                  ? `Der GPS-Track von ${fl.name} wird entfernt. Start- und Landepunkt bleiben erhalten. Diese Aktion kann nicht rückgängig gemacht werden.`
                  : `Die Hike-Route von ${fl.name} wird entfernt. Diese Aktion kann nicht rückgängig gemacht werden.`}
              </div>
              <div style={{display:"flex",gap:10}}>
                <button onClick={()=>setConfirmDeleteKind(null)}
                  style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px",color:"#e8f4fd",fontSize:14,cursor:"pointer"}}>Abbrechen</button>
                <button onClick={confirmDeleteKind==="igc" ? deleteTrack : deleteHikeTrack}
                  style={{flex:1,background:"rgba(239,68,68,0.2)",border:"1px solid rgba(239,68,68,0.4)",borderRadius:10,padding:"10px",color:"#f87171",fontSize:14,fontWeight:700,cursor:"pointer"}}>Löschen</button>
              </div>
            </div>
          </div>
        )}

        {confirmNameChange !== null && (
          <div onClick={()=>setConfirmNameChange(null)}
            style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:100,padding:24}}>
            <div onClick={e=>e.stopPropagation()}
              style={{background:"#14253a",borderRadius:16,padding:"20px 22px",maxWidth:320,width:"100%",border:"1px solid rgba(255,255,255,0.1)"}}>
              <div style={{fontSize:16,fontWeight:700,marginBottom:6}}>⚠️ Flugname/-nummer ändern?</div>
              <div style={{fontSize:13,color:"rgba(232,244,253,0.6)",marginBottom:18}}>
                „{fl.name}“ wird zu „{confirmNameChange}“. Die Nummer wird sonst nirgends automatisch angepasst — bei falscher Eingabe können Dopplungen oder Lücken in der Nummerierung entstehen.
              </div>
              <div style={{display:"flex",gap:10}}>
                <button onClick={()=>setConfirmNameChange(null)}
                  style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px",color:"#e8f4fd",fontSize:14,cursor:"pointer"}}>Abbrechen</button>
                <button onClick={()=>{ saveField({name:confirmNameChange}); setConfirmNameChange(null); }}
                  style={{flex:1,background:"rgba(245,158,11,0.2)",border:"1px solid rgba(245,158,11,0.4)",borderRadius:10,padding:"10px",color:"#fcd34d",fontSize:14,fontWeight:700,cursor:"pointer"}}>Ändern</button>
              </div>
            </div>
          </div>
        )}

        {confirmDateChange !== null && (
          <div onClick={()=>setConfirmDateChange(null)}
            style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:100,padding:24}}>
            <div onClick={e=>e.stopPropagation()}
              style={{background:"#14253a",borderRadius:16,padding:"20px 22px",maxWidth:320,width:"100%",border:"1px solid rgba(255,255,255,0.1)"}}>
              <div style={{fontSize:16,fontWeight:700,marginBottom:6}}>⚠️ Datum ändern?</div>
              <div style={{fontSize:13,color:"rgba(232,244,253,0.6)",marginBottom:18}}>
                Ein neues Datum verschiebt {fl.name} evtl. an eine andere Stelle in der Chronologie — dabei werden <b>alle</b> Flugnummern neu, lückenlos durchnummeriert. Fortfahren?
              </div>
              <div style={{display:"flex",gap:10}}>
                <button onClick={()=>setConfirmDateChange(null)}
                  style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px",color:"#e8f4fd",fontSize:14,cursor:"pointer"}}>Abbrechen</button>
                <button onClick={()=>{ const d=confirmDateChange; setConfirmDateChange(null); saveDateField(d); }}
                  style={{flex:1,background:"rgba(245,158,11,0.2)",border:"1px solid rgba(245,158,11,0.4)",borderRadius:10,padding:"10px",color:"#fcd34d",fontSize:14,fontWeight:700,cursor:"pointer"}}>Ändern</button>
              </div>
            </div>
          </div>
        )}

        {confirmTypAuto !== null && (
          <div onClick={()=>{ saveField({customFields:{typAuto:false}}); setConfirmTypAuto(null); }}
            style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:100,padding:24}}>
            <div onClick={e=>e.stopPropagation()}
              style={{background:"#14253a",borderRadius:16,padding:"20px 22px",maxWidth:320,width:"100%",border:"1px solid rgba(255,255,255,0.1)"}}>
              <div style={{fontSize:16,fontWeight:700,marginBottom:6}}>Typ automatisch führen?</div>
              <div style={{fontSize:13,color:"rgba(232,244,253,0.6)",marginBottom:18}}>
                Dieser importierte Flug hat bereits einen Typ: „{fl.customFields?.typ}". Automatisch aus Passagier/Hike-GPX abgeleitet wäre: „{confirmTypAuto}". Soll der Typ ab jetzt automatisch anhand Passagier/Hike-GPX mitgeführt werden (aktueller Wert wird dabei ersetzt)? Diese Wahl gilt nur für diesen Flug und wird gemerkt.
              </div>
              <div style={{display:"flex",gap:10}}>
                <button onClick={()=>{ saveField({customFields:{typAuto:false}}); setConfirmTypAuto(null); }}
                  style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px",color:"#e8f4fd",fontSize:14,cursor:"pointer"}}>Beibehalten</button>
                <button onClick={()=>{ const v=confirmTypAuto; setConfirmTypAuto(null); saveField({customFields:{typ:v, typAuto:true}}); }}
                  style={{flex:1,background:"rgba(245,158,11,0.2)",border:"1px solid rgba(245,158,11,0.4)",borderRadius:10,padding:"10px",color:"#fcd34d",fontSize:14,fontWeight:700,cursor:"pointer"}}>Automatisch</button>
              </div>
            </div>
          </div>
        )}
      </div>
    );

}

function SidebarList({ flights, selectedId, onSelect, longestId }) {
  const [filterText, setFilterText] = useState("");
  const [sortId, setSortId] = useState("number");
  const [sortDir, setSortDir] = useState("desc");
  const [showSortMenu, setShowSortMenu] = useState(false);
  const filtered = matchFlights(flights, filterText);
  const years = [...new Set(filtered.map(f=>f.year).filter(Boolean))].sort((a,b)=>b-a);
  // Keeps the left Flugliste (iPad/Mac split view) in sync with the right
  // Flugdetail: whenever the selected flight changes — including via the
  // detail view's own swipe/prev-next navigation, not just clicks on this
  // list — the matching row scrolls into view so the highlighted entry is
  // always visible without the person needing to manually scroll to find it.
  const rowRefs = useRef({});
  useEffect(() => {
    const el = rowRefs.current[selectedId];
    if (el) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selectedId]);
  return (
    <div style={{width:"clamp(340px, 22vw, 440px)",minWidth:340,height:"100vh",overflowY:"auto",borderRight:"1px solid rgba(255,255,255,0.08)",background:"#040e20",fontFamily:"-apple-system,BlinkMacSystemFont,sans-serif"}}>
      <div style={{padding:"calc(14px + env(safe-area-inset-top, 0px)) 14px 8px",position:"sticky",top:0,background:"#040e20",zIndex:5,borderBottom:"1px solid rgba(255,255,255,0.06)"}}>
        <div style={{marginBottom:6}}>
          <SearchBar filterText={filterText} setFilterText={setFilterText} knownGliders={[...new Set(flights.map(f=>f.glider).filter(Boolean))].sort()} />
        </div>
        <div style={{display:"flex",gap:6,position:"relative"}}>
          <button onClick={()=>setShowSortMenu(s=>!s)}
            style={{flex:1,display:"flex",justifyContent:"space-between",alignItems:"center",background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,padding:"6px 10px",color:"rgba(232,244,253,0.8)",fontSize:11,cursor:"pointer"}}>
            <span>⇅ {SORT_OPTIONS.find(o=>o.id===sortId)?.label||"—"}</span>
            <span>{showSortMenu?"▾":"▸"}</span>
          </button>
          <button onClick={()=>setSortDir(d=>d==="asc"?"desc":"asc")}
            style={{background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,padding:"6px 10px",color:"#7dd3fc",fontSize:12,cursor:"pointer"}}>
            {sortDir==="asc"?"↑":"↓"}
          </button>
          {showSortMenu && (
            <div style={{position:"absolute",top:"calc(100% + 4px)",left:0,right:0,background:"#14253a",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:5,maxHeight:240,overflowY:"auto",zIndex:10,boxShadow:"0 8px 24px rgba(0,0,0,0.4)"}}>
              {SORT_OPTIONS.map(o=>(
                <div key={o.id} onClick={()=>{setSortId(o.id);setShowSortMenu(false);}}
                  style={{padding:"7px 10px",borderRadius:6,fontSize:12,cursor:"pointer",color:o.id===sortId?"#7dd3fc":"rgba(232,244,253,0.75)",background:o.id===sortId?"rgba(14,165,233,0.15)":"transparent"}}>
                  {o.label}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      {sortId !== "date" ? (
        sortFlights(filtered, sortId, sortDir).map(f => (
          <SidebarFlightRow key={f.id} f={f} selectedId={selectedId} longestId={longestId} onSelect={onSelect}
            registerRef={el=>{ rowRefs.current[f.id]=el; }} />
        ))
      ) : years.map(yr => {
        const yFlights = sortFlights(filtered.filter(f=>f.year===yr), sortId, sortDir);
        return (
          <div key={yr}>
            <div style={{padding:"8px 14px",fontSize:12,fontWeight:700,color:"#7dd3fc",background:"rgba(255,255,255,0.02)"}}>{yr} · {yFlights.length}</div>
            {yFlights.map(f => (
              <SidebarFlightRow key={f.id} f={f} selectedId={selectedId} longestId={longestId} onSelect={onSelect}
                registerRef={el=>{ rowRefs.current[f.id]=el; }} />
            ))}
          </div>
        );
      })}
    </div>
  );
}

function SidebarFlightRow({ f, selectedId, longestId, onSelect, registerRef }) {
  return (
    <div ref={registerRef} onClick={()=>onSelect(f)}
      style={{padding:"10px 14px",cursor:"pointer",borderBottom:"1px solid rgba(255,255,255,0.04)",background:f.id===selectedId?"rgba(14,165,233,0.12)":"transparent",borderLeft:f.id===selectedId?"3px solid #7dd3fc":"3px solid transparent"}}>
      <div style={{display:"flex",alignItems:"center",gap:6}}>
        {f.id===longestId && <span style={{fontSize:11}}>🏆</span>}
        <span style={{fontWeight:700,fontSize:13,color:"#e8f4fd"}}>{f.name}</span>
        <span style={{fontSize:11,color:"rgba(232,244,253,0.4)"}}>{f.date}</span>
        {f.rating>0 && <span style={{fontSize:11}}><span style={{color:"#fde047",fontSize:10}}>{f.rating}</span><span style={{color:"#fde047",fontSize:"0.75em"}}>★</span></span>}
      </div>
      <div style={{fontSize:11,color:"rgba(232,244,253,0.5)",marginTop:2}}>{f.site}</div>
    </div>
  );
}

function useIsWide() {
  const [isWide, setIsWide] = useState(typeof window !== "undefined" ? window.innerWidth >= 768 : false);
  useEffect(() => {
    const onResize = () => setIsWide(window.innerWidth >= 768);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return isWide;
}

// Lets the person choose exactly which of the 25 possible columns get
// included when copying flights to the clipboard, and in what order —
// so the copied table's columns can be made to match whatever external
// spreadsheet template they're pasting into. Saved via window.storage
// (see FlugbuchApp), so it's picked up automatically by the app's generic
// backup export/import too, without needing any special-casing there.
// Generisches Auswahl-/Reihenfolge-Modal: Häkchen an-/abwählen, per ▲▼
// umsortieren. Ursprünglich nur für die CSV-"Kopieren"-Spalten, jetzt auch
// für die Statistik-Kennzahlen unter der Flug-Anzahl wiederverwendet —
// beide brauchen exakt dasselbe Verhalten (Auswahl + Reihenfolge, mit
// Zurücksetzen-Option), nur mit anderen Feldern/Texten.
function ColumnConfigModal({ title, hint, defs, columns, onSave, onClose }) {
  const [local, setLocal] = useState(columns);
  const toggle = (key) => setLocal(cols => cols.map(c => c.key===key ? {...c, enabled: !c.enabled} : c));
  const move = (idx, dir) => setLocal(cols => {
    const next = [...cols];
    const j = idx + dir;
    if (j < 0 || j >= next.length) return cols;
    [next[idx], next[j]] = [next[j], next[idx]];
    return next;
  });
  const labelFor = key => defs.find(c=>c.key===key)?.label || key;
  return (
    <div onClick={()=>{ onSave(local); onClose(); }} style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",zIndex:300,display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
      <div onClick={e=>e.stopPropagation()}
        style={{background:"#0a1628",borderRadius:16,padding:"18px 16px",maxWidth:400,width:"100%",border:"1px solid rgba(255,255,255,0.1)",maxHeight:"85vh",display:"flex",flexDirection:"column"}}>
        <div style={{fontSize:15,fontWeight:800,marginBottom:4}}>{title}</div>
        <div style={{fontSize:12,color:"rgba(232,244,253,0.5)",marginBottom:14}}>{hint}</div>
        <div style={{overflowY:"auto",display:"flex",flexDirection:"column",gap:4}}>
          {local.map((c, idx) => (
            <div key={c.key} style={{display:"flex",alignItems:"center",gap:8,padding:"7px 8px",borderRadius:8,background:c.enabled?"rgba(34,197,94,0.08)":"rgba(255,255,255,0.03)"}}>
              <div onClick={()=>toggle(c.key)}
                style={{width:20,height:20,borderRadius:6,border:`2px solid ${c.enabled?"#4ade80":"rgba(232,244,253,0.3)"}`,background:c.enabled?"#4ade80":"transparent",display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",flexShrink:0}}>
                {c.enabled && <span style={{color:"#0a1628",fontSize:13,fontWeight:900}}>✓</span>}
              </div>
              <span style={{flex:1,fontSize:13,color:c.enabled?"#e8f4fd":"rgba(232,244,253,0.4)"}}>{labelFor(c.key)}</span>
              <button onClick={()=>move(idx,-1)} disabled={idx===0}
                style={{background:"rgba(255,255,255,0.06)",border:"none",borderRadius:6,width:26,height:26,color:idx===0?"rgba(232,244,253,0.2)":"#e8f4fd",fontSize:13,cursor:idx===0?"default":"pointer"}}>▲</button>
              <button onClick={()=>move(idx,1)} disabled={idx===local.length-1}
                style={{background:"rgba(255,255,255,0.06)",border:"none",borderRadius:6,width:26,height:26,color:idx===local.length-1?"rgba(232,244,253,0.2)":"#e8f4fd",fontSize:13,cursor:idx===local.length-1?"default":"pointer"}}>▼</button>
            </div>
          ))}
        </div>
        <div style={{display:"flex",gap:8,marginTop:16}}>
          <button onClick={()=>setLocal(defs.map(c => ({ key: c.key, enabled: c.defaultEnabled !== false })))}
            style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"9px",color:"rgba(232,244,253,0.7)",fontSize:13,cursor:"pointer"}}>
            Zurücksetzen
          </button>
          <button onClick={()=>{ onSave(local); onClose(); }}
            style={{flex:1,background:"linear-gradient(135deg,#22c55e,#16a34a)",color:"#fff",border:"none",borderRadius:10,padding:9,fontSize:13,fontWeight:800,cursor:"pointer"}}>
            Schliessen
          </button>
        </div>
      </div>
    </div>
  );
}

function DateAmbiguousResolver({ item, onAssign, onCreateNew, onClose, description }) {
  return (
    <div onClick={onClose} style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",zIndex:300,display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
      <div onClick={e=>e.stopPropagation()}
        style={{background:"#0a1628",borderRadius:16,padding:"18px 16px",maxWidth:380,width:"100%",border:"1px solid rgba(255,255,255,0.1)"}}>
        <div style={{fontSize:15,fontWeight:800,marginBottom:6}}>Welchem Flug zuordnen?</div>
        <div style={{fontSize:12,color:"rgba(232,244,253,0.5)",marginBottom:14}}>
          {description || `"${item.file.name}" (${item.date}) passt zu keiner Flug-Nr., aber es gibt mehrere Flüge an diesem Datum ohne GPS-Track.`}
        </div>
        <div style={{display:"flex",flexDirection:"column",gap:6,marginBottom:12,maxHeight:"40vh",overflowY:"auto"}}>
          {item.candidates.map(c => (
            <button key={c.id} onClick={()=>onAssign(c)}
              style={{textAlign:"left",background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px 12px",color:"#e8f4fd",fontSize:13,cursor:"pointer"}}>
              <b>{c.name}</b>{c.site ? " · "+c.site : ""}{c.startTime ? " · "+c.startTime : ""}
            </button>
          ))}
        </div>
        {onCreateNew && (
          <button onClick={onCreateNew}
            style={{width:"100%",background:"rgba(34,197,94,0.15)",border:"1px solid rgba(34,197,94,0.3)",borderRadius:10,padding:"9px",color:"#4ade80",fontSize:13,fontWeight:700,cursor:"pointer"}}>
            + Stattdessen neuen Flug anlegen
          </button>
        )}
      </div>
    </div>
  );
}

// Shown when a Hike-GPX file has no readable timestamp, so date-matching
// isn't possible — lets the person type the flight's own number instead.
// item.date ist gesetzt, wenn die GPX zwar einen lesbaren Zeitstempel
// hatte, aber kein Flug an diesem Datum existiert (vorher wurde dieser
// Fall nur in der Sammelmeldung als "nicht zugeordnet" gemeldet und die
// Route ging verloren) — item.date bleibt leer beim ursprünglichen Fall
// ohne jeden Zeitstempel. In beiden Fällen zusätzlich zur manuellen
// Flugnummer-Zuordnung die Option, direkt einen neuen Flug damit
// anzulegen (übernimmt item.date als Flugdatum, falls vorhanden).
function GpxManualMatchResolver({ item, flights, onAssign, onCreateNew, onSkip }) {
  const [nr, setNr] = useState("");
  const match = flights.find(f => (f.name||"").replace(/\D/g,"") === nr.trim());
  return (
    <div onClick={onSkip} style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",zIndex:300,display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
      <div onClick={e=>e.stopPropagation()}
        style={{background:"#0a1628",borderRadius:16,padding:"18px 16px",maxWidth:340,width:"100%",border:"1px solid rgba(255,255,255,0.1)"}}>
        <div style={{fontSize:15,fontWeight:800,marginBottom:6}}>Welche Flugnummer?</div>
        <div style={{fontSize:12,color:"rgba(232,244,253,0.5)",marginBottom:14}}>
          {item.date
            ? <>"{item.file.name}" (Datum {item.date}) passt zu keinem vorhandenen Flug. Flugnummer eingeben oder direkt neu anlegen.</>
            : <>"{item.file.name}" enthält keinen lesbaren Zeitstempel — automatische Zuordnung per Datum nicht möglich. Bitte Flugnummer eingeben, oder direkt neu anlegen.</>}
        </div>
        <input value={nr} onChange={e=>setNr(e.target.value)} placeholder="z.B. 1013" inputMode="numeric" autoFocus
          style={{width:"100%",boxSizing:"border-box",background:"rgba(255,255,255,0.07)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px 13px",color:"#e8f4fd",fontSize:16,marginBottom:8}} />
        {nr.trim() && (
          <div style={{fontSize:12,marginBottom:12,color:match?"#4ade80":"#f87171"}}>
            {match ? `✓ ${match.name}${match.site?" · "+match.site:""}` : "Kein Flug mit dieser Nummer gefunden."}
          </div>
        )}
        <div style={{display:"flex",gap:10,marginBottom:10}}>
          <button onClick={onSkip}
            style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px",color:"#e8f4fd",fontSize:14,cursor:"pointer"}}>Überspringen</button>
          <button onClick={()=>match && onAssign(match)} disabled={!match}
            style={{flex:1,background:match?"rgba(34,197,94,0.2)":"rgba(255,255,255,0.05)",border:`1px solid ${match?"rgba(34,197,94,0.4)":"rgba(255,255,255,0.1)"}`,borderRadius:10,padding:"10px",color:match?"#4ade80":"rgba(232,244,253,0.3)",fontSize:14,fontWeight:700,cursor:match?"pointer":"default"}}>Zuordnen</button>
        </div>
        <button onClick={onCreateNew}
          style={{width:"100%",background:"rgba(74,222,128,0.12)",border:"1px solid rgba(74,222,128,0.3)",borderRadius:10,padding:"10px",color:"#4ade80",fontSize:13,fontWeight:700,cursor:"pointer"}}>
          ➕ Neuen Flug mit dieser GPX anlegen
        </button>
      </div>
    </div>
  );
}

function FlugbuchApp() {
  const isWide = useIsWide();
  const [flights, setFlights] = useState([]);
  // Derived once whenever the flight list changes — rangDauer/pctDauer,
  // rangStrecke/pctStrecke, and entfernungSL need every flight to compute
  // (rank relative to the others), so they're precomputed here rather than
  // in the per-flight sort/search helpers, then used everywhere in place of
  // the raw `flights` for display/search/sort/detail. Kept as a separate
  // array (not stored back into `flights`/persisted) since these are purely
  // derived, not real saved data.
  const flightsWithRanks = useMemo(() => attachComputedRanks(flights), [flights]);
  const [selected, setSelected] = useState(null);
  const [showSearchStats, setShowSearchStats] = useState(false);
  // Fixierte Kopfzeilen (Titel-Leiste, dann die "X Flüge"/Wertetabelle,
  // dann die Kategorie-Titel darunter) stapeln sich mit position:sticky —
  // da jede eigene Höhe hat und die Wertetabelle je nach Suche/Zustand
  // ein-/ausblendet, wird deren tatsächliche Höhe per ResizeObserver
  // laufend gemessen, statt einen festen Pixel-Wert zu raten. Kategorie-
  // Titel bekommen diese Summe als eigenen "top"-Wert, damit sie exakt
  // darunter andocken statt zu überlappen.
  const titleBarRef = useRef(null);
  const statsBlockRef = useRef(null);
  const group1HeaderRef = useRef(null);
  const [titleBarHeight, setTitleBarHeight] = useState(0);
  const [statsBlockHeight, setStatsBlockHeight] = useState(0);
  const [group1HeaderHeight, setGroup1HeaderHeight] = useState(0);
  // Der ResizeObserver selbst wird nur EINMAL erstellt (nicht bei jedem
  // Render neu) — vorher lief dieser Effekt ohne Dependency-Array, was ihn
  // bei jedem Render (Suche/Sortierung/Gruppierung/Auswahl ändert sich hier
  // ständig) komplett abbaute und neu aufbaute. Das zweite, ebenfalls bei
  // jedem Render laufende .observe() unten bleibt bewusst ohne Bedingung:
  // erneutes observe() desselben Elements ist ein No-Op, neu erschienene
  // Elemente (z.B. die Wertetabelle blendet sich je nach Suche ein/aus)
  // werden dadurch trotzdem zuverlässig erfasst.
  const resizeObserverRef = useRef(null);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    resizeObserverRef.current = new ResizeObserver(entries => {
      for (const entry of entries) {
        // getBoundingClientRect() immer nehmen statt entry.contentRect —
        // Letzteres liefert nur die Innenhöhe ohne Padding/Rahmen, was hier
        // (Padding auf allen drei gemessenen Elementen) zu einer zu klein
        // berechneten "top"-Position für die tiefer gestapelten Ebenen
        // führte (sichtbarer Spalt/Überlappung beim Kat.2-Titel).
        const h = Math.ceil(entry.target.getBoundingClientRect().height);
        if (entry.target === titleBarRef.current) setTitleBarHeight(h);
        if (entry.target === statsBlockRef.current) setStatsBlockHeight(h);
        if (entry.target === group1HeaderRef.current) setGroup1HeaderHeight(h);
      }
    });
    return () => resizeObserverRef.current?.disconnect();
  }, []);
  useEffect(() => {
    const ro = resizeObserverRef.current;
    if (!ro) return;
    [titleBarRef.current, statsBlockRef.current, group1HeaderRef.current].filter(Boolean)
      .forEach(el => ro.observe(el));
  });
  const [view, setView] = useState("list"); // list|detail|edit|season
  // ── Zustand für ungewollte Neustarts merken (iOS/Safari kann die Seite
  // bei wenig Speicher jederzeit beenden — beim nächsten Öffnen landet man
  // dann normalerweise auf Home, auch mitten in der Bearbeitung eines
  // Fluges). Läuft in zwei Teilen zusammen:
  // 1. Hier: laufend "welcher Flug/welche Ansicht/wie weit gescrollt" in
  //    localStorage sichern (synchron, überlebt auch ein plötzliches Ende).
  // 2. index.html (app.jsx): erkennt beim Start, ob es sich um einen
  //    ungewollten Neustart handelt (kein bewusstes 🏠-Antippen) und
  //    leitet dann automatisch mit ?restore=1 hierher weiter.
  // Absichtliches 🏠-Antippen setzt vorher "fb_explicitHome", das
  // index.html prüft und danach löscht — dann bleibt Home einfach Home.
  useEffect(() => {
    try {
      const raw = localStorage.getItem("fb_lastState");
      const prev = raw ? JSON.parse(raw) : {};
      localStorage.setItem("fb_lastState", JSON.stringify({ ...prev, view, selectedId: selected?.id || null, ts: Date.now() }));
    } catch (e) {}
  }, [view, selected?.id]);
  useEffect(() => {
    let t = null;
    const onScroll = () => {
      clearTimeout(t);
      t = setTimeout(() => {
        try {
          const raw = localStorage.getItem("fb_lastState");
          const prev = raw ? JSON.parse(raw) : {};
          localStorage.setItem("fb_lastState", JSON.stringify({ ...prev, scrollY: window.scrollY, ts: Date.now() }));
        } catch (e) {}
      }, 250);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => { window.removeEventListener("scroll", onScroll); clearTimeout(t); };
  }, []);
  // Wiederherstellung: nur wenn explizit über ?restore=1 angefordert (von
  // index.html gesetzt) — bei ganz normalem Aufruf von flugbuch.html soll
  // sich nichts automatisch öffnen/scrollen.
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    if (!flights.length) return; // warten bis Flüge geladen sind
    const params = new URLSearchParams(window.location.search);
    if (params.get("restore") !== "1") { restoredRef.current = true; return; }
    restoredRef.current = true;
    try {
      const raw = localStorage.getItem("fb_lastState");
      if (!raw) return;
      const st = JSON.parse(raw);
      if ((st.view === "detail" || st.view === "edit") && st.selectedId) {
        const f = flights.find(fl => fl.id === st.selectedId);
        if (f) { setSelected(f); setView(st.view); }
      }
      if (typeof st.scrollY === "number") {
        setTimeout(() => window.scrollTo(0, st.scrollY), 60);
      }
    } catch (e) {}
    // URL wieder sauber machen, ohne die Seite neu zu laden.
    window.history.replaceState({}, "", "flugbuch.html");
  }, [flights]);
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState(null);
  const [igcResult, setIgcResult] = useState(null);
  const [dragOver, setDragOver] = useState(false);
  const [pdfDragOver, setPdfDragOver] = useState(false);
  const [pdfResult, setPdfResult] = useState(null);
  const [pendingDups, setPendingDups] = useState([]);
  const [dupWarning, setDupWarning] = useState(null);
  // Nachfrage beim ➕-Antippen: optional eine IGC- und/oder eine GPX-Datei
  // wählen, alle vier Kombinationen möglich (weder noch/nur IGC/nur GPX/
  // beide) — alle Wege bleiben danach in der Flugliste statt ins
  // Flugdetail zu springen (siehe addNewFlight, das dafür nicht mehr
  // selbst navigiert). addChoiceIgc/addChoiceGpx halten die bereits
  // gewählte Datei ({file, name}), nicht schon deren geparsten Inhalt —
  // das Parsen passiert erst beim tatsächlichen Anlegen (confirmAddFlight).
  const [showAddChoice, setShowAddChoice] = useState(false);
  const [addChoiceIgc, setAddChoiceIgc] = useState(null); // {file, name} | null
  const [addChoiceGpx, setAddChoiceGpx] = useState(null); // {file, name} | null
  const [addChoiceBusy, setAddChoiceBusy] = useState(false);
  const addIgcFileRef = useRef(null);
  const addGpxFileRef = useRef(null);
  // Queue of IGC files that matched no flight by filename, but matched
  // MULTIPLE existing (track-less) flights by date — resolved one at a
  // time via a picker rather than guessing which flight each belongs to.
  const [pendingDateAmbiguous, setPendingDateAmbiguous] = useState([]); // [{file, date, candidates}]
  // Hike-GPX import (separate from the flight's own IGC track) — matched
  // to an existing flight by date only, never creates a new flight on its
  // own (a hike route with no flight data attached wouldn't make sense as
  // a flugbuch entry).
  const [importingGpx, setImportingGpx] = useState(false);
  const [gpxResult, setGpxResult] = useState(null);
  const [pendingGpxAmbiguous, setPendingGpxAmbiguous] = useState([]); // [{file, date, points, name, candidates}]
  // [{file, points, name, date?}] — entweder kein lesbarer Zeitstempel
  // (date fehlt) oder ein Zeitstempel ohne passenden Flug an diesem Datum
  // (date gesetzt); GpxManualMatchResolver bietet in beiden Fällen
  // manuelle Zuordnung oder direktes Neuanlegen an.
  const [pendingGpxManual, setPendingGpxManual] = useState([]);
  const [gpxDragOver, setGpxDragOver] = useState(false);
  const gpxFileRef = useRef(null);
  const [editData, setEditData] = useState({});
  const [customFieldDefs, setCustomFieldDefs] = useState([{id:"passagier",name:"Passagier",type:"text",formula:""}]);
  const [showFieldEditor, setShowFieldEditor] = useState(false);
  const [inlinePassagier, setInlinePassagier] = useState("");
  const [filterText, setFilterTextRaw] = useState("");
  const [sortId, setSortIdRaw] = useState("number");
  const [sortDir, setSortDirRaw] = useState("desc");
  const [showSortMenu, setShowSortMenu] = useState(false);
  const [searchRowOpen, setSearchRowOpen] = useState(false);
  // Titel-Klappmenü (ersetzt die frühere feste 6er-Icon-Zeile sowie die
  // einzelnen Header-Buttons): Antippen von "Flugbuch" zeigt alle Kacheln
  // zur Auswahl; die ausgewählten (ausser den drei sofort ausgeführten
  // 🏠/➕/🌎) bleiben als angeheftete Icons rechts im Header sichtbar,
  // mehrere gleichzeitig. Rein transient, nicht persistiert.
  const [flyoutOpen, setFlyoutOpen] = useState(false);
  // Tippen auf irgendeine der rechts angehefteten Kacheln schliesst ALLE
  // gleichzeitig offenen wieder — bewusst global statt nur die angetippte
  // einzelne, analog zum früheren Zuklappen der ganzen Werkzeugleiste.
  const closeAllPinned = () => {
    setShowImportMenu(false);
    setShowBackupMenu(false);
    setSelectMode(false);
    setSelectedIds(new Set());
    setCopyMsg("");
    setShowViewsMenu(false);
    setViewsMode("none");
    setSavingViewName(null);
    setEditingView(null);
    setSearchRowOpen(false);
  };
  // "Minimal"-Listenansicht (🔤 im Klappmenü): zeigt jeden Flug nur noch
  // einzeilig mit Nr./Datum/Startplatz/Passagier-Symbol/Distanz/Dauer statt
  // der normalen FlightRow — rein eine Darstellungsart, unabhängig von
  // Suchen/Sortieren/Gruppieren. Persistiert wie searchStatsColumns.
  const [minimalView, setMinimalViewRaw] = useState(false);
  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("service:minimalView");
        if (r) setMinimalViewRaw(JSON.parse(r.value));
      } catch (e) { console.error("Load error (minimalView):", e); }
    })();
  }, []);
  const toggleMinimalView = () => {
    setMinimalViewRaw(v => {
      const next = !v;
      window.storage.set("service:minimalView", JSON.stringify(next)).catch(e => console.error("Save error (minimalView):", e));
      return next;
    });
  };
  // Two independent, freely choosable grouping levels (Gr. 1° = outer,
  // Gr. 2° = inner, nested inside Gr. 1°). Jahr is no longer a fixed,
  // always-on outer wrapper — it's just one of the selectable fields now,
  // same as Schirm/Bewertung/etc. "" means that level is off ("Keine").
  const [group1Id, setGroup1IdRaw] = useState("jahr");
  const [group1Dir, setGroup1DirRaw] = useState("desc");
  const [group1SortField, setGroup1SortFieldRaw] = useState(""); // "" = nach eigenem Gruppierfeld (Name)
  const [showGroup1Menu, setShowGroup1Menu] = useState(false);
  const [showGroup1SortMenu, setShowGroup1SortMenu] = useState(false);
  const [collapsed1, setCollapsed1] = useState(new Set());
  const [group2Id, setGroup2IdRaw] = useState("");
  const [group2Dir, setGroup2DirRaw] = useState("asc");
  const [group2SortField, setGroup2SortFieldRaw] = useState("");
  const [showGroup2Menu, setShowGroup2Menu] = useState(false);
  const [showGroup2SortMenu, setShowGroup2SortMenu] = useState(false);
  const [collapsed2, setCollapsed2] = useState(new Set());
  // 💡 Saved views: named snapshots of the full Suchen/Sortieren/Gruppieren
  // configuration (filter text, sort field+direction, both grouping levels
  // incl. their own sort field+direction), so a person can jump straight
  // back to a particular way of looking at the flight list instead of
  // rebuilding it each time. Persisted separately from the "last used"
  // settings in flugbuchListSettings.
  const [savedViews, setSavedViewsRaw] = useState([]);
  const [showViewsMenu, setShowViewsMenu] = useState(false);
  const [viewsMode, setViewsMode] = useState("none"); // "none" | "move" | "delete" | "edit"
  const [savingViewName, setSavingViewName] = useState(null); // string while the "Speichern als…" input is open, else null
  // {id, name, filterText} while a saved Darstellung's Name/Filter is being
  // edited inline (viewsMode "edit"), else null — analog zum Tauchbuch:
  // Name und Filter lassen sich so nachträglich ändern, ohne die
  // Darstellung löschen und neu speichern zu müssen.
  const [editingView, setEditingView] = useState(null);
  // Name of the saved Darstellung last applied via applyView, shown next to
  // the flight count so it's clear which view is currently active. Cleared
  // the moment any of Suchen/Sortieren/Gruppieren is changed by hand (via
  // the wrapped setters below, not applyView's own raw setters), since at
  // that point the list no longer exactly matches the saved configuration.
  const [activeViewName, setActiveViewNameRaw] = useState(null);
  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("flugbuchSavedViews");
        if (r && r.value) { const v = JSON.parse(r.value); if (Array.isArray(v)) setSavedViewsRaw(v); }
      } catch (e) {}
    })();
  }, []);
  const setSavedViews = (updater) => {
    setSavedViewsRaw(prev => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      try { window.storage.set("flugbuchSavedViews", JSON.stringify(next)); } catch (e) {}
      return next;
    });
  };
  const applyView = (view) => {
    const c = view.config || {};
    setFilterTextRaw(c.filterText || "");
    setSortIdRaw(c.sortId || "number");
    setSortDirRaw(c.sortDir || "desc");
    setGroup1IdRaw(c.group1Id || "");
    setGroup1DirRaw(c.group1Dir || "desc");
    setGroup1SortFieldRaw(c.group1SortField || "");
    setGroup2IdRaw(c.group2Id || "");
    setGroup2DirRaw(c.group2Dir || "asc");
    setGroup2SortFieldRaw(c.group2SortField || "");
    setActiveViewNameRaw(view.name);
    persistListSettings({
      filterText: c.filterText||"", sortId: c.sortId||"number", sortDir: c.sortDir||"desc",
      group1Id: c.group1Id||"", group1Dir: c.group1Dir||"desc", group1SortField: c.group1SortField||"",
      group2Id: c.group2Id||"", group2Dir: c.group2Dir||"asc", group2SortField: c.group2SortField||"",
      activeViewName: view.name,
    });
    setShowViewsMenu(false);
    setSearchRowOpen(false);
  };
  const saveCurrentAsView = (name) => {
    const trimmed = (name||"").trim();
    if (!trimmed) return;
    const config = { filterText, sortId, sortDir, group1Id, group1Dir, group1SortField, group2Id, group2Dir, group2SortField };
    setSavedViews(prev => [...prev, { id: "view_"+Date.now(), name: trimmed, config }]);
    setSavingViewName(null);
  };
  // Aktualisiert Name und Filter einer bestehenden Darstellung an Ort und
  // Stelle (gleiche id, restliche config unverändert) statt sie löschen und
  // neu speichern zu müssen.
  const saveEditedView = () => {
    if (!editingView) return;
    const trimmed = editingView.name.trim();
    if (!trimmed) return;
    setSavedViews(prev => prev.map(x => x.id===editingView.id
      ? { ...x, name: trimmed, config: { ...x.config, filterText: editingView.filterText } }
      : x));
    setEditingView(null);
  };
  // Restores the previously used Suchen/Sortieren/Gruppieren settings on
  // mount — flugbuch.html is a separate page (full navigation, not a
  // client-side route), so plain React state always resets to the default
  // on return. Same window.storage pattern already used for the Statistik
  // year filter and per-table sort.
  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("flugbuchListSettings");
        if (r && r.value) {
          const s = JSON.parse(r.value);
          if (typeof s.filterText === "string") setFilterTextRaw(s.filterText);
          if (s.sortId) setSortIdRaw(s.sortId);
          if (s.sortDir) setSortDirRaw(s.sortDir);
          if (typeof s.group1Id === "string") setGroup1IdRaw(s.group1Id);
          if (s.group1Dir) setGroup1DirRaw(s.group1Dir);
          if (typeof s.group1SortField === "string") setGroup1SortFieldRaw(s.group1SortField);
          if (typeof s.group2Id === "string") setGroup2IdRaw(s.group2Id);
          if (s.group2Dir) setGroup2DirRaw(s.group2Dir);
          if (typeof s.group2SortField === "string") setGroup2SortFieldRaw(s.group2SortField);
          if (typeof s.activeViewName === "string") setActiveViewNameRaw(s.activeViewName);
        }
      } catch (e) { /* nothing stored yet, or storage unavailable — keep defaults */ }
    })();
  }, []);
  const persistListSettings = (patch) => {
    try {
      window.storage.set("flugbuchListSettings", JSON.stringify({
        filterText, sortId, sortDir, group1Id, group1Dir, group1SortField, group2Id, group2Dir, group2SortField, activeViewName, ...patch,
      }));
    } catch (e) {}
  };
  // Any manual Suchen/Sortieren/Gruppieren change invalidates the "aktive
  // Darstellung"-Label (applyView sets it back via its own raw setters,
  // which don't go through here) — otherwise it would keep claiming a view
  // is active that no longer matches what's actually shown.
  const setFilterText = (v) => { setFilterTextRaw(v); setActiveViewNameRaw(null); persistListSettings({ filterText: v, activeViewName: null }); };
  const setSortId = (v) => { setSortIdRaw(v); setActiveViewNameRaw(null); persistListSettings({ sortId: v, activeViewName: null }); };
  const setSortDir = (updater) => { setSortDirRaw(prev => { const next = typeof updater==="function"?updater(prev):updater; setActiveViewNameRaw(null); persistListSettings({ sortDir: next, activeViewName: null }); return next; }); };
  const setGroup1Id = (v) => { setGroup1IdRaw(v); setActiveViewNameRaw(null); persistListSettings({ group1Id: v, activeViewName: null }); };
  const setGroup1Dir = (updater) => { setGroup1DirRaw(prev => { const next = typeof updater==="function"?updater(prev):updater; setActiveViewNameRaw(null); persistListSettings({ group1Dir: next, activeViewName: null }); return next; }); };
  const setGroup1SortField = (v) => { setGroup1SortFieldRaw(v); setActiveViewNameRaw(null); persistListSettings({ group1SortField: v, activeViewName: null }); };
  const setGroup2Id = (v) => { setGroup2IdRaw(v); setActiveViewNameRaw(null); persistListSettings({ group2Id: v, activeViewName: null }); };
  const setGroup2Dir = (updater) => { setGroup2DirRaw(prev => { const next = typeof updater==="function"?updater(prev):updater; setActiveViewNameRaw(null); persistListSettings({ group2Dir: next, activeViewName: null }); return next; }); };
  const setGroup2SortField = (v) => { setGroup2SortFieldRaw(v); setActiveViewNameRaw(null); persistListSettings({ group2SortField: v, activeViewName: null }); };
  const [showFilterHelp, setShowFilterHelp] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [showRowImport, setShowRowImport] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [showImportMenu, setShowImportMenu] = useState(false);
  const [showBackupMenu, setShowBackupMenu] = useState(false);
  const [csvColumns, setCsvColumns] = useState(
    CSV_COLUMN_DEFS.map(c => ({ key: c.key, enabled: true }))
  );
  const [showCsvColumnConfig, setShowCsvColumnConfig] = useState(false);
  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("csvColumnConfig");
        if (r) {
          const saved = JSON.parse(r.value);
          // Merge with the full column list so a newly-added column (from
          // an app update) still shows up even in an old saved config,
          // appended at the end rather than silently missing.
          const savedKeys = new Set(saved.map(c => c.key));
          const merged = [...saved, ...CSV_COLUMN_DEFS.filter(c => !savedKeys.has(c.key)).map(c => ({ key: c.key, enabled: true }))];
          setCsvColumns(merged);
        }
      } catch (e) { console.error("Load error (csvColumnConfig):", e); }
    })();
  }, []);
  const saveCsvColumns = async (next) => {
    setCsvColumns(next);
    try { await window.storage.set("csvColumnConfig", JSON.stringify(next)); } catch (e) { console.error("Save error (csvColumnConfig):", e); }
  };
  // Welche Statistik-Kennzahlen unter der Flug-Anzahl angezeigt werden und
  // in welcher Reihenfolge — gleiches Muster wie csvColumns oben,
  // "service:"-Präfix, damit es vom Backup-Export/Import erfasst wird.
  // Neu hinzugekommene Kennzahlen (defaultEnabled:false in
  // SEARCH_STATS_DEFS) werden beim Zusammenführen mit einer bereits
  // gespeicherten Auswahl bewusst deaktiviert angehängt, statt wie bei
  // csvColumns automatisch aktiv zu erscheinen — die bestehende Kachel soll
  // sich für schon konfigurierte Nutzer nicht von selbst verändern.
  const [searchStatsColumns, setSearchStatsColumns] = useState([
    { key: "zeitraum", enabled: true }, { key: "flugtage", enabled: true }, { key: "gesamtzeit", enabled: true },
    { key: "maxKm", enabled: true }, { key: "maxDauer", enabled: true }, { key: "gesDistanz", enabled: false },
    { key: "avgDistanz", enabled: false }, { key: "maxHoehe", enabled: true }, { key: "avgDauer", enabled: false },
    { key: "avgHoehengewinn", enabled: false }, { key: "startplaetze", enabled: true }, { key: "landeplaetze", enabled: true },
    { key: "biplace", enabled: false }, { key: "schirme", enabled: false }, { key: "maxSteigen", enabled: false },
    { key: "maxSinken", enabled: false },
  ]);
  const [showSearchStatsConfig, setShowSearchStatsConfig] = useState(false);
  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("service:searchStatsColumns");
        if (r) {
          const saved = JSON.parse(r.value);
          const savedKeys = new Set(saved.map(c => c.key));
          const merged = [...saved, ...SEARCH_STATS_DEFS.filter(c => !savedKeys.has(c.key)).map(c => ({ key: c.key, enabled: c.defaultEnabled !== false }))];
          setSearchStatsColumns(merged);
        }
      } catch (e) { console.error("Load error (searchStatsColumns):", e); }
    })();
  }, []);
  const saveSearchStatsColumns = async (next) => {
    setSearchStatsColumns(next);
    try { await window.storage.set("service:searchStatsColumns", JSON.stringify(next)); } catch (e) { console.error("Save error (searchStatsColumns):", e); }
  };
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [bulkEditOpen, setBulkEditOpen] = useState(false);
  const [bulkEditData, setBulkEditData] = useState({});
  // Beim Öffnen der Massen-Bearbeitung: Felder, die bei ALLEN ausgewählten
  // Flügen denselben (nicht-leeren) Wert haben, gleich damit vorbefüllen
  // statt leer mit "unverändert lassen" zu starten — man sieht so direkt,
  // was schon übereinstimmt, und muss nur echte Abweichungen eintippen.
  const BULK_CF_FIELDS = new Set(["landung","kmh","maxSteigen","maxSinken","hGew","typ","passagier","hikeStartpunkt","hikeOrt","hikeStarthoehe","hikeDauer","hikeZusatzValue","reise"]);
  const computeCommonBulkValues = () => {
    const selFlights = flights.filter(f => selectedIds.has(f.id));
    if (!selFlights.length) return {};
    const manualIds = customFieldDefs.filter(d => !d.formula && d.id!=="passagier" && d.id!=="typ").map(d=>d.id);
    const keys = ["date","startTime","endTime","site","landung","startAlt","endAlt","maxAlt","totalDist","kmh","maxSteigen","maxSinken","hGew","glider","typ","passagier","hikeStartpunkt","hikeOrt","hikeStarthoehe","hikeDauer","hikeZusatzValue","rating","notes","reise", ...manualIds];
    const result = {};
    keys.forEach(key => {
      const vals = selFlights.map(f => BULK_CF_FIELDS.has(key) || manualIds.includes(key) ? (f.customFields?.[key] ?? "") : (f[key] ?? ""));
      const first = vals[0];
      if (first !== "" && first != null && vals.every(v => String(v) === String(first))) {
        result[key] = String(first);
      }
    });
    return result;
  };
  // Wie beim Datum im Flugdetail: eine Datumsänderung hier nummeriert
  // ALLE Flüge neu — deshalb erst nach expliziter Warnung anwendbar.
  const [confirmBulkDateRenumber, setConfirmBulkDateRenumber] = useState(false);
  const [reisenNames, setReisenNames] = useState([]);
  // When arriving here via a flight opened from Statistik or Reisen
  // (?openFlightId=...&returnTo=...), the back button in the detail view
  // should return to that exact page instead of this app's own list.
  const [returnTo, setReturnTo] = useState(null);
  const [listReturnTo, setListReturnTo] = useState(null);
  // Welche View der Zurück-Button im Flugdetail ansteuert, wenn returnTo
  // nicht gesetzt ist (App-interne Navigation, kein Cross-Page-Link) —
  // "list" ausser bei Öffnen aus der Weltkarte, dann "worldmap", damit man
  // dorthin (mit denselben gefilterten Flügen) zurückkommt statt immer auf
  // die Liste zu landen.
  const [detailReturnView, setDetailReturnView] = useState("list");
  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("reisen:names");
        if (r) setReisenNames(JSON.parse(r.value) || []);
      } catch {}
    })();
  }, []);
  const [copyMsg, setCopyMsg] = useState("");
  const [rowImportText, setRowImportText] = useState("");
  const [rowImportError, setRowImportError] = useState("");
  const [backupMsg, setBackupMsg] = useState("");
  const backupFileRef = useRef(null);
  const maintenanceFileRef = useRef(null);
  const fileRef = useRef(null);
  const pdfFileRef = useRef(null);
  // Backup-Hinweis: zeigt einen Punkt am 💾-Button, sobald sich Flüge oder
  // Feld-Definitionen seit dem letzten Backup geändert haben. Persistiert
  // über window.storage, damit der Hinweis auch nach einem Neustart der
  // App noch stimmt. Erfasst bewusst nur Änderungen, die über diese Seite
  // (Flugliste/-detail) laufen — Wartung/Reisen/Notizen sind eigene Seiten
  // mit eigenem Speicherzugriff und lösen den Hinweis hier nicht aus.
  const [backupDirty, setBackupDirty] = useState(false);
  // Starts false; flips permanently true a short moment after the initial
  // flights/customFieldDefs load below has fully settled, so the load
  // itself is never mistaken for an unbacked-up change. suppressNextDirtyRef
  // is a separate one-shot flag (auto-resets after one skip) used by
  // importBackup, whose bulk restore is a deliberate full-snapshot load,
  // not a change that should trigger the "please back up" hint.
  const dirtyTrackingReadyRef = useRef(false);
  const suppressNextDirtyRef = useRef(false);
  useEffect(() => {
    (async () => {
      try {
        const r = await window.storage.get("settings:backupDirty");
        if (r && r.value === "1") setBackupDirty(true);
      } catch {}
    })();
  }, []);
  useEffect(() => {
    if (!dirtyTrackingReadyRef.current) return;
    if (suppressNextDirtyRef.current) { suppressNextDirtyRef.current = false; return; }
    setBackupDirty(true);
    try { window.storage.set("settings:backupDirty", "1"); } catch {}
  }, [flights, customFieldDefs]);

  // Warn if the person tries to leave/reload while flights are still being
  // written to storage — otherwise anything not yet saved would be lost.
  useEffect(() => {
    const handler = (e) => {
      if (importProgress) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [importProgress]);

  // Load flights from storage on mount. All flight data comes from localStorage
  // now (seeded via CSV/PDF import) — no embedded fallback dataset.
  useEffect(() => {
    (async () => {
      let loaded = [];
      try {
        const keys = await window.storage.list("flight:");
        const raw = await Promise.all((keys?.keys||[]).map(async k => {
          try { const r = await window.storage.get(k); return r ? JSON.parse(r.value) : null; } catch { return null; }
        }));
        loaded = raw.filter(Boolean);
      } catch(e) {
        console.error("Storage load error:", e);
        loaded = [];
      }
      const sorted = loaded.sort((a,b) =>
        (parseInt((b.name||"").match(/\d+/)?.[0]||"0",10)) - (parseInt((a.name||"").match(/\d+/)?.[0]||"0",10)));
      // Einmalige Nachrechnung: bestehende Flüge, bei denen Ø Speed leer
      // ist, obwohl Distanz und Dauer schon vorliegen (z.B. weil sie vor
      // der IGC-Auto-Berechnung importiert wurden). Gleiche Formel wie
      // beim IGC-Import bzw. der manuellen Bearbeitung, nur wenn das Feld
      // noch leer ist. Läuft bei jedem Start mit, ist danach für jeden
      // einzelnen Flug ein No-op.
      // Zweite Nachrechnung im selben Zug: Flüge ganz ohne GPS-Track können
      // nie algorithmisch als Dreieck erkannt worden sein (das braucht
      // zwingend einen Track) — bei denen ist "Freie Strecke" also immer
      // korrekt, sobald überhaupt eine Distanz vorliegt und Routenart noch
      // leer ist. Betrifft v.a. alte, manuell erfasste Flüge ohne IGC.
      // Dritte Nachkorrektur im selben Zug: year/month sind ein beim Import/
      // Anlegen gesetzter Cache von date (fürs Gruppieren/Sortieren nach
      // Jahr/Monat), der vor dem entsprechenden Fix bei einer nachträglichen
      // Datum-Bearbeitung (Einzel- wie Massenbearbeitung) nicht mitgezogen
      // wurde — der Flug blieb dadurch dauerhaft unter dem alten Jahr
      // gruppiert, obwohl date selbst korrekt angezeigt wurde. Weicht der aus
      // date abgeleitete Wert vom gespeicherten year/month ab, wird hier
      // einmalig nachgezogen.
      // Alle drei sind reine String-/Zahlen-Checks, spürbar schnell — laufen
      // synchron vor dem ersten Render.
      const migrated = sorted.map(f => {
        const cf = f.customFields || {};
        let nextCf = cf;
        const dist = parseFloat(f.totalDist || cf.distKm || cf.dk || 0);
        if (!(cf.kmh||"").trim() && dist > 0 && f.durationSec > 0) {
          nextCf = { ...nextCf, kmh: (dist / (f.durationSec/3600)).toFixed(1) };
        }
        const hasTrack = f.track && f.track.length > 1;
        if (!(cf.routenTyp||"").trim() && dist > 0 && !hasTrack) {
          nextCf = { ...nextCf, routenTyp: "Freie Strecke" };
        }
        const derived = yearMonthFromDateStr(f.date);
        const yearMonthPatch = (derived.year && (derived.year !== f.year || derived.month !== f.month))
          ? { year: derived.year, month: derived.month } : null;
        // Vierte Korrektur: rating als String statt Zahl gespeichert (z.B.
        // aus einer sehr alten Version dieser App) sprengt die Gruppierung
        // nach Bewertung — new Set(...) behandelt die Zahl 4 und den Text
        // "4" als zwei verschiedene Gruppen, die dieselbe "4★"-Beschriftung
        // zeigen und dadurch wie ein und dieselbe, mittendrin unterbrochene
        // Gruppe wirken.
        const ratingPatch = (typeof f.rating === "string") ? { rating: +f.rating || 0 } : null;
        if (nextCf === cf && !yearMonthPatch && !ratingPatch) return f;
        return { ...f, ...(yearMonthPatch||{}), ...(ratingPatch||{}), customFields: nextCf };
      });
      const changed = migrated.filter((f,i) => f !== sorted[i]);
      if (changed.length) {
        Promise.all(changed.map(f => window.storage.set(`flight:${f.id}`, JSON.stringify(f)))).catch(()=>{});
      }
      setFlights(migrated);
      try {
        const params = new URLSearchParams(window.location.search);
        const openId = params.get("openFlightId");
        const ret = params.get("returnTo");
        const filterParam = params.get("filter");
        if (openId) {
          const target = migrated.find(f => String(f.id) === openId);
          if (target) {
            setSelected(target);
            setView("detail");
            if (ret) setReturnTo(ret);
          }
        } else {
          // Deep-Link auf die (ggf. gefilterte) Liste statt auf einen
          // einzelnen Flug — z.B. von Statistik/Schirm oder Statistik/
          // Graph aus. Eigener State (listReturnTo) statt "returnTo",
          // damit ein normaler Flug-Klick innerhalb dieser Liste ganz
          // gewöhnlich zur Liste zurückführt, statt beim Zurück gleich
          // bis zu Statistik durchzuspringen — nur der 🏠-Button der
          // Liste selbst nutzt listReturnTo. "returnTo" ohne "filter" ist
          // gültig (z.B. Graph ohne aktiven Freitext-Filter).
          if (filterParam) setFilterText(filterParam);
          if (ret) setListReturnTo(ret);
        }
      } catch {}
      try {
        const r = await window.storage.get("customFieldDefs");
        if (r) { const s = JSON.parse(r.value); if (s.length) setCustomFieldDefs(s); }
      } catch {}
      // Only start flagging real changes once the initial load (flights +
      // customFieldDefs, above) has fully settled and re-rendered — a
      // short delay rather than flipping the flag immediately after the
      // last setState call, so the load's own render/effect pass doesn't
      // get mistaken for an unbacked-up change.
      setTimeout(() => { dirtyTrackingReadyRef.current = true; }, 500);

      // Dritte, wirklich nur EINMALIGE Nachkorrektur — bewusst NICHT Teil
      // des synchronen Blocks oben: estimateTriangleDistance braucht pro
      // Flug spürbar Rechenzeit, und bei vielen Flügen mit GPS-Track hat
      // das die App vorher komplett einfrieren lassen (blockierte den
      // Hauptthread ununterbrochen, bevor überhaupt etwas gerendert wurde).
      // Läuft daher erst NACH dem ersten Render, Flug für Flug mit einer
      // Pause dazwischen (gibt den Hauptthread jedes Mal kurz frei), und
      // aktualisiert die Liste laufend statt erst ganz am Schluss — die
      // App bleibt währenddessen bedienbar. Rührt nur Flüge an, deren
      // Routenart noch exakt einem der drei automatisch vergebenen Werte
      // entspricht (leer zählt als "noch nie gesetzt") — von Hand
      // eingetragener/geänderter Text bleibt unangetastet. Aktualisiert
      // routePts nur zusammen mit einer tatsächlichen Änderung der
      // Routenart, um von Hand auf der Karte verschobene Punkte bei sonst
      // gleicher Einstufung nicht zu überschreiben. service:
      // triangleFixDone_v1 wird erst ganz am Ende gesetzt, damit ein
      // vorzeitig geschlossener Tab beim nächsten Start einfach weitermacht
      // (bereits korrigierte Flüge sind für den erneuten Durchlauf ein
      // No-op).
      (async () => {
        let triangleFixDone = true;
        try {
          const r = await window.storage.get("service:triangleFixDone_v1");
          triangleFixDone = !!(r && r.value === "1");
        } catch { return; }
        if (triangleFixDone) return;
        const AUTO_ROUTE_VALUES = ["FAI-Dreieck", "Flaches Dreieck", "Freie Strecke"];
        const candidates = migrated.filter(f => f.track && f.track.length > 1);
        for (let idx = 0; idx < candidates.length; idx++) {
          const f = candidates[idx];
          try {
            const cf = f.customFields || {};
            const currentTyp = (cf.routenTyp||"").trim();
            if (currentTyp && !AUTO_ROUTE_VALUES.includes(currentTyp)) continue;
            const freeDist = estimateFreeDistance(f.track);
            const triangle = estimateTriangleDistance(f.track);
            const isTriangle = triangle && triangle.points > freeDist.length;
            const newRouteType = isTriangle ? (triangle.category === "fai" ? "FAI-Dreieck" : "Flaches Dreieck") : "Freie Strecke";
            if (newRouteType !== currentTyp) {
              const nextRoutePts = isTriangle ? triangle.path : freeDist.path;
              const updated = { ...f, customFields: { ...cf, routenTyp: newRouteType }, routePts: nextRoutePts };
              setFlights(prev => prev.map(pf => pf.id === f.id ? updated : pf));
              window.storage.set(`flight:${f.id}`, JSON.stringify(updated)).catch(()=>{});
            }
          } catch (e) {
            console.error("Dreieck-Nachkorrektur für Flug", f.id, "fehlgeschlagen:", e);
          }
          // Hauptthread nach jedem Flug kurz freigeben, statt alle
          // Flüge in einem einzigen ununterbrochenen Rechenblock
          // abzuarbeiten.
          await new Promise(res => setTimeout(res, 0));
        }
        try { await window.storage.set("service:triangleFixDone_v1", "1"); } catch {}
      })();

      // Vierte, ebenfalls nur EINMALIGE und nicht blockierende Nachkorrektur
      // (service:distanzSyncDone_v3, gleiches Muster wie oben — Flug für
      // Flug mit Pause dazwischen): Distanz UND die auf der Karte
      // gezeichnete Route (routePts) an die aktuell gesetzte Routenart
      // angleichen. Rührt nur Flüge mit GPS-Track an, deren Routenart
      // exakt einem der drei automatisch vergebenen Werte entspricht — bei
      // denen sind "die zur Routenart passende berechnete Distanz/Route"
      // eindeutig. Ändert bewusst nicht die Routenart selbst (das macht
      // bereits die Migration oben) und überschreibt Distanz/routePts auch
      // dann, wenn dort schon Werte stehen (z.B. noch von einem Import vor
      // dem Dreieck-Algorithmus-Fix) — Distanz bleibt danach ganz normal
      // frei überschreibbar, exakt wie eine manuelle Eingabe.
      // (v2 statt v1: lief zunächst nur für Distanz, jetzt zusätzlich für
      // routePts. v3 statt v2: estimateTriangleDistance liefert jetzt nur
      // noch die 3 echten Turnpoints statt zuvor 4 inkl. eines künstlichen,
      // teils irreführenden "Schliessungspunkts" — jeweils neuer Flag-Name,
      // damit die Migration sicher noch einmal für alle Flüge durchläuft.)
      (async () => {
        let distSyncDone = true;
        try {
          const r = await window.storage.get("service:distanzSyncDone_v3");
          distSyncDone = !!(r && r.value === "1");
        } catch { return; }
        if (distSyncDone) return;
        const AUTO_ROUTE_VALUES2 = ["FAI-Dreieck", "Flaches Dreieck", "Freie Strecke"];
        const candidates2 = migrated.filter(f => f.track && f.track.length > 1 && AUTO_ROUTE_VALUES2.includes((f.customFields?.routenTyp||"").trim()));
        for (let idx = 0; idx < candidates2.length; idx++) {
          const f = candidates2[idx];
          try {
            const cf = f.customFields || {};
            const typ = (cf.routenTyp||"").trim();
            let matched = null;
            if (typ === "Freie Strecke") {
              const fd = estimateFreeDistance(f.track);
              if (fd?.length > 0) matched = fd;
            } else {
              const tri = estimateTriangleDistance(f.track);
              const cat = typ === "FAI-Dreieck" ? tri?.fai : tri?.flach;
              if (cat?.length > 0) matched = cat;
            }
            if (matched) {
              const curDist = parseFloat(f.totalDist || cf.distKm || cf.dk || 0);
              const distChanged = Math.abs(curDist - matched.length) > 0.004;
              const pathChanged = JSON.stringify(f.routePts||null) !== JSON.stringify(matched.path);
              if (distChanged || pathChanged) {
                const updated = { ...f, totalDist: matched.length, routePts: matched.path, customFields: { ...cf, distKm: String(matched.length) } };
                setFlights(prev => prev.map(pf => pf.id === f.id ? updated : pf));
                window.storage.set(`flight:${f.id}`, JSON.stringify(updated)).catch(()=>{});
              }
            }
          } catch (e) {
            console.error("Distanz-/Routen-Nachkorrektur für Flug", f.id, "fehlgeschlagen:", e);
          }
          await new Promise(res => setTimeout(res, 0));
        }
        try { await window.storage.set("service:distanzSyncDone_v3", "1"); } catch {}
      })();
    })();
  }, []);

    const saveFlight = useCallback(async (f) => {
    try { await window.storage.set(`flight:${f.id}`, JSON.stringify(f)); } catch {}
  }, []);

  const exportBackup = useCallback(async () => {
    // Include everything stored under "service:*" (Reserve, Schirm) and any
    // future "reisen:*" data automatically, so a single backup restores the
    // whole app, not just the flight list.
    let serviceData = {}, reisenData = {}, notesData = "", tileConfigData = null;
    try {
      const keys = await window.storage.list("");
      for (const k of (keys?.keys || [])) {
        if (k.startsWith("service:anleitung_file_")) {
          // Bewusst nicht im normalen Backup: der eigentliche Dateiinhalt der
          // Anleitung-Anhänge (Fotos/PDFs) kann gross werden und bläht jedes
          // Backup unnötig auf — landet stattdessen im separaten
          // Wartungs-Dateien-Backup (exportMaintenanceFiles). Die Metadaten
          // (Name, Typ, Reihenfolge) stecken in service:schirme/service:reserve
          // etc. und bleiben hier erfasst.
          continue;
        } else if (k.startsWith("service:")) {
          const r = await window.storage.get(k);
          if (r) { try { serviceData[k] = JSON.parse(r.value); } catch {} }
        } else if (k.startsWith("reisen:")) {
          const r = await window.storage.get(k);
          if (r) { try { reisenData[k] = JSON.parse(r.value); } catch {} }
        } else if (k === "settings:notes") {
          const r = await window.storage.get(k);
          if (r) notesData = r.value || "";
        } else if (k === "settings:tileConfig") {
          // Fehlt bewusst nicht mehr im Backup: anders als der Name
          // vermuten lässt, beginnt dieser Key nicht mit "service:" und
          // wurde deshalb vom obigen Filter nie erfasst — die gewählte
          // Kachel-Reihenfolge im Flugdetail ging bei jedem Restore verloren.
          const r = await window.storage.get(k);
          if (r) { try { tileConfigData = JSON.parse(r.value); } catch {} }
        }
      }
    } catch (e) { console.error("Backup: error collecting service/reisen data:", e); }

    // savedViews (💡) come straight from React state (already the live,
    // up-to-date value) rather than another window.storage.list() round
    // trip — same reasoning as flights/customFieldDefs above.
    const payload = {
      exportedAt: new Date().toISOString(),
      flights,
      customFieldDefs,
      service: serviceData,
      reisen: reisenData,
      notes: notesData,
      tileConfig: tileConfigData,
      savedViews,
    };
    const json = JSON.stringify(payload, null, 0);
    const dateStamp = new Date().toISOString().slice(0,10);

    // Gzip the JSON before writing it out, when the browser supports the
    // Compression Streams API (all current browsers, incl. iOS Safari) —
    // typically shrinks the backup file to a fraction of its plain-text
    // size. Falls back to plain, uncompressed JSON on anything older, so
    // the export never breaks even on an unsupported browser.
    let blob, filename;
    try {
      if (typeof CompressionStream !== "undefined") {
        const gzStream = new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"));
        blob = await new Response(gzStream).blob();
        filename = `flugbuch-backup-${dateStamp}.json.gz`;
      }
    } catch (e) { console.error("Backup: gzip compression failed, falling back to plain JSON:", e); }
    if (!blob) {
      blob = new Blob([json], { type: "application/json" });
      filename = `flugbuch-backup-${dateStamp}.json`;
    }

    const markBackedUp = () => {
      setBackupDirty(false);
      try { window.storage.set("settings:backupDirty", "0"); } catch {}
      // Zeitpunkt der Sicherung, von der Home-Seite angezeigt.
      try { window.storage.set("settings:lastBackupAt", new Date().toISOString()); } catch {}
    };

    // Prefer the native share sheet (lets the user pick "Save to Files" → iCloud Drive)
    if (navigator.share && navigator.canShare) {
      try {
        const file = new File([blob], filename, { type: blob.type || "application/octet-stream" });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file] });
          setBackupMsg("✓ Backup geteilt.");
          markBackedUp();
          return;
        }
      } catch (e) {
        // User cancelled the share sheet, or share failed — fall through to download.
        if (e && e.name === "AbortError") { return; }
      }
    }

    // Fallback: plain download link (older browsers / desktop)
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    markBackedUp();
  }, [flights, customFieldDefs, savedViews]);

  const importBackup = useCallback(async (file) => {
    try {
      // Backups may be plain JSON (older exports, or gzip unsupported at
      // export time) or gzip-compressed (current default) — detected via
      // the gzip magic bytes rather than trusting the file extension alone,
      // since a person may have renamed the file.
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const isGzip = bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
      let text;
      if (isGzip) {
        if (typeof DecompressionStream === "undefined") {
          throw new Error("Dieses gzip-komprimierte Backup kann auf diesem Browser nicht gelesen werden (Decompression Streams API fehlt).");
        }
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
        text = await new Response(stream).text();
      } else {
        text = new TextDecoder("utf-8").decode(bytes);
      }
      const data = JSON.parse(text);
      if (!Array.isArray(data.flights)) throw new Error("Ungültiges Backup-Format (kein 'flights'-Array).");
      // Persist every flight back into storage
      for (const f of data.flights) {
        await window.storage.set(`flight:${f.id}`, JSON.stringify(f));
      }
      if (Array.isArray(data.customFieldDefs) && data.customFieldDefs.length) {
        await window.storage.set("customFieldDefs", JSON.stringify(data.customFieldDefs));
        setCustomFieldDefs(data.customFieldDefs);
      }
      // Restore Service (Reserve/Schirm) data, if present in this backup.
      let restoredExtras = 0;
      if (data.service && typeof data.service === "object") {
        for (const [key, value] of Object.entries(data.service)) {
          await window.storage.set(key, JSON.stringify(value));
          restoredExtras++;
        }
      }
      if (data.reisen && typeof data.reisen === "object") {
        for (const [key, value] of Object.entries(data.reisen)) {
          await window.storage.set(key, JSON.stringify(value));
          restoredExtras++;
        }
      }
      if (typeof data.notes === "string" && data.notes) {
        await window.storage.set("settings:notes", data.notes);
        restoredExtras++;
      }
      if (Array.isArray(data.tileConfig) && data.tileConfig.length === 9) {
        await window.storage.set("settings:tileConfig", JSON.stringify(data.tileConfig));
        restoredExtras++;
      }
      if (Array.isArray(data.savedViews) && data.savedViews.length) {
        await window.storage.set("flugbuchSavedViews", JSON.stringify(data.savedViews));
        setSavedViewsRaw(data.savedViews);
        restoredExtras++;
      }
      const sorted = [...data.flights].sort((a,b)=>
        (parseInt((b.name||"").match(/\d+/)?.[0]||"0",10)) - (parseInt((a.name||"").match(/\d+/)?.[0]||"0",10)));
      // A freshly imported backup is, by definition, an up-to-date snapshot
      // — skip the next dirty-tracking pass (which would otherwise treat
      // this bulk restore as "unbacked-up changes") and clear the flag.
      suppressNextDirtyRef.current = true;
      setFlights(sorted);
      setBackupDirty(false);
      try { window.storage.set("settings:backupDirty", "0"); } catch {}
      // Erstellungs-Zeitpunkt DES BACKUPS selbst (nicht der Import-Zeitpunkt) —
      // ältere Backups ohne exportedAt fallen auf "jetzt" zurück.
      try { window.storage.set("settings:lastBackupAt", data.exportedAt || new Date().toISOString()); } catch {}
      setBackupMsg(`✓ ${data.flights.length} Flüge${restoredExtras?` + Service/Reisen-Daten`:""} wiederhergestellt.`);
    } catch (e) {
      setBackupMsg("Fehler beim Import: " + e.message);
    }
  }, []);

  // Separates, auf Anfrage erstelltes Backup nur für die Anleitung-Anhänge
  // (Fotos/PDFs) aus Ausrüstung ▸ Wartung — die werden im normalen Backup
  // bewusst ausgelassen (siehe exportBackup), da sie dessen Grösse sonst
  // stark aufblähen, obwohl sie sich seltener ändern als Flüge/Einstellungen.
  const exportMaintenanceFiles = useCallback(async () => {
    let filesData = {};
    try {
      const keys = await window.storage.list("");
      for (const k of (keys?.keys || [])) {
        if (k.startsWith("service:anleitung_file_")) {
          const r = await window.storage.get(k);
          if (r) { try { filesData[k] = JSON.parse(r.value); } catch {} }
        }
      }
    } catch (e) { console.error("Wartungs-Dateien-Backup: error collecting files:", e); }

    const count = Object.keys(filesData).length;
    if (!count) { setBackupMsg("Keine Wartungs-Dateien (Anleitung) vorhanden."); return; }

    const payload = { exportedAt: new Date().toISOString(), files: filesData };
    const json = JSON.stringify(payload, null, 0);
    const dateStamp = new Date().toISOString().slice(0,10);

    let blob, filename;
    try {
      if (typeof CompressionStream !== "undefined") {
        const gzStream = new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"));
        blob = await new Response(gzStream).blob();
        filename = `flugbuch-wartungsdateien-${dateStamp}.json.gz`;
      }
    } catch (e) { console.error("Wartungs-Dateien-Backup: gzip compression failed, falling back to plain JSON:", e); }
    if (!blob) {
      blob = new Blob([json], { type: "application/json" });
      filename = `flugbuch-wartungsdateien-${dateStamp}.json`;
    }

    if (navigator.share && navigator.canShare) {
      try {
        const file = new File([blob], filename, { type: blob.type || "application/octet-stream" });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file] });
          setBackupMsg(`✓ ${count} Wartungs-Datei(en) geteilt.`);
          return;
        }
      } catch (e) {
        if (e && e.name === "AbortError") { return; }
      }
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    setBackupMsg(`✓ ${count} Wartungs-Datei(en) gesichert.`);
  }, []);

  const importMaintenanceFiles = useCallback(async (file) => {
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const isGzip = bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
      let text;
      if (isGzip) {
        if (typeof DecompressionStream === "undefined") {
          throw new Error("Dieses gzip-komprimierte Backup kann auf diesem Browser nicht gelesen werden (Decompression Streams API fehlt).");
        }
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
        text = await new Response(stream).text();
      } else {
        text = new TextDecoder("utf-8").decode(bytes);
      }
      const data = JSON.parse(text);
      if (!data.files || typeof data.files !== "object") throw new Error("Ungültiges Wartungs-Dateien-Backup (kein 'files'-Objekt).");
      let restored = 0;
      for (const [key, value] of Object.entries(data.files)) {
        if (!key.startsWith("service:anleitung_file_")) continue; // Sicherheitsnetz gegen falsch zugeordnete Dateien
        await window.storage.set(key, JSON.stringify(value));
        restored++;
      }
      setBackupMsg(`✓ ${restored} Wartungs-Datei(en) wiederhergestellt.`);
    } catch (e) {
      setBackupMsg("Fehler beim Import: " + e.message);
    }
  }, []);

  // forcedName: optionaler Name statt der nächsten freien Nummer (z.B. der
  // IGC-Dateiname beim Anlegen mit IGC über showAddChoice) — die laufende
  // Nummer wird trotzdem berechnet, dient dann nur noch der Sortier-
  // Einordnung (sortiert nach der ersten Ziffernfolge im Namen). Gibt den
  // neu angelegten Flug zurück, damit showAddChoice ihn direkt an
  // attachIgcToFlight/attachGpxToFlight weiterreichen kann.
  const addNewFlight = useCallback(async (forcedName) => {
    // Next sequential number = max existing numeric name + 1
    const maxNr = flights.reduce((m,f)=>{
      const n = parseInt((f.name||"").match(/\d+/)?.[0]||"0",10);
      return n>m?n:m;
    }, 0);
    const newNr = maxNr + 1;
    const now = new Date();
    const dd = String(now.getDate()).padStart(2,"0");
    const mm = String(now.getMonth()+1).padStart(2,"0");
    const yyyy = String(now.getFullYear());
    const newFlight = {
      id: `manual_${newNr}_${Date.now()}`,
      name: forcedName || String(newNr),
      pdfOnly: false,
      date: `${dd}.${mm}.${yyyy}`,
      rawDate: `${dd}.${mm}.${yyyy}`,
      year: yyyy, month: mm,
      startTime: "", endTime: "",
      site: "", glider: "", pilot: "",
      comment: "", notes: "", rating: 0,
      durationStr: "", durationSec: 0,
      totalDist: 0, maxAlt: 0, startAlt: 0, endAlt: 0,
      startPt: null, endPt: null, track: [],
      customFields: { passagier:"", landung:"", typ:"Solo", typAuto:true },
    };
    await saveFlight(newFlight);
    setFlights(prev => [newFlight, ...prev].sort((a,b)=>
      (parseInt((b.name||"").match(/\d+/)?.[0]||"0",10)) - (parseInt((a.name||"").match(/\d+/)?.[0]||"0",10))));
    return newFlight;
  }, [flights, saveFlight]);

  const handleSaveFields = useCallback(async (defs) => {
    setCustomFieldDefs(defs); setShowFieldEditor(false);
    try { await window.storage.set("customFieldDefs", JSON.stringify(defs)); } catch {}
  }, []);

  const applyParsedData = useCallback(async (DATA) => {
    const existingNames = new Set(flights.map(f=>f.name||""));
    const newEntries = []; let updated = 0;
    const updatedFlights = flights.map(f => {
      const num = (f.name||"").match(/\d+/)?.[0];
      const p = num ? DATA[num] : null;
      if (!p) return f;
      updated++;
      const dm=(p.dur||"").match(/(\d+):(\d{2}):(\d{2})/);
      let durationSec;
      if (dm) durationSec = +dm[1]*3600 + +dm[2]*60 + +dm[3];
      else {
        const dm2=(p.dur||"").match(/(\d+):(\d{2})/);
        const dm3=(p.dur||"").match(/(\d+)\s*h\s*(\d+)\s*m/i);
        if (dm2) durationSec = +dm2[1]*3600 + +dm2[2]*60;
        else if (dm3) durationSec = +dm3[1]*3600 + +dm3[2]*60;
        else durationSec = f.durationSec;
      }
      return {
        ...f,
        pdfOnly: true,
        site: p.st || f.site,
        glider: p.ge || f.glider,
        notes: p.be || f.notes,
        startTime: f.startTime || p.sz || "",
        endTime:   f.endTime   || p.lz || "",
        durationStr: f.durationStr || p.dur || "",
        durationSec: f.durationSec || durationSec,
        maxAlt: f.maxAlt || +(p.hm||0),
        totalDist: f.totalDist || parseFloat(p.dk||0)||0,
        maxClimb: f.maxClimb || +(p.mst||0),
        startAlt: f.startAlt || +(p.msa||0),
        endAlt: f.endAlt || +(p.ml||0),
        startPt: f.startPt || (p.sLat&&p.sLon ? {lat:+p.sLat,lon:+p.sLon,gpsAlt:+(p.msa||0)} : null),
        endPt:   f.endPt   || (p.lLat&&p.lLon ? {lat:+p.lLat,lon:+p.lLon,gpsAlt:+(p.ml||0)}  : null),
        customFields: {
          ...(f.customFields||{}),
          passagier: p.pa || f.customFields?.passagier || "",
          landung: p.la || f.customFields?.landung || "",
          distKm: p.dk || "", kmh: p.kmh || "",
          hDiff: p.hd || "", hMax: p.hm || "", hGew: p.hg || "",
          maxSinken: p.ms || f.customFields?.maxSinken || "",
          maxSteigen: p.mst || f.customFields?.maxSteigen || "",
          typ: p.ty || f.customFields?.typ || "",
          msa: p.msa||"", ml: p.ml||"", dk: p.dk||"",
        }
      };
    });
    for (const [nr, p] of Object.entries(DATA)) {
      if (!existingNames.has(nr)) {
        const entry = createFlightFromPDF(nr, p);
        newEntries.push(entry);
      }
    }
    const toSave = [...newEntries, ...updatedFlights.filter(f => {
      const num = (f.name||"").match(/\d+/)?.[0];
      return num && DATA[num];
    })];
    setImportProgress({done:0, total:toSave.length});
    // Save all flights in parallel batches instead of one-at-a-time — with 1000+
    // flights, sequential awaits made the import take long enough that leaving
    // the page too early would lose whatever hadn't been written yet.
    const BATCH = 50;
    for (let i = 0; i < toSave.length; i += BATCH) {
      const batch = toSave.slice(i, i + BATCH);
      await Promise.all(batch.map(f => saveFlight(f)));
      setImportProgress({done: Math.min(i + BATCH, toSave.length), total: toSave.length});
    }
    setImportProgress(null);
    const allFlights = [...updatedFlights, ...newEntries]
      .sort((a,b)=>(parseInt((b.name||"").match(/\d+/)?.[0]||"0",10))-(parseInt((a.name||"").match(/\d+/)?.[0]||"0",10)));
    setFlights(allFlights);
    if (selected) { const u=allFlights.find(f=>f.id===selected.id); if(u){setSelected(u);setInlinePassagier(u.customFields?.passagier||"");} }
    setPdfResult({ matched: updated+newEntries.length, created: newEntries.length, total: Object.keys(DATA).length });
  }, [flights, selected, saveFlight]);

  // Was previously its own separate implementation (inline LV03 conversion,
  // its own column-index mapping, etc.) that had quietly drifted from the
  // Zellen (row-paste) import's parseSingleRow — e.g. the "sl" field read a
  // different column in each. Both now go through the exact same per-row
  // parser, so a CSV file and pasting the same rows by hand always produce
  // identical results, and any future fix only has to happen once.
  // Recognised header-name variants per field — matched case-insensitively
  // after trimming, so a CSV exported from a different app/spreadsheet with
  // its own column order and slightly different labels can still be read,
  // rather than requiring the exact 53-column layout this app's own
  // spreadsheet template uses.
  const FIELD_ALIASES = {
    nr: ["nr", "nr.", "nummer", "flug", "flug nr", "flugnummer", "#", "flight", "flight nr"],
    datum: ["datum", "date"],
    startzeit: ["startzeit", "start", "abflug", "start time", "zeit start", "starttime"],
    startplatz: ["startplatz", "startort", "start ort", "ort start", "site", "launch", "takeoff"],
    startlat: ["start lat", "startlat", "start latitude", "s-lat", "slat"],
    startlon: ["start lon", "startlon", "start longitude", "s-lon", "slon"],
    landezeit: ["landezeit", "landung zeit", "ankunft", "land time", "zeit landung", "landtime", "endtime", "end time"],
    landeplatz: ["landeplatz", "landung", "landort", "land ort", "ort landung", "landing"],
    landlat: ["land lat", "landlat", "l-lat", "llat"],
    landlon: ["land lon", "landlon", "l-lon", "llon"],
    dauer: ["dauer", "duration", "flugzeit", "flight time"],
    distanz: ["distanz", "distance", "km", "strecke"],
    kmh: ["km/h", "kmh", "geschwindigkeit", "speed", "ø speed", "avg speed"],
    hdiff: ["h.diff", "hdiff", "höhendifferenz", "h diff", "altitude diff"],
    maxsteigen: ["max.steigen", "maxsteigen", "steigen", "climb", "max climb"],
    maxsinken: ["max.sinken", "maxsinken", "sinken", "sink", "max sink"],
    hmax: ["h.max", "hmax", "max höhe", "maxhöhe", "höhe max", "max altitude", "max alt"],
    hgew: ["h.gew", "hgew", "höhengewinn", "gewinn", "altitude gain"],
    geraet: ["gerät", "geraet", "schirm", "glider", "wing"],
    passagier: ["passagier", "passenger", "biplace", "passagiere"],
    bemerkung: ["bemerkung", "notiz", "notizen", "comment", "comments", "remarks", "notes"],
    typ: ["typ", "type", "schirmtyp", "kategorie", "category"],
  };
  // Given a header row's cells, returns { fieldKey: columnIndex } for every
  // recognised column, or null if too few fields were recognised to be
  // confident this is actually a header row (vs. a data row that happens
  // to start with text).
  const detectHeaderMapping = (headerCols) => {
    const mapping = {};
    headerCols.forEach((cell, idx) => {
      const norm = String(cell||"").trim().toLowerCase();
      if (!norm) return;
      for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
        if (mapping[field] !== undefined) continue; // first match wins
        if (aliases.includes(norm)) { mapping[field] = idx; break; }
      }
    });
    // Require at least a date and one location field to trust this as a
    // real header — otherwise a data row with an unlucky text-only first
    // cell could be misread as a header and silently drop a flight.
    if (mapping.datum === undefined) return null;
    if (mapping.startplatz === undefined && mapping.landeplatz === undefined) return null;
    return mapping;
  };
  // Extracts one row's data using a previously detected header mapping,
  // in the same { d, sz, lz, st, la, ... } shape parseSingleRow produces,
  // so both feed into the exact same downstream flight-creation code.
  const parseRowWithMapping = (cols, mapping) => {
    const get = key => mapping[key] !== undefined ? (cols[mapping[key]]||"").trim() : "";
    const s = coordsToWgs84(get("startlat"), get("startlon"));
    const l = coordsToWgs84(get("landlat"), get("landlon"));
    return {
      d: get("datum"), sz: get("startzeit"), lz: get("landezeit"),
      st: get("startplatz"), la: get("landeplatz"),
      sLat: s.lat, sLon: s.lon, lLat: l.lat, lLon: l.lon,
      dur: get("dauer"), dk: get("distanz"), kmh: get("kmh"), hd: get("hdiff"),
      msa: get("maxsteigen"), ml: get("maxsinken"), hm: get("hmax"), hg: get("hgew"),
      ge: get("geraet"), pa: get("passagier"), be: get("bemerkung"), ty: get("typ"),
      _nr: get("nr"),
    };
  };

  const parseCSV = (text) => {
    const lines = text.split(/\r?\n/).filter(l => l.trim());
    const results = {};
    // Defensive cleanup for a cell that accidentally contains trailing
    // coordinates along with the place name (e.g. "Fiesch, 46.234, 8.123") —
    // kept from the old implementation since real-world pasted data has hit
    // this before; parseSingleRow itself doesn't need this for its normal
    // (clean) inputs, so it's applied only here as a light post-process.
    const cleanLoc = s => { const m=String(s||"").match(/,\s*[-]?\d/); return m?s.slice(0,m.index).trim().replace(/,+$/,"").trim():String(s||"").trim(); };

    // Try header-based mapping first, using whichever separator the first
    // line actually uses (comma is the common case for a real CSV file).
    let headerMapping = null, dataLines = lines, autoNr = 1;
    if (lines.length > 1) {
      const firstCols = splitCsvLine(lines[0]);
      headerMapping = detectHeaderMapping(firstCols);
      if (headerMapping) dataLines = lines.slice(1);
    }

    if (headerMapping) {
      for (const line of dataLines) {
        const cols = splitCsvLine(line).map(c => (c||"").trim().replace(/^"+|"+$/g, ""));
        const p = parseRowWithMapping(cols, headerMapping);
        if (!p.d) continue;
        const nr = p._nr && /^\d+$/.test(p._nr) ? p._nr : String(autoNr);
        autoNr = Math.max(autoNr, +nr + 1);
        results[nr] = { ...p, st: cleanLoc(p.st), la: cleanLoc(p.la) };
      }
      if (Object.keys(results).length) return results;
      // Fell through to no usable rows despite a detected header — try the
      // fixed-position fallback below rather than returning nothing.
    }

    // Fixed-position fallback (this app's own 25-/53-column spreadsheet
    // layout), used whenever no confident header mapping was found above.
    for (const line of lines) {
      let p;
      try { p = parseSingleRow(line); } catch { continue; }
      const nr = (p._nr||"").trim();
      if (!nr || !/^\d+$/.test(nr)) continue;
      if (!p.d) continue;
      results[nr] = { ...p, st: cleanLoc(p.st), la: cleanLoc(p.la) };
    }
    return results;
  };

  const importPDFFile = useCallback(async (file) => {
    if (!file) return;
    setPdfDragOver(false);
    if (file.name.toLowerCase().endsWith(".csv")) {
      setPdfResult({ loading: true });
      try {
        const text = await file.text();
        const parsed = parseCSV(text);
        if (Object.keys(parsed).length===0) { setPdfResult({error:"Keine Flüge in CSV erkannt"}); return; }
        await applyParsedData(parsed);
      } catch(e) { setPdfResult({error:"CSV Fehler: "+e.message}); }
    } else {
      setPdfResult({error:"PDF-Import wird aktuell nicht unterstützt. Bitte CSV-Datei verwenden."});
    }
  }, [applyParsedData]);

  const doImport = useCallback(async (igcFiles) => {
    if (!igcFiles.length) return;
    setImporting(true); setImportProgress({done:0,total:igcFiles.length});
    const toImport = []; const dups = [];
    // Only treat a file as a duplicate if the matching flight already has a
    // REAL GPS track (track.length > 1) — a flight that merely exists (e.g.
    // imported from CSV with no track yet) should not block a fresh IGC import.
    const flightsWithTrack = new Map(
      flights.filter(f => f.track && f.track.length > 1).map(f => [f.name||"", f])
    );
    for (const file of igcFiles) {
      const baseName = file.name.replace(/\.igc$/i,"");
      if (flightsWithTrack.has(baseName)) dups.push(file);
      else toImport.push(file);
    }
    if (dups.length) { setPendingDups({confirmed:[...toImport],ask:dups}); setDupWarning(dups.map(f=>f.name).join(", ")); setImporting(false); setImportProgress(null); return; }
    await processIGCFiles(toImport);
  }, [flights]);

  // Applies parsed IGC data onto an existing flight (shared by both the
  // filename-match and the date-match paths, so they stay in sync).
  const attachIgcToFlight = useCallback(async (existing, track, date, pilot, glider, passagier, igcData) => {
    const cf = { ...(existing.customFields||{}) };
    if (!(cf.hGew||"").trim() && !isNaN(igcData.totalGain)) cf.hGew = String(igcData.totalGain);
    if (!(cf.passagier||"").trim() && passagier) cf.passagier = passagier;
    if (igcData.hDiff) cf.hDiff = String(igcData.hDiff);
    if (!(cf.maxSteigen||"").trim() && igcData.maxClimb) cf.maxSteigen = String(igcData.maxClimb);
    if (!(cf.maxSinken||"").trim() && igcData.maxSinkRate) cf.maxSinken = String(igcData.maxSinkRate);
    if (!(cf.distKm||"").trim() && igcData.distEstimate) cf.distKm = String(igcData.distEstimate);
    if (!(cf.routenTyp||"").trim() && igcData.routeType) cf.routenTyp = igcData.routeType;
    const effDurationSec = igcData.durationSec || existing.durationSec;
    if (!(cf.kmh||"").trim() && parseFloat(cf.distKm) > 0 && effDurationSec > 0) {
      cf.kmh = (parseFloat(cf.distKm) / (effDurationSec / 3600)).toFixed(1);
    }
    // Startplatz/Landung: suggest the name of whichever already-known place
    // (from any other flight) is nearest this IGC's actual start/landing
    // coordinates, but only within 5km — see nearbyKnownPlaceName above.
    // Left blank (never guessed) beyond that, e.g. for a genuinely new site.
    if (!(existing.site||"").trim() && igcData.startPt) {
      const suggested = nearbyKnownPlaceName(igcData.startPt, flights, f=>f.site, f=>f.startPt);
      if (suggested) existing = { ...existing, site: suggested };
    }
    if (!(cf.landung||"").trim() && igcData.endPt) {
      const suggested = nearbyKnownPlaceName(igcData.endPt, flights, f=>f.customFields?.landung, f=>f.endPt);
      if (suggested) cf.landung = suggested;
    }
    const updated = {
      ...existing, track, customFields: cf,
      pilot: (existing.pilot||"").trim() ? existing.pilot : (pilot||existing.pilot),
      glider: (existing.glider||"").trim() ? existing.glider : (glider||existing.glider),
      maxAlt: existing.maxAlt || igcData.maxAlt,
      minAlt: existing.minAlt || igcData.minAlt,
      startPt: existing.startPt || igcData.startPt,
      endPt: existing.endPt || igcData.endPt,
      startAlt: existing.startAlt || igcData.startAlt,
      endAlt: existing.endAlt || igcData.endAlt,
      durationSec: igcData.durationSec || existing.durationSec,
      durationStr: igcData.durationStr || existing.durationStr,
      startTime: (existing.startTime||"").trim() ? existing.startTime : igcData.startTime,
      endTime: (existing.endTime||"").trim() ? existing.endTime : igcData.endTime,
      routePts: existing.routePts || igcData.routePath,
    };
    await saveFlight(updated);
    setFlights(prev=>prev.map(f=>f.id===updated.id?updated:f));
    if (selected?.id===updated.id) setSelected(updated);
    return updated;
  }, [selected, saveFlight, flights]);

  const processIGCFiles = useCallback(async (igcFiles) => {
    setImporting(true); setImportProgress({done:0,total:igcFiles.length});
    const newFlights = [];
    let updatedCount = 0;
    const dateAmbiguous = [];
    for (let i=0; i<igcFiles.length; i++) {
      const file = igcFiles[i];
      const text = await file.text();
      const { track, date, pilot, glider, passagier, tzOffsetHours } = parseIGC(text);
      const igcData = analyzeIGC(track, tzOffsetHours, date);
      const baseName = file.name.replace(/\.igc$/i,"");
      const existing = flights.find(f=>f.name===baseName);
      // Parse date
      const dateParts = date.split(".");
      let yr="", mo="", dateStr=date;
      if(dateParts.length===3){yr=dateParts[2];mo=dateParts[1];dateStr=date;}
      if (existing) {
        // Re-importing only ever updated the raw track before, so any
        // igcData-derived field that was empty (like H.Gew. after being
        // cleared) never got a chance to be recalculated. Now it fills in
        // anything currently blank, without touching values that are
        // already set (manually or from a previous import).
        await attachIgcToFlight(existing, track, date, pilot, glider, passagier, igcData);
        updatedCount++;
      } else {
        // No filename match — try matching by date instead, but only
        // against flights that don't already have a real track (a flight
        // that's already got GPS data from a previous import shouldn't be
        // silently overwritten just because the date happens to match).
        const dateCandidates = flights.filter(f => f.date===dateStr && (!f.track || f.track.length<=1));
        if (dateCandidates.length === 1) {
          await attachIgcToFlight(dateCandidates[0], track, date, pilot, glider, passagier, igcData);
          updatedCount++;
        } else if (dateCandidates.length > 1) {
          // Ambiguous — don't guess. Resolved via a picker after this loop.
          dateAmbiguous.push({ file, date: dateStr, track, pilot, glider, passagier, igcData, candidates: dateCandidates });
        } else {
          const newF = { id:`igc_${baseName}_${Date.now()}`, name:baseName, pdfOnly:false,
            date:dateStr, rawDate:date, year:yr, month:mo, pilot:pilot||"",
            site: nearbyKnownPlaceName(igcData.startPt, flights, f=>f.site, f=>f.startPt),
            glider:glider||"",
            startTime:"", endTime:"", comment:"", rating:0, notes:"",
            customFields:{passagier:passagier||"",
              landung: nearbyKnownPlaceName(igcData.endPt, flights, f=>f.customFields?.landung, f=>f.endPt),
              hGew: igcData.totalGain ? String(igcData.totalGain) : "",
              hDiff: igcData.hDiff ? String(igcData.hDiff) : "",
              maxSteigen: igcData.maxClimb ? String(igcData.maxClimb) : "",
              maxSinken: igcData.maxSinkRate ? String(igcData.maxSinkRate) : "",
              distKm: igcData.distEstimate ? String(igcData.distEstimate) : "",
              routenTyp: igcData.routeType || "",
              kmh: (igcData.distEstimate > 0 && igcData.durationSec > 0) ? (igcData.distEstimate / (igcData.durationSec / 3600)).toFixed(1) : ""},
            ...igcData, track, startPt:igcData.startPt, endPt:igcData.endPt, routePts:igcData.routePath };
          await saveFlight(newF);
          newFlights.push(newF);
        }
      }
      setImportProgress({done:i+1,total:igcFiles.length});
    }
    if (newFlights.length) setFlights(prev=>[...newFlights,...prev].sort((a,b)=>(parseInt((b.name||"").match(/\d+/)?.[0]||"0",10))-(parseInt((a.name||"").match(/\d+/)?.[0]||"0",10))));
    if (dateAmbiguous.length) setPendingDateAmbiguous(dateAmbiguous);
    setIgcResult({ created: newFlights.length, updated: updatedCount, total: igcFiles.length, deferred: dateAmbiguous.length });
    setTimeout(() => setIgcResult(null), 6000);
    setImporting(false); setImportProgress(null);
  }, [flights, selected, saveFlight, attachIgcToFlight]);

  const importIGCFiles = useCallback(async (files) => {
    const igc = files.filter(f=>f.name.toLowerCase().endsWith(".igc"));
    if (!igc.length) return;
    await doImport(igc);
  }, [doImport]);

  // Attaches a parsed Hike-GPX track onto an existing flight — additive
  // only (never overwrites an existing hikeTrack, matching how IGC import
  // never overwrites an existing real track without explicit confirmation).
  const attachGpxToFlight = useCallback(async (existing, points, gpxName) => {
    const cf = { ...(existing.customFields||{}) };
    if (!cf.hikeStartpunkt && points.length) {
      // "lat, lon" — same format HikeStartFields already recognizes and
      // auto-fetches Starthöhe from, so setting this here is all that's
      // needed to also get the elevation filled in automatically.
      cf.hikeStartpunkt = `${points[0].lat.toFixed(5)}, ${points[0].lon.toFixed(5)}`;
    }
    // Many hiking apps (Komoot, Outdooractive, SwitzerlandMobility etc.)
    // embed the route's own name in the GPX <name> tag, often already
    // naming the place — used as an initial Ort suggestion instead of
    // unreliable automated reverse-geocoding; still freely editable.
    if (!cf.hikeOrt && gpxName) cf.hikeOrt = gpxName;
    const updated = { ...existing, hikeTrack: points, customFields: cf };
    await saveFlight(updated);
    setFlights(prev=>prev.map(f=>f.id===updated.id?updated:f));
    if (selected?.id===updated.id) setSelected(updated);
    return updated;
  }, [selected, saveFlight]);

  // Bestätigung der ➕-Nachfrage (showAddChoice): legt den Flug mit der
  // gewählten Kombination aus optionaler IGC- und optionaler GPX-Datei an.
  // Reihenfolge wichtig: zuerst addNewFlight (leerer Flug mit passendem
  // Namen), dann — falls IGC gewählt — dessen echtes Datum übernehmen
  // (addNewFlight setzt sonst "heute"), erst danach attachIgcToFlight/
  // attachGpxToFlight, und zwar jeweils mit dem von der vorherigen
  // Funktion zurückgegebenen (bereits angereicherten) Flug-Objekt als
  // Basis — sonst würde z.B. attachGpxToFlight mit dem alten, noch
  // IGC-losen Stand als "existing" die gerade von attachIgcToFlight
  // gespeicherten Felder wieder überschreiben.
  const confirmAddFlight = useCallback(async () => {
    setAddChoiceBusy(true);
    try {
      let igcParsed = null;
      if (addChoiceIgc) {
        try {
          const text = await addChoiceIgc.file.text();
          const { track, date, pilot, glider, passagier, tzOffsetHours } = parseIGC(text);
          const igcData = analyzeIGC(track, tzOffsetHours, date);
          igcParsed = { track, date, pilot, glider, passagier, igcData, baseName: addChoiceIgc.file.name.replace(/\.igc$/i, "") };
        } catch (e) { console.error("Neuer Flug: IGC konnte nicht gelesen werden:", e); }
      }
      let gpxParsed = null;
      if (addChoiceGpx) {
        try {
          const text = await addChoiceGpx.file.text();
          const { points, name } = parseGpxTrack(text);
          let dateStr = null;
          const rawFirstTime = text.match(/<trkpt[^>]*>[\s\S]*?<time>([^<]+)<\/time>/i);
          if (rawFirstTime) {
            const d = new Date(rawFirstTime[1]);
            if (!isNaN(d.getTime())) dateStr = `${String(d.getUTCDate()).padStart(2,"0")}.${String(d.getUTCMonth()+1).padStart(2,"0")}.${d.getUTCFullYear()}`;
          }
          gpxParsed = { points, name, dateStr };
        } catch (e) { console.error("Neuer Flug: GPX konnte nicht gelesen werden:", e); }
      }

      // Name = IGC-Dateiname, falls noch nicht vergeben, sonst nächste
      // freie Nummer (addNewFlight übernimmt das ohne forcedName).
      const nameTaken = igcParsed && flights.some(f => f.name === igcParsed.baseName);
      const forcedName = igcParsed && !nameTaken ? igcParsed.baseName : null;
      let newFlight = await addNewFlight(forcedName);

      // Datum: mit IGC immer dessen eigenes Datum (addNewFlight setzt
      // sonst "heute"); ohne IGC aber mit GPX das Datum aus deren erstem
      // Zeitstempel, falls vorhanden.
      const dateStr = igcParsed ? igcParsed.date : (gpxParsed?.dateStr || null);
      if (dateStr) {
        const parts = dateStr.split(".");
        if (parts.length === 3) {
          newFlight = { ...newFlight, date: dateStr, rawDate: dateStr, year: parts[2], month: parts[1] };
          await saveFlight(newFlight);
          setFlights(prev => prev.map(f => f.id === newFlight.id ? newFlight : f));
        }
      }

      if (igcParsed) {
        newFlight = (await attachIgcToFlight(newFlight, igcParsed.track, igcParsed.date, igcParsed.pilot, igcParsed.glider, igcParsed.passagier, igcParsed.igcData)) || newFlight;
      }

      if (gpxParsed) {
        if (gpxParsed.points.length) {
          newFlight = (await attachGpxToFlight(newFlight, gpxParsed.points, gpxParsed.name)) || newFlight;
        } else {
          setGpxResult({ attached: 0, total: 1, deferred: 0, noMatch: [addChoiceGpx.file.name + " (keine lesbaren Trackpunkte)"] });
          setTimeout(() => setGpxResult(null), 6000);
        }
      }
    } finally {
      setAddChoiceBusy(false);
      setShowAddChoice(false);
      setAddChoiceIgc(null);
      setAddChoiceGpx(null);
    }
  }, [addChoiceIgc, addChoiceGpx, flights, addNewFlight, attachIgcToFlight, attachGpxToFlight, saveFlight]);

  const processGpxFiles = useCallback(async (gpxFiles) => {
    setImportingGpx(true);
    let attached = 0;
    const dateAmbiguous = [];
    const pendingManual = [];
    const noMatch = [];
    for (const file of gpxFiles) {
      const text = await file.text();
      const { points, name } = parseGpxTrack(text);
      if (!points.length) { noMatch.push(file.name); continue; }
      // Date comes from the first trackpoint's own timestamp if present;
      // GPX time is UTC same as IGC, but a Hike-GPX rarely has an exact
      // matching Startzeit anyway, so only the date is used for matching.
      const firstWithDate = points.find(p => p.timeSec != null);
      let dateStr = null;
      const rawFirstTime = text.match(/<trkpt[^>]*>[\s\S]*?<time>([^<]+)<\/time>/i);
      if (rawFirstTime) {
        const d = new Date(rawFirstTime[1]);
        if (!isNaN(d.getTime())) {
          dateStr = `${String(d.getUTCDate()).padStart(2,"0")}.${String(d.getUTCMonth()+1).padStart(2,"0")}.${d.getUTCFullYear()}`;
        }
      }
      if (!dateStr) { pendingManual.push({ file, points, name }); continue; }
      const candidates = flights.filter(f => f.date === dateStr);
      if (candidates.length === 1) {
        await attachGpxToFlight(candidates[0], points, name);
        attached++;
      } else if (candidates.length > 1) {
        dateAmbiguous.push({ file, date: dateStr, points, name, candidates });
      } else {
        // Kein Flug an diesem Datum — früher hier einfach verworfen
        // (nur in der Sammelmeldung erwähnt). Jetzt wie der "kein
        // Zeitstempel"-Fall über GpxManualMatchResolver lösbar: manuell
        // einem Flug zuordnen oder direkt einen neuen damit anlegen.
        pendingManual.push({ file, points, name, date: dateStr });
      }
    }
    if (dateAmbiguous.length) setPendingGpxAmbiguous(dateAmbiguous);
    if (pendingManual.length) setPendingGpxManual(pendingManual);
    setGpxResult({ attached, total: gpxFiles.length, deferred: dateAmbiguous.length+pendingManual.length, noMatch });
    setTimeout(() => setGpxResult(null), 6000);
    setImportingGpx(false);
  }, [flights, attachGpxToFlight]);

  const importGpxFiles = useCallback(async (files) => {
    const gpx = files.filter(f=>f.name.toLowerCase().endsWith(".gpx"));
    if (!gpx.length) return;
    // If one or more flights are currently marked (Auswahl), attach
    // directly to all of them instead of trying to auto-match by date —
    // sidesteps the whole "GPX has no timestamp" problem entirely, since
    // the target flight(s) are already explicit. Also covers several
    // flights sharing the exact same hike route (e.g. a group hike).
    if (selectMode && selectedIds.size >= 1) {
      const targets = flights.filter(f => selectedIds.has(f.id));
      if (targets.length) {
        setImportingGpx(true);
        let attached = 0;
        for (const file of gpx) {
          const text = await file.text();
          const { points, name } = parseGpxTrack(text);
          if (points.length) {
            for (const target of targets) await attachGpxToFlight(target, points, name);
            attached++;
          }
        }
        setGpxResult({ attached, total: gpx.length, deferred: 0, noMatch: attached<gpx.length ? [`${gpx.length-attached} Datei(en) ohne lesbare Trackpunkte`] : [] });
        setTimeout(() => setGpxResult(null), 6000);
        setImportingGpx(false);
        return;
      }
    }
    await processGpxFiles(gpx);
  }, [processGpxFiles, selectMode, selectedIds, flights, attachGpxToFlight]);


  const saveEdit = useCallback(async () => {
    if (!selected) return;
    const updated = { ...selected, ...editData,
      customFields: { ...(selected.customFields||{}), ...(editData.customFields||{}) } };
    await saveFlight(updated);
    setFlights(prev=>prev.map(f=>f.id===updated.id?updated:f));
    setSelected(updated); setView("detail");
  }, [selected, editData, saveFlight]);

  // Grouped flights
  const filteredFlights = matchFlights(flightsWithRanks, filterText);
  const parseDurForList = s => { if(!s)return 0; const a=s.match(/(\d+):(\d{2}):(\d{2})/); if(a)return+a[1]*3600+ +a[2]*60+ +a[3]; const b=s.match(/(\d+):(\d{2})/); if(b)return+b[1]*60+ +b[2]; const c=s.match(/(\d+)h\s*(\d+)m/); if(c)return+c[1]*3600+ +c[2]*60; return 0; };
  const getDurFlight = f => f.durationSec || parseDurForList(f.durationStr);
  const longestId = flights.length ? flights.reduce((a,b)=>getDurFlight(a)>getDurFlight(b)?a:b).id : null;

  const reiseLabels = useMemo(() => computeReiseLabels(flights, reisenNames), [flights, reisenNames]);
  const enrichedSelected = selected ? (flightsWithRanks.find(f=>f.id===selected.id) || selected) : null;

  if (view==="worldmap") return <WorldMapView flights={filteredFlights} selectedIds={selectedIds} onBack={()=>setView("list")}
    onOpenFlight={f=>{setSelected(f);setInlinePassagier(f.customFields?.passagier||"");setDetailReturnView("worldmap");setView("detail");}} />;

  // ── DETAIL VIEW ─────────────────────────────────────────────────────────
  if (view==="detail" && selected && isWide) {
    return (
      <div style={{display:"flex",height:"100vh",overflow:"hidden",background:"#040e20"}}>
        <SidebarList flights={filterText.trim() ? filteredFlights : flights} selectedId={selected.id} longestId={longestId}
          onSelect={f=>{setSelected(f);setInlinePassagier(f.customFields?.passagier||"");}} />
        <div style={{flex:1,minWidth:0,height:"100vh",overflowY:"auto"}}>
          <DetailContent fl={enrichedSelected} flights={flightsWithRanks} navFlights={filterText.trim() ? filteredFlights : flightsWithRanks} customFieldDefs={customFieldDefs}
            setFlights={setFlights} setSelected={setSelected} setView={setView}
            setInlinePassagier={setInlinePassagier} setEditData={setEditData}
            saveFlight={saveFlight} showFieldEditor={showFieldEditor} setShowFieldEditor={setShowFieldEditor}
            handleSaveFields={handleSaveFields} confirmDelete={confirmDelete} setConfirmDelete={setConfirmDelete}
            returnTo={returnTo} detailReturnView={detailReturnView}
            hideBackButton={true} isWide={true} />
        </div>
      </div>
    );
  }
  if (view==="detail" && selected) {
    return <DetailContent fl={enrichedSelected} flights={flightsWithRanks} navFlights={filterText.trim() ? filteredFlights : flightsWithRanks} customFieldDefs={customFieldDefs}
      setFlights={setFlights} setSelected={setSelected} setView={setView}
      setInlinePassagier={setInlinePassagier} setEditData={setEditData}
      saveFlight={saveFlight} showFieldEditor={showFieldEditor} setShowFieldEditor={setShowFieldEditor}
      handleSaveFields={handleSaveFields} confirmDelete={confirmDelete} setConfirmDelete={setConfirmDelete}
      returnTo={returnTo} detailReturnView={detailReturnView}
      isWide={isWide} />;
  }

  // ── EDIT VIEW ────────────────────────────────────────────────────────────
  if (view==="edit" && selected) {
    const fl = selected;
    const manualFields = customFieldDefs.filter(d=>!d.formula);
    return (
      <div style={{maxWidth:480,margin:"0 auto",padding:"0 0 32px"}}>
        <div style={{display:"flex",alignItems:"center",gap:12,padding:"calc(16px + env(safe-area-inset-top, 0px)) 16px 12px"}}>
          <button onClick={()=>setView("detail")} style={{background:"none",border:"none",color:"#7dd3fc",fontSize:22,cursor:"pointer"}}>←</button>
          <span style={{fontWeight:800,fontSize:17}}>{fl.name} bearbeiten</span>
        </div>
        <div style={{padding:"0 16px"}}>
          {[["Name / Titel",editData.name||"","name"],["Startplatz",editData.site||"","site"],
            ["Landeplatz",editData.customFields?.landung||"","landung"],["Schirm",editData.glider||"","glider"]].map(([l,v,k])=>(
            <div key={k} style={{marginBottom:12}}>
              <div style={{fontSize:11,color:"rgba(232,244,253,0.4)",marginBottom:4}}>{l}</div>
              <input value={v} onChange={e=>{
                if(k==="landung") setEditData(d=>({...d,customFields:{...(d.customFields||{}),landung:e.target.value}}));
                else setEditData(d=>({...d,[k]:e.target.value}));
              }}
                style={{width:"100%",background:"rgba(255,255,255,0.07)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px 13px",color:"#e8f4fd",fontSize:14,boxSizing:"border-box"}} />
            </div>
          ))}
          <div style={{marginBottom:12}}>
            <div style={{fontSize:11,color:"rgba(232,244,253,0.4)",marginBottom:6}}>Bewertung</div>
            <div style={{display:"flex",gap:6}}>
              {[1,2,3,4,5].map(s=>(
                <button key={s} onClick={()=>setEditData(d=>({...d,rating:(d.rating||0)===s?0:s}))}
                  style={{fontSize:22,background:"none",border:"none",cursor:"pointer",color:s<=(editData.rating||0)?"#f59e0b":"rgba(232,244,253,0.2)"}}>★</button>
              ))}
            </div>
          </div>
          <div style={{marginBottom:16}}>
            <div style={{fontSize:11,color:"rgba(232,244,253,0.4)",marginBottom:4}}>Notizen</div>
            <textarea value={editData.notes||""} onChange={e=>setEditData(d=>({...d,notes:e.target.value}))} rows={2}
              style={{width:"100%",background:"rgba(255,255,255,0.07)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px 13px",color:"#e8f4fd",fontSize:13,resize:"vertical",boxSizing:"border-box"}} />
          </div>
          {manualFields.filter(f=>f.id!=="passagier").length>0&&manualFields.filter(f=>f.id!=="passagier").map(f=>(
            <div key={f.id} style={{marginBottom:12}}>
              <div style={{fontSize:11,color:"rgba(232,244,253,0.4)",marginBottom:4}}>{f.name}</div>
              <input value={editData.customFields?.[f.id]||""} onChange={e=>setEditData(d=>({...d,customFields:{...(d.customFields||{}),[f.id]:e.target.value}}))} type={f.type==="number"?"number":f.type==="date"?"date":"text"}
                style={{width:"100%",background:"rgba(255,255,255,0.07)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px 13px",color:"#e8f4fd",fontSize:14,boxSizing:"border-box"}} />
            </div>
          ))}
          <button onClick={()=>setShowFieldEditor(true)} style={{width:"100%",background:"rgba(139,92,246,0.1)",color:"#c4b5fd",border:"1px solid rgba(139,92,246,0.22)",borderRadius:12,padding:12,fontSize:13,fontWeight:600,cursor:"pointer",marginBottom:14}}>
            ⚙️ Felder verwalten
          </button>
          <button onClick={saveEdit} style={{width:"100%",background:"linear-gradient(135deg,#0ea5e9,#0284c7)",color:"#fff",border:"none",borderRadius:13,padding:14,fontSize:15,fontWeight:800,cursor:"pointer"}}>Speichern</button>
        </div>
        {showFieldEditor&&<FieldEditor customFieldDefs={customFieldDefs} onSave={handleSaveFields} onClose={()=>setShowFieldEditor(false)} />}
      </div>
    );
  }

  // Klappmenü-Kacheln: feste Höhe (40px), Breite füllt ihre Grid-Spalte aus
  // (rechteckig statt quadratisch) — iPhone 4 Spalten/2 Reihen, iPad/Mac 7
  // Spalten/1 Reihe (siehe gridTemplateColumns weiter unten).
  const flyoutTileStyle = (active, color) => ({
    width:"100%", height:40,
    display:"flex", alignItems:"center", justifyContent:"center",
    background: active ? "rgba(14,165,233,0.18)" : "rgba(255,255,255,0.05)",
    border: active ? "1px solid rgba(14,165,233,0.5)" : "1px solid rgba(255,255,255,0.1)",
    borderRadius:10, color: color || "#fff", fontSize:20, cursor:"pointer",
  });

  // ── LIST VIEW ─────────────────────────────────────────────────────────────
  return (
    <div style={{maxWidth:isWide?1400:480,margin:"0 auto",minHeight:"100vh",background:"#040e20",color:"#e8f4fd",fontFamily:"-apple-system,BlinkMacSystemFont,sans-serif"}}>
      <input ref={fileRef} type="file" accept=".igc" multiple style={{display:"none"}} onChange={e=>importIGCFiles(Array.from(e.target.files))} />
      <input ref={pdfFileRef} type="file" accept=".pdf,.csv" style={{display:"none"}} onChange={e=>e.target.files[0]&&importPDFFile(e.target.files[0])} />

      {/* Header: statt fester Icon-Reihen jetzt ein antippbarer Titel, der
          das Klappmenü mit allen Kacheln öffnet (siehe flyoutOpen weiter
          unten) — ausgewählte Kacheln bleiben als angeheftete Icons rechts
          im Header sichtbar, auch mehrere gleichzeitig. Tippen auf
          irgendeine davon schliesst alle wieder (closeAllPinned). 🏠/➕/🌎
          lösen stattdessen sofort ihre Aktion aus und heften nichts an. */}
      <div ref={titleBarRef} style={{position:"sticky",top:0,zIndex:10,background:"#040e20"}}>
      <div style={{background:"rgba(255,255,255,0.03)",borderBottom:"1px solid rgba(255,255,255,0.06)",padding:"calc(28px + env(safe-area-inset-top, 0px)) 16px 12px",display:"flex",alignItems:"center",justifyContent:"space-between",backdropFilter:"blur(10px)"}}>
        <div style={{display:"flex",gap:6,flexShrink:0}}>
          <button onClick={goHome} title="Zur Startseite"
            style={{background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,width:32,height:32,display:"flex",alignItems:"center",justifyContent:"center",fontSize:15,color:"rgba(232,244,253,0.8)",cursor:"pointer",flexShrink:0}}>
            🏠
          </button>
          {listReturnTo && (
            <button onClick={()=>{ try{localStorage.setItem("fb_explicitHome","1");}catch(e){} window.location.href = listReturnTo; }} title="Zurück zu Statistik"
              style={{background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,width:32,height:32,display:"flex",alignItems:"center",justifyContent:"center",fontSize:15,color:"rgba(232,244,253,0.8)",cursor:"pointer",flexShrink:0}}>
              📊
            </button>
          )}
        </div>
        <div onClick={()=>setFlyoutOpen(o=>!o)} style={{display:"flex",alignItems:"center",gap:5,cursor:"pointer",flex:1,justifyContent:"center"}}>
          <span style={{fontWeight:900,fontSize:18,letterSpacing:-0.5}}>
            ✈️ Flugbuch
          </span>
          <span style={{fontSize:11,color:"rgba(232,244,253,0.4)"}}>{flyoutOpen?"▴":"▾"}</span>
        </div>
        <div style={{display:"flex",flexWrap:"wrap",gap:6,alignItems:"center",justifyContent:"flex-end",flexShrink:0,minWidth:32}}>
          {!(showViewsMenu||showImportMenu||showBackupMenu||selectMode||searchRowOpen) && (
            <>
              <button onClick={()=>window.location.href="statistik.html"} title="Statistik"
                style={{background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,width:32,height:32,display:"flex",alignItems:"center",justifyContent:"center",fontSize:15,color:"rgba(232,244,253,0.8)",cursor:"pointer",flexShrink:0}}>
                📊
              </button>
              <button onClick={()=>window.location.href="ausruestung.html"} title="Ausrüstung"
                style={{background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,width:32,height:32,display:"flex",alignItems:"center",justifyContent:"center",fontSize:15,color:"rgba(232,244,253,0.8)",cursor:"pointer",flexShrink:0}}>
                🎒
              </button>
              <button onClick={()=>window.location.href="reisen.html"} title="Reisen"
                style={{background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,width:32,height:32,display:"flex",alignItems:"center",justifyContent:"center",fontSize:15,color:"rgba(232,244,253,0.8)",cursor:"pointer",flexShrink:0}}>
                🧭
              </button>
            </>
          )}
          {showViewsMenu && (
            <button onClick={closeAllPinned} title="Gespeicherte Darstellungen — schliessen"
              style={{background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,width:32,height:32,display:"flex",alignItems:"center",justifyContent:"center",fontSize:15,color:"rgba(232,244,253,0.8)",cursor:"pointer",flexShrink:0}}>
              💡
            </button>
          )}
          {showImportMenu && (
            <button onClick={closeAllPinned} title="Import — schliessen"
              style={{background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,width:32,height:32,display:"flex",alignItems:"center",justifyContent:"center",fontSize:15,color:"rgba(232,244,253,0.8)",cursor:"pointer",flexShrink:0}}>
              📥
            </button>
          )}
          {showBackupMenu && (
            <button onClick={closeAllPinned} title="Backup — schliessen"
              style={{position:"relative",background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,width:32,height:32,display:"flex",alignItems:"center",justifyContent:"center",fontSize:15,color:"rgba(232,244,253,0.8)",cursor:"pointer",flexShrink:0}}>
              💾
              {backupDirty && (
                <span title="Ungesicherte Änderungen seit dem letzten Backup"
                  style={{position:"absolute",top:2,right:3,width:8,height:8,borderRadius:"50%",background:"#f87171",border:"1.5px solid #040e20"}} />
              )}
            </button>
          )}
          {selectMode && (
            <button onClick={closeAllPinned} title="Auswahl — schliessen"
              style={{background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,width:32,height:32,display:"flex",alignItems:"center",justifyContent:"center",fontSize:15,color:"rgba(232,244,253,0.8)",cursor:"pointer",flexShrink:0}}>
              ☑️
            </button>
          )}
          {searchRowOpen && (
            <button onClick={closeAllPinned} title="Suchen/Sortieren — schliessen"
              style={{background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,width:32,height:32,display:"flex",alignItems:"center",justifyContent:"center",fontSize:15,color:"rgba(232,244,253,0.8)",cursor:"pointer",flexShrink:0}}>
              🔍
            </button>
          )}
        </div>
      </div>

      {/* Klappmenü: alle übrigen Kacheln zur Auswahl (🏠 sitzt wieder fest
          links im Header). ➕/🌎 lösen ihre Aktion sofort aus (kein
          Anheften); die übrigen schalten ihr jeweiliges Panel um und
          bleiben an-/abwählbar, auch mehrere gleichzeitig. */}
      {flyoutOpen && (
      <div style={{margin:"8px 16px 0",background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:10,padding:10}}>
        <div style={{display:"grid",gridTemplateColumns:isWide?"repeat(7,1fr)":"repeat(4,1fr)",gap:8}}>
          <button onClick={()=>{ setFlyoutOpen(false); setShowViewsMenu(m=>!m); }} title="Gespeicherte Darstellungen" style={flyoutTileStyle(showViewsMenu)}>
            💡
          </button>
          <button onClick={()=>{ setFlyoutOpen(false); setView("worldmap"); }} title="Weltkarte" style={flyoutTileStyle(false)}>
            🌎
          </button>
          {!isWide && (
            <button onClick={()=>{ setFlyoutOpen(false); toggleMinimalView(); }} title="Minimal" style={flyoutTileStyle(minimalView)}>
              {minimalView ? "🔡" : "🔤"}
            </button>
          )}
          <button onClick={()=>{ setFlyoutOpen(false); setShowAddChoice(true); }} title="Neuer Flug" style={flyoutTileStyle(false,"#4ade80")}>
            ➕
          </button>
          <button onClick={()=>{ setFlyoutOpen(false); setSelectMode(m=>!m); setSelectedIds(new Set()); setCopyMsg(""); }} title="Auswahl" style={flyoutTileStyle(selectMode)}>
            {selectMode?"✕":"☑️"}
          </button>
          <button onClick={()=>{ setFlyoutOpen(false); setShowImportMenu(m=>!m); }} title="Import" style={flyoutTileStyle(showImportMenu)}>
            📥
          </button>
          <button onClick={()=>{ setFlyoutOpen(false); setShowBackupMenu(m=>!m); }} title="Backup" style={{...flyoutTileStyle(showBackupMenu),position:"relative"}}>
            💾
            {backupDirty && (
              <span title="Ungesicherte Änderungen seit dem letzten Backup"
                style={{position:"absolute",top:2,right:3,width:8,height:8,borderRadius:"50%",background:"#f87171",border:"1.5px solid #040e20"}} />
            )}
          </button>
          <button onClick={()=>{ setFlyoutOpen(false); setSearchRowOpen(o=>!o); }} title="Suchen/Sortieren" style={flyoutTileStyle(searchRowOpen)}>
            🔍
          </button>
        </div>
      </div>
      )}

      {showViewsMenu && (
        <div style={{margin:"8px 16px 0",background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:10,padding:10,maxHeight:340,overflowY:"auto"}}>
          <div style={{display:"flex",gap:6}}>
            <button onClick={()=>{ setSavingViewName(s=>s===null?"":null); setViewsMode("none"); setEditingView(null); }}
              title="Speichern als…"
              style={{flex:1,padding:"9px 0",borderRadius:8,fontSize:16,cursor:"pointer",background:savingViewName!==null?"rgba(74,222,128,0.15)":"rgba(255,255,255,0.05)",border:`1px solid ${savingViewName!==null?"rgba(74,222,128,0.4)":"rgba(255,255,255,0.1)"}`}}>
              💾
            </button>
            <button onClick={()=>{ setViewsMode(m=>m==="move"?"none":"move"); setSavingViewName(null); setEditingView(null); }}
              title="Verschieben"
              style={{flex:1,padding:"9px 0",borderRadius:8,fontSize:16,cursor:"pointer",background:viewsMode==="move"?"rgba(14,165,233,0.15)":"rgba(255,255,255,0.05)",border:`1px solid ${viewsMode==="move"?"rgba(14,165,233,0.4)":"rgba(255,255,255,0.1)"}`}}>
              🔀
            </button>
            <button onClick={()=>{ setViewsMode(m=>m==="edit"?"none":"edit"); setSavingViewName(null); setEditingView(null); }}
              title="Bearbeiten"
              style={{flex:1,padding:"9px 0",borderRadius:8,fontSize:16,cursor:"pointer",background:viewsMode==="edit"?"rgba(251,191,36,0.15)":"rgba(255,255,255,0.05)",border:`1px solid ${viewsMode==="edit"?"rgba(251,191,36,0.4)":"rgba(255,255,255,0.1)"}`}}>
              ✏️
            </button>
            <button onClick={()=>{ setViewsMode(m=>m==="delete"?"none":"delete"); setSavingViewName(null); setEditingView(null); }}
              title="Löschen"
              style={{flex:1,padding:"9px 0",borderRadius:8,fontSize:16,cursor:"pointer",background:viewsMode==="delete"?"rgba(239,68,68,0.15)":"rgba(255,255,255,0.05)",border:`1px solid ${viewsMode==="delete"?"rgba(239,68,68,0.4)":"rgba(255,255,255,0.1)"}`}}>
              🗑
            </button>
          </div>
          {savingViewName !== null && (
            <div style={{display:"flex",gap:6,padding:"8px 0 2px"}}>
              <input autoFocus value={savingViewName} onChange={e=>setSavingViewName(e.target.value)}
                onKeyDown={e=>{ if(e.key==="Enter") saveCurrentAsView(savingViewName); if(e.key==="Escape") setSavingViewName(null); }}
                placeholder="Name der Darstellung…"
                style={{flex:1,minWidth:0,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,padding:"7px 10px",color:"#e8f4fd",fontSize:13}} />
              <button onClick={()=>saveCurrentAsView(savingViewName)}
                style={{flexShrink:0,background:"rgba(74,222,128,0.2)",border:"1px solid rgba(74,222,128,0.4)",borderRadius:8,padding:"0 12px",color:"#4ade80",fontWeight:700,cursor:"pointer"}}>✓</button>
            </div>
          )}
          {savedViews.length > 0 && <div style={{borderTop:"1px solid rgba(255,255,255,0.08)",margin:"6px 0 4px"}} />}
          {savedViews.length === 0 && (
            <div style={{padding:"10px 12px",fontSize:12,color:"rgba(232,244,253,0.35)",fontStyle:"italic"}}>Noch keine gespeicherten Darstellungen</div>
          )}
          {savedViews.map((v, idx) => (
            editingView?.id === v.id ? (
              <div key={v.id} style={{display:"flex",flexDirection:"column",gap:6,padding:"9px 12px"}}>
                <input autoFocus value={editingView.name} onChange={e=>setEditingView(ev=>({...ev,name:e.target.value}))}
                  onKeyDown={e=>{ if(e.key==="Enter") saveEditedView(); if(e.key==="Escape") setEditingView(null); }}
                  placeholder="Name der Darstellung…"
                  style={{background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,padding:"7px 10px",color:"#e8f4fd",fontSize:13}} />
                <div style={{display:"flex",gap:6}}>
                  <input value={editingView.filterText} onChange={e=>setEditingView(ev=>({...ev,filterText:e.target.value}))}
                    onKeyDown={e=>{ if(e.key==="Enter") saveEditedView(); if(e.key==="Escape") setEditingView(null); }}
                    placeholder="Filter…"
                    style={{flex:1,minWidth:0,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,padding:"7px 10px",color:"#e8f4fd",fontSize:13}} />
                  <button onClick={saveEditedView}
                    style={{flexShrink:0,background:"rgba(74,222,128,0.2)",border:"1px solid rgba(74,222,128,0.4)",borderRadius:8,padding:"0 12px",color:"#4ade80",fontWeight:700,cursor:"pointer"}}>✓</button>
                  <button onClick={()=>setEditingView(null)}
                    style={{flexShrink:0,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,padding:"0 12px",color:"rgba(232,244,253,0.6)",cursor:"pointer"}}>✕</button>
                </div>
              </div>
            ) : (
            <div key={v.id}
              onClick={()=>{ if (viewsMode==="none") applyView(v); }}
              style={{display:"flex",alignItems:"center",gap:6,padding:"9px 12px",borderRadius:8,fontSize:13,cursor:viewsMode==="none"?"pointer":"default",color:"rgba(232,244,253,0.85)"}}>
              <span style={{flex:1,minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{v.name}</span>
              {viewsMode==="move" && (
                <>
                  <button disabled={idx===0} onClick={e=>{ e.stopPropagation(); setSavedViews(prev=>{ const n=[...prev]; [n[idx-1],n[idx]]=[n[idx],n[idx-1]]; return n; }); }}
                    style={{opacity:idx===0?0.3:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:6,width:26,height:26,color:"#e8f4fd",cursor:idx===0?"default":"pointer"}}>↑</button>
                  <button disabled={idx===savedViews.length-1} onClick={e=>{ e.stopPropagation(); setSavedViews(prev=>{ const n=[...prev]; [n[idx+1],n[idx]]=[n[idx],n[idx+1]]; return n; }); }}
                    style={{opacity:idx===savedViews.length-1?0.3:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:6,width:26,height:26,color:"#e8f4fd",cursor:idx===savedViews.length-1?"default":"pointer"}}>↓</button>
                </>
              )}
              {viewsMode==="edit" && (
                <button onClick={e=>{ e.stopPropagation(); setEditingView({ id:v.id, name:v.name, filterText:v.config?.filterText||"" }); }}
                  style={{background:"rgba(251,191,36,0.2)",border:"1px solid rgba(251,191,36,0.4)",borderRadius:6,width:26,height:26,color:"#fbbf24",cursor:"pointer"}}>✏️</button>
              )}
              {viewsMode==="delete" && (
                <button onClick={e=>{ e.stopPropagation(); setSavedViews(prev=>prev.filter(x=>x.id!==v.id)); }}
                  style={{background:"rgba(239,68,68,0.2)",border:"1px solid rgba(239,68,68,0.4)",borderRadius:6,width:26,height:26,color:"#f87171",cursor:"pointer"}}>✕</button>
              )}
            </div>
            )
          ))}
        </div>
      )}

      {/* Import menu: CSV/PDF, IGC, GPX (Hike) */}
      {showImportMenu && (
        <div style={{margin:"8px 16px 0",background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:10,padding:10,display:"flex",gap:8}}>
          <div onDragOver={e=>{e.preventDefault();setPdfDragOver(true)}} onDragLeave={()=>setPdfDragOver(false)}
            onDrop={e=>{e.preventDefault();e.dataTransfer.files[0]&&importPDFFile(e.dataTransfer.files[0]);}}
            onClick={()=>pdfFileRef.current?.click()}
            style={{flex:1,border:`2px dashed ${pdfDragOver?"#7dd3fc":"rgba(56,189,248,0.25)"}`,borderRadius:10,padding:"10px 8px",textAlign:"center",background:pdfDragOver?"rgba(56,189,248,0.08)":"transparent",cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:3}}>
            <div style={{fontSize:15}}>📋</div>
            <div style={{color:pdfDragOver?"#7dd3fc":"rgba(125,211,252,0.5)",fontSize:10}}>CSV</div>
          </div>
          <div onDragOver={e=>{e.preventDefault();setDragOver(true)}} onDragLeave={()=>setDragOver(false)}
            onDrop={e=>{e.preventDefault();setDragOver(false);importIGCFiles(Array.from(e.dataTransfer.files));}}
            onClick={()=>fileRef.current?.click()}
            style={{flex:1,border:`2px dashed ${dragOver?"rgba(232,244,253,0.75)":"rgba(232,244,253,0.22)"}`,borderRadius:10,padding:"10px 8px",textAlign:"center",background:dragOver?"rgba(232,244,253,0.08)":"transparent",cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:3}}>
            <div style={{fontSize:15}}>🪂</div>
            <div style={{color:dragOver?"rgba(232,244,253,0.85)":"rgba(232,244,253,0.5)",fontSize:10}}>
              {importProgress ? `⏳ ${importProgress.done}/${importProgress.total}` : importing?"⏳ Importiere…":"IGC"}
            </div>
          </div>
          <div onDragOver={e=>{e.preventDefault();setGpxDragOver(true)}} onDragLeave={()=>setGpxDragOver(false)}
            onDrop={e=>{e.preventDefault();setGpxDragOver(false);importGpxFiles(Array.from(e.dataTransfer.files));}}
            onClick={()=>gpxFileRef.current?.click()}
            title={selectMode && selectedIds.size>=1 ? `Hike-GPX-Route direkt ${selectedIds.size===1?"dem markierten Flug":"den "+selectedIds.size+" markierten Flügen"} zuordnen` : "Hike-GPX-Route importieren (wird per Datum dem passenden Flug zugeordnet)"}
            style={{flex:1,border:`2px dashed ${gpxDragOver?"#4ade80":"rgba(74,222,128,0.25)"}`,borderRadius:10,padding:"10px 8px",textAlign:"center",background:gpxDragOver?"rgba(74,222,128,0.08)":"transparent",cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:3}}>
            <div style={{fontSize:15}}>🥾</div>
            <div style={{color:gpxDragOver?"#4ade80":"rgba(134,239,172,0.5)",fontSize:10}}>
              {importingGpx?"⏳ Importiere…":(selectMode && selectedIds.size>=1 ? `GPX → ${selectedIds.size===1?"markiert":selectedIds.size+"×"}` : "GPX")}
            </div>
          </div>
        </div>
      )}
      <input ref={gpxFileRef} type="file" accept=".gpx" multiple style={{display:"none"}}
        onChange={e=>{ if (e.target.files.length) importGpxFiles(Array.from(e.target.files)); e.target.value=""; }} />
      {gpxResult && (
        <div style={{margin:"8px 16px 0",background:"rgba(74,222,128,0.08)",border:"1px solid rgba(74,222,128,0.2)",borderRadius:10,padding:"8px 12px",fontSize:12,color:"#4ade80"}}>
          {gpxResult.attached} von {gpxResult.total} Hike-GPX zugeordnet.
          {gpxResult.deferred>0 && ` ${gpxResult.deferred} mit mehreren Kandidaten (Nachfrage folgt).`}
          {gpxResult.noMatch.length>0 && ` Nicht zugeordnet: ${gpxResult.noMatch.join(", ")}.`}
        </div>
      )}

      {/* Backup + selection: badges collapse into menus, shown together with Import badge below */}
      <input ref={backupFileRef} type="file" accept=".json,.gz,.json.gz" style={{display:"none"}}
        onChange={e=>{ if(e.target.files[0]) importBackup(e.target.files[0]); e.target.value=""; }} />
      <input ref={maintenanceFileRef} type="file" accept=".json,.gz,.json.gz" style={{display:"none"}}
        onChange={e=>{ if(e.target.files[0]) importMaintenanceFiles(e.target.files[0]); e.target.value=""; }} />

      {showCsvColumnConfig && (
        <ColumnConfigModal title={'Spalten für "Kopieren"'} hint="Auswählen und mit ↑/↓ in die gewünschte Reihenfolge bringen, passend zur Ziel-Tabelle."
          defs={CSV_COLUMN_DEFS} columns={csvColumns} onSave={saveCsvColumns} onClose={()=>setShowCsvColumnConfig(false)} />
      )}
      {showSearchStatsConfig && (
        <ColumnConfigModal title="Statistik-Werte" hint="Auswählen und mit ↑/↓ in die gewünschte Reihenfolge bringen — erscheinen so in der Kachel unter der Flug-Anzahl."
          defs={SEARCH_STATS_DEFS} columns={searchStatsColumns} onSave={saveSearchStatsColumns} onClose={()=>setShowSearchStatsConfig(false)} />
      )}

      {pendingDateAmbiguous.length > 0 && (
        <DateAmbiguousResolver
          item={pendingDateAmbiguous[0]}
          onClose={()=>setPendingDateAmbiguous(q=>q.slice(1))}
          onAssign={async (chosen) => {
            const item = pendingDateAmbiguous[0];
            await attachIgcToFlight(chosen, item.track, item.date, item.pilot, item.glider, item.passagier, item.igcData);
            setPendingDateAmbiguous(q=>q.slice(1));
          }}
          onCreateNew={async () => {
            const item = pendingDateAmbiguous[0];
            const baseName = item.file.name.replace(/\.igc$/i,"");
            const dateParts = item.date.split(".");
            let yr="", mo="";
            if (dateParts.length===3) { yr=dateParts[2]; mo=dateParts[1]; }
            const newF = { id:`igc_${baseName}_${Date.now()}`, name:baseName, pdfOnly:false,
              date:item.date, rawDate:item.date, year:yr, month:mo, pilot:item.pilot||"",
              site: nearbyKnownPlaceName(item.igcData.startPt, flights, f=>f.site, f=>f.startPt),
              glider:item.glider||"",
              startTime:"", endTime:"", comment:"", rating:0, notes:"",
              customFields:{passagier:item.passagier||"",
                landung: nearbyKnownPlaceName(item.igcData.endPt, flights, f=>f.customFields?.landung, f=>f.endPt),
                hGew: item.igcData.totalGain ? String(item.igcData.totalGain) : "",
                hDiff: item.igcData.hDiff ? String(item.igcData.hDiff) : "",
                maxSteigen: item.igcData.maxClimb ? String(item.igcData.maxClimb) : "",
                maxSinken: item.igcData.maxSinkRate ? String(item.igcData.maxSinkRate) : "",
                distKm: item.igcData.distEstimate ? String(item.igcData.distEstimate) : "",
                routenTyp: item.igcData.routeType || "",
                kmh: (item.igcData.distEstimate > 0 && item.igcData.durationSec > 0) ? (item.igcData.distEstimate / (item.igcData.durationSec / 3600)).toFixed(1) : ""},
              ...item.igcData, track:item.track, startPt:item.igcData.startPt, endPt:item.igcData.endPt, routePts:item.igcData.routePath };
            await saveFlight(newF);
            setFlights(prev=>[newF,...prev]);
            setPendingDateAmbiguous(q=>q.slice(1));
          }}
        />
      )}

      {pendingGpxAmbiguous.length > 0 && (
        <DateAmbiguousResolver
          item={pendingGpxAmbiguous[0]}
          description={`"${pendingGpxAmbiguous[0].file.name}" (${pendingGpxAmbiguous[0].date}) — mehrere Flüge an diesem Datum. Welchem soll die Hike-Route zugeordnet werden?`}
          onClose={()=>setPendingGpxAmbiguous(q=>q.slice(1))}
          onAssign={async (chosen) => {
            const item = pendingGpxAmbiguous[0];
            await attachGpxToFlight(chosen, item.points, item.name);
            setPendingGpxAmbiguous(q=>q.slice(1));
          }}
        />
      )}

      {pendingGpxManual.length > 0 && (
        <GpxManualMatchResolver
          item={pendingGpxManual[0]}
          flights={flights}
          onSkip={()=>setPendingGpxManual(q=>q.slice(1))}
          onAssign={async (chosen) => {
            const item = pendingGpxManual[0];
            await attachGpxToFlight(chosen, item.points, item.name);
            setPendingGpxManual(q=>q.slice(1));
          }}
          onCreateNew={async () => {
            const item = pendingGpxManual[0];
            // Gleiches Muster wie confirmAddFlight (➕ Neuer Flug): erst
            // den leeren Flug anlegen, dann — falls die GPX ein Datum
            // hatte — dessen eigenes Datum übernehmen (sonst bliebe
            // addNewFlight bei "heute" stehen), erst danach die Route
            // per attachGpxToFlight anhängen.
            let newFlight = await addNewFlight();
            if (item.date) {
              const parts = item.date.split(".");
              if (parts.length === 3) {
                newFlight = { ...newFlight, date: item.date, rawDate: item.date, year: parts[2], month: parts[1] };
                await saveFlight(newFlight);
                setFlights(prev => prev.map(f => f.id === newFlight.id ? newFlight : f));
              }
            }
            await attachGpxToFlight(newFlight, item.points, item.name);
            setPendingGpxManual(q=>q.slice(1));
          }}
        />
      )}

      {showBackupMenu && (
        <div style={{margin:"8px 16px 0",background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:10,padding:10}}>
          <div style={{display:"flex",gap:8}}>
            <button onClick={exportBackup}
              style={{flex:1,background:"rgba(255,255,255,0.05)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,padding:"8px 6px",color:"rgba(232,244,253,0.8)",fontSize:12,cursor:"pointer",textAlign:"center"}}>
              ☁️ Backup sichern
            </button>
            <button onClick={()=>backupFileRef.current?.click()}
              style={{flex:1,background:"rgba(255,255,255,0.05)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,padding:"8px 6px",color:"rgba(232,244,253,0.8)",fontSize:12,cursor:"pointer",textAlign:"center"}}>
              ⬆ Backup importieren
            </button>
          </div>
          <div style={{display:"flex",gap:8,marginTop:8}}>
            <button onClick={exportMaintenanceFiles}
              style={{flex:1,background:"rgba(255,255,255,0.05)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,padding:"8px 6px",color:"rgba(232,244,253,0.8)",fontSize:12,cursor:"pointer",textAlign:"center"}}>
              📎 Wartungs-Dateien sichern
            </button>
            <button onClick={()=>maintenanceFileRef.current?.click()}
              style={{flex:1,background:"rgba(255,255,255,0.05)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,padding:"8px 6px",color:"rgba(232,244,253,0.8)",fontSize:12,cursor:"pointer",textAlign:"center"}}>
              ⬆ Wartungs-Dateien importieren
            </button>
          </div>
          <div style={{fontSize:10,color:"rgba(232,244,253,0.4)",marginTop:8,lineHeight:1.4}}>
            Fotos/PDFs aus Ausrüstung ▸ Wartung ▸ Anleitung — separat, nicht im normalen Backup enthalten.
          </div>
        </div>
      )}

      {selectMode && (
        <div style={{padding:"8px 16px 0",display:"flex",gap:8}}>
          <button onClick={async()=>{
              if (!selectedIds.size) { setCopyMsg("Keine Flüge ausgewählt."); return; }
              const chosen = flights.filter(f=>selectedIds.has(f.id));
              const activeKeys = csvColumns.filter(c=>c.enabled).map(c=>c.key);
              const rowFor = f => buildCsvRow(f, activeKeys);
              const rows = chosen.map(rowFor).join("\r\n");
              try {
                // Numbers (and most spreadsheet apps) only recognise pasted text as a
                // table when it comes with an HTML <table> clipboard representation —
                // plain tab-separated text alone often gets pasted as one blob per cell.
                const escapeHtml = s => String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
                const cellStyle = "font-family:Helvetica,sans-serif;font-size:10px;font-weight:normal;text-align:left;";
                const htmlTable = `<table style="${cellStyle}">` + chosen.map(f => {
                  const cols = rowFor(f).split("\t");
                  return "<tr>" + cols.map((c,i) => i===0
                    ? `<th style="${cellStyle}">${escapeHtml(c)}</th>`
                    : `<td style="${cellStyle}">${escapeHtml(c)}</td>`
                  ).join("") + "</tr>";
                }).join("") + "</table>";

                if (navigator.clipboard && window.ClipboardItem) {
                  const item = new ClipboardItem({
                    "text/plain": new Blob([rows], {type:"text/plain"}),
                    "text/html": new Blob([htmlTable], {type:"text/html"}),
                  });
                  await navigator.clipboard.write([item]);
                } else {
                  await navigator.clipboard.writeText(rows);
                }
                setCopyMsg(`✓ ${chosen.length} Flug${chosen.length!==1?"e":""} kopiert.`);
              } catch (e) {
                setCopyMsg("Fehler: " + e.message);
              }
            }}
            title="Auswahl kopieren"
            style={{flex:"1 1 0",minWidth:0,boxSizing:"border-box",background:"rgba(34,197,94,0.15)",border:"1px solid rgba(34,197,94,0.3)",borderRadius:10,padding:"9px 4px",color:"#4ade80",fontSize:13,fontWeight:700,cursor:"pointer",textAlign:"center"}}>
            📋 {selectedIds.size}
          </button>
          <button onClick={()=>setShowCsvColumnConfig(true)} title="Spalten für Kopieren einrichten"
            style={{flexShrink:0,width:40,boxSizing:"border-box",background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"9px 4px",color:"rgba(232,244,253,0.7)",fontSize:15,cursor:"pointer",textAlign:"center"}}>
            ⚙️
          </button>
          <button onClick={()=>{
              if (!selectedIds.size) { setCopyMsg("Keine Flüge ausgewählt."); return; }
              setBulkEditData(computeCommonBulkValues());
              setBulkEditOpen(true);
            }}
            title="Auswahl bearbeiten"
            style={{flex:"1 1 0",minWidth:0,boxSizing:"border-box",background:"rgba(14,165,233,0.15)",border:"1px solid rgba(14,165,233,0.3)",borderRadius:10,padding:"9px 4px",color:"#7dd3fc",fontSize:13,fontWeight:700,cursor:"pointer",textAlign:"center"}}>
            ✏️ {selectedIds.size}
          </button>
          <button onClick={()=>{
              if (!selectedIds.size) { setCopyMsg("Keine Flüge ausgewählt."); return; }
              setConfirmBulkDelete(true);
            }}
            title="Auswahl löschen"
            style={{flex:"1 1 0",minWidth:0,boxSizing:"border-box",background:"rgba(239,68,68,0.15)",border:"1px solid rgba(239,68,68,0.3)",borderRadius:10,padding:"9px 4px",color:"#f87171",fontSize:13,fontWeight:700,cursor:"pointer",textAlign:"center"}}>
            🗑 {selectedIds.size}
          </button>
          <button onClick={()=>setSelectedIds(new Set(filteredFlights.map(f=>f.id)))}
            title="Alle Flüge auswählen"
            style={{flex:"1 1 0",minWidth:0,boxSizing:"border-box",background:"rgba(232,244,253,0.08)",border:"1px solid rgba(232,244,253,0.15)",borderRadius:10,padding:"9px 4px",color:"#e8f4fd",fontSize:13,fontWeight:700,cursor:"pointer",textAlign:"center"}}>
            Alle
          </button>
        </div>
      )}
      {confirmBulkDelete && (
        <div onClick={()=>setConfirmBulkDelete(false)}
          style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:200,padding:24}}>
          <div onClick={e=>e.stopPropagation()}
            style={{background:"#14253a",borderRadius:16,padding:"20px 22px",maxWidth:320,width:"100%",border:"1px solid rgba(255,255,255,0.1)"}}>
            <div style={{fontSize:16,fontWeight:700,marginBottom:6}}>{selectedIds.size} Flüge — was löschen?</div>
            <div style={{fontSize:13,color:"rgba(232,244,253,0.6)",marginBottom:18}}>Diese Aktion kann nicht rückgängig gemacht werden.</div>
            <div style={{display:"flex",flexDirection:"column",gap:8}}>
              <button onClick={async()=>{
                  const ids = [...selectedIds];
                  for (const id of ids) {
                    try { await window.storage.delete(`flight:${id}`); } catch {}
                  }
                  setFlights(prev=>prev.filter(f=>!selectedIds.has(f.id)));
                  setCopyMsg(`✓ ${ids.length} Flug${ids.length!==1?"e":""} gelöscht.`);
                  setSelectedIds(new Set());
                  setConfirmBulkDelete(false);
                  setSelectMode(false);
                }}
                style={{background:"rgba(239,68,68,0.2)",border:"1px solid rgba(239,68,68,0.4)",borderRadius:10,padding:"10px",color:"#f87171",fontSize:14,fontWeight:700,cursor:"pointer"}}>🗑 Ganze Flüge löschen</button>
              <button onClick={async()=>{
                  const ids = [...selectedIds];
                  let cleared = 0;
                  for (const id of ids) {
                    const f = flights.find(fl=>fl.id===id);
                    if (f && f.track?.length>1) {
                      const upd = { ...f, track: [] };
                      try { await saveFlight(upd); cleared++; } catch {}
                      setFlights(prev=>prev.map(fl=>fl.id===id?upd:fl));
                    }
                  }
                  setCopyMsg(`✓ ${cleared} IGC-Track${cleared!==1?"s":""} gelöscht (Start/Landung bleiben).`);
                  setSelectedIds(new Set());
                  setConfirmBulkDelete(false);
                  setSelectMode(false);
                }}
                style={{background:"rgba(245,158,11,0.15)",border:"1px solid rgba(245,158,11,0.3)",borderRadius:10,padding:"10px",color:"#fcd34d",fontSize:14,fontWeight:700,cursor:"pointer"}}>🛰 Nur IGC-Tracks löschen</button>
              <button onClick={()=>setConfirmBulkDelete(false)}
                style={{background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px",color:"#e8f4fd",fontSize:14,cursor:"pointer"}}>Abbrechen</button>
            </div>
          </div>
        </div>
      )}
      {bulkEditOpen && (() => {
        const chosenCount = selectedIds.size;
        const hasHikeInSelection = flights.some(f => selectedIds.has(f.id) && f.hikeTrack?.length>1);
        // Nur manuell erfassbare Zusatzfelder anbieten — Formel-Felder sind
        // automatisch berechnet und würden durch eine Massen-Bearbeitung
        // ohnehin gleich wieder überschrieben.
        const manualCustomFieldDefs = customFieldDefs.filter(d => !d.formula && d.id!=="passagier" && d.id!=="typ");
        const applyBulkEdit = async () => {
          const d = bulkEditData;
          // Wenn Koordinaten angegeben sind, aber keine explizite Höhe, die
          // Höhe aus genau diesen Koordinaten berechnen (siehe fetchElevation
          // — swisstopo innerhalb der Schweiz, sonst Open-Meteo) — einmal pro
          // Bearbeitung, nicht pro Flug, da dieselbe Koordinate ohnehin für
          // alle ausgewählten Flüge gilt. Eine explizit eingetippte Höhe hat
          // immer Vorrang vor der berechneten.
          const startCoordParsed = d.startCoord ? parseLatLon(d.startCoord) : null;
          const endCoordParsed = d.endCoord ? parseLatLon(d.endCoord) : null;
          let startElev = null, endElev = null;
          if (startCoordParsed && !d.startAlt) startElev = await fetchElevation(startCoordParsed.lat, startCoordParsed.lon);
          if (endCoordParsed && !d.endAlt) endElev = await fetchElevation(endCoordParsed.lat, endCoordParsed.lon);
          const effStartAlt = d.startAlt || (startElev!=null ? String(startElev) : "");
          const effEndAlt = d.endAlt || (endElev!=null ? String(endElev) : "");
          let updated = flights.map(f => {
            if (!selectedIds.has(f.id)) return f;
            const patch = {};
            if (d.date) { patch.date = d.date; Object.assign(patch, yearMonthFromDateStr(d.date)); }
            if (d.site) patch.site = d.site;
            if (d.glider) patch.glider = d.glider;
            if (d.rating) patch.rating = d.rating;
            if (d.notes) patch.notes = d.notes;
            if (d.maxAlt) patch.maxAlt = +d.maxAlt;
            if (d.totalDist) patch.totalDist = parseFloat(d.totalDist)||0;
            if (effStartAlt) patch.startAlt = +effStartAlt;
            if (effEndAlt) patch.endAlt = +effEndAlt;
            // Wie bei CoordEdit in der Einzelbearbeitung: Lat/Lon aus dem
            // Freitext übernehmen, gpsAlt auf die berechnete (oder explizit
            // eingetippte) Höhe mitsetzen, damit Koordinate und Höhe
            // zusammen konsistent bleiben statt gpsAlt stehen zu lassen.
            if (d.startCoord) {
              const p = parseLatLon(d.startCoord);
              if (p) patch.startPt = { ...(f.startPt||{}), lat: p.lat, lon: p.lon, ...(effStartAlt ? {gpsAlt:+effStartAlt} : {}) };
            }
            if (d.endCoord) {
              const p = parseLatLon(d.endCoord);
              if (p) patch.endPt = { ...(f.endPt||{}), lat: p.lat, lon: p.lon, ...(effEndAlt ? {gpsAlt:+effEndAlt} : {}) };
            }
            const cfPatch = {};
            if (d.landung) cfPatch.landung = d.landung;
            if (d.passagier) cfPatch.passagier = d.passagier;
            if (d.typ) { cfPatch.typ = d.typ; cfPatch.typAuto = false; }
            if (d.reise) cfPatch.reise = d.reise==="__CLEAR__" ? "" : d.reise;
            if (d.startTime) cfPatch.startTime = d.startTime;
            if (d.endTime) cfPatch.endTime = d.endTime;
            if (d.kmh) cfPatch.kmh = d.kmh;
            if (d.maxSteigen) cfPatch.maxSteigen = d.maxSteigen;
            if (d.maxSinken) cfPatch.maxSinken = d.maxSinken;
            if (d.hGew) cfPatch.hGew = d.hGew;
            if (d.hikeStartpunkt) cfPatch.hikeStartpunkt = d.hikeStartpunkt;
            if (d.hikeOrt) cfPatch.hikeOrt = d.hikeOrt;
            if (d.hikeStarthoehe) cfPatch.hikeStarthoehe = d.hikeStarthoehe;
            if (d.hikeDauer) cfPatch.hikeDauer = d.hikeDauer;
            if (d.hikeZusatzValue) cfPatch.hikeZusatzValue = d.hikeZusatzValue;
            manualCustomFieldDefs.forEach(fd => { if (d[fd.id]) cfPatch[fd.id] = d[fd.id]; });
            // startTime/endTime und die Höhen-/Distanz-Felder haben sowohl
            // ein "echtes" Datenfeld (startAlt/endAlt/maxAlt/totalDist) als
            // auch ein paralleles customFields-Pendant (msa/ml/hm/distKm),
            // das an anderer Stelle als Fallback gelesen wird (siehe
            // saveComputedField im Detail) — beide zusammen setzen, damit
            // die Massen-Bearbeitung sich exakt wie die Einzel-Bearbeitung
            // verhält.
            if (d.startTime) patch.startTime = d.startTime;
            if (d.endTime) patch.endTime = d.endTime;
            if (effStartAlt) cfPatch.msa = effStartAlt;
            if (effEndAlt) cfPatch.ml = effEndAlt;
            if (d.maxAlt) cfPatch.hm = d.maxAlt;
            if (d.totalDist) cfPatch.distKm = d.totalDist;
            // Dauer, H.Diff. und Ø Speed werden bei der Einzel-Bearbeitung
            // live aus Startzeit/Landezeit bzw. Start-/Landehöhe/Distanz
            // neu berechnet (siehe saveComputedField oben in DetailContent)
            // — dasselbe hier, damit die Massen-Bearbeitung nicht zu
            // veralteten/inkonsistenten Werten führt.
            const newStartTime = d.startTime || f.startTime;
            const newEndTime = d.endTime || f.endTime;
            let newDurationSec = f.durationSec;
            if ((d.startTime || d.endTime) && newStartTime && newEndTime) {
              const dateForCalc = d.date || f.date || f.rawDate;
              const startTs = parseDateToTs(dateForCalc, newStartTime);
              const endTs = parseDateToTs(dateForCalc, newEndTime);
              let diffSec = Math.round((endTs - startTs) / 1000);
              if (diffSec < 0) diffSec += 24*3600; // landing past midnight
              if (diffSec > 0) {
                newDurationSec = diffSec;
                patch.durationSec = diffSec;
                const h = Math.floor(diffSec/3600), m = Math.floor((diffSec%3600)/60);
                patch.durationStr = `${h}h ${String(m).padStart(2,"0")}m`;
              }
            }
            if (effStartAlt || effEndAlt) {
              const startAltNum = +(effStartAlt || f.startAlt) || 0;
              const endAltNum = +(effEndAlt || f.endAlt) || 0;
              if (startAltNum && endAltNum) cfPatch.hDiff = String(Math.abs(startAltNum - endAltNum));
            }
            if (d.totalDist && !d.kmh && newDurationSec > 0) {
              const distNum = parseFloat(d.totalDist);
              if (distNum > 0) cfPatch.kmh = (distNum / (newDurationSec / 3600)).toFixed(1);
            }
            return { ...f, ...patch, customFields: { ...(f.customFields||{}), ...cfPatch } };
          });
          // A date change can shift where these flights (and everyone
          // else) fall chronologically, so renumber the whole list rather
          // than just the edited flights.
          if (d.date) updated = renumberAllFlights(updated);
          await Promise.all(updated.map((f, i) => {
            const before = flights[i];
            if (selectedIds.has(f.id) || f.name !== before.name) return saveFlight(f).catch(()=>{});
            return null;
          }));
          setFlights(updated);
          setCopyMsg(`✓ ${chosenCount} Flug${chosenCount!==1?"e":""} aktualisiert.`);
          setBulkEditOpen(false);
          setBulkEditData({});
        };
        const field = (label, key, opts) => (
          <div style={{marginBottom:12}}>
            <div style={{fontSize:11,color:"rgba(232,244,253,0.4)",marginBottom:4}}>{label}</div>
            <input value={bulkEditData[key]||""} onChange={e=>setBulkEditData(d=>({...d,[key]:e.target.value}))}
              placeholder={opts?.placeholder||"unverändert lassen"}
              style={{width:"100%",background:"rgba(255,255,255,0.07)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px 13px",color:"#e8f4fd",fontSize:14,boxSizing:"border-box"}} />
          </div>
        );
        return (
          <div onClick={()=>setBulkEditOpen(false)}
            style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:200,padding:24}}>
            <div onClick={e=>e.stopPropagation()}
              style={{background:"#14253a",borderRadius:16,padding:"20px 22px",maxWidth:380,width:"100%",border:"1px solid rgba(255,255,255,0.1)",maxHeight:"85vh",overflowY:"auto"}}>
              <div style={{fontSize:16,fontWeight:700,marginBottom:4}}>{chosenCount} Flüge bearbeiten</div>
              <div style={{fontSize:12,color:"rgba(232,244,253,0.5)",marginBottom:16}}>Leer gelassene Felder bleiben unverändert. Ausgefüllte Felder werden auf alle {chosenCount} ausgewählten Flüge übertragen.</div>
              {field("Datum (z.B. 24.06.2026)", "date")}
              {field("Startzeit", "startTime", { placeholder: "unverändert lassen (hh:mm)" })}
              {field("Landezeit", "endTime", { placeholder: "unverändert lassen (hh:mm)" })}
              {field("Startplatz", "site")}
              {field("Landeplatz", "landung")}
              {field("Start-Koordinaten", "startCoord", { placeholder: "unverändert lassen (Lat, Lon)" })}
              {field("Landung-Koordinaten", "endCoord", { placeholder: "unverändert lassen (Lat, Lon)" })}
              {field("Start müM", "startAlt", { placeholder: bulkEditData.startCoord ? "leer = aus Koordinaten berechnen" : "unverändert lassen (m)" })}
              {field("Landung müM", "endAlt", { placeholder: bulkEditData.endCoord ? "leer = aus Koordinaten berechnen" : "unverändert lassen (m)" })}
              {field("Max. Höhe", "maxAlt", { placeholder: "unverändert lassen (m)" })}
              {field("Distanz", "totalDist", { placeholder: "unverändert lassen (km)" })}
              {field("Ø Speed", "kmh", { placeholder: "unverändert lassen (km/h)" })}
              {field("Max.Steigen", "maxSteigen", { placeholder: "unverändert lassen (m/s)" })}
              {field("Max.Sinken", "maxSinken", { placeholder: "unverändert lassen (m/s)" })}
              {field("H.Gew.", "hGew", { placeholder: "unverändert lassen (m)" })}
              {field("Schirm", "glider")}
              {field("Typ", "typ")}
              {field("Passagier", "passagier")}
              <div style={{marginBottom:12}}>
                <div style={{fontSize:11,color:"rgba(232,244,253,0.4)",marginBottom:4}}>Reise</div>
                <select value={bulkEditData.reise||""} onChange={e=>setBulkEditData(d=>({...d,reise:e.target.value}))}
                  style={{width:"100%",background:"rgba(255,255,255,0.07)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px 13px",color:"#e8f4fd",fontSize:14,boxSizing:"border-box",appearance:"none",WebkitAppearance:"none"}}>
                  <option value="" style={{background:"#14253a"}}>unverändert lassen</option>
                  <option value="__CLEAR__" style={{background:"#14253a"}}>Leer (keine Reise)</option>
                  {reisenNames.map(n => <option key={n} value={n} style={{background:"#14253a"}}>{n}</option>)}
                </select>
              </div>
              {hasHikeInSelection && (<>
                <div style={{fontSize:10,fontWeight:700,color:"#4ade80",letterSpacing:1.5,textTransform:"uppercase",margin:"4px 0 10px"}}>🥾 Hike-Daten</div>
                {field("Startpunkt", "hikeStartpunkt")}
                {field("Ort", "hikeOrt")}
                {field("Starthöhe", "hikeStarthoehe", { placeholder: "unverändert lassen (m)" })}
                {field("Dauer", "hikeDauer")}
                {field("Zusatz", "hikeZusatzValue")}
              </>)}
              {manualCustomFieldDefs.length>0 && (<>
                <div style={{fontSize:10,fontWeight:700,color:"#7dd3fc",letterSpacing:1.5,textTransform:"uppercase",margin:"4px 0 10px"}}>Eigene Felder</div>
                {manualCustomFieldDefs.map(fd => <span key={fd.id}>{field(fd.name, fd.id)}</span>)}
              </>)}
              <div style={{marginBottom:12}}>
                <div style={{fontSize:11,color:"rgba(232,244,253,0.4)",marginBottom:6}}>Bewertung</div>
                <div style={{display:"flex",gap:6}}>
                  {[1,2,3,4,5].map(s=>(
                    <button key={s} onClick={()=>setBulkEditData(d=>({...d,rating:(d.rating||0)===s?0:s}))}
                      style={{fontSize:22,background:"none",border:"none",cursor:"pointer",color:s<=(bulkEditData.rating||0)?"#f59e0b":"rgba(232,244,253,0.2)"}}>★</button>
                  ))}
                  {bulkEditData.rating>0 && <span style={{fontSize:11,color:"rgba(232,244,253,0.4)",alignSelf:"center",marginLeft:6}}>wird auf alle übertragen</span>}
                </div>
              </div>
              <div style={{marginBottom:18}}>
                <div style={{fontSize:11,color:"rgba(232,244,253,0.4)",marginBottom:4}}>Notizen</div>
                <textarea value={bulkEditData.notes||""} onChange={e=>setBulkEditData(d=>({...d,notes:e.target.value}))} rows={2}
                  placeholder="unverändert lassen"
                  style={{width:"100%",background:"rgba(255,255,255,0.07)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px 13px",color:"#e8f4fd",fontSize:13,resize:"vertical",boxSizing:"border-box"}} />
              </div>
              <div style={{display:"flex",gap:8}}>
                <button onClick={()=>{setBulkEditOpen(false);setBulkEditData({});}}
                  style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px",color:"#e8f4fd",fontSize:14,cursor:"pointer"}}>Abbrechen</button>
                <button onClick={()=>{ if (bulkEditData.date) setConfirmBulkDateRenumber(true); else applyBulkEdit(); }}
                  style={{flex:1,background:"linear-gradient(135deg,#0ea5e9,#0284c7)",color:"#fff",border:"none",borderRadius:10,padding:10,fontSize:14,fontWeight:800,cursor:"pointer"}}>Speichern</button>
              </div>
            </div>
            {confirmBulkDateRenumber && (
              <div onClick={()=>setConfirmBulkDateRenumber(false)}
                style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:210,padding:24}}>
                <div onClick={e=>e.stopPropagation()}
                  style={{background:"#14253a",borderRadius:16,padding:"20px 22px",maxWidth:320,width:"100%",border:"1px solid rgba(255,255,255,0.1)"}}>
                  <div style={{fontSize:16,fontWeight:700,marginBottom:6}}>⚠️ Datum ändern?</div>
                  <div style={{fontSize:13,color:"rgba(232,244,253,0.6)",marginBottom:18}}>
                    Das neue Datum verschiebt die {chosenCount} ausgewählten Flüge evtl. an eine andere Stelle in der Chronologie — dabei werden <b>alle</b> Flugnummern neu, lückenlos durchnummeriert. Fortfahren?
                  </div>
                  <div style={{display:"flex",gap:10}}>
                    <button onClick={()=>setConfirmBulkDateRenumber(false)}
                      style={{flex:1,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"10px",color:"#e8f4fd",fontSize:14,cursor:"pointer"}}>Abbrechen</button>
                    <button onClick={()=>{ setConfirmBulkDateRenumber(false); applyBulkEdit(); }}
                      style={{flex:1,background:"rgba(245,158,11,0.2)",border:"1px solid rgba(245,158,11,0.4)",borderRadius:10,padding:"10px",color:"#fcd34d",fontSize:14,fontWeight:700,cursor:"pointer"}}>Ändern</button>
                  </div>
                </div>
              </div>
            )}
          </div>
        );
      })()}
      {(backupMsg || copyMsg) && (
        <div style={{padding:"6px 16px 0",fontSize:11,color:(backupMsg||copyMsg).startsWith("✓")?"#4ade80":"#f87171"}}>
          {backupMsg || copyMsg}
        </div>
      )}

      {/* Blocking import-progress overlay — stays visible until all flights are
          written to storage, so the person can't accidentally navigate away
          (and lose unsaved data) while a large CSV import is still running. */}
      {importProgress && (
        <div style={{position:"fixed",inset:0,background:"rgba(10,22,40,0.92)",zIndex:300,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:14}}>
          <div style={{fontSize:36}}>⏳</div>
          <div style={{fontSize:15,fontWeight:700,color:"#e8f4fd"}}>Speichere Flüge…</div>
          <div style={{fontSize:13,color:"rgba(232,244,253,0.6)"}}>{importProgress.done} / {importProgress.total}</div>
          <div style={{width:200,height:6,background:"rgba(255,255,255,0.1)",borderRadius:10,overflow:"hidden"}}>
            <div style={{width:`${importProgress.total?Math.round(importProgress.done/importProgress.total*100):0}%`,height:"100%",background:"#7dd3fc",transition:"width 0.2s"}} />
          </div>
          <div style={{fontSize:11,color:"rgba(232,244,253,0.4)",marginTop:6}}>Bitte Seite nicht schliessen oder neu laden</div>
        </div>
      )}
      {igcResult && (
        <div style={{margin:"10px 16px 0",background:"rgba(74,222,128,0.1)",border:"1px solid rgba(74,222,128,0.3)",borderRadius:12,padding:"10px 14px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <span style={{fontSize:13,color:"#4ade80"}}>
            ✅ {(igcResult.created>0?igcResult.created+" neu  ":"")}{(igcResult.updated>0?igcResult.updated+" aktualisiert":"")}{(igcResult.deferred>0?"  "+igcResult.deferred+" zur Zuordnung":"")} ({igcResult.total} erkannt)
          </span>
          <button onClick={()=>setIgcResult(null)} style={{background:"none",border:"none",color:"rgba(74,222,128,0.5)",cursor:"pointer",fontSize:16}}>✕</button>
        </div>
      )}

      {/* PDF result toast */}
      {pdfResult&&(
        <div style={{margin:"10px 16px 0",background:pdfResult.error?"rgba(239,68,68,0.08)":"rgba(139,92,246,0.12)",border:`1px solid ${pdfResult.error?"rgba(239,68,68,0.3)":"rgba(139,92,246,0.25)"}`,borderRadius:12,padding:"10px 14px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <span style={{fontSize:13,color:pdfResult.error?"#f87171":"#c4b5fd"}}>
            {pdfResult.loading ? "⏳ Wird geladen…" : pdfResult.error ? "❌ "+pdfResult.error :
              "✅ "+( (pdfResult.created>0?pdfResult.created+" neu  ":"") + (pdfResult.matched-(pdfResult.created||0)>0?(pdfResult.matched-(pdfResult.created||0))+" aktualisiert":"") + " ("+pdfResult.total+" erkannt)" )}
          </span>
          {!pdfResult.loading&&<button onClick={()=>setPdfResult(null)} style={{background:"none",border:"none",color:"rgba(196,181,253,0.5)",cursor:"pointer",fontSize:16}}>✕</button>}
        </div>
      )}

      {/* Nachfrage nach ➕: optional eine IGC- und/oder eine GPX-Datei
          wählen — alle vier Kombinationen möglich (weder noch/nur IGC/nur
          GPX/beide), bleibt danach in der Flugliste (siehe
          confirmAddFlight). */}
      {showAddChoice && (
        <div style={{margin:"10px 16px 0",background:"rgba(74,222,128,0.08)",border:"1px solid rgba(74,222,128,0.25)",borderRadius:12,padding:"12px 14px"}}>
          <div style={{fontSize:13,color:"#e8f4fd",marginBottom:8}}>Neuer Flug: optional IGC und/oder GPX (Hike) wählen.</div>
          <div style={{display:"flex",gap:8,marginBottom:8}}>
            <button onClick={()=>addIgcFileRef.current?.click()}
              style={{flex:1,minWidth:0,display:"flex",alignItems:"center",justifyContent:"center",gap:6,background:addChoiceIgc?"rgba(74,222,128,0.15)":"rgba(255,255,255,0.06)",border:`1px solid ${addChoiceIgc?"rgba(74,222,128,0.4)":"rgba(255,255,255,0.12)"}`,borderRadius:10,padding:"8px",color:addChoiceIgc?"#4ade80":"rgba(232,244,253,0.85)",fontSize:12,cursor:"pointer"}}>
              <span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{addChoiceIgc ? `✓ ${addChoiceIgc.name}` : "📥 IGC wählen"}</span>
              {addChoiceIgc && (
                <span onClick={e=>{ e.stopPropagation(); setAddChoiceIgc(null); }}
                  style={{flexShrink:0,color:"rgba(74,222,128,0.6)",fontWeight:700}}>✕</span>
              )}
            </button>
            <button onClick={()=>addGpxFileRef.current?.click()}
              style={{flex:1,minWidth:0,display:"flex",alignItems:"center",justifyContent:"center",gap:6,background:addChoiceGpx?"rgba(74,222,128,0.15)":"rgba(255,255,255,0.06)",border:`1px solid ${addChoiceGpx?"rgba(74,222,128,0.4)":"rgba(255,255,255,0.12)"}`,borderRadius:10,padding:"8px",color:addChoiceGpx?"#4ade80":"rgba(232,244,253,0.85)",fontSize:12,cursor:"pointer"}}>
              <span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{addChoiceGpx ? `✓ ${addChoiceGpx.name}` : "🥾 GPX wählen"}</span>
              {addChoiceGpx && (
                <span onClick={e=>{ e.stopPropagation(); setAddChoiceGpx(null); }}
                  style={{flexShrink:0,color:"rgba(74,222,128,0.6)",fontWeight:700}}>✕</span>
              )}
            </button>
          </div>
          <button onClick={confirmAddFlight} disabled={addChoiceBusy}
            style={{width:"100%",background:"rgba(74,222,128,0.2)",border:"1px solid rgba(74,222,128,0.4)",borderRadius:10,padding:"8px",color:"#4ade80",fontSize:12,fontWeight:700,cursor:addChoiceBusy?"default":"pointer",opacity:addChoiceBusy?0.6:1}}>
            {addChoiceBusy ? "⏳ Lege an…" : `✈️ Anlegen (${addChoiceIgc && addChoiceGpx ? "mit IGC + GPX" : addChoiceIgc ? "mit IGC" : addChoiceGpx ? "mit GPX" : "ohne IGC/GPX"})`}
          </button>
          <button onClick={()=>{ setShowAddChoice(false); setAddChoiceIgc(null); setAddChoiceGpx(null); }} disabled={addChoiceBusy}
            style={{marginTop:6,background:"none",border:"none",color:"rgba(232,244,253,0.4)",fontSize:11,cursor:addChoiceBusy?"default":"pointer",padding:0}}>Abbrechen</button>
        </div>
      )}
      <input ref={addIgcFileRef} type="file" accept=".igc" style={{display:"none"}}
        onChange={e=>{ const f=e.target.files[0]; if (f) setAddChoiceIgc({file:f, name:f.name}); e.target.value=""; }} />
      <input ref={addGpxFileRef} type="file" accept=".gpx" style={{display:"none"}}
        onChange={e=>{ const f=e.target.files[0]; if (f) setAddChoiceGpx({file:f, name:f.name}); e.target.value=""; }} />

      {/* Dup warning */}
      {dupWarning&&(
        <div style={{margin:"10px 16px 0",background:"rgba(245,158,11,0.1)",border:"1px solid rgba(245,158,11,0.3)",borderRadius:12,padding:"12px 14px"}}>
          <div style={{fontSize:13,color:"#fcd34d",marginBottom:8}}>⚠️ Bereits vorhanden: {dupWarning}</div>
          <div style={{display:"flex",gap:8}}>
            <button onClick={async()=>{setDupWarning(null);await processIGCFiles([...pendingDups.confirmed,...pendingDups.ask]);}}
              style={{flex:1,background:"rgba(245,158,11,0.2)",border:"1px solid rgba(245,158,11,0.4)",borderRadius:10,padding:"8px",color:"#fcd34d",fontSize:12,cursor:"pointer"}}>Überschreiben</button>
            <button onClick={async()=>{setDupWarning(null);if(pendingDups.confirmed.length)await processIGCFiles(pendingDups.confirmed);}}
              style={{flex:1,background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:10,padding:"8px",color:"rgba(232,244,253,0.6)",fontSize:12,cursor:"pointer"}}>Überspringen</button>
          </div>
        </div>
      )}

      {/* Suchen/Sortieren/Gruppieren-Panel — ein-/ausblendbar über die 🔍-Kachel
          oben. Zeile 1: Suchen / Sortieren (⇅, alle Datenfelder) / Reihenfolge
          (↑, hierher verschoben aus der oberen Icon-Zeile). Zeile 2 + 3: zwei
          gleichwertige, unabhängig wählbare Gruppierungs-Ebenen (Gr. 1°
          aussen, Gr. 2° innerhalb von Gr. 1° verschachtelt) — jeweils
          Feldauswahl (⇅, inkl. "Keine") / Sortierrichtung der Gruppen (↑) /
          Alle ein-/ausklappen (+). Jahr ist jetzt nur noch eines der
          wählbaren Felder, kein fest verdrahteter Extra-Schalter mehr. */}
      {searchRowOpen && (
        <div style={{padding:"12px 16px 6px",position:"relative"}}>
          <div style={{display:"flex",gap:6,alignItems:"flex-start"}}>
            <div style={{flex:`0 0 ${SEARCH_SORT_PRIMARY_BASIS}`,minWidth:0,position:"relative"}}>
              <SearchBar filterText={filterText} setFilterText={setFilterText} knownGliders={[...new Set(flights.map(f=>f.glider).filter(Boolean))].sort()} />
            </div>
            <button onClick={()=>setShowSortMenu(s=>!s)}
              style={{flex:"1 1 0",minWidth:0,height:PANEL_TILE_HEIGHT,boxSizing:"border-box",display:"flex",justifyContent:"space-between",alignItems:"center",background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,padding:"0 8px",color:"#fff",fontSize:12,cursor:"pointer"}}>
              <span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>⇅ {SORT_OPTIONS.find(o=>o.id===sortId)?.label||"—"}</span>
              <span style={{flexShrink:0,marginLeft:4}}>{showSortMenu?"▾":"▸"}</span>
            </button>
            <button onClick={()=>setSortDir(d=>d==="asc"?"desc":"asc")}
              title={sortDir==="asc" ? "Aufsteigend" : "Absteigend"}
              style={{flexShrink:0,width:32,height:PANEL_TILE_HEIGHT,boxSizing:"border-box",display:"flex",alignItems:"center",justifyContent:"center",padding:0,background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:10,color:"#fff",fontSize:16,fontWeight:700,cursor:"pointer"}}>
              {sortDir==="asc"?"↑":"↓"}
            </button>
          </div>

          {[1,2].map(level => {
            const groupId = level===1 ? group1Id : group2Id;
            const setGroupId = level===1 ? setGroup1Id : setGroup2Id;
            const groupDir = level===1 ? group1Dir : group2Dir;
            const setGroupDir = level===1 ? setGroup1Dir : setGroup2Dir;
            const rawSortField = level===1 ? group1SortField : group2SortField;
            const sortField = rawSortField || groupId;
            const setSortField = level===1 ? setGroup1SortField : setGroup2SortField;
            const showMenu = level===1 ? showGroup1Menu : showGroup2Menu;
            const setShowMenu = level===1 ? setShowGroup1Menu : setShowGroup2Menu;
            const showSortM = level===1 ? showGroup1SortMenu : showGroup2SortMenu;
            const setShowSortM = level===1 ? setShowGroup1SortMenu : setShowGroup2SortMenu;
            const collapsedSet = level===1 ? collapsed1 : collapsed2;
            const setCollapsedSet = level===1 ? setCollapsed1 : setCollapsed2;
            return (
              <div key={level} style={{marginTop:6,position:"relative",display:"flex",gap:6}}>
                <button onClick={()=>setShowMenu(s=>!s)}
                  style={{flex:groupId?`0 0 ${SEARCH_SORT_PRIMARY_BASIS}`:"1 1 0",minWidth:0,height:PANEL_TILE_HEIGHT,boxSizing:"border-box",display:"flex",justifyContent:"space-between",alignItems:"center",background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:10,padding:"0 8px",color:groupId?"#fff":"rgba(232,244,253,0.5)",fontSize:12,cursor:"pointer"}}>
                  <span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>⇅ Gr. {level}°: {groupId ? (GROUP_FIELDS.find(o=>o.id===groupId)?.label||"—") : "Keine"}</span>
                  <span style={{flexShrink:0,marginLeft:4}}>{showMenu?"▾":"▸"}</span>
                </button>
                {groupId && (
                  <button onClick={()=>setShowSortM(s=>!s)}
                    title="Gruppen sortieren nach…"
                    style={{flex:GROUP_SORT_FIELD_BASIS,minWidth:0,height:PANEL_TILE_HEIGHT,boxSizing:"border-box",display:"flex",justifyContent:"space-between",alignItems:"center",gap:3,background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:10,padding:"0 7px",color:"rgba(232,244,253,0.7)",fontSize:11,cursor:"pointer"}}>
                    <span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>⇅ {!rawSortField ? "Name" : rawSortField==="anzahl" ? "Anzahl" : (SORT_OPTIONS.find(o=>o.id===rawSortField)?.label||"Name")}</span>
                    <span style={{flexShrink:0,fontWeight:700}}>{groupDir==="asc"?"↑":"↓"}</span>
                  </button>
                )}
                {groupId && (
                  <button onClick={()=>{
                      if (collapsedSet.size===0) {
                        // Must mirror renderLevel's own collapseKey scheme
                        // exactly ("ROOT|<g1>" for level 1, "ROOT|<g1>|<g2>"
                        // for level 2, or "ROOT|<g2>" if Gr. 1° is "Keine"),
                        // or the collapse-all button and the actual group
                        // headers disagree on which keys mean "collapsed".
                        const allKeys = new Set();
                        filteredFlights.forEach(f => {
                          const g1 = group1Id ? (sortFieldValue(f, group1Id) || "—") : null;
                          if (level===1) { allKeys.add("ROOT|" + g1); return; }
                          const g2 = sortFieldValue(f, group2Id) || "—";
                          const prefix = group1Id ? ("ROOT|" + g1) : "ROOT";
                          allKeys.add(prefix + "|" + g2);
                        });
                        setCollapsedSet(allKeys);
                      } else {
                        setCollapsedSet(new Set());
                      }
                    }}
                    title={collapsedSet.size===0 ? "Alle Gruppen reduzieren" : "Alle Gruppen erweitern"}
                    style={{flexShrink:0,width:32,height:PANEL_TILE_HEIGHT,boxSizing:"border-box",display:"flex",alignItems:"center",justifyContent:"center",padding:0,background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:10,color:"rgba(232,244,253,0.6)",fontSize:15,fontWeight:700,cursor:"pointer"}}>
                    {collapsedSet.size===0?"➖":"➕"}
                  </button>
                )}
                {showMenu && (
                  <div style={{position:"absolute",top:"calc(100% + 4px)",left:0,right:0,background:"#14253a",border:"1px solid rgba(255,255,255,0.12)",borderRadius:12,padding:6,maxHeight:280,overflowY:"auto",boxShadow:"0 8px 24px rgba(0,0,0,0.4)",zIndex:10}}>
                    <div onClick={()=>{setGroupId("");setShowMenu(false);}}
                      style={{padding:"9px 12px",borderRadius:8,fontSize:13,cursor:"pointer",color:!groupId?"#7dd3fc":"rgba(232,244,253,0.5)",background:!groupId?"rgba(14,165,233,0.15)":"transparent",fontStyle:"italic"}}>
                      Keine
                    </div>
                    {GROUP_FIELDS.map(o=>(
                      <div key={o.id} onClick={()=>{setGroupId(o.id);setShowMenu(false);}}
                        style={{padding:"9px 12px",borderRadius:8,fontSize:13,cursor:"pointer",color:o.id===groupId?"#7dd3fc":"rgba(232,244,253,0.75)",background:o.id===groupId?"rgba(14,165,233,0.15)":"transparent"}}>
                        {o.label}
                      </div>
                    ))}
                  </div>
                )}
                {showSortM && (
                  <div style={{position:"absolute",top:"calc(100% + 4px)",right:36,left:"40%",background:"#14253a",border:"1px solid rgba(255,255,255,0.12)",borderRadius:12,padding:6,maxHeight:280,overflowY:"auto",boxShadow:"0 8px 24px rgba(0,0,0,0.4)",zIndex:10}}>
                    <div style={{padding:"4px 10px 6px",fontSize:10,color:"rgba(232,244,253,0.4)",fontWeight:700,textTransform:"uppercase"}}>Gruppen sortieren nach</div>
                    {[{id:"",label:"Name"},{id:"anzahl",label:"Anzahl"}].map(o=>{
                      const active = o.id==="" ? !rawSortField : o.id===sortField;
                      return (
                        <div key={o.id||"name"} onClick={()=>{
                            if (active) { setGroupDir(d=>d==="desc"?"asc":"desc"); }
                            else { setSortField(o.id); setGroupDir(o.id===""?"asc":"desc"); }
                            setShowSortM(false);
                          }}
                          style={{display:"flex",justifyContent:"space-between",padding:"9px 12px",borderRadius:8,fontSize:13,cursor:"pointer",color:active?"#7dd3fc":"rgba(232,244,253,0.75)",background:active?"rgba(14,165,233,0.15)":"transparent",fontStyle:o.id===""?"italic":"normal"}}>
                          <span>{o.label}</span>
                          {active && <span style={{fontWeight:700}}>{groupDir==="asc"?"↑":"↓"}</span>}
                        </div>
                      );
                    })}
                    <div style={{borderTop:"1px solid rgba(255,255,255,0.08)",margin:"4px 0"}} />
                    {SORT_OPTIONS.map(o=>{
                      const active = o.id===sortField;
                      return (
                        <div key={o.id} onClick={()=>{
                            if (active) { setGroupDir(d=>d==="desc"?"asc":"desc"); }
                            else { setSortField(o.id===groupId ? "" : o.id); setGroupDir("desc"); }
                            setShowSortM(false);
                          }}
                          style={{display:"flex",justifyContent:"space-between",padding:"9px 12px",borderRadius:8,fontSize:13,cursor:"pointer",color:active?"#7dd3fc":"rgba(232,244,253,0.75)",background:active?"rgba(14,165,233,0.15)":"transparent"}}>
                          <span>{o.label}</span>
                          {active && <span style={{fontWeight:700}}>{groupDir==="asc"?"↑":"↓"}</span>}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}

        {showFilterHelp && (
          <div style={{marginTop:8,background:"rgba(125,211,252,0.07)",border:"1px solid rgba(125,211,252,0.2)",borderRadius:10,padding:"10px 12px",fontSize:11,lineHeight:1.6,color:"rgba(232,244,253,0.7)"}}>
            <div style={{fontWeight:700,color:"#7dd3fc",marginBottom:4}}>Filter-Syntax</div>
            <div><b>UND</b> / <b>ODER</b> — z.B. <code>Fiesch ODER Rigi</code></div>
            <div><b>+wort</b> muss / <b>-wort</b> darf nicht — z.B. <code>2026 -tandem</code></div>
            <div><b>feld:wert</b> — <code>site:Fiesch</code>, <code>schirm:Wisp</code>, <code>pilot:…</code></div>
            <div><b>feld&gt;wert</b> / <b>&lt;</b> / <b>&gt;=</b> — <code>dauer&gt;2</code> (h), <code>dist&gt;30</code> (km), <code>höhe&gt;3000</code> (m), <code>rating&gt;=4</code>, <code>jahr&gt;2020</code></div>
            <div style={{marginTop:4,opacity:0.7}}>Kombinierbar: <code>site:Fiesch UND dauer&gt;2 -tandem</code></div>
          </div>
        )}
        {showSortMenu && (
          <div style={{marginTop:6,background:"#14253a",border:"1px solid rgba(255,255,255,0.12)",borderRadius:12,padding:6,maxHeight:280,overflowY:"auto",boxShadow:"0 8px 24px rgba(0,0,0,0.4)"}}>
            {SORT_OPTIONS.map(o=>(
              <div key={o.id} onClick={()=>{setSortId(o.id);setShowSortMenu(false);}}
                style={{padding:"9px 12px",borderRadius:8,fontSize:13,cursor:"pointer",color:o.id===sortId?"#7dd3fc":"rgba(232,244,253,0.75)",background:o.id===sortId?"rgba(14,165,233,0.15)":"transparent"}}>
                {o.label}
              </div>
            ))}
          </div>
        )}
      </div>
      )}

      {/* Multi row import */}
      <div style={{margin:"0 16px 10px"}}>
        {showRowImport && (
          <div style={{marginTop:6,background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:10,padding:10}}>
            <textarea value={rowImportText} onChange={e=>setRowImportText(e.target.value)}
              placeholder="Eine oder mehrere Zeilen aus Numbers/Excel/CSV hier einfügen (eine Zeile pro Flug, gleiche Spalten wie Flugbuch-CSV)…"
              style={{width:"100%",minHeight:90,background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,padding:8,color:"#e8f4fd",fontSize:11,fontFamily:"monospace",boxSizing:"border-box",resize:"vertical"}} />
            {rowImportText.trim() && (()=>{
              const rows = parseMultipleRows(rowImportText);
              if (!rows.length) return null;
              const okCount = rows.filter(r=>r.p && r.p._colCount>=40).length;
              const badCount = rows.length - okCount;
              return (
                <div style={{marginTop:6,fontSize:10,lineHeight:1.6}}>
                  <div style={{color:okCount>0?"rgba(74,222,128,0.8)":"rgba(248,113,113,0.8)"}}>
                    {rows.length} Zeile{rows.length!==1?"n":""} erkannt · {okCount} gültig{badCount>0?` · ${badCount} fehlerhaft`:""}
                  </div>
                  {rows.map((r,i)=>{
                    const ok = r.p && r.p._colCount>=40;
                    return (
                      <div key={i} style={{color:ok?"rgba(232,244,253,0.4)":"rgba(248,113,113,0.7)"}}>
                        Zeile {i+1}: {ok ? `✓ Flug ${r.p._nr||"(auto)"} — ${r.p.st||"—"}` : `✗ ${r.error || (r.p ? r.p._colCount+" Spalten (erwartet ≥40)" : "Fehler")}`}
                      </div>
                    );
                  })}
                </div>
              );
            })()}
            {rowImportError && <div style={{color:"#f87171",fontSize:11,marginTop:6}}>{rowImportError}</div>}
            <button onClick={()=>{
                if(!rowImportText.trim()){ setRowImportError("Bitte mindestens eine Zeile einfügen."); return; }
                const rows = parseMultipleRows(rowImportText);
                const valid = rows.filter(r=>r.p && r.p._colCount>=40);
                if (!valid.length) {
                  setRowImportError("Keine gültige Zeile gefunden. Bitte die komplette(n) Zeile(n) mit allen Spalten einfügen, inkl. leerer Zellen.");
                  return;
                }
                try {
                  let maxNr = flights.reduce((m,f)=>{
                    const n = parseInt((f.name||"").match(/\d+/)?.[0]||"0",10);
                    return n>m?n:m;
                  }, 0);
                  const newFlights = [];
                  for (const r of valid) {
                    const parsedNr = parseInt((r.p._nr||"").match(/\d+/)?.[0]||"",10);
                    let nr;
                    if (parsedNr) { nr = String(parsedNr); }
                    else { maxNr += 1; nr = String(maxNr); }
                    const nf = createFlightFromPDF(nr, r.p);
                    saveFlight(nf);
                    newFlights.push(nf);
                  }
                  setFlights(prev => {
                    const merged = [...newFlights, ...prev];
                    return merged.sort((a,b)=>
                      (parseInt((b.name||"").match(/\d+/)?.[0]||"0",10)) - (parseInt((a.name||"").match(/\d+/)?.[0]||"0",10)));
                  });
                  setRowImportText(""); setRowImportError(""); setShowRowImport(false);
                  if (newFlights.length === 1) {
                    setSelected(newFlights[0]); setInlinePassagier(newFlights[0].customFields?.passagier||""); setDetailReturnView("list"); setView("detail");
                  }
                } catch(e) { setRowImportError("Fehler beim Verarbeiten: "+e.message); }
              }}
              style={{marginTop:8,width:"100%",background:"rgba(34,197,94,0.15)",border:"1px solid rgba(34,197,94,0.3)",borderRadius:8,padding:"8px",color:"#4ade80",fontSize:13,fontWeight:700,cursor:"pointer"}}>
              + Flüge aus Zeile(n) erstellen
            </button>
          </div>
        )}
      </div>
      </div>

      <div ref={statsBlockRef} style={{position:"sticky",top:titleBarHeight,zIndex:9,background:"#040e20",padding:"0 16px 8px"}}>
          <div onClick={()=>setShowSearchStats(s=>!s)}
            style={{display:"flex",alignItems:"center",gap:6,fontSize:14,fontWeight:700,color:"rgba(232,244,253,0.6)",cursor:"pointer"}}>
            <span><span style={{color:"#f5a623"}}>{activeViewName || "Standard"}, </span><span style={filterText.trim()?{color:"#f87171"}:undefined}>{filteredFlights.length} Flüge</span></span>
            {filteredFlights.length>0 && <span style={{fontSize:13}}>{showSearchStats?"▾":"▸"}</span>}
          </div>
          {showSearchStats && filteredFlights.length>0 && (() => {
            const statsMap = new Map(computeSearchStats(filteredFlights).map(s=>[s.key,s]));
            const visible = searchStatsColumns.filter(c=>c.enabled).map(c=>statsMap.get(c.key)).filter(Boolean);
            return (
              <div onClick={()=>setShowSearchStatsConfig(true)} title="Statistik-Werte bearbeiten"
                style={{marginTop:5,background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:9,padding:"7px 10px",display:"grid",gridTemplateColumns:"1fr 1fr",columnGap:14,rowGap:3,cursor:"pointer"}}>
                {visible.map(s => (
                  <div key={s.key} style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",gap:6,minWidth:0}}>
                    <span style={{fontSize:10,color:"rgba(232,244,253,0.4)",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{s.label}</span>
                    <span style={{fontSize:11,color:"rgba(232,244,253,0.8)",fontWeight:600,textAlign:"right",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",flexShrink:0}}>{s.value}</span>
                  </div>
                ))}
              </div>
            );
          })()}
        </div>

      {/* Flight list — generic two-level grouping (Gr. 1° outer, Gr. 2°
          nested inside). Both levels independently optional ("Keine" =
          off); if only Gr. 2° is set while Gr. 1° is "Keine", Gr. 2°
          becomes the sole grouping level instead of staying nested under
          an empty outer level. */}
      <div style={{padding:"4px 0 16px"}}>
        {flights.length===0&&(
          <div style={{textAlign:"center",padding:"60px 20px",color:"rgba(232,244,253,0.25)"}}>
            <div style={{fontSize:48,marginBottom:12}}>✈️</div>
            <div style={{fontSize:16,fontWeight:600,marginBottom:6}}>Noch keine Flüge</div>
            <div style={{fontSize:13}}>CSV importieren oder IGC-Dateien ablegen</div>
          </div>
        )}
        {(() => {
          const renderFlightRows = (list) => sortFlights(list, sortId, sortDir).map(f => (
            (minimalView && !isWide) ? (
              <FlightRowMinimal key={f.id} f={f}
                selectMode={selectMode} isSelected={selectedIds.has(f.id)}
                onToggleSelect={id=>setSelectedIds(prev=>{const n=new Set(prev);n.has(id)?n.delete(id):n.add(id);return n;})}
                onClick={()=>{setSelected(f);setInlinePassagier(f.customFields?.passagier||"");setDetailReturnView("list");setView("detail");}} />
            ) : (
              <FlightRow key={f.id} f={f} isLongest={f.id===longestId} sortId={sortId} reiseLabel={reiseLabels.get(f.id)} isWide={isWide}
                selectMode={selectMode} isSelected={selectedIds.has(f.id)}
                onToggleSelect={id=>setSelectedIds(prev=>{const n=new Set(prev);n.has(id)?n.delete(id):n.add(id);return n;})}
                onClick={()=>{setSelected(f);setInlinePassagier(f.customFields?.passagier||"");setDetailReturnView("list");setView("detail");}} />
            )
          ));
          // levels: array of remaining group descriptors to apply, outer first.
          const renderLevel = (list, levels, prefix, depth) => {
            if (levels.length === 0) return renderFlightRows(list);
            const [lvl, ...rest] = levels;
            if (!lvl.id) return renderLevel(list, rest, prefix, depth);
            const keyOf = f => sortFieldValue(f, lvl.id) || "—";
            const rawKeys = [...new Set(list.map(keyOf))];
            const sortField = lvl.sortField || lvl.id;
            // Sorting by the group's OWN field ("Name", or explicitly picking
            // the same field the level groups by) must compare the group key
            // itself directly — every flight in a group shares that exact
            // value by definition, so running it through groupOrderValue's
            // aggregate would sum an identical value N times for additive
            // fields (e.g. a 4★ group with many flights summing higher than
            // a 5★ group with few, sorting 4★ before 5★). Only a genuinely
            // different sort-by field needs the cross-flight aggregate.
            const scored = rawKeys.map(key => {
              const groupFlights = list.filter(f => keyOf(f) === key);
              const order = sortField === lvl.id ? key : groupOrderValue(groupFlights, sortField);
              return { key, groupFlights, order };
            });
            const numericOrder = scored.every(g => typeof g.order === "number");
            scored.sort((a,b) => {
              const cmp = numericOrder ? (a.order - b.order) : String(a.order).localeCompare(String(b.order), "de", {numeric:true, sensitivity:"base"});
              return lvl.dir === "desc" ? -cmp : cmp;
            });
            return scored.map(({key, groupFlights}, scoredIdx) => {
              const collapseKey = prefix + "|" + key;
              const isCollapsed = lvl.collapsed.has(collapseKey);
              const label = groupFlights.length ? formatSortValue(groupFlights[0], lvl.id) : key;
              const sec = groupFlights.reduce((s,f)=>s+(f.durationSec||parseDurForList(f.durationStr)),0);
              const h = Math.floor(sec/3600), m = String(Math.floor((sec%3600)/60)).padStart(2,"0");
              const biplace = depth===0 ? groupFlights.filter(f=>(f.customFields?.passagier||"").trim()).length : 0;
              return (
                <div key={key}>
                  <div ref={depth===0 && scoredIdx===0 ? group1HeaderRef : null}
                    onClick={()=>{
                      if (selectMode) {
                        const ids = groupFlights.map(f=>f.id);
                        const allSelected = ids.every(id=>selectedIds.has(id));
                        setSelectedIds(prev=>{
                          const n = new Set(prev);
                          ids.forEach(id => allSelected ? n.delete(id) : n.add(id));
                          return n;
                        });
                      } else {
                        lvl.setCollapsed(s=>{const n=new Set(s);n.has(collapseKey)?n.delete(collapseKey):n.add(collapseKey);return n;});
                      }
                    }}
                    style={depth===0
                      ? {display:"flex",justifyContent:"space-between",alignItems:"center",padding:"8px 16px",cursor:"pointer",background:"#0a1628",borderBottom:"1px solid rgba(255,255,255,0.04)",position:"sticky",top:titleBarHeight+(filterText.trim()?statsBlockHeight:0),zIndex:8}
                      : {display:"flex",justifyContent:"space-between",alignItems:"center",padding:"6px 16px 6px 28px",cursor:"pointer",background:"#0d1b30",borderBottom:"1px solid rgba(255,255,255,0.03)",position:"sticky",top:titleBarHeight+(filterText.trim()?statsBlockHeight:0)+group1HeaderHeight,zIndex:7}}>
                    <div style={{display:"flex",alignItems:"center",gap:8}}>
                      {selectMode && depth===0 && (() => {
                        const ids = groupFlights.map(f=>f.id);
                        const allSelected = ids.length>0 && ids.every(id=>selectedIds.has(id));
                        return (
                          <div style={{flexShrink:0,width:18,height:18,borderRadius:5,border:`2px solid ${allSelected?"#7dd3fc":"rgba(232,244,253,0.3)"}`,background:allSelected?"#7dd3fc":"transparent",display:"flex",alignItems:"center",justifyContent:"center"}}>
                            {allSelected && <span style={{color:"#0a1628",fontSize:11,fontWeight:900}}>✓</span>}
                          </div>
                        );
                      })()}
                      <span style={depth===0 ? {fontWeight:700,color:"#7dd3fc",fontSize:14} : {fontWeight:600,color:"rgba(125,211,252,0.75)",fontSize:12}}>
                        {label} · {groupFlights.length}{depth===0?" Flüge":""}{biplace>0&&<span style={{color:"#fcd34d",fontSize:11,fontWeight:600}}> · {biplace} Biplace</span>}
                      </span>
                    </div>
                    <span style={{fontSize:depth===0?12:11,color:"rgba(232,244,253,0.35)"}}>{depth===0&&sec>0?`${h}h${m}m `:""}{isCollapsed?"▸":"▾"}</span>
                  </div>
                  {!isCollapsed && renderLevel(groupFlights, rest, collapseKey, depth+1)}
                </div>
              );
            });
          };
          const levels = [
            { id: group1Id, dir: group1Dir, sortField: group1SortField, collapsed: collapsed1, setCollapsed: setCollapsed1 },
            { id: group2Id, dir: group2Dir, sortField: group2SortField, collapsed: collapsed2, setCollapsed: setCollapsed2 },
          ];
          return renderLevel(filteredFlights, levels, "ROOT", 0);
        })()}
      </div>
      {showFieldEditor&&<FieldEditor customFieldDefs={customFieldDefs} onSave={handleSaveFields} onClose={()=>setShowFieldEditor(false)} />}
    </div>
  );
}
