/* 圆与多边形环的相交判定。
   用在「选 0.5 公里时，被圆切掉一半的校区/商场也要整片算进来」这条口径上。

   三条判据，任一成立即相交：
     ① 任一顶点在圆内 —— 圆的角被环包住；
     ② 圆心在环内 —— 整片地落在圆里；
     ③ 任一条边到圆心的最近距离 ≤ 半径 —— 圆从环的中间切过去，两头都在圈外。

   只判 ① 会漏掉最常见的那一种几何：圆心在一条街外、圆切过校区的边缘，
   所有顶点都在圈外、圆心也在圈外，但校区确实被切开了一半。
   这正是用户说「一个 AOI 一部分纳入，那也要纳入」时指的场面。

   距离用等距投影算：以圆心为原点把经纬度换成米，0.5–5 公里尺度上
   与 haversine 的差在 0.1% 以内，但代码少一个三角函数循环。 */

const M_PER_DEG_LAT = 111320;

function toXY(lng, lat, originLng, originLat, kx) {
  return [(lng - originLng) * M_PER_DEG_LAT * kx, (lat - originLat) * M_PER_DEG_LAT];
}

/* 射线法。与 store.mjs 里的同一套判据，这里为了不把数据层依赖带进工具层而重写一份。 */
export function pointInRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/* 点到线段的距离（平面）。用于判据 ③。 */
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (!len2) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function ringValid(ring) {
  return Array.isArray(ring) && ring.length >= 3
    && ring.every((p) => Array.isArray(p) && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])));
}

/* ring: [[lng,lat], ...]；center: [lng,lat]；radiusM: 米 */
export function ringIntersectsCircle(ring, center, radiusM) {
  if (!ringValid(ring)) return false;
  const r = Number(radiusM);
  const clng = Number(center && center[0]);
  const clat = Number(center && center[1]);
  if (!(r > 0) || !Number.isFinite(clng) || !Number.isFinite(clat)) return false;

  const kx = Math.cos((clat * Math.PI) / 180);
  const pts = ring.map((p) => toXY(Number(p[0]), Number(p[1]), clng, clat, kx));

  /* ① 顶点在圆内 */
  for (const [x, y] of pts) if (x * x + y * y <= r * r) return true;

  /* ② 圆心在环内 */
  if (pointInRing([0, 0], pts)) return true;

  /* ③ 边与圆相交 */
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    if (segDist(0, 0, pts[j][0], pts[j][1], pts[i][0], pts[i][1]) <= r) return true;
  }
  return false;
}

/* 环的大致直径（米），给「这块 AOI 有多大」一句话用 */
export function ringSpanM(ring) {
  if (!ringValid(ring)) return 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const lat0 = Number(ring[0][1]);
  const kx = Math.cos((lat0 * Math.PI) / 180);
  for (const p of ring) {
    const [x, y] = toXY(Number(p[0]), Number(p[1]), Number(ring[0][0]), lat0, kx);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return Math.round(Math.max(maxX - minX, maxY - minY));
}
