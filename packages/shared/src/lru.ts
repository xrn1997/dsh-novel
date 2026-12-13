/**
 * 有界 `Map` 的 LRU 三条操作（零外部依赖）：命中刷新热度、写入刷新已有键或满额淘汰最旧。
 * 住一处是为了让「哪一条被挤掉」在引擎与服务侧保持同一口径。
 */

/** 读：命中后删了重插到尾部（刷新热度）；未命中回 `undefined`。 */
export function lruTouch<K, V>(map: Map<K, V>, key: K): V | undefined {
  const hit = map.get(key)
  if (hit === undefined) return undefined
  map.delete(key)
  map.set(key, hit)
  return hit
}

/** 满额先删最旧（只删一条）；容量 <= 0 的短路由调用方负责。 */
export function lruEvictOldest<K, V>(map: Map<K, V>, limit: number): void {
  if (map.size >= limit) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

/** 写：已有键先删除刷新热度（不误逐出其他条目），新键在满额时先淘汰最旧再写入。 */
export function lruInsert<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (limit <= 0) return
  if (map.has(key)) {
    map.delete(key)
    map.set(key, value)
    return
  }
  while (map.size >= limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  map.set(key, value)
}
