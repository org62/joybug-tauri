import { useLayoutEffect, useMemo, useRef } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { enumMatches, isExpandable, type TypeEnumValue, type TypeMember } from "@/lib/typeSystem";
import type { TypedTree } from "@/lib/typedTree";
import { CHANGED_VALUE_CLASS, cn } from "@/lib/utils";

interface EnumProps {
  values: TypeEnumValue[];
  current?: bigint;
  width?: number;
  depth?: number;
}

export function EnumRows({ values, current, width, depth = 0 }: EnumProps) {
  return (
    <div>
      {values.map((ev) => {
        const match = current !== undefined && width !== undefined && enumMatches(ev.value, current, width);
        return (
          <div key={ev.name} className="flex items-center gap-2 px-1 py-0.5 font-mono"
            style={{ paddingLeft: depth * 12 + 4 }}>
            <span className={match ? "text-primary font-semibold" : "text-muted-foreground"}>
              {Number.isSafeInteger(ev.value) ? ev.value : "??"}
            </span>
            <span className="min-w-0 break-all">{ev.name}</span>
          </div>
        );
      })}
    </div>
  );
}

interface TreeProps {
  tree: TypedTree;
  expanded: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onNavigateToMemory?: (address: string) => void;
}

export function TypedValueTree(props: TreeProps) {
  return (
    <div data-typed-tree className="min-w-0 text-xs">
      <TypeNode {...props} depth={0} />
    </div>
  );
}

function memberChanged(member: TypeMember, bytes: Uint8Array, previous: Uint8Array) {
  const end = Math.min(member.offset + member.type_ref.size, bytes.length, previous.length);
  for (let i = member.offset; i < end; i++) {
    if (bytes[i] !== previous[i]) return true;
  }
  return false;
}

function TypeNode({ tree, expanded, onToggle, onNavigateToMemory, depth }: TreeProps & { depth: number }) {
  // Advance the baseline only for committed reads. A step compares against
  // the prior pause; a retargeted pointer starts a fresh comparison instead.
  const previous = useRef<TypedTree | null>(null);
  const changed = useMemo(() => {
    const prior = previous.current;
    const keys = new Set<string>();
    if (tree.bytes && prior?.bytes && prior.address === tree.address) {
      for (const { member, path } of tree.rows) {
        if (memberChanged(member, tree.bytes, prior.bytes)) keys.add(path);
      }
    }
    return keys;
  }, [tree]);
  useLayoutEffect(() => { previous.current = tree; }, [tree]);

  if (tree.enumeration) return <EnumRows {...tree.enumeration} depth={depth} />;
  return (
    <div>
      {tree.rows.map(({ member, path, value, child, error, inlineEnum }) => {
        const { type_ref: field, bit_length, bit_position } = member;
        const expandable = !inlineEnum && isExpandable(field);
        const open = inlineEnum || expanded.has(path);
        const bitNote = bit_length != null ? `:${bit_length}` + (bit_position != null ? ` @${bit_position}` : "") : "";
        return (
          <div key={path}>
            <div
              data-member={member.name}
              className={cn("flex items-center gap-2 px-1 py-0.5 font-mono hover:bg-accent/50", expandable && "cursor-pointer")}
              style={{ paddingLeft: depth * 12 + 4 }}
              onClick={expandable ? (event) => { event.stopPropagation(); onToggle(path); } : undefined}
            >
              {expandable ? (
                <Button size="icon-xs" variant="ghost" aria-label={member.name} aria-expanded={open}>
                  {open ? <ChevronDown /> : <ChevronRight />}
                </Button>
              ) : <span className="w-7 shrink-0" />}
              <span className="w-14 shrink-0 text-muted-foreground">+0x{member.offset.toString(16)}</span>
              <span className="shrink-0">{member.name}</span>
              <span className="shrink-0 text-syn-link">{field.name}{bitNote}</span>
              {value.text && (
                <span
                  data-member-value
                  data-changed={changed.has(path) || undefined}
                  className={cn(
                    "ml-auto truncate",
                    changed.has(path) ? CHANGED_VALUE_CLASS : value.pointer ? "text-syn-link" : "text-foreground",
                    value.pointer && onNavigateToMemory && "cursor-pointer hover:underline",
                  )}
                  onClick={(event) => {
                    if (value.pointer && onNavigateToMemory) {
                      event.stopPropagation();
                      onNavigateToMemory(value.pointer);
                    }
                  }}
                >
                  {value.text}
                </span>
              )}
            </div>
            {open && error && <div className="pl-8 text-destructive">{error}</div>}
            {open && child && (
              <TypeNode tree={child} expanded={expanded} onToggle={onToggle}
                onNavigateToMemory={onNavigateToMemory} depth={depth + 1} />
            )}
          </div>
        );
      })}
      {tree.truncated && (
        <div className="text-muted-foreground" style={{ paddingLeft: depth * 12 + 4 }}>
          Showing the first {tree.rows.length} elements
        </div>
      )}
    </div>
  );
}
