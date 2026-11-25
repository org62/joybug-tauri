import { useRef, useImperativeHandle } from "react";
import { useVirtualizer, Virtualizer } from "@tanstack/react-virtual";
import { ScrollArea } from "./scroll-area";

interface VirtualizedListProps<T> {
  items: T[];
  rowHeight: number;
  /** Measure expanding rows; rowHeight remains the initial estimate. */
  measureRows?: boolean;
  renderItem: (item: T, index: number) => React.ReactNode;
  /** Scrolls with the content, above the mounted rows. Range is inclusive. */
  renderOverlay?: (first: number, last: number) => React.ReactNode;
  overscan?: number;
  className?: string;
  style?: React.CSSProperties;
  getItemKey?: (item: T, index: number) => React.Key;
  virtualizerRef?: React.Ref<Virtualizer<HTMLDivElement, Element>>;
  orientation?: "vertical" | "horizontal" | "both";
  /**
   * Floor for the content width; rows scroll horizontally below it.
   * Implies orientation "both" unless overridden.
   */
  minContentWidth?: string;
  onViewportScroll?: React.UIEventHandler<HTMLDivElement>;
}

function VirtualizedListInner<T>({
  items,
  rowHeight,
  measureRows = false,
  renderItem,
  renderOverlay,
  overscan = 20,
  className,
  style,
  getItemKey,
  virtualizerRef,
  orientation,
  minContentWidth,
  onViewportScroll,
}: VirtualizedListProps<T>) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const resolvedOrientation = orientation ?? (minContentWidth ? "both" : undefined);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => rowHeight,
    overscan,
    ...(measureRows && getItemKey
      ? { getItemKey: (index: number) => getItemKey(items[index], index) }
      : {}),
  });

  useImperativeHandle(virtualizerRef, () => virtualizer, [virtualizer]);

  if (items.length === 0 && !measureRows) {
    return <ScrollArea className={className} style={style} orientation={resolvedOrientation} />;
  }

  const mounted = virtualizer.getVirtualItems();
  return (
    // Rows are absolutely positioned and re-anchored explicitly by their
    // owners (the hex view re-anchors on row-model changes); browser scroll
    // anchoring must never move the viewport underneath them.
    <ScrollArea
      scrollAnchoring={false}
      className={className}
      style={style}
      viewportRef={viewportRef}
      orientation={resolvedOrientation}
      onScroll={onViewportScroll}
    >
      <div
        style={{
          height: virtualizer.getTotalSize(),
          width: "100%",
          minWidth: minContentWidth,
          position: "relative",
        }}
      >
        {mounted.map((virtualRow) => {
          const item = items[virtualRow.index];
          const key = getItemKey
            ? getItemKey(item, virtualRow.index)
            : virtualRow.key;
          return (
            <div
              key={key}
              data-index={measureRows ? virtualRow.index : undefined}
              ref={measureRows ? virtualizer.measureElement : undefined}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                height: measureRows ? undefined : virtualRow.size,
                transform: `translateY(${virtualRow.start}px)`,
              }}
            >
              {renderItem(item, virtualRow.index)}
            </div>
          );
        })}
        {renderOverlay && mounted.length > 0 &&
          renderOverlay(mounted[0].index, mounted[mounted.length - 1].index)}
      </div>
    </ScrollArea>
  );
}

export { VirtualizedListInner as VirtualizedList };
export type { VirtualizedListProps };
