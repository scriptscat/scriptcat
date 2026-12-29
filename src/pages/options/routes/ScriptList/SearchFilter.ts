import type { ScriptSearchResult, SearchType } from "@App/app/service/service_worker/types";
import { requestFilterResult } from "@App/pages/store/features/script";

export type SearchFilterRequest = { type: SearchType; keyword: string; bySelect?: boolean };

// 最近一个关键词的查询（含进行中的）。按 Promise 缓存而不是先记关键词再填结果：
// 列表数据加载完会以同一关键词再过滤一次，此时查询可能还没返回，必须等到同一份结果，不能读到空缓存。
let latest: { keyword: string; hits: Promise<Map<string, ScriptSearchResult>> } | undefined;

const queryHits = (keyword: string) => {
  if (latest?.keyword === keyword) return latest.hits;
  const hits = requestFilterResult({ value: keyword }).then(
    (res) => new Map((res ?? []).map((result) => [result.uuid, result]))
  );
  const query = { keyword, hits };
  latest = query;
  // 失败的查询不缓存，下次以同一关键词过滤时重新请求
  hits.catch(() => {
    if (latest === query) latest = undefined;
  });
  return hits;
};

export class SearchFilter {
  /** 查询关键词命中的脚本，返回判断某个脚本是否命中的函数；无关键词时全部命中 */
  static async match(req: SearchFilterRequest): Promise<(uuid: string) => boolean> {
    if (!req.keyword.trim()) {
      latest = undefined;
      return () => true;
    }
    const hits = await queryHits(req.keyword);
    const field = req.type === "script_code" ? "code" : req.type;
    return (uuid) => hits.get(uuid)?.[field] ?? false;
  }
}
