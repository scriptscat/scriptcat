export type ScriptSites = {
  allSites: boolean;
  /** 只含主机名，不含路径和查询参数：这份结果会交给文档站页面，路径里可能带有用户相关的信息 */
  hosts: string[];
};

const ALL_SITES_HOST = /^\*?$/;

export const summarizeScriptSites = (metadata: { match?: string[]; include?: string[] }): ScriptSites => {
  const result: ScriptSites = { allSites: false, hosts: [] };
  for (const raw of [...(metadata.match || []), ...(metadata.include || [])]) {
    const rule = raw.trim();
    if (rule === "*" || rule === "<all_urls>") {
      result.allSites = true;
      continue;
    }
    if (rule.startsWith("/") && rule.endsWith("/")) continue;
    const m =
      rule.match(/^(?:\*|https?\*?):\/\/([^/?#]*)/i) ||
      rule.match(/^\*?\.?((?:[-a-z0-9]+|\*)(?:\.(?:[-a-z0-9]+|\*))+)/i);
    if (!m) continue;
    const host = m[1]
      .replace(/:[\d*]+$/, "")
      .toLowerCase()
      .replace(/^\*\./, "")
      .replace(/^www\./, "");
    if (ALL_SITES_HOST.test(host)) {
      result.allSites = true;
      continue;
    }
    if (!result.hosts.includes(host)) result.hosts.push(host);
  }
  return result;
};
