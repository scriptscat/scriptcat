import { useCallback, useEffect, useMemo, useState } from "react";
import { Download, Eye, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { notify } from "@App/pages/components/ui/toast";
import { RESOURCE_CHUNK_BYTES, RESOURCE_LIST_PAGE_SIZE, type ResourceListItem } from "@App/app/repo/resource";
import { fetchScript, resourceClient } from "@App/pages/store/features/script";
import { formatBytes, makeBlobURL } from "@App/pkg/utils/utils";
import { Badge } from "@App/pages/components/ui/badge";
import { Button } from "@App/pages/components/ui/button";
import { DataPanel, DataPanelEmpty, DataPanelHeader, DataPanelRow } from "@App/pages/components/ui/data-panel";
import { Popconfirm } from "@App/pages/components/ui/popconfirm";
import { SearchInput } from "@App/pages/components/ui/search-input";
import { TooltipIconButton } from "@App/pages/components/ui/tooltip-icon-button";
import { createPreloadableQuery } from "@App/pages/preloadable-query";
import ResourcePreviewDialog, { getResourceDisplayName } from "./ResourcePreviewDialog";

type ResItem = ResourceListItem;

// 资源类型 -> 展示用的元数据标记
const TYPE_BADGE: Record<string, string> = {
  require: "@require",
  "require-css": "@require-css",
  resource: "@resource",
};

const EMPTY_RESOURCES: ResItem[] = [];

const resourcePaneQuery = createPreloadableQuery<string, ResItem[]>({
  key: (uuid) => uuid,
  load: async (uuid, signal) => {
    const script = await fetchScript(uuid);

    if (signal.aborted || !script) return [];

    const items: ResItem[] = [];
    let offset = 0;
    for (;;) {
      if (signal.aborted) {
        throw new DOMException("ResourcePane preload aborted", "AbortError");
      }
      const page = await resourceClient.getScriptResources(script, offset, RESOURCE_LIST_PAGE_SIZE);
      items.push(...page.items);
      if (page.nextOffset === undefined) return items;
      offset = page.nextOffset;
    }
  },
});

function preloadResourcePane(uuid: string): Promise<ResItem[]> {
  return resourcePaneQuery.preload(uuid);
}

export function invalidateResourcePane(uuid?: string) {
  resourcePaneQuery.invalidate(uuid);
}

export function usePreloadResourcePane(uuid?: string) {
  const { t } = useTranslation();
  useEffect(() => {
    if (!uuid) return;
    void preloadResourcePane(uuid).catch((e) => {
      if (e instanceof DOMException && e.name === "AbortError") return;
      notify.error(`${t("script:operation_failed")}: ${e instanceof Error ? e.message : String(e)}`);
    });
    return () => invalidateResourcePane(uuid);
  }, [uuid, t]);
}

function downloadFileName(url: string): string {
  return url.split("/").pop() || url;
}

export interface ResourcePaneProps {
  uuid: string;
}

export default function ResourcePane({ uuid }: ResourcePaneProps) {
  const { t } = useTranslation();
  const [keyword, setKeyword] = useState("");
  const [previewItem, setPreviewItem] = useState<{ uuid: string; resource: ResItem } | null>(null);
  const resources = resourcePaneQuery.useQuery(uuid);
  const list = resources.data ?? EMPTY_RESOURCES;
  const previewResource = previewItem?.uuid === uuid ? previewItem.resource : null;

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return kw
      ? list.filter((r) =>
          [r.key, r.url, getResourceDisplayName(r), r.contentType, TYPE_BADGE[r.type] ?? r.type]
            .join(" ")
            .toLowerCase()
            .includes(kw)
        )
      : list;
  }, [list, keyword]);

  const totalBytes = useMemo(() => list.reduce((s, r) => s + r.byteSize, 0), [list]);

  const onDelete = useCallback(
    (resource: ResItem) => {
      resourceClient
        .deleteResource(resource.url)
        .then(() => {
          resources.setData((prev) => (prev ?? EMPTY_RESOURCES).filter((r) => r.key !== resource.key));
          notify.success(t("delete_success"));
        })
        .catch((e) => notify.error(`${t("editor:delete_failed")}: ${e.message}`));
    },
    [resources, t]
  );

  const onClear = useCallback(() => {
    // 同一 URL 可能对应多行，存储里只有一条记录，重复删除会报错
    const urls = [...new Set(list.map((r) => r.url))];
    Promise.all(urls.map((u) => resourceClient.deleteResource(u)))
      .then(() => {
        resources.setData([]);
        notify.success(t("editor:clear_success"));
      })
      .catch((e) => notify.error(`${t("editor:delete_failed")}: ${e.message}`));
  }, [list, resources, t]);

  const onDownload = useCallback(
    (r: ResItem) => {
      void (async () => {
        const chunks: ArrayBuffer[] = [];
        let offset = 0;
        while (offset < r.byteSize) {
          const chunk = await resourceClient.getResourceChunk({
            uuid,
            url: r.url,
            offset,
            length: Math.min(RESOURCE_CHUNK_BYTES, r.byteSize - offset),
          });
          if (chunk.offset !== offset || chunk.total !== r.byteSize || chunk.length === 0) {
            throw new Error("resource chunk response is inconsistent");
          }
          const binary = atob(chunk.base64);
          const bytes = new Uint8Array(binary.length);
          for (let index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.charCodeAt(index);
          }
          chunks.push(bytes.buffer as ArrayBuffer);
          offset += chunk.length;
        }
        const url = await makeBlobURL({
          blob: new Blob(chunks, { type: r.contentType }),
          persistence: false,
        });
        await chrome.downloads.download({ url: url as string, saveAs: true, filename: downloadFileName(r.key) });
      })().catch((e) => notify.error(`${t("script:operation_failed")}: ${e.message}`));
    },
    [t, uuid]
  );

  return (
    <div className="h-full overflow-y-auto scrollbar-custom px-4 py-4 md:px-8 md:py-5">
      <div className="flex flex-col gap-4">
        {/* 工具栏：搜索 + 计数 + 清空（移动端搜索独占一行） */}
        <div className="flex flex-col gap-2.5 md:flex-row md:items-center">
          <SearchInput
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onClear={() => setKeyword("")}
            placeholder={t("editor:search_resource")}
            aria-label={t("editor:search_resource")}
            className="h-8 w-full md:w-64"
            inputClassName="text-xs"
          />
          <div className="flex flex-wrap items-center gap-2.5 md:ml-auto">
            <span className="text-xs text-muted-foreground">
              {t("editor:resource_count", { count: list.length, size: formatBytes(totalBytes) })}
            </span>
            <Popconfirm
              description={t("confirm_clear_resource")}
              destructive
              confirmText={t("confirm")}
              cancelText={t("editor:cancel")}
              onConfirm={onClear}
            >
              <Button
                size="sm"
                variant="outline"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                disabled={list.length === 0}
              >
                <Trash2 className="size-3.5" />
                {t("clear")}
              </Button>
            </Popconfirm>
          </div>
        </div>

        {/* 表格：移动端每行竖排成卡片（列宽固定的表头在窄屏会互相重叠，故隐藏） */}
        <DataPanel>
          <DataPanelHeader className="hidden md:flex">
            <span className="min-w-0 flex-1">{t("editor:resource")}</span>
            <span className="w-52 shrink-0">{t("editor:mime_type")}</span>
            <span className="w-20 shrink-0">{t("size")}</span>
            <span className="w-24 shrink-0 text-right">{t("action")}</span>
          </DataPanelHeader>

          {filtered.length === 0 ? (
            <DataPanelEmpty>{t("no_data")}</DataPanelEmpty>
          ) : (
            filtered.map((r) => (
              <DataPanelRow key={r.key} className="flex-col items-stretch gap-2 md:flex-row md:items-center md:gap-3">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-foreground" title={getResourceDisplayName(r)}>
                      {getResourceDisplayName(r)}
                    </span>
                    <Badge variant="secondary" className="shrink-0 font-mono text-[10px]">
                      {TYPE_BADGE[r.type] ?? r.type}
                    </Badge>
                  </div>
                  <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground" title={r.url}>
                    {r.url}
                  </span>
                </div>
                <div className="flex min-w-0 items-center justify-between gap-2 md:contents">
                  <span
                    className="min-w-0 truncate font-mono text-muted-foreground md:w-52 md:flex-none md:shrink-0"
                    title={r.contentType}
                  >
                    {r.contentType || "-"}
                  </span>
                  <span className="shrink-0 font-mono text-muted-foreground md:w-20 md:shrink-0">
                    {formatBytes(r.byteSize)}
                  </span>
                  <div className="flex shrink-0 items-center justify-end gap-2 md:w-24 md:gap-1 md:shrink-0">
                    <TooltipIconButton
                      label={t("editor:view_resource")}
                      icon={Eye}
                      size="icon-xs"
                      className="size-11 p-0 [&_svg]:size-5 md:size-6 md:[&_svg]:size-3"
                      onClick={() => setPreviewItem({ uuid, resource: r })}
                    />
                    <TooltipIconButton
                      label={t("download")}
                      icon={Download}
                      size="icon-xs"
                      className="size-11 p-0 [&_svg]:size-5 md:size-6 md:[&_svg]:size-3"
                      onClick={() => onDownload(r)}
                    />
                    <Popconfirm
                      description={t("confirm_delete_resource")}
                      destructive
                      confirmText={t("delete")}
                      cancelText={t("editor:cancel")}
                      side="left"
                      onConfirm={() => onDelete(r)}
                    >
                      <TooltipIconButton
                        label={t("delete")}
                        icon={Trash2}
                        size="icon-xs"
                        className="size-11 p-0 [&_svg]:size-5 md:size-6 md:[&_svg]:size-3"
                        destructive
                      />
                    </Popconfirm>
                  </div>
                </div>
              </DataPanelRow>
            ))
          )}
        </DataPanel>
      </div>
      {previewResource && (
        <ResourcePreviewDialog
          uuid={uuid}
          resource={previewResource}
          onOpenChange={(open) => !open && setPreviewItem(null)}
          onDownload={onDownload}
        />
      )}
    </div>
  );
}
