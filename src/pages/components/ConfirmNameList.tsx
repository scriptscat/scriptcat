/** 批量破坏性操作的确认框里，列出实际会受影响的对象；名单过长时在框内滚动 */
export function ConfirmNameList({ names }: { names: string[] }) {
  return (
    <ul className="scrollbar-custom max-h-40 min-w-0 overflow-y-auto rounded-md border border-border bg-card px-3 py-1.5 text-[13px] text-foreground">
      {names.map((name, index) => (
        <li key={index} className="truncate py-1" title={name}>
          {name}
        </li>
      ))}
    </ul>
  );
}
