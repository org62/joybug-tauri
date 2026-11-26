import React from "react";
import DockLayout from "rc-dock";
import { useTheme } from "next-themes";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useDocking, DockingConfig } from "@/hooks/useDocking";

export interface DockingLayoutProps extends DockingConfig {
  children?: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  /** Tab contents provide their own scrolling and size constraints. */
  selfScrollingPanes?: boolean;
  onAddTab?: () => void;
  onResetLayout?: () => void;
  onToggleTab?: (tabId: string) => void;
  onTabsChanged?: (activeTabIds: string[]) => void;
}

export interface DockingLayoutRef {
  addTab: () => void;
  addTypedTab: (type: string, contentFactory: (tabId: string) => React.ReactElement) => string;
  resetLayout: () => void;
  toggleTab: (tabId: string) => void;
  showTab: (tabId: string, opts?: { recordHistory?: boolean }) => void;
  getActiveTabs: () => string[];
  closeActiveTab: () => void;
  /** Active tab of the panel containing `tabId` (null if the tab is gone). */
  activeTabOf: (tabId: string) => string | null;
  getSelectedTabs: () => string[];
  restoreSelectedTabs: (selected: readonly string[] | null) => void;
}

const DockingLayoutComponent = React.forwardRef<DockingLayoutRef, DockingLayoutProps>(
  ({ children, className, style, selfScrollingPanes, onAddTab, onResetLayout, onToggleTab, onTabsChanged, ...config }, ref) => {
    const { resolvedTheme } = useTheme();
    const docking = useDocking({ ...config, onTabsChanged });

    // Capture the physical press before a pane claims it for a drag. Cancelling
    // pointerdown suppresses mousedown, but must not leave Ctrl+W on the old pane.
    const handlePointerDown = React.useCallback((e: React.PointerEvent) => {
      docking.setFocusedPanelByElement(e.target as HTMLElement);
    }, [docking.setFocusedPanelByElement]);

    // Expose operations through ref
    React.useImperativeHandle(ref, () => ({
      addTab: docking.addTab,
      addTypedTab: docking.addTypedTab,
      resetLayout: docking.resetLayout,
      toggleTab: docking.toggleTab,
      showTab: docking.showTab,
      closeActiveTab: docking.closeActiveTab,
      activeTabOf: docking.activeTabOf,
      getSelectedTabs: docking.getSelectedTabs,
      restoreSelectedTabs: docking.restoreSelectedTabs,
      getActiveTabs: () => {
        const activeTabIds: string[] = [];
        const findTabIds = (box: any) => {
          if (box.tabs) {
            box.tabs.forEach((tab: any) => {
              if (tab.id) {
                activeTabIds.push(tab.id);
              }
            });
          }
          if (box.children) {
            box.children.forEach(findTabIds);
          }
        };
        findTabIds(docking.layout.dockbox);
        return activeTabIds;
      },
    }));

    // Handle external event callbacks
    React.useEffect(() => {
      if (onAddTab) {
        // Store the reference for potential cleanup
      }
    }, [onAddTab]);

    React.useEffect(() => {
      if (onResetLayout) {
        // Store the reference for potential cleanup
      }
    }, [onResetLayout]);

    React.useEffect(() => {
      if (onToggleTab) {
        // Store the reference for potential cleanup
      }
    }, [onToggleTab]);

    const enhancedLoadTab = React.useCallback(
      (tab: any) => {
        const loadedTab = docking.loadTab(tab);
        
        if (loadedTab.content) {
          const originalContent = 
            typeof loadedTab.content === "function" 
              ? (loadedTab.content as any)(loadedTab) 
              : loadedTab.content;
          
          loadedTab.content = (
            <div className="absolute inset-0">
              <ScrollArea className="h-full w-full">{originalContent}</ScrollArea>
            </div>
          );
        }

        return loadedTab;
      },
      [docking.loadTab]
    );

    return (
      <div className={className} style={style} onPointerDownCapture={handlePointerDown}>
        {children}
        <DockLayout
          key={resolvedTheme}
          layout={docking.layout}
          loadTab={selfScrollingPanes ? docking.loadTab : enhancedLoadTab}
          onLayoutChange={docking.onLayoutChange}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
          }}
        />
      </div>
    );
  }
);

DockingLayoutComponent.displayName = "DockingLayout";

// Memoized: hosts pass stable config/refs, so parent re-renders (e.g. toolbar
// state changing per keystroke) shouldn't re-run the whole rc-dock tree.
export default React.memo(DockingLayoutComponent);