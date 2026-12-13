/**
 * 有界 `Map` 的 LRU 三条操作：命中刷新热度、满额淘汰最旧、写入。
 * 住一处是为了让「哪一条被挤掉」在全部缓存上同一口径——顺序即行为，别在各调用点重抄。
 */

/** 读：命中后删了重插到尾部（刷新热度）；未命中回 `undefined`。 */
export function lruTouch<K, V>(map: Map<K, V>, key: K): V | undefined {
  const hit = map.get(key)
  if (hit === undefined) return undefined
  map.delete(key)
  map.set(key, hit)
  return hit
}

/** 满额先删最旧（只删一条）；容量关闭的短路由调用方负责。 */
export function lruEvictOldest<K, V>(map: Map<K, V>, limit: number): void {
  if (map.size >= limit) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

/** 写：先按上限淘汰最旧，再落键。 */
export function lruInsert<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  lruEvictOldest(map, limit)
  map.set(key, value)
}
