import type { ComponentPropsWithoutRef } from "react";
import { GripHorizontal } from "lucide-react";
import { cn } from "@/lib/utils";

type Corner = "top-left" | "top-right" | "bottom-right";

/** Paint only the grip; keep a larger transparent target for pointer and keyboard input. */
export function CornerGrip({ corner, className, ...props }: ComponentPropsWithoutRef<"button"> & { corner: Corner }) {
  const move = corner === "top-right", bottom = corner === "bottom-right";
  return <button {...props} type="button" className={cn(
    "absolute size-5 touch-none text-muted-foreground hover:text-foreground focus-visible:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
    move ? "top-0 right-0 cursor-grab active:cursor-grabbing" : bottom ? "bottom-0 right-0 cursor-nwse-resize" : "top-0 left-0 cursor-nwse-resize", className,
  )}>
    {move ? <GripHorizontal aria-hidden="true" className="pointer-events-none absolute top-0 right-0.5 size-3.5" />
      : <svg aria-hidden="true" viewBox="0 0 12 12" className={cn("pointer-events-none absolute size-3", bottom ? "bottom-0.5 right-0.5 rotate-180" : "top-0.5 left-0.5")}>
          <path d="M1.5 4.5l3-3 M1.5 7.5l6-6 M1.5 10.5l9-9" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
        </svg>}
  </button>;
}
