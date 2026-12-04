// Map tiles (ADR-0008, ADR-0026, ADR-0033): read here in the core worker,
// from our own origin only, so no map request leaves for a third party and
// networking stays off the UI thread. Two sources:
// - a PMTiles file an operator put on the server (read by HTTP range);
// - otherwise the server's on-demand tiles, which it downloads by area the
//   first time a location there is shared or shown.
import { PMTiles } from 'pmtiles'
import { credentialGeneration, withAuthenticatedResponse } from './api'

/** Where the server (nginx) serves an operator's basemap, if there is one. */
export const BASEMAP_URL = '/tiles/basemap.pmtiles'
/** Areas the server downloads at once are zoom-10 tiles (about 40 km). */
export const AREA_ZOOM = 10
/** How long a map waits for its area to download. */
const AREA_WAIT_MS = 120_000

export type MapInfo = { available: false } | { available: true; minZoom: number; maxZoom: number }

type Source = { kind: 'basemap'; info: MapInfo } | { kind: 'server'; info: MapInfo } | { kind: 'none'; info: MapInfo }

let archive: PMTiles | undefined
const prepared = new Map<string, { token: string; generation: number }>()
let source: { token?: string; generation?: number; promise: Promise<Source> } | undefined

function basemap(): PMTiles {
  archive ??= new PMTiles(new URL(BASEMAP_URL, self.location.href).href)
  return archive
}

async function find(token: string | undefined): Promise<Source> {
  const generation = token === undefined ? undefined : credentialGeneration(token)
  try {
    const h = await basemap().getHeader()
    return { kind: 'basemap', info: { available: true, minZoom: h.minZoom, maxZoom: h.maxZoom } }
  } catch {
    archive = undefined
  }
  if (token && credentialGeneration(token) === generation) {
    const body = await withAuthenticatedResponse('/v1/tiles/info', token, { headers: { authorization: `Bearer ${token}` } }, async (res) =>
      res.ok ? (await res.json()) as { on_demand: boolean; max_zoom: number } : undefined).catch(() => undefined)
    if (credentialGeneration(token) === generation && body?.on_demand) return { kind: 'server', info: { available: true, minZoom: 0, maxZoom: body.max_zoom } }
  }
  return { kind: 'none', info: { available: false } }
}

function current(token: string | undefined): Promise<Source> {
  const generation = token === undefined ? undefined : credentialGeneration(token)
  if (source && source.token === token && source.generation === generation) return source.promise
  const next: NonNullable<typeof source> = { token, generation, promise: find(token).then((s) => {
    // A stale discovery must not clear or replace a newer credential's probe.
    if (s.kind === 'none' && source === next) source = undefined
    return s
  }) }
  source = next
  return next.promise
}

/** Whether maps can be drawn here, and their zoom range. */
export async function mapInfo(token?: string): Promise<MapInfo> {
  return (await current(token)).info
}

/** One vector tile, decompressed, or undefined where the map has none. */
export async function tile(z: number, x: number, y: number, token?: string): Promise<Uint8Array | undefined> {
  const generation = token === undefined ? undefined : credentialGeneration(token)
  const s = await current(token)
  if (s.kind === 'basemap') {
    const data = await basemap().getZxy(z, x, y)
    return data && new Uint8Array(data.data)
  }
  if (s.kind !== 'server' || !token) return undefined
  const until = Date.now() + AREA_WAIT_MS
  for (;;) {
    if (credentialGeneration(token) !== generation) return undefined
    const result = await withAuthenticatedResponse(`/v1/tiles/${z}/${x}/${y}`, token, { headers: { authorization: `Bearer ${token}` } }, async (res) => ({
      status: res.status, after: Number(res.headers.get('retry-after') ?? '3'),
      data: res.status === 200 ? new Uint8Array(await res.arrayBuffer()) : undefined,
    }))
    if (credentialGeneration(token) !== generation) return undefined
    if (result.status === 200) return result.data
    // The area is downloading: wait and ask again.
    if (result.status !== 202 || Date.now() > until) return undefined
    await new Promise((r) => setTimeout(r, Math.min(10, Math.max(1, result.after)) * 1000))
  }
}

/** The tile of zoom `z` holding a point (Web Mercator, as map tiles are cut). */
export function tileAt(latitude: number, longitude: number, z: number): { x: number; y: number } {
  const n = 2 ** z
  const lat = (Math.max(-85.0511, Math.min(85.0511, latitude)) * Math.PI) / 180
  const x = Math.floor(((longitude + 180) / 360) * n)
  const y = Math.floor(((1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2) * n)
  return { x: Math.min(n - 1, Math.max(0, x)), y: Math.min(n - 1, Math.max(0, y)) }
}

/**
 * Gets a shared location's area onto the server before anyone opens its
 * map: asks for its zoom-10 tile, which starts the area's download. Only
 * with on-demand tiles; never waits.
 */
export function prepareArea(latitude: number, longitude: number, token: string | undefined) {
  if (!token) return
  const { x, y } = tileAt(latitude, longitude, AREA_ZOOM)
  const key = `${x}/${y}`
  const generation = credentialGeneration(token)
  const alreadyPrepared = () => { const entry = prepared.get(key); return entry?.token === token && entry.generation === generation }
  // Once per area and credential: live locations otherwise ask on every move.
  if (alreadyPrepared()) return
  void current(token).then((s) => {
    if (s.kind !== 'server' || credentialGeneration(token) !== generation || alreadyPrepared()) return
    const entry = { token, generation }
    prepared.set(key, entry)
    void withAuthenticatedResponse(`/v1/tiles/${AREA_ZOOM}/${x}/${y}`, token, { headers: { authorization: `Bearer ${token}` } }, async (res) => res.ok).then((accepted) => {
      if ((!accepted || credentialGeneration(token) !== generation) && prepared.get(key) === entry) prepared.delete(key)
    }, () => { if (prepared.get(key) === entry) prepared.delete(key) })
  }).catch(() => undefined)
}

/** A location from a message, if its numbers make sense. */
export function safeLocation(
  latitude: number,
  longitude: number,
  accuracyM: number,
  label: string,
): { latitude: number; longitude: number; accuracyM: number; label?: string } | undefined {
  const ok =
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180 &&
    Number.isFinite(accuracyM) &&
    accuracyM >= 0 &&
    accuracyM <= 100_000
  if (!ok) return undefined
  const cleaned = label.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100)
  return { latitude, longitude, accuracyM: Math.round(accuracyM), label: cleaned || undefined }
}
