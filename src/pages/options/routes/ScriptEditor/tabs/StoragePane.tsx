import { useCallback, useEffect, useMemo, useState } from "react";
import { Braces, Database, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { notify } from "@App/pages/components/ui/toast";
import { fetchScript, valueClient } from "@App/pages/store/features/script";
import { subscribeScriptValueChange } from "@App/pages/store/features/value_change";
import { valueType } from "@App/pkg/utils/utils";
import { encodeRValue, type TKeyValuePair } from "@App/pkg/utils/message_value";
import { cn } from "@App/pkg/utils/cn";
import { Button } from "@App/pages/components/ui/button";
import { DataPanel, DataPanelEmpty, DataPanelHeader, DataPanelRow } from "@App/pages/components/ui/data-panel";
import { Input } from "@App/pages/components/ui/input";
import { SearchInput } from "@App/pages/components/ui/search-input";
import { StateScreen } from "@App/pages/components/ui/state-screen";
import { TooltipIconButton } from "@App/pages/components/ui/tooltip-icon-button";
import { Popconfirm } from "@App/pages/components/ui/popconfirm";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@App/pages/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@App/pages/components/ui/select";
import { createPreloadableQuery } from "@App/pages/preloadable-query";
import { StorageValueEditor } from "./StorageValueEditor";

type Row = { key: string; value: unknown };
type StorageRecord = Record<string, unknown>;
type ValType = "string" | "number" | "boolean" | "object";
const TYPES: ValType[] = ["string", "number", "boolean", "object"];
const EMPTY_ROWS: Row[] = [];

async function loadRows(uuid: string, signal?: AbortSignal): Promise<Row[]> {
  const script = await fetchScript(uuid);
  if (signal?.aborted || !script) return [];

  const record = await valueClient.getScriptValue(script);
  if (signal?.aborted) throw new DOMException("StoragePane preload aborted", "AbortError");

  return toRows(record);
}

const storagePaneQuery = createPreloadableQuery<string, Row[]>({ key: (uuid) => uuid, load: loadRows });

const toRows = (record: StorageRecord): Row[] => Object.keys(record).map((key) => ({ key, value: record[key] }));
const toRecord = (rows: Row[]): StorageRecord => Object.fromEntries(rows.map((r) => [r.key, r.value]));
const toText = (record: StorageRecord) => JSON.stringify(record, null, 2);

/** 从 base 到 next 改动过的键；next 中不存在的键以 undefined 表示删除 */
function diffRecord(base: StorageRecord, next: StorageRecord): Row[] {
  const changed = toRows(next).filter(
    ({ key, value }) => !Object.hasOwn(base, key) || JSON.stringify(base[key]) !== JSON.stringify(value)
  );
  const removed = Object.keys(base).filter((key) => !Object.hasOwn(next, key));
  return [...changed, ...removed.map((key) => ({ key, value: undefined }))];
}

function applyChanges(base: StorageRecord, changes: Row[]): StorageRecord {
  const next = { ...base };
  for (const { key, value } of changes) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next;
}

export function preloadStoragePane(uuid: string): Promise<Row[]> {
  return storagePaneQuery.preload(uuid);
}

export function invalidateStoragePane(uuid?: string) {
  storagePaneQuery.invalidate(uuid);
}

export function usePreloadStoragePane(uuid?: string) {
  const { t } = useTranslation();
  useEffect(() => {
    if (!uuid) return;
    void preloadStoragePane(uuid).catch((error) => {
      if (error instanceof DOMException && error.name === "AbortError") return;
      notify.error(`${t("script:operation_failed")}: ${error instanceof Error ? error.message : String(error)}`);
    });
    return () => invalidateStoragePane(uuid);
  }, [uuid, t]);
}

function displayValue(v: unknown): string {
  return typeof v === "object" && v !== null ? JSON.stringify(v) : String(v);
}

function editValue(v: unknown): string {
  return typeof v === "object" && v !== null ? JSON.stringify(v, null, 2) : String(v);
}

function getValueEditorLanguage(type: ValType): "json" | "plaintext" {
  return type === "object" ? "json" : "plaintext";
}

// 储存值类型徽章配色（令牌定义于 src/index.css，随明暗主题自动切换）
const TYPE_BADGE_CLASS: Record<ValType, string> = {
  string: "bg-type-string-bg text-type-string-fg",
  number: "bg-type-number-bg text-type-number-fg",
  boolean: "bg-type-boolean-bg text-type-boolean-fg",
  object: "bg-type-object-bg text-type-object-fg",
};

function TypeBadge({ value }: { value: unknown }) {
  const vt = valueType(value);
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 font-mono text-[11px]",
        TYPE_BADGE_CLASS[vt as ValType] ?? "bg-secondary text-secondary-foreground"
      )}
    >
      {vt}
    </span>
  );
}

interface DialogState {
  isNew: boolean;
  key: string;
  valueStr: string;
  type: ValType;
}

/** 批量编辑：base 为编辑所依据的储存内容，保存时据此算出用户改了哪些键 */
interface BatchState {
  base: StorageRecord;
  text: string;
}

export interface StoragePaneProps {
  uuid: string;
  storageName: string;
  /** 脚本尚未保存过，后台没有它的记录，储存无处可写 */
  unsavedScript?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  /** 放弃未保存的批量编辑前征求同意 */
  confirmDiscard?: () => Promise<boolean>;
}

export default function StoragePane(props: StoragePaneProps) {
  const { t } = useTranslation();
  if (props.unsavedScript) {
    return <StateScreen icon={Database} compact className="h-full" title={t("editor:storage_save_script_first")} />;
  }
  return <SavedScriptStorage {...props} />;
}

function SavedScriptStorage({ uuid, storageName, onDirtyChange, confirmDiscard }: StoragePaneProps) {
  const { t } = useTranslation();
  const storage = storagePaneQuery.useQuery(uuid);
  const data = storage.data ?? EMPTY_ROWS;
  const [keyword, setKeyword] = useState("");
  const [batch, setBatch] = useState<BatchState | null>(null);
  const [saving, setSaving] = useState(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);

  useEffect(() => {
    return () => invalidateStoragePane(uuid);
  }, [uuid]);

  // useQuery 返回的 setData 随快照变化；直接用按 uuid 固定的引用，避免每次数据更新都重新订阅
  const setRows = useCallback(
    (updater: Row[] | ((prev?: Row[]) => Row[])) => storagePaneQuery.setData(uuid, updater),
    [uuid]
  );
  useEffect(() => {
    let alive = true;
    const unsubscribe = subscribeScriptValueChange(storageName, () => {
      loadRows(uuid).then(
        (rows) => alive && setRows(rows),
        (e) => console.error("reload script storage failed", e)
      );
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [uuid, storageName, setRows]);

  const dirty = batch !== null && batch.text !== toText(batch.base);
  useEffect(() => {
    if (!dirty) return;
    onDirtyChange?.(true);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const externalChanges = useMemo(() => (batch ? diffRecord(batch.base, toRecord(data)) : []), [batch, data]);

  // 等写入真正完成才更新列表与提示成功；失败时保留用户输入
  const write = async (request: Promise<unknown>, changes: Row[], successText: string): Promise<boolean> => {
    setSaving(true);
    try {
      await request;
    } catch (e) {
      notify.error(`${t("editor:save_failed")}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    } finally {
      setSaving(false);
    }
    setRows((prev) => toRows(applyChanges(toRecord(prev ?? EMPTY_ROWS), changes)));
    notify.success(successText);
    return true;
  };

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return kw ? data.filter((r) => r.key.toLowerCase().includes(kw)) : data;
  }, [data, keyword]);

  const openAdd = () => setDialog({ isNew: true, key: "", valueStr: "", type: "string" });
  const openEdit = (r: Row) => {
    const vt = valueType(r.value);
    const type: ValType = TYPES.includes(vt as ValType) ? (vt as ValType) : "string";
    setDialog({ isNew: false, key: r.key, valueStr: editValue(r.value), type });
  };

  const saveDialog = async () => {
    if (!dialog) return;
    let value: unknown;
    try {
      switch (dialog.type) {
        case "number":
          value = Number(dialog.valueStr);
          break;
        case "boolean":
          value = dialog.valueStr === "true";
          break;
        case "object":
          value = JSON.parse(dialog.valueStr);
          break;
        default:
          value = dialog.valueStr;
      }
    } catch (e) {
      notify.error((e as Error).message);
      return;
    }
    const { key, isNew } = dialog;
    const saved = await write(
      valueClient.setScriptValue({ uuid, key, value, ts: Date.now() }),
      [{ key, value }],
      isNew ? t("add_success") : t("update_success")
    );
    if (saved) setDialog(null);
  };

  const onDelete = (key: string) =>
    write(
      valueClient.setScriptValue({ uuid, key, value: undefined, ts: Date.now() }),
      [{ key, value: undefined }],
      t("delete_success")
    );

  const onClear = () =>
    write(
      valueClient.setScriptValues({ uuid, keyValuePairs: [], isReplace: true, ts: Date.now() }),
      data.map(({ key }) => ({ key, value: undefined })),
      t("editor:clear_success")
    );

  const enterBatch = () => {
    const base = toRecord(data);
    setBatch({ base, text: toText(base) });
  };

  const exitBatch = async () => {
    if (dirty && confirmDiscard && !(await confirmDiscard())) return;
    setBatch(null);
  };

  // 解析失败时提示原因并返回 null
  const parseBatch = (text: string): StorageRecord | null => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as StorageRecord;
      notify.error(t("editor:storage_batch_not_object"));
    } catch (e) {
      notify.error((e as Error).message);
    }
    return null;
  };

  // 以最新储存为新的基准，再叠加用户已经做出的改动
  const loadLatest = () => {
    if (!batch) return;
    const edited = parseBatch(batch.text);
    if (!edited) return;
    const base = toRecord(data);
    setBatch({ base, text: toText(applyChanges(base, diffRecord(batch.base, edited))) });
  };

  const saveBatch = async () => {
    if (!batch) return;
    const edited = parseBatch(batch.text);
    if (!edited) return;
    const changes = diffRecord(batch.base, edited);
    if (changes.length > 0) {
      // 只提交改动过的键：整体替换会用编辑前的旧值覆盖脚本在此期间写入的新值
      const keyValuePairs = changes.map(({ key, value }) => [key, encodeRValue(value)]) as TKeyValuePair[];
      const saved = await write(
        valueClient.setScriptValues({ uuid, keyValuePairs, isReplace: false, ts: Date.now() }),
        changes,
        t("save_success")
      );
      if (!saved) return;
    }
    setBatch(null);
  };

  if (batch) {
    return (
      <div className="h-full overflow-hidden p-4 md:p-6">
        <div className="mx-auto flex h-full max-w-3xl flex-col gap-3">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground">{t("editor:script_storage")}</span>
            <div className="flex-1" />
            <Button size="sm" variant="outline" onClick={() => void exitBatch()}>
              {t("editor:individual_edit")}
            </Button>
            <Button size="sm" disabled={saving} onClick={() => void saveBatch()}>
              {t("save")}
            </Button>
          </div>
          {externalChanges.length > 0 && (
            <div
              role="status"
              className="flex items-center gap-2 rounded-md border border-border bg-primary/[0.08] px-3 py-2 text-[13px]"
            >
              <RefreshCw className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                {t("editor:storage_changed_by_script", { keys: externalChanges.map(({ key }) => key).join(", ") })}
              </span>
              <Button size="xs" variant="link" className="shrink-0" onClick={loadLatest}>
                {t("editor:storage_load_latest")}
              </Button>
            </div>
          )}
          <StorageValueEditor
            id={`storage-batch-editor-${uuid}`}
            value={batch.text}
            language="json"
            ariaLabel={t("editor:batch_edit")}
            className="min-h-0 flex-1"
            onChange={(text) => setBatch((prev) => prev && { ...prev, text })}
          />
          <p className="text-xs text-muted-foreground">{t("editor:storage_batch_hint")}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto scrollbar-custom px-4 py-4 md:px-8 md:py-5">
      <div className="flex flex-col gap-4">
        {/* 工具栏：搜索 + 计数 + 批量编辑 + 添加 + 清空（移动端搜索独占一行，操作按钮换行） */}
        <div className="flex flex-col gap-2.5 md:flex-row md:items-center">
          <SearchInput
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onClear={() => setKeyword("")}
            placeholder={t("editor:search_storage")}
            aria-label={t("editor:search_storage")}
            className="h-8 w-full md:w-64"
            inputClassName="text-xs"
          />
          <div className="flex flex-wrap items-center gap-2.5 md:ml-auto">
            <span className="text-xs text-muted-foreground">{t("editor:record_count", { count: data.length })}</span>
            <Button size="sm" variant="outline" onClick={enterBatch}>
              <Braces className="size-3.5" />
              {t("editor:batch_edit")}
            </Button>
            <Button size="sm" variant="outline" onClick={openAdd}>
              <Plus className="size-3.5" />
              {t("add")}
            </Button>
            <Popconfirm
              description={t("editor:confirm_clear")}
              destructive
              confirmText={t("confirm")}
              cancelText={t("editor:cancel")}
              onConfirm={() => void onClear()}
            >
              <Button
                size="sm"
                variant="outline"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                disabled={data.length === 0}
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
            <span className="w-44 shrink-0">{t("key")}</span>
            <span className="min-w-0 flex-1">{t("value")}</span>
            <span className="w-20 shrink-0">{t("type")}</span>
            <span className="w-16 shrink-0 text-right">{t("action")}</span>
          </DataPanelHeader>

          {filtered.length === 0 ? (
            <DataPanelEmpty>{t("no_data")}</DataPanelEmpty>
          ) : (
            filtered.map((r) => (
              <DataPanelRow key={r.key} className="flex-col items-stretch gap-1.5 md:flex-row md:items-center md:gap-3">
                <span className="min-w-0 truncate font-mono text-foreground md:w-44 md:shrink-0" title={r.key}>
                  {r.key}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground" title={displayValue(r.value)}>
                  {displayValue(r.value)}
                </span>
                {/* md:contents 让类型/操作在桌面端回到与表头对齐的独立列 */}
                <div className="flex items-center justify-between gap-2 md:contents">
                  <span className="md:w-20 md:shrink-0">
                    <TypeBadge value={r.value} />
                  </span>
                  <div className="flex items-center justify-end gap-1 md:w-16 md:shrink-0">
                    <TooltipIconButton label={t("edit")} icon={Pencil} size="icon-xs" onClick={() => openEdit(r)} />
                    <TooltipIconButton
                      label={t("delete")}
                      icon={Trash2}
                      size="icon-xs"
                      destructive
                      onClick={() => void onDelete(r.key)}
                    />
                  </div>
                </div>
              </DataPanelRow>
            ))
          )}
        </DataPanel>
      </div>

      <Dialog open={!!dialog} onOpenChange={(open) => !open && setDialog(null)}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{dialog?.isNew ? t("add_value") : t("edit_value")}</DialogTitle>
            <DialogDescription className="sr-only">{t("editor:value_placeholder")}</DialogDescription>
          </DialogHeader>
          {dialog && (
            <div className="flex flex-col gap-3">
              <Input
                value={dialog.key}
                disabled={!dialog.isNew}
                onChange={(e) => setDialog({ ...dialog, key: e.target.value })}
                placeholder={t("editor:key_placeholder")}
              />
              <Select value={dialog.type} onValueChange={(v) => setDialog({ ...dialog, type: v as ValType })}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TYPES.map((tp) => (
                    <SelectItem key={tp} value={tp}>
                      {t(`type_${tp}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <StorageValueEditor
                id={`storage-value-editor-${uuid}-${dialog.isNew ? "new" : "edit"}`}
                value={dialog.valueStr}
                language={getValueEditorLanguage(dialog.type)}
                ariaLabel={t("editor:value_placeholder")}
                className="h-[320px]"
                onChange={(value) => setDialog({ ...dialog, valueStr: value })}
              />
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialog(null)}>
              {t("editor:cancel")}
            </Button>
            <Button disabled={saving} onClick={() => void saveDialog()}>
              {t("save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
